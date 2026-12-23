import type { WbBuilder } from "../builder.ts";
import { QUESTION_RECENT_MS, teamQuestionAnswer, type TeamQuestionAnswer } from "../rules/question.ts";
import type { WbViewer, WireRow } from "../types.ts";

const LIMIT = 200;

/** Of what the reader may see: what is open or answered lately for whoever decides, what was asked lately for whoever asked or covers. */
function listed(row: WireRow<"question">, viewer: WbViewer, now: Date): boolean {
  const ask = row.x.ask;
  if (ask === null) return false;
  const since = new Date(now.getTime() - QUESTION_RECENT_MS).toISOString();
  const alive = ask.state === "open" || (ask.answeredAt !== null && ask.answeredAt >= since);
  if (alive && (viewer.owner || (row.p !== undefined && viewer.ledPages.has(row.p)))) return true;
  if (alive && ask.askedOf !== null && viewer.ownLogins.has(ask.askedOf.userId)) return true;
  return ask.askedAt >= since && (viewer.ownLogins.has(ask.asker.userId) || (ask.coverPersonId !== null && ask.coverPersonId === viewer.personId));
}

/** The reader's questions, the newest first; one by its number — whatever its age, null when it is not theirs to see. */
export const teamQuestionsBuilder: WbBuilder<{ id?: number | undefined }, { questions: TeamQuestionAnswer[]; serverNow: string } | null> = {
  operation: "teamQuestions",
  build(rows, { id }, viewer, now) {
    const found = id === undefined ? rows.of("question").filter((row) => listed(row, viewer, now)) : [rows.one("question", String(id))];
    const questions = found.flatMap((row) => (row === null || row.x.ask === null ? [] : [teamQuestionAnswer(Number(row.i), row.x.ask, row.x.swap, viewer, now)]));
    if (id !== undefined && questions.length === 0) return null;
    return {
      questions: questions.sort((a, b) => (a.askedAt < b.askedAt ? 1 : a.askedAt > b.askedAt ? -1 : b.id - a.id)).slice(0, LIMIT),
      serverNow: now.toISOString(),
    };
  },
};
