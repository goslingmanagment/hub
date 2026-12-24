import type { WbKindName } from "./types.ts";

/**
 * What a screen is made of, as the reads asked of Hub on the spot know it. `sales` — the pages' sales, whose they are, what
 * is said and decided about them, their reversals; `shifts` — who works now; `sent` — messages written by the team (at most
 * once in 15 seconds); `pulse` — tasks, held chats, holds; `customs` — the customs and their findings; `report` — shift
 * reports; `matters` — what waits for the reader; `people` — the registry and the schedule.
 */
export const WB_TOPICS = ["sales", "shifts", "sent", "pulse", "customs", "report", "matters", "people"] as const;
export type WbTopic = (typeof WB_TOPICS)[number];

/** The topics a changed row of a kind stands for: in a tab that hears the stream, and for whoever still asks «what changed». */
export const WB_TOPICS_OF: Readonly<Record<WbKindName, readonly WbTopic[]>> = {
  page: ["people"], person: ["people"], team: ["people", "shifts"],
  work: ["shifts"], shift: ["shifts"], guide: ["shifts"],
  shiftQuality: ["sent"], shiftLive: ["sent"],
  sale: ["sales"], dayPage: ["sales"], pot: ["sales"], moneyTask: ["sales", "matters"],
  report: ["report"], reportNote: ["report"],
  custom: ["customs"], customBoard: ["customs"], customDetail: ["customs"], finding: ["customs"],
  matter: ["matters"], matterCheck: ["matters"], waitingOrders: ["matters"], question: ["matters"], heldSend: ["matters"], ledgerQuestion: ["matters"],
  pulse: ["pulse"], pulsePage: ["pulse"], sourceFan: ["pulse"], source: ["pulse"],
  // The ledger's answers are its own; a stopped page, a fan's presence, the walks of a source and the reader's own marks on
  // it change no read.
  ledgerPay: [], ledgerReport: [], sourceHealth: [], presence: [], sourceSync: [], sourceView: [],
  // On no wire.
  sourceTexts: [], burst: [],
};

/** Of a kind this build does not know yet: nothing it reads is made of it. */
export const topicsOfKinds = (kinds: Iterable<WbKindName>): WbTopic[] => [...new Set([...kinds].flatMap((kind) => WB_TOPICS_OF[kind] ?? []))];
