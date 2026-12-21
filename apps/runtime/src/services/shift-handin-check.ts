import { createHash } from "node:crypto";

import type { ClientSaleSightingsBody, ShiftReportGone } from "@agency_hub_core/contracts";
import {
  bumpPagePolls,
  closeMatter,
  countMergeGroupSharedSales,
  findHandinById,
  countLateSales,
  findHandinByShift,
  findHandinPersonOfUser,
  findHandinShift,
  findPersonRowById,
  findShiftState,
  findTestOwnerLogin,
  goneHandinSettles,
  insertHandinCandidate,
  insertObservation,
  isStandInPage,
  isTestUser,
  listHandinCandidates,
  listHandinMarks,
  listHandinNames,
  listCandidatesUnderCheck,
  listHandinsOfGoneShifts,
  listHandinsPostCopiedBehind,
  listHandinsWithPostCopies,
  listHandinVersions,
  listKnownPlatformRefs,
  listMatterPageLabels,
  listOpenMattersOfKinds,
  listOpenPotOffers,
  listSightingsHubNowHolds,
  listSightingsUnmatchedSince,
  listStatementPasses,
  listTransactionChecks,
  listWalletRescans,
  lockSaleSettlements,
  moveAppliedDeliveries,
  moveHandinToShift,
  reopenAppliedDeliveriesOfShift,
  versionCountsMoney,
  openMatter,
  setCandidateHubCheck,
  setHandinFixingFrom,
  setHandinGoneKeptVersion,
  setHandinLateSales,
  setHandinPhase,
  setSaleSightingMatched,
  supersedeOpenCandidates,
  upsertSaleSighting,
  insertHandinEvent,
  insertHandinVersion,
  versionReportDate,
  type CandidateHubPage,
  type CandidateRow,
  type Database,
  type GoneShiftHandin,
  type HandinRow,
  type HandinVersionLine,
  type HandinVersionRow,
  type MatterActor,
  type MatterOwner,
} from "@agency_hub_core/db";
import { SHIFT_REPORT_CHECK_MINUTES } from "@agency_hub_core/contracts";
import { formatUsdFromMills } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { isNarrowPrincipal, type HumanAuthPrincipal } from "./auth.ts";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors.ts";
import { clientCaptureProducer } from "./ingest-observations.ts";
import { reportSums } from "./sale-claim-rules.ts";
import { SALE_RULE } from "./sale-rule.ts";
import { landPendingDeliveries, modelOfCatalog } from "./sale-landing.ts";
import { boardOn, disputeDecider, hubPending, phaseOf, postPagesDiffer } from "./shift-report-board-view.ts";
import {
  draftFacts, draftLines, ledgerDayPaid, pageCatalog, postPagesOf, subjectOf, type HandinActor, type PageCatalog, type Subject,
} from "./shift-report-draft.ts";
import { checkLetsConfirm } from "./shift-report-phases.ts";
import { requireShiftOfRealm } from "./sandbox/realm.ts";

/**
 * «Hub сверяет суммы» and «Нет в Hub» (products plan 2026-11-13, package R §5, brief R1b): Hub's own check of every page
 * of a handed-in shift, the sightings of sales the site showed and Hub does not hold, and the board's other minute
 * work (the pot's offers, the «после сдачи» mark, a shift cancelled or merged, a post copied before a change).
 *
 * The check asks nothing of a platform itself. Fansly: «Sync now» on the page's wallet (`bumpPagePolls`, the file
 * `transactions`) — the page's actor reads it at its own pace, through its own egress; «сошлись» needs a CERTIFIED window
 * read (`transactions.rescan`'s receipt) that began after the cutoff — the head walk stops at the first known row and
 * proves no coverage. OnlyFans: ChatSpace's statement as the extension's feed reports it — a ledger pass read back to
 * Hub's newest row after the cutoff, and every row of the page's window confirmed by the statement. Then every row of the
 * window is compared (a sale the candidate lacks, a net or a state that changed): nothing → `matched`; something →
 * `found` and the candidate is re-made with it while it waits. Coverage not proven → `running` / `statement`, and after
 * 10 minutes `unchecked` (the person may confirm; the check goes on, and what it finds later becomes «после сдачи»). A
 * page Hub cannot ask (no engine row, no ChatSpace feed) is `unchecked` at once: never «сошлись» without the proof.
 */

type CheckApp = Pick<AppContext, "db" | "logger" | "config">;
const SYSTEM: MatterActor = { door: "system" };
const DAY_MS = 86_400_000;
const CHECK_MS = SHIFT_REPORT_CHECK_MINUTES * 60_000;
/** How long the check keeps looking at a page after the hand-in. */
const CHECK_KEEPS_MS = 2 * DAY_MS;
/** A sighting not in Hub this long is the decider's. */
export const SIGHTING_UNMATCHED_MS = 48 * 3_600_000;
export const SIGHTING_UNMATCHED_KIND = "shift.report.sighting_unmatched";
export const POT_OFFER_KIND = "sale.pot_offer";
export const POST_CHANGED_KIND = "shift.report.post_changed";
/** A report of two models whose one post was copied and another not for an hour: «Скопируйте пост <модель>». */
export const POST_MISSING_KIND = "shift.report.post_missing";
const POST_MISSING_AFTER_MS = 60 * 60_000;
export const SHIFT_CANCELLED_KIND = "shift.report.shift_cancelled";
export const SALE_SIGHTINGS_OBSERVATION_KIND = "client.sale_sightings.v1";

// ── The page's state, pure ───────────────────────────────────────────────────

export interface PageCheckInput {
  /** Hub can ask for the page's read (an engine row for Fansly, a statement pass known for OnlyFans). */
  askable: boolean;
  /** A read that proves the window was covered, made after the cutoff. */
  covered: boolean;
  /** Sales of the window the candidate lacks, and rows whose net or state changed. */
  missing: { count: number; mills: number };
  changed: number;
  platform: "fansly" | "onlyfans";
  /** Since the hand-in. */
  waitedMs: number;
}

/** A page's state from what Hub knows now. Pure (tests/shift-handin-check.test.ts). */
export function pageCheckState(input: PageCheckInput): CandidateHubPage["state"] {
  if (!input.askable) return "unchecked";
  if (input.covered) return input.missing.count > 0 || input.changed > 0 ? "found" : "matched";
  if (input.waitedMs >= CHECK_MS) return "unchecked";
  return input.platform === "onlyfans" ? "statement" : "running";
}

/** A page's answer is final once its coverage was proven (`at` set); an unchecked page without proof is looked at again. */
const finalPage = (page: CandidateHubPage) => page.at !== null && (page.state === "matched" || page.state === "found");

