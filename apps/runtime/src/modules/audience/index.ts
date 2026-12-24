import { routeSchemas, type FanPulseList, type FanPulsePages, type FanPulsePreview } from "@agency_hub_core/contracts";
import {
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
  type HumanAuthPrincipal,
} from "../../services/auth.ts";
import { ForbiddenError, NotFoundError } from "../../services/errors.ts";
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
import { storedSourceTexts } from "../../services/fan-source-rows.ts";
import { fanSourceHistory, fanSourceHold, fanSourceList, fanSources, saveFanSourceView, type SourceKeep } from "../../services/fan-sources.ts";
import { pulseHistory, pulseList, pulsePageFor, pulsePreviews, pulseWalk, readFanPulsePaged, setPulseDate } from "../../services/fan-pulse.ts";
import { analyticsRead } from "../analytics-read.ts";
import { pulseKeep, sourceKeep } from "../kept.ts";
import { readPulseDirectory } from "../pulse-directory.ts";
import { asFanReader } from "../../services/fan-reads.ts";
import { fromRows, servedFromRows } from "../../workboard/rows-read.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";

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
    return fromRows<{ counts?: "0" | "1" | undefined }, FanPulsePages>(appContext, principal, fanPulsePagesBuilder, request.query,
      () => readPulseDirectory(appContext, reply, principal, request.query));
  });

  server.get("/api/v1/fan-pulse/:pageLabel", { schema: routeSchemas.fanPulseList }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const principal = await requirePrincipal(request);
    requireSessionUser(principal);
    const { pageLabel } = request.params;
    const { page, user, related } = await pulsePageFor(appContext, principal, pageLabel);
    const report = principal.kind === undefined && principal.user.role === "owner";
    const { queue, limit, cursor } = request.query;
    // A queue in parts; asked for nothing in particular — everyone at once, as the page was always read.
    const walk = queue !== undefined || limit !== undefined || cursor !== undefined ? pulseWalk(appContext, page, { user, related }, request.query) : null;
    const old = async () => {
      const keep = await pulseKeep(appContext);
      return walk ? analyticsRead(appContext, reply, {
        op: "fanPulsePart", lane: "heavy", principal, pageScope: related, query: { page: page.id, queue, limit, cursor, report },
      }, (app) => readFanPulsePaged(app, page, { user, related }, { queue, limit, cursor }, { keep, report }))
        : analyticsRead(appContext, reply, { op: "fanPulseList", lane: "heavy", principal, pageScope: related, query: { page: page.id, report } },
          (app) => pulseList(app, page, user, related, { keep, report }));
    };
    // The team's thirty days (`calibration.reach`) are in no row and come with the owner's list: all its parts are of one read.
    if (report) return old();
    const query = { pageLabel, ...(walk && { queue: walk.queue, limit: walk.limit, from: walk.from }) };
    // A page whose rows are not there yet.
    return await fromRows<WbPulseListQuery, FanPulseList | null>(appContext, principal, signedPulseList(walk?.sign), query, old) ?? await old();
  });

  server.get("/api/v1/fan-pulse/:pageLabel/previews", { schema: routeSchemas.fanPulsePreviews }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const principal = await requirePrincipal(request);
    requireSessionUser(principal);
    const { pageLabel } = request.params;
    const { page } = await pulsePageFor(appContext, principal, pageLabel);
    const members = [...new Set(request.query.members.split(",").map(Number))].sort((a, b) => a - b);
    const old = () => analyticsRead(appContext, reply, { op: "fanPulsePreviews", lane: "fast", principal, pageScope: [page.id], query: { members } },
      (app) => pulsePreviews(app, page, members));
    return await fromRows<{ pageLabel: string; members: readonly number[] }, { messages: FanPulsePreview[] } | null>(
      appContext, principal, fanPulsePreviewsBuilder, { pageLabel, members }, old) ?? await old();
  });

  server.put("/api/v1/fan-pulse/:pageLabel/members/:member/date", { schema: routeSchemas.fanPulseDate }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    return setPulseDate(appContext, await requirePrincipal(request), request.params.pageLabel, Number(request.params.member), request.body);
  });

  server.get("/api/v1/fan-pulse/:pageLabel/members/:member", { schema: routeSchemas.fanPulseHistory }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const principal = await requirePrincipal(request);
    const { page } = await pulsePageFor(appContext, principal, request.params.pageLabel);
    const member = Number(request.params.member);
    const { before } = request.query;
    return analyticsRead(appContext, reply, { op: "fanPulseHistory", lane: "fast", principal, pageScope: [page.id], query: { member, before } },
      (app) => pulseHistory(app, page, member, before));
  });

  // The rows are for people alone: a device's token is refused as before, not answered with nothing.
  const sessionOf = async (request: FastifyRequest) => {
    const principal = await requirePrincipal(request);
    requireSessionUser(principal);
    return principal;
  };
  const sourceKeepFor = async (principal: HumanAuthPrincipal): Promise<SourceKeep> => ({
    ...await sourceKeep(appContext),
    stored: await servedFromRows(appContext, principal) ? async (page) => (await storedSourceTexts(appContext.db, [page])).get(page) : undefined,
  });

  server.get("/api/v1/fan-sources", { schema: routeSchemas.fanSources }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const principal = await sessionOf(request);
    return fromRows(appContext, principal, fanSourcesBuilder, {}, () => fanSources(appContext, principal));
  });

  server.get("/api/v1/fan-sources/:binding", { schema: routeSchemas.fanSourceList }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const principal = await sessionOf(request);
    const binding = Number(request.params.binding);
    const board = await fromRows(appContext, principal, fanSourceListBuilder, { binding },
      async () => fanSourceList(appContext, principal, binding, { keep: await sourceKeepFor(principal) }));
    if (board === null) throw new NotFoundError("No such source");
    return board;
  });

  server.get("/api/v1/fan-sources/:binding/members/:member", { schema: routeSchemas.fanSourceHistory }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const principal = await sessionOf(request);
    return fanSourceHistory(appContext, principal, Number(request.params.binding), Number(request.params.member),
      { keep: await sourceKeepFor(principal) });
  });

  server.put("/api/v1/fan-sources/:binding/members/:member/hold", { schema: routeSchemas.fanSourceHold }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const principal = await sessionOf(request);
    return fanSourceHold(appContext, principal, Number(request.params.binding), Number(request.params.member), request.body,
      { keep: await sourceKeepFor(principal) });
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
