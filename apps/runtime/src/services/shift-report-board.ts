import type {
  AgentShiftReportCheckBody,
  AgentShiftReportChecksResponse,
  ShiftReportAskBody,
  ShiftReportConfirmResponse,
  ShiftReportCurrentResponse,
  ShiftReportPhase,
  ShiftReportResponse,
} from "@agency_hub_core/contracts";
import {
  areHandinSalesOnPages,
  clearCandidateSignature,
  closeMatter,
  findAgentKeyPerson,
  findHandinById,
  findHandinByShift,
  findHandinCandidate,
  findHandinProposal,
  findLatestHandinShift,
  findHandinPersonOfUser,
  findSaleSighting,
  insertHandinCandidate,
  insertHandinEvent,
  insertHandinProposal,
  insertHandinVersion,
  insertSaleClaim,
  isTestUser,
  listCandidatesAwaitingCheck,
  listCheckingHandins,
  listActiveSaleDecisions,
  listCurrentReportsOfSales,
  listConfirmHandins,
  listFixingHandins,
  listHandinCandidates,
  listHandinColleagues,
  listHandinMarks,
  listHandinNames,
  listHandinPeopleOfUsers,
  listHandinProposals,
  listHandinSaleFans,
  listHandinVersions,
  listLateProposalHandins,
  listMatterPageLabels,
  listOffPlatform,
  listOpenMattersOfKinds,
  listHandinSalesByIds,
  listSaleClaims,
  listShiftReportReviewers,
  listSignedConfirmHandins,
  listUserPageAssignments,
  listUserRoles,
  lockSaleSettlements,
  updateReportDeliveries,
  openMatter,
  reopenSaleClaim,
  setCandidateConfirmed,
  setCandidateGengarAnswer,
  setHandinMark,
  setHandinFixingFrom,
  setHandinPhase,
  setHandinPostCopied,
  setHandinProposalState,
  setSaleSightingAdded,
  supersedeOpenHandinCandidates,
  updateSaleClaim,
  type CandidateHubPage,
  type CandidateRow,
  type Database,
  type HandinRow,
  type HandinShift,
  type HandinVersionLine,
  type MatterActor,
  type ProposalRow,
  type SaleClaimRow,
  type ProposalWord,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import type { AgentAuthPrincipal, HumanAuthPrincipal } from "./auth.ts";
import { AppError, BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "./errors.ts";
import { reportSums } from "./sale-claim-rules.ts";
import {
  DAY_PAID_WORDS, afterTakeSettled, countsOrDisputes, holdDisputedWithin, paidDaysOfSale, personSettleBy, refuseUnaskedReports, runSaleClaims, settleTakeWithin,
  takePaidIn, withPaidGuard, wordTakenBackWithin, type MadeVersion,
} from "./sale-claims.ts";
import { applyBoardMove, currentSharesOf, saleFinalized } from "./sale-moves.ts";
import { SALE_RULE } from "./sale-rule.ts";
import { matchSightings, moveWhenDue, runHubChecks, settleGoneShifts, startHubCheck, syncCheckMatters, syncGoneMatters, syncLateMarks } from "./shift-handin-check.ts";
import { boardOn, otherShiftsOf, ownShiftsOf, phaseOf, signableOf } from "./shift-report-board-view.ts";
import { afterPersonVersion, lockedBoard, readHandinVersionPosts, readShiftReport, readSubject, requireShiftStays } from "./shift-handins.ts";
import {
  accessOf,
  commentsOf,
  draftFacts,
  draftLines,
  handinActorOf,
  handinFor,
  ledgerDayPaid,
  offPlatformOfRows,
  pageCatalog,
  reportDateOf,
  ruleWordsOfLine,
  subjectOf,
  writableSubject,
  writer,
  SHIFT_REPORT_MISSING_KIND,
  type HandinActor,
  type HandinApp,
  type HandinPersonActor,
  type PageCatalog,
  type Subject,
} from "./shift-report-draft.ts";
import {
  cardSuperseded, checkLetsConfirm, isTake, mayAct, PhaseConflictError, proposalDelta, sameAsSigned, SHIFT_REPORT_SIGNATURE_DECLINED_EVENT,
  TAKE_NOTICE_MS, takeNoticeOpen,
  type BoardAction,
} from "./shift-report-phases.ts";
import { requireShiftOfRealm, testUserIds } from "./sandbox/realm.ts";

export { PhaseConflictError } from "./shift-report-phases.ts";

/**
 * The «Отчёт» board's operations (products plan 2026-11-13, package R), one service behind every door: the person's
 * session and the extension's device token (the board in a tab and in the extension's frame), an agent key «со слов»
 * (a hand-in recorded as a candidate, never a confirmation) and Gengar's check (`review:shift_reports`). The phases
 * and who may do what are shift-report-phases.ts; the board as it is read, shift-report-board-view.ts.
 *
 * «Сдать смену» records a CANDIDATE (the draft as it is at `cutoff_at`) and makes no version; «Подтверждаю» makes the
 * version from the named candidate with Gengar's proposals that are not declined, under `lockSaleSettlements`. When the
 * person's hand-in carried what they saw and it equals the candidate, the hand-in is their signature: a check that
 * changes nothing makes the version by it through the same confirmation (`applyHandInSignature`); one that changes
 * anything clears it and the person confirms by hand. The ledger's feed keeps serving versions only. Nothing here sends
 * anything to anyone.
 */

type BoardApp = Pick<AppContext, "db" | "config" | "logger">;
const SYSTEM: MatterActor = { door: "system" };
const DAY_MS = 86_400_000;

export const SHIFT_REPORT_CONFIRM_KIND = "shift.report.confirm";
export const SHIFT_REPORT_LATE_PROPOSALS_KIND = "shift.report.late_proposals";

const boardLink = (shiftId: number) => `/workboard/report/${shiftId}`;

export interface Board {
  subject: Subject;
  catalog: PageCatalog;
  handin: HandinRow | null;
  phase: ShiftReportPhase;
}

/** The report the actor acts on, with its phase; the action must be the actor's in that phase. */
export async function boardFor(app: BoardApp, actor: HandinActor, shiftId: number, action: BoardAction): Promise<Board> {
  const { subject, catalog } = await writableSubject(app, actor, shiftId);
  if (!boardOn(subject)) throw new ForbiddenError("This shift is handed in the old way: the right came after it began");
  const handin = await findHandinByShift(app.db, subject.shift.id);
  const phase = phaseOf(handin);
  const access = accessOf(actor, subject, catalog).access;
  if (!mayAct({ access, kind: actor.kind, enabled: subject.enabled }, action, phase)) {
    throw new PhaseConflictError(subject.shift.id, phase);
  }
  return { subject, catalog, handin, phase };
}

// ── Expected reviewer at hand-in (0440) ──────────────────────────────────────

/**
 * Picks the expected reviewer from active matching reviewer agents in the shift's realm.
 * 0 -> null (no review expected). >1 -> first alphabetically by `people.code`, calling `onMultiple`.
 */
export function selectExpectedReviewer(
  reviewers: ReadonlyArray<{ personId: number; code: string }>,
  onMultiple?: (picked: { personId: number; code: string }, all: ReadonlyArray<{ personId: number; code: string }>) => void,
): number | null {
  if (reviewers.length === 0) return null;
  const sorted = [...reviewers].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : a.personId - b.personId));
  const picked = sorted[0]!;
  if (sorted.length > 1) onMultiple?.(picked, sorted);
  return picked.personId;
}

/**
 * Resolves the expected reviewer agent for a shift at hand-in: an active reviewer agent in the shift's realm
 * (`people.kind = 'agent'`, `state <> 'left'`, live key in `person_agent_keys` + `agent_keys` with
 * `review:shift_reports`) whose page grant covers ALL pages of the shift.
 * 0 -> null; >1 -> first alphabetically by `people.code`, with a warning.
 */
export async function resolveExpectedReviewer(
  app: Pick<AppContext, "db" | "logger">,
  input: { shift: Pick<HandinShift, "id" | "userId" | "pages">; catalog: Pick<PageCatalog, "idOf">; at?: Date },
): Promise<number | null> {
  const labels = input.shift.pages.map((page) => page.pageLabel);
  if (labels.length === 0) return null;
  const pageIds: number[] = [];
  for (const label of labels) {
    const id = input.catalog.idOf.get(label);
    if (id === undefined) return null;
    pageIds.push(id);
  }
  const realm = (await isTestUser(app.db, input.shift.userId)) ? "test" : "live";
  const reviewers = await listShiftReportReviewers(app.db, { pageIds, realm, ...(input.at === undefined ? {} : { at: input.at }) });
  return selectExpectedReviewer(reviewers, (picked, all) => {
    app.logger.warn(
      { shiftId: input.shift.id, realm, picked: picked.code, reviewers: all.map((one) => one.code) },
      "shift report: multiple active reviewers cover all shift pages; picking first by code",
    );
  });
}

// ── «Сдать смену»: a candidate ───────────────────────────────────────────────

/** What the person saw on the draft's bar at «Сдать смену»: its total and its count. */
export interface SeenTotals {
  seenTotalMills?: number | undefined;
  seenCount?: number | undefined;
}

/**
 * «Сдать смену» / «Сдать заново»: the draft as it is now becomes the report's next CANDIDATE — not a version; a shift
 * still going may be handed in (sales after `cutoff_at` are «после сдачи»). The check starts (Hub's pages, Gengar);
 * when nothing checks it, the report waits for «Подтверждаю» at once. The person's own hand-in that carries what they
 * saw — and it is exactly the candidate's total and count, the numbers «Подтверждаю» compares — is their signature: a
 * check that changes nothing counts the report by it (`applyHandInSignature`). The agent's «со слов» hand-in is never
 * signed: the person confirms on the board.
 */