/** What the check compares on a page: sales of the window the candidate lacks, and lines whose net or state changed. Pure. */
export function compareWindow(input: {
  candidate: readonly HandinVersionLine[];
  draft: readonly HandinVersionLine[];
  now: ReadonlyMap<number, { netMills: number; state: string }>;
  pageLabel: string;
}): { missing: { count: number; mills: number; ids: number[] }; changed: number } {
  const held = new Set(input.candidate.flatMap((line) => (line.transactionId === null ? [] : [line.transactionId])));
  const missing = input.draft.filter((line) => line.pageLabel === input.pageLabel && line.transactionId !== null && !held.has(line.transactionId)
    && line.group === "mine" && line.amountMills > 0);
  const changed = input.candidate.filter((line) => {
    if (line.pageLabel !== input.pageLabel || line.transactionId === null) return false;
    const fact = input.now.get(line.transactionId);
    return fact === undefined || fact.netMills !== line.netMills || fact.state === "unknown";
  }).length;
  return { missing: { count: missing.length, mills: missing.reduce((sum, line) => sum + line.amountMills, 0), ids: missing.map((line) => line.transactionId!) }, changed };
}

// ── The check ────────────────────────────────────────────────────────────────

/**
 * At a hand-in: each page's first state, and the wallet reads asked of the sync (after the candidate is written). A page
 * Hub cannot ask is `unchecked` from the start.
 */
export async function startHubCheck(db: Database, input: { subject: Subject; catalog: PageCatalog }): Promise<{ pages: CandidateHubPage[]; ask: () => Promise<void> }> {
  const labels = input.subject.shift.pages.map((page) => page.pageLabel);
  const ids = new Map(labels.flatMap((label) => {
    const id = input.catalog.idOf.get(label);
    return id === undefined ? [] : [[label, id] as const];
  }));
  const rescans = await listWalletRescans(db, [...ids.values()]);
  const passes = await listStatementPasses(db, [...ids.values()]);
  const pages: CandidateHubPage[] = labels.map((label) => {
    const id = ids.get(label);
    const platform = input.catalog.info.get(label)?.platform;
    const askable = id !== undefined && (platform === "onlyfans" ? passes.has(id) : rescans.has(id));
    return { pageLabel: label, state: askable ? (platform === "onlyfans" ? "statement" : "running") : "unchecked", foundCount: 0, foundMills: 0, at: null };
  });
  const fansly = labels.flatMap((label) => (input.catalog.info.get(label)?.platform === "fansly" && rescans.has(ids.get(label) ?? -1) ? [ids.get(label)!] : []));
  return {
    pages,
    // «Sync now» on the wallet: the page's actor reads it under its own pace; nothing is sent from here.
    ask: async () => {
      for (const pageId of fansly) await bumpPagePolls(db, { pageId, files: ["transactions"] });
    },
  };
}

/** The check's minute work: every candidate still checked, its pages looked at again; a page that found more re-makes it. */
export async function runHubChecks(app: CheckApp, now: Date): Promise<number> {
  const { db } = app;
  const catalog = await pageCatalog(db);
  let touched = 0;
  for (const row of await listCandidatesUnderCheck(db, new Date(now.getTime() - CHECK_KEEPS_MS))) {
    const changed = await checkCandidate(app, { ...row, catalog }, now)
      .catch((error: unknown) => {
        app.logger.warn({ candidateId: row.candidateId, err: error instanceof Error ? error.message : String(error) }, "hub check: a candidate was not checked; the next pass will");
        return false;
      });
    if (changed) touched += 1;
  }
  return touched;
}

/** Hub's check of one report's open candidate now (a read of its board in «Проверка»), as the pass does it. */
export async function checkReportNow(app: CheckApp, input: { handinId: number; shiftId: number; catalog: PageCatalog }, now: Date): Promise<boolean> {
  const candidate = (await listHandinCandidates(app.db, input.handinId)).filter((one) => one.supersededAt === null && one.hubCheckedAt === null).at(-1);
  if (candidate === undefined) return false;
  return checkCandidate(app, { candidateId: candidate.id, handinId: input.handinId, shiftId: input.shiftId, catalog: input.catalog }, now);
}

async function checkCandidate(app: CheckApp, input: { candidateId: number; handinId: number; shiftId: number; catalog: PageCatalog }, now: Date): Promise<boolean> {
  const { db } = app;
  const candidate = (await listHandinCandidates(db, input.handinId)).find((one) => one.id === input.candidateId);
  if (candidate === undefined || candidate.supersededAt !== null) return false;
  const subject = await subjectOf(db, input.shiftId).catch(() => null);
  if (subject === null) return false;
  const pages = candidate.hubCheck.length > 0 ? candidate.hubCheck : (await startHubCheck(db, { subject, catalog: input.catalog })).pages;
  const open = pages.filter((page) => !finalPage(page));
  if (open.length === 0) {
    await setCandidateHubCheck(db, { candidateId: candidate.id, pages, done: true, at: now });
    return true;
  }
  const ids = new Map(pages.flatMap((page) => {
    const id = input.catalog.idOf.get(page.pageLabel);
    return id === undefined ? [] : [[page.pageLabel, id] as const];
  }));
  const rescans = await listWalletRescans(db, [...ids.values()]);
  const passes = await listStatementPasses(db, [...ids.values()]);
  const facts = await listTransactionChecks(db, candidate.lines.flatMap((line) => (line.transactionId === null ? [] : [line.transactionId])));
  const handin = await findHandinByShift(db, subject.shift.id);
  const marks = handin === null ? [] : await listHandinMarks(db, handin.id);
  const draft = draftLines(await draftFacts(db, subject, handin, input.catalog, candidate.cutoffAt, marks), marks);
  const waitedMs = now.getTime() - candidate.madeAt.getTime();
  let found = false;
  const next = pages.map((page): CandidateHubPage => {
    if (finalPage(page)) return page;
    const id = ids.get(page.pageLabel);
    const platform = input.catalog.info.get(page.pageLabel)?.platform === "onlyfans" ? "onlyfans" as const : "fansly" as const;
    const rescan = id === undefined ? undefined : rescans.get(id);
    const pass = id === undefined ? undefined : passes.get(id);
    const lines = candidate.lines.filter((line) => line.pageLabel === page.pageLabel && line.transactionId !== null);
    const covered = platform === "fansly"
      ? rescan !== undefined && rescan.walkStartedAt !== null && rescan.walkStartedAt.getTime() >= candidate.cutoffAt.getTime()
      : pass !== undefined && pass.getTime() >= candidate.cutoffAt.getTime() && lines.every((line) => facts.get(line.transactionId!)?.statementSeen === true);
    const compared = compareWindow({ candidate: candidate.lines, draft, now: facts, pageLabel: page.pageLabel });
    const state = pageCheckState({
      askable: platform === "onlyfans" ? pass !== undefined : rescan !== undefined, covered, missing: compared.missing, changed: compared.changed, platform, waitedMs,
    });
    if (state === "found") found = true;
    return { pageLabel: page.pageLabel, state, foundCount: compared.missing.count + compared.changed, foundMills: compared.missing.mills, at: covered ? now.toISOString() : null };
  });
  const done = next.every(finalPage);
  await setCandidateHubCheck(db, { candidateId: candidate.id, pages: next, done, at: now });
  if (found && handin !== null && (phaseOf(handin) === "checking" || phaseOf(handin) === "confirm")) {
    // The re-read found more, or a sum or a state changed: the candidate is re-made from the draft at the same cutoff,
    // the person sees it before confirming (and confirms again).
    const remade = await remakeAt(db, { subject, catalog: input.catalog, previous: candidate, now });
    if (remade !== null) await setCandidateHubCheck(db, { candidateId: remade.id, pages: next, done, at: now });
  }
  return true;
}

