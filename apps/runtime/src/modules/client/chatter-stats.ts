import { routeSchemas, type ChatterStats, type TeamChatterStatsResponse, type TeamShiftReportsResponse, type TeamShiftSalesResponse } from "@agency_hub_core/contracts";

import { requireSessionUser } from "../../services/auth.ts";
import { readAccountChatterStats, readTeamChatterStats } from "../../services/chatter-stats.ts";
import { readTeamShiftReports } from "../../services/team-shift-reports.ts";
import { readTeamShiftSales } from "../../services/team-shift-sales.ts";
import { requireTeamReader, teamPagesFor } from "../../services/teams.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";
import { analyticsRead } from "./analytics-read.ts";

/**
 * A chatter's statistics: their own in the cabinet (any cookie session) and a
 * chatter's for the owner and team leads, and the whole team's shifts with their
 * money, and the team's shift reports («Смены → Отчёты»). The rules are services/chatter-stats.ts, team-shift-sales.ts
 * and team-shift-reports.ts. Each read runs through the api's statistics budget once the caller is checked
 * (modules/client/analytics-read.ts).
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
    const pageScope = await teamPagesFor(appContext, principal);
    return analyticsRead(appContext, reply, { op: "teamShiftSales", principal, pageScope: pageScope ?? "all", query: request.query },
      (app) => readTeamShiftSales(app, principal, { query: request.query, pageScope }));
  });

  server.get("/api/v1/team/shift-reports", {
    schema: routeSchemas.teamShiftReports,
  }, async (request, reply): Promise<TeamShiftReportsResponse> => {
    const principal = await requirePrincipal(request);
    requireTeamReader(principal);
    const pageScope = await teamPagesFor(appContext, principal);
    return analyticsRead(appContext, reply, { op: "teamShiftReports", principal, pageScope: pageScope ?? "all", query: request.query },
      (app) => readTeamShiftReports(app, principal, { query: request.query, pageScope }));
  });
}
