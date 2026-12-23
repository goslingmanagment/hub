/**
 * The kinds of a question to whoever decides, in the form's order: скидка больше 50 %, бесплатно платное, цена кастома,
 * условия киту, подмена, опоздание; and «График» (products package W): a lead's proposal of the standing schedule, always
 * the owner's to answer.
 */
export const TEAM_QUESTION_KINDS = ["discount_over_50", "free_paid", "custom_price", "whale_terms", "swap", "late", "schedule"] as const;
export type TeamQuestionKind = (typeof TEAM_QUESTION_KINDS)[number];

/** A question to whoever decides. The key is its number, `p` — its page, `u` — the login that asked. */
export interface WbQuestionDoc {
  /** The question itself; null — this reader has only its swap, by the pages. */
  ask: WbQuestionAsk | null;
  /** «Подмена»; null — any other kind. */
  swap: WbQuestionSwap | null;
}

export interface WbQuestionAsk {
  kind: TeamQuestionKind;
  text: string;
  pageLabel: string;
  fan: { fanRef: string | null; name: string | null } | null;
  asker: { userId: number; name: string };
  /** Whom it was asked of; null — the owner. */
  askedOf: { userId: number; name: string } | null;
  /** Who decides it NOW, whoever it was asked of; null — the owner. */
  decider: { personId: number; name: string } | null;
  door: "workboard" | "extension";
  askedAt: string;
  state: "open" | "answered" | "withdrawn";
  answer: "yes" | "no" | null;
  answerText: string | null;
  answeredBy: string | null;
  answeredAt: string | null;
  /** The asker has read the answer. */
  seen: boolean;
  /** Who covers the swap: they are named in it and read it. */
  coverPersonId: number | null;
}

export interface WbQuestionSwap {
  /** The Moscow day. */
  date: string;
  pageIds: number[];
  pages: string[];
  /** `HH:MM` by Moscow time. */
  start: string;
  end: string;
  absent: { code: string; name: string };
  cover: { code: string; name: string };
  /** «Можно» wrote its lines of the schedule and they stand; `revoked` — taken back. */
  approved: boolean;
  revoked: boolean;
}
