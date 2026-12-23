import type { WbBuilder } from "../builder.ts";
import type { WbPersonDoc, WbPersonStart } from "../kinds/person.ts";
import type { WbRowSource } from "../rows.ts";
import type { WbViewer } from "../types.ts";

/** The row of the person behind the reader's login; null — the login is nobody's. */
export const ownPerson = (rows: WbRowSource, viewer: WbViewer): WbPersonDoc | null =>
  (viewer.personId === null ? null : rows.one("person", String(viewer.personId))?.x ?? null);

export interface WbAccountStart {
  person: { code: string; displayName: string };
  username: string;
  start: WbPersonStart | null;
  /** Whether and since when it is written where to pay them. The words are in no row: a session that may read them asks Hub. */
  payoutDetails: { text: null; updatedAt: string } | null;
  submitsShift: boolean;
  serverNow: string;
}

/** «Начало» of the reader; null — their login is nobody's. */
export const accountStartBuilder: WbBuilder<Record<never, never>, WbAccountStart | null> = {
  operation: "accountStart",
  build: (rows, _query, viewer, now) => {
    const person = ownPerson(rows, viewer);
    const login = person?.logins.find((one) => one.userId === viewer.userId);
    if (person?.own === undefined || login === undefined) return null;
    const { start, payoutWrittenAt, submitsShift } = person.own;
    return {
      person: { code: person.code, displayName: person.displayName },
      username: login.username,
      start,
      payoutDetails: payoutWrittenAt === null ? null : { text: null, updatedAt: payoutWrittenAt },
      submitsShift,
      serverNow: now.toISOString(),
    };
  },
};
