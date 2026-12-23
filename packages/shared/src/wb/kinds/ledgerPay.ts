/**
 * People's pay as the agency ledger answered it, a row a month. Hub accrues nothing: it keeps the ledger's numbers and adds
 * them up as the ledger does. The keys:
 *
 *   `mirrored`             which days are here, for every reader of the ledger's rows
 *   `2026-11`              everybody's month, the owner's alone
 *   `<person id>/2026-11`  a person's own month, theirs alone, while they may see their pay
 *
 * `…Micros` are micro-dollars, kept for what is still to be added up: a sum is rounded to the cent once.
 */
export interface WbLedgerPayDoc {
  /** An earlier day is asked of the ledger itself; after the last one, the end of the current month, there is nothing yet. */
  mirrored?: { from: string; to: string };
  /** A month's row without it: Hub cannot read what the ledger answered, so the ledger is asked. */
  everyone?: WbLedgerMonth;
  /** The same; null — the ledger has no payout tab of theirs. */
  own?: WbOwnPayMonth | null;
}

export interface WbLedgerMonth {
  people: { slug: string; days: WbLedgerPayDay[]; payouts: WbLedgerPayout[] }[];
  /** What is true now and of no month: in the current month's row. */
  now: WbLedgerNow | null;
}

export interface WbLedgerPayDay {
  date: string;
  model: string;
  amountMicros: number;
  worked: boolean;
  /** Where the day came from, in the ledger's word: `sheet`, `facts`, `reports`. */
  source: string;
}

export interface WbLedgerPayout {
  date: string;
  amountMicros: number;
}

export interface WbLedgerNow {
  /** Days before it are in the opening debt, not one by one. */
  accrualFrom: string;
  /** The switches of the accruals; null — off. */
  factsFrom: string | null;
  reportsFrom: string | null;
  termsHubFrom: string | null;
  basisHubFrom: string | null;
  /** When the payout sheets were last read and the debts last rebuilt. */
  sheetsCollectedAt: string | null;
  debtsRebuiltAt: string | null;
  /** Everybody with a payout tab, in the ledger's order. */
  people: WbLedgerPersonNow[];
}

export interface WbLedgerPersonNow {
  slug: string;
  name: string;
  aliases: string[];
  status: string;
  hubUser: { userId: number; username: string } | null;
  /** Plus — the agency owes, minus — paid ahead. */
  balanceMills: number;
  openDeductionsMills: number;
  toPayMills: number | null;
  oldestUnpaidDate: string | null;
  unpaidDays: { date: string; kind: string; model: string | null; unpaidMills: number }[];
  unentered: { days: number; shareMills: number; unknown: number };
  pendingChanges: { id: number; day: string; model: string; postedMills: number; newMills: number; reason: string }[];
}

export interface WbOwnPayMonth {
  /** One a date: every model of it added up. */
  days: { date: string; amountMicros: number; paidMicros: number; unpaidMicros: number }[];
  /** What of the days came from pots; null — the ledger cannot tell. */
  potPay: { date: string; code: string; distributions: number; amountMicros: number }[] | null;
  payouts: WbLedgerPayout[];
  /** In the current month's row. */
  now: WbOwnPayNow | null;
}

export interface WbOwnPayNow {
  balanceMicros: number;
  oldestUnpaidDate: string | null;
  lastPayout: WbLedgerPayout | null;
  /** «» — not switched. */
  reportsFrom: string;
  debtsRebuiltAt: string | null;
  /** Of every month here, the newest report first. */
  deductions: WbOwnDeduction[];
}

export interface WbOwnDeduction {
  eventId: number;
  kind: "deduct" | "restore";
  date: string;
  reportDate: string;
  fanName: string;
  amountMicros: number;
  waivedMicros: number;
  state: "open" | "settled" | "returned";
  /** Not settled yet, so it is shown with any period. */
  open: boolean;
}
