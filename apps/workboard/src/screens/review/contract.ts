import type { ChatterSaleKind, ShiftReviewChat, ShiftReviewMessage, TeamShiftReviewResponse } from "@agency_hub_core/contracts";
import type { ChatKind, PulseMinute, ReviewWait, SalesByOrigin, SalesSplit, ShiftTotals, Silence } from "@agency_hub_core/ui/shiftReview";

/**
 * Разбор смены — the shapes of its future contract (spec §4.2): what data.ts derives today from one answer, and what
 * Hub answers in phase 2. Types and the lists' names only, no reads, so the pure parts (look.ts, sales.ts) and their
 * tests stand without the screen's data layer.
 */

/** The chat lists of the screen: «Стоит посмотреть · Без ответа · Долго ждали · Платные · Все». */
export const REVIEW_FILTERS = ["look", "unanswered", "waited", "paid", "all"] as const;
export type ReviewFilter = (typeof REVIEW_FILTERS)[number];

export type ReasonKind = "unanswered" | "waited" | "paid" | "offer" | "leak" | "repeat" | "ai" | "mark" | "note" | "sample";

/**
 * Why a chat is worth a look, said in words on its card (look.ts). A strong
 * reason (`look`) puts a chat into «Стоит посмотреть»; a weak one only says it
 * and keeps the chat in the other lists; `note` explains (a colleague's chat, a
 * fan waiting since before the shift); `sample` marks an ordinary dialog picked
 * for comparison.
 */
export interface ChatReason {
  kind: ReasonKind;
  text: string;
  /** A strong reason (D8): the chat is in «Стоит посмотреть». */
  look: boolean;
  /** Said in the outlier's colour: a fan left without an answer, the AI's service text. */
  tone?: "mark" | undefined;
  /** The message the reason is about: the chat opens there. */
  focus: string | null;
  /** How strong among reasons of its kind (a longer wait, more money): the selection keeps the strongest. */
  weight?: number;
  /** One text sent to many fans: the text, so the selection keeps one chat of it. */
  group?: string;
}

/** One row of the shift's chat index. */
export interface ReviewChatRow {
  key: string;
  pageLabel: string;
  platform: string;
  fanRef: string | null;
  fanUsername: string | null;
  fanDisplayName: string | null;
  /** The fan's net on this page, all time; null — Hub knows none. */
  lifetimeNetMills: number | null;
  /** The fan's sales in the shift that count for the chatter (`mine`, `both`), net: a split sale by its share. */
  shiftNetMills: number;
  /** Each split sale of them, oldest first: «доля $X из $Y» on that purchase. */
  splits: ReadonlyArray<{ saleRef: string; at: string; kind: ChatterSaleKind; shareMills: number; netMills: number }>;
  /** The fan's sales in the shift a colleague's shift or no shift holds, net. */
  othersNetMills: number;
  kind: ChatKind;
  /** The chatter's messages and the fan's, within the shift. */
  mine: number;
  fan: number;
  /** Of the fan's, deleted by the fan later. */
  fanDeleted: number;
  lastTenMinutes?: boolean;
  silentFromPrevious?: boolean;
  needsNoAnswer?: boolean;
  colleagues: Array<{ name: string; messages: number }>;
  /** First and last message within the shift; a fan only waiting: since when. */
  firstAt: number | null;
  lastAt: number | null;
  waitingSince: number | null;
  /** Strong first, then weak, then notes. */
  reasons: ChatReason[];
  /** In which lists the chat stands. */
  in: Record<ReviewFilter, boolean>;
  /** Sort keys of the lists: the strongest reason's rank (look.ts). */
  tier: number;
  waitSeconds: number;
  paidMills: number;
}

export interface ReviewShiftBreak {
  from: number;
  to: number;
  minutes: number;
  kind: "rest" | "away" | "away_excess";
  overrunMinutes: number;
  awayIndex: number | null;
}

export interface ReviewPausePolicy {
  breaks: ReviewShiftBreak[];
  restMinutes: number;
  restOverrunMinutes: number;
  awayCount: number;
  awayExcessCount: number;
  awayMinutes: number;
  preliminary: boolean;
}

export interface ReviewShift {
  userId: number;
  username: string;
  kind: "shift" | "visit";
  startedAt: string;
  endedAt: string;
  start: number;
  end: number;
  ongoing: boolean;
  workedMinutes: number;
  /** The start of the last minute with an action, and of the last one the extension beat in (a shift going on: idle, offline). */
  lastInputAt: string;
  lastBeatAt: string;
  pauses: Array<{ from: number; to: number }>;
  pauseMinutes: number;
  /** Classified no-send breaks under the 10 / 60 / 3 policy; null on visits or absent from older payloads. */
  pausePolicy: ReviewPausePolicy | null;
  pages: TeamShiftReviewResponse["shift"]["pages"];
  salesNetMills: number;
  previousAt: string | null;
  nextAt: string | null;
  /** The chatter's messages the archive does not hold yet, and those deleted after sending: not on the screen. */
  unarchived: number;
  deleted: number;
  serverNow: string;
}

/** A money event of the shift for the pulse: a paid message bought, a tip. */
export interface ReviewSale {
  at: number;
  chat: string;
  mills: number;
  kind: "bought" | "tip";
}

/** The shift's money beside its sales: where they came from, and what is near it but not its. */
export interface ReviewMoney {
  origins: SalesByOrigin;
  split: SalesSplit;
  /** Before the shift, no shift's: sales to the chatter's fans from the last shift's end to this one's start. */
  beforeNetMills: number;
  /** The person's money of the shift's day the rule gives them with no work to hold it (`withoutShiftSales`). */
  withoutShiftNetMills: number;
  /** The chatter's PPVs of the shift bought after it, by the shift that held each purchase (null — none; `tail` — the rule's line). */
  later: Array<{ holder: string | null; tail?: string; netMills: number }>;
  /** By the one rule (`ruleFrom`): the shift's sales no person's shift has, by their line (the pot, waiting, the owner's decision). */
  notCounted: Array<{ label: string; netMills: number }>;
}

/** `teamShiftReviewIndex` (phase 2). */
export interface ReviewIndex {
  shift: ReviewShift;
  totals: ShiftTotals;
  money: ReviewMoney;
  minutes: PulseMinute[];
  sales: ReviewSale[];
  silences: Silence[];
  chats: ReviewChatRow[];
}

/** `teamShiftReviewChat` (phase 2): one chat as it went. */
export interface ReviewTranscript {
  chat: ShiftReviewChat;
  /** Its waits, with whose they are. */
  waits: ReviewWait[];
}

export type ReviewMessage = ShiftReviewMessage;
export type { ChatKind, PulseMinute, ReviewWait, ShiftTotals, Silence };
