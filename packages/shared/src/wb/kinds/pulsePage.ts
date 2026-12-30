import type { WbPulseQueue } from "./pulse.ts";

interface Trial { attempts: number; replies: number; members: number }

interface Outreach { attempts: number; fans: number; replies: number; returned: number; pending: number }

/** What the team's first words to silent fans came to in 30 days (runtime services/fan-pulse-report.ts). */
export interface WbPulseContacts { from: string; eligible: number; total: Outreach; team: (Outreach & { name: string | null })[] }

/** How the rules of «Пульс» would have done on the page's own past (`fanPulseList`). */
export interface WbPulseCalibration {
  /** The owner's alone, with how many of the page's fans stand where now. */
  reach?: (WbPulseContacts & { waiting: number; backlog: number; priority: number; archiveChecks: number }) | undefined;
  from: string; cut: string; until: string; excluded: number;
  restarts?: { sparse: Trial; occasional: Trial; frequent: Trial } | undefined;
  windows: {
    group: "all" | "early" | "late" | "paid" | "tip" | "unpaid" | "active" | "sparse";
    total: Trial; before: Trial; after: Trial;
  }[];
  weeks: {
    observations: number; silent: number; fans: number;
    pulse: number[]; fixed3: number[]; fixed7: number[]; personal: number[]; early: number[];
  }[];
  paymentTests: {
    turns: boolean; periods: number; days: number; members: number;
    fanFirst: number; teamFirst: number; quiet: number; tied: number; paid: number; replied: number;
    earlier: number; earlierFirst: number; later: number; laterFirst: number;
  }[];
  sunday: string;
}

/** A page's figures without a single fan. */
export interface WbPulseStanding {
  total: number; loaded: number; legacy: number; service: number; awards: number; zero: number; legacyTotal: number;
  tiers: { total: number; unavailable: number }[];
  /** Fans in «Пульс» and, of them, with a chat; `visible…` — of those the page sees. */
  fans: number; chats: number; visibleChats: number;
}

/** The short queues a page is mostly opened for: its figures name who is in them. None of them turns by the clock alone, only with the fan's row. */
export const WB_PULSE_NAMED = ["shift", "risk", "answer"] as const satisfies readonly WbPulseQueue[];
export type WbPulseNamedQueue = (typeof WB_PULSE_NAMED)[number];

/** A page's «Пульс» for one reader. The key is the page's id. */
export interface WbPulsePageDoc extends WbPulseStanding {
  counts: Record<WbPulseQueue, number>;
  /** Everybody in a short queue, with their place in the standings: numbers alone, the fan is a row of `pulse`. Absent — too many, not counted yet or restored from disk. */
  named?: { [Queue in WbPulseNamedQueue]?: [member: number, rank: number][] };
  /** The places of the standings held by those who are no fans of the list (the agency's own pages, prizes, nothing paid). */
  skipped: { active: number[]; legacy: number[] };
  /** As of the last Moscow midnight; null — to whoever does not read every page of the model. */
  calibration: Omit<WbPulseCalibration, "reach"> | null;
  /** As of the same midnight: the owner's alone. */
  contacts?: WbPulseContacts | undefined;
}
