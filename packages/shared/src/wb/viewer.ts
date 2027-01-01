import { WB_KIND_LANES, type WbKindName, type WbRevoked, type WbViewer } from "./types.ts";

/** The reader's own rights as the tab gets them: the builders there choose as the ones of Hub do. Another person's never. */
export type WbViewerWire = {
  [Field in keyof WbViewer]: WbViewer[Field] extends ReadonlySet<number> ? number[]
    : WbViewer[Field] extends ReadonlySet<number> | null ? number[] | null
      : WbViewer[Field] extends ReadonlyMap<number, ReadonlySet<number>> ? [number, number[]][] : WbViewer[Field];
};

const list = (ids: ReadonlySet<number>) => [...ids].sort((left, right) => left - right);
const listOrAll = (ids: ReadonlySet<number> | null) => (ids === null ? null : list(ids));
const setOrAll = (ids: readonly number[] | null) => (ids === null ? null : new Set(ids));

export function packViewer(viewer: WbViewer): WbViewerWire {
  return {
    ...viewer,
    ownLogins: list(viewer.ownLogins), pages: listOrAll(viewer.pages), assignedPages: listOrAll(viewer.assignedPages),
    chatPages: listOrAll(viewer.chatPages), customsPages: listOrAll(viewer.customsPages), reportUsers: list(viewer.reportUsers),
    ledPages: list(viewer.ledPages), cardLogins: list(viewer.cardLogins), sourceBindings: listOrAll(viewer.sourceBindings),
    teamPages: list(viewer.teamPages), teamLogins: list(viewer.teamLogins),
    relatedPages: [...viewer.relatedPages].map(([page, pages]): [number, number[]] => [page, list(pages)]).sort(([left], [right]) => left - right),
  };
}

export function unpackViewer(wire: WbViewerWire): WbViewer {
  return {
    ...wire,
    ownLogins: new Set(wire.ownLogins), pages: setOrAll(wire.pages), assignedPages: setOrAll(wire.assignedPages),
    chatPages: setOrAll(wire.chatPages), customsPages: setOrAll(wire.customsPages), reportUsers: new Set(wire.reportUsers),
    ledPages: new Set(wire.ledPages), cardLogins: new Set(wire.cardLogins), sourceBindings: setOrAll(wire.sourceBindings),
    teamPages: new Set(wire.teamPages), teamLogins: new Set(wire.teamLogins),
    relatedPages: new Map(wire.relatedPages.map(([page, pages]) => [page, new Set(pages)])),
  };
}

/**
 * What the reader no longer has; none — whatever they saw is still theirs, and only what is more is to come. `after` null —
 * Hub gives them no rows any more. Rather too much than too little: a page lost for its conversations alone is named whole.
 * What their own numbers stand beside (`teamPages`, `teamLogins`) open nothing by themselves.
 */
export function wbLostBetween(before: WbViewer, after: WbViewer | null): WbRevoked[] {
  const every: WbRevoked[] = [{ kinds: Object.keys(WB_KIND_LANES) as WbKindName[] }];
  if (after === null || before.userId !== after.userId || before.role !== after.role || before.personId !== after.personId) return every;
  if ((before.owner && !after.owner) || (before.ledPages.size > 0 && after.ledPages.size === 0) || (before.cardLogins.size > 0 && after.cardLogins.size === 0)) return every;
  // Older viewers do not say which phases they held.
  if (!before.customPhases && after.customPhases) return every;
  const pages = new Set<number>();
  for (const phase of ["check", "shoot"] as const) {
    for (const page of before.customPhases?.[phase] ?? []) {
      if (!after.customPhases?.[phase].includes(page)) pages.add(page);
    }
  }
  for (const field of ["pages", "assignedPages", "chatPages", "customsPages", "ledPages"] as const) {
    const lost = lostOf(before[field], after[field]);
    if (lost === null) return every;
    for (const page of lost) pages.add(page);
  }
  // Pulse rows of a retained page can still name a contact on one of its former siblings.
  for (const [page, others] of before.relatedPages) {
    if ([...others].some((other) => !after.relatedPages.get(page)?.has(other))) pages.add(page);
  }
  const bindings = lostOf(before.sourceBindings, after.sourceBindings);
  const users = new Set((["reportUsers", "ownLogins", "cardLogins"] as const).flatMap((field) => lostOf(before[field], after[field]) ?? []));
  return [
    ...(pages.size > 0 ? [{ pages: [...pages] }] : []),
    ...(users.size > 0 ? [{ users: [...users] }] : []),
    ...(bindings === null || bindings.length > 0 ? [{ kinds: ["source", "sourceFan", "sourceSync", "sourceView"] satisfies WbKindName[] }] : []),
  ];
}

/** Null — there was everything, and nobody can name what of it went. */
function lostOf(before: ReadonlySet<number> | null, after: ReadonlySet<number> | null): number[] | null {
  if (after === null) return [];
  return before === null ? null : [...before].filter((id) => !after.has(id));
}
