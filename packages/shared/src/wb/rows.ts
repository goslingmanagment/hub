import type { WbKindName, WireChange, WireRow } from "./types.ts";

/** Which rows of a kind: every condition given has to hold, none given — all of them. */
export interface WbWhere {
  keys?: readonly string[];
  pages?: readonly number[];
  users?: readonly number[];
  /** Moscow days, both ends in. */
  days?: { from: string; to: string };
}

export interface WbNeed extends WbWhere {
  kind: WbKindName;
}

/** A page fetched after rows by key. Only the last portion certifies what is absent as of the first one's cursor. */
export interface WbPageRead {
  kind: WbKindName;
  through: number;
  seen: ReadonlySet<string>;
}

/** What a builder reads. The rows come in no order: whoever shows a list sorts it. */
export interface WbRowSource {
  of<K extends WbKindName>(kind: K, where?: WbWhere): readonly WireRow<K>[];
  one<K extends WbKindName>(kind: K, key: string): WireRow<K> | null;
  /** The part is here: nothing found in it means there is nothing, not that it is still to be loaded. */
  whole(kind: WbKindName, where: WbWhere): boolean;
  /** Check a directory against rows already received. Incomplete rows can disprove a summary, never certify a total. */
  resident<K extends WbKindName>(kind: K, where: WbWhere): { whole: boolean; through: number; rows: readonly WireRow<K>[] };
}

interface Kept {
  rows: Map<string, WireRow>;
  /** Keys of rows that are gone, with the revision they went at: a late answer must not bring them back. */
  gone: Map<string, number>;
  byDay: Map<string, Set<string>>;
  byPage: Map<number, Set<string>>;
  /** An earlier read must not add a missing key after the complete page arrived. */
  through?: Map<number, number>;
  byUser: Map<number, Set<string>>;
  /** Which parts of the kind are here whole. */
  whole: WbWhere[];
  /** Keys asked for by name: one of them that has no row does not exist. */
  asked: Set<string>;
  version: number;
}

/**
 * Rows in memory, with the knowledge of what is whole here: the server fills it from the database for one answer, a tab
 * keeps it for as long as it lives. A question about a part that is not here whole has no answer (`missing`), so a sum is
 * never made of the beginning of a list. After a part is loaded the stream keeps it whole: every change a reader may see is
 * sent to them, whatever they loaded.
 */
export class WbRowSet {
  private readonly kinds = new Map<WbKindName, Kept>();

  private kept(kind: WbKindName): Kept {
    let kept = this.kinds.get(kind);
    if (kept === undefined) {
      kept = { rows: new Map(), gone: new Map(), byDay: new Map(), byPage: new Map(), byUser: new Map(), whole: [], asked: new Set(), version: 0 };
      this.kinds.set(kind, kept);
    }
    return kept;
  }

  /** Grows with every change of the kind: what was built of it before is old. */
  version(kind: WbKindName): number {
    return this.kinds.get(kind)?.version ?? 0;
  }

  get size(): number {
    return [...this.kinds.values()].reduce((sum, kept) => sum + kept.rows.size, 0);
  }

  /** A frame of the stream, or rows of an answer: an older revision than the one here changes nothing. The kinds that changed. */
  apply(changes: readonly WireChange[]): Set<WbKindName> {
    const changed = new Set<WbKindName>();
    // What is gone goes first: a row handed to another reader and back within one frame stays.
    for (const change of [...changes].sort((left, right) => Number("del" in right) - Number("del" in left))) {
      const kept = this.kept(change.k);
      const known = kept.rows.get(change.i);
      if (change.r < Math.max(known?.r ?? 0, kept.gone.get(change.i) ?? 0)) continue;
      if ("del" in change) {
        kept.gone.set(change.i, change.r);
        if (known === undefined) continue;
        this.forget(kept, known);
      } else {
        if (change.p !== undefined && change.r <= (kept.through?.get(change.p) ?? -1)) continue;
        if (known !== undefined && known.r === change.r) continue;
        if (known !== undefined) this.forget(kept, known);
        kept.gone.delete(change.i);
        kept.rows.set(change.i, change);
        for (const [index, value] of this.placesOf(kept, change)) {
          const keys = index.get(value);
          if (keys === undefined) index.set(value, new Set([change.i]));
          else keys.add(change.i);
        }
      }
      changed.add(change.k);
    }
    for (const kind of changed) this.kept(kind).version += 1;
    return changed;
  }

  /** `rows` are everything there is of `needs` for this reader; with them may come the word of what is gone. */
  load(needs: readonly WbNeed[], rows: readonly WireChange[], list?: WbPageRead): Set<WbKindName> {
    const changed = this.apply(rows);
    for (const { kind, keys, ...where } of needs) {
      const kept = this.kept(kind);
      if (keys !== undefined) for (const key of keys) kept.asked.add(key);
      else {
        if (list?.kind === kind && where.pages && !where.days && !where.users) {
          const through = kept.through ??= new Map();
          for (const page of where.pages) {
            if ((through.get(page) ?? -1) >= list.through) continue;
            for (const key of kept.byPage.get(page) ?? []) {
              const row = kept.rows.get(key)!;
              if (!list.seen.has(key) && row.r <= list.through) this.forget(kept, row);
            }
            through.set(page, list.through);
          }
        }
        if (!covered(kept.whole, where)) kept.whole.push(where);
      }
      if (!changed.has(kind)) kept.version += 1;
      changed.add(kind);
    }
    return changed;
  }