export async function handInShiftReport(app: BoardApp, actor: HandinActor, input: { shiftId: number } & SeenTotals, now: Date = new Date()): Promise<ShiftReportResponse> {
  if (actor.kind === "agent" && actor.sourceRef === null) throw new BadRequestError("A report is handed in «со слов» only with the message", { reason: "source_ref_required" });
  const { subject, catalog } = await boardFor(app, actor, input.shiftId, "handIn");
  const who = writer(actor);
  // Hub's own check of each page (shift-handin-check.ts): its first states, and the wallet reads asked after the commit.
  const check = await startHubCheck(app.db, { subject, catalog });
  const hubWaits = check.pages.some((page) => page.state === "running" || page.state === "statement");
  let signed = false;

  await app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    await lockSaleSettlements(db);
    // The shift read again in the turn (its check and reviewer were read meanwhile): gone since, nothing is handed in.
    await requireShiftStays(db, subject.shift.id);
    const handin = await handinFor(db, subject);
    // Under the report's lock: only from a draft (or a «Правка» left from before the sale game) — a hand-in that lost the
    // race to another answers 409.
    const was = phaseOf(handin);
    if (was !== "draft" && was !== "fixing") throw new PhaseConflictError(subject.shift.id, was);
    const expectedReviewerPersonId = await resolveExpectedReviewer({ db, logger: app.logger }, { shift: subject.shift, catalog, at: now });
    const marks = await listHandinMarks(db, handin.id);
    const agentGrant = actor.kind === "agent" ? { allowedPageIds: new Set(actor.pageIds) } : undefined;
    const facts = await draftFacts(db, subject, handin, catalog, now, marks, [], agentGrant);
    const lines = draftLines(facts, marks);
    const offPlatform = offPlatformOfRows(await listOffPlatform(db, handin.id), catalog.labelOf);
    const sums = reportSums(lines, facts.pages, offPlatform);
    const hubCheck: CandidateHubPage[] = check.pages;
    // The signature: the person's own door, and what they saw is what «Подтверждаю» would compare against this candidate
    // were nothing to change (`signableOf`: its total, its lines that count). A board that showed anything else — a «нет в
    // Hub» row added (it counts on the draft, never in a candidate), a sale that came since the board was drawn — is not
    // signed, and the person confirms by hand.
    const count = lines.filter((line) => line.amountMills > 0).length;
    signed = actor.kind === "person" && input.seenTotalMills !== undefined && input.seenCount !== undefined
      && input.seenTotalMills === sums.totalMills && input.seenCount === count;
    const made = await insertCandidateWithin(db, {
      handinId: handin.id, door: who.door, actorUserId: who.byUserId, agentKeyId: who.byAgentKeyId,
      telegramMessageRef: actor.kind === "agent" ? actor.sourceRef : null, telegramSenderId: actor.kind === "agent" ? actor.telegramUserId : null,
      cutoffAt: now, totalMills: sums.totalMills, pages: sums.pages, lines, offPlatform, comment: handin.comment, modelComments: handin.modelComments, ruleVersion: SALE_RULE.version,
      hubCheck, signed: signed ? { totalMills: sums.totalMills, count } : null, expectedReviewerPersonId, at: now,
    });
    await updateReportDeliveries(db, {
      transactionIds: lines.flatMap((line) => line.transactionId !== null && line.amountMills > 0 && line.alreadyIn == null ? [line.transactionId] : []),
      userId: handin.userId, shiftId: subject.shift.id, reportDate: handin.reportDate, state: "pending",
    });
    const next = checkLetsConfirm({ handedInAt: now, now, hubPending: hubWaits, gengarPending: made.expectedReviewerPersonId !== null }) ? "confirm" : "checking";
    if (!(await setHandinPhase(db, { handinId: handin.id, phase: next, at: now, from: [handin.phase] }))) throw new PhaseConflictError(subject.shift.id, was);
    await insertHandinEvent(db, {
      handinId: handin.id, event: "shift_report.handed_in", door: who.door, actorUserId: who.byUserId, agentKeyId: who.byAgentKeyId,
      onBehalfOfUserId: actor.kind === "agent" ? subject.shift.userId : null,
      changes: {
        candidate: made.number, lines: lines.length, ...(signed ? { signed: true } : {}),
        ...(actor.kind === "agent" ? { sourceRef: actor.sourceRef, telegramUserId: actor.telegramUserId } : {}),
      },
      at: now,
    });
  });
  await check.ask().catch((error: unknown) => warn(app, error, "asking the wallets' read after a hand-in"));
  await closeMatter(app.db, { key: `${SHIFT_REPORT_MISSING_KIND}:${subject.shift.id}`, how: "resolved", writer: "server" }, SYSTEM, now).catch(() => undefined);
  // Nothing checks it (no reviewer, no page Hub can ask): «Подтвердите» at once, and the signature counts it now.
  if (signed) await applyHandInSignature(app, { shiftId: subject.shift.id }, now).catch((error: unknown) => warn(app, error, "the signature after a hand-in"));
  await syncBoardMatters(app, now).catch((error: unknown) => warn(app, error, "the board's matters after a hand-in"));
  return readSubject(app, actor, subject, now);
}

/**
 * `shiftReportSubmit` (and the agent's «со слов»): «Сдать смену» on the «Отчёт» board records a candidate and makes no
 * version (`handInShiftReport`); «Подтверждаю» makes the version, or the person's signature at the hand-in does when the
 * check changes nothing (`applyHandInSignature`). One service behind every door.
 */
export async function submitShiftReport(
  app: HandinApp,
  actor: HandinActor,
  input: { shiftId: number } & SeenTotals,
): Promise<ShiftReportResponse> {
  return handInShiftReport(app, actor, input, new Date());
}

const insertCandidateWithin = (db: Database, input: Parameters<typeof insertHandinCandidate>[1]): Promise<CandidateRow> => insertHandinCandidate(db, input);

// ── «Подтверждаю»: a version ─────────────────────────────────────────────────

/**
 * «Подтверждаю»: the named candidate, with Gengar's proposals the person did not decline, becomes the report's next
 * version, under the settlements' lock. A candidate superseded since (a correction, a re-check that found more sales)
 * is refused with the fresh board and nothing is made. Only the person: no agent door reaches here.
 */
export async function confirmShiftReport(
  app: BoardApp,
  actor: HandinPersonActor,
  input: { shiftId: number; candidateId: number; seenTotalMills?: number | undefined; seenCount?: number | undefined },
  options: { now?: Date; dayPaid?: DayPaid } = {},
): Promise<ShiftReportConfirmResponse> {
  const now = options.now ?? new Date();
  const outcome = await confirmCandidate(app, actor, input, { ...options, now });
  // Not in «Подтвердите» (checked again, corrected, counted already): the fresh board, nothing made.
  const report = outcome.subject === null ? await readShiftReport(app, actor, input.shiftId, now) : await readSubject(app, actor, outcome.subject, now);
  return { confirmed: outcome.done === "confirmed", refused: outcome.done === "confirmed" ? null : outcome.done, report };
}

type DayPaid = (input: { personCode: string | null; reportDate: string }) => Promise<boolean | null>;

/**
 * The confirmation itself, one path for «Подтверждаю» and for the signature at «Сдать смену» (`bySignature`, the
 * version's event says so): the version from the named candidate when it is what the person saw, else the reason it is
 * not. `subject` — null when the report was not in «Подтвердите» to begin with.
 */
async function confirmCandidate(
  app: BoardApp,
  actor: HandinPersonActor,
  input: { shiftId: number; candidateId: number; seenTotalMills?: number | undefined; seenCount?: number | undefined },
  options: { now: Date; dayPaid?: DayPaid | undefined; bySignature?: boolean },
): Promise<{ done: "confirmed" | "superseded" | "not_ready" | "changed"; subject: Subject | null }> {
  const now = options.now;
  // Due by now (Gengar's 10 minutes up, the checks done): «Подтвердите» before the press is judged, not at the next pass.
  await moveWhenDue(app.db, { shiftId: input.shiftId }, now);
  let board: Board;
  try {
    board = await boardFor(app, actor, input.shiftId, "confirm");
  } catch (error) {
    if (error instanceof ConflictError) return { done: "not_ready", subject: null };
    throw error;
  }
  const { subject, catalog, handin } = board;
  if (handin === null) return { done: "not_ready", subject: null };
  const paidDay = reportDateOf(subject.shift, handin);
  const dayPaid = await (options.dayPaid ?? ((one) => ledgerDayPaid(app, one)))({ personCode: subject.person?.code ?? null, reportDate: paidDay });
  const outcome = await app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    await lockSaleSettlements(db);
    // The shift read again in the turn (the ledger was asked meanwhile): gone since, nothing is counted into it.
    await requireShiftStays(db, subject.shift.id);
    const locked = await findHandinByShift(db, subject.shift.id, { lock: true });
    const candidate = await findHandinCandidate(db, input.candidateId, { lock: true });
    if (locked === null || candidate === null || candidate.handinId !== locked.id) throw new NotFoundError("No such candidate of this report");
    if (candidate.supersededAt !== null || candidate.confirmedAt !== null) return { done: "superseded" as const };
    if (phaseOf(locked) !== "confirm") return { done: "not_ready" as const };
    // What is signed is what the board shows in «Подтвердите» (`signableOf`, the one computation of both), read here in
    // the turn: settlements since the hand-in, the person's comments now, the cards kept, «мимо площадки» confirmed.
    const { lines, offPlatform, sums, count, proposals, applied, oldWay } = await signableOf(db, { subject, catalog, handin: locked, candidate });
    // «Подтверждаю» signs what the person saw: a colleague's answer or a decision since the board was drawn changes it,
    // and then nothing is made — the fresh board says «Было …, стало …» and the person presses again.
    if ((input.seenTotalMills !== undefined && input.seenTotalMills !== sums.totalMills) || (input.seenCount !== undefined && input.seenCount !== count)) {
      return { done: "changed" as const };
    }
    // The signature at «Сдать смену» never takes a card of Gengar the person has not seen, money or a note alike, and
    // signs only the candidate as handed in: the same sales at the same amounts, not merely the same total and count.
    if (options.bySignature === true && proposals.some((one) => one.state === "proposed")) return { done: "changed" as const };
    if (options.bySignature === true && !sameAsSigned(candidate, { lines, pages: sums.pages, offPlatform })) return { done: "changed" as const };
    const made = await insertHandinVersion(db, {
      handin: locked, door: actor.door, actorUserId: actor.userId, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null,
      totalMills: sums.totalMills, pages: sums.pages, lines, offPlatform, comment: candidate.comment, modelComments: candidate.modelComments, dayPaid, ruleVersion: candidate.ruleVersion,
      reportDate: subject.shift.reportDate, at: now,
    });
    await setCandidateConfirmed(db, { candidateId: candidate.id, version: made.version, at: now });
    // Every card the person kept is their own word from now on, written as their mark in this transaction (R-board §2, §4):
    // the marks say what the counted version says, and «в общак» opens the owner's matter.
    await writeAcceptedWords(db, { handinId: locked.id, lines, proposals: applied, oldWay, claimantUserId: subject.shift.userId, byUserId: actor.userId, at: now });
    for (const proposal of proposals) {
      if (proposal.state === "proposed") await setHandinProposalState(db, { id: proposal.id, state: "accepted", byUserId: actor.userId, at: now });
    }
    await setHandinPhase(db, { handinId: locked.id, phase: "counted", at: now });
    await insertHandinEvent(db, {
      handinId: locked.id, event: "shift_report.submitted", door: actor.door, actorUserId: actor.userId, agentKeyId: null, onBehalfOfUserId: null,
      changes: {
        version: made.version, candidate: candidate.number, lines: lines.length, proposals: proposals.filter((one) => one.state === "proposed").length,
        ...(options.bySignature === true ? { signedAtHandIn: true } : {}),
      },
      at: now,
    });
    return { done: "confirmed" as const, made, pages: sums.pages.map((page) => page.pageLabel) };
  });
  if (outcome.done === "confirmed") {
    await syncBoardMatters(app, now).catch((error: unknown) => warn(app, error, "the board's matters after a confirmation"));
    // A kept «в общак» reaches the owner within the minute, not at the next pass.
    await syncCheckMatters(app, now).catch((error: unknown) => warn(app, error, "the check's matters after a confirmation"));
    await afterPersonVersion(app, { subject, catalog, version: outcome.made, pages: outcome.pages, paidDay, dayPaid }, now);
  }
  return { done: outcome.done, subject };
}

