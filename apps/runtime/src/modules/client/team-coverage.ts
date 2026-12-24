import { routeSchemas, type TeamEmptyHoursResponse, type TeamGreetingsResponse } from "@agency_hub_core/contracts";

import { ANALYTICS_HOLD_MS } from "../../services/analytics-budget.ts";
import { readTeamEmptyHours, readTeamGreetings } from "../../services/team-coverage.ts";
import { requireTeamReader, teamPagesFor } from "../../services/teams.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";
import { analyticsRead } from "../analytics-read.ts";

/**
 * Chat Memory week 6, «Команда → Покрытие»: empty hours (`teamEmptyHours`),
 * greetings of new subscribers and replies to broadcasts (`teamGreetings`).
 * The owner's and a team lead's cabinet; the rules are services/team-coverage.ts.
 */
export function registerTeamCoverageRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requirePrincipal } = ctx.auth;

  server.get("/api/v1/team/empty-hours", {
    schema: routeSchemas.teamEmptyHours,
  }, async (request, reply): Promise<TeamEmptyHoursResponse> => {
    const principal = await requirePrincipal(request);
    requireTeamReader(principal);
    const pageScope = await teamPagesFor(appContext, principal);
    return analyticsRead(appContext, reply, { op: "teamEmptyHours", lane: "heavy", holdMs: ANALYTICS_HOLD_MS, principal, pageScope: pageScope ?? "all", query: request.query },
      (app) => readTeamEmptyHours(app, principal, { query: request.query, pageScope }));
  });

  server.get("/api/v1/team/greetings", {
    schema: routeSchemas.teamGreetings,
  }, async (request, reply): Promise<TeamGreetingsResponse> => {
    const principal = await requirePrincipal(request);
    requireTeamReader(principal);
    const pageScope = await teamPagesFor(appContext, principal);
    return analyticsRead(appContext, reply, { op: "teamGreetings", lane: "heavy", holdMs: ANALYTICS_HOLD_MS, principal, pageScope: pageScope ?? "all", query: request.query },
      (app) => readTeamGreetings(app, principal, { query: request.query, pageScope }));
  });
}