/** A new candidate from the draft at the old cutoff, superseding the old one (the board names the rows it added). */
async function remakeAt(db: Database, input: { subject: Subject; catalog: PageCatalog; previous: CandidateRow; now: Date }): Promise<CandidateRow | null> {
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await lockSaleSettlements(txDb);
    const handin = await findHandinByShift(txDb, input.subject.shift.id, { lock: true });
    if (handin === null || (handin.phase !== "checking" && handin.phase !== "confirm")) return null;
    const marks = await listHandinMarks(txDb, handin.id);
    const facts = await draftFacts(txDb, input.subject, handin, input.catalog, input.previous.cutoffAt, marks);
    const lines = draftLines(facts, marks);
    const sums = reportSums(lines, facts.pages, input.previous.offPlatform);
    return insertHandinCandidate(txDb, {
      handinId: handin.id, door: input.previous.door, actorUserId: input.previous.actorUserId, agentKeyId: input.previous.agentKeyId,
      telegramMessageRef: input.previous.telegramMessageRef, telegramSenderId: input.previous.telegramSenderId, cutoffAt: input.previous.cutoffAt,
      totalMills: sums.totalMills, pages: sums.pages, lines, offPlatform: input.previous.offPlatform, comment: handin.comment,
      modelComments: handin.modelComments, ruleVersion: SALE_RULE.version, hubCheck: input.previous.hubCheck,
      expectedReviewerPersonId: input.previous.expectedReviewerPersonId, at: input.now,
    });
  });
}

// ── «Нет в Hub» ──────────────────────────────────────────────────────────────

/**
 * What a page's own list on the site showed (the extension's observers): JOURNALED FIRST — one `observations` row per
 * row the site showed, keyed by the page and the platform's reference (digests only: a key outlives a fan's erasure) —
 * then kept as a sighting while Hub holds no transaction with that reference. Idempotent by (page, reference). Only a
 * person with the board, on a page their token may work.
 */
export async function recordSaleSightings(app: Pick<AppContext, "db" | "logger">, principal: HumanAuthPrincipal, body: ClientSaleSightingsBody, now: Date = new Date()) {
  if (principal.authMethod !== "device_token") throw new ForbiddenError("The extension's device token only");
  const person = await findHandinPersonOfUser(app.db, principal.user.id);
  if (person?.submitsShiftSince == null) throw new ForbiddenError("The board is not switched on for this person");
  const catalog = await pageCatalog(app.db);
  const pageId = catalog.idOf.get(body.pageLabel);
  if (pageId === undefined || !principal.assignedPageIds.includes(pageId)) throw new NotFoundError("No such page of yours");
  // A stand-in (0435) keeps nothing of its real account: the rows are taken and dropped, as if Hub held them all.
  if (await isStandInPage(app.db, pageId)) return { kept: 0, known: body.rows.length, serverNow: now.toISOString() };
  const platform = catalog.info.get(body.pageLabel)?.platform ?? "fansly";
  const producer = clientCaptureProducer(principal, null);
  const known = await listKnownPlatformRefs(app.db, { pageId, refs: body.rows.map((row) => row.platformRef) });
  let kept = 0;
  for (const row of body.rows) {
    const payload = { pageLabel: body.pageLabel, row };
    await insertObservation(app.db, {
      source: "client_capture",
      producer,
      platform: platform === "onlyfans" ? "onlyfans" : "fansly",
      accountId: pageId,
      kind: SALE_SIGHTINGS_OBSERVATION_KIND,
      payload,
      payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest(),
      idempotencyKey: `sale_sighting:${pageId}:${createHash("sha256").update(row.platformRef).digest("hex").slice(0, 32)}:${createHash("sha256").update(JSON.stringify(row)).digest("hex").slice(0, 16)}`,
      observedAt: now,
      actorPrincipalId: principal.user.id,
    });
    if (known.has(row.platformRef)) continue;
    await upsertSaleSighting(app.db, {
      pageId, platformRef: row.platformRef, kind: row.kind, fanRef: row.fanRef, fanName: row.fanName, occurredAt: new Date(row.occurredAt),
      grossMills: row.grossMills, netMills: row.netMills, seenByUserId: principal.user.id, seenByDeviceTokenId: principal.deviceTokenId ?? null,
    }, now);
    kept += 1;
  }
  return { kept, known: body.rows.length - kept, serverNow: now.toISOString() };
}

/** A sighting whose transaction arrived is matched (no longer «нет в Hub»; its sale is a line of the draft from now on). */
export async function matchSightings(app: CheckApp, now: Date): Promise<number> {
  let matched = 0;
  for (const one of await listSightingsHubNowHolds(app.db, 500)) {
    await setSaleSightingMatched(app.db, { id: one.sightingId, transactionId: one.transactionId, at: now });
    matched += 1;
  }
  return matched;
}

// ── The board's other minute work ────────────────────────────────────────────

/**
 * The matters of «нет в Hub» unmatched for 48 hours (the decider's; a matched one closes it), the pot's offers (the
 * owner's, one per sale, closed by his decision or the word taken back), and a post copied before a version changed a
 * page sum (the person's: «Пост изменился») — never of a report handed in by the board: a counted report changes only by
 * one line's quiet version (the sale game), and nobody is asked to fix a post for it; one still open closes.
 */