// ── The signature at «Сдать смену» ──────────────────────────────────────────

/**
 * The person's signature at «Сдать смену», applied by the server once the report stands in «Подтвердите»: its open
 * candidate (newest, not superseded, not confirmed) signed, and no card of Gengar on it waiting for an answer — then the
 * SAME confirmation as «Подтверждаю», as that person (the login that signed, through the door they signed at), with what
 * they signed as what they saw: a check that changed nothing makes the version; anything else is refused there. A card
 * waiting, or any refusal (`changed`, `not_ready`, `superseded`, the board closed to them), clears the signature with an
 * event saying why: the person confirms by hand, and no pass tries it again (the ledger is asked whether the day is paid
 * once per signature, never each minute). A re-made candidate (Hub found more) is never signed: the person confirms.
 * Called after a hand-in, by the minute pass and by a read of the board. True — counted by the signature.
 */
export async function applyHandInSignature(app: BoardApp, input: { shiftId: number }, now: Date): Promise<boolean> {
  const handin = await findHandinByShift(app.db, input.shiftId);
  if (handin === null || phaseOf(handin) !== "confirm") return false;
  const candidate = (await listHandinCandidates(app.db, handin.id)).filter((one) => one.supersededAt === null && one.confirmedAt === null).at(-1);
  if (candidate === undefined || candidate.signed === null) return false;
  const signed = candidate.signed;
  const decline = async (why: string) => {
    if (!(await clearCandidateSignature(app.db, { candidateId: candidate.id }))) return;
    await insertHandinEvent(app.db, {
      handinId: handin.id, event: SHIFT_REPORT_SIGNATURE_DECLINED_EVENT, door: "system", actorUserId: null, agentKeyId: null, onBehalfOfUserId: null,
      changes: { candidate: candidate.number, why, signedTotalMills: signed.totalMills, signedCount: signed.count }, at: now,
    });
  };
  // Only the person signs; the database refuses a signed «со слов» candidate too.
  if (candidate.door === "telegram" || candidate.actorUserId === null) {
    await decline("not_person");
    return false;
  }
  // Gengar's card waits for the person's answer: the report is not what they signed.
  if ((await listHandinProposals(app.db, handin.id)).some((one) => one.candidateId === candidate.id && one.state === "proposed")) {
    await decline("proposals");
    return false;
  }
  const actor = await signerOf(app, { userId: candidate.actorUserId, door: candidate.door });
  let done: Awaited<ReturnType<typeof confirmCandidate>>["done"];
  try {
    done = (await confirmCandidate(app, actor, { shiftId: input.shiftId, candidateId: candidate.id, seenTotalMills: signed.totalMills, seenCount: signed.count }, { now, bySignature: true })).done;
  } catch (error) {
    // The board refused the person (the right off, the shift gone), or the confirmation failed: never again by itself —
    // the person confirms by hand, and the ledger is not asked each minute.
    const refused = error instanceof AppError && error.statusCode < 500;
    await decline(refused ? "refused" : "error");
    if (refused) return false;
    throw error;
  }
  if (done === "confirmed") return true;
  await decline(done);
  return false;
}

/** The person who signed, as the board's person door: their login, its role and pages, the door of the hand-in. */
async function signerOf(app: BoardApp, input: { userId: number; door: "workboard" | "extension" }): Promise<HandinPersonActor> {
  const role = (await listUserRoles(app.db, [input.userId])).get(input.userId) ?? "chatter";
  const pageIds = (await listUserPageAssignments(app.db, input.userId)).map((page) => page.pageId);
  return { kind: "person", userId: input.userId, role, pageIds, door: input.door };
}

/**
 * The board as the reader reads it (`shiftReport`, `shiftReportCurrent`), with what is due on it done first: a report
 * the read itself moved to «Подтвердите» (`moveWhenDue`) and the person signed is counted now, not at the next pass —
 * the person watching «Проверка» sees «Учтён», never a «Подтвердите» that counts itself a minute later.
 */
export async function readShiftReportBoard(app: BoardApp, actor: HandinActor, shiftId: number, now: Date = new Date()): Promise<ShiftReportResponse> {
  const report = await readShiftReport(app, actor, shiftId, now);
  // A gone shift's report is read-only: no signature counts it on a read (it waits for the owner).
  if (report.gone != null) return report;
  if (report.board?.phase !== "confirm" || report.board.candidate?.signed !== true) return report;
  await applyHandInSignature(app, { shiftId }, now).catch((error: unknown) => warn(app, error, "the signature on a read"));
  return readShiftReport(app, actor, shiftId, now);
}

/**
 * The cards the person kept, written as their own marks (who: the person; which card: `by_proposal_id`): the word, the
 * colleague of «пополам» and «отдать», and the note — Gengar's comment the person kept becomes theirs. A gift to a
 * colleague without the board is the person's «не моё» and a question to the decider (no_side), as their own would be.
 */
async function writeAcceptedWords(
  db: Database,
  input: {
    handinId: number;
    lines: readonly HandinVersionLine[];
    proposals: readonly ProposalRow[];
    oldWay: ReadonlyMap<number, number>;
    claimantUserId: number;
    byUserId: number;
    at: Date;
  },
): Promise<void> {
  const marks = await listHandinMarks(db, input.handinId);
  for (const proposal of input.proposals) {
    const line = input.lines.find((one) => one.transactionId === proposal.transactionId);
    if (line === undefined) continue;
    const mark = marks.find((one) => one.transactionId === proposal.transactionId);
    const note = line.note ?? mark?.note ?? null;
    if (proposal.kind === "note" && note === (mark?.note ?? null) && mark !== undefined) continue;
    await setHandinMark(db, {
      handinId: input.handinId, transactionId: proposal.transactionId,
      statement: proposal.kind === "note" ? mark?.statement ?? null : line.statement,
      shareWithUserId: proposal.kind === "note" ? mark?.shareWithUserId ?? null : line.shareWithUserId,
      toUserId: proposal.kind === "note" ? mark?.toUserId ?? null : line.toUserId ?? null,
      note, byUserId: input.byUserId, byAgentKeyId: null, byProposalId: proposal.id, at: input.at,
    });
    const colleague = input.oldWay.get(proposal.transactionId);
    if (colleague === undefined) continue;
    const known = (await listSaleClaims(db, { transactionIds: [proposal.transactionId] }))
      .find((claim) => claim.claimantHandinId === input.handinId && claim.sideUserId === colleague);
    const fields = {
      pageId: null, kind: "claim" as const, claimantVersion: null, statement: null, shareWithUserId: null, claimantNote: proposal.why,
      claimedAt: input.at, sideShiftId: null, state: "owner" as const, escalatedAt: input.at, escalatedWhy: "no_side" as const,
    };
    if (known === undefined) {
      await insertSaleClaim(db, { ...fields, transactionId: proposal.transactionId, claimantUserId: input.claimantUserId, claimantHandinId: input.handinId, sideUserId: colleague, origin: "draft" }, input.at);
    } else if (known.state === "withdrawn") {
      await reopenSaleClaim(db, known.id, fields, input.at);
    }
  }
}

// ── «Вернуть в черновик», and what is gone ───────────────────────────────────

/**
 * «Вернуть в черновик»: a report waiting for «Подтверждаю» goes back to its draft — its open candidate is void from now
 * (a new «Сдать смену» makes a new one). Never from a counted report: it is closed (the sale game: 409 `counted_closed`;
 * it changes one line at a time). A report counted before and handed in again from the old «Правка» goes back to what
 * it counts (its marks as its newest version says them), never to a draft over a counted report.
 */
export async function reopenShiftReport(app: BoardApp, actor: HandinPersonActor, input: { shiftId: number }, now: Date = new Date()): Promise<ShiftReportResponse> {
  const { subject, catalog } = await writableSubject(app, actor, input.shiftId);
  if (!boardOn(subject)) throw new ForbiddenError("This shift is handed in the old way: the right came after it began");
  const found = await findHandinByShift(app.db, subject.shift.id);
  if (found === null) throw new NotFoundError("Nothing handed in yet");
  if (phaseOf(found) === "counted") throw new ConflictError("Учтённый отчёт закрыт: меняется одной строкой", { reason: "counted_closed" });
  const { access } = accessOf(actor, subject, catalog);
  if (!mayAct({ access, kind: actor.kind, enabled: subject.enabled }, "reopen", phaseOf(found))) throw new PhaseConflictError(subject.shift.id, phaseOf(found));
  await app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    // The settlements first, the report after (the order every writer of whose a sale is keeps): a decision or a move
    // that finds this report's versions never waits on it while it waits on them.
    await lockSaleSettlements(db);
    // The shift read again in the turn: gone since, its report waits for the owner as it stands.
    await requireShiftStays(db, subject.shift.id);
    const locked = (await findHandinByShift(db, subject.shift.id, { lock: true }))!;
    if (phaseOf(locked) !== "confirm") throw new PhaseConflictError(subject.shift.id, phaseOf(locked));
    await supersedeOpenHandinCandidates(db, { handinId: locked.id, at: now });
    if (locked.currentVersion === null) {
      await setHandinPhase(db, { handinId: locked.id, phase: "draft", at: now, from: ["confirm"] });
    } else {
      await marksBackToVersion(db, { handinId: locked.id, byUserId: actor.userId, at: now });
      await setHandinPhase(db, { handinId: locked.id, phase: "counted", at: now, from: ["confirm"] });
    }
    await insertHandinEvent(db, {
      handinId: locked.id, event: "shift_report.reopened", door: actor.door, actorUserId: actor.userId, agentKeyId: null, onBehalfOfUserId: null,
      changes: { to: locked.currentVersion === null ? "draft" : "counted" }, at: now,
    });
  });
  await syncBoardMatters(app, now).catch((error: unknown) => warn(app, error, "the board's matters after «Вернуть в черновик»"));
  return readSubject(app, actor, subject, now);
}

