import { routeSchemas } from "@agency_hub_core/contracts";

import { requireHumanPrincipal, requireOwner } from "../../services/auth.ts";
import {
  announceSaleVerdict,
  appealSaleVerdictSaid,
  decideSaleAsArbiter,
  openSaleDisputeSaid,
  readArbiterDisputes,
  readUnannouncedVerdicts,
} from "../../services/sale-arbiter.ts";
import {
  answerSaleClaim,
  decideOffPlatformLine,
  decideSaleDispute,
  giveNobodySale,
  keepSalesNobody,
  linkUnlinkedDecision,
  ownerLandInReport,
  readAgentSaleClaims,
  readOffPlatformPending,
  readSaleDispute,
  readSaleDisputeOfClaim,
  readSaleNobody,
  readUnlinkedDecisions,
} from "../../services/sale-claims.ts";
import {
  answerSaleQuestion,
  askSaleQuestion,
  cancelSaleDecisionSaid,
  closeSaleQuestion,
  listSaleDecisionsSaid,
  listSaleQuestionsSaid,
  markSaleDecisionTaken,
  recordSaleDecision,
  type DoorActor,
} from "../../services/sale-decisions-door.ts";
import { readSaleDecisionsFeed } from "../../services/sale-decisions-feed.ts";
import { readSaleHomesFeed } from "../../services/sale-homes-feed.ts";
import { handinActorOf, handinAgentActorOf } from "../../services/shift-handins.ts";
import { realmOf, requireDecidedOfRealm } from "../../services/sandbox/realm.ts";
import { beginAgentRequest, writeAgentAudit } from "../agent-read/index.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";

/**
 * Заявки и договорённости (ecosystem plan 2026-11-12, package G): one service
 * (services/sale-claims.ts) behind its doors. The other side answers a claim by
 * the person's session or the extension's device token (both allow-lists), or
 * an agent key «со слов» (write:shift_reports; the sender checked against the
 * person, the message required); the owner reads a dispute and decides it,
 * confirms or rejects «мимо площадки», leaves the week's unclaimed sales
 * nobody's and ties a decision carried over from the ledger to its sale; an
 * agent key reads the decisions and claims of a person or a sale on its pages.
 * Database only.
 */
