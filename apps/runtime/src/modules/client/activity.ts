import {
  routeSchemas,
  type ClientActivityResponse,
  type ClientChatspaceTabStateResponse,
  type TeamAuthorshipResponse,
  type AccountShiftNumbersResponse,
  type TeamChatterNumbersResponse,
  type TeamShiftReviewResponse,
  type TeamShiftsResponse,
} from "@agency_hub_core/contracts";

import { recordChatspaceTabState } from "../../services/chatspace-tab-watch.ts";
import { listTeamShifts, recordClientActivity } from "../../services/chatter-shifts.ts";
import { countClientMatters } from "../../services/matters.ts";
import { pulseReport } from "../../services/shift-report-board.ts";
import { readTeamChatterNumbers } from "../../services/chatter-numbers.ts";
import { readAccountShiftNumbers } from "../../services/account-shift-numbers.ts";
import { readTeamAuthorship } from "../../services/team-authorship.ts";
import { readTeamShiftReview } from "../../services/shift-review.ts";
import { teamPagesFor } from "../../services/teams.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";

/**
 * Chat Memory: the extension's beat (`clientActivity`, a device token's) and
 * the team's actual shifts computed from it (`teamShifts`, the owner's and a
 * team lead's cabinet). The rules are services/chatter-shifts.ts. Beside them,
 * the share of each page's messages with an author (`teamAuthorship`,
 * services/team-authorship.ts).
 */
export function registerClientActivityRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requirePrincipal } = ctx.auth;

  server.post("/api/v1/client/activity", {
    schema: routeSchemas.clientActivity,
  }, async (request): Promise<ClientActivityResponse> => {
    // requirePrincipal: no principal → 401, an agent key → 403. The service refuses a cookie session (403).
    const principal = await requirePrincipal(request);
    const beat = await recordClientActivity(appContext, principal, request.body);
    // The number on the extension's icon rides the beat (package K); a count that fails never fails the beat.
    const matters = await countClientMatters(appContext, principal).catch((error: unknown) => {
      request.log.warn({ err: error }, "client activity: the person's matters could not be counted");
      return undefined;
    });
    // The «Отчёт» board's fifth button and its dot (package R): null for a person without the board.
    const report = await pulseReport(appContext, principal.user.id).catch((error: unknown) => {
      request.log.warn({ err: error }, "client activity: the person's report could not be read");
      return undefined;
    });
    return { ...beat, ...(matters === undefined ? {} : { matters }), ...(report === undefined ? {} : { report }) };
  });

  // The always-on ChatSpace tab's report (apps/chatspace-browser): kept for
  // the server's hub user alone, watched by the API's ops watchdog.
  server.post("/api/v1/client/chatspace/tab-state", {
    schema: routeSchemas.clientChatspaceTabState,
  }, async (request): Promise<ClientChatspaceTabStateResponse> => {
    const principal = await requirePrincipal(request);
    return recordChatspaceTabState(appContext, principal, request.body);
  });

  server.get("/api/v1/team/shifts", {
    schema: routeSchemas.teamShifts,
  }, async (request): Promise<TeamShiftsResponse> => {
    const principal = await requirePrincipal(request);
    return listTeamShifts(appContext, principal, { query: request.query, pageScope: await teamPagesFor(appContext, principal) });
  });

  // Команда → «Разбор смены»: one shift opened up (the owner only).
  server.get("/api/v1/team/shift-review", {
    schema: routeSchemas.teamShiftReview,
  }, async (request): Promise<TeamShiftReviewResponse> => {
    const principal = await requirePrincipal(request);
    return readTeamShiftReview(appContext, principal, request.query);
  });

  server.get("/api/v1/team/authorship", {
    schema: routeSchemas.teamAuthorship,
  }, async (request): Promise<TeamAuthorshipResponse> => {
    const principal = await requirePrincipal(request);
    return readTeamAuthorship(appContext, principal, { query: request.query, pageScope: await teamPagesFor(appContext, principal) });
  });

  server.get("/api/v1/team/chatter-numbers", {
    schema: routeSchemas.teamChatterNumbers,
  }, async (request): Promise<TeamChatterNumbersResponse> => {
    const principal = await requirePrincipal(request);
    return readTeamChatterNumbers(appContext, principal, {
      from: request.query.from, to: request.query.to, userId: request.query.userId, pageScope: await teamPagesFor(appContext, principal),
    });
  });

  // «Мои смены»: the person's own shift numbers, the team's average beside them (package N); a narrow session too.
  server.get("/api/v1/account/shift-numbers", {
    schema: routeSchemas.accountShiftNumbers,
  }, async (request): Promise<AccountShiftNumbersResponse> => {
    const principal = await requirePrincipal(request);
    const { from, to, days, until } = request.query;
    return readAccountShiftNumbers(appContext, principal, { from, to, days, until });
  });
}
