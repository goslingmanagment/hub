import { routeSchemas } from "@agency_hub_core/contracts";

import { beginAgentRequest, writeAgentAudit } from "../agent-read/index.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";

/** Hub erases nobody: always empty. The ledger's job `hub-erasures` asks for it every 15 minutes. */
export function registerErasureRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requireAgentKeyPrincipal } = ctx.auth;

  server.get("/api/v1/agent/erasures", { schema: routeSchemas.agentErasuresFeed }, async (request) => {
    const principal = await requireAgentKeyPrincipal(request);
    const scope = await beginAgentRequest(appContext, principal, { operation: "agentErasuresFeed", requiredCapabilities: ["read:team", "read:money"] });
    try {
      await writeAgentAudit(appContext.db, {
        agentKeyId: principal.agentKeyId,
        operation: "agentErasuresFeed",
        pageIds: scope.pages.map((page) => page.id),
        verbatimText: false,
        requestSummary: { returned: 0 },
      });
      return { erasures: [], next: request.query.since ?? "0", serverNow: new Date().toISOString() };
    } finally {
      await scope.finish(0);
    }
  });
}
