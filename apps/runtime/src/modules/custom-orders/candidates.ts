import { routeSchemas } from "@agency_hub_core/contracts";

import { isTestAgent } from "../../services/sandbox/realm.ts";
import { agentCustomCandidates } from "../../services/custom-orders/candidates.ts";
import { beginAgentRequest, settleAgentRequest as settled, writeAgentAudit } from "../agent-read/index.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";

/**
 * Заказ кастома, the reader's candidates of a custom with no order (customs facts spec §8): an agent key that writes the
 * customs and reads money and messages (`write:customs` + `read:money` + `read:messages`), of its pages only. A key that
 * only writes the shooting gains nothing here. Database only.
 */
export function registerCustomCandidateRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requireAgentKeyPrincipal } = ctx.auth;

  server.get("/api/v1/agent/custom-candidates", { schema: routeSchemas.agentCustomCandidates }, async (request) => {
    const principal = await requireAgentKeyPrincipal(request);
    const scope = await beginAgentRequest(appContext, principal, {
      operation: "agentCustomCandidates", requiredCapabilities: ["write:customs", "read:money", "read:messages"],
    });
    const size = (answer: Awaited<ReturnType<typeof agentCustomCandidates>>) => answer.tips.length + answer.tiers.length
      + (answer.nextReview ? 1 : 0) + (answer.context ? answer.context.open.length + answer.context.chat.length + answer.context.sales.length + answer.context.orders.length : 0);
    return settled(scope, async () => {
      const answer = await agentCustomCandidates(appContext, { pages: scope.pages, test: isTestAgent(principal), context: request.query.context });
      await writeAgentAudit(appContext.db, {
        agentKeyId: principal.agentKeyId, operation: "agentCustomCandidates", pageIds: scope.pageIds, verbatimText: true,
        requestSummary: { returned: size(answer) },
      });
      return answer;
    }, size);
  });
}