/** The report's marks as its newest version says them (its words and comments), in the caller's transaction. */
async function marksBackToVersion(db: Database, input: { handinId: number; byUserId: number | null; at: Date }): Promise<void> {
  const latest = (await listHandinVersions(db, input.handinId)).at(-1) ?? null;
  if (latest === null) return;
  const held = new Map(latest.lines.flatMap((line) => (line.transactionId === null ? [] : [[line.transactionId, line] as const])));
  for (const mark of await listHandinMarks(db, input.handinId)) {
    const line = held.get(mark.transactionId);
    const statement = line?.statement ?? null;
    const note = line?.noteByAgent === true ? null : line?.note ?? null;
    if (mark.statement === statement && mark.note === note) continue;
    await setHandinMark(db, {
      handinId: input.handinId, transactionId: mark.transactionId, statement, shareWithUserId: statement === "share" ? line?.shareWithUserId ?? null : null,
      toUserId: statement === "give" ? line?.toUserId ?? null : null, note, byUserId: input.byUserId, byAgentKeyId: null, at: input.at,
    });
  }
}

/** A route of the release before the sale game that has nothing to do now: 409 `gone`. */
const gone = (what: string) => new ConflictError(`${what} больше нет: учтённый отчёт меняется одной строкой`, { reason: "gone" });

/** «Отмена» of «Правка»: gone (the sale game, PR-H2) — «Правка» is never entered, the board's pass closes one left. */
export async function cancelShiftReportFix(app: BoardApp, actor: HandinPersonActor, input: { shiftId: number }): Promise<ShiftReportResponse> {
  await writableSubject(app, actor, input.shiftId);
  throw gone("«Отмены» правки");
}

/** «Досдать»: gone (the sale game, PR-H2) — a sale after the hand-in lands in the person's next shift by itself. */
export async function resendShiftReport(app: BoardApp, actor: HandinPersonActor, input: { shiftId: number; transactionIds: readonly number[] }): Promise<ShiftReportResponse> {
  await writableSubject(app, actor, input.shiftId);
  void input.transactionIds;
  throw gone("«Досдать»");
}

/**
 * A report left in «Правка» from before the sale game, closed once by the board's pass: one counted before goes back to
 * what it counts (its marks as its newest version says them; event `shift_report.fix_closed`), one never counted goes
 * back to its draft with the words its draft has. Nothing else of it changes.
 */
export async function closeLegacyFixing(app: Pick<AppContext, "db" | "logger">, now: Date): Promise<number> {
  let closed = 0;
  for (const one of await listFixingHandins(app.db, { limit: 200 })) {
    const done = await app.db.transaction(async (tx) => {
      const db = tx as unknown as Database;
      // The settlements first, the report after: the one order of every writer.
      await lockSaleSettlements(db);
      const locked = await findHandinByShift(db, one.shiftId, { lock: true });
      if (locked === null || locked.phase !== "fixing") return false;
      await supersedeOpenHandinCandidates(db, { handinId: locked.id, at: now });
      if (locked.currentVersion !== null) await marksBackToVersion(db, { handinId: locked.id, byUserId: null, at: now });
      await setHandinPhase(db, { handinId: locked.id, phase: locked.currentVersion !== null ? "counted" : "draft", at: now, from: ["fixing"] });
      await setHandinFixingFrom(db, { handinId: locked.id, from: null });
      await insertHandinEvent(db, {
        handinId: locked.id, event: "shift_report.fix_closed", door: "system", actorUserId: null, agentKeyId: null, onBehalfOfUserId: null,
        changes: { to: locked.currentVersion !== null ? "counted" : "draft", version: locked.currentVersion }, at: now,
      });
      return true;
    });
    if (done) closed += 1;
  }
  return closed;
}

/**
 * «Скопировать пост»: remember it, so a later version that changes a page sum says «Пост изменился» and opens a matter.
 * `version` — the version whose post was copied: a stale board's copy is that version's, never the newest's.
 */
export async function markShiftReportPostCopied(
  app: BoardApp, actor: HandinPersonActor, input: { shiftId: number; model?: string | null; version?: number | null }, now: Date = new Date(),
): Promise<ShiftReportResponse> {
  const { subject } = await writableSubject(app, actor, input.shiftId);
  // The version is checked and marked under the report's lock: a version written meanwhile is either seen or waits.
  await app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    const handin = await findHandinByShift(db, subject.shift.id, { lock: true });
    if (handin === null || handin.currentVersion === null) throw new NotFoundError("Nothing counted yet");
    const version = input.version ?? handin.currentVersion;
    if (version > handin.currentVersion) throw new BadRequestError("No such version of the report", { reason: "version_unknown" });
    // Each model's post is copied by its own button: the copy of the one named, among the posts of the version copied (a
    // newer one may have dropped that model). A client before that copies them all.
    const models = ((await readHandinVersionPosts({ db }, { shiftId: subject.shift.id, version }))?.posts ?? []).map((post) => post.modelSlug);
    if (input.model != null && !models.includes(input.model)) throw new BadRequestError("No post of this model in the report", { reason: "model_not_in_post" });
    await setHandinPostCopied(db, { handinId: handin.id, version, at: now, modelSlugs: input.model == null ? models : [input.model] });
  });
  await syncCheckMatters(app, now).catch((error: unknown) => warn(app, error, "the post's matter after a copy"));
  return readSubject(app, actor, subject, now);
}

// ── Questions from the draft ─────────────────────────────────────────────────

/**
 * «Почему продажа ваша?» → «Записать себе» / «Спросить владельца»: the person's word («моя», «пополам с») is written on
 * the line and the claim is born now, from the draft (origin `draft`). A colleague the rule gives it to who hands
 * shifts in by the board is told, not asked (owner, 2026-11-21): the sale is written to the person in this same turn
 * (`settleTakeWithin`: counted for them, every handed-in report of the two that holds it following by a version), and
 * the colleague's notice opens (sale-claims.ts). A nobody's sale asks no one: the word is the person's and counts at
 * once (owner, 2026-11-26). A pot's sale, a junction's, a colleague who hands shifts in the old way, or a sale someone
 * else already took, disputed or had decided is the decider's at once: it waits, counting nothing.
 */
export async function askShiftReport(app: BoardApp, actor: HandinPersonActor, input: { shiftId: number; body: ShiftReportAskBody }, now: Date = new Date()): Promise<ShiftReportResponse> {
  const { subject, catalog } = await boardFor(app, actor, input.shiftId, "ask");
  const note = input.body.note.trim();
  // A take settles in the turn below: the ledger is asked of the days of the reports holding the sale before it, strictly
  // (`paidDaysOfSale`): a ledger that cannot say refuses the word (503), as it refuses «Спор».
  const paid = await paidDaysOfSale(app, input.body.transactionId);
  const by = personSettleBy(actor);
  let made: MadeVersion[] = [];
  // A decision that stands on the sale (a stale tab, a direct call): no question reopens it — the owner's word is final,
  // a chatters' share is moved or disputed from its card. Read in the settlements' turn, after the sale is seen.
  const refuseDecided = async (db: Database) => {
    const decided = (await listActiveSaleDecisions(db, [input.body.transactionId])).get(input.body.transactionId);
    // The owner's word, or a dispute the decider closed «По правилу»: final, no take reopens it (review 2026-12, e).
    if (await saleFinalized(db, input.body.transactionId, decided ?? null)) {
      throw new ConflictError("Эту продажу решил владелец: решение окончательное", { reason: "owner_decision" });
    }
    if (decided === undefined) return;
    throw new ConflictError("Эта продажа решена: «Отдать…», «Отменить передачу» или «Спор»", { reason: "decided" });
  };
  await app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    // The phase again in the report's turn (`boardFor` read it before): a question never lands in a report «Сдать смену»
    // closed meanwhile.
    await lockedBoard(db, subject, actor, "ask");
    const handin = await handinFor(db, subject);
    // The person's own word on this sale that already settled between the two — a take that stands, or agreed: its terms
    // made the reports' versions and the sale's home (it is no longer «рядом» for them). The same word again changes
    // only the line of why; another word is refused: «Отменить» first, then written again, else only the decider.
    const own = (await listSaleClaims(db, { transactionIds: [input.body.transactionId], states: ["agreed"] })).find((claim) => claim.claimantHandinId === handin.id);
    if (own !== undefined) {
      await refuseDecided(db);
      const same = own.statement === input.body.statement && (input.body.statement !== "share" || own.shareWithUserId === (input.body.shareWithUserId ?? null));
      if (!same) throw new ConflictError("This sale is already settled: only the decider changes it now", { reason: "claim_settled" });
      await setHandinMark(db, {
        handinId: handin.id, transactionId: input.body.transactionId, statement: input.body.statement,
        shareWithUserId: input.body.statement === "share" ? own.shareWithUserId : null, note, byUserId: actor.userId, byAgentKeyId: null, at: now,
      });
      await updateSaleClaim(db, own.id, { claimantNote: note }, now);
      return;
    }
    const marks = await listHandinMarks(db, handin.id);
    const facts = await draftFacts(db, subject, handin, catalog, now, marks);
    const one = facts.classified.find((sale) => sale.sale.transactionId === input.body.transactionId);
    if (one === undefined || one.group !== "near" || one.sale.home.reason === "authors_pending") throw new BadRequestError("Only a sale the rule gives someone else is asked about", { reason: "not_asked" });
    await refuseDecided(db);
    // The other side: the sale's holder by the rule; of a sale that waits for its PPV's sender, that colleague.
    const side = one.toUserId ?? (one.sale.home.kind === "waiting" ? facts.senders.get(one.sale.transactionId) ?? null : null);
    // A colleague without the board (they hand shifts in the old way) is no take: the decider decides.
    const sidePerson = side === null ? null : await findHandinPersonOfUser(db, side);
    const sideOnBoard = sidePerson?.submitsShiftSince != null && sidePerson.state !== "left";
    if (input.body.statement === "share" && (side === null || input.body.shareWithUserId !== side)) {
      throw new BadRequestError("«Пополам» is asked of the sale's holder", { reason: "share_with_holder" });
    }
    await setHandinMark(db, {
      handinId: handin.id, transactionId: input.body.transactionId, statement: input.body.statement,
      shareWithUserId: input.body.statement === "share" ? side : null, note, byUserId: actor.userId, byAgentKeyId: null, at: now,
    });
    // A nobody's sale (not the owner's «никому») has no one to ask: the word is the person's and counts at once (owner,
    // 2026-11-26), as the line's own word does — no question to the owner. Another person's report holding it makes
    // the hand-in's claim one with that colleague.
    if (side === null && one.sale.home.kind === "nobody" && one.sale.home.reason !== "owner_nobody") return;
    const pageId = catalog.idOf.get(one.sale.pageLabel) ?? null;
    const askable = side !== null && one.sale.home.kind !== "pot" && sideOnBoard;
    const fields = {
      pageId, kind: "claim" as const, claimantVersion: null, statement: input.body.statement, shareWithUserId: input.body.statement === "share" ? side : null,
      // The colleague's shift that holds the sale by the rule: their notice opens their board at the row.
      claimantNote: note, claimedAt: now, sideShiftId: side === null ? null : one.sale.home.shares.find((share) => share.userId === side)?.shiftId ?? null,
      state: askable ? "asked" as const : "owner" as const, escalatedAt: askable ? null : now, escalatedWhy: askable ? null : "no_side" as const,
    };
    const existing = (await listSaleClaims(db, { transactionIds: [input.body.transactionId] }))
      .find((claim) => claim.claimantHandinId === handin.id && (claim.sideUserId ?? 0) === (side ?? 0));
    // Settled — a take, agreed by both, or decided: its terms made the reports' versions; a new word here would change
    // one side's share and not the other's. A take is taken back first («Отменить») and written again; else the sale's
    // terms change only by the decider now.
    const changes = existing !== undefined && (existing.statement !== fields.statement || (existing.shareWithUserId ?? null) !== fields.shareWithUserId);
    if (existing !== undefined && changes && (existing.state === "agreed" || existing.state === "decided")) {
      throw new ConflictError("This sale is already settled: only the decider changes it now", { reason: "claim_settled" });
    }
    let claimId: number | null = existing?.id ?? null;
    if (existing !== undefined) {
      // A word the colleague already said «Не согласен» to, taken back and said again, is the same dispute: the
      // decider's at once, their answer kept (sale-claims.ts, the pass does the same).
      const again = askable && existing.answer === "disagree"
        ? { ...fields, state: "owner" as const, escalatedAt: now, escalatedWhy: "disagree" as const, keepAnswer: true }
        : fields;
      if (existing.state === "withdrawn") await reopenSaleClaim(db, existing.id, again, now);
      else await updateSaleClaim(db, existing.id, { claimantNote: note, statement: fields.statement, shareWithUserId: fields.shareWithUserId }, now);
    } else {
      claimId = (await insertSaleClaim(db, {
        ...fields, transactionId: input.body.transactionId, claimantUserId: subject.shift.userId, claimantHandinId: handin.id,
        sideUserId: side, origin: "draft",
      }, now))?.id ?? null;
    }
    // Written to the person at once: the take settles in this turn (a word taken back before and said again is a new
    // take, `reopenSaleClaim`).
    if (askable && claimId !== null) made = (await settleTakeWithin(db, { claimId, by, paid, now }))?.made ?? [];
  });
  await afterTakeSettled(app, made, input.body.transactionId, now).catch((error: unknown) => warn(app, error, "the paid days and the home after a take"));
  await runSaleClaims(app, now).catch((error: unknown) => warn(app, error, "the claims pass after a question"));
  return readSubject(app, actor, subject, now);
}

