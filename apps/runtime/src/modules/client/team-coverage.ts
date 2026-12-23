import { routeSchemas, type TeamEmptyHoursResponse, type TeamGreetingsResponse } from "@agency_hub_core/contracts";

import { readTeamEmptyHours, readTeamGreetings } from "../../services/team-coverage.ts";
import { teamPagesFor } from "../../services/teams.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";
import { daysOnly } from "./sales-period.ts";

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
  }, async (request): Promise<TeamEmptyHoursResponse> => {
    const principal = await requirePrincipal(request);
    return readTeamEmptyHours(appContext, principal, { query: daysOnly(request.query), pageScope: await teamPagesFor(appContext, principal) });
  });

  server.get("/api/v1/team/greetings", {
    schema: routeSchemas.teamGreetings,
  }, async (request): Promise<TeamGreetingsResponse> => {
    const principal = await requirePrincipal(request);
    return readTeamGreetings(appContext, principal, { query: daysOnly(request.query), pageScope: await teamPagesFor(appContext, principal) });
  });
}
