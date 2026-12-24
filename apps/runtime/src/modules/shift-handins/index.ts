import { routeSchemas } from "@agency_hub_core/contracts";
import { shiftReportBuilder, shiftReportCurrentBuilder, shiftReportsListBuilder } from "@agency_hub_core/shared";
import type { FastifyReply, FastifyRequest } from "fastify";

import { requireHumanPrincipal, type AgentAuthPrincipal } from "../../services/auth.ts";
import {
  addShiftReportOffPlatform,
  handinActorOf,
  handinAgentActorOf,
  listedDaysOf,
  listShiftReports,
  readAgentShiftReport,
  readShiftReport,
  readShiftReportClaimable,
  readShiftReportsFeed,
  reportSaleToOwner,
  SaleAlreadyYoursError,
  setShiftReportComment,
  setShiftReportLine,
  withdrawShiftReportOffPlatform,
} from "../../services/shift-handins.ts";
import {
  addShiftReportSighting,
  answerShiftReportCheck,
  answerShiftReportProposal,
  askShiftReport,
  BoardConflictError,
  cancelShiftReportFix,
  confirmShiftReport,
  markShiftReportPostCopied,
  readCurrentShiftReport,
  readShiftReportChecks,
  reopenShiftReport,
  resendShiftReport,
  submitShiftReport,
  withdrawShiftReportAsk,
} from "../../services/shift-report-board.ts";
import { withLivePartsOf } from "../../services/shift-report-live.ts";
import { appealShiftReportSale, disputeShiftReportSale, moveShiftReportSale, withdrawShiftReportMove } from "../../services/sale-moves.ts";
import { decideGoneReport, recordSaleSightings } from "../../services/shift-handin-check.ts";
import { runReportDeadlines } from "../../workboard/deadlines.ts";
import { holdsNoRows } from "../../workboard/own-write.ts";
import { askRows, fromRowsOr } from "../../workboard/rows-read.ts";
import { beginAgentRequest, settleAgentRequest as settled, writeAgentAudit } from "../agent-read/index.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";

/**
 * Отчёт смены (ecosystem plan 2026-11-12, package F): the shift and its report,
 * three doors to one service (services/shift-handins.ts). The person's session
 * (Workboard; the narrow one the extension opens too) and the extension's
 * device token call the same routes (`/api/v1/shift-reports…`); an agent
 * key with write:shift_reports writes «со слов»
 * (`/api/v1/agent/shift-reports…`), every write checked against the sender's
 * Telegram id; the ledger's key reads the handed-in versions (read:team and
 * read:money). Database only, and the ledger's payouts read at a hand-in.
 */
/** «Найти продажу» per person per minute (H8): a person's searches pass, a crawl of hidden sales does not. */
const REPORT_SALE_PER_MINUTE = 30;

/**
 * The bucket of «Найти продажу»: the person's login (resolved at the request's start by the route's policy), an agent's
 * key with the person it writes for; anything else, the address.
 */
function reportSaleKey(request: FastifyRequest): string {
  const auth = request.auth;
  if (auth != null && auth.kind === undefined) return `report-sale:user:${auth.user.id}`;
  if (auth != null && auth.kind === "agent") {
    const body = request.body as { telegramUserId?: unknown } | undefined;
    return `report-sale:agent:${auth.agentKeyId}:${typeof body?.telegramUserId === "number" ? body.telegramUserId : "-"}`;
  }
  return `report-sale:ip:${request.ip}`;
}

const reportSaleRateLimit = { max: REPORT_SALE_PER_MINUTE, timeWindow: 60_000, hook: "preHandler" as const, keyGenerator: reportSaleKey };