/**
 * «Отменить» (and the tick taken off a taken row): the word is withdrawn — a question to the decider, or a take while it
 * is neither disputed nor decided — and the line is back to the rule's word; every handed-in report the take settled, or
 * that holds the word waiting, follows by a version (`wordTakenBackWithin`). The colleague's notice closes with it.
 */
export async function withdrawShiftReportAsk(app: BoardApp, actor: HandinPersonActor, input: { shiftId: number; transactionId: number }, now: Date = new Date()): Promise<ShiftReportResponse> {
  const { subject } = await boardFor(app, actor, input.shiftId, "ask");
  // Asked of the ledger before the turn, only when a handed-in report holds the sale (a version may follow), strictly: a
  // ledger that cannot say refuses it (503), as it refuses the take.
  const paid = (await listCurrentReportsOfSales(app.db, [input.transactionId])).length === 0 ? new Map<number, boolean | null>()
    : await paidDaysOfSale(app, input.transactionId);
  const by = personSettleBy(actor);
  let made: MadeVersion[] = [];
  await app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    // The phase again in the report's turn (`boardFor` read it before).
    await lockedBoard(db, subject, actor, "ask");
    const handin = await handinFor(db, subject);
    const mine = (await listSaleClaims(db, { transactionIds: [input.transactionId], states: ["asked", "owner", "agreed"] }))
      .filter((claim) => claim.claimantHandinId === handin.id && (claim.state !== "agreed" || isTake(claim)));
    if (mine.length === 0) throw new NotFoundError("No question open on this sale");
    // «Не согласен» with Gengar's card is the decider's now: «Отменить» never gives the sale back without them — «Вернуть
    // правку» takes the disagreement back (review round 2, «не проверено»).
    const open = mine.filter((claim) => !isCardDispute(claim));
    if (open.length === 0) throw new ConflictError("This sale waits for the decider: «Вернуть правку» takes the disagreement back", { reason: "card_dispute" });
    // A report «Отменить» would write that appeared since the ledger was asked: its day is not known — read it again.
    await refuseUnaskedReports(db, input.transactionId, paid, (line) => line.settled === "agreed" || countsOrDisputes(line));
    // A take written into a report of a day the ledger paid is never taken back by a word (review 2026-12, R03): the
    // money is out, only the owner changes it.
    if (open.some((claim) => claim.state === "agreed") && (await takePaidIn(db, input.transactionId, paid))) {
      throw new ConflictError(DAY_PAID_WORDS, { reason: "day_paid" });
    }
    for (const claim of open) await updateSaleClaim(db, claim.id, { state: "withdrawn", closedAt: now }, now, { ifState: claim.state });
    const mark = (await listHandinMarks(db, handin.id)).find((one) => one.transactionId === input.transactionId);
    await setHandinMark(db, {
      handinId: handin.id, transactionId: input.transactionId, statement: null, shareWithUserId: null, note: mark?.note ?? null,
      byUserId: actor.userId, byAgentKeyId: null, at: now,
    });
    made = await wordTakenBackWithin(db, { claimId: open[0]!.id, transactionId: input.transactionId, by, paid, now });
  });
  await afterTakeSettled(app, made, input.transactionId, now).catch((error: unknown) => warn(app, error, "the paid days and the home after «Отменить»"));
  await runSaleClaims(app, now).catch((error: unknown) => warn(app, error, "the claims pass after «Отменить»"));
  return readSubject(app, actor, subject, now);
}

// ── Gengar's cards ───────────────────────────────────────────────────────────

/**
 * A card of Gengar: «Не согласен» (declined: the row stays as the person had it, the decider gets «Несогласие с
 * Генгаром»), «Вернуть правку» (back to proposed), «Принять» a late one (after the report was counted: opens «Правка»
 * with it applied as the person's own word — they accepted it; nothing changes by itself).
 */
export async function answerShiftReportProposal(
  app: BoardApp,
  actor: HandinPersonActor,
  input: { shiftId: number; proposalId: number; answer: "decline" | "restore" | "accept"; note?: string | null },
  now: Date = new Date(),
): Promise<ShiftReportResponse> {
  const { subject, catalog, handin, phase } = await boardFor(app, actor, input.shiftId, "answerProposal");
  let disputed = false;
  let lateCard: { proposal: ProposalRow; line: HandinVersionLine | null } | null = null;
  if (handin === null) throw new NotFoundError("No such card");
  // «Не согласен» with a card of whose the sale is holds the reports that count it (review 2026-12, b): the ledger is
  // asked of their days before the turn, strictly (a ledger that cannot say refuses, as it refuses «Спор»).
  const card = input.answer === "decline" ? await findHandinProposal(app.db, input.proposalId) : null;
  const holding = card === null || card.handinId !== handin.id || card.kind !== "owner_change" ? []
    : (await listCurrentReportsOfSales(app.db, [card.transactionId]))
      .filter((report) => report.lines.some((line) => line.transactionId === card.transactionId && line.amountMills > 0 && !line.disputed));
  const paid = holding.length === 0 ? new Map<number, boolean | null>() : await withPaidGuard(app, holding);
  const by = personSettleBy(actor);
  await app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    // The settlements, then the report: its phase read under them (review 2026-12, h) — a card answered only in a phase
    // that takes it.
    const locked = await lockedBoard(db, subject, actor, "answerProposal");
    const proposal = await findHandinProposal(db, input.proposalId, { lock: true });
    if (proposal === null || proposal.handinId !== handin.id) throw new NotFoundError("No such card");
    if (input.answer === "accept") {
      if (proposal.state !== "late") throw new ConflictError("Only a card that came after the report was counted is accepted", { reason: "not_late" });
      // Under the report's lock: «Принять» only on a counted report — one moved meanwhile answers 409.
      const locked = (await findHandinByShift(db, subject.shift.id, { lock: true }))!;
      if (phaseOf(locked) !== "counted") throw new PhaseConflictError(subject.shift.id, phaseOf(locked));
      const latest = (await listHandinVersions(db, handin.id)).at(-1);
      const line = latest?.lines.find((one) => one.transactionId === proposal.transactionId);
      // Decided or agreed since: the settlement outranks the card, there is nothing to take.
      if (line !== undefined && cardSuperseded(proposal, line)) throw new ConflictError("The sale was settled after the card", { reason: "card_superseded" });
      // A counted report is closed (the sale game): the card is taken as the one line's move or word, never «Правка».
      lateCard = { proposal, line: line ?? null };
      return;
    }
    if (input.answer === "decline") {
      if (proposal.state !== "proposed" && proposal.state !== "late") throw new ConflictError("This card is answered", { reason: "answered" });
      await setHandinProposalState(db, { id: proposal.id, state: "declined", byUserId: actor.userId, at: now });
      // «Не согласен» with a card of whose the sale is: whoever decides it decides (the board says «решит …»), and the
      // sale waits meanwhile as any disputed row — the person's «моё» against the card, a question to the decider.
      if (proposal.kind === "owner_change") {
        const note = input.note === undefined || input.note === null || input.note.trim() === "" ? null : input.note.trim();
        // A report that counts the sale, not held yet, that appeared since the ledger was asked: read it again.
        await refuseUnaskedReports(db, proposal.transactionId, paid, (line) => line.amountMills > 0 && !line.disputed);
        const claimId = await disputeCard(db, { proposal, handin, subject, catalog, note, at: now });
        // The decider's now: the reports that count the sale hold it until the decision.
        if (claimId !== null) await holdDisputedWithin(db, { transactionId: proposal.transactionId, claimId, by, paid, now });
        disputed = true;
      }
      return;
    }
    if (proposal.state !== "declined" || proposal.afterCounted) throw new ConflictError("Nothing to bring back", { reason: "not_declined" });
    // «Вернуть правку» only in «Подтвердите», as the turn reads it: a report counted meanwhile answers 409 `phase`.
    if (phaseOf(locked) !== "confirm") throw new PhaseConflictError(subject.shift.id, phaseOf(locked));
    await setHandinProposalState(db, { id: proposal.id, state: "proposed", byUserId: null, at: now });
    // «Вернуть правку»: the card stands again, the question it raised is taken back.
    for (const claim of await listSaleClaims(db, { transactionIds: [proposal.transactionId], states: ["asked", "owner"] })) {
      if (claim.claimantHandinId === handin.id && claim.origin === "draft" && claim.escalatedWhy === "disagree") {
        await updateSaleClaim(db, claim.id, { state: "withdrawn", closedAt: now }, now, { ifState: claim.state });
        disputed = true;
      }
    }
  });
  if (lateCard !== null) await acceptLateCard(app, actor, { board: { subject, handin, phase }, card: lateCard }, now);
  if (disputed) await runSaleClaims(app, now).catch((error: unknown) => warn(app, error, "the claims pass after a card's answer"));
  await syncBoardMatters(app, now).catch((error: unknown) => warn(app, error, "the board's matters after a card"));
  return readSubject(app, actor, subject, now);
}

