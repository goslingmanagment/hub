/**
 * Workboard's rows as both sides know them: the server that computes and sends them, the browser that keeps them. Pure
 * types and the cursor's text; the tables are in the migration 0487, what a kind is made of in
 * apps/runtime/src/workboard/kind.ts.
 */

import type { WbWireDoc } from "./docs.ts";

/** Two independent queues of the projector: `chat` — messages, `work` — shifts and money. */
export type WbLane = "chat" | "work";

/** Every kind of row and the lane that writes it. */
export const WB_KIND_LANES = {
  page: "work", person: "work", team: "work", work: "work", sale: "work", shift: "work", shiftQuality: "work", shiftLive: "work", dayPage: "work", report: "work", reportCard: "work",
  custom: "work", customBoard: "work", customDetail: "work", finding: "work", pot: "work", matter: "work", matterCheck: "work",
  waitingOrders: "work", question: "work", heldSend: "work",
  moneyTask: "work", ledgerPay: "work", ledgerReport: "work", ledgerQuestion: "work", guide: "work",
  sourceHealth: "chat", presence: "chat", burst: "chat", pulse: "chat", pulsePage: "chat", sourceFan: "chat", source: "chat",
  sourceSync: "chat", sourceView: "chat", sourceTexts: "chat",
} as const satisfies Record<string, WbLane>;

export type WbKindName = keyof typeof WB_KIND_LANES;

/**
 * The kinds no tab holds from the start: a screen names the row it needs. One is opened at a time (a report is up to a hundred
 * kilobytes, an order's whole story ten), there are thousands of them (`pulse`), or other rows are made of them and no screen
 * shows them (`sourceTexts`, `burst`). Nor does a tab keep them for the next visit, so what is told of the time between two
 * visits (`rows?since=`) leaves them out. How much a tab holds of every other kind: apps/runtime/src/workboard/depths.ts.
 */
export const WB_ASKED_KINDS = ["report", "customDetail", "pulse", "sourceFan", "sourceSync", "sourceTexts", "burst"] as const satisfies readonly WbKindName[];
export type WbHeldKind = Exclude<WbKindName, (typeof WB_ASKED_KINDS)[number]>;

/** Who sees a row, written in the row itself: any one match is enough (`visible`, audience.ts). */
export interface WbAudience {
  all?: true;
  /** The live owner. */
  owner?: true;
  /** Whoever leads a team. */
  lead?: true;
  /** Pages of their teams, pages whose conversations are theirs to read, pages whose customs are seen, traffic sources. An empty list is seen by whoever sees every one of them. */
  pages?: readonly number[];
  chatPages?: readonly number[];
  customsPages?: readonly number[];
  bindings?: readonly number[];
  /** Pages given to a login of the role «team_lead»: the console's reads, never a chatter's. */
  managedPages?: readonly number[];
  /** The people themselves, by login and by person. */
  logins?: readonly number[];
  persons?: readonly number[];
  /** Whose shifts these are: their own logins and whoever leads a team on their pages. */
  reportOf?: readonly number[];
}

/** Who reads. In «Глазами чаттера» these are the chosen chatter's rights, and `owner` is false. */
export interface WbViewer {
  userId: number;
  role: string;
  /** Every login of the person, `userId` too. */
  ownLogins: ReadonlySet<number>;
  personId: number | null;
  owner: boolean;
  /** The pages of their teams and the ones their login was given; null — every page. */
  pages: ReadonlySet<number> | null;
  /** The pages their login was given: where they work. Null — every page. */
  assignedPages: ReadonlySet<number> | null;
  /** The pages whose conversations they read in «Реактивации»: where they work and the ones they lead. Null — every page. */
  chatPages: ReadonlySet<number> | null;
  /** Null — every one, the orders of no page too. */
  customsPages: ReadonlySet<number> | null;
  /** Present on new readers. A working page can stay while the login loses a phase on it. */
  customPhases?: { check: number[]; shoot: number[] };
  /** The logins whose shift reports they read, their own too. */
  reportUsers: ReadonlySet<number>;
  /** The pages of the teams they lead. */
  ledPages: ReadonlySet<number>;
  /** Whose card they open whatever the period: everybody of the teams they read, and themselves. Empty — «Команда» is not open to them; the owner opens every one. */
  cardLogins: ReadonlySet<number>;
  /** Null — every traffic source. */
  sourceBindings: ReadonlySet<number> | null;
  /** The team their own numbers stand beside: its pages and the logins of whoever works them. Empty — they are in none. */
  teamPages: ReadonlySet<number>;
  teamLogins: ReadonlySet<number>;
  /** A page → the pages of the same model open to them. */
  relatedPages: ReadonlyMap<number, ReadonlySet<number>>;
}

