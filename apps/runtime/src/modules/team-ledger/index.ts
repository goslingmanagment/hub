import {
  routeSchemas, TEAM_LEDGER_REPORTS_MAX_DAYS, type TeamLedgerPayoutsResponse, type TeamLedgerQuestionsResponse, type TeamLedgerReportsResponse,
} from "@agency_hub_core/contracts";
import { teamLedgerPayoutsBuilder, teamLedgerQuestionsBuilder, teamLedgerReportsBuilder } from "@agency_hub_core/shared";

import { readTeamLedgerMonth } from "../../services/ledger-month.ts";
import { checkWindow, readLedgerPayoutPrepare, readLedgerPayouts } from "../../services/ledger-payouts.ts";
import { readTeamLedgerPayoutPerson } from "../../services/ledger-person-pay.ts";
import { readTeamLedgerQuestions } from "../../services/ledger-questions.ts";
import { readTeamLedgerReports } from "../../services/ledger-team-reports.ts";
import { fromLedgerRows } from "../../workboard/ledger-read.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";

interface Window { from: string; to: string }

/**
 * Workboard «Выплаты» from the agency ledger (`teamLedgerPayouts`, ledger
 * release 2): the chatters' accrued, paid and owed pay, read from the ledger
 * with Hub's payouts key; and every chatter's shift reports (`teamLedgerReports`):
 * the pay base the ledger reads from the posts, the drafts, the posts it could
 * not use; and the open questions «whose is this sale» (`teamLedgerQuestions`). Owner session only (the routes'
 * auth); nothing is written anywhere.
 */
export function registerTeamLedgerRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requirePrincipal } = ctx.auth;

  server.get("/api/v1/team/ledger-payouts", { schema: routeSchemas.teamLedgerPayouts }, async (request) => {
    checkWindow(request.query.from, request.query.to);
    return fromLedgerRows<Window, TeamLedgerPayoutsResponse>(appContext, await requirePrincipal(request), teamLedgerPayoutsBuilder, request.query,
      () => readLedgerPayouts(appContext, request.query));
  });

  // One person's payout brief (ledger L5): the transfer, the lines, the blockers and the chatter's message draft.
  server.get("/api/v1/team/ledger-payouts/prepare", { schema: routeSchemas.teamLedgerPayoutPrepare }, async (request) => {
    return readLedgerPayoutPrepare(appContext, request.query);
  });

  // One person's pay in the period (ledger #80): each day with its state, the adjustments with their memo, the payouts.
  server.get("/api/v1/team/ledger-payouts/person", { schema: routeSchemas.teamLedgerPayoutPerson }, async (request) => {
    return readTeamLedgerPayoutPerson(appContext, request.query);
  });

  // Деньги → Месяц: the ledger's month card (its GET /v1/payouts/month/{month}); Hub only passes it on, in mills.
  server.get("/api/v1/team/ledger-month", { schema: routeSchemas.teamLedgerMonth }, async (request) => {
    return readTeamLedgerMonth(appContext, request.query);
  });

  server.get("/api/v1/team/ledger-reports", { schema: routeSchemas.teamLedgerReports }, async (request) => {
    checkWindow(request.query.from, request.query.to, TEAM_LEDGER_REPORTS_MAX_DAYS);
    return fromLedgerRows<Window, TeamLedgerReportsResponse>(appContext, await requirePrincipal(request), teamLedgerReportsBuilder, request.query,
      () => readTeamLedgerReports(appContext, request.query));
  });

  // The open questions «whose is this sale» the chat agent asked (Решения → «Чья продажа»): read only, the owner
  // answers the agent in the chat.
  server.get("/api/v1/team/ledger-questions", { schema: routeSchemas.teamLedgerQuestions }, async (request) => {
    return fromLedgerRows<Record<never, never>, TeamLedgerQuestionsResponse>(appContext, await requirePrincipal(request), teamLedgerQuestionsBuilder, {},
      () => readTeamLedgerQuestions(appContext));
  });
}