export function registerSaleClaimRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requirePrincipal, requireAgentKeyPrincipal } = ctx.auth;
  const db = appContext.db;

  async function owner(request: Parameters<typeof requirePrincipal>[0]) {
    const principal = await requirePrincipal(request);
    requireOwner(principal);
    return realmChecked(request, principal);
  }

  /** A dispute's decider: the owner, or the lead of the sale's team (the service checks who, `requireDisputeDecider`). */
  async function decider(request: Parameters<typeof requirePrincipal>[0]) {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    return realmChecked(request, principal);
  }

  async function realmChecked(request: Parameters<typeof requirePrincipal>[0], principal: Awaited<ReturnType<typeof requirePrincipal>> & { kind?: undefined }) {
    // The wall (sandbox/realm.ts): an owner decides about the sales of their realm only.
    const params = (request as { params?: Record<string, unknown> }).params ?? {};
    const body = ((request as { body?: unknown }).body ?? {}) as Record<string, unknown>;
    const named = [params.transactionId, body.transactionId, ...(Array.isArray(body.transactionIds) ? body.transactionIds : [])]
      .filter((value) => value !== undefined && value !== null).map(Number).filter(Number.isSafeInteger);
    const offPlatformId = params.offPlatformId === undefined ? undefined : Number(params.offPlatformId);
    const pageLabel = typeof body.pageLabel === "string" ? body.pageLabel : undefined;
    await requireDecidedOfRealm(appContext, principal, { transactionIds: named, offPlatformId, pageLabel });
    return principal;
  }

  // --- The other side: the person's doors ----------------------------------

  server.post("/api/v1/sale-claims/:claimId/answer", { schema: routeSchemas.saleClaimAnswer }, async (request) => {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    return answerSaleClaim(appContext, handinActorOf(principal), {
      claimId: request.params.claimId, answer: request.body.answer, note: request.body.note ?? null,
    });
  });

  // --- The owner ---------------------------------------------------------------

  server.get("/api/v1/sale-disputes/:transactionId", { schema: routeSchemas.saleDispute }, async (request) => {
    return readSaleDispute(appContext, await decider(request), request.params.transactionId);
  });

  server.get("/api/v1/sale-disputes/claim/:claimId", { schema: routeSchemas.saleDisputeOfClaim }, async (request) => {
    return readSaleDisputeOfClaim(appContext, await decider(request), request.params.claimId);
  });

  server.post("/api/v1/sale-disputes/decide", { schema: routeSchemas.saleDisputeDecide }, async (request) => {
    return decideSaleDispute(appContext, await decider(request), {
      transactionId: request.body.transactionId, claimId: request.body.claimId, outcome: request.body.outcome, note: request.body.note ?? null,
      shares: request.body.shares, seenSides: request.body.seenSides, pot: request.body.pot,
      // The decision the window's press is about (its «Как решил Генгар»), null — none shown: the one standing, or 409.
      ...(request.body.expectedDecisionId === undefined ? {} : { supersedes: request.body.expectedDecisionId }),
    });
  });

  server.get("/api/v1/off-platform", { schema: routeSchemas.offPlatformPending }, async (request) => {
    return readOffPlatformPending(appContext, await owner(request), request.query);
  });

  server.post("/api/v1/off-platform/:offPlatformId/decide", { schema: routeSchemas.offPlatformDecide }, async (request) => {
    return decideOffPlatformLine(appContext, await owner(request), {
      offPlatformId: request.params.offPlatformId, decision: request.body.decision, pageLabel: request.body.pageLabel, note: request.body.note ?? null,
    });
  });

  server.get("/api/v1/sale-nobody", { schema: routeSchemas.saleNobody }, async (request) => {
    return readSaleNobody(appContext, await owner(request), request.query);
  });

  server.post("/api/v1/sale-nobody/keep", { schema: routeSchemas.saleNobodyKeep }, async (request) => {
    return keepSalesNobody(appContext, await owner(request), request.body);
  });

  server.post("/api/v1/sale-nobody/give", { schema: routeSchemas.saleNobodyGive }, async (request) => {
    return giveNobodySale(appContext, await owner(request), request.body);
  });

  server.get("/api/v1/sale-decisions/unlinked", { schema: routeSchemas.saleDecisionsUnlinked }, async (request) => {
    return readUnlinkedDecisions(appContext, await owner(request));
  });

  server.post("/api/v1/sale-decisions/:decisionId/link", { schema: routeSchemas.saleDecisionLink }, async (request) => {
    return linkUnlinkedDecision(appContext, await owner(request), { decisionId: request.params.decisionId, transactionId: request.body.transactionId });
  });

  // «Зачесть в последний отчёт» (line 3): the delivery is read in the owner's realm by the service.
  server.post("/api/v1/sale-decisions/:decisionId/deliveries/:userId/land", { schema: routeSchemas.saleDeliveryLand }, async (request) => {
    return ownerLandInReport(appContext, await owner(request), {
      decisionId: request.params.decisionId, userId: request.params.userId, shiftId: request.body?.shiftId,
    });
  });

  // --- The agent's door -----------------------------------------------------

  server.get("/api/v1/agent/sale-claims", { schema: routeSchemas.agentSaleClaims }, async (request) => {
    const principal = await requireAgentKeyPrincipal(request);
    // Gengar's key writes reports «со слов»; a reading key of the team reads the same.
    const capability = principal.capabilities.includes("write:shift_reports") ? "write:shift_reports" as const : "read:team" as const;
    const scope = await beginAgentRequest(appContext, principal, { operation: "agentSaleClaims", requiredCapabilities: [capability] });
    const pageIds = scope.pages.map((page) => page.id);
    let delivered = 0;
    try {
      const answer = await readAgentSaleClaims(appContext, { pageIds, ...request.query });
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId, operation: "agentSaleClaims", pageIds, verbatimText: false,
        requestSummary: { returned: answer.decisions.length + answer.claims.length },
      });
      delivered = answer.decisions.length + answer.claims.length;
      return answer;
    } finally {
      await scope.finish(delivered);
    }
  });

  server.post("/api/v1/agent/sale-claims/answer", { schema: routeSchemas.agentSaleClaimAnswer }, async (request) => {
    const principal = await requireAgentKeyPrincipal(request);
    const scope = await beginAgentRequest(appContext, principal, { operation: "agentSaleClaimAnswer", requiredCapabilities: ["write:shift_reports"] });
    const pageIds = scope.pages.map((page) => page.id);
    let delivered = 0;
    try {
      const answer = await answerSaleClaim(appContext, handinAgentActorOf(principal, pageIds, request.body), {
        claimId: request.body.claimId, answer: request.body.answer, note: request.body.note ?? null,
      });
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId, operation: "agentSaleClaimAnswer", pageIds: [], verbatimText: false,
        requestSummary: { claimId: request.body.claimId, outcome: request.body.answer },
      });
      delivered = 1;
      return answer;
    } finally {
      await scope.finish(delivered);
    }
  });

  // --- Gengar's line of a sale's dispute (PR-H3) -----------------------------

  async function arbiterDoor<T>(
    request: Parameters<typeof requireAgentKeyPrincipal>[0],
    operation: "agentSaleDisputes" | "agentSaleVerdictsUnannounced" | "agentSaleVerdict" | "agentSaleVerdictAnnounce" | "agentSaleDisputeOpen" | "agentSaleAppeal",
    capabilities: Array<"review:shift_reports" | "write:shift_reports">,
    run: (scope: { agentKeyId: number; pageIds: number[]; realm: "live" | "test" }) => Promise<T>,
    summary: (answer: T) => { returned?: number; claimId?: number; decisionId?: number; outcome?: string },
  ): Promise<T> {
    const principal = await requireAgentKeyPrincipal(request);
    // The wall (sandbox/realm.ts), besides the key's pages: the sale named is of the key's realm.
    const named = { ...((request as { params?: unknown }).params ?? {}), ...((request as { body?: unknown }).body ?? {}) } as Record<string, unknown>;
    const transactionId = typeof named.transactionId === "number" ? named.transactionId : Number.isSafeInteger(Number(named.transactionId)) ? Number(named.transactionId) : null;
    await requireDecidedOfRealm(appContext, principal, { transactionIds: transactionId === null ? [] : [transactionId] });
    const scope = await beginAgentRequest(appContext, principal, { operation, requiredCapabilities: capabilities });
    const pageIds = scope.pages.map((page) => page.id);
    let delivered = 0;
    try {
      const answer = await run({ agentKeyId: principal.agentKeyId, pageIds, realm: realmOf(principal) });
      const said = summary(answer);
      delivered = said.returned ?? 1;
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId, operation, pageIds: said.returned === undefined ? [] : pageIds, verbatimText: false, requestSummary: said,
      });
      return answer;
    } finally {
      await scope.finish(delivered);
    }
  }

  server.get("/api/v1/agent/sale-disputes", { schema: routeSchemas.agentSaleDisputes }, async (request) =>
    arbiterDoor(request, "agentSaleDisputes", ["review:shift_reports"], (scope) => readArbiterDisputes(appContext, scope, request.query),
      (answer) => ({ returned: answer.disputes.length })));
  server.get("/api/v1/agent/sale-disputes/unannounced", { schema: routeSchemas.agentSaleVerdictsUnannounced }, async (request) =>
    arbiterDoor(request, "agentSaleVerdictsUnannounced", ["review:shift_reports"], (scope) => readUnannouncedVerdicts(appContext, scope),
      (answer) => ({ returned: answer.verdicts.length })));
  server.post("/api/v1/agent/sale-disputes", { schema: routeSchemas.agentSaleDisputeOpen }, async (request) =>
    arbiterDoor(request, "agentSaleDisputeOpen", ["write:shift_reports"], (scope) => openSaleDisputeSaid(appContext, {
      ...scope, telegramUserId: request.body.telegramUserId, sourceRef: request.body.sourceRef,
    }, { transactionId: request.body.transactionId, note: request.body.note ?? null }),
    (answer) => ({ ...(answer.claimId === null ? {} : { claimId: answer.claimId }), outcome: answer.arbiterUntil === null ? "decider" : "arbiter" })));
  server.post("/api/v1/agent/sale-disputes/:transactionId/verdict", { schema: routeSchemas.agentSaleVerdict }, async (request) =>
    arbiterDoor(request, "agentSaleVerdict", ["review:shift_reports", "write:shift_reports"], (scope) => decideSaleAsArbiter(appContext, scope, {
      transactionId: request.params.transactionId, shares: request.body.shares, why: request.body.why, ref: request.body.ref, dryRun: request.body.dryRun,
    }), (answer) => ({ ...(answer.decisionId === null ? {} : { decisionId: answer.decisionId }), outcome: answer.written ? "decided" : "dry_run" })));
  server.post("/api/v1/agent/sale-disputes/:decisionId/announce", { schema: routeSchemas.agentSaleVerdictAnnounce }, async (request) =>
    arbiterDoor(request, "agentSaleVerdictAnnounce", ["review:shift_reports"], (scope) => announceSaleVerdict(appContext, scope, request.params.decisionId),
      (answer) => ({ decisionId: answer.decisionId, outcome: "announced" })));
  server.post("/api/v1/agent/sale-appeals", { schema: routeSchemas.agentSaleAppeal }, async (request) =>
    arbiterDoor(request, "agentSaleAppeal", ["write:shift_reports"], (scope) => appealSaleVerdictSaid(appContext, {
      ...scope, telegramUserId: request.body.telegramUserId, sourceRef: request.body.sourceRef,
    }, { transactionId: request.body.transactionId, decisionId: request.body.decisionId, note: request.body.note ?? null }),
    (answer) => ({ ...(answer.claimId === null ? {} : { claimId: answer.claimId }), outcome: "appealed" })));

  // «Чья продажа» «со слов» (review R2b-3): Gengar's decisions and questions, written in Hub — write:shift_reports.
  async function said<T>(
    request: Parameters<typeof requireAgentKeyPrincipal>[0],
    operation: "agentSaleDecisionAdd" | "agentSaleDecisionCancel" | "agentSaleDecisionApplied" | "agentSaleQuestionAsk" | "agentSaleQuestionAnswer" | "agentSaleQuestionClose",
    words: { telegramUserId?: number; sourceRef?: string },
    write: (actor: DoorActor) => Promise<T>,
    summary: (answer: T) => Record<string, number | string>,
  ): Promise<T> {
    const principal = await requireAgentKeyPrincipal(request);
    // The wall (sandbox/realm.ts), besides the key's pages: the sale or page named is of the key's realm.
    const said = ((request as { body?: unknown }).body ?? {}) as Record<string, unknown>;
    await requireDecidedOfRealm(appContext, principal, {
      transactionIds: typeof said.transactionId === "number" ? [said.transactionId] : [],
      pageLabel: typeof said.pageLabel === "string" ? said.pageLabel : undefined,
    });
    const scope = await beginAgentRequest(appContext, principal, { operation, requiredCapabilities: ["write:shift_reports"] });
    const pageIds = scope.pages.map((page) => page.id);
    let delivered = 0;
    try {
      const answer = await write({ agentKeyId: principal.agentKeyId, pageIds, telegramUserId: words.telegramUserId ?? 0, sourceRef: words.sourceRef ?? "" });
      await writeAgentAudit(db, { agentKeyId: principal.agentKeyId, operation, pageIds: [], verbatimText: false, requestSummary: summary(answer) });
      delivered = 1;
      return answer;
    } finally {
      await scope.finish(delivered);
    }
  }

  async function readSaid<T>(
    request: Parameters<typeof requireAgentKeyPrincipal>[0],
    operation: "agentSaleDecisions" | "agentSaleQuestions",
    read: (pageIds: number[], realm: "live" | "test") => Promise<T>,
    count: (answer: T) => number,
  ): Promise<T> {
    const principal = await requireAgentKeyPrincipal(request);
    const capability = principal.capabilities.includes("write:shift_reports") ? "write:shift_reports" as const : "read:team" as const;
    const scope = await beginAgentRequest(appContext, principal, { operation, requiredCapabilities: [capability] });
    const pageIds = scope.pages.map((page) => page.id);
    const realm = realmOf(principal);
    let delivered = 0;
    try {
      const answer = await read(pageIds, realm);
      delivered = count(answer);
      await writeAgentAudit(db, { agentKeyId: principal.agentKeyId, operation, pageIds, verbatimText: false, requestSummary: { returned: delivered } });
      return answer;
    } finally {
      await scope.finish(delivered);
    }
  }

  server.post("/api/v1/agent/sale-decisions", { schema: routeSchemas.agentSaleDecisionAdd }, async (request) =>
    said(request, "agentSaleDecisionAdd", request.body, (actor) => recordSaleDecision(appContext, actor, request.body),
      (answer) => ({ decisionId: answer.decision.id, outcome: request.body.kind })));
  server.post("/api/v1/agent/sale-decisions/cancel", { schema: routeSchemas.agentSaleDecisionCancel }, async (request) =>
    said(request, "agentSaleDecisionCancel", request.body, (actor) => cancelSaleDecisionSaid(appContext, actor, request.body),
      (answer) => ({ decisionId: answer.decision.id, outcome: "cancelled" })));
  server.post("/api/v1/agent/sale-decisions/applied", { schema: routeSchemas.agentSaleDecisionApplied }, async (request) =>
    said(request, "agentSaleDecisionApplied", {}, (actor) => markSaleDecisionTaken(appContext, actor, request.body),
      (answer) => ({ decisionId: answer.decision.id, outcome: "applied" })));
  server.get("/api/v1/agent/sale-decisions", { schema: routeSchemas.agentSaleDecisions }, async (request) =>
    readSaid(request, "agentSaleDecisions", (pageIds) => listSaleDecisionsSaid(appContext, { pageIds, ...request.query }), (answer) => answer.decisions.length));
  // The ledger's feed of decisions (review R2b-B): every change after a cursor; read:money.
  server.get("/api/v1/agent/sale-decisions/feed", { schema: routeSchemas.agentSaleDecisionsFeed }, async (request) => {
    const principal = await requireAgentKeyPrincipal(request);
    const scope = await beginAgentRequest(appContext, principal, { operation: "agentSaleDecisionsFeed", requiredCapabilities: ["read:money"] });
    const pageIds = scope.pages.map((page) => page.id);
    let delivered = 0;
    try {
      const feed = await readSaleDecisionsFeed(appContext, { pageIds, since: request.query.since, limit: request.query.limit, agentKeyId: principal.agentKeyId, realm: realmOf(principal) });
      delivered = feed.changes.length;
      await writeAgentAudit(db, { agentKeyId: principal.agentKeyId, operation: "agentSaleDecisionsFeed", pageIds, verbatimText: false, requestSummary: { returned: delivered } });
      return feed;
    } finally {
      await scope.finish(delivered);
    }
  });
  // The ledger's feed of computed sale homes (0441, Contract K1): every upsert/retract after a cursor; read:money.
  // Authorize against the key's granted `principal.pageIds` (already single-realm by 0414), not only active `scope.pages`,
  // so retracts emitted when a previously deactivated page is erased are delivered instead of stuck in `held`.
  server.get("/api/v1/agent/sale-homes/feed", { schema: routeSchemas.agentSaleHomesFeed }, async (request) => {
    const principal = await requireAgentKeyPrincipal(request);
    const scope = await beginAgentRequest(appContext, principal, { operation: "agentSaleHomesFeed", requiredCapabilities: ["read:money"] });
    const pageIds = principal.pageIds;
    let delivered = 0;
    try {
      const feed = await readSaleHomesFeed(appContext, { pageIds, since: request.query.since, limit: request.query.limit, agentKeyId: principal.agentKeyId, realm: realmOf(principal) });
      delivered = feed.homes.length;
      await writeAgentAudit(db, { agentKeyId: principal.agentKeyId, operation: "agentSaleHomesFeed", pageIds, verbatimText: false, requestSummary: { returned: delivered } });
      return feed;
    } finally {
      await scope.finish(delivered);
    }
  });
  server.post("/api/v1/agent/sale-questions", { schema: routeSchemas.agentSaleQuestionAsk }, async (request) =>
    said(request, "agentSaleQuestionAsk", request.body, (actor) => askSaleQuestion(appContext, actor, request.body),
      (answer) => ({ questionId: answer.question.id, outcome: request.body.askedOf })));
  server.post("/api/v1/agent/sale-questions/answer", { schema: routeSchemas.agentSaleQuestionAnswer }, async (request) =>
    said(request, "agentSaleQuestionAnswer", request.body, (actor) => answerSaleQuestion(appContext, actor, request.body),
      (answer) => ({ questionId: answer.question.id, outcome: "answered" })));
  server.post("/api/v1/agent/sale-questions/close", { schema: routeSchemas.agentSaleQuestionClose }, async (request) =>
    said(request, "agentSaleQuestionClose", request.body, (actor) => closeSaleQuestion(appContext, actor, request.body),
      (answer) => ({ questionId: answer.question.id, outcome: "closed" })));
  server.get("/api/v1/agent/sale-questions", { schema: routeSchemas.agentSaleQuestions }, async (request) =>
    readSaid(request, "agentSaleQuestions", (pageIds, realm) => listSaleQuestionsSaid(appContext, { pageIds, realm, ...request.query }), (answer) => answer.questions.length));
}
