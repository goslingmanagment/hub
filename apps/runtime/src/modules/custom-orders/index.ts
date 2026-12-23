import { customOrderCode, parseCustomOrderCode, routeSchemas } from "@agency_hub_core/contracts";
import { listAgentCustomOrders } from "@agency_hub_core/db";
import { customFindingsListBuilder, customOrderBuilder, customOrdersBoardBuilder, customOrdersDoneBuilder } from "@agency_hub_core/shared";

import {
  actOnCustomOrder,
  urgencyOfRow,
  createCustomOrderOnBoard,
  factsOfRow,
  orderNotFound,
  readCustomOrder,
  readCustomOrderTakers,
} from "../../services/custom-orders/index.ts";
import {
  boardPageNotFound,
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
import { customFindingsAudit } from "../../services/custom-orders/findings-audit.ts";
import { actOnCustomFinding, agentPostCustomFindings } from "../../services/custom-orders/findings.ts";
import { personCustomOrders, personCustomOrderStep } from "../../services/custom-orders/person.ts";
import { requireHumanPrincipal } from "../../services/auth.ts";
import { doorPerson, type PersonDoorOperation } from "../../services/person-door.ts";
import { fromRows } from "../../workboard/rows-read.ts";
import { beginAgentRequest, settleAgentRequest as settled, staticNotFound, writeAgentAudit } from "../agent-read/index.ts";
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
    requireHumanPrincipal(principal);
    const board = await fromRows(appContext, principal, customOrdersBoardBuilder, request.query, () => readCustomOrdersBoard(appContext, principal, request.query));
    if (board === null) throw boardPageNotFound(request.query.pageLabel);
    return board;
  });

  // The facts screen's blocks, each read when it is opened (customs facts spec §13). Static paths: never an order's code.
  server.get("/api/v1/custom-orders/done", { schema: routeSchemas.customOrdersDone }, async (request) => {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    return fromRows(appContext, principal, customOrdersDoneBuilder, request.query, () => readCustomOrdersDone(appContext, principal, request.query));
  });

  server.get("/api/v1/custom-orders/findings", { schema: routeSchemas.customFindingsList }, async (request) => {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    return fromRows(appContext, principal, customFindingsListBuilder, {}, () => readCustomFindings(appContext, principal));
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
    requireHumanPrincipal(principal);
    const order = await fromRows(appContext, principal, customOrderBuilder, request.params, () => readCustomOrder(appContext, principal, request.params.code));
    if (order === null) throw orderNotFound();
    return order;
  });

  server.post("/api/v1/custom-orders/:code", { schema: routeSchemas.customOrderAct }, async (request) => {
    const principal = await requirePrincipal(request);
    return actOnCustomOrder(appContext, principal, { code: request.params.code, body: request.body });
  });

  // A custom with no order (customs facts spec §8): resolved by the check's leader of its page, the customs lead, the owner.
  server.post("/api/v1/custom-orders/findings/:findingId", { schema: routeSchemas.customFindingAct }, async (request) => {
    const principal = await requirePrincipal(request);
    return actOnCustomFinding(appContext, principal, { findingId: request.params.findingId, body: request.body });
  });

  // A separate projection. Never fall through to the writer's cards, including cards of no known page.
  server.get("/api/v1/agent/custom-statuses", { schema: routeSchemas.agentCustomStatuses }, async (request) => {
    const principal = await requireAgentKeyPrincipal(request);
    const operation = "agentCustomStatuses";
    const scope = await beginAgentRequest(appContext, principal, { operation, requiredCapabilities: ["read:work_status"] });
    return settled(scope, async () => {
      const { code, pageLabel, limit } = request.query;
      const pages = scope.pages.filter((p) => pageLabel === undefined || p.pageLabel === pageLabel);
      if (pageLabel !== undefined && !pages.length) throw staticNotFound();
      const pageIds = pages.map((p) => p.id);
      const now = new Date();
      const rows = await listAgentCustomOrders(db, {
        pageIds, noPage: false, open: false, live: code === undefined,
        orderId: code === undefined ? null : parseCustomOrderCode(code), limit: limit + 1,
      });
      const orders = rows.slice(0, limit).map((row) => {
        const facts = factsOfRow(row);
        return {
          code: customOrderCode(row.id), pageLabel: row.pageLabel!, state: row.state,
          deadlineOn: row.deadlineOn, deadlineDefault: row.deadlineDefault,
          shot: facts.shot.value, given: facts.given.value,
          ...(scope.has("read:money") ? {
            atModel: facts.atModel.value, paid: facts.paid.value, burning: urgencyOfRow(row, facts, now).burning,
          } : {}),
          sentAt: row.sentAt?.toISOString() ?? null, givenAt: row.givenAt?.toISOString() ?? null,
          hasGivingMessage: row.givenMessageRef !== null,
        };
      });
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId, operation, pageIds, verbatimText: false, requestSummary: { returned: orders.length },
      });
      return { serverNow: now.toISOString(), truncated: rows.length > limit, orders };
    }, (result) => result.orders.length);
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
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId, operation: "agentCustomFindings",
        pageIds: customScope.pages.filter((page) => request.body.findings.some((one) => one.pageLabel === page.pageLabel)).map((page) => page.id),
        verbatimText: false,
        requestSummary: customFindingsAudit(answer),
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
