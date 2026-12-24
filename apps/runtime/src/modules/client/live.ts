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
import { saveWorkboardSpeed } from "@agency_hub_core/db";
import { workboardNavBuilder } from "@agency_hub_core/shared";
import type { FastifyReply, FastifyRequest } from "fastify";

import { replyAbortSignal } from "../../services/analytics-budget.ts";
import { requireHumanPrincipal, requireSessionUser } from "../../services/auth.ts";
import { readShiftReviewChat, readShiftReviewSearch } from "../../services/shift-review.ts";
import { readNavAside } from "../../services/workboard-nav.ts";
import { readWorkboardLive } from "../../workboard/live.ts";
import { fromRows } from "../../workboard/rows-read.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";
import { sharedShiftReview, sharedShiftReviewSummary } from "./shift-review-read.ts";

/**
 * Workboard's quick reads (contracts, routes-workboard-live.ts): «what changed» — one handler under two addresses, the
 * tab's and the one the released extension may call — the menu in one read, and «Разбор смены» in parts. Beside them, how
 * long the screens took.
 */
export function registerWorkboardLiveRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requirePrincipal } = ctx.auth;

  async function changes(request: FastifyRequest, reply: FastifyReply, query: WorkboardLiveQuery): Promise<WorkboardLiveResponse> {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    const abort = replyAbortSignal(reply);
    try {
      return await readWorkboardLive(appContext, ctx.feed, principal, query, abort.signal);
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
    return fromRows(appContext, principal, workboardNavBuilder, await readNavAside(appContext, principal));
  });

  server.post("/api/v1/workboard/speed", { schema: routeSchemas.workboardSpeed }, async (request): Promise<{ ok: true }> => {
    const principal = await requirePrincipal(request);
    requireSessionUser(principal);
    await saveWorkboardSpeed(appContext.db, { userId: principal.user.id, role: principal.user.role }, request.body);
    return { ok: true };
  });

  /** The reader and the review a part is cut from (one computation for whatever is asked at once). */
  async function reviewer(request: FastifyRequest, reply: FastifyReply) {
    const principal = await requirePrincipal(request);
    return { principal, review: (query: TeamShiftReviewQuery) => sharedShiftReview(appContext, reply, principal, query) };
  }

  server.get("/api/v1/team/shift-review/summary", {
    schema: routeSchemas.teamShiftReviewSummary,
  }, async (request, reply): Promise<TeamShiftReviewSummaryResponse> => {
    const principal = await requirePrincipal(request);
    return sharedShiftReviewSummary(appContext, reply, principal, request.query);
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
