/** What a member of a source is waiting for, and who holds them. */
export interface WbSourceWork {
  kind: "reply" | "first" | "follow" | "check" | "wait" | "stop" | "closed";
  reason: "incoming" | "no_contact" | "after_hi" | "quiet" | "review" | "ended" | "restricted" | "opt_out" | "dismissed" | "unknown"
    | "catching_up" | "busy" | "recent" | "attempt" | "handoff" | "no_request";
  until: string | null;
  colleague: string | null;
  revision: number;
  hold: { action: "open" | "later"; mine: boolean; by: string; until: string } | null;
}

/** A member of a source as its reader has them: `fanSourceList`'s row but for `online`, which `sourceSync` keeps. The key is `<binding>:<id>`. */
export interface WbSourceFanDoc {
  id: number;
  /** The one the review gave. Null — not reviewed: theirs follow it (`sourceNumbers`). */
  number: number | null;
  ref: string;
  name: string;
  handle: string;
  started: string | null;
  linked: string;
  closed: string | null;
  basis: "single" | "multi" | "prior" | "unknown";
  status: string | null;
  incoming: number;
  outgoing: number;
  messages: number;
  before: number;
  last: string | null;
  side: "fan" | "us" | "hi" | null;
  sender: string | null;
  lastIn: string | null;
  firstOut: string | null;
  firstSender: string | null;
  firstHi: boolean;
  lastOut: string | null;
  lastSender: string | null;
  lastHi: boolean;
  personal: number;
  today: boolean;
  mineToday: boolean;
  work: WbSourceWork;
  payments: number;
  netMills: number;
  lastPaid: string | null;
  arrival: string[];
  next: string[];
  version: string;
  reviewedAt: string | null;
  analysis: {
    group: "reply" | "check" | "lead" | "tech" | "first" | "quiet" | "end" | "rest" | "unknown";
    rank: number;
    title: string;
    reason: string;
    action: string;
    evidence: { ref: string; label: string }[];
  } | null;
  analysisOrigin: "review" | "automatic";
  waitingSince: string | null;
  archiveBehind: boolean;
}