  /** What `load` makes the same memory of, without these kinds: the parts that are whole, the rows, and the ones that are gone. */
  copy(without: ReadonlySet<WbKindName>): { sets: WbNeed[]; rows: WireChange[] } {
    const sets: WbNeed[] = [];
    const rows: WireChange[] = [];
    for (const [kind, kept] of this.kinds) {
      if (without.has(kind)) continue;
      for (const where of kept.whole) sets.push({ kind, ...where });
      if (kept.asked.size > 0) sets.push({ kind, keys: [...kept.asked] });
      for (const row of kept.rows.values()) rows.push(row);
      for (const [i, r] of kept.gone) rows.push({ k: kind, i, r, del: 1 });
    }
    return { sets, rows };
  }

  /**
   * Down to `max` rows: the oldest days go, each of them whole, and with them the word that they are here. Of a kind the days
   * from `keepFrom` on stay («» — all of them), and so does a row of no day. The kinds that lost something.
   */
  trim(max: number, keepFrom: (kind: WbKindName) => string): Set<WbKindName> {
    const lost = new Set<WbKindName>();
    let over = this.size - max;
    if (over <= 0) return lost;
    const counts = new Map<string, number>();
    for (const [kind, { byDay }] of this.kinds) {
      const from = keepFrom(kind);
      for (const [day, keys] of byDay) if (day < from) counts.set(day, (counts.get(day) ?? 0) + keys.size);
    }
    let before = "";
    for (const day of [...counts.keys()].sort()) {
      if (over <= 0) break;
      over -= counts.get(day)!;
      before = nextDay(day);
    }
    for (const [kind, kept] of this.kinds) {
      const from = keepFrom(kind) < before ? keepFrom(kind) : before;
      const old = [...kept.byDay].flatMap(([day, keys]) => (day < from ? [...keys] : []));
      if (old.length === 0) continue;
      for (const key of old) {
        this.forget(kept, kept.rows.get(key)!);
        kept.asked.delete(key);
      }
      kept.whole = kept.whole.flatMap((part) => {
        if (part.days === undefined) return [{ ...part, days: { from, to: LAST_DAY } }];
        return part.days.to < from ? [] : [{ ...part, days: { from: part.days.from < from ? from : part.days.from, to: part.days.to } }];
      });
      kept.version += 1;
      lost.add(kind);
    }
    return lost;
  }

  /** The rows of the part; null — the part is not here whole. */
  read<K extends WbKindName>(kind: K, where: WbWhere = {}, inspect?: "resident"): readonly WireRow<K>[] | null {
    const kept = this.kinds.get(kind);
    if (kept === undefined) return null;
    const { keys, ...part } = where;
    if (!inspect) {
      if (keys === undefined) {
        if (!covered(kept.whole, part)) return null;
      } else if (keys.some((key) => !kept.rows.has(key) && !kept.asked.has(key) && !kept.gone.has(key)) && !covered(kept.whole, part)) {
        return null;
      }
    }
    return this.candidates(kept, where).filter((row): row is WireRow<K> => matches(row, where));
  }

  /** The smallest list the conditions name. */
  private candidates(kept: Kept, where: WbWhere): readonly WireRow[] {
    const rows = (keys: Iterable<string>) => [...keys].flatMap((key) => kept.rows.get(key) ?? []);
    if (where.keys !== undefined) return rows(new Set(where.keys));
    if (where.users !== undefined) return where.users.flatMap((user) => rows(kept.byUser.get(user) ?? []));
    if (where.days !== undefined) {
      const { from, to } = where.days;
      return [...kept.byDay].flatMap(([day, keys]) => (day >= from && day <= to ? rows(keys) : []));
    }
    if (where.pages !== undefined) return where.pages.flatMap((page) => rows(kept.byPage.get(page) ?? []));
    return [...kept.rows.values()];
  }

  private placesOf(kept: Kept, row: WireRow): [Map<string | number, Set<string>>, string | number][] {
    const places: [Map<string | number, Set<string>>, string | number][] = [];
    if (row.d !== undefined) places.push([kept.byDay as Map<string | number, Set<string>>, row.d]);
    if (row.p !== undefined) places.push([kept.byPage as Map<string | number, Set<string>>, row.p]);
    if (row.u !== undefined) places.push([kept.byUser as Map<string | number, Set<string>>, row.u]);
    return places;
  }

  private forget(kept: Kept, row: WireRow): void {
    kept.rows.delete(row.i);
    for (const [index, value] of this.placesOf(kept, row)) index.get(value)?.delete(row.i);
  }
}

function matches(row: WireRow, where: WbWhere): boolean {
  return (where.pages === undefined || (row.p !== undefined && where.pages.includes(row.p)))
    && (where.users === undefined || (row.u !== undefined && where.users.includes(row.u)))
    && (where.days === undefined || (row.d !== undefined && row.d >= where.days.from && row.d <= where.days.to));
}

/** Whether what is asked lies whole inside the parts: each of one part's conditions is no narrower, and the days may be of several. */
function covered(whole: readonly WbWhere[], asked: WbWhere): boolean {
  const among = (part: readonly number[] | undefined, want: readonly number[] | undefined) =>
    part === undefined || (want !== undefined && want.every((id) => part.includes(id)));
  const wide = whole.filter((part) => among(part.pages, asked.pages) && among(part.users, asked.users));
  if (wide.some((part) => part.days === undefined)) return true;
  if (asked.days === undefined) return false;
  let from = asked.days.from;
  for (const { days } of wide.sort((left, right) => (left.days!.from < right.days!.from ? -1 : 1))) {
    if (days!.from > from) return false;
    if (days!.to >= asked.days.to) return true;
    if (days!.to >= from) from = nextDay(days!.to);
  }
  return false;
}

const LAST_DAY = "9999-12-31";
const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
