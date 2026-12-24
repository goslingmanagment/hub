import {
  routeSchemas,
  type TeamShiftReviewChatResponse,
  type TeamShiftReviewQuery,
  type TeamShiftReviewSearchResponse,
  type TeamShiftReviewSummaryResponse,
  type WorkboardLiveQuery,
  type WorkboardLiveResponse,
  type WorkboardNavResponse,
} from "@agency_hub_core/contracts";
import { workboardNavBuilder } from "@agency_hub_core/shared";
import type { FastifyReply, FastifyRequest } from "fastify";

import { replyAbortSignal } from "../../services/analytics-budget.ts";
import { requireHumanPrincipal, requireSessionUser } from "../../services/auth.ts";
import { readShiftReviewChat, readShiftReviewSearch, readShiftReviewSummary } from "../../services/shift-review.ts";
import { readWorkboardLive } from "../../services/workboard-live.ts";
import { readNavAside, readWorkboardNav } from "../../services/workboard-nav.ts";
import { fromRows, servedFromRows } from "../../workboard/rows-read.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";
import { sharedShiftReview } from "./shift-review-read.ts";

/**
 * Workboard's quick reads (contracts, routes-workboard-live.ts): «what changed» — one handler under two addresses, the
 * tab's and the one the released extension may call — the menu in one read, and «Разбор смены» in parts.
 */
export function registerWorkboardLiveRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requirePrincipal } = ctx.auth;

  async function changes(request: FastifyRequest, reply: FastifyReply, query: WorkboardLiveQuery): Promise<WorkboardLiveResponse> {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    const abort = replyAbortSignal(reply);
    try {
      return await readWorkboardLive(appContext, ctx, principal, query, abort.signal);
    } finally {
      abort.dispose();
    }
  }

  // Asked every few seconds by every open tab: a line of the log each would drown the rest.
  server.get("/api/v1/workboard/live", { schema: routeSchemas.workboardLive, logLevel: "warn" },
    (request, reply): Promise<WorkboardLiveResponse> => changes(request, reply, request.query));
  server.get("/api/v1/shift-reports/live", { schema: routeSchemas.shiftReportLive, logLevel: "warn" },
    (request, reply): Promise<WorkboardLiveResponse> => changes(request, reply, request.query));

  server.get("/api/v1/workboard/nav", {
    schema: routeSchemas.workboardNav,
  }, async (request): Promise<WorkboardNavResponse> => {
    const principal = await requirePrincipal(request);
    requireSessionUser(principal);
    const old = () => readWorkboardNav(appContext, principal);
    if (!await servedFromRows(appContext, principal)) return old();
    return await fromRows(appContext, principal, workboardNavBuilder, await readNavAside(appContext, principal), old) ?? await old();
  });

  /** The reader and the review the three parts are cut from (one computation for whatever is asked at once). */
  async function reviewer(request: FastifyRequest, reply: FastifyReply) {
    const principal = await requirePrincipal(request);
    return { principal, review: (query: TeamShiftReviewQuery) => sharedShiftReview(appContext, reply, principal, query) };
  }

  server.get("/api/v1/team/shift-review/summary", {
    schema: routeSchemas.teamShiftReviewSummary,
  }, async (request, reply): Promise<TeamShiftReviewSummaryResponse> => {
    const { principal, review } = await reviewer(request, reply);
    return readShiftReviewSummary(appContext, principal, request.query, { review });
  });

  server.get("/api/v1/team/shift-review/chat", {
    schema: routeSchemas.teamShiftReviewChat,
  }, async (request, reply): Promise<TeamShiftReviewChatResponse> => {
    const { principal, review } = await reviewer(request, reply);
    return readShiftReviewChat(appContext, principal, request.query, { review });
  });

  // A read, though a POST: what is looked for stays out of the address, the logs and every key.
  server.post("/api/v1/team/shift-review/search", {
    schema: routeSchemas.teamShiftReviewSearch,
  }, async (request, reply): Promise<TeamShiftReviewSearchResponse> => {
    const { principal, review } = await reviewer(request, reply);
    return readShiftReviewSearch(appContext, principal, request.body, { review });
  });
}