/**
 * «Принять» a late card of Gengar on a counted report (the sale game): its one line as a move of the person's own share
 * («отдать» Олегу — all of it to him; «пополам» with Олег — half of it) or a word on the line («не моё», «в общак»), the
 * same doors a press on the row takes, the card accepted in the very turn of the move (neither stands without the other).
 * A card that would give the person more (a colleague's sale «моя», «пополам»), or take the line back to the rule, is no
 * word on a closed report: 409 `counted_closed` (the person takes a sale in their open shift, or disputes).
 */
async function acceptLateCard(
  app: BoardApp,
  actor: HandinPersonActor,
  input: { board: Pick<Board, "subject" | "handin" | "phase">; card: { proposal: ProposalRow; line: HandinVersionLine | null } },
  now: Date,
): Promise<void> {
  const { board, card: { proposal, line } } = input;
  const { subject } = board;
  const mine = line !== null && line.group === "mine" && line.amountMills > 0;
  const active = (await listActiveSaleDecisions(app.db, [proposal.transactionId])).get(proposal.transactionId) ?? null;
  const word = proposal.toWord;
  // In the move's turn under the settlements' lock, before it is written: a decision or an agreement made since the card
  // was checked outranks it. The very move standing already (a twin press): its own settlement is no such thing.
  const accept = async (txDb: Database, info?: { idempotent?: boolean }) => {
    const fresh = await findHandinProposal(txDb, proposal.id, { lock: true });
    if (fresh?.state !== "late") throw new ConflictError("This card is answered", { reason: "answered" });
    if (info?.idempotent !== true && board.handin !== null) {
      const now_ = (await listHandinVersions(txDb, board.handin.id)).at(-1)?.lines.find((one) => one.transactionId === proposal.transactionId);
      if (now_ !== undefined && cardSuperseded(fresh, now_)) throw new ConflictError("The sale was settled after the card", { reason: "card_superseded" });
    }
    await setHandinProposalState(txDb, { id: proposal.id, state: "accepted", byUserId: actor.userId, at: now });
  };
  if (mine && (word === "not_mine" || word === "pot")) {
    await applyBoardMove(app, actor, board, { transactionId: proposal.transactionId, expectedDecisionId: active?.id ?? null, word }, now, accept);
  } else if (mine && (word === "give" || word === "share") && proposal.toUserId !== null) {
    const sale = (await listHandinSalesByIds(app.db, [proposal.transactionId]))[0];
    const current = sale === undefined ? null : currentSharesOf(sale, active ?? undefined);
    const own = current?.filter((one) => subject.userIds.includes(one.userId)) ?? [];
    const ownPercent = own.reduce((sum, one) => sum + one.percent, 0);
    const giving = word === "give" ? ownPercent : Math.floor(ownPercent / 2);
    if (current === null || ownPercent === 0 || giving === 0) throw new ConflictError("Эту продажу нельзя отдать", { reason: "not_movable" });
    // The person's own share, all their logins together, kept on one login (the shift's, else the first that held it):
    // two logins of one person never stand as two shares.
    const target = new Map(current.filter((one) => !subject.userIds.includes(one.userId)).map((one) => [one.userId, one.percent]));
    const keeper = own.some((one) => one.userId === subject.shift.userId) ? subject.shift.userId : own[0]!.userId;
    if (ownPercent - giving > 0) target.set(keeper, ownPercent - giving);
    target.set(proposal.toUserId, (target.get(proposal.toUserId) ?? 0) + giving);
    await applyBoardMove(app, actor, board, {
      transactionId: proposal.transactionId, expectedDecisionId: active?.id ?? null,
      shares: [...target].filter(([, percent]) => percent > 0).map(([userId, percent]) => ({ userId, percent })),
    }, now, accept);
  } else {
    throw new ConflictError("Учтённый отчёт закрыт: эту правку можно взять только в открытой смене или через «Спор»", { reason: "counted_closed" });
  }
  await runSaleClaims(app, now).catch((error: unknown) => warn(app, error, "the claims pass after a late card"));
}

/** A question born of «Не согласен» with Gengar's card: the decider's at once, nobody else answers it. */
export function isCardDispute(claim: Pick<SaleClaimRow, "origin" | "escalatedWhy" | "answer">): boolean {
  return claim.origin === "draft" && claim.escalatedWhy === "disagree" && claim.answer === null;
}

/**
 * A card of Gengar the person said «Не согласен» to: their «моё» against it, the decider's at once (`owner`,
 * `disagree`) — the colleague the card gives it to answers nothing: Gengar's word is no colleague's. The claim's note is
 * the person's why; the decider's matter carries the card (sale-claims.ts `syncClaimMatters`). In the caller's turn.
 */
async function disputeCard(
  db: Database,
  input: { proposal: ProposalRow; handin: HandinRow; subject: Board["subject"]; catalog: PageCatalog; note: string | null; at: Date },
): Promise<number | null> {
  const { proposal, handin, subject, catalog, note, at } = input;
  const sale = (await listHandinSalesByIds(db, [proposal.transactionId]))[0];
  // The person's word is the opposite of the card's: a card that would give them more («это ваше», «пополам» of a
  // colleague's sale) refused — «не моё» (no statement: the sale stays as the rule has it, nothing waits); a card that
  // would take the sale from them refused — «моё», and it waits for the decider.
  const carded = (await findHandinCandidate(db, proposal.candidateId))?.lines.find((line) => line.transactionId === proposal.transactionId);
  const someoneElses = carded !== undefined && carded.group !== "mine";
  const refusesGain = proposal.deltaMills > 0 || (someoneElses && (proposal.toWord === "mine" || proposal.toWord === "share"));
  const side = refusesGain ? null : proposal.toWord === "give" || proposal.toWord === "share" ? proposal.toUserId : null;
  const fields = {
    pageId: sale?.pageId ?? catalog.idOf.get(subject.shift.pages[0]?.pageLabel ?? "") ?? null, kind: "claim" as const, claimantVersion: null,
    statement: refusesGain ? null : "mine" as const, shareWithUserId: null, claimantNote: note, claimedAt: at, sideShiftId: null,
    state: "owner" as const, escalatedAt: at, escalatedWhy: "disagree" as const,
  };
  const existing = (await listSaleClaims(db, { transactionIds: [proposal.transactionId] }))
    .find((claim) => claim.claimantHandinId === handin.id && (claim.sideUserId ?? 0) === (side ?? 0));
  if (existing === undefined) {
    return (await insertSaleClaim(db, { ...fields, transactionId: proposal.transactionId, claimantUserId: subject.shift.userId, claimantHandinId: handin.id, sideUserId: side, origin: "draft" }, at))?.id ?? null;
  }
  if (existing.state === "withdrawn") {
    await reopenSaleClaim(db, existing.id, fields, at);
  } else if (existing.state === "asked") {
    await updateSaleClaim(db, existing.id, { state: "owner", escalatedAt: at, escalatedWhy: "disagree", claimantNote: note ?? existing.claimantNote }, at, { ifState: "asked" });
  }
  return existing.state === "withdrawn" || existing.state === "asked" || existing.state === "owner" ? existing.id : null;
}

// ── «Нет в Hub» ──────────────────────────────────────────────────────────────

/** «Добавить» a «нет в Hub» row: it counts on the board; a version takes it once Hub holds the sale. */
export async function addShiftReportSighting(app: BoardApp, actor: HandinPersonActor, input: { shiftId: number; sightingId: number }, now: Date = new Date()): Promise<ShiftReportResponse> {
  const { subject, catalog } = await boardFor(app, actor, input.shiftId, "edit");
  const sighting = await findSaleSighting(app.db, input.sightingId);
  const label = sighting === null ? undefined : catalog.labelOf.get(sighting.pageId);
  const at = sighting?.occurredAt.getTime() ?? 0;
  const inWindow = sighting !== null && at >= subject.shift.startedAt.getTime() && (subject.shift.state === "going" || at <= subject.shift.endedAt.getTime());
  if (sighting === null || label === undefined || !subject.shift.pages.some((page) => page.pageLabel === label) || !inWindow) {
    throw new NotFoundError("No such «нет в Hub» row on this shift");
  }
  await app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    // The phase again in the report's turn (`boardFor` read it before): a row of the draft, only while it is edited.
    await lockedBoard(db, subject, actor, "edit");
    const handin = await handinFor(db, subject);
    if (!(await setSaleSightingAdded(db, { id: sighting.id, handinId: handin.id, byUserId: actor.userId, at: now }))) {
      throw new ConflictError("Already added, or Hub holds the sale now", { reason: "taken" });
    }
  });
  return readSubject(app, actor, subject, now);
}

// ── Gengar's check (review:shift_reports) ────────────────────────────────────

/**
 * `agentShiftReportChecks`: candidates handed in and waiting for this reviewer's answer (filtered by the calling key's
 * linked person matching `expected_reviewer_person_id` BEFORE `limit`), every page of the shift in the key's grant.
 */
