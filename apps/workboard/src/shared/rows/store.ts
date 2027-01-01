import {
  parseWbCursor, unpackViewer, WB_ASKED_KINDS, WB_KIND_LANES, WbRowSet, type WbCursor, type WbKindName, type WbNeed, type WbPageRead, type WbRowsState, type WbViewer, type WireChange, type WireRow,
} from "@agency_hub_core/shared";

/**
 * The rows of this tab: every screen is made of this memory and of nothing beside it (the copy for the next opening, keep.ts,
 * is read into it). They come with the page, by the stream and by what is loaded on the side, and an older revision never
 * replaces a newer one, whichever came last.
 */

/** Past this many the oldest days nobody looks at are let go; opened again, they are asked for again. */
export const ROWS_MAX = 60_000;

/** Whoever reads the rows now: a screen's answer. */
export interface RowWatcher {
  /** What it is made of. Asked at every change: an answer of other rows is made of other kinds. */
  kinds(): ReadonlySet<WbKindName>;
  followsCursor?(): boolean;
  wake(): void;
}

/** Whose rows these are and up to which change: what the stream goes on from. */
export interface RowsBase extends Pick<WbRowsState, "epoch" | "cursor" | "rights" | "schema" | "build" | "cut"> {
  viewer: WbViewer;
}

export const baseOf = ({ epoch, cursor, rights, schema, build, cut, viewer }: WbRowsState): RowsBase =>
  ({ epoch, cursor, rights, schema, build, cut, viewer: unpackViewer(viewer) });

/** The memory as it can be had again (`RowStore.add`): of the kinds a tab holds from the start alone. */
export interface RowsCopy extends ReturnType<WbRowSet["copy"]> {
  base: RowsBase;
}

// The menu brings the directory on each opening. A cached copy stripped of fan keys could win at equal revision.
const NOT_KEPT: ReadonlySet<WbKindName> = new Set([...WB_ASKED_KINDS, "pulsePage"]);

export class RowStore {
  private rows = new WbRowSet();
  private readonly watchers = new Set<RowWatcher>();
  private at: RowsBase | null = null;
  /** How many times something is off the screen by this tab's word alone (`hide`). */
  private hidden = 0;
  /** Another memory altogether, or another reader's rights: whatever was built before is old. */
  era = 0;
  /** How many times something was taken from the reader: an answer made before the last one is never shown again, by anybody. */
  taken = 0;

  constructor(
    /** From which day on somebody looks at the kind now: «» — at all of it. */
    private readonly inUseFrom: (kind: WbKindName) => string = () => "",
    private readonly max = ROWS_MAX,
  ) {}

  /** Null until the first answer. */
  get base(): Readonly<RowsBase> | null {
    return this.at;
  }

  get source(): Pick<WbRowSet, "read" | "missingDays" | "heldForTier" | "pulseThrough"> {
    return this.rows;
  }

  get size(): number {
    return this.rows.size;
  }

  version(kind: WbKindName): number {
    return this.rows.version(kind);
  }

  /** A frame, whole, and one wake for it. «gap» — another frame went before it and did not come: nothing of this one is taken. */
  apply(frame: { prev: WbCursor; cursor: WbCursor; changes: readonly WireChange[] }): "ok" | "gap" {
    if (this.at === null || frame.prev !== this.at.cursor) return "gap";
    this.at = { ...this.at, cursor: frame.cursor };
    const changed = this.rows.apply(frame.changes);
    this.wake(new Set([...changed, ...this.trim()]), frame.prev !== frame.cursor);
    return "ok";
  }

  // Protect the requested days even if the screen closes. A later portion can certify the
  // first one, and an older reply must not outlive a streamed revision. Unknown tier ranges
  // hold everything. drop() still deletes all data, including during a grant change.
  private readonly pending = new Set<{ parts: readonly WbNeed[] | undefined }>();

  holdPortions(parts?: readonly WbNeed[]): () => void {
    const read = { parts };
    this.pending.add(read);
    return () => {
      this.pending.delete(read);
      this.wake(this.trim());
    };
  }

  private trim(): ReadonlySet<WbKindName> {
    const seen = !this.pending.size && this.at ? parseWbCursor(this.at.cursor) : null;
    return this.rows.trim(this.max, (kind) => {
      let from = this.inUseFrom(kind);
      for (const { parts } of this.pending) {
        if (!parts) return "";
        for (const part of parts) {
          if (part.kind === kind && (part.days?.from ?? "") < from) from = part.days?.from ?? "";
        }
      }
      return from;
    }, (kind) => seen?.[WB_KIND_LANES[kind]] ?? 0);
  }

  /** Parts loaded on the side: `rows` are everything there is of `parts`. The stream's place stays where it was. */
  add(parts: readonly WbNeed[], rows: readonly WireChange[], list?: WbPageRead): void {
    const changed = this.rows.load(parts, rows, list);
    this.wake(new Set([...changed, ...this.trim()]));
  }

  /** Everything anew, in one step: nobody sees the memory empty between the two. */
  replace(base: RowsBase, rows: WbRowSet): void {
    this.at = base;
    this.rows = rows;
    this.turn();
  }

  /** Everything, gone within this very call: the reader may no longer have it. */
  drop(): void {
    this.rows = new WbRowSet();
    this.at = null;
    this.taken += 1;
    this.turn();
  }

  /**
   * A row the person has just dealt with and Hub itself takes away later: off the screen now (of a kind that is here whole).
   * Whatever Hub says of it meanwhile stands; it has said nothing for `ms` — the row is back.
   */
  hide<K extends WbKindName>(kind: K, dealtWith: (row: WireRow<K>) => boolean, ms: number): void {
    const rows = (this.rows.read(kind) ?? []).filter(dealtWith);
    if (rows.length === 0) return;
    this.wake(this.rows.apply(rows.map(({ k, i, r }) => ({ k, i, r, del: 1 }))));
    this.hidden += 1;
    const { era } = this;
    setTimeout(() => {
      this.hidden -= 1;
      // Another era: the memory was read anew, or something was taken from the reader.
      if (this.era === era) this.wake(this.rows.apply(rows));
    }, ms);
  }

  /** Null — nothing is here yet, or what is here is not what Hub said. */
  copy(): RowsCopy | null {
    if (this.at === null || this.hidden > 0) return null;
    return { base: this.at, ...this.rows.copy(NOT_KEPT) };
  }

  watch(watcher: RowWatcher): () => void {
    this.watchers.add(watcher);
    return () => { this.watchers.delete(watcher); };
  }

  /** Everybody looks again. */
  wakeAll(): void {
    for (const watcher of [...this.watchers]) watcher.wake();
  }

  private turn(): void {
    this.era += 1;
    this.wakeAll();
  }

  private wake(changed: ReadonlySet<WbKindName>, advanced = false): void {
    if (!advanced && changed.size === 0) return;
    for (const watcher of [...this.watchers]) {
      if ((advanced && watcher.followsCursor?.()) || (changed.size && [...watcher.kinds()].some((kind) => changed.has(kind)))) watcher.wake();
    }
  }
}