export async function syncCheckMatters(app: CheckApp, now: Date): Promise<number> {
  const { db } = app;
  const pages = await listMatterPageLabels(db);
  let touched = 0;
  const want = new Set<string>();
  const open = async (input: Parameters<typeof openMatter>[1]) => {
    want.add(input.key);
    const opened = await openMatter(db, input, SYSTEM, now);
    if (opened.transition !== "unchanged") touched += 1;
  };
  const decider = disputeDecider({ modelSlug: null });
  for (const one of await listSightingsUnmatchedSince(db, new Date(now.getTime() - SIGHTING_UNMATCHED_MS))) {
    await open({
      key: `${SIGHTING_UNMATCHED_KIND}:${one.id}`, kind: SIGHTING_UNMATCHED_KIND, source: "server",
      title: `Есть на сайте, нет в Hub: ${one.pageLabel}, ${formatUsdFromMills(one.netMills)}, ${one.occurredAt.toISOString().slice(0, 10)}`,
      object: { type: "sale_sighting", id: String(one.id) }, pageIds: [one.pageId],
      owner: decider.kind === "owner" ? { role: "owner" } : { userId: decider.user?.userId ?? 0 }, money: true,
      evidence: { sightingId: one.id, netMills: one.netMills, occurredAt: one.occurredAt.toISOString() }, link: null,
    });
  }
  const offers = await listOpenPotOffers(db);
  const names = await listHandinNames(db, offers.map((one) => one.userId));
  for (const one of offers) {
    await open({
      key: `${POT_OFFER_KIND}:${one.transactionId}`, kind: POT_OFFER_KIND, source: "server",
      title: `${names.get(one.userId) ?? "Чаттер"} отдаёт продажу в общак: ${formatUsdFromMills(one.netMills)}, ${one.occurredAt.toISOString().slice(0, 10)}`,
      object: { type: "transaction", id: String(one.transactionId) }, pageIds: [one.pageId], owner: { role: "owner" }, money: true,
      evidence: { transactionId: one.transactionId, shiftId: one.shiftId, netMills: one.netMills }, link: `/workboard/waiting?dispute=${one.transactionId}#questions`,
    });
  }
  const catalog = await pageCatalog(db);
  for (const one of await listHandinsPostCopiedBehind(db)) {
    const subject = await subjectOf(db, one.shiftId).catch(() => null);
    if (subject === null || boardOn(subject)) continue;
    const versions = await listHandinVersions(db, one.handinId);
    const copied = versions.find((version) => version.version === one.copied);
    const current = versions.at(-1);
    if (copied === undefined || current === undefined) continue;
    // One model's post (0427): its own pages only; a copy kept before 0427 — the whole report's.
    const ofModel = <T extends { pageLabel: string }>(list: readonly T[]) => (one.modelSlug === null ? [...list] : list.filter((page) => catalog.info.get(page.pageLabel)?.modelSlug === one.modelSlug));
    if (!postPagesDiffer(ofModel(copied.pages), ofModel(current.pages))) continue;
    const modelName = one.modelSlug === null ? null : [...catalog.info.values()].find((info) => info.modelSlug === one.modelSlug)?.modelName ?? one.modelSlug;
    await open({
      key: one.modelSlug === null ? `${POST_CHANGED_KIND}:${one.handinId}` : `${POST_CHANGED_KIND}:${one.handinId}:${one.modelSlug}`, kind: POST_CHANGED_KIND, source: "server",
      title: `Пост${modelName === null ? "" : ` (${modelName})`} изменился. Исправьте прежний пост в «Отчётности», новый не пишите`,
      object: { type: "shift", id: String(one.shiftId) },
      pageIds: ofModel(current.pages).map((page) => pages.idOf.get(page.pageLabel)).filter((id): id is number => id !== undefined),
      owner: { userId: one.userId }, money: false, evidence: { shiftId: one.shiftId, copied: one.copied, current: one.current, modelSlug: one.modelSlug },
      link: `/workboard/report/${one.shiftId}`,
    });
  }
  // Two models, one post copied, the other not an hour later: the person's reminder, closed by the copy.
  for (const one of await listHandinsWithPostCopies(db)) {
    if (now.getTime() - one.firstCopiedAt.getTime() < POST_MISSING_AFTER_MS) continue;
    const current = (await listHandinVersions(db, one.handinId)).at(-1);
    const subject = current === undefined ? null : await subjectOf(db, one.shiftId).catch(() => null);
    if (current === undefined || subject === null) continue;
    // The models of the version's posts (`postPagesOf`, what the copy offers): a model whose page the version names only
    // for a $0 line nearby has no post to copy — no reminder; one opened before closes below (review round 3, 3).
    const models = new Map<string, string>();
    for (const page of postPagesOf(current, subject)) {
      const info = catalog.info.get(page.pageLabel);
      if (info !== undefined) models.set(info.modelSlug, info.modelName);
    }
    if (models.size < 2) continue;
    for (const [modelSlug, modelName] of models) {
      if (one.copied.includes(modelSlug)) continue;
      await open({
        key: `${POST_MISSING_KIND}:${one.handinId}:${modelSlug}`, kind: POST_MISSING_KIND, source: "server",
        title: `Скопируйте пост ${modelName} в «Отчётность»`,
        object: { type: "shift", id: String(one.shiftId) },
        pageIds: current.pages.filter((page) => catalog.info.get(page.pageLabel)?.modelSlug === modelSlug).map((page) => pages.idOf.get(page.pageLabel)).filter((id): id is number => id !== undefined),
        owner: { userId: one.userId }, money: false, evidence: { shiftId: one.shiftId, modelSlug, reportDate: current.reportDate }, link: `/workboard/report/${one.shiftId}`,
      });
    }
  }
  for (const matter of await listOpenMattersOfKinds(db, [SIGHTING_UNMATCHED_KIND, POT_OFFER_KIND, POST_CHANGED_KIND, POST_MISSING_KIND])) {
    if (want.has(matter.key)) continue;
    const closed = await closeMatter(db, { key: matter.key, how: "resolved", writer: "server" }, SYSTEM, now);
    if (closed.transition === "closed") touched += 1;
  }
  return touched;
}

/** «После сдачи», cheaply: the count of the person's sales on a counted shift no version holds (the pulse's dot). */
export async function syncLateMarks(app: CheckApp, now: Date): Promise<number> {
  let changed = 0;
  for (const one of await countLateSales(app.db, { since: new Date(now.getTime() - 7 * DAY_MS) })) {
    if (one.lateSales === one.current) continue;
    await setHandinLateSales(app.db, { handinId: one.handinId, lateSales: one.lateSales });
    changed += 1;
  }
  return changed;
}

/**
 * A merge: the report moves to the shift that remains, when that shift has none of its own (false — it has one). The
 * ledger keeps each shift's highest version as its report, by the shift the feed names for the version (0426), so a
 * report that counts lines leaves a version with none under the shift that is gone, then counts the same lines again
 * under the shift that remains: the sales stay counted once. In one transaction, in the settlements' turn; the shift is
 * read again there (FOR SHARE): one no longer merged into `to` (back, or joined another) moves nothing.
 */
