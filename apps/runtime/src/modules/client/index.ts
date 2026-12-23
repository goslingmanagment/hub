import { routeSchemas, type ClientBootstrapResponse } from "@agency_hub_core/contracts";

import { pageScopeFor } from "../../api/request-auth.ts";
import { isChatspaceServer } from "../../services/chatspace-server.ts";
import { buildClientBootstrap } from "../../services/client-bootstrap.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";
import { registerClientFeedRoutes } from "./feed.ts";
import { registerClientProfileFromGenerationRoutes } from "./profile-from-generation.ts";
import { registerClientRecapRoutes } from "./recaps.ts";
import { registerClientAiUsageRoutes } from "./ai-usage.ts";
import { registerClientClaimRoutes } from "./claim.ts";
import { registerClientConnectivityRoutes } from "./connectivity.ts";
import { registerClientAudienceNewRoutes } from "./audience-new.ts";
import { registerClientHealthViewRoutes } from "./health.ts";
import { registerClientHeldSendsRoutes } from "./held-sends.ts";
import { registerClientSendAttributionRoutes } from "./send-attributions.ts";
import { registerClientDeletedMessageRoutes } from "./deleted-messages.ts";
import { registerClientFanslyProxyRoutes } from "./fansly-proxies.ts";
import { registerClientOnlyfansFeedRoutes } from "./onlyfans-feed.ts";
import { registerClientNoteAttributionRoutes } from "./note-attributions.ts";
import { registerClientActivityRoutes } from "./activity.ts";
import { registerClientInConversationRoutes } from "./in-conversation.ts";
import { registerClientFanCardRoutes } from "./fan-card.ts";
import { registerClientFanMarksRoutes } from "./fan-marks.ts";
import { registerChatterStatsRoutes } from "./chatter-stats.ts";
import { registerAccountReportsRoutes } from "./account-reports.ts";
import { registerWorkboardRowRoutes } from "./workboard-rows.ts";
import { registerWorkboardTodayRoutes } from "./workboard-today.ts";
import { registerAccountPayRoutes } from "./account-pay.ts";
import { registerAccountPotsRoutes } from "./account-pots.ts";
import { registerShiftReportNotesRoutes } from "./shift-report-notes.ts";
import { registerTeamSalesRoutes } from "./team-sales.ts";
import { registerClientWinBackRoutes } from "./win-back.ts";
import { registerClientFanBadgesRoutes } from "./fan-badges.ts";
import { registerClientOnlineRoutes } from "./online.ts";
import { registerClientHandoffRoutes } from "./handoff.ts";
import { registerWorkboardLiveRoutes } from "./live.ts";
import { registerClientSpenderAwaitingReplyRoutes } from "./spender-awaiting-reply.ts";
import { registerClientSpenderStatsRoutes } from "./spender-stats.ts";
import { registerTeamCoverageRoutes } from "./team-coverage.ts";

/**
 * The chat extension's routes under `/api/v1/client/` (chat-extension
 * architecture §8), and the dashboard routes about the extension. Every handler
 * of them lives in this module; the schemas live in
 * `packages/contracts/src/routes-client.ts`. Beside them, ChatGoose Doctor's
 * door (`/api/v1/diag/`): connectivity.ts, `routes-connectivity.ts`.
 */
export async function registerClientRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requirePrincipal } = ctx.auth;

  server.get("/api/v1/client/bootstrap", {
    schema: routeSchemas.clientBootstrap,
  }, async (request): Promise<ClientBootstrapResponse> => {
    // requirePrincipal: no principal → 401, an agent key → 403 (requireHumanPrincipal).
    const principal = await requirePrincipal(request);
    // A cookie session → 403: the bootstrap is a client's, not the dashboard's.
    return buildClientBootstrap(appContext, {
      user: principal.user,
      pageIds: pageScopeFor(principal) ?? null,
      // H-3: the client checks this before it trusts a narrow token.
      tokenClient: principal.clientProfile ?? null,
      // Everyone else's poll is a 403: they are not offered it at all.
      mayPoll: isChatspaceServer(appContext, principal),
    });
  });

  registerClientRecapRoutes(server, ctx);
  registerClientFeedRoutes(server, ctx);
  registerClientProfileFromGenerationRoutes(server, ctx);
  registerClientAiUsageRoutes(server, ctx);
  registerClientSpenderStatsRoutes(server, ctx);
  registerClientSpenderAwaitingReplyRoutes(server, ctx);
  registerClientClaimRoutes(server, ctx);
  registerClientHeldSendsRoutes(server, ctx);
  registerClientAudienceNewRoutes(server, ctx);
  registerClientSendAttributionRoutes(server, ctx);
  registerClientDeletedMessageRoutes(server, ctx);
  registerClientFanslyProxyRoutes(server, ctx);
  registerClientOnlyfansFeedRoutes(server, ctx);
  registerClientNoteAttributionRoutes(server, ctx);
  registerClientActivityRoutes(server, ctx);
  registerClientInConversationRoutes(server, ctx);
  registerClientFanCardRoutes(server, ctx);
  registerClientFanMarksRoutes(server, ctx);
  registerClientWinBackRoutes(server, ctx);
  registerClientOnlineRoutes(server, ctx);
  registerClientFanBadgesRoutes(server, ctx);
  registerChatterStatsRoutes(server, ctx);
  registerAccountReportsRoutes(server, ctx);
  registerWorkboardTodayRoutes(server, ctx);
  registerWorkboardLiveRoutes(server, ctx);
  registerWorkboardRowRoutes(server, ctx);
  registerAccountPayRoutes(server, ctx);
  registerAccountPotsRoutes(server, ctx);
  registerShiftReportNotesRoutes(server, ctx);
  registerTeamSalesRoutes(server, ctx);
  registerClientHandoffRoutes(server, ctx);
  registerClientHealthViewRoutes(server, ctx);
  registerTeamCoverageRoutes(server, ctx);
  await registerClientConnectivityRoutes(server, ctx);
}
