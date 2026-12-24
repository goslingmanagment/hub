/**
 * One piece of a person's work, a shift or a look-in: key `<login>:<its start, ms>`. The rule that finds it is
 * apps/runtime chatter-work.ts; what a reader makes of it at a moment, wb/work.ts.
 */
export interface WbWorkDoc {
  username: string;
  /** Of who works under the login; the login itself, when it is nobody's or closed, or they left. */
  name: string;
  personId: number | null;
  kind: "shift" | "visit";
  startedAt: string;
  /** Null — it still goes on: where it stands now is counted from the moments here (`workAt`). */
  endedAt: string | null;
  /** Of one still going, the work up to its last action. */
  workedMinutes: number;
  pauses: Array<{ from: string; to: string }>;
  lastInputAt: string;
  lastBeatAt: string;
  /** Going on: the extension's minute after the last action with no other for a while (`StandingWork.silentFrom`). */
  silentFrom: string | null;
  /** In the order the person came to them. */
  pages: WbWorkPage[];
  /** The owner's logins work and sell nothing: `salesSince` of the pages is then for the cut alone (`workOnPages`). */
  holdsSales: boolean;
  /** Going on and not handed in: what it would come to closed as it is. For the person alone. */
  ifClosedNow?: { workedMinutes: number; messages: number };
  /** A lead or the owner wrote a note on its review; `waits` — it is a shift, over, and nobody did. For whoever leads a team and the owner. */
  review?: "noted" | "waits";
}

export interface WbWorkPage {
  id: number;
  label: string;
  /** 0 — only written on. */
  activeMinutes: number;
  /** 0 — only looked at. */
  messages: number;
  /** From when its sales are the work's; null — they are not. */
  salesSince: string | null;
}