export function registerShiftHandinRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { requirePrincipal, requireAgentKeyPrincipal } = ctx.auth;
  const db = appContext.db;

  async function human(request: FastifyRequest) {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    return principal;
  }

  const person = async (request: FastifyRequest) => handinActorOf(await human(request));

  /**
   * A press on a board that is not the one there is (`BoardConflictError`: the phase does not take it, the report or the
   * line is another): 409 with the fresh board, so the screen redraws what is true now. Any other error passes on.
   */
  async function withFreshBoard<T>(reply: FastifyReply, actor: ReturnType<typeof handinActorOf>, shiftId: number, body: () => Promise<T>): Promise<T | FastifyReply> {
    try {
      return await body();
    } catch (error) {
      if (!(error instanceof BoardConflictError)) throw error;
      await runReportDeadlines(appContext, new Date(), { shiftId });
      const report = await readShiftReport(appContext, actor, shiftId).catch(() => undefined);
      return reply.code(409).send({ error: "Conflict", message: error.message, statusCode: 409, reason: error.reason, ...(report === undefined ? {} : { report }) });
    }
  }

  // --- The person's doors: Workboard and the extension ---------------------

  server.get("/api/v1/shift-reports", { schema: routeSchemas.shiftReportsList }, async (request) => {
    const principal = await human(request);
    listedDaysOf(request.query);
    // With no shift of theirs in the rows, their right to hand in is not there either.
    return fromRowsOr(appContext, principal, shiftReportsListBuilder, request.query, () => listShiftReports(appContext, handinActorOf(principal), request.query));
  });

  // A report and the current one never wait for the rows to be computed: a deploy that changes them has every open frame of
  // ChatGoose ask for its board once, and a refusal would take it away with what is typed on it.
  server.get("/api/v1/shift-reports/:shiftId", { schema: routeSchemas.shiftReport }, async (request) => {
    const principal = await human(request);
    const actor = handinActorOf(principal);
    const { shiftId } = request.params;
    // It is read again right after a press, before the rows have it.
    if (holdsNoRows(server.workboardFeed, principal)) return readShiftReport(appContext, actor, shiftId);
    const report = (await askRows(appContext, principal, shiftReportBuilder, { shiftId }))?.value ?? null;
    // No such report, or not theirs: the read that answers every command tells them apart.
    return report === null ? readShiftReport(appContext, actor, shiftId) : withLivePartsOf(appContext, actor, report, new Date());
  });

  // The owner's word on a counted report whose shift is gone (the owner's full session; the service checks it).
  server.post("/api/v1/team/shift-reports/:shiftId/gone-decision", { schema: routeSchemas.shiftReportGoneDecide }, async (request) => {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    await decideGoneReport(appContext, principal, { shiftId: request.params.shiftId, decision: request.body.decision, version: request.body.version });
    await runReportDeadlines(appContext, new Date(), { shiftId: request.params.shiftId });
    return readShiftReport(appContext, handinActorOf(principal), request.params.shiftId);
  });

  server.get("/api/v1/shift-reports/:shiftId/claimable", { schema: routeSchemas.shiftReportClaimable }, async (request) => {
    return readShiftReportClaimable(appContext, await person(request), request.params.shiftId);
  });

  server.put("/api/v1/shift-reports/:shiftId/lines/:transactionId", { schema: routeSchemas.shiftReportLineSet }, async (request, reply) => {
    const actor = await person(request);
    return withFreshBoard(reply, actor, request.params.shiftId, () => setShiftReportLine(appContext, actor, {
      shiftId: request.params.shiftId, transactionId: request.params.transactionId, body: request.body,
    }));
  });

  server.post("/api/v1/shift-reports/:shiftId/report-sale", { schema: routeSchemas.shiftReportReportSale, config: { rateLimit: reportSaleRateLimit } }, async (request, reply) => {
    const actor = await person(request);
    try {
      return await withFreshBoard(reply, actor, request.params.shiftId, () => reportSaleToOwner(appContext, actor, {
        shiftId: request.params.shiftId,
        transactionRef: request.body.transactionRef,
        fan: request.body.fan,
        amountMills: request.body.amountMills,
        note: request.body.note,
      }));
    } catch (error) {
      // A sale already the person's own (H8: their own rows only): where it is — the report's shift and day.
      if (!(error instanceof SaleAlreadyYoursError)) throw error;
      return reply.code(409).send({
        error: "Conflict", message: error.message, statusCode: 409, reason: error.reason ?? "already_in_report",
        ...(error.shiftId === null ? {} : { shiftId: error.shiftId }), ...(error.reportDate === null ? {} : { reportDate: error.reportDate }),
      });
    }
  });

  server.put("/api/v1/shift-reports/:shiftId/comment", { schema: routeSchemas.shiftReportCommentSet }, async (request, reply) => {
    const actor = await person(request);
    return withFreshBoard(reply, actor, request.params.shiftId, () => setShiftReportComment(appContext, actor, {
      shiftId: request.params.shiftId, comment: request.body.comment, modelSlug: request.body.modelSlug,
    }));
  });

  server.post("/api/v1/shift-reports/:shiftId/off-platform", { schema: routeSchemas.shiftReportOffPlatformAdd }, async (request) => {
    return addShiftReportOffPlatform(appContext, await person(request), { shiftId: request.params.shiftId, body: request.body });
  });

  server.delete("/api/v1/shift-reports/:shiftId/off-platform/:offPlatformId", { schema: routeSchemas.shiftReportOffPlatformWithdraw }, async (request) => {
    return withdrawShiftReportOffPlatform(appContext, await person(request), {
      shiftId: request.params.shiftId, offPlatformId: request.params.offPlatformId,
    });
  });

  server.post("/api/v1/shift-reports/:shiftId/submit", { schema: routeSchemas.shiftReportSubmit }, async (request, reply) => {
    const actor = await person(request);
    // What the person saw on the bar: equal to the candidate, the hand-in is their signature (an older client sends none).
    return withFreshBoard(reply, actor, request.params.shiftId, () => submitShiftReport(appContext, actor, {
      shiftId: request.params.shiftId, seenTotalMills: request.body?.seenTotalMills, seenCount: request.body?.seenCount,
      expectedContentHash: request.body?.expectedContentHash,
    }));
  });

  // --- The «Отчёт» board (package R): shift-report-board.ts --------------------

  server.get("/api/v1/shift-reports/current", { schema: routeSchemas.shiftReportCurrent }, async (request) => {
    const principal = await human(request);
    const built = await askRows(appContext, principal, shiftReportCurrentBuilder, {});
    if (built === null) return readCurrentShiftReport(appContext, principal);
    const { report, ...current } = built.value;
    return { ...current, report: report && await withLivePartsOf(appContext, handinActorOf(principal), report, new Date()) };
  });

  server.post("/api/v1/shift-reports/:shiftId/confirm", { schema: routeSchemas.shiftReportConfirm }, async (request, reply) => {
    const actor = await person(request);
    return withFreshBoard(reply, actor, request.params.shiftId, () => confirmShiftReport(appContext, actor, {
      shiftId: request.params.shiftId, candidateId: request.body.candidateId, seenTotalMills: request.body.seenTotalMills, seenCount: request.body.seenCount,
      expectedContentHash: request.body.expectedContentHash,
    }));
  });

  server.post("/api/v1/shift-reports/:shiftId/post-copied", { schema: routeSchemas.shiftReportPostCopied }, async (request) => {
    return markShiftReportPostCopied(appContext, await person(request), {
      shiftId: request.params.shiftId, model: request.query.model ?? null, version: request.query.version ?? null,
    });
  });

  server.post("/api/v1/shift-reports/:shiftId/reopen", { schema: routeSchemas.shiftReportReopen }, async (request) => {
    return reopenShiftReport(appContext, await person(request), { shiftId: request.params.shiftId });
  });

  server.post("/api/v1/shift-reports/:shiftId/reopen/cancel", { schema: routeSchemas.shiftReportReopenCancel }, async (request) => {
    return cancelShiftReportFix(appContext, await person(request), { shiftId: request.params.shiftId });
  });

  server.post("/api/v1/shift-reports/:shiftId/resend", { schema: routeSchemas.shiftReportResend }, async (request) => {
    return resendShiftReport(appContext, await person(request), { shiftId: request.params.shiftId, transactionIds: request.body.transactionIds });
  });

  // The sale game (PR-H2): a move of one's own share, its «Отменить», «Спор» — every path under /api/v1/shift-reports.
  server.post("/api/v1/shift-reports/:shiftId/moves", { schema: routeSchemas.shiftReportMove }, async (request, reply) => {
    const actor = await person(request);
    return withFreshBoard(reply, actor, request.params.shiftId, () => moveShiftReportSale(appContext, actor, { shiftId: request.params.shiftId, body: request.body }));
  });

  server.delete("/api/v1/shift-reports/:shiftId/moves/:transactionId", { schema: routeSchemas.shiftReportMoveWithdraw }, async (request, reply) => {
    const actor = await person(request);
    return withFreshBoard(reply, actor, request.params.shiftId, () => withdrawShiftReportMove(appContext, actor, {
      shiftId: request.params.shiftId, transactionId: request.params.transactionId, expectedDecisionId: request.query.expectedDecisionId ?? null,
    }));
  });

  server.post("/api/v1/shift-reports/:shiftId/disputes", { schema: routeSchemas.shiftReportDispute }, async (request, reply) => {
    const actor = await person(request);
    return withFreshBoard(reply, actor, request.params.shiftId, () => disputeShiftReportSale(appContext, actor, {
      shiftId: request.params.shiftId, transactionId: request.body.transactionId, note: request.body.note ?? null,
    }));
  });

  // «Не согласен: владельцу» on Gengar's decision (PR-H3): the appeal goes to the decider, both sides' payouts wait.
  server.post("/api/v1/shift-reports/:shiftId/appeals", { schema: routeSchemas.shiftReportAppeal }, async (request, reply) => {
    const actor = await person(request);
    return withFreshBoard(reply, actor, request.params.shiftId, () => appealShiftReportSale(appContext, actor, {
      shiftId: request.params.shiftId, transactionId: request.body.transactionId, expectedDecisionId: request.body.expectedDecisionId,
      note: request.body.note ?? null,
    }));
  });

  server.post("/api/v1/shift-reports/:shiftId/asks", { schema: routeSchemas.shiftReportAsk }, async (request, reply) => {
    const actor = await person(request);
    return withFreshBoard(reply, actor, request.params.shiftId, () => askShiftReport(appContext, actor, { shiftId: request.params.shiftId, body: request.body }));
  });

  server.delete("/api/v1/shift-reports/:shiftId/asks/:transactionId", { schema: routeSchemas.shiftReportAskWithdraw }, async (request, reply) => {
    const actor = await person(request);
    return withFreshBoard(reply, actor, request.params.shiftId, () => withdrawShiftReportAsk(appContext, actor, { shiftId: request.params.shiftId, transactionId: request.params.transactionId }));
  });

  server.post("/api/v1/shift-reports/:shiftId/proposals/:proposalId/answer", { schema: routeSchemas.shiftReportProposalAnswer }, async (request) => {
    return answerShiftReportProposal(appContext, await person(request), {
      shiftId: request.params.shiftId, proposalId: request.params.proposalId, answer: request.body.answer, note: request.body.note ?? null,
    });
  });

  server.post("/api/v1/shift-reports/:shiftId/sightings/:sightingId/add", { schema: routeSchemas.shiftReportSightingAdd }, async (request, reply) => {
    const actor = await person(request);
    return withFreshBoard(reply, actor, request.params.shiftId, () => addShiftReportSighting(appContext, actor, { shiftId: request.params.shiftId, sightingId: request.params.sightingId }));
  });

  server.post("/api/v1/client/sale-sightings", { schema: routeSchemas.clientSaleSightings }, async (request) => {
    const principal = await requirePrincipal(request);
    requireHumanPrincipal(principal);
    return recordSaleSightings(appContext, principal, request.body);
  });

  // --- The agent's door: «со слов» (write:shift_reports) ---------------------

  async function agentScope(request: Parameters<typeof requireAgentKeyPrincipal>[0], operation: string, capabilities: Array<"write:shift_reports" | "review:shift_reports" | "read:team" | "read:money">) {
    const principal = await requireAgentKeyPrincipal(request);
    const scope = await beginAgentRequest(appContext, principal, { operation, requiredCapabilities: capabilities });
    return { principal, scope, pageIds: scope.pages.map((page) => page.id) };
  }

  async function audit(principal: AgentAuthPrincipal, operation: string, summary: { shiftId: number; reportVersion?: number; outcome?: string }) {
    await writeAgentAudit(db, { agentKeyId: principal.agentKeyId, operation, pageIds: [], verbatimText: false, requestSummary: summary });
  }

  server.get("/api/v1/agent/shift-reports/draft", { schema: routeSchemas.agentShiftReport }, async (request) => {
    const { principal, scope, pageIds } = await agentScope(request, "agentShiftReport", ["write:shift_reports"]);
    return settled(scope, async () => {
      const report = await readAgentShiftReport(appContext, principal, pageIds, request.query);
      await audit(principal, "agentShiftReport", { shiftId: report.shift.id });
      return report;
    });
  });

  server.get("/api/v1/agent/shift-reports/claimable", { schema: routeSchemas.agentShiftReportClaimable }, async (request) => {
    const { principal, scope, pageIds } = await agentScope(request, "agentShiftReportClaimable", ["write:shift_reports"]);
    return settled(scope, async () => {
      const claimable = await readShiftReportClaimable(appContext, handinAgentActorOf(principal, pageIds, request.query), request.query.shiftId);
      await audit(principal, "agentShiftReportClaimable", { shiftId: request.query.shiftId });
      return claimable;
    });
  });

  server.post("/api/v1/agent/shift-reports/line", { schema: routeSchemas.agentShiftReportLineSet }, async (request) => {
    const { principal, scope, pageIds } = await agentScope(request, "agentShiftReportLineSet", ["write:shift_reports"]);
    return settled(scope, async () => {
      const saved = await setShiftReportLine(appContext, handinAgentActorOf(principal, pageIds, request.body), {
        shiftId: request.body.shiftId, transactionId: request.body.transactionId, body: request.body,
      });
      await audit(principal, "agentShiftReportLineSet", { shiftId: request.body.shiftId });
      return saved;
    });
  });

  server.post("/api/v1/agent/shift-reports/report-sale", { schema: routeSchemas.agentShiftReportReportSale, config: { rateLimit: reportSaleRateLimit } }, async (request) => {
    const { principal, scope, pageIds } = await agentScope(request, "agentShiftReportReportSale", ["write:shift_reports"]);
    return settled(scope, async () => {
      const saved = await reportSaleToOwner(appContext, handinAgentActorOf(principal, pageIds, request.body), {
        shiftId: request.body.shiftId,
        transactionRef: request.body.transactionRef,
        fan: request.body.fan,
        amountMills: request.body.amountMills,
        note: request.body.note,
      });
      await audit(principal, "agentShiftReportReportSale", { shiftId: request.body.shiftId });
      return saved;
    });
  });

  server.post("/api/v1/agent/shift-reports/comment", { schema: routeSchemas.agentShiftReportCommentSet }, async (request) => {
    const { principal, scope, pageIds } = await agentScope(request, "agentShiftReportCommentSet", ["write:shift_reports"]);
    return settled(scope, async () => {
      const saved = await setShiftReportComment(appContext, handinAgentActorOf(principal, pageIds, request.body), {
        shiftId: request.body.shiftId, comment: request.body.comment, modelSlug: request.body.modelSlug,
      });
      await audit(principal, "agentShiftReportCommentSet", { shiftId: request.body.shiftId });
      return saved;
    });
  });

  server.post("/api/v1/agent/shift-reports/off-platform", { schema: routeSchemas.agentShiftReportOffPlatformAdd }, async (request) => {
    const { principal, scope, pageIds } = await agentScope(request, "agentShiftReportOffPlatformAdd", ["write:shift_reports"]);
    return settled(scope, async () => {
      const added = await addShiftReportOffPlatform(appContext, handinAgentActorOf(principal, pageIds, request.body), {
        shiftId: request.body.shiftId,
        body: { amountMills: request.body.amountMills, fromWhom: request.body.fromWhom, whatFor: request.body.whatFor },
      });
      await audit(principal, "agentShiftReportOffPlatformAdd", { shiftId: request.body.shiftId });
      return added;
    });
  });

  server.post("/api/v1/agent/shift-reports/submit", { schema: routeSchemas.agentShiftReportSubmit }, async (request) => {
    const { principal, scope, pageIds } = await agentScope(request, "agentShiftReportSubmit", ["write:shift_reports"]);
    return settled(scope, async () => {
      const report = await submitShiftReport(appContext, handinAgentActorOf(principal, pageIds, request.body), { shiftId: request.body.shiftId });
      await audit(principal, "agentShiftReportSubmit", { shiftId: request.body.shiftId, reportVersion: report.latest?.version ?? 0 });
      return report;
    });
  });

  // --- Gengar's check after the hand-in (review:shift_reports) ---------------

  server.get("/api/v1/agent/shift-reports/checks", { schema: routeSchemas.agentShiftReportChecks }, async (request) => {
    const { principal, scope, pageIds } = await agentScope(request, "agentShiftReportChecks", ["review:shift_reports"]);
    let delivered = 0;
    try {
      const checks = await readShiftReportChecks(appContext, { agentKeyId: principal.agentKeyId, pageIds, limit: request.query.limit });
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId, operation: "agentShiftReportChecks", pageIds, verbatimText: false,
        requestSummary: { returned: checks.checks.length },
      });
      delivered = checks.checks.length;
      return checks;
    } finally {
      await scope.finish(delivered);
    }
  });

  server.post("/api/v1/agent/shift-reports/checks/:candidateId", { schema: routeSchemas.agentShiftReportCheckAnswer }, async (request) => {
    const { principal, scope, pageIds } = await agentScope(request, "agentShiftReportCheckAnswer", ["review:shift_reports"]);
    return settled(scope, async () => {
      const answer = await answerShiftReportCheck(appContext, principal, { candidateId: request.params.candidateId, pageIds, body: request.body });
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId, operation: "agentShiftReportCheckAnswer", pageIds: [], verbatimText: false,
        requestSummary: { candidateId: answer.candidateId, returned: answer.recorded, outcome: answer.superseded ? "superseded" : answer.late ? "late" : answer.recorded === 0 ? "clean" : "proposals" },
      });
      return answer;
    });
  });

  // --- The ledger's feed (read:team and read:money) --------------------------

  server.get("/api/v1/agent/shift-reports", { schema: routeSchemas.agentShiftReportsFeed }, async (request) => {
    const { principal, scope, pageIds } = await agentScope(request, "agentShiftReportsFeed", ["read:team", "read:money"]);
    let delivered = 0;
    try {
      const feed = await readShiftReportsFeed(appContext, { pageIds, since: request.query.since, limit: request.query.limit, agentKeyId: principal.agentKeyId });
      await writeAgentAudit(db, {
        agentKeyId: principal.agentKeyId,
        operation: "agentShiftReportsFeed",
        pageIds,
        verbatimText: false,
        requestSummary: { returned: feed.reports.length },
      });
      delivered = feed.reports.length;
      return feed;
    } finally {
      await scope.finish(delivered);
    }
  });
}
