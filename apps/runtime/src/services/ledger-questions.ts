import type { TeamLedgerQuestionsResponse } from "@agency_hub_core/contracts";

import { ServiceUnavailableError } from "./errors.ts";
import { ledgerGet, ledgerShapeIssues, type LedgerReadApp } from "./ledger-payouts.ts";
import { ledgerQuestionsSchema, openQuestionsOf } from "./ledger-question-rules.ts";

/**
 * Workboard «Решения → Чья продажа» (the owner's): the open questions «whose is this sale» the team's chat agent asked
 * and the agency ledger keeps, read from GET /v1/questions?open=1 with Hub's payouts key, split by whom they wait for
 * (the owner, or the chatters among themselves), sums in mills. Read-only: the owner answers the agent in the chat, the
 * agent records the decision in the ledger and the question closes. A changed shape is a 503, never a wrong row; while
 * the ledger does not open the questions to Hub's key (403/404) the answer is «none yet», said once in the log.
 */

/** The questions' refusal is said in the log once per process: it stays until the ledger opens them to Hub. */
let closedSaid = false;

export async function readTeamLedgerQuestions(
  app: LedgerReadApp,
  options: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<TeamLedgerQuestionsResponse> {
  const serverNow = (options.now ?? new Date()).toISOString();
  const body = await ledgerGet(app, "/v1/questions", { open: "1" }, {
    client: "workboard-questions",
    absentOn: [403, 404],
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  if (body === undefined) {
    if (!closedSaid) {
      closedSaid = true;
      app.logger.info({}, "ledger questions: GET /v1/questions is not open to Hub's key yet; no sale questions are shown");
    }
    return { owner: [], chatters: [], questionsRead: false, serverNow };
  }
  const parsed = ledgerQuestionsSchema.safeParse(body);
  if (!parsed.success) unknownShape(app, ledgerShapeIssues(parsed.error));

  const open = openQuestionsOf(parsed.data.questions);
  if ("timeless" in open) unknownShape(app, [`questions.${open.timeless}.asked_at: not a time`]);
  return { ...open, questionsRead: true, serverNow };
}

function unknownShape(app: LedgerReadApp, issues: string[]): never {
  app.logger.warn({ issues }, "ledger questions: unexpected answer");
  throw new ServiceUnavailableError("The ledger's GET /v1/questions answered in a shape Hub does not know");
}