async function moveToMerged(db: Database, input: { handinId: number; from: number; to: number }, now: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await lockSaleSettlements(txDb);
    const shift = await findShiftState(txDb, input.from, { lock: true });
    if (shift === null || shift.state !== "merged" || shift.mergedInto !== input.to) return false;
    const handin = await findHandinByShift(txDb, input.from, { lock: true });
    if (handin === null || handin.id !== input.handinId || (await findHandinByShift(txDb, input.to)) !== null) return false;
    const latest = (await listHandinVersions(txDb, handin.id)).at(-1);
    const counts = latest !== undefined && versionCountsMoney(latest);
    const system = (outcome: "merged" | "moved") => ({
      door: latest!.door === "telegram" ? "workboard" as const : latest!.door, actorUserId: latest!.actorUserId ?? handin.userId, agentKeyId: null,
      telegramMessageRef: null, telegramSenderId: null, comment: latest!.comment, modelComments: latest!.modelComments, dayPaid: null, ruleVersion: latest!.ruleVersion,
      madeFor: { kind: "decision" as const, decisionId: null, transactionId: null, outcome }, reportDate: latest!.reportDate ?? handin.reportDate, at: now,
    });
    if (counts) {
      await insertHandinVersion(txDb, {
        ...system("merged"), handin, totalMills: 0, pages: latest!.pages.map((page) => ({ pageLabel: page.pageLabel, amountMills: 0 })), lines: [], offPlatform: [],
      });
    }
    if (!(await moveHandinToShift(txDb, { handinId: handin.id, shiftId: input.to }))) throw new Error(`shift report ${handin.id}: the move to shift ${input.to} found a report there`);
    // The shares the report counted follow it: their deliveries name the shift that remains (the feed hears of it).
    await moveAppliedDeliveries(txDb, { from: input.from, to: input.to });
    if (counts) {
      const moved = (await findHandinById(txDb, handin.id))!;
      await insertHandinVersion(txDb, {
        ...system("moved"), handin: moved, totalMills: latest!.totalMills, pages: latest!.pages, lines: latest!.lines, offPlatform: latest!.offPlatform,
      });
    }
    return true;
  });
}

// ── A shift gone after a hand-in ─────────────────────────────────────────────

/** The owner's matter: a counted report whose shift is gone waits for «Оставить отчёт в силе» or «Отменить отчёт». */
export const SHIFT_GONE_COUNTED_KIND = "shift.report.gone_counted";
/** The person's «смена отменена» says what happened; it closes by itself a week after its last words, once nothing waits for the owner. */
const SHIFT_CANCELLED_KEEPS_MS = 7 * DAY_MS;

const goneCountedKey = (shiftId: number) => `${SHIFT_GONE_COUNTED_KIND}:${shiftId}`;
const shiftCancelledKey = (shiftId: number) => `${SHIFT_CANCELLED_KIND}:${shiftId}`;
const isGone = (state: string) => state === "dropped" || state === "merged";
const dayMonth = (day: string) => `${day.slice(8, 10)}.${day.slice(5, 7)}`;

/**
 * The owner's full cookie session — never a device token, never a narrow one: the one who decides a gone shift's report.
 * The route asks the same (`owner-session`).
 */
function decidesGone(principal: HumanAuthPrincipal): boolean {
  return principal.authMethod === "session" && !isNarrowPrincipal(principal) && principal.user.role === "owner";
}
/** The same reader on the board (`handinActorOf`: a cookie session is the `workboard` door, a narrow one reads as a chatter). */
const actorDecidesGone = (actor: HandinActor) => actor.kind === "person" && actor.role === "owner" && actor.door === "workboard";

/**
 * A merged shift's report still to move (`moveToMerged`): the shift it joined has no report of its own, so the minute pass
 * moves this one there. Nothing waits for the owner's word on it: only a merge into a shift with a report is a conflict.
 */
async function mergeMovePending(db: Database, shift: { state: string; mergedInto: number | null }): Promise<boolean> {
  return shift.state === "merged" && shift.mergedInto !== null && (await findHandinByShift(db, shift.mergedInto)) === null;
}

/**
 * Merged: the sales this report counts that another report of the merge group counts too (`countMergeGroupSharedSales`:
 * the chain up to the shift that remains and every shift merged into it). Keeping it would count them twice. 0 — a
 * cancelled shift, or nothing shared.
 */
async function overlapOfGone(db: Database, input: { state: string; handin: Pick<HandinRow, "id" | "shiftId"> }): Promise<number> {
  return input.state === "merged" ? countMergeGroupSharedSales(db, { handinId: input.handin.id, shiftId: input.handin.shiftId }) : 0;
}

/**
 * The ledger's code of the person a report is for, exactly as the ledger's feed names it (`feedRows`: the person stored
 * on the report, never its login's): a login linked to a person since, or to another one, changes nothing. Null — no
 * person stored (the feed names nobody: «не известно», never the day of whoever holds the login now).
 */
async function reportPersonCode(db: Database, handin: Pick<HandinRow, "personId">): Promise<string | null> {
  return handin.personId === null ? null : (await findPersonRowById(db, handin.personId))?.code ?? null;
}

/**
 * «Отменить отчёт» (the owner's, on Workboard): the version with nothing (`decision`, outcome `cancelled`, or `merged`
 * for a merged shift: what rules without the shift), and the shares it counted waiting again (pending), landing in the
 * person's open shift if any: the ledger never waits for a report that counts nothing now. In the caller's transaction,
 * under the settlements' lock and the report's row.
 */
async function cancelGoneReportWithin(
  txDb: Database,
  input: { handin: HandinRow; latest: HandinVersionRow; state: string; actorUserId: number; dayPaid: boolean | null; now: Date },
): Promise<void> {
  const { handin, latest, now } = input;
  await insertHandinVersion(txDb, {
    handin, door: "workboard", actorUserId: input.actorUserId, agentKeyId: null,
    telegramMessageRef: null, telegramSenderId: null, totalMills: 0, pages: latest.pages.map((page) => ({ pageLabel: page.pageLabel, amountMills: 0 })),
    lines: [], offPlatform: [], comment: latest.comment, modelComments: latest.modelComments, dayPaid: input.dayPaid, ruleVersion: SALE_RULE.version,
    madeFor: { kind: "decision", decisionId: null, transactionId: null, outcome: input.state === "merged" ? "merged" : "cancelled" },
    reportDate: latest.reportDate ?? handin.reportDate, at: now,
  });
  await reopenDeliveriesOfGone(txDb, { shiftId: handin.shiftId, userId: handin.userId });
}

/** The shares a gone shift's report counted wait again and land in the person's open shift, if any. */
async function reopenDeliveriesOfGone(txDb: Database, input: { shiftId: number; userId: number }): Promise<void> {
  if ((await reopenAppliedDeliveriesOfShift(txDb, input.shiftId)).length === 0) return;
  const catalog = await pageCatalog(txDb);
  await landPendingDeliveries(txDb, { userIds: [input.userId], modelOf: modelOfCatalog(catalog), pageLabelOf: (pageId) => catalog.labelOf.get(pageId) ?? null });
}