/** A row on the wire: kind, key, page, user, day, revision and what `forViewer` left for this reader (`WbWireDocs`). */
export interface WireRow<K extends WbKindName = WbKindName> {
  k: K;
  i: string;
  p?: number;
  u?: number;
  d?: string;
  r: number;
  x: WbWireDoc<K>;
}

/** The row is no more, or is no longer this reader's. */
export interface WireGone {
  k: WbKindName;
  i: string;
  r: number;
  del: 1;
}

export type WireChange = WireRow | WireGone;

/** Up to which revision of each lane a tab has seen. The revisions count changes and say nothing of anybody's data. */
export type WbCursor = `c:${number}.w:${number}`;

export function wbCursorOf(revs: Readonly<Record<WbLane, number>>): WbCursor {
  return `c:${revs.chat}.w:${revs.work}`;
}

/** The two revisions of a cursor; null — not one. */
export function parseWbCursor(text: string): Record<WbLane, number> | null {
  const match = /^c:(\d{1,15})\.w:(\d{1,15})$/.exec(text);
  return match === null ? null : { chat: Number(match[1]), work: Number(match[2]) };
}

/** What the header of a screen may say of the data's age. */
export interface WbHealth {
  /** The kinds not «сверено» now, and the moment their data is surely right for.
   *  `inherited` — the kind itself checked out. Only the rows it was built from are in doubt. */
  unverified: { kind: WbKindName; asOf: string; inherited?: true }[];
  /** Kinds being computed anew by another formula. */
  rebuilding: WbKindName[];
  ledger: { ok: boolean; asOf: string | null };
}

/**
 * One frame of the stream, and one entry of its JSON form. After `resync`, `bye`, `revoke: all` and an `upgrade` that is
 * not compatible Hub says nothing more and closes; the reader does what the word says and opens another.
 */
export type WbEvent =
  /** `cursor` — where the frames start: the reader's own, or Hub's when they came with none. */
  | { t: "hello"; epoch: string; cursor: WbCursor; build: string; schema: number; now: string; health: WbHealth }
  /**
   * Whole revisions only. `prev` is the reader's cursor before it: another one — a frame was lost, and they ask anew.
   * Changes of nobody's concern here move the cursor with an empty list.
   */
  | { t: "rows"; prev: WbCursor; cursor: WbCursor; changes: WireChange[]; at: string }
  | { t: "state"; health: WbHealth }
  /** Every five seconds. `cursor` is the reader's own. `dirtyMs` — how far the rows of a lane may be behind the data. */
  | { t: "beat"; cursor: WbCursor; now: string; dirtyMs: Record<WbLane, number> }
  /** Something is taken from the reader: forget the rows at once. `all` — the sign-in is no more. */
  | { t: "revoke"; what: "all" | WbRevoked }
  /**
   * Ask for the rows anew and put them in place of these; then the stream from their cursor. `rights` without a `revoke` — they
   * have more now, or were away and Hub does not know what they had: the answer's `viewer` says whether that is less.
   */
  | { t: "resync"; why: WbResyncWhy }
  /** The page's code is of another build. Not compatible: it does not read this Hub's rows. */
  | { t: "upgrade"; build: string; compatible: boolean }
  /** Hub restarts, or has no room for one more reader. */
  | { t: "bye"; retryMs: number };

/** What a reader has lost. A tab forgets every row it has: one of several pages is named by none of them. */
export type WbRevoked = { pages: number[] } | { users: number[] } | { kinds: WbKindName[] };

export type WbResyncWhy =
  /** The revisions were counted anew. */
  | "epoch"
  /** The reader slept longer than what is gone is remembered. */
  | "floor"
  | "too_many"
  /** The reader sees other rows than before. */
  | "rights"
  /** Other kinds are served from the rows than before. */
  | "kinds"
  /** A frame could not be made. */
  | "lost";
