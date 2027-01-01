import type { WbNeed, WbRowSet, WbRowSource, WbWhere } from "./rows.ts";
import { parseWbCursor, WB_KIND_LANES, type WbCursor, type WbKindName, type WbViewer } from "./types.ts";

/**
 * An answer of a screen made of rows, the same on both sides: Hub makes an old GET of it, a tab draws from it with no
 * request. Pure: the same rows, question, reader and moment — the same answer, in whatever order the rows come.
 */
export interface WbBuilder<Query, Answer> {
  /** The operation of the contract it answers. */
  operation: string;
  /** What it cannot tell beside the period before it, it may tell of the period alone: its question is a `PeriodAlone`. */
  alone?: true;
  build(rows: WbRowSource, query: Query, viewer: WbViewer, now: Date): Answer;
}

export type WbBuilt<Answer> =
  /** `kinds` — what it was read from: a change of another kind changes nothing here. */
  | { ok: true; value: Answer; kinds: ReadonlySet<WbKindName> }
  /** Not all of it is in memory: load these parts and ask again; more may be asked for then. */
  | { ok: false; needs: readonly WbNeed[] };

/**
 * A builder reads as if everything were here. What is not is told by the set, and the answer made without it is thrown
 * away, so a builder names nothing beforehand and cannot forget to.
 */
export function wbBuild<Query, Answer>(
  builder: WbBuilder<Query, Answer>, set: Pick<WbRowSet, "read">, query: Query, viewer: WbViewer, now: Date, cursor?: WbCursor,
): WbBuilt<Answer> {
  const needs: WbNeed[] = [];
  const kinds = new Set<WbKindName>();
  const read = <K extends WbKindName>(kind: K, where: WbWhere) => {
    kinds.add(kind);
    const found = set.read(kind, where);
    if (found === null) needs.push({ kind, ...where });
    return found;
  };
  const rows: WbRowSource = {
    of(kind, where = {}) {
      return read(kind, where) ?? [];
    },
    one(kind, key) {
      return rows.of(kind, { keys: [key] })[0] ?? null;
    },
    resident(kind, where) {
      kinds.add(kind);
      const all = set.read(kind, where);
      // Side reads can be ahead of the last frame applied to the directory.
      const through = cursor ? parseWbCursor(cursor)?.[WB_KIND_LANES[kind]] ?? 0 : 0;
      return { whole: all !== null, through, rows: all ?? set.read(kind, where, "resident") ?? [] };
    },
    whole(kind, where) {
      return read(kind, where) !== null;
    },
  };
  try {
    const value = builder.build(rows, query, viewer, now);
    return needs.length > 0 ? { ok: false, needs: together(needs) } : { ok: true, value, kinds };
  } catch (error) {
    // It stumbled over what is not here yet.
    if (needs.length > 0) return { ok: false, needs: together(needs) };
    throw error;
  }
}

/** The rows asked for one by one, as one question a kind. */
function together(needs: readonly WbNeed[]): WbNeed[] {
  const keys = new Map<WbKindName, Set<string>>();
  const parts = needs.filter((need) => {
    if (need.keys === undefined) return true;
    const known = keys.get(need.kind) ?? new Set();
    for (const key of need.keys) known.add(key);
    keys.set(need.kind, known);
    return false;
  }).map(({ kind, pages, users, days, roster }) => ({ kind, ...(roster && { roster }), ...(pages ? { pages } : {}), ...(users ? { users } : {}), ...(days ? { days } : {}) }));
  const roster = !needs.some((part) => part.kind === "pulse" && part.keys && !part.roster);
  return [...parts, ...[...keys].map(([kind, asked]): WbNeed => ({
    kind, keys: [...asked], ...(kind === "pulse" && roster && { roster: true }),
  }))];
}
