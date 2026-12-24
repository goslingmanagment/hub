import type { WbRowSource } from "../rows.ts";

/** What the owner alone decides about money, a row a question: `off:<report>`, `dec:<decision>`, `rev:<reversal>`, `nobody:<sale>`, `wait:<decision>`, `to`. */
export type WbMoneyTaskDoc =
  | { task: "off"; report: WbOffPlatformReport }
  | { task: "dec"; from: string | null; decision: WbUnlinkedDecision }
  /** `contentHash` — what the owner decides on (`reversalContentHash`). */
  | { task: "rev"; event: WbReversalEvent; deducted: string[]; contentHash: string }
  | { task: "nobody"; day: string; sale: WbNobodySale | null }
  | { task: "wait"; decision: WbWaitingDecision }
  | { task: "to"; people: WbSaleRecipient[] };

/** The questions of one sort. */
export const moneyTasks = <T extends WbMoneyTaskDoc["task"]>(rows: WbRowSource, task: T): Extract<WbMoneyTaskDoc, { task: T }>[] =>
  rows.of("moneyTask").flatMap(({ x }) => (x.task === task ? [x as Extract<WbMoneyTaskDoc, { task: T }>] : []));

export interface WbTaskSale {
  transactionId: number;
  pageLabel: string;
  platform: string;
  kind: string;
  occurredAt: string;
  netMills: number;
  fan: { fanRef: string | null; name: string | null; username: string | null };
}

/** A handed-in report with «мимо площадки» the owner has not answered. */
export interface WbOffPlatformReport {
  shiftId: number;
  person: { userId: number; name: string };
  reportDate: string;
  pages: string[];
  totalMills: number;
  lines: { id: number; amountMills: number; fromWhom: string; whatFor: string; addedAt: string }[];
}

/** A decision carried over from the ledger with no sale to it, and the sales it may be of. */
export interface WbUnlinkedDecision {
  id: number;
  ledgerDecisionId: number | null;
  pageLabel: string | null;
  words: string;
  saidBy: string | null;
  shares: { userId: number; name: string; percent: number }[];
  kind: "split" | "nobody" | "pot" | "off_platform";
  candidates: WbTaskSale[];
}

/** A sale nobody holds, claims or was given. */
export interface WbNobodySale extends WbTaskSale {
  home: string;
  words: string;
  suggestion: { personId: number; userId: number; code: string; name: string } | null;
}

/** A sale given away whose shares wait for their people's reports. */
export interface WbWaitingDecision extends WbTaskSale {
  decisionId: number;
  recipients: { userId: number; name: string; code: string | null; isLeft: boolean; percent: number }[];
  decidedAt: string;
  note: string | null;
}

/** Whom the owner may give a sale to. */
export interface WbSaleRecipient {
  userId: number;
  code: string;
  name: string;
  workingPageLabels: string[];
}

/** A chargeback or a refund and what may be taken back of whom. */
export interface WbReversalEvent {
  reversalId: number;
  transactionId: number;
  pageId: number;
  pageLabel: string;
  modelSlug: string;
  modelName: string;
  platform: "onlyfans" | "fansly";
  kind: "chargeback" | "refund";
  saleKind: string;
  saleOccurredAt: string;
  saleGrossMills: number;
  saleNetMills: number;
  reversedAt: string | null;
  firstSeenAt: string;
  isHistorical: boolean;
  fanRef: string | null;
  fanName: string | null;
  fanUsername: string | null;
  customOrderCode: string | null;
  customOrderState: string | null;
  pending: boolean;
  mode: "pending" | "deduct" | "agency";
  decidedAt: string | null;
  targets: WbReversalTarget[];
  /** In an answer made of the rows alone. */
  contentHash?: string | undefined;
}

export interface WbReversalTarget {
  target: "person" | "pot";
  personId: number | null;
  personCode: string | null;
  personName: string | null;
  personDeparted: boolean;
  reportDate: string | null;
  shiftId: number | null;
  shiftComment: string | null;
  potId: number | null;
  potCode: string | null;
  potName: string | null;
  potState: "open" | "closed" | null;
  countedBaseMills: number;
  departedShareMills: number;
  maxBaseMills: number;
  activeDeductionId: number | null;
  activeBaseMills: number | null;
  absorbedMills: number;
  outstandingMills: number;
  /** The pay it comes to is Ledger's live word: Hub adds it to the answer, a row never has it. */
  quote: null;
}
