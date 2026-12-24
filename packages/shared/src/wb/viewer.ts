import type { WbViewer } from "./types.ts";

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
