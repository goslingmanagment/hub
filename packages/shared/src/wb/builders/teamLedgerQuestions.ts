import type { WbBuilder } from "../builder.ts";
import type { WbLedgerQuestion } from "../kinds/ledgerQuestion.ts";

export interface WbTeamLedgerQuestions {
  owner: WbLedgerQuestion[];
  chatters: WbLedgerQuestion[];
  questionsRead: boolean;
  serverNow: string;
}

/** The open questions «whose is this sale»; null — the rows do not answer, the ledger does. */
export const teamLedgerQuestionsBuilder: WbBuilder<Record<never, never>, WbTeamLedgerQuestions | null> = {
  operation: "teamLedgerQuestions",
  build: (rows, _query, _viewer, now) => {
    const questions = rows.one("ledgerQuestion", "open")?.x.questions;
    return questions === undefined ? null : { ...questions, questionsRead: true, serverNow: now.toISOString() };
  },
};