/**
 * A shift row cancelled or merged after a hand-in. Merged: the report moves to the shift that remains when that shift
 * has none (`moveToMerged`; until then nothing else happens to it). Otherwise its open candidate is superseded, and then:
 *   - a counted report (a version that counts money, `versionCountsMoney`) is NEVER made to count nothing here: it stays
 *     as it is, back in «Учтён», and waits for the owner (`shift.report.gone_counted`: «Оставить отчёт в силе» or
 *     «Отменить отчёт», `decideGoneReport`); a version the owner kept in force is left alone;
 *   - a report with no version goes back to its draft, one whose version counts nothing stays counted; the person is
 *     told when a hand-in was voided.
 * Each report in its own transaction with its matters (the settlements' lock, the shift FOR SHARE, the report); one that
 * fails is logged and tried again by the next pass. No HTTP: the ledger is asked only by the owner's decision.
 */
export async function settleGoneShifts(app: CheckApp, now: Date): Promise<number> {
  const { db } = app;
  let touched = 0;
  for (const one of await listHandinsOfGoneShifts(db)) {
    try {
      if (one.state === "merged" && one.mergedInto !== null && (await moveToMerged(db, { handinId: one.handinId, from: one.shiftId, to: one.mergedInto }, now))) {
        touched += 1;
        continue;
      }
      const changed = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Database;
        // The settlements' turn, then the shift (it stays gone while this runs), then the report.
        await lockSaleSettlements(txDb);
        const shift = await findShiftState(txDb, one.shiftId, { lock: true });
        if (shift === null || !isGone(shift.state) || (await mergeMovePending(txDb, shift))) return false;
        const handin = await findHandinByShift(txDb, one.shiftId, { lock: true });
        if (handin === null || handin.id !== one.handinId) return false;
        const superseded = await supersedeOpenCandidates(txDb, { handinId: handin.id, at: now });
        const latest = (await listHandinVersions(txDb, handin.id)).at(-1);
        if (latest !== undefined && versionCountsMoney(latest)) {
          // Counted: back in «Учтён» with what it counts (a candidate voided above), nothing written, nothing reopened.
          if (handin.phase !== "counted") await setHandinPhase(txDb, { handinId: handin.id, phase: "counted", at: now });
          if (handin.fixingFrom !== null) await setHandinFixingFrom(txDb, { handinId: handin.id, from: null });
          if (handin.goneKeptVersion === latest.version) return false;
          const overlapSales = await overlapOfGone(txDb, { state: shift.state, handin });
          const opened = await openGoneCounted(txDb, { one, state: shift.state, latest, overlapSales }, now);
          // The person hears once, when the owner's matter opens (never again each minute it waits).
          if (opened === "opened" || opened === "reopened") {
            await openShiftCancelled(txDb, { shiftId: one.shiftId, userId: one.userId, words: shift.state === "merged" ? "merged_waits" : "dropped_waits" }, now);
          }
          return true;
        }
        // Nothing counted: a first hand-in back to its draft; a version that counts nothing stays counted.
        await setHandinPhase(txDb, { handinId: handin.id, phase: latest === undefined ? "draft" : "counted", at: now });
        if (handin.fixingFrom !== null) await setHandinFixingFrom(txDb, { handinId: handin.id, from: null });
        await reopenDeliveriesOfGone(txDb, { shiftId: one.shiftId, userId: one.userId });
        if (superseded > 0) await openShiftCancelled(txDb, { shiftId: one.shiftId, userId: one.userId, words: countsNothingWords(shift.state) }, now);
        return true;
      });
      if (changed) touched += 1;
    } catch (error) {
      app.logger.warn(
        { shiftId: one.shiftId, handinId: one.handinId, err: error instanceof Error ? error.message : String(error) },
        "shift report: settling a gone shift's report failed; the next pass tries again",
      );
    }
  }
  return touched;
}

/**
 * Who waits for a gone shift's report: the realm by the shift's own login, never by its pages alone (a test shift whose
 * page was renamed names no page id) — a test shift's is the test owner's, never the live owner's. Null — a test shift
 * with no test owner to wait for.
 */
async function goneOwnerOf(db: Database, userId: number): Promise<MatterOwner | null> {
  if (!(await isTestUser(db, userId))) return { role: "owner" };
  const testOwner = await findTestOwnerLogin(db);
  return testOwner === null ? null : { userId: testOwner.userId };
}

/** The owner's matter of a counted report whose shift is gone (in the caller's transaction). */
async function openGoneCounted(
  db: Database,
  input: { one: GoneShiftHandin; state: string; latest: HandinVersionRow; overlapSales: number },
  now: Date,
): Promise<string> {
  const { one, latest } = input;
  const owner = await goneOwnerOf(db, one.userId);
  if (owner === null) return "unchanged";
  const shift = await findHandinShift(db, one.shiftId, { keepOwnReport: true });
  const pages = await listMatterPageLabels(db);
  const person = await findHandinPersonOfUser(db, one.userId);
  const name = person?.displayName ?? (await listHandinNames(db, [one.userId])).get(one.userId) ?? "Чаттер";
  const day = latest.reportDate ?? one.reportDate;
  const what = input.state === "merged" ? "слита с другой" : "отменена";
  const opened = await openMatter(db, {
    key: goneCountedKey(one.shiftId), kind: SHIFT_GONE_COUNTED_KIND, source: "server",
    title: `${name}: смена ${dayMonth(day)} ${what}, а её отчёт учтён (${formatUsdFromMills(latest.totalMills)}). Оставить или отменить?`,
    object: { type: "shift", id: String(one.shiftId) },
    pageIds: (shift?.pages ?? []).map((page) => pages.idOf.get(page.pageLabel)).filter((id): id is number => id !== undefined),
    owner, money: true,
    evidence: { shiftId: one.shiftId, state: input.state, version: latest.version, totalMills: latest.totalMills, reportDate: day, overlapSales: input.overlapSales },
    link: `/workboard/report/${one.shiftId}`,
  }, SYSTEM, now);
  return opened.transition;
}

const SHIFT_CANCELLED_TITLES = {
  cancelled: "Смена отменена: её отчёт больше не считается",
  merged_cancelled: "Смена слита с другой: её отчёт больше не считается",
  dropped_waits: "Смена отменена: её отчёт ждёт решения владельца",
  merged_waits: "Смена слита с другой: её отчёт ждёт решения владельца",
} as const;
/** The person's words once the gone shift's report counts nothing. */
const countsNothingWords = (state: string | null) => (state === "merged" ? "merged_cancelled" as const : "cancelled" as const);

