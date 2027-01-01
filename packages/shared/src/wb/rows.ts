import { WB_MONEY_RULE_KEY } from "./kinds/dayPage.ts";
import type { WbKindName, WireChange, WireRow } from "./types.ts";

/** A journal row answers a range. A read of that shift by key asks for its full visible parts. */
export function isWbShiftSummary(row: WireRow | undefined): boolean {
  return row?.k === "shiftQuality" && typeof row.x === "object" && row.x !== null && "journal" in row.x;
}

export function isWbPulseRoster(row: WireRow | undefined): boolean {
  return row?.k === "pulse" && (row as WireRow<"pulse">).x.reading === null;
}

/** Which rows of a kind: every condition given has to hold, none given — all of them. */
export interface WbWhere {
  /** A Pulse reader accepting rows without the conversation analysis. Coverage still concerns the same keys. */
  roster?: true;
  keys?: readonly string[];
  pages?: readonly number[];
  /** A sale matches any user with a share, even when two of the person's logins share one sale. */
  users?: readonly number[];
  /** Moscow days, both ends in. A sale belongs to its purchase day and every dated credit. */
  days?: { from: string; to: string };
}

/** A sale has no single row user. Its shares determine its place in every personal read. */
function usersOf(row: WireRow): readonly number[] {
  if (row.k === "sale") return (row as WireRow<"sale">).x.home?.shares.map(({ userId }) => userId) ?? [];
  return row.u === undefined ? [] : [row.u];
}

/** A report can count a share weeks after the purchase. Keep the row until its last day is evicted. */
function daysOf(row: WireRow): string[] {
  const days = row.d === undefined ? [] : [row.d];
  if (row.k === "sale") {
    for (const share of (row as WireRow<"sale">).x.home?.shares ?? []) {
      const day = share.day ?? share.counted;
      if (day !== undefined && !days.includes(day)) days.push(day);
    }
    if (days.length > 1) days.sort();
  }
  return days;
}

const PERIOD_KINDS = new Set<WbKindName>(["work", "sale", "shift", "shiftQuality", "reportCard", "ledgerReport"]);

