import { listTeamQuestions } from "@agency_hub_core/db";
import { teamQuestionsBuilder } from "@agency_hub_core/shared";

import { NotFoundError } from "../../errors.ts";
import { readTeamQuestions } from "../../team-questions.ts";
import { rowsCheck } from "./check.ts";

export const teamQuestionsCheck = rowsCheck<{ id?: number | undefined }, Awaited<ReturnType<typeof readTeamQuestions>> | null>({
  builder: teamQuestionsBuilder,
  // The list, and by its number each question the owner has in his: this reader's and other people's.
  questions: async ({ app, now }) => [{}, ...(await listTeamQuestions(app.db, {
    askerUserIds: [], deciderUserIds: [], ownerDecides: true, since: new Date(now.getTime() - 90 * 86_400_000),
  })).slice(0, 30).map((row) => ({ id: row.id }))],
  old: (app, principal, query, now) => readTeamQuestions(app, principal, query, now).catch((error: unknown) => {
    if (error instanceof NotFoundError) return null;
    throw error;
  }),
});
