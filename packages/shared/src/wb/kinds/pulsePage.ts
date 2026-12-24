import type { WbPulseQueue } from "./pulse.ts";

interface Trial { attempts: number; replies: number; members: number }

/** How the rules of «Пульс» would have done on the page's own past (`fanPulseList`). */
export interface WbPulseCalibration {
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

/** A page's «Пульс» for one reader. The key is the page's id. */
export interface WbPulsePageDoc extends WbPulseStanding {
  counts: Record<WbPulseQueue, number>;
  /** The places of the standings held by those who are no fans of the list (the agency's own pages, prizes, nothing paid). */
  skipped: { active: number[]; legacy: number[] };
  /** As of the last Moscow midnight; null — to whoever does not read every page of the model. */
  calibration: WbPulseCalibration | null;
}
