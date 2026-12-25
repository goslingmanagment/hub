import { routeSchemas, type FanPulseList, type FanPulsePages, type FanPulsePreview } from "@agency_hub_core/contracts";
import {
  contactHands,
  createFanNote,
  findPlatformFan,
  listFanPageContexts,
} from "@agency_hub_core/db";
import {
  fanPulseListBuilder, fanPulsePagesBuilder, fanPulsePreviewsBuilder, fanSourceListBuilder, fanSourcesBuilder,
  type WbBuilder, type WbPulseListQuery, type WbPulsePosition,
} from "@agency_hub_core/shared";
import type { FastifyRequest } from "fastify";

import { pageScopeFor, platformRollupScopeFor } from "../../api/request-auth.ts";
import {
  canAccessPage,
  requireSessionUser,
} from "../../services/auth.ts";
import { ForbiddenError, NotFoundError, RowsNotReadyError } from "../../services/errors.ts";
import {
  getCrossPageFanDetailReport,
  getPageDeletedFansReport,
  getPageFanDetailReport,
  getPageFollowersReport,
  getPageSubscribersReport,
  getPageSummary,
} from "../../services/reporting.ts";
import { chargebackRiskForFanRef } from "../../services/chargeback-risk.ts";
import { readPageFanCard } from "../../services/fan-card.ts";
import { readPageFanWorkedWith } from "../../services/fan-worked-with.ts";
import { searchVisibleFans } from "../../services/spenders.ts";
import { fanSourceHistory, fanSourceHold, saveFanSourceView } from "../../services/fan-sources.ts";
import { pulseHistory, pulsePageFor, pulseWalk, setPulseDate, writeFanContact } from "../../services/fan-pulse.ts";
import { analyticsRead } from "../analytics-read.ts";
import { asFanReader } from "../../services/fan-reads.ts";
import { fromRows } from "../../workboard/rows-read.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";

/** Whose page it is was asked of the registry already: with no row of it, the row is still to come. */
function ofPage<Answer>(answer: Answer | null): Answer {
  if (answer === null) throw new RowsNotReadyError();
  return answer;
}

/** The list out of the rows, its next part under the reader's own signature. */
function signedPulseList(sign: ((position: WbPulsePosition) => string) | undefined): WbBuilder<WbPulseListQuery, FanPulseList | null> {
  return {
    operation: fanPulseListBuilder.operation,
    build(...asked) {
      const answer = fanPulseListBuilder.build(...asked);
      if (answer === null) return null;
      const { next, ...list } = answer;
      return next === undefined ? list : { ...list, next: next && sign!(next) };
    },
  };
}

// Audience module (target §6.1): fans, subscriptions, follows, fan notes.
// Handlers relocated verbatim from server.ts.