/** The person's matter of their shift gone: what became of its report, in their words. */
async function openShiftCancelled(db: Database, input: { shiftId: number; userId: number; words: keyof typeof SHIFT_CANCELLED_TITLES }, now: Date): Promise<void> {
  await openMatter(db, {
    key: shiftCancelledKey(input.shiftId), kind: SHIFT_CANCELLED_KIND, source: "server",
    title: SHIFT_CANCELLED_TITLES[input.words], object: { type: "shift", id: String(input.shiftId) }, pageIds: [],
    owner: { userId: input.userId }, money: false, evidence: { shiftId: input.shiftId }, link: null,
  }, SYSTEM, now);
}

/**
 * The owner's word on a counted report whose shift is gone (`shiftReportGoneDecide`): «Оставить отчёт в силе» (`keep`:
 * the version counts as it is; a merge whose reports count the same sale is refused, 409 `overlap`) or «Отменить отчёт»
 * (`cancel`: the version with nothing, the shares wait again; never on a paid day, 409 `day_paid`). The owner's full
 * cookie session only, a shift of their realm. Bound to the version the board showed (409 `report_changed`); the shift
 * back (409 `shift_restored`); a merge still to move is nobody's word (409 `merge_pending`); a decided version is not
 * decided again (409 `already_decided`). What the stored report already says refuses before the ledger is asked; then
 * the ledger (strict: a ledger that cannot say refuses, 503), for the person stored on the report; then the settlements'
 * lock, the shift FOR SHARE, the report — and everything checked again there, the person and the day the ledger was
 * asked of too. The report becomes «Учтён» (an open candidate voided, no «Правка») and its matters are settled in the
 * same transaction.
 */
export async function decideGoneReport(
  app: CheckApp,
  principal: HumanAuthPrincipal,
  input: { shiftId: number; decision: "keep" | "cancel"; version: number },
  now: Date = new Date(),
): Promise<void> {
  if (!decidesGone(principal)) throw new ForbiddenError("Only the owner decides");
  await requireShiftOfRealm(app, principal, input.shiftId);
  const { db } = app;
  const changedError = () => new ConflictError("Отчёт изменился: посмотрите его ещё раз", { reason: "report_changed" });
  const restoredError = () => new ConflictError("Смена вернулась: её отчёт снова обычный", { reason: "shift_restored" });
  const pendingError = () => new ConflictError("Отчёт переносится в смену, с которой эту слили: решать нечего", { reason: "merge_pending" });
  const decidedError = () => new ConflictError("По этому отчёту уже решено", { reason: "already_decided" });
  const paidError = () => new ConflictError("День уже выплачен: отчёт не отменить", { reason: "day_paid" });

  const shift = await findHandinShift(db, input.shiftId, { keepOwnReport: true });
  if (shift === null || shift.id !== input.shiftId) throw new NotFoundError("No report of a gone shift here");
  if (!isGone(shift.state)) throw restoredError();
  if (await mergeMovePending(db, shift)) throw pendingError();
  const before = await findHandinByShift(db, shift.id);
  const shown = before === null ? undefined : (await listHandinVersions(db, before.id)).at(-1);
  if (before === null || shown === undefined) throw new NotFoundError("No report of a gone shift here");
  if (shown.version !== input.version) throw changedError();
  // What the stored report says already, before the ledger is asked.
  if (before.goneKeptVersion === input.version || !versionCountsMoney(shown)) throw decidedError();
  let dayPaid: boolean | null = null;
  const reportDate = versionReportDate(shown, before);
  if (input.decision === "cancel") {
    if (shown.dayPaid === true) throw paidError();
    // Asked before any lock, strictly: a ledger that cannot say refuses (503); «не известно» (no person, the test team) lets it.
    dayPaid = await ledgerDayPaid(app, { personCode: await reportPersonCode(db, before), reportDate }, { strict: true });
    if (dayPaid === true) throw paidError();
  }
  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await lockSaleSettlements(txDb);
    const state = await findShiftState(txDb, shift.id, { lock: true });
    if (state === null || !isGone(state.state)) throw restoredError();
    if (await mergeMovePending(txDb, state)) throw pendingError();
    const handin = await findHandinByShift(txDb, shift.id, { lock: true });
    const latest = handin === null ? undefined : (await listHandinVersions(txDb, handin.id)).at(-1);
    // The report the ledger was asked of: the same row, version, person and day.
    if (
      handin === null || latest === undefined || handin.id !== before.id || handin.currentVersion !== input.version || latest.version !== input.version
      || handin.personId !== before.personId || handin.reportDate !== before.reportDate || versionReportDate(latest, handin) !== reportDate
    ) {
      throw changedError();
    }
    if (handin.goneKeptVersion === input.version || !versionCountsMoney(latest)) throw decidedError();
    if (input.decision === "cancel" && latest.dayPaid === true) throw paidError();
    // The report is the owner's now: in «Учтён» with what it counts, an open candidate voided, no «Правка» — what the
    // pass would do within the minute, done here so no hand-in of it waits on.
    await supersedeOpenCandidates(txDb, { handinId: handin.id, at: now });
    if (handin.phase !== "counted") await setHandinPhase(txDb, { handinId: handin.id, phase: "counted", at: now });
    if (handin.fixingFrom !== null) await setHandinFixingFrom(txDb, { handinId: handin.id, from: null });
    const actor: MatterActor = { door: "workboard", userId: principal.user.id };
    if (input.decision === "keep") {
      // Two reports counting the same sale would count it twice: the owner cancels one, or moves the sale first.
      if ((await overlapOfGone(txDb, { state: state.state, handin })) > 0) {
        throw new ConflictError("Продажи этого отчёта уже учтены в отчёте смены, с которой её слили: оставить оба нельзя", { reason: "overlap" });
      }
      if (!(await setHandinGoneKeptVersion(txDb, { handinId: handin.id, version: input.version }))) throw changedError();
      await insertHandinEvent(txDb, {
        handinId: handin.id, event: "shift_report.gone_kept", door: "workboard", actorUserId: principal.user.id, agentKeyId: null, onBehalfOfUserId: null,
        changes: { version: input.version, shiftState: state.state }, at: now,
      });
      await closeMatter(txDb, { key: goneCountedKey(shift.id), how: "resolved", writer: "server" }, actor, now);
      await closeMatter(txDb, { key: shiftCancelledKey(shift.id), how: "resolved", writer: "server" }, actor, now);
      return;
    }
    await cancelGoneReportWithin(txDb, { handin, latest, state: state.state, actorUserId: principal.user.id, dayPaid, now });
    await insertHandinEvent(txDb, {
      handinId: handin.id, event: "shift_report.gone_cancelled", door: "workboard", actorUserId: principal.user.id, agentKeyId: null, onBehalfOfUserId: null,
      changes: { version: input.version, shiftState: state.state, dayPaid }, at: now,
    });
    await closeMatter(txDb, { key: goneCountedKey(shift.id), how: "resolved", writer: "server" }, actor, now);
    await openShiftCancelled(txDb, { shiftId: shift.id, userId: handin.userId, words: countsNothingWords(state.state) }, now);
  });
}

