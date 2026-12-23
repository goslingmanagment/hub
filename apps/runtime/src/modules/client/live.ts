import {
  routeSchemas,
  shiftReviewChat,
  shiftReviewSearch,
  shiftReviewSummary,
  type TeamShiftReviewChatResponse,
  type TeamShiftReviewSearchResponse,
  type TeamShiftReviewSummaryResponse,
  type WorkboardLiveQuery,
  type WorkboardLiveResponse,
  type WorkboardNavResponse,
} from "@agency_hub_core/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";

import { replyAbortSignal } from "../../services/analytics-budget.ts";
import { requireHumanPrincipal, requireSessionUser } from "../../services/auth.ts";
import { NotFoundError } from "../../services/errors.ts";
import { readTeamShiftReview } from "../../services/shift-review.ts";
import { requireTeamReader } from "../../services/teams.ts";
import { readWorkboardLive } from "../../services/workboard-live.ts";
import { readWorkboardNav } from "../../services/workboard-nav.ts";
import { analyticsRead } from "../analytics-read.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";

/**
 * Workboard's quick reads (contracts, routes-workboard-live.ts): «what changed» — one handler under two addresses, the
 * tab's and the one the released extension may call — the menu in one read, and «Разбор смены» in parts.
 */
export function registerWorkboardLiveRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext, live } = ctx;
  const { requirePrincipal } = ctx.auth;

  async function changes(request: FastifyRequest, reply: FastifyReply, query: WorkboardLiveQuery): Promise<WorkboardLiveResponse> {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    const abort = replyAbortSignal(reply);
    try {
      return await readWorkboardLive(appContext, live, principal, query, abort.signal);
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
    return readWorkboardNav(appContext, principal);
  });

  /** The one review behind the three parts: they share its computation while it runs. */
  async function review(request: FastifyRequest, reply: FastifyReply, { userId, at }: { userId: number; at: string }) {
    const principal = await requirePrincipal(request);
    requireTeamReader(principal);
    return analyticsRead(appContext, reply, { op: "teamShiftReview", principal, query: { userId, at } },
      (app) => readTeamShiftReview(app, principal, { userId, at }));
  }

  server.get("/api/v1/team/shift-review/summary", {
    schema: routeSchemas.teamShiftReviewSummary,
  }, async (request, reply): Promise<TeamShiftReviewSummaryResponse> => shiftReviewSummary(await review(request, reply, request.query)));

  server.get("/api/v1/team/shift-review/chat", {
    schema: routeSchemas.teamShiftReviewChat,
  }, async (request, reply): Promise<TeamShiftReviewChatResponse> => {
    const answer = shiftReviewChat(await review(request, reply, request.query), request.query.chat);
    if (answer === null) throw new NotFoundError("The chat is not of this shift");
    return answer;
  });

  // A read, though a POST: what is looked for stays out of the address and the logs.
  server.post("/api/v1/team/shift-review/search", {
    schema: routeSchemas.teamShiftReviewSearch,
  }, async (request, reply): Promise<TeamShiftReviewSearchResponse> => shiftReviewSearch(await review(request, reply, request.body), request.body));
}
