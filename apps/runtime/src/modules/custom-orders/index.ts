import { routeSchemas } from "@agency_hub_core/contracts";

import {
  actOnCustomOrder,
  createCustomOrderOnBoard,
  dismissCustomLookalike,
  readCustomOrder,
  readCustomOrderTakers,
} from "../../services/custom-orders/index.ts";
import {
  readCustomFindings,
  readCustomOrderChanges,
  readCustomOrdersBoard,
  readCustomOrdersDone,
} from "../../services/custom-orders/board.ts";
import {
  agentActOnCustomFinding,
  agentCreateCustomOrder,
  agentCustomEvents,
  agentListCustomOrders,
  agentReportCustomCards,
  agentUpdateCustomOrder,
  type AgentCustomScope,
} from "../../services/custom-orders/agent.ts";
import { actOnCustomFinding, agentPostCustomFindings } from "../../services/custom-orders/findings.ts";
import { personCustomOrders, personCustomOrderStep } from "../../services/custom-orders/person.ts";
import { doorPerson, type PersonDoorOperation } from "../../services/person-door.ts";
import { beginAgentRequest, settleAgentRequest as settled, writeAgentAudit } from "../agent-read/index.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";
import { registerCustomCandidateRoutes } from "./candidates.ts";

/**
 * Заказ кастома (ecosystem plan 2026-11-12, package I): the board «Кастомы» of
 * Workboard by any session (`/api/v1/custom-orders…`), and the agent key's door
 * (`/api/v1/agent/custom-orders…`, write:customs). The extension's own routes
 * stay in modules/client (fan-card.ts, handoff.ts). The routes' auth blocks
 * decide who calls; the services decide what each sees and may do. Nothing here
 * talks to a platform.
 */
