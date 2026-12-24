import { routeSchemas, type TeamEmptyHoursResponse, type TeamGreetingsResponse } from "@agency_hub_core/contracts";

import { readTeamEmptyHours, readTeamGreetings } from "../../services/team-coverage.ts";
import { requireTeamReader, teamPagesFor } from "../../services/teams.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";
import { analyticsReadShared } from "../analytics-read.ts";

/**
 * Chat Memory week 6, «Команда → Покрытие»: empty hours (`teamEmptyHours`),
 * greetings of new subscribers and replies to broadcasts (`teamGreetings`).
 * The owner's and a team lead's cabinet; the rules are services/team-coverage.ts, added up of the days
 * services/team-stat-days.ts keeps (a day not kept is counted in the api's turns for long reads).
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
    return analyticsReadShared(reply, (signal) => readTeamEmptyHours(appContext, principal, { query: request.query, pageScope, signal }));
  });

  server.get("/api/v1/team/greetings", {
    schema: routeSchemas.teamGreetings,
  }, async (request, reply): Promise<TeamGreetingsResponse> => {
    const principal = await requirePrincipal(request);
    requireTeamReader(principal);
    const pageScope = await teamPagesFor(appContext, principal);
    return analyticsReadShared(reply, (signal) => readTeamGreetings(appContext, principal, { query: request.query, pageScope, signal }));
  });
}