/** Date intervals the background walk and an explicit analytics read can share. */
export function wbPeriodRead({ kind, days, keys }: WbNeed): boolean {
  return !!days && !keys && PERIOD_KINDS.has(kind);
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
  /** Keep only the revision of an evicted row until neither a late answer nor the stream can undo a move. */
  evicted?: Map<string, number>;
  /** One slot per row in the eviction order, plus the earlier dates of a split or deferred sale. */
  byDay: Map<string, Set<string>>;
  earlier?: Map<string, Set<string>>;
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

  /** A keyed read can know a later revision for one fan than the last complete page. */
  pulseThrough(page: number): number | undefined {
    return this.kinds.get("pulse")?.through?.get(page);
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
      if (change.r < Math.max(known?.r ?? 0, kept.gone.get(change.i) ?? 0, kept.evicted?.get(change.i) ?? 0)) continue;
      kept.evicted?.delete(change.i);
      if ("del" in change) {
        kept.gone.set(change.i, change.r);
        if (known === undefined) continue;
        this.forget(kept, known);
      } else {
        // An earlier snapshot cannot restore a missing key. It may supply the omitted
        // reading of a key still present at exactly the same revision.
        const enrich = known?.r === change.r && isWbPulseRoster(known) && !isWbPulseRoster(change);
        if (!enrich && change.p !== undefined && change.r <= (kept.through?.get(change.p) ?? -1)) continue;
        if (!enrich && known?.r === change.r && !(isWbShiftSummary(known) && !isWbShiftSummary(change))) continue;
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
   * A removed row is neither gone nor known by key. Only forget its revision through what all readers have seen.
   */
  trim(max: number, keepFrom: (kind: WbKindName) => string, forgetThrough: (kind: WbKindName) => number = () => Infinity): Set<WbKindName> {
    for (const [kind, { evicted }] of this.kinds) {
      if (!evicted?.size) continue;
      const through = forgetThrough(kind);
      if (through > 0) for (const [key, rev] of evicted) if (rev <= through) evicted.delete(key);
    }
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
      const through = forgetThrough(kind);
      for (const key of old) {
        const row = kept.rows.get(key)!;
        if (row.r > through) (kept.evicted ??= new Map()).set(key, row.r);
        this.forget(kept, row);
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

  /**
   * Ask for the missing days of a batch. Only completed sets can stand in for days, never individual rows.
   * Keep the original questions in the loader: only read() of the whole question releases a waiting sum.
   */
  missingDays(needs: readonly WbNeed[]): WbNeed[] {
    const planned: WbNeed[] = [];
    // A broad part can stand in for the same days of one login, never the reverse. Plan it first,
    // even if the personal component rendered first. Keep other kinds in their original order.
    const dated = needs.filter((part) => part.days && !part.keys);
    const done = new Set<WbKindName>();
    for (const original of needs) {
      if (!original.days || original.keys) {
        planned.push(original);
        continue;
      }
      const { kind } = original;
      if (done.has(kind)) continue;
      done.add(kind);
      const whole = this.kinds.get(kind)?.whole ?? [];
      const parts: WbNeed[] = [];
      for (const need of dated.filter((part) => part.kind === kind).sort(widerFirst)) {
        const gaps = uncovered([...whole, ...parts], need);
        // Long trails of single days must not fan out into dozens of SQL reads and long URLs.
        for (const gap of gaps.length > 3 ? [need] : gaps) {
          const last = parts.at(-1);
          if (last && sameScope(last, gap) && last.days!.to < gap.days!.from && nextDay(last.days!.to) === gap.days!.from) {
            last.days = { from: last.days!.from, to: gap.days!.to };
          } else parts.push({ ...gap });
        }
      }
      planned.push(...parts);
    }
    return planned;
  }

  /** Completed questions for the next background portion. Give periods the address space first.
   * Neither loose rows nor keyed reads (except the rule itself) ever stand for a set. */
  heldForTier(): WbNeed[] {
    const ranges: WbNeed[] = [];
    const exact: WbNeed[] = [];
    for (const [kind, kept] of this.kinds) {
      if (kind === "dayPage" && kept.asked.has(WB_MONEY_RULE_KEY)) exact.push({ kind, keys: [WB_MONEY_RULE_KEY] });
      if (covered(kept.whole, {})) exact.push({ kind });
      for (const part of kept.whole) {
        if (part.days && part.days.from !== part.days.to) ranges.push({ kind, ...part });
      }
    }
    // Merge adjacent or overlapping days without changing what the live tab can answer.
    return [...new WbRowSet().missingDays(ranges), ...exact];
  }

  /** The rows of the part; null — the part is not here whole. */
  read<K extends WbKindName>(kind: K, where: WbWhere = {}, inspect?: "resident"): readonly WireRow<K>[] | null {
    if (emptyWindow(where)) return [];
    const kept = this.kinds.get(kind);
    if (kept === undefined) return null;
    const { keys, ...part } = where;
    if (!inspect) {
      if (keys === undefined) {
        if (!covered(kept.whole, part)) return null;
      } else if (kind === "shiftQuality" && keys.some((key) => isWbShiftSummary(kept.rows.get(key)))) {
        return null;
      } else if (keys.some((key) => !kept.rows.has(key) && !kept.asked.has(key) && !kept.gone.has(key)) && !covered(kept.whole, part)) {
        return null;
      }
    }
    const selected = this.candidates(kept, where).filter((row): row is WireRow<K> => wbMatches(row, where));
    // Whether a page is rich enough for Dialogues can change with any side read or live update.
    return !inspect && kind === "pulse" && !where.roster && selected.some(isWbPulseRoster) ? null : selected;
  }

  /** The smallest list the conditions name. */
  private candidates(kept: Kept, where: WbWhere): readonly WireRow[] {
    const rows = (keys: Iterable<string>) => [...keys].flatMap((key) => kept.rows.get(key) ?? []);
    if (where.keys !== undefined) return rows(new Set(where.keys));
    // A split can belong to two of the requested logins. Count that sale once.
    if (where.users !== undefined) return rows(new Set(where.users.flatMap((user) => [...(kept.byUser.get(user) ?? [])])));
    if (where.days !== undefined) {
      const { from, to } = where.days;
      const selected = new Set<string>();
      for (const index of kept.earlier ? [kept.byDay, kept.earlier] : [kept.byDay]) {
        for (const [day, keys] of index) if (day >= from && day <= to) for (const key of keys) selected.add(key);
      }
      return rows(selected);
    }
    if (where.pages !== undefined) return where.pages.flatMap((page) => rows(kept.byPage.get(page) ?? []));
    return [...kept.rows.values()];
  }

  private placesOf(kept: Kept, row: WireRow): [Map<string | number, Set<string>>, string | number][] {
    const places: [Map<string | number, Set<string>>, string | number][] = [];
    const days = daysOf(row);
    const last = days.pop();
    if (last !== undefined) places.push([kept.byDay as Map<string | number, Set<string>>, last]);
    for (const day of days) places.push([(kept.earlier ??= new Map()) as Map<string | number, Set<string>>, day]);
    if (row.p !== undefined) places.push([kept.byPage as Map<string | number, Set<string>>, row.p]);
    for (const user of usersOf(row)) places.push([kept.byUser as Map<string | number, Set<string>>, user]);
    return places;
  }

  private forget(kept: Kept, row: WireRow): void {
    kept.rows.delete(row.i);
    for (const [index, value] of this.placesOf(kept, row)) index.get(value)?.delete(row.i);
  }
}

export function wbMatches(row: WireRow, { pages, users, days }: WbWhere): boolean {
  return (pages === undefined || (row.p !== undefined && pages.includes(row.p)))
    && (users === undefined || usersOf(row).some((user) => users.includes(user)))
    && (days === undefined || daysOf(row).some((day) => day >= days.from && day <= days.to));
}

function sameScope(a: WbWhere, b: WbWhere): boolean {
  const same = (x?: readonly number[], y?: readonly number[]) =>
    x === y || (!!x && !!y && x.every((id) => y.includes(id)) && y.every((id) => x.includes(id)));
  return same(a.pages, b.pages) && same(a.users, b.users);
}

function widerFirst(a: WbWhere, b: WbWhere): number {
  const width = (ids?: readonly number[]) => ids ? new Set(ids).size : Infinity;
  return width(b.pages) - width(a.pages) || width(b.users) - width(a.users)
    || a.days!.from.localeCompare(b.days!.from) || b.days!.to.localeCompare(a.days!.to);
}

/** Missing days of this exact scope. Keep the original question for keys or an unbroken range. */
export function wbDaysOutside(whole: readonly WbNeed[], need: WbNeed): WbNeed[] {
  if (!need.days || need.keys) return [need];
  const gaps = uncovered(whole.filter((part) => part.kind === need.kind && part.days && !part.keys), need);
  // Like missingDays, cap fragmentation of a request and its continuation.
  return gaps.length > 3 ? [need] : gaps;
}

/** A journal ending before the first eligible sale has no sale days, even in a cold tab. */
function emptyWindow({ days }: WbWhere): boolean {
  return days !== undefined && days.from > days.to;
}

function covered(whole: readonly WbWhere[], asked: WbWhere): boolean {
  return uncovered(whole, asked).length === 0;
}

/** Whole parts may cover successive days, but each must include all the requested pages and users. */
function uncovered<T extends WbWhere>(whole: readonly WbWhere[], asked: T): T[] {
  if (emptyWindow(asked)) return [];
  const among = (part: readonly number[] | undefined, want: readonly number[] | undefined) =>
    part === undefined || (want !== undefined && want.every((id) => part.includes(id)));
  const intervals = [];
  for (const part of whole) {
    if (!among(part.pages, asked.pages) || !among(part.users, asked.users)) continue;
    if (!part.days) return [];
    if (!asked.days || part.days.to < asked.days.from || part.days.from > asked.days.to) continue;
    if (part.days.from <= asked.days.from && part.days.to >= asked.days.to) return [];
    intervals.push(part.days);
  }
  if (!asked.days || !intervals.length) return [asked];
  const gaps: T[] = [];
  let from = asked.days.from;
  for (const days of intervals.sort((a, b) => a.from < b.from ? -1 : a.from > b.from ? 1 : 0)) {
    if (days.to < from) continue;
    if (days.from > from) gaps.push({ ...asked, days: { from, to: previousDay(days.from) } });
    if (days.to >= asked.days.to) return gaps;
    from = nextDay(days.to);
  }
  gaps.push({ ...asked, days: { from, to: asked.days.to } });
  return gaps;
}

const LAST_DAY = "9999-12-31";
const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const previousDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