export function registerAudienceRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requirePrincipal } = ctx.auth;

  server.get("/api/v1/fan-pulse", { schema: routeSchemas.fanPulsePages }, async (request, reply): Promise<FanPulsePages> => {
    reply.header("Cache-Control", "private, no-store");
    const principal = await requirePrincipal(request);
    requireSessionUser(principal);
    return fromRows<{ counts?: "0" | "1" | undefined }, FanPulsePages>(appContext, principal, fanPulsePagesBuilder, request.query);
  });

  server.get("/api/v1/fan-pulse/:pageLabel", { schema: routeSchemas.fanPulseList }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const principal = await requirePrincipal(request);
    requireSessionUser(principal);
    const { pageLabel } = request.params;
    const { page, user, related } = await pulsePageFor(appContext, principal, pageLabel);
    const { queue, limit, cursor } = request.query;
    // A queue in parts; asked for nothing in particular — everyone at once, as the page was always read.
    const walk = queue !== undefined || limit !== undefined || cursor !== undefined ? pulseWalk(appContext, page, { user, related }, request.query) : null;
    const query = { pageLabel, ...(walk && { queue: walk.queue, limit: walk.limit, from: walk.from }) };
    return ofPage(await fromRows<WbPulseListQuery, FanPulseList | null>(appContext, principal, signedPulseList(walk?.sign), query));
  });

  server.get("/api/v1/fan-pulse/:pageLabel/previews", { schema: routeSchemas.fanPulsePreviews }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const principal = await requirePrincipal(request);
    requireSessionUser(principal);
    const { pageLabel } = request.params;
    await pulsePageFor(appContext, principal, pageLabel);
    const members = [...new Set(request.query.members.split(",").map(Number))].sort((a, b) => a - b);
    return ofPage(await fromRows<{ pageLabel: string; members: readonly number[] }, { messages: FanPulsePreview[] } | null>(
      appContext, principal, fanPulsePreviewsBuilder, { pageLabel, members }));
  });

  server.put("/api/v1/fan-pulse/:pageLabel/members/:member/date", { schema: routeSchemas.fanPulseDate }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    return setPulseDate(appContext, await requirePrincipal(request), request.params.pageLabel, Number(request.params.member), request.body);
  });

  server.put("/api/v1/fan-pulse/:pageLabel/members/:member/contact", { schema: routeSchemas.fanContact }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    return writeFanContact(appContext, await requirePrincipal(request), request.params.pageLabel, Number(request.params.member), request.body);
  });

  server.get("/api/v1/fan-pulse/:pageLabel/hands", { schema: routeSchemas.fanContactHands }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const { page } = await pulsePageFor(appContext, await requirePrincipal(request), request.params.pageLabel);
    return { hands: await contactHands(appContext.db, page.id) };
  });

  server.get("/api/v1/fan-pulse/:pageLabel/members/:member", { schema: routeSchemas.fanPulseHistory }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const principal = await requirePrincipal(request);
    const { page } = await pulsePageFor(appContext, principal, request.params.pageLabel);
    const member = Number(request.params.member);
    const { before, focus } = request.query;
    const contact = request.query.contact === "1" || focus !== undefined;
    return analyticsRead(appContext, reply, { op: "fanPulseHistory", lane: "fast", principal, pageScope: [page.id], query: { member, before, focus, contact } },
      (app) => pulseHistory(app, page, member, { before, focus, contact, showDeleted: !contact }));
  });

  // The rows are for people alone: a device's token is refused as before, not answered with nothing.
  const sessionOf = async (request: FastifyRequest) => {
    const principal = await requirePrincipal(request);
    requireSessionUser(principal);
    return principal;
  };

  server.get("/api/v1/fan-sources", { schema: routeSchemas.fanSources }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const principal = await sessionOf(request);
    return fromRows(appContext, principal, fanSourcesBuilder, {});
  });

  server.get("/api/v1/fan-sources/:binding", { schema: routeSchemas.fanSourceList }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const principal = await sessionOf(request);
    const binding = Number(request.params.binding);
    const board = await fromRows(appContext, principal, fanSourceListBuilder, { binding });
    if (board === null) throw new NotFoundError("No such source");
    return board;
  });

  server.get("/api/v1/fan-sources/:binding/members/:member", { schema: routeSchemas.fanSourceHistory }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const principal = await sessionOf(request);
    return fanSourceHistory(appContext, principal, Number(request.params.binding), Number(request.params.member));
  });

  server.put("/api/v1/fan-sources/:binding/members/:member/hold", { schema: routeSchemas.fanSourceHold }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const principal = await sessionOf(request);
    return fanSourceHold(appContext, principal, Number(request.params.binding), Number(request.params.member), request.body);
  });

  server.put("/api/v1/fan-sources/:binding/view", { schema: routeSchemas.fanSourceSaveView }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    return saveFanSourceView(appContext, await requirePrincipal(request), Number(request.params.binding), request.body);
  });

  server.get("/api/v1/pages/:pageLabel/subscribers", {
    schema: routeSchemas.pageSubscribers,
  }, async (request) => {
    const principal = await asFanReader(appContext, await requirePrincipal(request));
    const page = await getPageSummary(appContext, request.params.pageLabel);
    if (!canAccessPage(principal, page.id)) {
      throw new ForbiddenError("Page access denied");
    }
    return getPageSubscribersReport(appContext, request.params.pageLabel, request.query);
  });

  server.get("/api/v1/pages/:pageLabel/followers", {
    schema: routeSchemas.pageFollowers,
  }, async (request) => {
    const principal = await asFanReader(appContext, await requirePrincipal(request));
    const page = await getPageSummary(appContext, request.params.pageLabel);
    if (!canAccessPage(principal, page.id)) {
      throw new ForbiddenError("Page access denied");
    }
    return getPageFollowersReport(appContext, request.params.pageLabel, request.query);
  });

  server.get("/api/v1/pages/:pageLabel/deleted-fans", {
    schema: routeSchemas.pageDeletedFans,
  }, async (request) => {
    const principal = await asFanReader(appContext, await requirePrincipal(request));
    const page = await getPageSummary(appContext, request.params.pageLabel);
    if (!canAccessPage(principal, page.id)) {
      throw new ForbiddenError("Page access denied");
    }
    return getPageDeletedFansReport(appContext, request.params.pageLabel, request.query);
  });

  server.get("/api/v1/pages/:pageLabel/fans/:platformUserId/card", {
    schema: routeSchemas.pageFanCard,
  }, async (request) => {
    const principal = await asFanReader(appContext, await requirePrincipal(request));
    return readPageFanCard(appContext, principal, { pageLabel: request.params.pageLabel, platformUserId: request.params.platformUserId });
  });

  // «Кто с ним работал» on the fan's card (products package M).
  server.get("/api/v1/pages/:pageLabel/fans/:platformUserId/worked-with", {
    schema: routeSchemas.pageFanWorkedWith,
  }, async (request) => {
    const principal = await asFanReader(appContext, await requirePrincipal(request));
    return readPageFanWorkedWith(appContext, principal, { pageLabel: request.params.pageLabel, platformUserId: request.params.platformUserId });
  });

  server.get("/api/v1/pages/:pageLabel/fans/:platformUserId", {
    schema: routeSchemas.pageFanDetail,
  }, async (request) => {
    const principal = await asFanReader(appContext, await requirePrincipal(request));
    const page = await getPageSummary(appContext, request.params.pageLabel);
    if (!canAccessPage(principal, page.id)) {
      throw new ForbiddenError("Page access denied");
    }
    const report = await getPageFanDetailReport(
      appContext,
      request.params.pageLabel,
      request.params.platformUserId,
      // Bearer principals get the platform lifetime total for THIS page only —
      // `pageScopeFor` returns `undefined` for an owner, which made an
      // owner-role device token read cross-page money off a page-scoped route.
      platformRollupScopeFor(principal, [page.id]),
    );
    // «Был чарджбэк» / «Был возврат» (0454): a person's reader only; a session reads the pages it reaches.
    const chargebackRisk = principal.kind === undefined
      ? await chargebackRiskForFanRef(appContext, principal, { platform: page.platform, fanRef: request.params.platformUserId, pageId: page.id })
      : null;
    return { ...report, chargebackRisk };
  });

  server.get("/api/v1/fans/:platform/:platformUserId", {
    schema: routeSchemas.crossPageFanDetail,
  }, async (request) => {
    const principal = await asFanReader(appContext, await requirePrincipal(request));
    const pageIds = pageScopeFor(principal);
    return getCrossPageFanDetailReport(appContext, {
      platform: request.params.platform,
      platformUserId: request.params.platformUserId,
      ...(pageIds === undefined ? {} : { pageIds }),
    });
  });

  server.get("/api/v2/fans/search", {
    schema: routeSchemas.fansSearch,
  }, async (request) => {
    const principal = await requirePrincipal(request);
    return searchVisibleFans(appContext, principal, request.query);
  });

  // Create fan note
  server.post("/api/v1/pages/:pageLabel/fans/:platformUserId/notes", {
    schema: routeSchemas.createFanNote,
  }, async (request) => {
    const principal = await requirePrincipal(request);
    const page = await getPageSummary(appContext, request.params.pageLabel);
    if (!canAccessPage(principal, page.id)) {
      throw new ForbiddenError("Page access denied");
    }
    const fan = await findPlatformFan(appContext.db, page.platform, request.params.platformUserId);
    if (!fan) {
      throw new NotFoundError(`Fan "${request.params.platformUserId}" not found`);
    }
    const fanPageContexts = await listFanPageContexts(appContext.db, fan.id, [page.id]);
    if (fanPageContexts.length === 0) {
      throw new NotFoundError(`Fan "${request.params.platformUserId}" not found on page "${request.params.pageLabel}"`);
    }
    const note = await createFanNote(appContext.db, {
      fanId: fan.id,
      platformAccountId: page.id,
      authorUserId: principal.user.id,
      body: request.body.body,
    });
    return {
      id: note.id,
      fanId: note.fanId,
      platformAccountId: note.platformAccountId,
      authorUserId: note.authorUserId!,
      body: note.body,
      createdAt: new Date(note.createdAt).toISOString(),
    };
  });
}
