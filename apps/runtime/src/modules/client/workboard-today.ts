import {
  routeSchemas,
  type AccountCurrentShiftResponse,
  type AccountShiftJournalResponse,
  type AccountShiftLiveResponse,
  type AccountShiftsResponse,
  type TeamNewcomersResponse,
  type WorkboardTodayResponse,
} from "@agency_hub_core/contracts";
import { accountCurrentShiftBuilder, accountShiftJournalBuilder, accountShiftLiveBuilder, teamNewcomersBuilder, workboardTodayBuilder } from "@agency_hub_core/shared";

import { laneOfDays } from "../../services/analytics-budget.ts";
import { requireHumanPrincipal, requireOwner, requireSessionUser } from "../../services/auth.ts";
import { previewChatters } from "../../services/workboard-preview.ts";
import { homeView, saveHomeView } from "../../services/workboard-home.ts";
import { readAccountCurrentShift, readAccountShiftJournal, readAccountShifts } from "../../services/own-shift-rows.ts";
import { screenKeep, watchedKeep } from "../../services/read-memo.ts";
import { readAccountShiftLive } from "../../services/shift-live.ts";
import { readTeamNewcomers } from "../../services/team-newcomers.ts";
import { readsOwnDrafts } from "../../services/team-shift-reports.ts";
import { ledPagesFor, teamPagesFor } from "../../services/teams.ts";
import { readWorkboardToday } from "../../services/workboard-today.ts";
import { fromLedgerRows } from "../../workboard/ledger-read.ts";
import { fromRows } from "../../workboard/rows-read.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";
import { analyticsRead } from "../analytics-read.ts";

/**
 * Workboard «Сегодня» and the person's own shifts with their reports (products package W): the caller's own, any
 * cookie session (the narrow one too); the team part of «Сегодня» only for whoever leads a team. Beside them the live
 * numbers of the person's shift going on (`accountShiftLive`, services/shift-live.ts). Only the layout and goal are writable. The reads of
 * shifts and «Сегодня» run through the api's statistics budget (modules/analytics-read.ts); the live numbers do not.
 */
export function registerWorkboardTodayRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requirePrincipal } = ctx.auth;

  server.get("/api/v1/account/home-preferences", { schema: routeSchemas.accountHomePreferences }, async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    return homeView(appContext, await requirePrincipal(request));
  });

  server.put("/api/v1/account/home-preferences", { schema: routeSchemas.accountHomePreferencesSet }, async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    return saveHomeView(appContext, await requirePrincipal(request), request.body);
  });

  server.get("/api/v1/workboard/preview-chatters", { schema: routeSchemas.workboardPreviewChatters }, async (request, reply) => {
    const principal = await requirePrincipal(request);
    requireOwner(principal);
    requireSessionUser(principal);
    reply.header("cache-control", "private, no-store");
    return previewChatters(appContext);
  });

  server.get("/api/v1/account/shifts", { schema: routeSchemas.accountShifts }, async (request, reply): Promise<AccountShiftsResponse> => {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    requireSessionUser(principal);
    return analyticsRead(appContext, reply, { op: "accountShifts", lane: laneOfDays(request.query.days), principal, query: request.query },
      (app) => readAccountShifts(app, principal, request.query));
  });

  // «Мои смены», «Сегодня»: the same rows without the statistics' comparisons nobody of them shows.
  server.get("/api/v1/account/shift-journal", { schema: routeSchemas.accountShiftJournal }, async (request, reply): Promise<AccountShiftJournalResponse> => {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    requireSessionUser(principal);
    return fromLedgerRows<typeof request.query, AccountShiftJournalResponse>(appContext, principal, accountShiftJournalBuilder, request.query, async () => {
      // The rows carry the person's drafts («черновик $…»), which change under their hands: such a journal is never kept,
      // only the statistics in it (chatter-stats.ts). Any other is kept for seconds: the ledger's reports are in it.
      const drafts = await readsOwnDrafts(appContext.db, principal);
      return analyticsRead(appContext, reply, {
        op: "accountShiftJournal", lane: laneOfDays(request.query.days), principal, query: request.query,
        ...(drafts ? {} : { keep: screenKeep("sales", "shifts", "sent", "report", "people") }),
      }, (app) => readAccountShiftJournal(app, principal, request.query));
    });
  });

  // «Сейчас на смене» of «Мои смены»: the shift going on, polled each minute; never kept by a cache on the way.
  server.get("/api/v1/account/current-shift", { schema: routeSchemas.accountCurrentShift }, async (request, reply): Promise<AccountCurrentShiftResponse> => {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    requireSessionUser(principal);
    reply.header("cache-control", "private, no-store");
    const old = (): Promise<AccountCurrentShiftResponse> => analyticsRead(appContext, reply, { op: "accountCurrentShift", lane: "fast", principal },
      (app) => readAccountCurrentShift(app, principal));
    return await fromRows<Record<never, never>, AccountCurrentShiftResponse | null>(appContext, principal, accountCurrentShiftBuilder, {}, old) ?? await old();
  });

  // «Моя смена» live: the person's own shift going on, five numbers, polled each minute; never kept by a cache on the way.
  server.get("/api/v1/account/shift-live", { schema: routeSchemas.accountShiftLive }, async (request, reply): Promise<AccountShiftLiveResponse> => {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    reply.header("cache-control", "private, no-store");
    requireSessionUser(principal);
    const old = () => readAccountShiftLive(appContext, principal);
    return await fromRows<object, AccountShiftLiveResponse | null>(appContext, principal, accountShiftLiveBuilder, {}, old) ?? await old();
  });

  // «Сегодня» reads what is going on now from the shared recent read (recent-work.ts) in tens of milliseconds: a turn of
  // the fast lane, never behind the heavy reads'.
  server.get("/api/v1/workboard/today", { schema: routeSchemas.workboardToday }, async (request, reply): Promise<WorkboardTodayResponse> => {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    requireSessionUser(principal);
    return fromRows(appContext, principal, workboardTodayBuilder, {}, () =>
      analyticsRead(appContext, reply, { op: "workboardToday", lane: "fast", principal, keep: screenKeep("shifts", "report", "customs", "people") },
        (app) => readWorkboardToday(app, principal)));
  });

  server.get("/api/v1/team/newcomers", { schema: routeSchemas.teamNewcomers }, async (request, reply): Promise<TeamNewcomersResponse> => {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    requireSessionUser(principal);
    // Whose newcomers they are and what is seen of them, read anew every time: a team taken away is another answer.
    const [pageScope, led] = await Promise.all([teamPagesFor(appContext, principal), ledPagesFor(appContext, principal)]);
    const old = () => analyticsRead(appContext, reply, {
      op: "teamNewcomers", principal, pageScope: pageScope ?? "all", query: { led },
      keep: watchedKeep(5 * 60_000, "people", "shifts"),
    }, (app) => readTeamNewcomers(app, principal));
    return await fromRows(appContext, principal, teamNewcomersBuilder, {}, old) ?? await old();
  });
}