export function registerCustomOrderRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requirePrincipal, requireAgentKeyPrincipal } = ctx.auth;
  const db = appContext.db;
  // The reader's candidates of a custom with no order (customs facts spec §8): a file of their own.
  registerCustomCandidateRoutes(server, ctx);

  // «Съёмка» AS THE SIGNED-IN PERSON (package C3): ContentOps' key and the person's grant (services/person-door.ts).
  const as = async (request: { body: { client: string; grant: string } } & Parameters<typeof requireAgentKeyPrincipal>[0], operation: PersonDoorOperation) =>
    doorPerson(appContext, await requireAgentKeyPrincipal(request), request.body, operation);
  server.post("/api/v1/person/custom-orders/list", { schema: routeSchemas.personCustomOrderList }, async (request) =>
    personCustomOrders(appContext, await as(request, "personCustomOrderList"), { modelSlug: request.body.modelSlug }));
  server.post("/api/v1/person/custom-orders/step", { schema: routeSchemas.personCustomOrderStep }, async (request) => {
    const { client: _client, grant: _grant, ...body } = request.body;
    return personCustomOrderStep(appContext, await as(request, "personCustomOrderStep"), body);
  });

  server.get("/api/v1/custom-orders", { schema: routeSchemas.customOrdersBoard }, async (request) => {
    const principal = await requirePrincipal(request);
    return readCustomOrdersBoard(appContext, principal, request.query);
  });

  // The facts screen's blocks, each read when it is opened (customs facts spec §13). Static paths: never an order's code.
  server.get("/api/v1/custom-orders/done", { schema: routeSchemas.customOrdersDone }, async (request) => {
    const principal = await requirePrincipal(request);
    return readCustomOrdersDone(appContext, principal, request.query);
  });

  server.get("/api/v1/custom-orders/findings", { schema: routeSchemas.customFindingsList }, async (request) => {
    const principal = await requirePrincipal(request);
    return readCustomFindings(appContext, principal);
  });

  server.get("/api/v1/custom-orders/changes", { schema: routeSchemas.customOrderChanges }, async (request) => {
    const principal = await requirePrincipal(request);
    return readCustomOrderChanges(appContext, principal);
  });

  server.get("/api/v1/custom-orders/takers", { schema: routeSchemas.customOrderTakers }, async (request) => {
    const principal = await requirePrincipal(request);
    return readCustomOrderTakers(appContext, principal, request.query);
  });

  server.post("/api/v1/custom-orders", { schema: routeSchemas.customOrderCreate }, async (request) => {
    const principal = await requirePrincipal(request);
    return createCustomOrderOnBoard(appContext, principal, request.body);
  });

  server.get("/api/v1/custom-orders/:code", { schema: routeSchemas.customOrder }, async (request) => {
    const principal = await requirePrincipal(request);
    return readCustomOrder(appContext, principal, request.params.code);
  });

  server.post("/api/v1/custom-orders/:code", { schema: routeSchemas.customOrderAct }, async (request) => {
    const principal = await requirePrincipal(request);
    return actOnCustomOrder(appContext, principal, { code: request.params.code, body: request.body });
  });

  server.post("/api/v1/custom-orders/sales/:transactionRef/dismiss", { schema: routeSchemas.customSaleDismiss }, async (request) => {
    const principal = await requirePrincipal(request);
    return dismissCustomLookalike(appContext, principal, request.params.transactionRef);
  });

  // A custom with no order (customs facts spec §8): resolved by the check's leader of its page, the customs lead, the owner.
  server.post("/api/v1/custom-orders/findings/:findingId", { schema: routeSchemas.customFindingAct }, async (request) => {
    const principal = await requirePrincipal(request);
    return actOnCustomFinding(appContext, principal, { findingId: request.params.findingId, body: request.body });
  });

  // --- Agent keys (write:customs) -------------------------------------------

  async function agentScope(
    request: Parameters<typeof requireAgentKeyPrincipal>[0],
    operation: string,
    also: ReadonlyArray<"read:money" | "read:messages"> = [],
  ) {
    const principal = await requireAgentKeyPrincipal(request);
    const scope = await beginAgentRequest(appContext, principal, { operation, requiredCapabilities: ["write:customs", ...also] });
    // What a step names besides the shooting needs its own capability (customs facts spec §11): the service checks it.
    const customScope: AgentCustomScope = {
      principal, pages: scope.pages.map((page) => ({ id: page.id, pageLabel: page.pageLabel, platform: page.platform, modelSlug: page.modelSlug })),
      money: scope.has("read:money"), texts: scope.has("read:messages"),
    };
    return { principal, scope, customScope };
  }

  server.get("/api/v1/agent/custom-orders", { schema: routeSchemas.agentCustomOrders }, async (request) => {
    const { principal, scope, customScope } = await agentScope(request, "agentCustomOrders");
    return settled(scope, async () => {
      const answer = await agentListCustomOrders(appContext, customScope, request.query);
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId, operation: "agentCustomOrders", pageIds: scope.pageIds, verbatimText: true,
        requestSummary: { returned: answer.orders.length },
      });
      return answer;
    }, (answer) => answer.orders.length);
  });

  server.post("/api/v1/agent/custom-orders", { schema: routeSchemas.agentCustomOrderCreate }, async (request) => {
    const { principal, scope, customScope } = await agentScope(request, "agentCustomOrderCreate");
    return settled(scope, async () => {
      const answer = await agentCreateCustomOrder(appContext, customScope, request.body);
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId, operation: "agentCustomOrderCreate",
        pageIds: customScope.pages.filter((page) => page.pageLabel === request.body.pageLabel).map((page) => page.id),
        verbatimText: false, requestSummary: { customOrderId: answer.order.id, outcome: answer.outcome },
      });
      return answer;
    });
  });

  server.post("/api/v1/agent/custom-orders/:code", { schema: routeSchemas.agentCustomOrderUpdate }, async (request) => {
    const { principal, scope, customScope } = await agentScope(request, "agentCustomOrderUpdate");
    return settled(scope, async () => {
      const answer = await agentUpdateCustomOrder(appContext, customScope, request.params.code, request.body);
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId, operation: "agentCustomOrderUpdate",
        pageIds: customScope.pages.filter((page) => page.pageLabel === answer.order.pageLabel).map((page) => page.id),
        verbatimText: false, requestSummary: { customOrderId: answer.order.id, outcome: answer.outcome, reasonCode: request.body.action },
      });
      return answer;
    });
  });

  // What changed on the key's orders and findings after a cursor (the history): people's steps on the board included.
  server.get("/api/v1/agent/custom-orders/events", { schema: routeSchemas.agentCustomEvents }, async (request) => {
    const { principal, scope, customScope } = await agentScope(request, "agentCustomEvents", ["read:messages"]);
    return settled(scope, async () => {
      const answer = await agentCustomEvents(appContext, customScope, request.query);
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId, operation: "agentCustomEvents", pageIds: scope.pageIds, verbatimText: false,
        requestSummary: { returned: answer.events.length },
      });
      return answer;
    }, (answer) => answer.events.length);
  });

  server.post("/api/v1/agent/custom-orders/cards", { schema: routeSchemas.agentCustomCards }, async (request) => {
    const { principal, scope, customScope } = await agentScope(request, "agentCustomCards");
    return settled(scope, async () => {
      const answer = await agentReportCustomCards(appContext, customScope, request.body);
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId, operation: "agentCustomCards", pageIds: [], verbatimText: false,
        requestSummary: { returned: request.body.cards.length, outcome: `opened:${answer.opened}.closed:${answer.closed}` },
      });
      return answer;
    });
  });

  server.post("/api/v1/agent/custom-findings", { schema: routeSchemas.agentCustomFindings }, async (request) => {
    const { principal, scope, customScope } = await agentScope(request, "agentCustomFindings", ["read:money", "read:messages"]);
    return settled(scope, async () => {
      const answer = await agentPostCustomFindings(appContext, customScope, request.body);
      const count = (outcome: string) => answer.findings.filter((one) => one.outcome === outcome).length;
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId, operation: "agentCustomFindings",
        pageIds: customScope.pages.filter((page) => request.body.findings.some((one) => one.pageLabel === page.pageLabel)).map((page) => page.id),
        verbatimText: false,
        requestSummary: {
          returned: answer.findings.length,
          outcome: `created:${count("created")}.dismissed:${count("dismissed")}.already:${count("already")}.not_found:${count("not_found")}.reviewed:${count("reviewed")}.unverified:${count("unverified")}`,
        },
      });
      return answer;
    });
  });

  // A finding answered on a person's word (onBehalfOf + requestRef): the board's own answer, as that person.
  server.post("/api/v1/agent/custom-findings/:findingId", { schema: routeSchemas.agentCustomFindingAct }, async (request) => {
    const { principal, scope, customScope } = await agentScope(request, "agentCustomFindingAct", ["read:messages"]);
    return settled(scope, async () => {
      const answer = await agentActOnCustomFinding(appContext, customScope, request.params.findingId, request.body);
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId, operation: "agentCustomFindingAct",
        pageIds: customScope.pages.filter((page) => page.pageLabel === answer.finding.pageLabel).map((page) => page.id),
        verbatimText: false, requestSummary: { outcome: answer.finding.status, reasonCode: request.body.step.action },
      });
      return answer;
    });
  });
}