export async function readShiftReportChecks(
  app: BoardApp,
  input: { agentKeyId: number; pageIds: readonly number[]; limit: number; realm?: "live" | "test" },
  now: Date = new Date(),
): Promise<AgentShiftReportChecksResponse> {
  const realm = input.realm ?? "live";
  const reviewer = await findAgentKeyPerson(app.db, input.agentKeyId);
  if (reviewer === null || reviewer.state === "left") {
    return { checks: [], awaitingConfirm: [], serverNow: now.toISOString() };
  }
  const granted = new Set(input.pageIds);
  // The key's realm (sandbox/realm.ts): a live key never sees a test candidate, the test team's checker only those.
  const testLogins = await testUserIds(app);
  const catalog = await pageCatalog(app.db);
  const grantedLabels = new Set(input.pageIds.flatMap((id) => catalog.labelOf.get(id) ?? []));
  const waiting = await listCandidatesAwaitingCheck(app.db, {
    reviewerPersonId: reviewer.personId,
    pageIds: input.pageIds,
    realm,
    since: new Date(now.getTime() - 2 * DAY_MS),
    limit: input.limit,
  });
  const checks: AgentShiftReportChecksResponse["checks"] = [];
  for (const one of waiting) {
    if (checks.length >= input.limit) break;
    const subject = await subjectOf(app.db, one.shiftId).catch(() => null);
    if (subject === null) continue;
    if (testLogins.has(subject.shift.userId) !== (realm === "test")) continue;
    const labels = subject.shift.pages.map((page) => page.pageLabel);
    if (!labels.every((label) => granted.has(catalog.idOf.get(label) ?? -1))) continue;
    const lines = one.lines.filter((line) => line.pageLabel !== null && grantedLabels.has(line.pageLabel));
    const ids = lines.flatMap((line) => (line.transactionId === null ? [] : [line.transactionId]));
    const fans = await listHandinSaleFans(app.db, ids);
    const nameIds = lines.flatMap((line) => [line.rule.toUserId, line.rule.senderUserId, line.shareWithUserId]).filter((id): id is number => id !== null);
    const names = await listHandinNames(app.db, [subject.shift.userId, ...nameIds]);
    const pageIds = labels.map((label) => catalog.idOf.get(label)).filter((id): id is number => id !== undefined);
    checks.push({
      candidateId: one.id,
      shiftId: subject.shift.id,
      person: subject.person?.code ?? null,
      userId: subject.shift.userId,
      personName: subject.person?.displayName ?? names.get(subject.shift.userId) ?? "",
      startedAt: subject.shift.startedAt.toISOString(),
      endedAt: subject.shift.endedAt.toISOString(),
      cutoffAt: one.cutoffAt.toISOString(),
      handedInAt: one.madeAt.toISOString(),
      pages: labels,
      lines: lines.flatMap((line) => (line.transactionId === null || line.pageLabel === null ? [] : [{
        transactionId: line.transactionId,
        pageLabel: line.pageLabel,
        kind: line.kind,
        occurredAt: line.occurredAt ?? new Date(0).toISOString(),
        netMills: line.netMills,
        fan: fans.get(line.transactionId) ?? { fanRef: null, name: null, username: null, alias: null },
        statement: line.statement,
        withUserId: line.statement === "share" ? line.shareWithUserId : line.statement === "give" ? line.toUserId ?? null : null,
        note: line.note,
        amountMills: line.amountMills,
        ruleWords: ruleWordsOfLine(line, names),
      }])),
      comment: one.comment,
      comments: commentsOf(one, subject, catalog, grantedLabels),
      colleagues: await listHandinColleagues(app.db, { pageIds, exceptUserIds: subject.userIds }),
    });
  }
  // The reports standing in «Подтвердите»: the same wall — the key's realm, every page of the shift in its grant.
  const awaitingConfirm: AgentShiftReportChecksResponse["awaitingConfirm"] = [];
  for (const one of await listConfirmHandins(app.db)) {
    const subject = await subjectOf(app.db, one.shiftId).catch(() => null);
    if (subject === null) continue;
    if (testLogins.has(subject.shift.userId) !== (realm === "test")) continue;
    const labels = subject.shift.pages.map((page) => page.pageLabel);
    if (!labels.every((label) => granted.has(catalog.idOf.get(label) ?? -1))) continue;
    const candidate = (await listHandinCandidates(app.db, one.handinId)).filter((row) => row.supersededAt === null && row.confirmedAt === null).at(-1);
    if (candidate === undefined) continue;
    if (candidate.expectedReviewerPersonId !== null && candidate.expectedReviewerPersonId !== reviewer.personId) continue;
    const names = await listHandinNames(app.db, [subject.shift.userId]);
    awaitingConfirm.push({
      shiftId: subject.shift.id,
      candidateId: candidate.id,
      person: subject.person?.code ?? null,
      personName: subject.person?.displayName ?? names.get(subject.shift.userId) ?? "",
      pages: labels,
      startedAt: subject.shift.startedAt.toISOString(),
      // Entered «Подтвердите» for this candidate: the phase's moment, or the candidate's own hand-in when it was re-made later.
      confirmSince: new Date(Math.max(one.phaseAt.getTime(), candidate.madeAt.getTime())).toISOString(),
    });
  }
  return { checks, awaitingConfirm, serverNow: now.toISOString() };
}

/**
 * `agentShiftReportCheckAnswer`: Gengar's answer to one candidate — «замечаний нет» (no proposal) or proposals, each a
 * sale of the candidate and a legal word. Never a confirmation. Verifies inside the same transaction that the calling
 * key's linked agent person matches the candidate's stored `expected_reviewer_person_id`. After the report is counted
 * the proposals are late: a matter for the person, cards on the counted board, nothing changed by themselves.
 */
export async function answerShiftReportCheck(
  app: BoardApp,
  principal: AgentAuthPrincipal,
  input: { candidateId: number; pageIds: readonly number[]; body: AgentShiftReportCheckBody },
  now: Date = new Date(),
) {
  const candidate = await findHandinCandidate(app.db, input.candidateId);
  if (candidate === null) throw new NotFoundError("Not found");
  const handin = await findHandinById(app.db, candidate.handinId);
  if (handin === null) throw new NotFoundError("Not found");
  // The wall (sandbox/realm.ts): a candidate of the other realm is not found, before anything of its shift is said.
  await requireShiftOfRealm(app, principal, handin.shiftId);
  const subject = await subjectOf(app.db, handin.shiftId);
  const catalog = await pageCatalog(app.db);
  const granted = new Set(input.pageIds);
  const pageIds = subject.shift.pages.map((page) => catalog.idOf.get(page.pageLabel) ?? -1);
  if (!pageIds.every((id) => granted.has(id))) throw new NotFoundError("Not found");
  const result = await app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    // The settlements' turn first (the one lock order: settlements, then the report): a card of whose a sale is is read
    // against the sale's decisions and disputes as they stand.
    await lockSaleSettlements(db);
    // The shift read again in the turn: gone since, no card is written on its report.
    await requireShiftStays(db, subject.shift.id);
    const locked = await findHandinByShift(db, subject.shift.id, { lock: true });
    const lockedCandidate = await findHandinCandidate(db, input.candidateId, { lock: true });
    if (locked === null || lockedCandidate === null || lockedCandidate.handinId !== locked.id) {
      throw new NotFoundError("Not found");
    }
    // Verify calling key's linked person against the candidate's stored expected reviewer inside the same transaction.
    const caller = await findAgentKeyPerson(db, principal.agentKeyId);
    if (
      caller === null
      || caller.state === "left"
      || lockedCandidate.expectedReviewerPersonId === null
      || lockedCandidate.expectedReviewerPersonId !== caller.personId
    ) {
      throw new ForbiddenError("This candidate is assigned to another reviewer");
    }
    if (lockedCandidate.supersededAt !== null) {
      return { recorded: 0, late: false, superseded: true };
    }
    const colleagues = new Set((await listHandinColleagues(db, { pageIds, exceptUserIds: subject.userIds })).map((one) => one.userId));
    const lineOf = new Map(lockedCandidate.lines.flatMap((line) => (line.transactionId === null ? [] : [[line.transactionId, line] as const])));
    const proposedIds = input.body.proposals.map((one) => one.transactionId).filter((id) => lineOf.has(id));
    if (!(await areHandinSalesOnPages(db, proposedIds, input.pageIds))) throw new NotFoundError("Not found");
    // A card of whose a sale is never comes over a decision of it (any active one, from before the lines too) or over a
    // dispute waiting for its answer: that sale is settled, or is decided elsewhere (PR-H3). Said first, whatever else the
    // card gets wrong, naming the sales; nothing is written.
    const changes = [...new Set(input.body.proposals.filter((one) => one.kind !== "note" && lineOf.has(one.transactionId)).map((one) => one.transactionId))];
    if (changes.length > 0) {
      const decided = [...(await listActiveSaleDecisions(db, changes)).keys()];
      const disputed = (await listSaleClaims(db, { transactionIds: changes, states: ["asked", "owner"], limit: null }))
        .flatMap((claim) => (claim.transactionId === null ? [] : [claim.transactionId]));
      const settled = changes.filter((id) => decided.includes(id) || disputed.includes(id));
      if (settled.length > 0) {
        throw new ConflictError(
          `A sale of these cards already has a decision or an open dispute: no card of whose it is (transaction ${settled.join(", ")})`,
          { reason: "sale_already_settled" },
        );
      }
    }
    // Validate every proposal before writing any.
    const planned = input.body.proposals.map((proposal) => {
      const line = lineOf.get(proposal.transactionId);
      if (line === undefined) throw new BadRequestError("A proposal names a sale of the candidate", { reason: "not_in_candidate" });
      if (proposal.kind === "note") {
        if (proposal.note === undefined) throw new BadRequestError("A note proposal carries the note", { reason: "note_required" });
        return { line, kind: "note" as const, toWord: null, toUserId: null, note: proposal.note.trim(), proposal };
      }
      const to = proposal.to;
      if (to === undefined) throw new BadRequestError("An owner change says the word", { reason: "word_required" });
      const userId = to.userId ?? null;
      if ((to.word === "share" || to.word === "give") && (userId === null || !colleagues.has(userId))) {
        throw new BadRequestError("«Пополам» and «отдал» name a colleague of the shift's pages", { reason: "colleague_unknown" });
      }
      if (to.word === "give" || to.word === "pot") {
        if (line.group !== "mine") throw new BadRequestError("Only one's own sale is given away", { reason: "word_not_allowed" });
      }
      return { line, kind: "owner_change" as const, toWord: to.word as ProposalWord, toUserId: to.word === "share" || to.word === "give" ? userId : null, note: null, proposal };
    });
    const late = lockedCandidate.confirmedAt !== null || phaseOf(locked) === "counted";
    if (!(await setCandidateGengarAnswer(db, { candidateId: lockedCandidate.id, clean: planned.length === 0, at: now }))) {
      throw new ConflictError("This candidate is already answered", { reason: "answered" });
    }
    for (const one of planned) {
      const fromWord: ProposalWord = one.line.statement ?? "rule";
      const fromUserId = one.line.statement === "share" ? one.line.shareWithUserId : one.line.statement === "give" ? one.line.toUserId ?? null : null;
      await insertHandinProposal(db, {
        candidateId: lockedCandidate.id, handinId: locked.id, transactionId: one.line.transactionId!, kind: one.kind,
        fromWord: one.kind === "owner_change" ? fromWord : null, fromUserId: one.kind === "owner_change" ? fromUserId : null,
        toWord: one.toWord, toUserId: one.toUserId, note: one.note,
        deltaMills: proposalDelta(one.line, { kind: one.kind, toWord: one.toWord, toUserId: one.toUserId, note: one.note }),
        why: one.proposal.why.trim(), messageRefs: one.proposal.messageRefs, state: late ? "late" : "proposed", afterCounted: late,
        agentKeyId: principal.agentKeyId,
      }, now);
    }
    return { recorded: planned.length, late, superseded: false };
  });
  if (!result.superseded) {
    await runShiftReportBoardPass(app, now).catch((error: unknown) => warn(app, error, "the board's pass after Gengar's answer"));
  }
  return { candidateId: candidate.id, recorded: result.recorded, late: result.late, superseded: result.superseded, serverNow: now.toISOString() };
}


