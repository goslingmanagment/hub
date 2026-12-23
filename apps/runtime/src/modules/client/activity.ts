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
import { accountShiftNumbersBuilder, teamChatterNumbersBuilder, teamShiftsBuilder } from "@agency_hub_core/shared";

import { laneOfDays } from "../../services/analytics-budget.ts";
import { recordChatspaceTabState } from "../../services/chatspace-tab-watch.ts";
import { listTeamShifts, recordClientActivity, teamShiftsWindow } from "../../services/chatter-shifts.ts";
import { countClientMatters } from "../../services/matters.ts";
import { pulseReport } from "../../services/shift-report-board.ts";
import { numbersWindowOf, readTeamChatterNumbers } from "../../services/chatter-numbers.ts";
import { checkAccountNumbersQuery, readAccountShiftNumbers } from "../../services/account-shift-numbers.ts";
import { watchedKeep } from "../../services/read-memo.ts";
import { readTeamAuthorship } from "../../services/team-authorship.ts";
import { requireSessionUser } from "../../services/auth.ts";
import { requireTeamReader, teamPagesFor } from "../../services/teams.ts";
import { fromRows } from "../../workboard/rows-read.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";
import { analyticsRead } from "../analytics-read.ts";
import { sharedShiftReview } from "./shift-review-read.ts";

/**
 * Chat Memory: the extension's beat (`clientActivity`, a device token's) and
 * the team's actual shifts computed from it (`teamShifts`, the owner's and a
 * team lead's cabinet). The rules are services/chatter-shifts.ts. Beside them,
 * the share of each page's messages with an author (`teamAuthorship`,
 * services/team-authorship.ts). The reads run through the api's statistics budget once the caller is checked
 * (modules/analytics-read.ts); the beat does not.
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
  }, async (request, reply): Promise<TeamShiftsResponse> => {
    const principal = await requirePrincipal(request);
    requireTeamReader(principal);
    teamShiftsWindow(request.query, new Date());
    const old = async () => {
      const pageScope = await teamPagesFor(appContext, principal);
      // Absent ends are a day (the contract's defaults).
      const { from, to } = request.query;
      const days = from === undefined ? 1 : (Date.parse(to ?? new Date().toISOString()) - Date.parse(from)) / 86_400_000;
      return analyticsRead(appContext, reply, { op: "teamShifts", lane: laneOfDays(days), principal, pageScope: pageScope ?? "all", query: request.query },
        (app) => listTeamShifts(app, principal, { query: request.query, pageScope }));
    };
    // A page that is not this reader's, or not in work: the old read says which.
    return await fromRows(appContext, principal, teamShiftsBuilder, request.query, old) ?? await old();
  });

  // Команда → «Разбор смены»: one shift opened up (the owner only).
  server.get("/api/v1/team/shift-review", {
    schema: routeSchemas.teamShiftReview,
  }, async (request, reply): Promise<TeamShiftReviewResponse> =>
    sharedShiftReview(appContext, reply, await requirePrincipal(request), request.query));

  server.get("/api/v1/team/authorship", {
    schema: routeSchemas.teamAuthorship,
  }, async (request, reply): Promise<TeamAuthorshipResponse> => {
    const principal = await requirePrincipal(request);
    requireTeamReader(principal);
    const pageScope = await teamPagesFor(appContext, principal);
    return analyticsRead(appContext, reply, { op: "teamAuthorship", principal, pageScope: pageScope ?? "all", query: request.query },
      (app) => readTeamAuthorship(app, principal, { query: request.query, pageScope }));
  });

  server.get("/api/v1/team/chatter-numbers", {
    schema: routeSchemas.teamChatterNumbers,
  }, async (request, reply): Promise<TeamChatterNumbersResponse> => {
    const principal = await requirePrincipal(request);
    requireTeamReader(principal);
    const { from, to, userId } = request.query;
    numbersWindowOf(request.query, new Date());
    return fromRows(appContext, principal, teamChatterNumbersBuilder, { from, to, userId }, async () => {
      const pageScope = await teamPagesFor(appContext, principal);
      return analyticsRead(appContext, reply, {
        op: "teamChatterNumbers", lane: "fast", principal, pageScope: pageScope ?? "all", query: { from, to, userId },
        keep: watchedKeep(3 * 60_000, "sent", "shifts", "people"),
      }, (app) => readTeamChatterNumbers(app, principal, { from, to, userId, pageScope }));
    });
  });

  // «Мои смены»: the person's own shift numbers, the team's average beside them (package N); a narrow session too.
  server.get("/api/v1/account/shift-numbers", {
    schema: routeSchemas.accountShiftNumbers,
  }, async (request, reply): Promise<AccountShiftNumbersResponse> => {
    const principal = await requirePrincipal(request);
    requireSessionUser(principal);
    const { from, to, days, until, groupBy } = request.query;
    const query = { from, to, days, until, groupBy };
    checkAccountNumbersQuery(query, new Date());
    return fromRows(appContext, principal, accountShiftNumbersBuilder, query, () =>
      analyticsRead(appContext, reply, { op: "accountShiftNumbers", lane: "fast", principal, query },
        (app) => readAccountShiftNumbers(app, principal, query)));
  });
}
