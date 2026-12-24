import { routeSchemas, type PotDetailResponse, type PotsListResponse } from "@agency_hub_core/contracts";
import { potDetailBuilder, potsListBuilder } from "@agency_hub_core/shared";

import { requireOwner } from "../../services/auth.ts";
import { RowsNotReadyError } from "../../services/errors.ts";
import {
  closePot,
  createPagePots,
  createPot,
  postPotDistribution,
  previewPotDistribution,
  readPotDetail,
  reversePotDistribution,
  updatePotService,
} from "../../services/pots.ts";
import { readPotDistributionsFeed } from "../../services/pots-feed.ts";
import { fromRows } from "../../workboard/rows-read.ts";
import { beginAgentRequest, writeAgentAudit } from "../agent-read/index.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";

/**
 * Workboard pots (0443, H11):
 *  - Owner-only endpoints (`/api/v1/pots*`) for Workboard «Деньги → Общаки»: pot catalog, computed base balances,
 *    unrouted pot sales, legacy ledger pots archive, pure preview, immutable post, and reversal.
 *  - Agent K2 feed (`GET /api/v1/agent/pot-distributions/feed`, `read:money`) for the agency ledger.
 */
export function registerPotsRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requirePrincipal, requireAgentKeyPrincipal } = ctx.auth;
  const db = appContext.db;

  async function owner(request: Parameters<typeof requirePrincipal>[0]) {
    const principal = await requirePrincipal(request);
    requireOwner(principal);
    return principal;
  }

  server.get("/api/v1/pots", { schema: routeSchemas.potsList }, async (request) => {
    const list = await fromRows<Record<never, never>, PotsListResponse | null>(appContext, await owner(request), potsListBuilder, {});
    if (list === null) throw new RowsNotReadyError();
    return list;
  });

  server.post("/api/v1/pots", { schema: routeSchemas.potCreate }, async (request) => {
    return createPot(appContext, await owner(request), request.body);
  });

  server.post("/api/v1/pots/create-page-pots", { schema: routeSchemas.potsCreatePagePots }, async (request) => {
    return createPagePots(appContext, await owner(request), request.body);
  });

  server.get("/api/v1/pots/:potId", { schema: routeSchemas.potDetail }, async (request) => {
    const query = { potId: request.params.potId, day: request.query.day };
    // No such pot is a 404 from the pots themselves; the participants of a day nothing can be posted for are in no row.
    return await fromRows<typeof query, PotDetailResponse | null>(appContext, await owner(request), potDetailBuilder, query)
      ?? await readPotDetail(appContext, query.potId, new Date(), query.day);
  });

  server.patch("/api/v1/pots/:potId", { schema: routeSchemas.potUpdate }, async (request) => {
    return updatePotService(appContext, await owner(request), request.params.potId, request.body);
  });

  server.post("/api/v1/pots/:potId/close", { schema: routeSchemas.potClose }, async (request) => {
    return closePot(appContext, await owner(request), request.params.potId);
  });

  server.post("/api/v1/pots/:potId/preview", { schema: routeSchemas.potDistributionPreview }, async (request) => {
    await owner(request);
    return previewPotDistribution(appContext, request.params.potId, request.body);
  });

  server.post("/api/v1/pots/:potId/distributions", { schema: routeSchemas.potDistributionPost }, async (request) => {
    return postPotDistribution(appContext, await owner(request), request.params.potId, request.body);
  });

  server.post("/api/v1/pots/distributions/:distributionId/reverse", { schema: routeSchemas.potDistributionReverse }, async (request) => {
    return reversePotDistribution(appContext, await owner(request), request.params.distributionId, request.body);
  });

  // Contract K2: ledger's feed of posted & reversed Workboard pot distributions (`read:money`).
  // Authorized against `principal.pageIds` (all granted pages).
  server.get("/api/v1/agent/pot-distributions/feed", { schema: routeSchemas.agentPotDistributionsFeed }, async (request) => {
    const principal = await requireAgentKeyPrincipal(request);
    const scope = await beginAgentRequest(appContext, principal, {
      operation: "agentPotDistributionsFeed",
      requiredCapabilities: ["read:money"],
    });
    const pageIds = principal.pageIds;
    let delivered = 0;
    try {
      const feed = await readPotDistributionsFeed(appContext, {
        pageIds,
        since: request.query.since,
        limit: request.query.limit,
        agentKeyId: principal.agentKeyId,
      });
      delivered = feed.changes.length;
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId,
        operation: "agentPotDistributionsFeed",
        pageIds,
        verbatimText: false,
        requestSummary: { returned: delivered },
      });
      return feed;
    } finally {
      await scope.finish(delivered);
    }
  });
}