// ── The server's timer and the board's matters ───────────────────────────────

/**
 * Each minute (with the claims pass): a report in «Проверка» goes to «Подтвердите» when Hub's check is done and
 * Gengar answered (or nobody reviews its pages) — or 10 minutes after the hand-in, whatever still runs: the Mac with
 * Gengar may sleep, the person is never held longer. A report the person signed at «Сдать смену» is then counted by the
 * signature, or the signature is cleared (`applyHandInSignature`). Then the board's matters are made what they are.
 */
export async function runShiftReportBoardPass(app: BoardApp, now: Date = new Date()): Promise<{ moved: number; matters: number }> {
  const { db } = app;
  let moved = 0;
  // «Нет в Hub» that Hub now holds, Hub's check of every page, a shift cancelled or merged, the «после сдачи» mark.
  await matchSightings(app, now).catch((error: unknown) => warn(app, error, "matching sightings"));
  await runHubChecks(app, now).catch((error: unknown) => warn(app, error, "Hub's check"));
  await settleGoneShifts(app, now).catch((error: unknown) => warn(app, error, "cancelled and merged shifts"));
  await syncGoneMatters(app, now).catch((error: unknown) => warn(app, error, "the matters of cancelled and merged shifts"));
  await syncLateMarks(app, now).catch((error: unknown) => warn(app, error, "the «после сдачи» mark"));
  // A report left in «Правка» from before the sale game: closed once (a counted one back to what it counts).
  await closeLegacyFixing(app, now).catch((error: unknown) => warn(app, error, "closing a report left in «Правка»"));
  // The backstop: a read or «Подтверждаю» moves a report when it is due (`moveWhenDue`); this catches the rest.
  for (const one of await listCheckingHandins(db, { limit: 500 })) {
    if (await moveWhenDue(db, { shiftId: one.shiftId }, now)) moved += 1;
  }
  // Before the matters: a report counted by its signature never asks the person «Подтвердите отчёт».
  for (const one of await listSignedConfirmHandins(db, { limit: 100 })) {
    await applyHandInSignature(app, { shiftId: one.shiftId }, now).catch((error: unknown) => warn(app, error, "the signature at «Сдать смену»"));
  }
  const matters = await syncBoardMatters(app, now) + await syncCheckMatters(app, now).catch((error: unknown) => {
    warn(app, error, "the check's matters");
    return 0;
  });
  return { moved, matters };
}

/**
 * The board's matters, the server their one writer: the person's «Подтвердите отчёт» while their report waits in
 * «Подтвердите» (never the owner's, whatever the wait), and «Генгар дочитал: N правок» while a late card waits. Each
 * closes itself when the cause is gone.
 */
async function syncBoardMatters(app: Pick<AppContext, "db" | "logger">, now: Date): Promise<number> {
  const { db } = app;
  const pages = await listMatterPageLabels(db);
  let touched = 0;
  const wantConfirm = new Set<string>();
  for (const one of await listConfirmHandins(db)) {
    const subject = await subjectOf(db, one.shiftId).catch(() => null);
    if (subject === null) continue;
    const key = `${SHIFT_REPORT_CONFIRM_KIND}:${one.shiftId}`;
    wantConfirm.add(key);
    const opened = await openMatter(db, {
      key, kind: SHIFT_REPORT_CONFIRM_KIND, source: "server",
      title: `Подтвердите отчёт смены ${subject.shift.reportDate.slice(8, 10)}.${subject.shift.reportDate.slice(5, 7)}`,
      object: { type: "shift", id: String(one.shiftId) },
      pageIds: subject.shift.pages.map((page) => pages.idOf.get(page.pageLabel)).filter((id): id is number => id !== undefined),
      owner: { userId: one.userId }, money: false,
      evidence: { shiftId: one.shiftId, since: one.phaseAt.toISOString() },
      link: boardLink(one.shiftId),
    }, SYSTEM, now);
    if (opened.transition !== "unchanged") touched += 1;
  }
  const wantLate = new Set<string>();
  for (const one of await listLateProposalHandins(db)) {
    const handin = await findHandinById(db, one.handinId);
    if (handin === null) continue;
    const key = `${SHIFT_REPORT_LATE_PROPOSALS_KIND}:${one.handinId}`;
    wantLate.add(key);
    const opened = await openMatter(db, {
      key, kind: SHIFT_REPORT_LATE_PROPOSALS_KIND, source: "server",
      title: `Генгар дочитал: ${one.count} ${one.count % 10 === 1 && one.count % 100 !== 11 ? "правка" : one.count % 10 >= 2 && one.count % 10 <= 4 && (one.count % 100 < 12 || one.count % 100 > 14) ? "правки" : "правок"}`,
      object: { type: "shift", id: String(handin.shiftId) }, pageIds: [], owner: { userId: handin.userId }, money: false,
      evidence: { shiftId: handin.shiftId, count: one.count }, link: boardLink(handin.shiftId),
    }, SYSTEM, now);
    if (opened.transition !== "unchanged") touched += 1;
  }
  for (const matter of await listOpenMattersOfKinds(db, [SHIFT_REPORT_CONFIRM_KIND, SHIFT_REPORT_LATE_PROPOSALS_KIND])) {
    if (wantConfirm.has(matter.key) || wantLate.has(matter.key)) continue;
    const closed = await closeMatter(db, { key: matter.key, how: "resolved", writer: "server" }, SYSTEM, now);
    if (closed.transition === "closed") touched += 1;
  }
  return touched;
}


// ── The current shift, the pulse ─────────────────────────────────────────────

/**
 * The person's own shift that needs them most: the running one, else the newest not counted, else the newest (of the
 * last week, begun after the right was granted). Null — none.
 */
async function currentShiftOf(app: Pick<AppContext, "db">, userId: number, now: Date): Promise<{ shiftId: number; handin: HandinRow | null; othersWaiting: boolean } | null> {
  const person = (await listHandinPeopleOfUsers(app.db, [userId])).get(userId) ?? null;
  const since = person?.submitsShiftSince ?? null;
  if (since === null) return null;
  const userIds = [...new Set([userId, ...(person?.userIds ?? [])])];
  const { shifts, handins } = await ownShiftsOf(app.db, { userIds, since, now });
  if (shifts.length === 0) {
    const latest = await findLatestHandinShift(app.db, { userIds, before: now });
    return latest === null || latest.startedAt.getTime() < since.getTime() ? null : { shiftId: latest.id, handin: await findHandinByShift(app.db, latest.id), othersWaiting: false };
  }
  const going = shifts.find((shift) => shift.state === "going");
  const open = shifts.find((shift) => phaseOf(handins.get(shift.id) ?? null) !== "counted");
  const pick = going ?? open ?? shifts[0]!;
  // Another closed shift of theirs still waits for its hand-in, «Подтверждаю» or a fix: the board names it, the dot lights.
  const othersWaiting = otherShiftsOf({ shifts, handins, shiftId: pick.id }).some((one) => one.shift.state !== "going");
  return { shiftId: pick.id, handin: handins.get(pick.id) ?? null, othersWaiting };
}

/** `shiftReportCurrent`: the board of the person's shift that needs them most. */
export async function readCurrentShiftReport(app: BoardApp, principal: HumanAuthPrincipal, now: Date = new Date()): Promise<ShiftReportCurrentResponse> {
  const actor = handinActorOf(principal);
  const current = await currentShiftOf(app, actor.userId, now);
  if (current === null) return { report: null, phase: null, serverNow: now.toISOString() };
  const report = await readShiftReportBoard(app, actor, current.shiftId, now);
  return { report, phase: report.board?.phase ?? null, serverNow: now.toISOString() };
}

/**
 * The pulse's `report` (`clientActivity`): the shift that needs the person most, its phase and whether it waits for
 * them — «Подтвердите», a question to them, a late card of Gengar. Null — no board for this person. Cheap: no draft is
 * computed.
 */
export async function pulseReport(app: Pick<AppContext, "db">, userId: number, now: Date = new Date()): Promise<{ shiftId: number; phase: ShiftReportPhase; needsMe: boolean } | null> {
  const current = await currentShiftOf(app, userId, now);
  if (current === null) return null;
  const phase = phaseOf(current.handin);
  const person = (await listHandinPeopleOfUsers(app.db, [userId])).get(userId) ?? null;
  const sideUserIds = person?.userIds ?? [userId];
  // A question to them, or a colleague's take they were told of and have not answered (its notice open).
  const asked = [
    ...await listSaleClaims(app.db, { sideUserIds, states: ["asked"], kinds: ["claim"], limit: 1 }),
    ...(await listSaleClaims(app.db, { sideUserIds, states: ["agreed"], kinds: ["claim"], silenceSince: new Date(now.getTime() - TAKE_NOTICE_MS) }))
      .filter((claim) => takeNoticeOpen(claim, now)),
  ];
  const late = current.handin === null ? false : (await listHandinProposals(app.db, current.handin.id)).some((one) => one.state === "late");
  // A sale after the hand-in waits for nobody: it lands in the person's next shift by itself (the sale game).
  return { shiftId: current.shiftId, phase, needsMe: phase === "confirm" || asked.length > 0 || late || current.othersWaiting };
}

function warn(app: Pick<AppContext, "logger">, error: unknown, what: string) {
  app.logger.warn({ err: error instanceof Error ? error.message : String(error) }, `shift report board: ${what} failed; the next pass will`);
}

