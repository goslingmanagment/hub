import { routeSchemas } from "@agency_hub_core/contracts";

import {
  agentCloseMatter,
  agentCommentMatter,
  agentOpenMatter,
  matterTextDigest,
  readClientMatters,
  readMattersList,
  readMattersWaiting,
  type AgentMatterScope,
} from "../../services/matters.ts";
import { requireOwner } from "../../services/auth.ts";
import { acknowledgePaymentReversalAs } from "../../services/payment-reversal-matters.ts";
import {
  decideReversalsAs,
  quoteReversalDeductions,
  readAgentReversalDeductionsSnapshot,
  readReversalDeductionsQueue,
} from "../../services/reversal-deductions.ts";
import { surfaceDueSaleDisputes } from "../../services/sale-claims.ts";
import { realmOf } from "../../services/sandbox/realm.ts";
import { beginAgentRequest, settleAgentRequest as settled, writeAgentAudit } from "../agent-read/index.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";

/**
 * Дела (ecosystem plan, package D): a person's matters by session
 * (`/api/v1/matters`, the owner's every one), «Ждут вас» and «Решения» from
 * matters (`/api/v1/matters/waiting`), the extension's count
 * (`/api/v1/client/matters`), an agent key's writes by reason key
 * (`/api/v1/agent/matters…`, write:matters), and the owner's «Проверено» on a
 * chargeback or a refund (`/api/v1/payment-reversals/:id/ack`). The routes' auth blocks decide
 * who calls; the services decide what each reads. Nothing here talks to a
 * platform.
 */
