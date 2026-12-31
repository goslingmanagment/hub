/** One sale and all that is said of it: whose it is, who counts it, what is disputed, decided, taken back. The key is Hub's id of it. */
export interface WbSaleDoc {
  pageLabel: string;
  platform: string;
  /** subscription, tip, message_purchase, post_purchase, stream_tip. */
  kind: string;
  at: string;
  netMills: number;
  fan: { ref: string | null; displayName: string | null; username: string | null; alias: string | null } | null;
  /** Null — the rule has not placed it yet. */
  home: WbSaleHome | null;
  /** The decision that stands above the rule. */
  decision: WbSaleDecision | null;
  /** What people say of it, the newest first; a word taken back is not here. */
  claims: WbSaleClaim[];
  /** The handed-in reports that name it, in the order they were handed in. */
  reports: WbSaleReport[];
  /** A chargeback or a refund of it, as this reader sees it: a chatter — their own part alone. */
  reversal: WbSaleReversal | null;
  /** Its way through a pot. The owner's alone. */
  pot: { distributedMills: number; absorbedMills: number; held: boolean } | null;
}

/** All the inputs of Workboard's saleOfRow and pagesOfOwn. The journal counts shares, never a draft decision. */
export type WbJournalSale = Pick<WbSaleDoc, "pageLabel" | "platform" | "kind" | "at" | "netMills"> & {
  fan: Pick<NonNullable<WbSaleDoc["fan"]>, "ref" | "displayName" | "username"> | null;
  home: { kind: string; shares: Pick<WbSaleShare, "userId" | "workRef" | "mills" | "day" | "counted">[] } | null;
};

export function journalOfSale({ pageLabel, platform, kind, at, netMills, fan, home }: WbSaleDoc): WbJournalSale {
  return {
    pageLabel, platform, kind, at, netMills,
    fan: fan && { ref: fan.ref, displayName: fan.displayName, username: fan.username },
    home: home && {
      kind: home.kind,
      shares: home.shares.map(({ userId, workRef, mills, day, counted }) => ({
        userId, workRef, mills, ...(day !== undefined && { day }), ...(counted !== undefined && { counted }),
      })),
    },
  };
}

export interface WbSaleHome {
  /** shift, visit, pot, waiting, decide, nobody, before_rule… (sale-rule.ts) */
  kind: string;
  reason: string;
  pot: string | null;
  waitsUntil: string | null;
  shares: WbSaleShare[];
}

export interface WbSaleShare {
  userId: number;
  /** The work that holds it, `<userId>:<startedAt>`, and its shift. */
  workRef: string | null;
  shiftId: number | null;
  percent: number;
  mills: number;
  /** The person's money of this day, whatever work held the sale: a delivered share, one another shift's report counts. */
  day?: string;
  /** The day of the holding shift's own report, which counts it. */
  counted?: string;
}

export interface WbSaleDecision {
  /** split, nobody, pot, off_platform. */
  kind: string;
  shares: { userId: number; percent: number }[];
  pot: string | null;
  source: string;
  saidBy: string | null;
  /** Null — the reader has no part in the sale: whose it is they see, how it was settled they do not. */
  inside: {
    id: number;
    outcome: string;
    /** The dispute's line: 1 — the chatters themselves, 2 — the arbiter, 3 — the owner or the lead. */
    line: number | null;
    decidedAt: string;
    decidedBy: number | null;
    movedBy: number | null;
    replaces: number | null;
    deliveries: WbSaleDelivery[];
  } | null;
  /** Why, in the owner's words. The owner's alone. */
  note: string | null;
}

export interface WbSaleDelivery {
  userId: number;
  state: string;
  shiftId: number | null;
  /** The report that counted it. */
  reportDate: string | null;
  /** The report day of the open shift it waits in. */
  shiftReportDate: string | null;
  /** Handed to the owner to land. */
  ownerSince: string | null;
}

export interface WbSaleClaim {
  /** asked, agreed, owner, decided. */
  state: string;
  /** Whose answer it waits for. */
  side: number | null;
  /** Null — the reader has no part in the sale. */
  inside: {
    id: number;
    kind: string;
    claimant: number | null;
    /** mine, share. */
    statement: string | null;
    shareWith: number | null;
    claimedAt: string;
    answer: string | null;
    escalatedWhy: string | null;
    decisionId: number | null;
    /** Settled by the claimant's word alone. */
    silenceAt: string | null;
    /** The arbiter answers until then. */
    arbiterUntil: string | null;
  } | null;
}

export interface WbSaleReport {
  handinId: number;
  shiftId: number;
  userId: number;
  reportDate: string;
  version: number;
  submittedAt: string;
  disputed: boolean;
  /** Another report of the person holds it: here it counts nothing. */
  alreadyIn: boolean;
  /** Null — the reader has no part in the sale: which report holds it they see, what stands there they do not. */
  inside: { amountMills: number; claimedMills: number; statement: string | null } | null;
}

export interface WbSaleReversal {
  reversalId: number;
  kind: string;
  status: string;
  fanName: string | null;
  deductedBaseMills: number;
}
