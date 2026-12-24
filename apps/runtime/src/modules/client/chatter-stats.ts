import {
  routeSchemas,
  type ChatterStats,
  type TeamChatterStatsResponse,
  type TeamPeopleSummaryResponse,
  type TeamPersonShiftsResponse,
  type TeamShiftReportsResponse,
  type TeamShiftSalesResponse,
} from "@agency_hub_core/contracts";

import { teamPeopleSummaryBuilder, teamShiftReportsBuilder, teamShiftSalesBuilder } from "@agency_hub_core/shared";

import { laneOfDays } from "../../services/analytics-budget.ts";
import { requireSessionUser } from "../../services/auth.ts";
import { readAccountChatterStats, readTeamChatterStats } from "../../services/chatter-stats.ts";
import { screenKeep, watchedKeep } from "../../services/read-memo.ts";
import { readPeriodAiSpend, readTeamPeopleSummary, readTeamPersonShifts } from "../../services/team-people-stats.ts";
import { readTeamShiftReports, readsOwnDrafts } from "../../services/team-shift-reports.ts";
import { readTeamShiftSales, withWeeklyPace } from "../../services/team-shift-sales.ts";
import { requireTeamReader, teamPagesFor } from "../../services/teams.ts";
import { fromRows, servedFromRows } from "../../workboard/rows-read.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";
import { analyticsRead, analyticsReadShared } from "../analytics-read.ts";

/**
 * A chatter's statistics: their own in the cabinet (any cookie session) and a
 * chatter's for the owner and team leads, and the whole team's shifts with their
 * money, and the team's shift reports («Смены → Отчёты»), and «Команда»'s list and a card's «Работа». The rules are
 * services/chatter-stats.ts, team-shift-sales.ts, team-shift-reports.ts and team-people-stats.ts. Each read runs through
 * the api's statistics budget once the caller is checked (modules/analytics-read.ts); «Команда»'s two share one
 * window read by its own key (`loadTeamWindow`).
 */
export function registerChatterStatsRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requirePrincipal } = ctx.auth;

  server.get("/api/v1/account/stats", {
    schema: routeSchemas.accountChatterStats,
  }, async (request, reply): Promise<ChatterStats> => {
    const principal = await requirePrincipal(request);
    requireSessionUser(principal);
    const { days, until } = request.query;
    return analyticsRead(appContext, reply, { op: "accountChatterStats", principal, query: { days, until } },
      (app) => readAccountChatterStats(app, principal, { days, until }));
  });

  server.get("/api/v1/team/chatter-stats", {
    schema: routeSchemas.teamChatterStats,
  }, async (request, reply): Promise<TeamChatterStatsResponse> => {
    const principal = await requirePrincipal(request);
    requireTeamReader(principal);
    const pageScope = await teamPagesFor(appContext, principal);
    return analyticsRead(appContext, reply, { op: "teamChatterStats", principal, pageScope: pageScope ?? "all", query: request.query },
      (app) => readTeamChatterStats(app, principal, { query: request.query, pageScope }));
  });

  server.get("/api/v1/team/shift-sales", {
    schema: routeSchemas.teamShiftSales,
  }, async (request, reply): Promise<TeamShiftSalesResponse> => {
    const principal = await requirePrincipal(request);
    requireTeamReader(principal);
    // A page that is not this reader's, or days before the rule: the old read answers.
    const built = await fromRows(appContext, principal, teamShiftSalesBuilder, request.query, () => Promise.resolve(null));
    if (built !== null) return built;
    const pageScope = await teamPagesFor(appContext, principal);
    return analyticsRead(appContext, reply, {
      op: "teamShiftSales", lane: laneOfDays(request.query.days), principal, pageScope: pageScope ?? "all", query: request.query,
      // The numbers of a shift change with what it sends too.
      keep: screenKeep("sales", "shifts", "report", "people", ...(request.query.with === "numbers" ? ["sent" as const] : [])),
    }, async (app) => withWeeklyPace(app, principal, request.query, await readTeamShiftSales(app, principal, { query: request.query, pageScope })));
  });

  server.get("/api/v1/team/person-shifts", {
    schema: routeSchemas.teamPersonShifts,
  }, async (request, reply): Promise<TeamPersonShiftsResponse> => {
    const principal = await requirePrincipal(request);
    requireTeamReader(principal);
    const pageScope = await teamPagesFor(appContext, principal);
    return analyticsReadShared(reply, (signal) => readTeamPersonShifts(appContext, principal, { query: request.query, pageScope, signal }));
  });

  server.get("/api/v1/team/people-summary", {
    schema: routeSchemas.teamPeopleSummary,
  }, async (request, reply): Promise<TeamPeopleSummaryResponse> => {
    const principal = await requirePrincipal(request);
    requireTeamReader(principal);
    if (await servedFromRows(appContext, principal)) {
      const ai = await readPeriodAiSpend(appContext, principal, request.query, new Date());
      // As with the shifts' money: what the rows do not know the old read answers, and says what is wrong with the question.
      const built = await fromRows(appContext, principal, teamPeopleSummaryBuilder, { ...request.query, ai }, () => Promise.resolve(null));
      if (built !== null) return built;
    }
    const pageScope = await teamPagesFor(appContext, principal);
    return analyticsReadShared(reply, (signal) => readTeamPeopleSummary(appContext, principal, { query: request.query, pageScope, signal }));
  });

  server.get("/api/v1/team/shift-reports", {
    schema: routeSchemas.teamShiftReports,
  }, async (request, reply): Promise<TeamShiftReportsResponse> => {
    const principal = await requirePrincipal(request);
    requireTeamReader(principal);
    // As `teamShiftSales`: what the rows do not know the old read answers.
    const built = await fromRows(appContext, principal, teamShiftReportsBuilder, request.query, () => Promise.resolve(null));
    if (built !== null) return built;
    const pageScope = await teamPagesFor(appContext, principal);
    // The cards show the reader's own drafts, which change under their hands: such an answer is never kept.
    const drafts = request.query.only !== "totals" && await readsOwnDrafts(appContext.db, principal);
    return analyticsRead(appContext, reply, {
      op: "teamShiftReports", lane: laneOfDays(request.query.days), principal, pageScope: pageScope ?? "all", query: request.query,
      ...(drafts ? {} : { keep: watchedKeep(5 * 60_000, "sales", "shifts", "report", "people") }),
    }, (app) => readTeamShiftReports(app, principal, { query: request.query, pageScope }));
  });
}
