import { WB_ASKED_KINDS, type WbCursor, type WbNeed, type WireChange } from "@agency_hub_core/shared";
import type { RowsBase, RowsCopy } from "./store.js";

/**
 * The tab's rows as its next opening finds them: one copy in Cache Storage, replaced whole. Nobody is shown it: the tab reads
 * it, asks Hub what changed since (`rows?since=`) and takes the two together, or neither (`RowsTab.goOn`). Whatever goes
 * wrong here, the rows are asked for as if there were no copy.
 *
 * It is one reader's, with the rights they had. Whoever finds another's erases it, as do a sign-out and a right that is
 * taken; and a tab writes only into the place it has opened itself, which is gone with the copy: what it was writing at that
 * moment, or writes later, nobody ever sees.
 */

const PLACE = "wb-rows";
const ENTRY = "/workboard/rows";
/** Of which rows the copy is, beside it: another reader's is not even read. */
const OF = "x-rows-of";
/** Then everything is read whole once more: days long past and the word of what is gone would only pile up. */
const KEPT_MAX_MS = 7 * 86_400_000;

// Older tabs could evict days before a continuation certified them. Never restore such a copy.
// A previous build would read a journal summary as a full set of pages.
const COPY_VERSION = 3;
/** The reader, their rights, the revisions, and everything a row's shape and words depend on but its own revision. */
const keyOf = ({ epoch, schema, cut, rights, viewer }: RowsBase) => JSON.stringify([COPY_VERSION, viewer.userId, rights, epoch, schema, cut, WB_ASKED_KINDS]);

export interface KeptRows {
  cursor: WbCursor;
  /** Since when they have been here without having been read whole. */
  readAt: number;
  sets: WbNeed[];
  rows: WireChange[];
}

/** At once in every tab: nobody is signed in any more, or something was taken from the reader. */
export function eraseKeptRows(storage: Pick<CacheStorage, "delete"> | undefined = globalThis.caches): void {
  void storage?.delete(PLACE).catch(() => undefined);
}

export class RowsKeeper {
  /** Where this tab writes; null — nowhere. */
  private place: Promise<Cache | null> = Promise.resolve(null);

  constructor(
    private readonly storage: Pick<CacheStorage, "open" | "delete">,
    /** Calls back once nobody needs the machine; at once when the tab may not live that long. */
    private readonly idle: (then: () => void) => void,
    /** Opening storage can overlap startup. Decoding thousands of rows waits for the screen. */
    readonly painted?: Promise<void>,
  ) {}

  /** The place of these rows, and the copy in it; another reader's is erased. */
  async open(base: RowsBase): Promise<Response | null> {
    const opened = this.look(keyOf(base)).catch(() => null);
    this.place = opened.then((found) => found?.cache ?? null);
    return (await opened)?.copy ?? null;
  }

  async take(base: RowsBase): Promise<KeptRows | null> {
    try {
      const copy = await this.open(base);
      if (!copy) return null;
      await this.painted;
      const kept = await copy.json() as KeptRows;
      return Date.now() - kept.readAt > KEPT_MAX_MS ? null : kept;
    } catch {
      return null;
    }
  }

  /** `copy` is made when it is written; null — the rows are not to be kept as they are now. */
  put(copy: () => (RowsCopy & Pick<KeptRows, "readAt">) | null): void {
    const { place } = this;
    this.idle(() => void place.then(async (cache) => {
      const made = cache === null ? null : copy();
      if (made === null) return;
      const { base, readAt, sets, rows } = made;
      const kept: KeptRows = { cursor: base.cursor, readAt, sets, rows };
      await cache!.put(ENTRY, new Response(JSON.stringify(kept), { headers: { [OF]: keyOf(base) } }));
    }).catch(() => undefined));
  }

  erase(): void {
    this.place = Promise.resolve(null);
    eraseKeptRows(this.storage);
  }

  private async look(key: string): Promise<{ cache: Cache; copy?: Response | undefined }> {
    const cache = await this.storage.open(PLACE);
    const copy = await cache.match(ENTRY);
    if (copy === undefined || copy.headers.get(OF) === key) return { cache, copy };
    await this.storage.delete(PLACE);
    return { cache: await this.storage.open(PLACE) };
  }
}
