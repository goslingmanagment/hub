import { moscowDayOfMs } from "../../time.ts";
import type { TeamQuestionKind, WbQuestionAsk, WbQuestionSwap } from "../kinds/question.ts";
import type { WbViewer } from "../types.ts";

/** Who reads and answers a question, and which swaps «График» shows: the one rule of the service (services/team-questions.ts) and of Workboard's rows. */

const DAY_MS = 86_400_000;
/** An answered question stays in the list for so long, an asked one in its asker's. */
export const QUESTION_RECENT_MS = 30 * DAY_MS;
/** «График» shows today's swaps and these days ahead. */
const SWAP_DAYS_AHEAD = 14;

export type QuestionReader = Pick<WbViewer, "userId" | "owner" | "personId" | "ownLogins">;

/** Whose the question is: all that says who reads it and who answers. */
export interface QuestionParties {
  asker: { userId: number };
  /** Whom it was asked of; null — the owner. */
  askedOf: { userId: number } | null;
  /** Who decides it now; null — the owner. */
  decider: { personId: number } | null;
  /** Who covers its swap. */
  coverPersonId: number | null;
}

/** Whether the reader decides it now: the rule names their person, or they are the owner. */
export const decidesQuestion = (ask: Pick<QuestionParties, "decider">, reader: QuestionReader): boolean =>
  reader.owner || (ask.decider !== null && ask.decider.personId === reader.personId);

/** Whether the reader may see the question: the owner, its asker, whoever decides it now, whom it was asked of, whoever covers its swap. */
export function readsQuestion(ask: QuestionParties, reader: QuestionReader): boolean {
  return decidesQuestion(ask, reader) || reader.ownLogins.has(ask.asker.userId)
    || (ask.askedOf !== null && reader.ownLogins.has(ask.askedOf.userId))
    || (ask.coverPersonId !== null && ask.coverPersonId === reader.personId);
}

/** A swap is shown to a team by all of its pages: one of another team's hides it. */
export const readsSwapPages = (swap: Pick<WbQuestionSwap, "pageIds">, pages: ReadonlySet<number> | null): boolean =>
  pages === null || swap.pageIds.every((id) => pages.has(id));

export interface TeamSwapAnswer {
  date: string;
  pages: string[];
  start: string;
  end: string;
  absent: { code: string; name: string };
  cover: { code: string; name: string };
  approved: boolean;
  revoked: boolean;
  canRevoke: boolean;
}

export interface TeamQuestionAnswer {
  id: number;
  kind: TeamQuestionKind;
  text: string;
  pageLabel: string;
  fan: { fanRef: string | null; name: string | null } | null;
  asker: { userId: number; name: string };
  decider: { kind: "owner" | "team_lead"; name: string };
  door: "workboard" | "extension";
  askedAt: string;
  state: "open" | "answered" | "withdrawn";
  answer: "yes" | "no" | null;
  answerText: string | null;
  answeredBy: string | null;
  answeredAt: string | null;
  seen: boolean;
  canAnswer: boolean;
  mine: boolean;
  swap: TeamSwapAnswer | null;
}

/** The swap as the reader sees it. `ask` null — they have the swap alone, and so do not decide it. */
export function teamSwapAnswer(swap: WbQuestionSwap, ask: WbQuestionAsk | null, reader: QuestionReader, now: Date): TeamSwapAnswer {
  const { date, pages, start, end, absent, cover, approved, revoked } = swap;
  const decides = ask === null ? reader.owner : decidesQuestion(ask, reader);
  return { date, pages, start, end, absent, cover, approved, revoked, canRevoke: approved && date > moscowDayOfMs(now.getTime()) && decides };
}

/** The question as its reader sees it. An open one's decider is the rule's now; an answered one keeps whom it was asked of. */
export function teamQuestionAnswer(id: number, ask: WbQuestionAsk, swap: WbQuestionSwap | null, reader: QuestionReader, now: Date): TeamQuestionAnswer {
  const { kind, text, pageLabel, fan, asker, door, askedAt, state, answer, answerText, answeredBy, answeredAt, seen } = ask;
  const decider = state === "open" ? ask.decider : ask.askedOf;
  return {
    id, kind, text, pageLabel, fan, asker,
    decider: decider === null ? { kind: "owner", name: "Владелец" } : { kind: "team_lead", name: decider.name },
    door, askedAt, state, answer, answerText, answeredBy, answeredAt, seen,
    canAnswer: state === "open" && decidesQuestion(ask, reader),
    mine: reader.ownLogins.has(asker.userId),
    swap: swap === null ? null : teamSwapAnswer(swap, ask, reader, now),
  };
}

/** The Moscow days whose swaps «График» shows at `now`, both ends in. */
export function swapDaysShown(now: Date): { from: string; to: string } {
  return { from: moscowDayOfMs(now.getTime()), to: moscowDayOfMs(now.getTime() + SWAP_DAYS_AHEAD * DAY_MS) };
}

export function swapShown(date: string, now: Date): boolean {
  const { from, to } = swapDaysShown(now);
  return date >= from && date <= to;
}

/** When `swapShown` answers otherwise next: the Moscow midnights the day comes into sight and passes at; null — it has passed. */
export function swapShownDue(date: string, now: Date): Date | null {
  const day = Date.parse(`${date}T00:00:00+03:00`);
  const next = [day - SWAP_DAYS_AHEAD * DAY_MS, day + DAY_MS].find((at) => at > now.getTime());
  return next === undefined ? null : new Date(next);
}
