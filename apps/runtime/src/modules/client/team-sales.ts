import { routeSchemas, type TeamSalesPpvResponse, type TeamSalesRepliesResponse } from "@agency_hub_core/contracts";

import { ANALYTICS_HOLD_MS } from "../../services/analytics-budget.ts";
import { readTeamSalesPpv, readTeamSalesReplies } from "../../services/team-sales.ts";
import { requireTeamReader, teamPagesFor } from "../../services/teams.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";
import { analyticsRead, analyticsReadShared } from "../analytics-read.ts";

/**
 * Chat Memory week 6 «Продажи»: PPV conversion by page, chatter and price
 * (`teamSalesPpv`) and reply time against purchases (`teamSalesReplies`).
 * The owner's and a team lead's cookie session, scoped to the pages they
 * reach. The rules are services/team-sales.ts.
 */
export function registerTeamSalesRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requirePrincipal } = ctx.auth;

  server.get("/api/v1/team/sales/ppv", {
    schema: routeSchemas.teamSalesPpv,
  }, async (request, reply): Promise<TeamSalesPpvResponse> => {
    const principal = await requirePrincipal(request);
    requireTeamReader(principal);
    const pageScope = await teamPagesFor(appContext, principal);
    return analyticsRead(appContext, reply, { op: "teamSalesPpv", lane: "heavy", holdMs: ANALYTICS_HOLD_MS, principal, pageScope: pageScope ?? "all", query: request.query },
      (app) => readTeamSalesPpv(app, principal, { query: request.query, pageScope }));
  });

  server.get("/api/v1/team/sales/replies", {
    schema: routeSchemas.teamSalesReplies,
  }, async (request, reply): Promise<TeamSalesRepliesResponse> => {
    const principal = await requirePrincipal(request);
    requireTeamReader(principal);
    const pageScope = await teamPagesFor(appContext, principal);
    // Added up of the days kept; a day that is not is counted in the turns for long reads (services/team-stat-days.ts).
    return analyticsReadShared(reply, (signal) => readTeamSalesReplies(appContext, principal, { query: request.query, pageScope, signal }));
  });
}