export function registerMatterRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requirePrincipal, requireAgentKeyPrincipal } = ctx.auth;
  const db = appContext.db;

  // A dispute whose time on Gengar's line is over reaches its decider now, not at the next claims' pass (PR-H3): on
  // «Ждут вас» and on the list of matters alike.
  const surfaceDisputes = () => surfaceDueSaleDisputes(appContext).catch((error: unknown) => {
    appContext.logger.warn({ err: error }, "sale disputes: surfacing on a read of matters failed");
  });

  server.get("/api/v1/matters", { schema: routeSchemas.mattersList }, async (request) => {
    const principal = await requirePrincipal(request);
    if (principal.previewOwnerId === undefined) await surfaceDisputes();
    return readMattersList(appContext, principal, request.query);
  });

  server.get("/api/v1/matters/waiting", { schema: routeSchemas.mattersWaiting }, async (request) => {
    const principal = await requirePrincipal(request);
    if (principal.previewOwnerId === undefined) await surfaceDisputes();
    return readMattersWaiting(appContext, principal, request.query);
  });

  server.get("/api/v1/client/matters", { schema: routeSchemas.clientMatters }, async (request) => {
    const principal = await requirePrincipal(request);
    return readClientMatters(appContext, principal);
  });

  // «Проверено» on a chargeback or a refund (0454): the event's own step, which resolves its `chargeback.review`.
  server.post("/api/v1/payment-reversals/:id/ack", { schema: routeSchemas.paymentReversalAck }, async (request) => {
    const principal = await requirePrincipal(request);
    requireOwner(principal);
    return acknowledgePaymentReversalAs(appContext, principal, {
      id: request.params.id,
      byUserId: principal.user.id,
      actor: { door: "workboard", userId: principal.user.id },
    });
  });

  // Chargeback/refund clawbacks (0456): Workboard owner queue, read-only Ledger pay preview, and decision write.
  server.get("/api/v1/reversal-deductions", { schema: routeSchemas.reversalDeductionsQueue }, async (request) => {
    const principal = await requirePrincipal(request);
    requireOwner(principal);
    return readReversalDeductionsQueue(appContext, principal, request.query);
  });

  server.post("/api/v1/reversal-deductions/quote", { schema: routeSchemas.reversalDeductionsQuote }, async (request) => {
    const principal = await requirePrincipal(request);
    requireOwner(principal);
    return quoteReversalDeductions(appContext, principal, request.body);
  });

  server.post("/api/v1/reversal-deductions/decide", { schema: routeSchemas.reversalDeductionsDecide }, async (request) => {
    const principal = await requirePrincipal(request);
    requireOwner(principal);
    return decideReversalsAs(appContext, principal, request.body, {
      actor: { door: "workboard", userId: principal.user.id },
    });
  });

  // Ledger snapshot of live person/agency chargeback deduction decisions & pending targets (`read:money`, ETag/304).
  server.get("/api/v1/agent/reversal-deductions", { schema: routeSchemas.agentReversalDeductions }, async (request, reply) => {
    const principal = await requireAgentKeyPrincipal(request);
    const scope = await beginAgentRequest(appContext, principal, {
      operation: "agentReversalDeductions",
      requiredCapabilities: ["read:money"],
    });
    const pageIds = principal.pageIds;
    let delivered = 0;
    try {
      const rawIfNoneMatch = request.headers["if-none-match"];
      const ifNoneMatch = Array.isArray(rawIfNoneMatch) ? rawIfNoneMatch[0] : rawIfNoneMatch;
      const result = await readAgentReversalDeductionsSnapshot(appContext, {
        pageIds,
        realm: realmOf(principal),
        ifNoneMatch,
      });
      reply.header("etag", result.etag);
      if (result.notModified) {
        await writeAgentAudit(db, {
          agentKeyId: principal.agentKeyId,
          operation: "agentReversalDeductions",
          pageIds,
          verbatimText: false,
          requestSummary: { returned: 0 },
        });
        // Fastify serializes send(null) on 304 into Content-Length: 4 ("null") without a body,
        // breaking strict HTTP/2 clients. Passing undefined omits both Content-Length and Content-Type.
        return reply.code(304).send(undefined as never);
      }
      delivered = result.body.deductions.length + result.body.pending.length;
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId,
        operation: "agentReversalDeductions",
        pageIds,
        verbatimText: false,
        requestSummary: { returned: delivered },
      });
      return result.body;
    } finally {
      await scope.finish(delivered);
    }
  });

  // --- Agent keys (write:matters) -------------------------------------------

  async function agentScope(request: Parameters<typeof requireAgentKeyPrincipal>[0], operation: string) {
    const principal = await requireAgentKeyPrincipal(request);
    const scope = await beginAgentRequest(appContext, principal, { operation, requiredCapabilities: ["write:matters"] });
    const matterScope: AgentMatterScope = { principal, pages: scope.pages.map((page) => ({ id: page.id, pageLabel: page.pageLabel })) };
    return { principal, scope, matterScope };
  }

  server.post("/api/v1/agent/matters", { schema: routeSchemas.agentMatterOpen }, async (request) => {
    const { principal, scope, matterScope } = await agentScope(request, "agentMatterOpen");
    return settled(scope, async () => {
      const opened = await agentOpenMatter(appContext, matterScope, request.body);
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId,
        operation: "agentMatterOpen",
        pageIds: matterScope.pages.filter((page) => request.body.pageLabels?.includes(page.pageLabel)).map((page) => page.id),
        verbatimText: false,
        requestSummary: { matterId: opened.matter.id, created: opened.transition === "opened", outcome: opened.transition },
      });
      return opened;
    });
  });

  server.post("/api/v1/agent/matters/close", { schema: routeSchemas.agentMatterClose }, async (request) => {
    const { principal, scope, matterScope } = await agentScope(request, "agentMatterClose");
    return settled(scope, async () => {
      const closed = await agentCloseMatter(appContext, matterScope, request.body);
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId,
        operation: "agentMatterClose",
        pageIds: [],
        verbatimText: false,
        requestSummary: { matterId: closed.matter.id, outcome: closed.transition, reasonCode: request.body.how },
      });
      return closed;
    });
  });

  server.post("/api/v1/agent/matters/comment", { schema: routeSchemas.agentMatterComment }, async (request) => {
    const { principal, scope, matterScope } = await agentScope(request, "agentMatterComment");
    return settled(scope, async () => {
      const commented = await agentCommentMatter(appContext, matterScope, request.body);
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId,
        operation: "agentMatterComment",
        pageIds: [],
        verbatimText: false,
        requestSummary: { matterId: commented.matter.id, textSha256: matterTextDigest(request.body.text), textLength: request.body.text.length },
      });
      return commented;
    });
  });
}