/**
 * The gone shifts' matters made what they are: the owner's `gone_counted` closes when the shift came back (`cause_gone`)
 * or the report was decided (kept in force, or counts nothing now: `resolved`); the person's «смена отменена» closes when
 * the shift came back, at once when the owner kept the report in force, else a week after its last words (opened or
 * changed) once nothing of that shift waits for the owner; its words follow the report (counting nothing now: said so).
 */
export async function syncGoneMatters(app: CheckApp, now: Date): Promise<number> {
  const { db } = app;
  let touched = 0;
  const open = await listOpenMattersOfKinds(db, [SHIFT_GONE_COUNTED_KIND, SHIFT_CANCELLED_KIND]);
  const waiting = new Set<number>();
  const close = async (key: string, how: "resolved" | "cause_gone") => {
    const closed = await closeMatter(db, { key, how, writer: "server" }, SYSTEM, now);
    if (closed.transition === "closed") touched += 1;
  };
  const shiftOf = (matter: (typeof open)[number], kind: string) => Number(matter.object?.id ?? matter.key.slice(kind.length + 1));
  for (const matter of open.filter((one) => one.kind === SHIFT_GONE_COUNTED_KIND)) {
    const shiftId = shiftOf(matter, SHIFT_GONE_COUNTED_KIND);
    if (!Number.isSafeInteger(shiftId)) continue;
    const state = await findShiftState(db, shiftId);
    if (state !== null && !isGone(state.state)) {
      await close(matter.key, "cause_gone");
      continue;
    }
    const handin = await findHandinByShift(db, shiftId);
    const latest = handin === null ? undefined : (await listHandinVersions(db, handin.id)).at(-1);
    if (handin === null || latest === undefined || handin.goneKeptVersion === latest.version || !versionCountsMoney(latest)) {
      await close(matter.key, "resolved");
      continue;
    }
    waiting.add(shiftId);
  }
  for (const matter of open.filter((one) => one.kind === SHIFT_CANCELLED_KIND)) {
    const shiftId = shiftOf(matter, SHIFT_CANCELLED_KIND);
    if (!Number.isSafeInteger(shiftId)) continue;
    const state = await findShiftState(db, shiftId);
    if (state !== null && !isGone(state.state)) {
      await close(matter.key, "cause_gone");
      continue;
    }
    if (waiting.has(shiftId)) continue;
    const handin = await findHandinByShift(db, shiftId);
    const latest = handin === null ? undefined : (await listHandinVersions(db, handin.id)).at(-1);
    if (handin !== null && latest !== undefined) {
      // Kept in force: nothing became of the report, nothing to tell.
      if (handin.goneKeptVersion === latest.version) {
        await close(matter.key, "resolved");
        continue;
      }
      // Counts nothing now: said so (a new week from these words).
      const words = countsNothingWords(state?.state ?? null);
      if (!versionCountsMoney(latest) && matter.title !== SHIFT_CANCELLED_TITLES[words]) {
        await openShiftCancelled(db, { shiftId, userId: handin.userId, words }, now);
        touched += 1;
        continue;
      }
    }
    const since = Math.max(matter.openedAt.getTime(), matter.updatedAt.getTime());
    if (now.getTime() - since >= SHIFT_CANCELLED_KEEPS_MS) await close(matter.key, "resolved");
  }
  return touched;
}

/**
 * A report read on a gone shift's board (read-only): what the owner decides on it. Only the owner's full session decides,
 * and only its read asks the ledger whether the day is paid (not strictly: a ledger away is «не известно»), for the
 * person stored on the report; anyone else reads that it waits. A merge still to move (`moving`) is nobody's word.
 * Null — the shift is there, or its report has no version.
 */
export async function goneReportView(
  app: CheckApp,
  input: { actor: HandinActor; subject: Subject; handin: HandinRow | null; latest: HandinVersionRow | null },
): Promise<ShiftReportGone | null> {
  const { shift } = input.subject;
  const { handin, latest } = input;
  if ((shift.state !== "dropped" && shift.state !== "merged") || handin === null || latest === null) return null;
  const counts = versionCountsMoney(latest);
  const kept = handin.goneKeptVersion === latest.version;
  const base = { state: shift.state, version: latest.version, counts, kept };
  // Moving only while the pass will move it (`goneHandinSettles`: what it selects): a merged report it never touches
  // (counting nothing, in «Учтён») is not «переносится».
  if (await mergeMovePending(app.db, shift)) {
    return { ...base, canDecide: false, overlapSales: 0, dayPaid: null, ...(goneHandinSettles(handin, latest) ? { moving: true } : {}) };
  }
  if (!actorDecidesGone(input.actor)) return { ...base, canDecide: false, overlapSales: 0, dayPaid: null };
  const overlapSales = await overlapOfGone(app.db, { state: shift.state, handin });
  const dayPaid = latest.dayPaid === true ? true
    : counts && !kept ? await ledgerDayPaid(app, { personCode: await reportPersonCode(app.db, handin), reportDate: versionReportDate(latest, handin) })
      : null;
  return { ...base, canDecide: true, overlapSales, dayPaid };
}

/**
 * «Проверка» → «Подтвердите» when it is due: Hub's check done and the expected reviewer answered (or none was recorded
 * at hand-in), or the 10 minutes since the hand-in are up (`checkLetsConfirm`). The moment it is due, not at the next
 * pass: a read of the board and «Подтверждаю» call it, so «Генгар молчит 10 минут. Можно подтвердить» is true when the
 * board says it. Its own transaction, the report locked; true — moved.
 */
export async function moveWhenDue(db: Database, input: { shiftId: number }, now: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    // A gone shift's report (dropped or merged) waits for the owner as it stands: never moved on (the shift, then the report).
    const shift = await findShiftState(txDb, input.shiftId, { lock: true });
    if (shift === null || isGone(shift.state)) return false;
    const locked = await findHandinByShift(txDb, input.shiftId, { lock: true });
    if (locked === null || phaseOf(locked) !== "checking") return false;
    const candidate = (await listHandinCandidates(txDb, locked.id)).filter((row) => row.supersededAt === null).at(-1);
    if (candidate === undefined) return false;
    const gengarPending = candidate.gengarAnsweredAt === null && candidate.expectedReviewerPersonId !== null;
    if (!checkLetsConfirm({ handedInAt: candidate.madeAt, now, hubPending: hubPending(candidate), gengarPending })) return false;
    return setHandinPhase(txDb, { handinId: locked.id, phase: "confirm", at: now, from: ["checking"] });
  });
}
