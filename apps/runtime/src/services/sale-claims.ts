import type {
  AgentSaleClaimsResponse,
  OffPlatformPendingResponse,
  SaleClaim,
  SaleDecisionsUnlinkedResponse,
  SaleDisputeResponse,
  SaleNobodyResponse,
  ShiftReportClaim,
  ShiftReportLineFacts,
} from "@agency_hub_core/contracts";
import { personNameForms, SALE_NOBODY_KEEP_MAX } from "@agency_hub_core/contracts";
import { formatUsdFromMills, moscowDayOfMs as moscowDay } from "@agency_hub_core/shared";
import {
  listHandinMarks,
  listOpenPotOffers,
  setHandinMark,
  bindSaleDelivery,
  cancelSaleDecision,
  clearSaleClaimsArbiter,
  closeMatter,
  countLateSales,
  decideOffPlatform,
  findHandinById,
  findHandinByShift,
  findHandinPersonBy,
  findHandinPersonOfUser,
  findHandinShift,
  findLatestHandinShift,
  findOffPlatformWithReport,
  findSaleClaim,
  insertHandinEvent,
  insertHandinVersion,
  insertSaleClaim,
  insertSaleDecision,
  isTestPage,
  linkSaleDecision,
  listActiveSaleDecisions,
  listCurrentHandinVersions,
  listCurrentReportsOfSales,
  listCurrentReportsSince,
  listHandinNames,
  listHandinProposals,
  listHandinPeopleOfUsers,
  listHandinSalesByIds,
  listMatterPageLabels,
  listOpenMattersOfKinds,
  listOpenUnownedSales,
  listPendingOffPlatform,
  listPersonLoginRows,
  listPersonRows,
  listPersonWorkingPageRows,
  listSaleCandidates,
  listSaleClaims,
  listSaleDecisions,
  listSaleDeliveries,
  listStuckDeliveries,
  listTakeNoticeFacts,
  scheduleSaleDeliveries,
  setDeliveryOwnerSince,
  updateReportDeliveries,
  lockSaleHomeRefreshDay,
  lockSaleSettlements,
  openMatter,
  reopenSaleClaim,
  supersedeSaleDecision,
  updateSaleClaim,
  type CurrentReport,
  type Database,
  type HandinDoor,
  type HandinSaleRow,
  type HandinVersionLine,
  type HandinVersionMadeFor,
  type MatterActor,
  type MatterOwner,
  type SaleClaimRow,
  type SaleDecisionInsert,
  type SaleDecisionRow,
  type TeamFacts,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { isNarrowPrincipal, recordOwnerWrite, type HumanAuthPrincipal, type OperatorContext } from "./auth.ts";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, ServiceUnavailableError } from "./errors.ts";
import { potMarkerNamed, recheckPotDecisionTarget, validatePotDecisionTarget } from "./pots.ts";
import { refreshSaleHomesForDay, ruleHomeWithoutDecision } from "./sale-homes.ts";
import { TAKE_NOTICE_MS, inTakeNoticeWindow, isTake, takeReducedShare, takeSettles } from "./shift-report-phases.ts";
import {
  claimStands,
  standsWithoutReport,
  claimTitle,
  deriveClaims,
  disputeAnswersOf,
  disputeSidesOf,
  disputeTitle,
  offPlatformTitle,
  reportSums,
  settledShareOf,
  settledVersion,
  shareAfter,
  type DerivedClaim,
  type OwnerOutcome,
  type ReportView,
  type SoloPageSuggestion,
} from "./sale-claim-rules.ts";
import { POT_OBSHAK, SALE_RULE, SALE_HOME_REASON_TEXT, splitShares, validateShares, type SaleHomeReason } from "./sale-rule.ts";
import { draftHoldersOf, keepHoldersInDraft, landPendingDeliveries, modelOfCatalog } from "./sale-landing.ts";
import { saleFinalized } from "./sale-moves.ts";
import { arbiterHolds, arbiterUntilFor, inArbiter, moscowClock, saleArbiterMinutesNow } from "./sale-arbiter.ts";
import { soloPageSuggestions } from "./page-workers.ts";
import { realmOf, testUserIds } from "./sandbox/realm.ts";
import { deciderOf, modelOfPageId, personOfLogin, personsOfLogins, teamFactsFor, type Decider } from "./teams.ts";
import { dayWords } from "./shift-handin-rules.ts";
import { POT_OFFER_KIND } from "./shift-handin-check.ts";
import { SHIFT_REPORT_AFTER_PAID_KIND, draftLineOfSale, heldSalesOf, ledgerDayPaid, pageCatalog, saleLineFacts, type HandinActor } from "./shift-report-draft.ts";

/**
 * Заявки и договорённости (ecosystem plan 2026-11-12, package G): what people
 * say about a sale reaches the other side and, when they do not agree, the
 * owner. One service for every door.
 *
 * A take (owner, 2026-11-21): a person's «Моя» / «Пополам с …» on a sale the
 * rule gives a colleague who hands shifts in by the board counts AT ONCE — the
 * claim is settled for them as an agreement is (`silence_at`: by their word
 * alone), every handed-in report of the two that holds the sale gets its new
 * version, and the colleague is TOLD, not asked: a notice «Макс записывает себе:
 * PPV, фан, $52.00, 19 нояб.» (`sale.claim`) that opens their board at that
 * line, open a week. «Понятно» closes it; «Не согласен» (no deadline) takes
 * the sale to the decider and back to the rule's holder until the decision; the
 * taker's «Отменить» gives it back. One take per sale: a word on a sale someone
 * else already took, disputed or had decided is the decider's.
 *
 * The pass (`runSaleClaims`, after each shift-rows pass and after a hand-in):
 *  - reads the newest version of every report handed in in the last 14 days
 *    and the claims they make (sale-claim-rules.ts `deriveClaims`): a new one
 *    between two chatters is a take, settled at once like the board's; nobody
 *    to ask (or the other side not handing shifts in in Hub), the pot's, a sale
 *    counted for more than its net — the owner's at once. A «моё» on a nobody's
 *    sale no other report holds is no claim at all: it counts plainly, the
 *    person's word (owner, 2026-11-26);
 *  - a claim whose report no longer counts the sale is withdrawn (and made
 *    again, in the same row, when the report makes it again);
 *  - the owner's matters: ONE per disputed sale, one per report with «мимо
 *    площадки» waiting, one of the decisions carried over from the ledger that
 *    wait to be tied to a sale; the side's notices. The sales nobody claimed
 *    wait for no one (owner, 2026-11-26): the old weekly line of them
 *    (`sale.nobody_week`) is only closed.
 * The owner's answer — first, second, halves, nobody — is a decision the rule
 * takes before itself (sale-rule.ts). Every handed-in report that counts the
 * sale then gets a new version made by the system with what the settlement
 * gives (the ledger's feed serves it; the ledger supersedes), and the sale's
 * home is computed again. The people's words never move a home by themselves:
 * agreeing statements do, and the owner's decision does. Database only, and
 * the ledger's payouts read for a new version's day.
 */

type ClaimsApp = Pick<AppContext, "db" | "config" | "logger">;

export const SALE_CLAIM_KIND = "sale.claim";
export const SALE_DISPUTE_KIND = "sale.dispute";
export const SALE_NOBODY_WEEK_KIND = "sale.nobody_week";
export const OFF_PLATFORM_PENDING_KIND = "off_platform.pending";
export const SALE_DECISIONS_UNLINKED_KIND = "sale.decisions.unlinked";
export const SALE_DELIVERY_DECLINED_KIND = "sale.delivery_declined";
/** A share that never landed: its person left, it waited over a week, or a sale after the hand-in no draft took (0452). */
export const SALE_DELIVERY_STUCK_KIND = "sale.delivery_stuck";
/** How long a share may wait for its person's shift before the owner lands it by hand. */
const STUCK_AFTER_MS = 7 * 86_400_000;
/** How far back a report's sales after the hand-in are looked at for the owner (older ones are long settled by hand). */
const LATE_LOOKBACK_MS = 21 * 86_400_000;

export const saleDeliveryDeclinedKey = (decisionId: number, recipientUserId: number) =>
  `${SALE_DELIVERY_DECLINED_KIND}:${decisionId}:${recipientUserId}`;

/** Closes any open owner matters raised when a recipient declined an «Отдать» delivery for the given decision(s). */
export async function closeDeclinedDeliveryMatters(db: Database, decisionIds: readonly number[], now: Date): Promise<void> {
  const unique = [...new Set(decisionIds)];
  if (unique.length === 0) return;
  const prefixes = unique.map((id) => `${SALE_DELIVERY_DECLINED_KIND}:${id}:`);
  for (const matter of await listOpenMattersOfKinds(db, [SALE_DELIVERY_DECLINED_KIND])) {
    if (!prefixes.some((prefix) => matter.key.startsWith(prefix))) continue;
    await closeMatter(db, { key: matter.key, how: "resolved", writer: "server" }, SYSTEM, now);
  }
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** How far back the pass reads reports: older claims keep their state. */
const LOOKBACK_DAYS = 14;
const SYSTEM: MatterActor = { door: "system" };
const OPEN_STATES = ["asked", "agreed", "owner"] as const;

const money = (mills: number) => formatUsdFromMills(mills);

function viewOf(report: CurrentReport): ReportView {
  return {
    handinId: report.handinId, shiftId: report.shiftId, userId: report.userId, version: report.version,
    submittedAt: report.submittedAt.getTime(), lines: report.lines,
  };
}

const claimKey = (handinId: number | null, transactionId: number | null, sideUserId: number | null) => `${handinId ?? 0}:${transactionId ?? 0}:${sideUserId ?? 0}`;

// ── The pass ─────────────────────────────────────────────────────────────────

export interface SaleClaimsTally {
  claims: number;
  opened: number;
  withdrawn: number;
  escalated: number;
  /** Takes settled for the one who said it (at once, a colleague told). */
  settled: number;
  matters: number;
}

/** The side's shift a claim's answer is given on: the side's report holding it, else their shift holding it by the rule, else their latest. */
async function sideShiftOf(db: Database, claim: DerivedClaim, sale: HandinSaleRow | undefined): Promise<number | null> {
  if (claim.sideShiftId !== null) return claim.sideShiftId;
  if (claim.sideUserId === null) return null;
  const share = sale?.home?.shares.find((one) => one.userId === claim.sideUserId && one.shiftId !== null);
  if (share?.shiftId) return share.shiftId;
  const person = await findHandinPersonOfUser(db, claim.sideUserId);
  const latest = await findLatestHandinShift(db, { userIds: person?.userIds ?? [claim.sideUserId], before: new Date(claim.claimedAt) });
  return latest?.id ?? null;
}

export async function runSaleClaims(app: Pick<AppContext, "db" | "config" | "logger">, now: Date = new Date()): Promise<SaleClaimsTally> {
  const { db } = app;
  const tally: SaleClaimsTally = { claims: 0, opened: 0, withdrawn: 0, escalated: 0, settled: 0, matters: 0 };
  const since = moscowDay(now.getTime() - LOOKBACK_DAYS * DAY_MS);
  const recent = await listCurrentReportsSince(db, { since });
  const derived = deriveClaims(recent.map(viewOf));
  tally.claims = derived.length;

  // New claims: a take of a colleague's sale (written `asked`, settled at once below), or the owner's at once.
  const derivedSales = [...new Set(derived.map((one) => one.transactionId))];
  const knownList = await listSaleClaims(db, { transactionIds: derivedSales });
  const known = new Map(knownList.map((claim) => [claimKey(claim.claimantHandinId, claim.transactionId, claim.sideUserId), claim]));
  const sales = new Map((await listHandinSalesByIds(db, derivedSales)).map((sale) => [sale.transactionId, sale]));
  const people = await listHandinPeopleOfUsers(db, [...new Set(derived.flatMap((one) => (one.sideUserId === null ? [] : [one.sideUserId])))]);
  for (const claim of derived) {
    const existing = known.get(claimKey(claim.claimantHandinId, claim.transactionId, claim.sideUserId));
    if (existing !== undefined && existing.state !== "withdrawn") {
      if (existing.claimantVersion !== claim.claimantVersion && OPEN_STATES.includes(existing.state as typeof OPEN_STATES[number])) {
        await updateSaleClaim(db, existing.id, { claimantVersion: claim.claimantVersion, claimantNote: claim.note }, now, { ifState: existing.state });
      }
      continue;
    }
    // If a home later flips to `nobody` (producing sideUserId=null), never open a duplicate no-side claim while the same
    // report already has a live/disputed claim on this sale against a side.
    if (claim.sideUserId === null && knownList.some((other) => other.claimantHandinId === claim.claimantHandinId
      && other.transactionId === claim.transactionId && other.state !== "withdrawn")) {
      continue;
    }
    const sale = sales.get(claim.transactionId);
    const side = claim.sideUserId === null ? null : people.get(claim.sideUserId) ?? null;
    // A take settles between two chatters only when the side hands shifts in by the board too: a person who posts the old
    // way is paid by a post Gengar writes from decisions, never agreements (arena round 3) — so anyone else, and nobody
    // to ask, is the decider's at once (`no_side`).
    // A sale of the pot is the owner's alone («по общаку решаю я»): never taken from a colleague.
    // The home as stored, else as the claimant's version has it (the hourly job may not have stored one yet): a pot's
    // sale, or one whose home nobody knows, is the decider's — never asked of a colleague.
    const home = sale?.home?.home ?? claim.home;
    const askable = claim.kind === "claim" && side !== null && side.submitsShiftSince !== null && side.state !== "left"
      && home !== null && home !== "pot" && home !== "unknown";
    const why = claim.kind === "double" ? "double" as const : askable ? null : "no_side" as const;
    const asked = { state: why === null ? "asked" as const : "owner" as const, escalatedAt: why === null ? null : now, escalatedWhy: why };
    const said = {
      pageId: sale?.pageId ?? null,
      kind: claim.kind,
      claimantVersion: claim.claimantVersion,
      statement: claim.statement,
      shareWithUserId: claim.shareWithUserId,
      claimantNote: claim.note,
      claimedAt: new Date(claim.claimedAt),
      sideShiftId: await sideShiftOf(db, claim, sale),
    };
    await db.transaction(async (tx) => {
      const locked = tx as unknown as Database;
      await lockSaleSettlements(locked);
      if (await saleFinalized(locked, claim.transactionId)) return;
      if (existing !== undefined) {
        // Withdrawn — its report had stopped counting the sale — and made again: there is one row per report, sale and
        // side, so the same row is the claim again, asked as a new one is (`reopenSaleClaim`). Not a word the side already
        // said «Не согласен» to: taken back and said again it is no new take but the same dispute, the decider's at once
        // with their answer kept — never «wrote it, disputed, wrote it again».
        const again = why === null && existing.answer === "disagree"
          ? { state: "owner" as const, escalatedAt: now, escalatedWhy: "disagree" as const, keepAnswer: true }
          : asked;
        if (await reopenSaleClaim(locked, existing.id, { ...said, pageId: said.pageId ?? existing.pageId, ...again }, now)) tally.opened += 1;
        return;
      }
      const inserted = await insertSaleClaim(locked, {
        ...said,
        transactionId: claim.transactionId,
        claimantUserId: claim.claimantUserId,
        claimantHandinId: claim.claimantHandinId,
        sideUserId: claim.sideUserId,
        ...asked,
      }, now);
      if (inserted !== null) tally.opened += 1;
    });
  }

  // The open claims: withdrawn when the report no longer counts the sale, a take settled at once. The pass is outside
  // the settlements' turn: each write goes through only while the claim is in the state read here, so an answer or a
  // decision committed since is never written over — and only what was really changed is counted.
  const open = await listSaleClaims(db, { states: [...OPEN_STATES], kinds: ["claim", "double"] });
  const openSales = [...new Set(open.flatMap((claim) => (claim.transactionId === null ? [] : [claim.transactionId])))];
  const holding = (await listCurrentReportsOfSales(db, openSales)).map(viewOf);
  // The pot's: as stored, or as any report holding the sale has it (no home stored yet).
  const potSales = new Set([
    ...(await listHandinSalesByIds(db, openSales)).filter((sale) => sale.home?.home === "pot").map((sale) => sale.transactionId),
    ...holding.flatMap((report) => report.lines.filter((line) => line.rule.home === "pot").map((line) => line.transactionId!)),
  ]);
  // The reports a question from the draft was asked in: their phase now (a report in «Правка» still says what its draft says).
  const askedIn = new Map<number, string>();
  for (const handinId of new Set(open.flatMap((claim) => (claim.origin === "draft" && claim.claimantHandinId !== null ? [claim.claimantHandinId] : [])))) {
    const handin = await findHandinById(db, handinId);
    if (handin !== null) askedIn.set(handinId, handin.phase);
  }
  for (const claim of open) {
    // A dispute of the board («Спор» on a move, origin `move`) or an appeal names no report of the claimant: no line holds
    // it up or takes it back, it waits for the decider (the sale game, 0452). Never withdrawn here.
    if (standsWithoutReport(claim)) continue;
    // A question asked from the draft (the board, 0412) stands while the person's draft says it: while their report is
    // edited, checked or waits for «Подтверждаю» (its draft and newest candidate say it), or its counted version carries
    // the word; until «Отменить» or a version that no longer says it. A question asked from «Правка» of a counted report
    // is judged by that, never by the version counted before it (review round 2, N4).
    // A sale given to a colleague without the board (no word on the version that claims it) stands until it is decided or
    // the word is taken back.
    const ownLine = holding.find((report) => report.handinId === claim.claimantHandinId)?.lines.find((line) => line.transactionId === claim.transactionId);
    const phase = claim.claimantHandinId === null ? undefined : askedIn.get(claim.claimantHandinId);
    const draftAsk = claim.origin === "draft" && (claim.statement === null || ownLine === undefined
      || phase === "fixing" || phase === "checking" || phase === "confirm" || ownLine.statement === claim.statement);
    if (!draftAsk && !claimStands(claim, holding)) {
      if (await updateSaleClaim(db, claim.id, { state: "withdrawn", closedAt: now }, now, { ifState: claim.state })) tally.withdrawn += 1;
      continue;
    }
    // Asked of a colleague, and the sale is the pot's (it became so after the question): the owner's now, as a claim with
    // nobody to ask is.
    if (claim.kind === "claim" && claim.state === "asked" && claim.transactionId !== null && potSales.has(claim.transactionId)) {
      if (await updateSaleClaim(db, claim.id, { state: "owner", escalatedAt: now, escalatedWhy: "no_side" }, now, { ifState: "asked" })) tally.escalated += 1;
      continue;
    }
    // A take settles at once for the one who said it (owner, 2026-11-21): the sale counts for them; the side is told and
    // may still dispute. A question with nobody to ask is the decider's and never settles so.
    if (takeSettles(claim)) {
      const outcome = await settleTake(app, claim, now);
      if (outcome === "settled") tally.settled += 1;
      else if (outcome === "decider") tally.escalated += 1;
    }
  }

  tally.matters = await syncClaimMatters(app, now);
  tally.matters += await syncOffPlatformMatters(app, now);
  tally.matters += await syncNobodyWeek(app, now);
  tally.matters += await syncUnlinkedDecisions(app, now);
  tally.matters += await syncUnlandedShares(app, now);
  if (tally.opened + tally.withdrawn + tally.escalated + tally.settled > 0) app.logger.info(tally, "sale claims");
  return tally;
}

/** The cards of Gengar the claimants said «Не согласен» to on the sale: what the card wanted and why. */
async function declinedCardsOf(db: Database, claims: readonly SaleClaimRow[]): Promise<Array<{ proposalId: number; to: string; toUserId: number | null; why: string }>> {
  const out: Array<{ proposalId: number; to: string; toUserId: number | null; why: string }> = [];
  for (const handinId of new Set(claims.flatMap((claim) => (claim.claimantHandinId === null ? [] : [claim.claimantHandinId])))) {
    for (const card of await listHandinProposals(db, handinId)) {
      if (card.kind !== "owner_change" || card.state !== "declined" || !claims.some((claim) => claim.transactionId === card.transactionId)) continue;
      out.push({ proposalId: card.id, to: card.toWord ?? "", toUserId: card.toUserId, why: card.why });
    }
  }
  return out;
}

/** «/workboard/report/<id>?sale=<id>»: the side's board at the row. */
const sideLink = (claim: Pick<SaleClaimRow, "sideShiftId" | "transactionId">) =>
  (claim.sideShiftId === null ? null : `/workboard/report/${claim.sideShiftId}${claim.transactionId === null ? "" : `?sale=${claim.transactionId}`}`);

const disputeKey = (claim: Pick<SaleClaimRow, "transactionId" | "id">) => (claim.transactionId === null ? `${SALE_DISPUTE_KIND}:q${claim.id}` : `${SALE_DISPUTE_KIND}:${claim.transactionId}`);

/** Only an unanswered loss needs the side's attention. The settlement and the right to object are independent. */
export async function openTakeNotices(db: Database, claims: readonly SaleClaimRow[], now: Date): Promise<SaleClaimRow[]> {
  const pending = claims.filter((claim) => inTakeNoticeWindow(claim, now));
  const facts = await listTakeNoticeFacts(db, pending.map((claim) => claim.id));
  return pending.filter((claim) => {
    const impact = facts.get(claim.id);
    return impact !== undefined && takeReducedShare(claim, impact);
  });
}

export async function listOpenTakeNotices(
  db: Database, now: Date,
  scope: Pick<Parameters<typeof listSaleClaims>[1], "sideUserIds" | "involvingUserIds" | "transactionIds"> = {},
): Promise<SaleClaimRow[]> {
  const claims = await listSaleClaims(db, { ...scope, states: ["agreed"], kinds: ["claim"], silenceSince: new Date(now.getTime() - TAKE_NOTICE_MS), limit: null });
  return openTakeNotices(db, claims, now);
}

/**
 * The side's notice of each loss while it is open (unanswered, a week), the owner's ONE per sale
 * while any claim of it is his; everything else closes. A dispute on Gengar's line (`inArbiter`: the setting on, its
 * deadline ahead) is no matter of the decider's yet: it is his once the deadline passes or the setting is 0 — and then
 * for good (`arbiter_until` cleared: a setting turned on again never hides it).
 */
async function syncClaimMatters(app: Pick<AppContext, "db" | "config" | "logger">, now: Date): Promise<number> {
  const { db } = app;
  const arbiterMinutes = await saleArbiterMinutesNow(app);
  await clearSaleClaimsArbiter(db, { before: arbiterMinutes > 0 ? now : null, at: now });
  const claims = [
    ...await listSaleClaims(db, { states: ["owner"] }),
    ...await listOpenTakeNotices(db, now),
  ];
  const sales = new Map((await listHandinSalesByIds(db, [...new Set(claims.flatMap((claim) => (claim.transactionId === null ? [] : [claim.transactionId])))]))
    .map((sale) => [sale.transactionId, sale]));
  const names = await listHandinNames(db, claims.flatMap((claim) => [claim.claimantUserId, claim.sideUserId].filter((id): id is number => id !== null)));
  const pages = await listMatterPageLabels(db);
  const teams = await teamFactsFor(app);
  let touched = 0;
  // A sale Gengar does not hold as a whole any more (`arbiterHolds`: a question asked of someone since it went to him):
  // the decider's now, and for good — its line cleared, so it never hangs between the two.
  const onLine = claims.filter((claim) => claim.state === "owner" && claim.transactionId !== null && inArbiter(claim, arbiterMinutes, now));
  const offLine = new Set<number>();
  if (onLine.length > 0) {
    const open = await listSaleClaims(db, { transactionIds: [...new Set(onLine.map((claim) => claim.transactionId!))], states: ["asked", "owner"], limit: null });
    for (const claim of onLine) {
      if (arbiterHolds(open.filter((one) => one.transactionId === claim.transactionId), arbiterMinutes, now)) continue;
      if (await updateSaleClaim(db, claim.id, { arbiterUntil: null }, now, { ifState: "owner" })) offLine.add(claim.id);
    }
  }
  const wantSide = new Set<string>();
  const wantOwner = new Map<string, SaleClaimRow[]>();
  for (const claim of claims) {
    // The side is told of a take, never asked (a question the agent asked the chatters is theirs to settle in their
    // chat: no matter of the side).
    if (claim.state === "agreed" && claim.sideUserId !== null) {
      const key = `${SALE_CLAIM_KIND}:${claim.id}`;
      wantSide.add(key);
      const sale = claim.transactionId === null ? undefined : sales.get(claim.transactionId);
      const opened = await openMatter(db, {
        key,
        kind: SALE_CLAIM_KIND,
        source: "server",
        title: claimTitle({
          claimant: names.get(claim.claimantUserId ?? -1) ?? "Коллега",
          statement: claim.statement ?? "mine",
          kind: sale?.kind ?? "",
          fan: sale ? fanName(sale.fan) : null,
          netMills: sale?.netMills ?? 0,
          day: moscowDay((sale?.occurredAt ?? claim.claimedAt).getTime()),
        }),
        object: { type: "sale_claim", id: String(claim.id) },
        pageIds: claim.pageId === null ? [] : [claim.pageId],
        owner: { userId: claim.sideUserId },
        money: false,
        evidence: {
          claimId: claim.id, transactionId: claim.transactionId, statement: claim.statement, note: claim.claimantNote,
          saidAt: claim.claimedAt.toISOString(), takenAt: claim.silenceAt?.toISOString() ?? null,
        },
        link: sideLink(claim),
      }, SYSTEM, now);
      if (opened.transition !== "unchanged") touched += 1;
    }
    if (claim.state === "owner" && (!inArbiter(claim, arbiterMinutes, now) || offLine.has(claim.id))) {
      const key = disputeKey(claim);
      wantOwner.set(key, [...(wantOwner.get(key) ?? []), claim]);
    }
  }
  for (const [key, list] of wantOwner) {
    const first = list[0]!;
    const sale = first.transactionId === null ? undefined : sales.get(first.transactionId);
    const who = [...new Set(list.flatMap((claim) => [claim.claimantUserId, claim.sideUserId].filter((id): id is number => id !== null)))]
      .map((id) => names.get(id) ?? `#${id}`);
    const label = sale?.pageLabel ?? (typeof first.ledgerRef?.pageLabel === "string" ? first.ledgerRef.pageLabel : null);
    const opened = await openMatter(db, {
      key,
      kind: SALE_DISPUTE_KIND,
      source: "server",
      // A dispute's title names the page, the amount, the day and the people — never a fan (review R2b-3c); a question
      // says it is one, and one asked of the chatters that nobody answered says so and since when (review R2b-6).
      title: list.every((claim) => claim.kind === "imported" || claim.kind === "question")
        ? questionTitle({
          list, pageLabel: label, ref: first.ledgerRef ?? {}, sale,
          names: who.length > 0 ? who : first.whoText === null ? [] : [first.whoText],
        })
        : sale
          ? disputeTitle({
            names: who, kind: sale.kind, netMills: sale.netMills, day: moscowDay(sale.occurredAt.getTime()), appeal: list.some((claim) => claim.escalatedWhy === "appeal"),
          })
          : questionTitle({ list, pageLabel: label, ref: first.ledgerRef ?? {}, sale, names: who.length > 0 ? who : first.whoText === null ? [] : [first.whoText] }),
      object: first.transactionId === null ? { type: "sale_claim", id: String(first.id) } : { type: "transaction", id: String(first.transactionId) },
      pageIds: label === null ? [] : [pages.idOf.get(label)].filter((id): id is number => id !== undefined),
      // Who decides is `deciderOf` (services/teams.ts): the lead of the sale's model, the owner when the team has none,
      // when the lead is a side, and for the pot's and the ledger's questions. A lead's dispute carries no money of
      // people (the sale's amount is the team's, as on «Смены»); the owner's stays his alone as before.
      ...disputeOwnerOf(teams, list, label === null ? null : pages.idOf.get(label) ?? null, sale?.home?.home === "pot"),
      evidence: {
        transactionId: first.transactionId, claimIds: list.map((claim) => claim.id), netMills: sale?.netMills ?? null,
        why: [...new Set(list.map((claim) => claim.escalatedWhy))], saidAt: list.map((claim) => claim.claimedAt.toISOString()).sort()[0],
        // The people's own lines of why, and a card of Gengar one of them said «Не согласен» to.
        notes: list.flatMap((claim) => (claim.claimantNote === null ? [] : [claim.claimantNote])),
        cards: await declinedCardsOf(db, list),
      },
      link: first.transactionId === null ? `/workboard/waiting?claim=${first.id}#questions` : `/workboard/waiting?dispute=${first.transactionId}#questions`,
    }, SYSTEM, now);
    if (opened.transition !== "unchanged") touched += 1;
  }
  for (const matter of await listOpenMattersOfKinds(db, [SALE_CLAIM_KIND, SALE_DISPUTE_KIND])) {
    const wanted = matter.kind === SALE_CLAIM_KIND ? wantSide.has(matter.key) : wantOwner.has(matter.key);
    if (wanted) continue;
    const closed = await closeMatter(db, { key: matter.key, how: "resolved", writer: "server" }, SYSTEM, now);
    if (closed.transition === "closed") touched += 1;
  }
  return touched;
}

/**
 * «Ждут вас» read (the list of matters too): a dispute whose time on Gengar's line is over (its deadline passed, or the
 * setting is 0) is the decider's for good (`arbiter_until` cleared) and, when he has no matter of it yet, gets it now,
 * not at the next claims' pass. Nothing to do — one read and nothing written.
 */
export async function surfaceDueSaleDisputes(app: Pick<AppContext, "db" | "config" | "logger">, now: Date = new Date()): Promise<number> {
  const minutes = await saleArbiterMinutesNow(app);
  const due = (await listSaleClaims(app.db, { states: ["owner"], withArbiter: true, limit: null })).filter((claim) => !inArbiter(claim, minutes, now));
  if (due.length === 0) return 0;
  await clearSaleClaimsArbiter(app.db, { before: minutes > 0 ? now : null, at: now });
  const open = new Set((await listOpenMattersOfKinds(app.db, [SALE_DISPUTE_KIND])).map((matter) => matter.key));
  if (due.every((claim) => open.has(disputeKey(claim)))) return 0;
  return syncClaimMatters(app, now);
}

/**
 * The owner's matter of a question, never naming the fan: «Вопрос чаттерам без ответа с 5 нояб.: mia-1, $16.00,
 * 11 нояб., Аня и Боря» (asked of the chatters, nobody answered), else «Вопрос «чья продажа» из ledger: …» — the page,
 * the amount, the sale's day, the people.
 */
function questionTitle(input: {
  list: readonly SaleClaimRow[];
  pageLabel: string | null;
  ref: Record<string, unknown>;
  sale: HandinSaleRow | undefined;
  names: readonly string[];
}): string {
  const refAt = typeof input.ref.occurredAt === "string" ? Date.parse(input.ref.occurredAt) : Number.NaN;
  const at = input.sale?.occurredAt.getTime() ?? refAt;
  const net = input.sale?.netMills ?? (typeof input.ref.netMills === "number" ? input.ref.netMills : null);
  const parts = [
    input.pageLabel,
    net === null ? null : money(net),
    Number.isNaN(at) ? null : dayWords(moscowDay(at)),
    input.names.length > 0 ? input.names.join(" и ") : null,
  ].filter((part): part is string => part !== null && part !== "");
  const words = parts.length > 0 ? `: ${parts.join(", ")}` : "";
  const toChatters = input.list.some((claim) => (claim.askedOf ?? (typeof claim.ledgerRef?.askedOf === "string" ? claim.ledgerRef.askedOf : null)) === "chatters");
  if (toChatters) {
    const since = Math.min(...input.list.map((claim) => claim.claimedAt.getTime()));
    return `Вопрос чаттерам без ответа с ${dayWords(moscowDay(since))}${words}`;
  }
  return `Вопрос «чья продажа»${input.list.some((claim) => claim.kind === "imported") ? " из ledger" : ""}${words}`;
}

/** The fan as Hub's own rows name him: the display name, else «@login»; null — unknown. */
export function fanName(fan: { name: string | null; username: string | null }): string | null {
  return fan.name?.trim() || (fan.username ? `@${fan.username}` : null);
}

/** One owner's matter per handed-in report with «мимо площадки» waiting. */
async function syncOffPlatformMatters(app: Pick<AppContext, "db">, now: Date): Promise<number> {
  const { db } = app;
  const pending = await listPendingOffPlatform(db);
  const byReport = new Map<number, typeof pending>();
  for (const line of pending) byReport.set(line.handinId, [...(byReport.get(line.handinId) ?? []), line]);
  const names = await listHandinNames(db, pending.map((line) => line.userId));
  const pages = await listMatterPageLabels(db);
  let touched = 0;
  const want = new Set<string>();
  for (const [handinId, lines] of byReport) {
    const key = `${OFF_PLATFORM_PENDING_KIND}:${handinId}`;
    want.add(key);
    const first = lines[0]!;
    const mills = lines.reduce((sum, line) => sum + line.amountMills, 0);
    const opened = await openMatter(db, {
      key,
      kind: OFF_PLATFORM_PENDING_KIND,
      source: "server",
      title: offPlatformTitle({ person: names.get(first.userId) ?? "чаттер", reportDate: first.reportDate, count: lines.length, mills }),
      object: { type: "shift", id: String(first.shiftId) },
      pageIds: first.pages.map((label) => pages.idOf.get(label)).filter((id): id is number => id !== undefined),
      owner: { role: "owner" },
      money: true,
      evidence: {
        shiftId: first.shiftId, reportDate: first.reportDate, totalMills: mills, saidAt: first.createdAt.toISOString(),
        lines: lines.map((line) => ({ id: line.id, amountMills: line.amountMills, fromWhom: line.fromWhom, whatFor: line.whatFor })),
      },
      link: `/workboard/waiting?offPlatform=${first.shiftId}#reports`,
    }, SYSTEM, now);
    if (opened.transition !== "unchanged") touched += 1;
  }
  for (const matter of await listOpenMattersOfKinds(db, [OFF_PLATFORM_PENDING_KIND])) {
    if (want.has(matter.key)) continue;
    const closed = await closeMatter(db, { key: matter.key, how: "resolved", writer: "server" }, SYSTEM, now);
    if (closed.transition === "closed") touched += 1;
  }
  return touched;
}

/**
 * All open unowned (`nobody` / `decide`) sales in `realm` from `SALE_RULE.since`, regardless of week close (H8):
 * excludes sales already counted/claimed in a current submitted report or with an active owner decision.
 */
async function openNobodySales(
  db: Database,
  realm: "live" | "test" = "live",
  transactionIds?: readonly number[],
): Promise<Array<Awaited<ReturnType<typeof listOpenUnownedSales>>[number]>> {
  const unowned = await listOpenUnownedSales(db, { since: new Date(SALE_RULE.since), realm, transactionIds });
  const ids = unowned.map((sale) => sale.transactionId);
  const counted = new Set((await listCurrentReportsOfSales(db, ids)).flatMap((report) => report.lines
    .filter((line) => line.transactionId !== null && (line.amountMills > 0 || (line.claimedMills ?? 0) > 0)).map((line) => line.transactionId!)));
  const decided = await listActiveSaleDecisions(db, ids);
  const claimed = new Set((await listSaleClaims(db, { transactionIds: ids, states: ["asked", "owner", "agreed"], limit: null })).map((one) => one.transactionId));
  return unowned.filter((sale) => !counted.has(sale.transactionId) && !decided.has(sale.transactionId) && !claimed.has(sale.transactionId));
}

/**
 * The owner's line of the sales nobody claimed is opened no more (owner, 2026-11-26: «пусть пацаны решают»): a chatter's
 * «моё» on such a sale counts at once, so nothing about the unclaimed ones waits for him; the list stays a screen of
 * his (`readSaleNobody`). A line still open from before is closed, as a matter whose cause is gone.
 */
async function syncNobodyWeek(app: Pick<AppContext, "db">, now: Date): Promise<number> {
  let touched = 0;
  for (const matter of await listOpenMattersOfKinds(app.db, [SALE_NOBODY_WEEK_KIND])) {
    const closed = await closeMatter(app.db, { key: matter.key, how: "resolved", writer: "server" }, SYSTEM, now);
    if (closed.transition === "closed") touched += 1;
  }
  return touched;
}

/**
 * The shares that will not land by themselves, the owner's (line 3), one matter each, never naming a fan: (a) a pending
 * delivery whose person left the team or that waited over a week since the decision — handed to the owner from now
 * (`owner_since`, the ledger's feed says so); (b) a handed-in report whose sales after the hand-in (`countLateSales`: the
 * rule gives the shift a sale no line holds) no draft took within the week (another model's shift came next, say). The
 * owner lands the share in the person's last report of the model («Зачесть», `ownerLandInReport`) or settles it by hand;
 * each matter closes itself when its cause is gone.
 */
async function syncUnlandedShares(app: Pick<AppContext, "db">, now: Date): Promise<number> {
  const { db } = app;
  let touched = 0;
  const want = new Set<string>();
  const stuck = await listStuckDeliveries(db, { decidedBefore: new Date(now.getTime() - STUCK_AFTER_MS) });
  const live = stuck.filter((one) => one.transactionId !== null);
  const sales = new Map((await listHandinSalesByIds(db, live.map((one) => one.transactionId!))).map((sale) => [sale.transactionId, sale]));
  const names = await listHandinNames(db, live.map((one) => one.recipientUserId));
  const test = await testUserIds(app);
  for (const one of live) {
    if (test.has(one.recipientUserId)) continue;
    if (one.ownerSince === null) await setDeliveryOwnerSince(db, { decisionId: one.decisionId, recipientUserId: one.recipientUserId, at: now });
    const key = `${SALE_DELIVERY_STUCK_KIND}:${one.decisionId}:${one.recipientUserId}`;
    want.add(key);
    const sale = sales.get(one.transactionId!);
    const why = one.left ? "ушёл из команды" : "ждёт смены больше 7 дней";
    const opened = await openMatter(db, {
      key,
      kind: SALE_DELIVERY_STUCK_KIND,
      source: "server",
      title: `Доля не пришла в смену (${why}): ${[
        names.get(one.recipientUserId) ?? `#${one.recipientUserId}`, sale?.pageLabel ?? null, sale === undefined ? null : money(sale.netMills),
        sale === undefined ? null : dayWords(moscowDay(sale.occurredAt.getTime())),
      ].filter((part): part is string => part !== null).join(", ")}`,
      object: { type: "transaction", id: String(one.transactionId) },
      pageIds: one.pageId === null ? [] : [one.pageId],
      owner: { role: "owner" },
      money: true,
      evidence: {
        decisionId: one.decisionId, recipientUserId: one.recipientUserId, transactionId: one.transactionId, left: one.left,
        decidedAt: one.decidedAt.toISOString(), ownerSince: (one.ownerSince ?? now).toISOString(),
      },
      link: `/workboard/waiting?dispute=${one.transactionId}#questions`,
    }, SYSTEM, now);
    if (opened.transition !== "unchanged") touched += 1;
  }
  // (b) The sales after the hand-in that no draft took within the week: the report's shift ended over 7 days ago.
  const late = (await countLateSales(db, { since: new Date(now.getTime() - LATE_LOOKBACK_MS) })).filter((one) => one.lateSales > 0);
  const reports = late.length === 0 ? [] : await Promise.all(late.map(async (one) => ({ one, handin: await findHandinById(db, one.handinId) })));
  const shifts = new Map<number, { endedAt: Date; userId: number }>();
  for (const { handin } of reports) {
    if (handin === null) continue;
    const shift = await findHandinShift(db, handin.shiftId);
    if (shift !== null) shifts.set(handin.shiftId, { endedAt: shift.endedAt, userId: shift.userId });
  }
  const reportNames = await listHandinNames(db, [...shifts.values()].map((one) => one.userId));
  for (const { one, handin } of reports) {
    const shift = handin === null ? undefined : shifts.get(handin.shiftId);
    if (handin === null || shift === undefined || now.getTime() - shift.endedAt.getTime() <= STUCK_AFTER_MS || test.has(shift.userId)) continue;
    const key = `${SALE_DELIVERY_STUCK_KIND}:late:${handin.id}`;
    want.add(key);
    const opened = await openMatter(db, {
      key,
      kind: SALE_DELIVERY_STUCK_KIND,
      source: "server",
      title: `Продажи после сдачи не попали в отчёт: ${reportNames.get(shift.userId) ?? `#${shift.userId}`}, смена ${dayWords(handin.reportDate)}, продаж: ${one.lateSales}`,
      object: { type: "shift", id: String(handin.shiftId) },
      pageIds: [],
      owner: { role: "owner" },
      money: true,
      evidence: { handinId: handin.id, shiftId: handin.shiftId, reportDate: handin.reportDate, lateSales: one.lateSales },
      link: `/workboard/report/${handin.shiftId}`,
    }, SYSTEM, now);
    if (opened.transition !== "unchanged") touched += 1;
  }
  for (const matter of await listOpenMattersOfKinds(db, [SALE_DELIVERY_STUCK_KIND])) {
    if (want.has(matter.key)) continue;
    const closed = await closeMatter(db, { key: matter.key, how: "resolved", writer: "server" }, SYSTEM, now);
    if (closed.transition === "closed") touched += 1;
  }
  return touched;
}

export async function syncUnlinkedDecisions(app: Pick<AppContext, "db">, now: Date): Promise<number> {
  const { db } = app;
  const key = `${SALE_DECISIONS_UNLINKED_KIND}:ledger`;
  const unlinked = await decisionsToLink(db, "live", now);
  if (unlinked.length === 0) {
    const closed = await closeMatter(db, { key, how: "resolved", writer: "server" }, SYSTEM, now);
    return closed.transition === "closed" ? 1 : 0;
  }
  const opened = await openMatter(db, {
    key,
    kind: SALE_DECISIONS_UNLINKED_KIND,
    source: "server",
    title: `Решения «чья продажа» из ledger без продажи: ${unlinked.length}, привяжите`,
    object: null,
    pageIds: [],
    owner: { role: "owner" },
    money: true,
    evidence: { decisionIds: unlinked.map(({ decision }) => decision.id), count: unlinked.length },
    link: "/workboard/waiting?unlinked=1#questions",
  }, SYSTEM, now);
  return opened.transition === "unchanged" ? 0 : 1;
}

// ── Settling a claim: the reports' new versions ──────────────────────────────

interface SettleBy {
  door: HandinDoor;
  actorUserId: number | null;
  agentKeyId: number | null;
  telegramMessageRef: string | null;
  telegramSenderId: number | null;
  /**
   * The owner's agent door (owner-agent-door.ts, payouts plan §1.8): the owner the key acts for. Its history
   * (`object_events`) names the key (`agentKeyId`), the owner on whose behalf (`on_behalf_of_user_id`) and the door
   * `api`; the version it makes stays the owner's own Workboard one (`door: workboard`, `actorUserId` the owner, no key).
   */
  onBehalfOfUserId?: number;
  reason?: string;
}

/** The ledger's word on each report's day, by shift, and the day each was asked about (`dates`). */
export class PaidDays extends Map<number, boolean | null> {
  readonly dates = new Map<number, string>();
}

/**
 * Whether the ledger paid the day of each report, by shift: asked once per person and day, before any report is locked
 * — the ledger's HTTP (up to 20 s a call) never runs under a lock. A report that appears after this read is «not known».
 */
export async function paidDaysOf(
  app: ClaimsApp,
  reports: ReadonlyArray<{ shiftId: number; userId: number; reportDate: string }>,
  options: { strict?: boolean } = {},
): Promise<PaidDays> {
  const codes = await listHandinPeopleOfUsers(app.db, reports.map((report) => report.userId));
  const byDay = new Map<string, boolean | null>();
  const out = new PaidDays();
  for (const report of reports) {
    const personCode = codes.get(report.userId)?.code ?? null;
    const key = `${personCode ?? `#${report.userId}`}:${report.reportDate}`;
    if (!byDay.has(key)) byDay.set(key, await ledgerDayPaid(app, { personCode, reportDate: report.reportDate }, options));
    out.set(report.shiftId, byDay.get(key) ?? null);
    out.dates.set(report.shiftId, report.reportDate);
  }
  return out;
}

/**
 * The paid-day guard of a write of whose a sale is (a move and its undo, «Спор», an answer, Gengar's decision, an
 * appeal): the ledger's word on each report's day asked strictly, before the turn — a ledger that does not answer, or a
 * production hub without its key, refuses (503 `ledger_unavailable`), never lets the write pass into a day that may be
 * paid. The test team keeps its own branch (never asked: «не известно»). The turn then refuses a report that appeared
 * since (`refuseUnaskedReports`).
 */
export function withPaidGuard(app: ClaimsApp, reports: ReadonlyArray<{ shiftId: number; userId: number; reportDate: string }>): Promise<PaidDays> {
  return paidDaysOf(app, reports, { strict: true });
}

/** The words of a chatters' write refused on a paid day (409 `day_paid`). */
export const DAY_PAID_WORDS = "День уже выплачен: оспорить можно только у владельца";

/**
 * A chatters' move never touches a paid day (the sale game): any report the ledger said paid — 409 `day_paid`, in the
 * caller's words when it has its own (an appeal of Gengar's decision).
 */
export function refusePaidDays(paid: ReadonlyMap<number, boolean | null>, words = DAY_PAID_WORDS): void {
  if ([...paid.values()].some((one) => one === true)) {
    throw new ConflictError(words, { reason: "day_paid" });
  }
}

/**
 * In the turn: a handed-in report the write would change (its line of the sale is one `writes` takes) whose day was not
 * asked of the ledger before the turn (it appeared since, or its day is another now) is 409 `stale`: a chatters' move
 * never writes into a day it does not know is unpaid.
 */
export async function refuseUnaskedReports(
  txDb: Database,
  transactionId: number,
  paid: ReadonlyMap<number, boolean | null>,
  writes: (line: HandinVersionLine, report: CurrentReport) => boolean = countsOrDisputes,
): Promise<void> {
  const reports = await listCurrentReportsOfSales(txDb, [transactionId]);
  const askedDay = (shiftId: number) => (paid instanceof PaidDays ? paid.dates.get(shiftId) : undefined);
  const unasked = (report: CurrentReport) => !paid.has(report.shiftId) || (askedDay(report.shiftId) !== undefined && askedDay(report.shiftId) !== report.reportDate);
  if (reports.some((report) => unasked(report) && report.lines.some((line) => line.transactionId === transactionId && writes(line, report)))) {
    throw new ConflictError("The sale's reports changed: read it again", { reason: "stale" });
  }
}

/**
 * The reports a write of the sale changes, by the line it takes (`writes`): only their days are asked of the ledger for a
 * chatters' move — someone's paid day that holds the sale as an empty «Рядом» at $0 is no write into it.
 */
const reportsWritten = (reports: readonly CurrentReport[], transactionId: number, writes: (line: HandinVersionLine, report: CurrentReport) => boolean) =>
  reports.filter((report) => report.lines.some((line) => line.transactionId === transactionId && writes(line, report)));
/** What a cancelled decision rewrites: a line it settled (at $0 too), or one that counts or disputes the sale. */
export const cancelWrites = (line: HandinVersionLine) => line.settled === "owner" || countsOrDisputes(line);

/** A version the system made of a report: which, and whether the ledger had said its day paid. */
interface MadeVersion {
  shiftId: number;
  version: number;
  versionId: number;
  dayPaid: boolean | null;
}

/**
 * The door a system version is written by: Telegram's is an agent's «со слов» (the message and its sender kept), or an
 * agent's own decision recorded with no incoming message (0452: the version's `made_for` names the decision); the
 * system's version on the owner's word is the owner's Workboard.
 */
function versionDoorOf(by: SettleBy, madeFor: HandinVersionMadeFor): Pick<Parameters<typeof insertHandinVersion>[1], "door" | "agentKeyId" | "telegramMessageRef" | "telegramSenderId"> {
  const telegram = by.door === "telegram" && by.agentKeyId !== null && by.telegramMessageRef !== null && by.telegramSenderId !== null;
  if (telegram) return { door: "telegram", agentKeyId: by.agentKeyId, telegramMessageRef: by.telegramMessageRef, telegramSenderId: by.telegramSenderId };
  const agentsDecision = by.door === "telegram" && by.agentKeyId !== null && madeFor.kind === "decision" && madeFor.decisionId !== null;
  if (agentsDecision) return { door: "telegram", agentKeyId: by.agentKeyId, telegramMessageRef: null, telegramSenderId: null };
  return { door: by.door === "telegram" ? "workboard" : by.door, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null };
}

/** Whether two lines count the same: the amount, the dispute and what it claims, and what settled it. */
const countsAlike = (a: HandinVersionLine, b: HandinVersionLine) => a.amountMills === b.amountMills && a.disputed === b.disputed
  && (a.claimedMills ?? null) === (b.claimedMills ?? null) && (a.settled ?? null) === (b.settled ?? null);

/**
 * A new version of a handed-in report with one sale's line changed (made by the system, the reason kept in `made_for`);
 * nothing when the line already says it. `to` — what the line becomes: settled at an amount (the owner's decision, the
 * sides' agreement), or, a settlement gone, the line as the shift's draft has it now (`line`; null — the sale is no line
 * of that draft: it counts nothing here). Run in the caller's transaction (the report locked): it checks only Hub's own
 * versions under the lock; whether the day is paid was read before it (`paidDaysOf`). The version keeps the report's
 * date: only the person's own hand-in dates a report, and the day asked of the ledger is the day written.
 */
export async function settleReport(
  db: Database,
  input: {
    shiftId: number; transactionId: number;
    to: { amountMills: number; settled: "agreed" | "owner"; held?: boolean } | { line: HandinVersionLine | null };
    madeFor: HandinVersionMadeFor; by: SettleBy; at: Date; dayPaid: boolean | null;
  },
): Promise<MadeVersion | null> {
  const handin = await findHandinByShift(db, input.shiftId, { lock: true });
  if (handin === null || handin.state !== "submitted") return null;
  const current = (await listCurrentHandinVersions(db, [handin.id])).get(handin.id);
  if (current === undefined) return null;
  const line = current.lines.find((one) => one.transactionId === input.transactionId);
  if (line === undefined) return null;
  const pages = current.pages.map((page) => page.pageLabel);
  let made: { lines: HandinVersionLine[]; pages: Array<{ pageLabel: string; amountMills: number }>; totalMills: number };
  if ("line" in input.to) {
    const { claimedMills: _claimed, settled: _settled, ...rest } = line;
    const next: HandinVersionLine = input.to.line ?? { ...rest, amountMills: 0, disputed: false, statement: null, shareWithUserId: null };
    if (countsAlike(line, next)) return null;
    const lines = current.lines.map((one) => (one.transactionId === input.transactionId ? next : one));
    made = { lines, ...reportSums(lines, pages, current.offPlatform) };
  } else {
    // Nothing to write only when it counts the same and says the same settled it: a decision over a take of the same
    // share is the decider's line now (a later cancel finds it by that). An agreement on a sale an open dispute holds
    // (`held`) keeps the line disputed while it counts (R01).
    const disputed = input.to.held === true && input.to.amountMills > 0;
    if (line.amountMills === input.to.amountMills && line.disputed === disputed && (line.settled ?? null) === input.to.settled) return null;
    const settled = settledVersion({
      lines: current.lines, pages, offPlatform: current.offPlatform,
      transactionId: input.transactionId, amountMills: input.to.amountMills, settled: input.to.settled, held: input.to.held === true,
    });
    made = { ...settled, lines: settled.lines as HandinVersionLine[] };
  }
  const dayPaid = input.dayPaid;
  const version = await insertHandinVersion(db, {
    handin,
    ...versionDoorOf(input.by, input.madeFor),
    actorUserId: input.by.actorUserId,
    totalMills: made.totalMills,
    pages: made.pages,
    lines: made.lines,
    offPlatform: current.offPlatform,
    comment: current.comment,
    modelComments: current.modelComments,
    dayPaid,
    ruleVersion: SALE_RULE.version,
    madeFor: input.madeFor,
    reportDate: handin.reportDate,
    at: input.at,
  });
  const amountMills = made.lines.find((one) => one.transactionId === input.transactionId)?.amountMills ?? 0;
  await recordSettledReport(db, handin.id, version.version, input.transactionId, amountMills, input);
  return { shiftId: input.shiftId, version: version.version, versionId: version.id, dayPaid };
}

async function recordSettledReport(
  db: Database, handinId: number, version: number, transactionId: number, amountMills: number,
  { by, madeFor, at }: { by: SettleBy; madeFor: HandinVersionMadeFor; at: Date },
) {
  await insertHandinEvent(db, {
    handinId, event: "shift_report.settled", door: by.onBehalfOfUserId === undefined ? "system" : "api",
    actorUserId: by.actorUserId, agentKeyId: by.agentKeyId, onBehalfOfUserId: by.onBehalfOfUserId ?? null,
    changes: { version, transactionId, amountMills, madeFor, ...(by.reason === undefined ? {} : { reason: by.reason }) }, at,
  });
}

/**
 * Lands a delivered share in a recipient's handed-in report by the owner's own word only («Зачесть в последний отчёт»,
 * line 3: `ownerLandInReport`) — a decision never writes a sale into a closed report by itself. Creates a new system
 * version adding the line (`settled: "owner"`, `added: true`) and updating page/total sums; delegates to `settleReport`
 * if the line exists.
 */
async function deliverSaleToReport(
  db: Database,
  input: {
    shiftId: number;
    sale: HandinSaleRow;
    amountMills: number;
    reason: "owner_claim" | "owner_split";
    madeFor: HandinVersionMadeFor;
    by: SettleBy;
    at: Date;
    dayPaid: boolean | null;
  },
): Promise<MadeVersion | null> {
  const handin = await findHandinByShift(db, input.shiftId, { lock: true });
  if (handin === null || handin.state !== "submitted") return null;
  const current = (await listCurrentHandinVersions(db, [handin.id])).get(handin.id);
  if (current === undefined) return null;
  if (current.lines.some((one) => one.transactionId === input.sale.transactionId)) {
    return settleReport(db, {
      shiftId: input.shiftId,
      transactionId: input.sale.transactionId,
      to: { amountMills: input.amountMills, settled: "owner" },
      madeFor: input.madeFor,
      by: input.by,
      at: input.at,
      dayPaid: input.dayPaid,
    });
  }
  const addedLine: HandinVersionLine = {
    transactionId: input.sale.transactionId,
    offPlatformId: null,
    group: "mine",
    pageLabel: input.sale.pageLabel,
    kind: input.sale.kind,
    occurredAt: input.sale.occurredAt.toISOString(),
    netMills: input.sale.netMills,
    rule: {
      home: "shift",
      reason: input.reason,
      shareMills: input.amountMills,
      toUserId: null,
      senderUserId: null,
    },
    statement: null,
    shareWithUserId: null,
    note: null,
    amountMills: input.amountMills,
    added: true,
    disputed: false,
    alreadyIn: null,
    settled: "owner",
  };
  const lines = [...current.lines, addedLine];
  const pages = current.pages.map((page) => page.pageLabel);
  const made = { lines, ...reportSums(lines, pages, current.offPlatform) };
  const dayPaid = input.dayPaid;
  const version = await insertHandinVersion(db, {
    handin,
    ...versionDoorOf(input.by, input.madeFor),
    actorUserId: input.by.actorUserId,
    totalMills: made.totalMills,
    pages: made.pages,
    lines: made.lines,
    offPlatform: current.offPlatform,
    comment: current.comment,
    modelComments: current.modelComments,
    dayPaid,
    ruleVersion: SALE_RULE.version,
    madeFor: input.madeFor,
    reportDate: handin.reportDate,
    at: input.at,
  });
  await recordSettledReport(db, handin.id, version.version, input.sale.transactionId, input.amountMills, input);
  return { shiftId: input.shiftId, version: version.version, versionId: version.id, dayPaid };
}

/**
 * Every handed-in report whose line of the sale `holds` it goes back to what the shift's draft says of it now — an
 * agreement of the two sides, else the rule with the person's own word (what handing in again would write) — in the
 * caller's transaction, the settlements' turn taken: every report locked first, then every draft line read, then the
 * versions made, so each draft reads the other reports as they stand before any of them changes.
 */
async function reportsBackToDraft(
  txDb: Database,
  input: {
    transactionId: number; holds: (line: HandinVersionLine) => boolean; madeFor: HandinVersionMadeFor; by: SettleBy;
    paid: ReadonlyMap<number, boolean | null>; at: Date;
  },
): Promise<MadeVersion[]> {
  const { transactionId, at } = input;
  const settled = (await listCurrentReportsOfSales(txDb, [transactionId]))
    .filter((report) => report.lines.some((line) => line.transactionId === transactionId && input.holds(line)));
  for (const report of settled) await findHandinByShift(txDb, report.shiftId, { lock: true });
  const lines: Array<HandinVersionLine | null> = [];
  for (const report of settled) lines.push(await draftLineOfSale(txDb, report.shiftId, transactionId, at));
  const made: MadeVersion[] = [];
  for (const [index, report] of settled.entries()) {
    const one = await settleReport(txDb, {
      shiftId: report.shiftId, transactionId, to: { line: lines[index] ?? null }, madeFor: input.madeFor, by: input.by, at,
      dayPaid: input.paid.get(report.shiftId) ?? null,
    });
    if (one !== null) made.push(one);
  }
  return made;
}

/** After a settlement: the report of a paid day changed is the owner's matter (as a hand-in after the ledger paid it). */
export async function afterPaid(app: ClaimsApp, made: readonly MadeVersion[], now: Date) {
  for (const one of made) {
    if (one.dayPaid !== true) continue;
    await openMatter(app.db, {
      key: `${SHIFT_REPORT_AFTER_PAID_KIND}:${one.versionId}`,
      kind: SHIFT_REPORT_AFTER_PAID_KIND,
      source: "server",
      title: `Отчёт смены после выплаты: версия ${one.version} по решению о продаже`,
      object: { type: "shift", id: String(one.shiftId) },
      pageIds: [],
      owner: { role: "owner" },
      money: true,
      evidence: { shiftId: one.shiftId, version: one.version },
      link: `/workboard/report/${one.shiftId}`,
    }, SYSTEM, now).catch((error: unknown) => {
      app.logger.warn({ shiftId: one.shiftId, err: error instanceof Error ? error.message : String(error) }, "sale claims: the owner's matter «после выплаты» did not open");
    });
  }
}

/** Advance the caller's effective time by the time spent waiting for database locks. */
function refreshClock(now: Date): () => Date {
  const start = performance.now();
  return () => new Date(now.getTime() + Math.floor(performance.now() - start));
}

/**
 * The sale's Moscow day computed again (never a day before the rule), on `db` — the pool, or the caller's transaction
 * when what follows in it reads the home (a cancel: the reports go back to the rule's home, so it is computed first and
 * a failure fails the cancel whole).
 */
export async function refreshHomeWithin(
  db: Database,
  occurredAt: Date | null,
  now: Date | (() => Date),
  options?: { deferPots?: boolean },
): Promise<void> {
  if (occurredAt === null || occurredAt.getTime() < SALE_RULE.since) return;
  await refreshSaleHomesForDay(
    db,
    moscowDay(occurredAt.getTime()),
    typeof now === "function" ? now : refreshClock(now),
    options,
  );
}

/** The sale's Moscow day computed again after a commit: its home follows the agreement or the decision at once. */
export async function refreshHomeOf(app: ClaimsApp, occurredAt: Date | null, now: Date | (() => Date)) {
  await refreshHomeWithin(app.db, occurredAt, now).catch((error: unknown) => {
    app.logger.warn({ at: occurredAt?.toISOString(), err: error instanceof Error ? error.message : String(error) }, "sale claims: the sale's home was not computed again; the hourly job will");
  });
}

/**
 * A take still asked on one report (made by it, or of its person — one written before takes settled at once, or one
 * the pass has not met yet): settled the moment a board is read, not at the next pass. The pass stays the backstop.
 */
export async function settleAskedTakes(app: Pick<AppContext, "db" | "logger">, input: { handinId: number; userIds: readonly number[] }, now: Date): Promise<number> {
  let settled = 0;
  for (const claim of await listSaleClaims(app.db, { states: ["asked"] })) {
    const ours = claim.claimantHandinId === input.handinId || (claim.sideUserId !== null && input.userIds.includes(claim.sideUserId));
    if (!ours || !takeSettles(claim)) continue;
    if ((await settleTake(app, claim, now)) === "settled") settled += 1;
  }
  return settled;
}

/**
 * Whether a report of someone outside the claim (neither its claimant nor its side) counts the sale: a 50/50 of two
 * holders taken by a third, say. Settling the claim would give the claimant all while that report keeps its share.
 */
async function othersCount(db: Database, claim: Pick<SaleClaimRow, "transactionId" | "claimantUserId">, sideIds: readonly number[]): Promise<boolean> {
  if (claim.transactionId === null) return false;
  // The claimant's other logins are the claimant (review 2026-12, R18): never «someone else» of their own sale.
  const claimantIds = claim.claimantUserId === null ? [] : (await findHandinPersonOfUser(db, claim.claimantUserId))?.userIds ?? [claim.claimantUserId];
  return (await listCurrentReportsOfSales(db, [claim.transactionId])).some((report) => !claimantIds.includes(report.userId)
    && !sideIds.includes(report.userId) && report.lines.some((line) => line.transactionId === claim.transactionId && line.amountMills > 0));
}

/**
 * Whether a sale is the pot's: as any report holding it has it, or as stored — and when nothing is stored yet, its day
 * is computed now (the hourly job's own computation) rather than taken for anyone's.
 */
async function isPotSale(db: Database, transactionId: number, now: Date): Promise<boolean> {
  const lines = (await listCurrentReportsOfSales(db, [transactionId])).flatMap((report) => report.lines).filter((line) => line.transactionId === transactionId);
  if (lines.some((line) => line.rule.home === "pot")) return true;
  let sale = (await listHandinSalesByIds(db, [transactionId]))[0];
  if (sale !== undefined && sale.home === null) {
    await refreshHomeWithin(db, sale.occurredAt, now).catch(() => undefined);
    sale = (await listHandinSalesByIds(db, [transactionId]))[0];
  }
  return sale?.home?.home === "pot";
}

/**
 * One settlement per sale: when a claim on a sale settles (an agreement, a take), every other question still asked on
 * that sale — another person who took it too — goes to the decider. Each alone would give its claimant the whole sale.
 * In the caller's transaction, in the settlements' turn.
 */
async function othersToDecider(db: Database, settled: Pick<SaleClaimRow, "id" | "transactionId">, now: Date): Promise<void> {
  if (settled.transactionId === null) return;
  for (const other of await listSaleClaims(db, { transactionIds: [settled.transactionId], states: ["asked"] })) {
    if (other.id === settled.id || other.kind !== "claim") continue;
    await updateSaleClaim(db, other.id, { state: "owner", escalatedAt: now, escalatedWhy: "double" }, now, { ifState: "asked" });
  }
}

/**
 * The same word of the same person against another login of the same colleague: a report makes one claim per login
 * (`deriveClaims`: the login the rule names, the login whose report counts the sale), and they are ONE take — settled,
 * answered and disputed together, each login told by its own notice; never «another person took it too».
 */
async function sameTakeOf(
  db: Database,
  claim: Pick<SaleClaimRow, "id" | "transactionId" | "claimantUserId" | "sideUserId">,
  states: readonly SaleClaimRow["state"][],
): Promise<SaleClaimRow[]> {
  if (claim.transactionId === null || claim.claimantUserId === null || claim.sideUserId === null) return [];
  const claimantIds = (await findHandinPersonOfUser(db, claim.claimantUserId))?.userIds ?? [claim.claimantUserId];
  const sideIds = (await findHandinPersonOfUser(db, claim.sideUserId))?.userIds ?? [claim.sideUserId];
  return (await listSaleClaims(db, { transactionIds: [claim.transactionId], states, kinds: ["claim"] }))
    .filter((one) => one.id !== claim.id && one.claimantUserId !== null && claimantIds.includes(one.claimantUserId)
      && one.sideUserId !== null && sideIds.includes(one.sideUserId));
}

/**
 * An agreement (an answer «Согласен», a take) written into the reports, in the caller's transaction (the settlements'
 * turn taken): every handed-in report of the claimant or of the side that holds the sale gets what the agreement gives
 * its person — the claimant all (or a half), the side none (or the other half). `netIfNone` — the net when no report
 * line names it; `outcome` — why the versions were made (`taken`: by the claimant's word alone).
 */
async function settleAgreedReports(
  txDb: Database,
  input: {
    claim: Pick<SaleClaimRow, "id" | "sideUserId" | "statement" | "claimantHandinId"> & { transactionId: number; claimantUserId: number };
    sideIds: readonly number[]; netIfNone: number; by: SettleBy; paid: ReadonlyMap<number, boolean | null>; at: Date;
    outcome?: "agreed" | "taken";
  },
): Promise<MadeVersion[]> {
  const { claim } = input;
  const made: MadeVersion[] = [];
  // A dispute still open on the sale (another's «Спор», a claim gone to the decider) holds what the agreement gives:
  // the lines count it, disputed, until the dispute is decided or closed (R01).
  const held = (await heldSalesOf(txDb, [claim.transactionId])).has(claim.transactionId);
  for (const { report, amount } of await agreedWritesOf(txDb, input)) {
    // A paid day is never written a hold (as `disputedReportsWithin` never writes one).
    const one = await settleReport(txDb, {
      shiftId: report.shiftId, transactionId: claim.transactionId, to: { amountMills: amount, settled: "agreed", held: held && input.paid.get(report.shiftId) !== true },
      madeFor: { kind: "claim", claimId: claim.id, transactionId: claim.transactionId, outcome: input.outcome ?? "agreed" }, by: input.by, at: input.at,
      dayPaid: input.paid.get(report.shiftId) ?? null,
    });
    if (one !== null) made.push(one);
  }
  return made;
}

/**
 * Whether an agreement would change a report of a day the ledger said is paid (`paid`, by shift; review 2026-12, R03):
 * a line it writes that would count another amount, or say another settlement. Nothing moves by a word alone on a paid
 * day: such an answer is the owner's (`paid`). In the caller's transaction (the settlements' turn taken).
 */
async function agreementTouchesPaid(
  txDb: Database,
  input: Parameters<typeof agreedWritesOf>[1] & { paid: ReadonlyMap<number, boolean | null> },
): Promise<boolean> {
  return (await agreedWritesOf(txDb, input)).some(({ report, line, amount }) => input.paid.get(report.shiftId) === true
    && (line.amountMills !== amount || (line.settled ?? null) !== "agreed"));
}

/**
 * What an agreement writes into the reports (`settleAgreedReports`), nothing written: each handed-in report it changes,
 * its line of the sale, and the amount the line gets.
 */
async function agreedWritesOf(
  txDb: Database,
  input: {
    claim: Pick<SaleClaimRow, "statement" | "claimantHandinId" | "sideUserId"> & { transactionId: number; claimantUserId: number };
    sideIds: readonly number[]; netIfNone: number;
  },
): Promise<Array<{ report: CurrentReport; line: HandinVersionLine; amount: number }>> {
  const { claim, sideIds } = input;
  const writes: Array<{ report: CurrentReport; line: HandinVersionLine; amount: number }> = [];
  const reports = await listCurrentReportsOfSales(txDb, [claim.transactionId]);
  const net = reports.flatMap((report) => report.lines).find((line) => line.transactionId === claim.transactionId)?.netMills ?? input.netIfNone;
  // A line another report of the person already holds counts there, nothing here (as a decision reads it).
  const holding = reports.filter((report) => report.lines.some((line) => line.transactionId === claim.transactionId && line.alreadyIn == null));
  const lineOf = (report: CurrentReport) => report.lines.find((line) => line.transactionId === claim.transactionId && line.alreadyIn == null)!;
  // Each person's share is written once, into one report of all their logins' (review 2026-12, P1-1): the claimant's
  // into the report the word was said in, else the first of theirs whose line counts or disputes the sale — two reports
  // of one person never both count it, and a closed report whose line holds nothing gets no empty settled version; the
  // side's into `sideReportOf` (a half never twice: once more in another login's report of the sale at $0), any other
  // of theirs that counts it set to nothing.
  const claimantIds = (await findHandinPersonOfUser(txDb, claim.claimantUserId))?.userIds ?? [claim.claimantUserId];
  const claimants = holding.filter((report) => claimantIds.includes(report.userId));
  const counts = claimants.find((report) => report.handinId === claim.claimantHandinId) ?? claimants.find((report) => countsOrDisputes(lineOf(report)));
  const side = sideReportOf(holding, sideIds, claim.transactionId);
  for (const report of holding) {
    const mine = claimantIds.includes(report.userId);
    const theirs = sideIds.includes(report.userId);
    if (!mine && !theirs) continue;
    if (mine && report !== counts) continue;
    // The side's other reports keep none of it: one that counted it too counts nothing now (the person credited once).
    const amount = !mine && report !== side ? 0 : shareAfter({
      netMills: net, userId: mine ? claim.claimantUserId : claim.sideUserId!, outcome: "agreed",
      first: claim.claimantUserId, second: claim.sideUserId, statement: claim.statement,
    });
    // The side's report whose line holds nothing and gets nothing stays as it is.
    if (!mine && amount === 0 && !countsOrDisputes(lineOf(report))) continue;
    writes.push({ report, line: lineOf(report), amount });
  }
  return writes;
}

/**
 * The one report of the side an agreement writes their share into, of all their logins' (review 2026-12, P1-1): theirs
 * whose line counts or disputes the sale, else the first that holds it. Never every one: a half once more in another
 * login's report of the sale at $0, and a paid day's report changed by a word.
 */
function sideReportOf(holding: readonly CurrentReport[], sideIds: readonly number[], transactionId: number): CurrentReport | undefined {
  const theirs = holding.filter((report) => sideIds.includes(report.userId));
  return theirs.find((report) => report.lines.some((line) => line.transactionId === transactionId && line.alreadyIn == null && countsOrDisputes(line))) ?? theirs[0];
}

/**
 * The ledger's word on the day of every report that holds a sale, asked before the settlements' turn (never under it) —
 * a take's: strictly, as «Спор» asks (`withPaidGuard`), so a ledger that cannot say refuses it with the same 503
 * `ledger_unavailable`, never lets a take write into a day that may be paid. The test team is never asked.
 */
export async function paidDaysOfSale(app: ClaimsApp, transactionId: number): Promise<ReadonlyMap<number, boolean | null>> {
  return withPaidGuard(app, await listCurrentReportsOfSales(app.db, [transactionId]));
}

/** Who a person's own press on the board is, for the versions it makes. */
export const personSettleBy = (actor: { door: HandinDoor; userId: number }): SettleBy =>
  ({ door: actor.door, actorUserId: actor.userId, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null });

/**
 * The owner's agent door's word (owner-agent-door.ts): the owner's own Workboard version (`door: workboard`, the owner,
 * no key — 0400's rule and the ledger's reading stay as they are), its history naming the key and the owner it acts for.
 */
export const ownerAgentSettleBy = (operator: OperatorContext): SettleBy =>
  ({
    door: "workboard", actorUserId: operator.onBehalfOfUserId, agentKeyId: operator.agentKeyId,
    telegramMessageRef: null, telegramSenderId: null, onBehalfOfUserId: operator.onBehalfOfUserId, reason: operator.reason,
  });

export type { MadeVersion, SettleBy };

/**
 * A take settled at once (owner, 2026-11-21), in the caller's transaction, the settlements' turn taken: a claim asked of
 * a colleague is settled for the one who said it as an agreement is (`agreed`, `silence_at`: by their word alone, the
 * side told and free to object), and every handed-in report of the two that holds the sale gets what it gives — the
 * claimant all (or a half), the side none (or the other half). Not when (`decider`):
 *  - the colleague's report of a day the ledger already paid counts the sale (`paid`): the owner's, nothing moves;
 *  - the sale is settled or disputed already by someone else's word (an agreement or a take of another person, a
 *    claim waiting for the decider) or ruled by a decision — one take per sale, no ping-pong: the word is the
 *    decider's, the sale stays as it is; and when the one saying it is the side of an unanswered take of it, it is
 *    their «Не согласен» to that take as well (`disputeTakeWithin`);
 *  - a third person's report counts the sale (a half of two holders taken by a third).
 * Null — the claim is not asked any more (answered, moved, withdrawn). `paid` — the ledger's word on the reports' days.
 */
export async function settleTakeWithin(
  txDb: Database,
  input: { claimId: number; by: SettleBy; paid: ReadonlyMap<number, boolean | null>; now: Date },
): Promise<{ outcome: "settled" | "decider"; made: MadeVersion[] } | null> {
  const { now } = input;
  const claim = await findSaleClaim(txDb, input.claimId, { lock: true });
  if (claim === null || !takeSettles(claim) || claim.answer !== null || claim.transactionId === null || claim.claimantUserId === null || claim.sideUserId === null) return null;
  const transactionId = claim.transactionId;
  const decision = (await listActiveSaleDecisions(txDb, [transactionId])).get(transactionId);
  if (await saleFinalized(txDb, transactionId, decision ?? null)) {
    await updateSaleClaim(txDb, claim.id, { state: "withdrawn", closedAt: now }, now, { ifState: "asked" });
    return null;
  }
  const claimantIds = (await findHandinPersonOfUser(txDb, claim.claimantUserId))?.userIds ?? [claim.claimantUserId];
  const sideIds = (await findHandinPersonOfUser(txDb, claim.sideUserId))?.userIds ?? [claim.sideUserId];
  // A report the take may write that appeared since the ledger was asked (its day not known): read it again (review
  // 2026-12, R05) — a take «пополам» writes the side's half into their report of the sale at $0 too, a take undone by a
  // counter take the reports it settled.
  await refuseUnaskedReports(txDb, transactionId, input.paid, (line, report) => countsOrDisputes(line) || line.settled === "agreed"
    || (claim.statement === "share" && sideIds.includes(report.userId) && line.alreadyIn == null));
  // The same word against the colleague's other login goes wherever this one goes (`sameTakeOf`).
  const same = [claim, ...await sameTakeOf(txDb, claim, ["asked"])];
  const made: MadeVersion[] = [];
  const toDecider = async (why: "double" | "paid" = "double") => {
    for (const one of same) await updateSaleClaim(txDb, one.id, { state: "owner", escalatedAt: now, escalatedWhy: why }, now, { ifState: "asked" });
    // Gone to the decider: the reports that count the sale hold it until the decision (review 2026-12, b).
    made.push(...await holdDisputedWithin(txDb, { transactionId, claimId: claim.id, by: input.by, paid: input.paid, now }));
  };
  // Settled or disputed already, or decided: one take per sale. Only the very same take is none of that — the same
  // word of the person, settled against the colleague's other login or said in another report of theirs. Their own
  // word the colleague said «Не согласен» to, or another word of theirs on the sale (a half agreed, now «моя»), said
  // from another shift or login, is the decider's like anyone's: never written over an open dispute.
  const sameTake = (one: SaleClaimRow) => one.state === "agreed" && one.statement === claim.statement
    && one.claimantUserId !== null && claimantIds.includes(one.claimantUserId) && one.sideUserId !== null && sideIds.includes(one.sideUserId);
  const other = (await listSaleClaims(txDb, { transactionIds: [transactionId], states: ["asked", "agreed", "owner"], limit: null }))
    .filter((one) => !same.some((mine) => mine.id === one.id) && !sameTake(one));
  const before = other.filter((one) => one.state !== "asked");
  // The first half may already be a take, or both reports may be waiting in the same pass.
  const mutual = claim.statement === "share" && claim.shareWithUserId !== null && sideIds.includes(claim.shareWithUserId)
    && other.length > 0 && other.every((one) => one.kind === "claim" && one.statement === "share"
      && one.state !== "owner" && one.answer !== "disagree" && one.claimantUserId !== null && sideIds.includes(one.claimantUserId)
      && one.sideUserId !== null && claimantIds.includes(one.sideUserId) && one.shareWithUserId !== null && claimantIds.includes(one.shareWithUserId));
  if (mutual && !decision) {
    const sale = (await listHandinSalesByIds(txDb, [transactionId]))[0];
    const home = sale && await ruleHomeWithoutDecision(txDb, { transactionId, occurredAt: sale.occurredAt, now, ignoreWords: true });
    const theirs = home && (home.kind === "nobody" || (home.shares.length > 0
      && home.shares.every((share) => claimantIds.includes(share.userId) || sideIds.includes(share.userId))));
    const paid = [...input.paid.values()].some((value) => value === true);
    if (theirs && !paid && !(await othersCount(txDb, claim, sideIds)) && !(await isPotSale(txDb, transactionId, now))) {
      await refuseUnaskedReports(txDb, transactionId, input.paid, (line, report) =>
        line.alreadyIn == null && (claimantIds.includes(report.userId) || sideIds.includes(report.userId)));
      for (const one of [...same, ...other]) {
        if (!await updateSaleClaim(txDb, one.id, {
          state: "agreed", closedAt: now, silenceAt: null,
        }, now, { ifState: one.state })) throw new ConflictError("Доли изменились", { reason: "stale" });
      }
      made.push(...await settleAgreedReports(txDb, {
        claim: { ...claim, transactionId, claimantUserId: claim.claimantUserId }, sideIds, netIfNone: sale?.netMills ?? 0, by: input.by, paid: input.paid, at: now,
      }));
      return { outcome: "settled", made };
    }
    if (before.length === 0) {
      await toDecider(paid ? "paid" : "double");
      await othersToDecider(txDb, claim, now);
      return { outcome: "decider", made };
    }
  }
  if (before.length > 0 || decision) {
    // A counter take — the side of an unanswered take of the person takes it back — is their «Не согласен» to it: on a
    // day the ledger paid by that take, the paid report is never taken back by a word (review 2026-12, d) — the owner
    // decides (`paid`), as «Не согласен» to it would.
    const counters = before.filter((take) => take.answer === null && take.sideUserId !== null && claimantIds.includes(take.sideUserId) && isTake(take));
    const paidTake = await takePaidIn(txDb, transactionId, input.paid);
    await toDecider(counters.length > 0 && paidTake ? "paid" : "double");
    for (const take of counters) {
      made.push(...await disputeTakeWithin(txDb, take, {
        note: claim.claimantNote, answeredByUserId: input.by.actorUserId, door: input.by.door, by: input.by, paid: input.paid, now,
      }));
    }
    return { outcome: "decider", made };
  }
  // Someone else counts the sale too: the two alone cannot settle it — the decider.
  if (await othersCount(txDb, claim, sideIds)) {
    await toDecider();
    await othersToDecider(txDb, claim, now);
    return { outcome: "decider", made };
  }
  // The colleague's report of a day the ledger already paid counts the sale: that money is out, so nothing moves by a
  // word alone — the owner decides (owner, 2026-11-21). A day the ledger did not answer about is not known to be paid.
  if (await sidePaidFor(txDb, transactionId, sideIds, input.paid, claim.statement)) {
    await toDecider("paid");
    await othersToDecider(txDb, claim, now);
    return { outcome: "decider", made };
  }
  for (const one of same) await updateSaleClaim(txDb, one.id, { state: "agreed", closedAt: now, silenceAt: now }, now, { ifState: "asked" });
  await othersToDecider(txDb, claim, now);
  made.push(...await settleAgreedReports(txDb, {
    claim: { ...claim, transactionId, claimantUserId: claim.claimantUserId }, sideIds, netIfNone: 0, by: input.by, paid: input.paid, at: now, outcome: "taken",
  }));
  return { outcome: "settled", made };
}

/**
 * Whether a take of the sale was written into a report of a day the ledger said is paid (`paid`, by shift): a line it
 * settled (`agreed`) in such a report. Such a take is never undone by a word — its dispute is the owner's (`paid`).
 */
export async function takePaidIn(db: Database, transactionId: number, paid: ReadonlyMap<number, boolean | null>): Promise<boolean> {
  return (await listCurrentReportsOfSales(db, [transactionId])).some((report) => paid.get(report.shiftId) === true
    && report.lines.some((line) => line.transactionId === transactionId && line.settled === "agreed"));
}

/**
 * Whether a handed-in report of the side counts the sale on a day the ledger said is paid (`paid`, by shift), or a half
 * the side keeps would land in one (`sideReportOf`: their report of the sale at $0 changes too).
 */
async function sidePaidFor(
  db: Database, transactionId: number, sideIds: readonly number[], paid: ReadonlyMap<number, boolean | null>, statement: SaleClaimRow["statement"],
): Promise<boolean> {
  const reports = await listCurrentReportsOfSales(db, [transactionId]);
  if (reports.some((report) => sideIds.includes(report.userId) && paid.get(report.shiftId) === true
    && report.lines.some((line) => line.transactionId === transactionId && line.alreadyIn == null && line.amountMills > 0))) return true;
  const holding = reports.filter((report) => report.lines.some((line) => line.transactionId === transactionId && line.alreadyIn == null));
  const side = sideReportOf(holding, sideIds, transactionId);
  return statement === "share" && side !== undefined && paid.get(side.shiftId) === true;
}

/**
 * «Не согласен» to a take that stands, in the caller's transaction (the settlements' turn taken): the claim is the
 * decider's (`owner`, `disagree`, the side's line of why), the sale's home is computed again without the taker's word,
 * and every handed-in report the take settled goes back to what its draft says now — the side's to what the rule gives
 * them, the taker's to their word waiting for the decider (counting nothing, claiming what it claims). Today's dispute,
 * reached from a settled take (before 2026-11-21 a dispute after a day of silence left the reports as the silence made
 * them).
 */
async function disputeTakeWithin(
  txDb: Database,
  take: SaleClaimRow,
  input: { note: string | null; answeredByUserId: number | null; door: HandinDoor; by: SettleBy; paid: ReadonlyMap<number, boolean | null>; now: Date },
): Promise<MadeVersion[]> {
  const { now } = input;
  // A take written into a report of a day the ledger paid: the paid report is never taken back by a word — the owner
  // decides at once (`paid`), the reports stay as they are (review 2026-12, d), as «Не согласен» to it does.
  const paidTake = take.transactionId !== null && (await takePaidIn(txDb, take.transactionId, input.paid));
  const disputed = {
    answer: "disagree" as const, answerNote: input.note, answeredAt: now, answerDoor: input.door, answerRef: null, answeredByUserId: input.answeredByUserId,
    answeredByAgentKeyId: null, state: "owner" as const, escalatedAt: now, escalatedWhy: paidTake ? "paid" as const : "disagree" as const,
  };
  const written = await updateSaleClaim(txDb, take.id, disputed, now, { ifState: "agreed" });
  // The same take against their other login is disputed with it (`sameTakeOf`).
  if (written) for (const one of await sameTakeOf(txDb, take, ["agreed"])) if (isTake(one) && one.answer === null) await updateSaleClaim(txDb, one.id, disputed, now, { ifState: "agreed" });
  if (!written || take.transactionId === null) return [];
  const back = paidTake ? [] : await takeToRuleWithin(txDb, take, { outcome: "disputed", holds: (line) => line.settled === "agreed", by: input.by, paid: input.paid, now });
  // Disputed: the reports that count the sale hold it until the decision (review 2026-12, b).
  return [...back, ...await holdDisputedWithin(txDb, { transactionId: take.transactionId, claimId: take.id, by: input.by, paid: input.paid, now })];
}

/**
 * The taker's word back on their report's line, in the caller's transaction. While a take stood the rule's home was
 * theirs: «моя» was no word of their own sale's line (the draft sets it aside), and an edit of the comment or «Отмена»
 * of «Правка» may have cleared it. Disputed, the sale is «рядом» for them again and that word is what waits for the
 * decider: without it their line would say nothing, count nothing, and the pass would take the claim for withdrawn.
 */
async function takersWordBack(txDb: Database, claimId: number, now: Date): Promise<void> {
  const take = await findSaleClaim(txDb, claimId);
  if (take === null || take.claimantHandinId === null || take.transactionId === null || take.statement === null) return;
  const shareWith = take.statement === "share" ? take.shareWithUserId : null;
  const mark = (await listHandinMarks(txDb, take.claimantHandinId)).find((one) => one.transactionId === take.transactionId);
  if (mark !== undefined && mark.statement === take.statement && (mark.shareWithUserId ?? null) === shareWith) return;
  await setHandinMark(txDb, {
    handinId: take.claimantHandinId, transactionId: take.transactionId, statement: take.statement, shareWithUserId: shareWith,
    note: mark?.note ?? take.claimantNote, byUserId: take.claimantUserId, byAgentKeyId: null, at: now,
  });
}

/**
 * A take undone — disputed by the side, or taken back by the one who said it — in the caller's transaction (the
 * settlements' turn taken, the claim already written): the sale's home computed again, then every handed-in report whose
 * line of the sale `holds` goes back to what its draft says now (`reportsBackToDraft`, the path «по правилу» takes).
 */
async function takeToRuleWithin(
  txDb: Database,
  take: Pick<SaleClaimRow, "id" | "transactionId">,
  input: { outcome: "disputed" | "withdrawn"; holds: (line: HandinVersionLine) => boolean; by: SettleBy; paid: ReadonlyMap<number, boolean | null>; now: Date },
): Promise<MadeVersion[]> {
  if (take.transactionId === null) return [];
  const transactionId = take.transactionId;
  if (input.outcome === "disputed") await takersWordBack(txDb, take.id, input.now);
  // No handed-in report to follow (both still drafts): the home is computed again after the commit (`afterTakeSettled`).
  const held = (await listCurrentReportsOfSales(txDb, [transactionId]))
    .some((report) => report.lines.some((line) => line.transactionId === transactionId && input.holds(line)));
  if (!held) return [];
  // Defer pot reconciliation until post-commit refresh so we never invert lock order with `workboard_pots`.
  await refreshHomeWithin(txDb, (await listHandinSalesByIds(txDb, [transactionId]))[0]?.occurredAt ?? null, input.now, { deferPots: true });
  return reportsBackToDraft(txDb, {
    transactionId, holds: input.holds, madeFor: { kind: "claim", claimId: take.id, transactionId, outcome: input.outcome }, by: input.by, paid: input.paid, at: input.now,
  });
}

/**
 * «Отменить» of a word on a sale, in the caller's transaction (the settlements' turn taken, the claims withdrawn and the
 * person's word cleared before): every handed-in report whose line of the sale a take settled, or that holds a word
 * waiting, holds what its draft says now — the rule's share with the person's own words: a take's settlement undone, a
 * word waiting in a counted version gone (else the pass would make the claim again from it). `claimId` — the claim the
 * versions are made for.
 */
export async function wordTakenBackWithin(
  txDb: Database,
  input: { claimId: number; transactionId: number; by: SettleBy; paid: ReadonlyMap<number, boolean | null>; now: Date },
): Promise<MadeVersion[]> {
  return takeToRuleWithin(txDb, { id: input.claimId, transactionId: input.transactionId }, {
    outcome: "withdrawn", holds: (line) => line.settled === "agreed" || line.disputed, by: input.by, paid: input.paid, now: input.now,
  });
}

/**
 * «Спор» on a sale no decision stands on, in the caller's transaction (the settlements' turn taken, the claim written):
 * the ledger holds a payout on a decision's change (0452) or on a disputed line, so every handed-in report that counts
 * the sale on a day not paid says it is disputed now — a quiet version, its amount kept — as a take's dispute does. The
 * decision settles the line (`followDecision`), «По правилу» takes it back to the draft (`reportsBackToDraft`): either
 * clears it. A paid day is never written: that dispute is the owner's (`paid`).
 */
export async function disputedReportsWithin(
  txDb: Database,
  input: { transactionId: number; claimId: number; by: SettleBy; paid: ReadonlyMap<number, boolean | null>; now: Date },
): Promise<MadeVersion[]> {
  const { transactionId } = input;
  const made: MadeVersion[] = [];
  for (const report of await listCurrentReportsOfSales(txDb, [transactionId])) {
    const line = report.lines.find((one) => one.transactionId === transactionId);
    if (line === undefined || line.amountMills === 0 || line.disputed || input.paid.get(report.shiftId) === true) continue;
    const one = await settleReport(txDb, {
      shiftId: report.shiftId, transactionId, to: { line: { ...line, disputed: true } },
      madeFor: { kind: "claim", claimId: input.claimId, transactionId, outcome: "disputed" }, by: input.by, at: input.now,
      dayPaid: input.paid.get(report.shiftId) ?? null,
    });
    if (one !== null) made.push(one);
  }
  return made;
}

/**
 * A dispute gone to the decider in the caller's turn (`holdsPayout`: «Спор», a take or an answer disputed, a card
 * declined, a double count): with no decision on the sale, every handed-in report that counts it on a day not paid says
 * it is disputed now (`disputedReportsWithin`) — a decision holds it by the ledger's own trigger (review 2026-12, b).
 * `paid` — the ledger's word on the reports' days, asked before the turn.
 */
export async function holdDisputedWithin(
  txDb: Database,
  input: { transactionId: number; claimId: number; by: SettleBy; paid: ReadonlyMap<number, boolean | null>; now: Date },
): Promise<MadeVersion[]> {
  if ((await listActiveSaleDecisions(txDb, [input.transactionId])).has(input.transactionId)) return [];
  return disputedReportsWithin(txDb, input);
}

/** After a settlement's commit: the owner's matter of a paid day changed, and the sale's home computed again. */
export async function afterTakeSettled(app: ClaimsApp, made: readonly MadeVersion[], transactionId: number, now: Date): Promise<void> {
  await afterPaid(app, made, now);
  await refreshHomeOf(app, (await listHandinSalesByIds(app.db, [transactionId]))[0]?.occurredAt ?? null, now);
}

/**
 * A take the pass meets (one from a handed-in version, or one asked before takes settled at once): settled for the one
 * who said it in its own turn, the paid days read first. A sale of the pot is never settled between two chatters: the
 * owner's. The outcome; null — answered or moved meanwhile.
 */
async function settleTake(app: Pick<AppContext, "db" | "logger">, claim: SaleClaimRow, now: Date): Promise<"settled" | "decider" | null> {
  const { db } = app;
  if (claim.transactionId === null || claim.claimantUserId === null || claim.sideUserId === null) return null;
  if (await isPotSale(db, claim.transactionId, now)) {
    const moved = await updateSaleClaim(db, claim.id, { state: "owner", escalatedAt: now, escalatedWhy: "no_side" }, now, { ifState: "asked" });
    return moved ? "decider" : null;
  }
  // A ledger that cannot say leaves the take asked — counted for nobody yet — until a pass or a read of the board that
  // can; the rest of the pass goes on.
  let paid: ReadonlyMap<number, boolean | null>;
  try {
    paid = await paidDaysOfSale(app as ClaimsApp, claim.transactionId);
  } catch (error) {
    if (!(error instanceof ServiceUnavailableError)) throw error;
    app.logger.warn({ claimId: claim.id, err: error.message }, "sale claims: the ledger did not say whether the days are paid; the take waits");
    return null;
  }
  const by: SettleBy = { door: "workboard", actorUserId: claim.claimantUserId, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null };
  let done: Awaited<ReturnType<typeof settleTakeWithin>>;
  try {
    done = await db.transaction(async (tx) => {
      const txDb = tx as unknown as Database;
      await lockSaleSettlements(txDb);
      return settleTakeWithin(txDb, { claimId: claim.id, by, paid, now });
    });
  } catch (error) {
    // A report of the sale handed in since the ledger was asked (its day not known): the take waits for the next pass.
    if (!(error instanceof ConflictError && error.reason === "stale")) throw error;
    app.logger.warn({ claimId: claim.id }, "sale claims: a report of the sale appeared since the ledger was asked; the take waits");
    return null;
  }
  if (done !== null) await afterTakeSettled(app as ClaimsApp, done.made, claim.transactionId, now);
  return done?.outcome ?? null;
}

// ── The other side's answer ──────────────────────────────────────────────────

/**
 * Whether the side may answer now: asked; gone to the owner by silence (before the board) and not decided; or settled
 * for the one who said it without the side's answer (a take; before, a day's silence) — the side may still dispute,
 * with no deadline, or say «Понятно».
 */
const answerable = (claim: SaleClaimRow) => claim.kind === "claim" && claim.answer === null
  && (claim.state === "asked" || (claim.state === "owner" && claim.escalatedWhy === "silence") || (claim.state === "agreed" && claim.silenceAt !== null));

/**
 * `saleClaimAnswer`, `agentSaleClaimAnswer`: «Согласен» («Понятно» on a take: it stands as written, nothing moves)
 * settles it; «Не согласен» takes it to the decider — on a take, the reports it settled go back as well
 * (`disputeTakeWithin`'s path).
 */
export async function answerSaleClaim(
  app: ClaimsApp,
  actor: HandinActor,
  input: { claimId: number; answer: "agree" | "disagree"; note: string | null },
  now: Date = new Date(),
): Promise<{ claim: SaleClaim; savedAt: string }> {
  const { db } = app;
  const found = await findSaleClaim(db, input.claimId);
  if (found === null || found.sideUserId === null || found.kind !== "claim") throw new NotFoundError("No such claim");
  const side = await findHandinPersonOfUser(db, found.sideUserId);
  const sideIds = side?.userIds ?? [found.sideUserId];
  if (actor.kind === "person") {
    if (!sideIds.includes(actor.userId)) throw new ForbiddenError("Only the other side answers a claim");
  } else {
    if (found.pageId !== null && !actor.pageIds.includes(found.pageId)) throw new NotFoundError("Not found");
    if (actor.sourceRef === null) throw new BadRequestError("An answer «со слов» needs the message", { reason: "source_ref_required" });
    if (side?.telegramUserId == null || side.telegramUserId !== actor.telegramUserId) {
      throw new ConflictError("The message's sender is not this person", { reason: "sender_not_person" });
    }
  }
  if (side !== null && side.submitsShiftSince === null) throw new ForbiddenError("The shift report is not switched on for this person");
  // «Не согласен» is one press on the board: a line of why may come with it, never required. «Со слов» the person's
  // words are the answer: an agent's «Не согласен» carries them.
  const note = input.note === null || input.note.trim() === "" ? null : input.note.trim();
  if (actor.kind === "agent" && input.answer === "disagree" && note === null) throw new BadRequestError("«Не согласен» со слов needs the person's line of why", { reason: "note_required" });
  if (!answerable(found)) throw new ConflictError("This claim is already answered or decided", { reason: "claim_closed" });
  // «Согласен» never settles a sale of the pot between two chatters (its home stored or not): the owner decides it.
  if (input.answer === "agree" && found.transactionId !== null && (await isPotSale(db, found.transactionId, now))) {
    await updateSaleClaim(db, found.id, { state: "owner", escalatedAt: now, escalatedWhy: "no_side" }, now, { ifState: found.state });
    await runSaleClaims(app, now).catch(() => undefined);
    throw new ConflictError("A sale of the pot is the owner's to decide", { reason: "pot_sale" });
  }

  const door: HandinDoor = actor.kind === "agent" ? "telegram" : actor.door;
  const by: SettleBy = actor.kind === "person"
    ? { door, actorUserId: actor.userId, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null }
    : { door, actorUserId: null, agentKeyId: actor.agentKeyId, telegramMessageRef: actor.sourceRef, telegramSenderId: actor.telegramUserId };
  const made: MadeVersion[] = [];
  const sale = found.transactionId === null ? undefined : (await listHandinSalesByIds(db, [found.transactionId]))[0];
  // «Не согласен» of two chatters of the board may wait for Gengar first (`arbiterUntilFor`): the setting read now.
  const arbiterMinutes = input.answer === "disagree" ? await saleArbiterMinutesNow(app) : 0;
  // The ledger is asked before the turn whenever the claim names a sale (review 2026-12, d) — an agreement may make
  // versions, a dispute holds the reports and is the owner's on a paid day — strictly (`withPaidGuard`): a ledger that
  // cannot say refuses, never lets an answer into a paid day unseen nor sends a paid day's dispute to Gengar or the lead.
  const paid = found.transactionId === null ? new Map<number, boolean | null>()
    : await withPaidGuard(app, await listCurrentReportsOfSales(db, [found.transactionId]));
  // The sale had no home stored in the turn: Gengar's line computed it there, its pots kept for after the commit.
  let homeless = false;
  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await lockSaleSettlements(txDb);
    const claim = await findSaleClaim(txDb, input.claimId, { lock: true });
    if (claim === null || !answerable(claim)) throw new ConflictError("This claim is already answered or decided", { reason: "claim_closed" });
    // A question that became a take since it was read (a day of silence): its «Не согласен» would take the sale back
    // from reports whose days the ledger was not asked about strictly — read it again.
    if (input.answer === "disagree" && claim.state === "agreed" && found.state !== "agreed") {
      throw new ConflictError("The claim has changed: read it again", { reason: "stale" });
    }
    // A report the answer may write that appeared since the ledger was asked: its day is not known — read it again. An
    // agreement «пополам» writes the side's half into their report of the sale at $0 too.
    if (claim.transactionId !== null) {
      await refuseUnaskedReports(txDb, claim.transactionId, paid, (line, report) => countsOrDisputes(line)
        || (input.answer === "agree" && claim.statement === "share" && sideIds.includes(report.userId) && line.alreadyIn == null));
    }
    // The setting as it is in the turn (Gengar's line only when it was on before the ledger was asked too).
    const minutesInTurn = arbiterMinutes > 0 ? await saleArbiterMinutesNow({ db: txDb, config: app.config }) : 0;
    // Someone else counts the sale too (a holder of the other half): the two sides alone cannot settle it — the decider.
    const thirdHolds = input.answer === "agree" && (await othersCount(txDb, claim, sideIds));
    // «Не согласен» to a take a report of an already paid day counts (the taker was paid by it): the paid report is never
    // taken back by a word — the owner decides at once (line 3, `paid`), the reports stay as they are (the sale game).
    const paidTake = claim.state === "agreed" && input.answer === "disagree" && claim.transactionId !== null
      && (await takePaidIn(txDb, claim.transactionId, paid));
    // «Согласен» whose settlement would change a report of a paid day: nothing moves by a word alone — the owner's
    // (`paid`), the reports as they are (review 2026-12, R03).
    const paidAgree = input.answer === "agree" && !thirdHolds && claim.state !== "agreed" && claim.transactionId !== null && claim.claimantUserId !== null
      && (await agreementTouchesPaid(txDb, {
        claim: { ...claim, transactionId: claim.transactionId, claimantUserId: claim.claimantUserId }, sideIds, netIfNone: sale?.netMills ?? 0, paid,
      }));
    // A report of a paid day counts the sale: «Не согласен» is the owner's at once (`paid`), never the lead's nor Gengar's.
    const countedPaid = claim.transactionId !== null && (await listCurrentReportsOfSales(txDb, [claim.transactionId])).some((report) => paid.get(report.shiftId) === true
      && report.lines.some((line) => line.transactionId === claim.transactionId && countsOrDisputes(line)));
    const paidDay = paidTake || paidAgree || (input.answer === "disagree" && countedPaid);
    // A dispute of two chatters of the board on a day not paid goes to Gengar first (line 2, `arbiter_until`); a paid
    // day's, a third holder's — the decider's at once (line 3).
    const disagreed = input.answer === "disagree" && !paidDay;
    if (disagreed && minutesInTurn > 0 && claim.transactionId !== null) homeless = (await listHandinSalesByIds(txDb, [claim.transactionId]))[0]?.home == null;
    const arbiterUntil = !disagreed ? null : await arbiterUntilFor(txDb, {
      minutes: minutesInTurn, claim: { ...claim, answer: "disagree", escalatedWhy: "disagree" }, dayPaid: countedPaid, now,
    });
    const agrees = input.answer === "agree" && !thirdHolds && !paidAgree;
    const answered = {
      answer: input.answer, answerNote: note, answeredAt: now, answerDoor: door, answerRef: actor.kind === "agent" ? actor.sourceRef : null,
      answeredByUserId: actor.kind === "person" ? actor.userId : null, answeredByAgentKeyId: actor.kind === "agent" ? actor.agentKeyId : null,
      ...(agrees ? { state: "agreed" as const, closedAt: now }
        : { state: "owner" as const, escalatedAt: now, escalatedWhy: thirdHolds ? "double" as const : paidDay ? "paid" as const : "disagree" as const, arbiterUntil }),
    };
    await updateSaleClaim(txDb, claim.id, answered, now);
    // The answer to a take is the answer to the same take against the person's other login (`sameTakeOf`): its notice
    // closes with this one, and a dispute leaves no half of the take standing.
    if (claim.state === "agreed") {
      for (const one of await sameTakeOf(txDb, claim, ["agreed"])) if (isTake(one) && one.answer === null) await updateSaleClaim(txDb, one.id, answered, now, { ifState: "agreed" });
    }
    if (thirdHolds) await othersToDecider(txDb, claim, now);
    // Gone to the decider: the reports that count the sale hold it until the decision (review 2026-12, b) — after a take
    // disputed went back to the rule, so the versions it makes hold it too.
    const hold = async () => {
      if (agrees || claim.transactionId === null) return;
      made.push(...await holdDisputedWithin(txDb, { transactionId: claim.transactionId, claimId: claim.id, by, paid, now }));
    };
    // A paid day's take disputed: nothing goes back, the owner decides.
    if (paidTake) {
      await hold();
      return;
    }
    // «Не согласен» to a take already counted (or settled by a day of silence), or a third holder met at «Понятно»: the
    // sale is back with the one the rule gives it to until the decision, the taker's line waits — every report the
    // settlement made follows by a version.
    if (claim.state === "agreed" && (input.answer !== "agree" || thirdHolds)) {
      // A report holding the sale that appeared after the ledger was asked: its day is not known — read it again.
      if (claim.transactionId !== null) {
        await refuseUnaskedReports(txDb, claim.transactionId, paid, (line) => line.settled === "agreed" || countsOrDisputes(line));
      }
      made.push(...await takeToRuleWithin(txDb, claim, { outcome: "disputed", holds: (line) => line.settled === "agreed", by, paid, now }));
      await hold();
      return;
    }
    if (!agrees || claim.transactionId === null || claim.claimantUserId === null) {
      await hold();
      return;
    }
    await othersToDecider(txDb, claim, now);
    // Agreed: every report that counts the sale gets what the agreement gives — the claimant all (or a half), the side none (or the other half).
    made.push(...await settleAgreedReports(txDb, {
      claim: { ...claim, transactionId: claim.transactionId, claimantUserId: claim.claimantUserId }, sideIds, netIfNone: sale?.netMills ?? 0, by, paid, at: now,
    }));
  });
  await afterPaid(app, made, now);
  // The home again after an agreement or a take undone (the rule's marks changed), or one Gengar's line computed in the
  // turn for a sale with none stored (its pots kept for after the commit; review 2026-12, 13).
  if (input.answer === "agree" || found.state === "agreed" || homeless) await refreshHomeOf(app, sale?.occurredAt ?? null, now);
  await runSaleClaims(app, now).catch((error: unknown) => {
    app.logger.warn({ claimId: input.claimId, err: error instanceof Error ? error.message : String(error) }, "sale claims: the pass after an answer failed; the next one will");
  });
  const claim = (await findSaleClaim(db, input.claimId))!;
  const [wire] = await claimWires(db, [claim]);
  return { claim: wire!, savedAt: now.toISOString() };
}

// ── The owner's decision ─────────────────────────────────────────────────────

function requireOwnerSession(principal: HumanAuthPrincipal) {
  if (principal.user.role !== "owner" || isNarrowPrincipal(principal)) throw new ForbiddenError("Only the owner decides");
}

/**
 * Who decides a dispute (products package T): `deciderOf` over the dispute's model and sides. Two chatters' «чья
 * продажа» — the lead of the model's team (not a side); a sale with no colleague to ask (the pot's, nobody's) and a
 * question carried over from the ledger — the owner.
 */
export function disputeDeciderOf(facts: TeamFacts, claims: readonly SaleClaimRow[], pageId: number | null, potSale = false): Decider {
  // A sale of the pot is the owner's whoever claims it («по общаку решаю я»); so is a take on a day already paid — the
  // money is out, and only the owner pays.
  const kind = potSale || claims.some((claim) => claim.sideUserId === null || claim.kind === "imported" || claim.kind === "question" || claim.escalatedWhy === "paid")
    ? "pot" : "dispute";
  const sides = personsOfLogins(facts, claims.flatMap((claim) => [claim.claimantUserId, claim.sideUserId]));
  return deciderOf(facts, modelOfPageId(facts, pageId ?? claims.find((claim) => claim.pageId !== null)?.pageId ?? null), kind, sides);
}

function disputeOwnerOf(facts: TeamFacts, claims: readonly SaleClaimRow[], pageId: number | null, potSale = false): { owner: MatterOwner; money: boolean } {
  const decider = disputeDeciderOf(facts, claims, pageId, potSale);
  return decider.kind === "team_lead" ? { owner: { userId: decider.userId }, money: false } : { owner: { role: "owner" }, money: true };
}

/** The owner, or the lead who decides this dispute by `disputeDeciderOf`; anyone else is refused. */
async function requireDisputeDecider(app: ClaimsApp, principal: HumanAuthPrincipal, claims: readonly SaleClaimRow[]) {
  if (principal.user.role === "owner" && !isNarrowPrincipal(principal)) return;
  if (isNarrowPrincipal(principal)) throw new ForbiddenError("Only the owner decides");
  const facts = await teamFactsFor(app);
  const transactionId = claims.find((claim) => claim.transactionId !== null)?.transactionId ?? null;
  const potSale = transactionId !== null && (await listHandinSalesByIds(app.db, [transactionId]))[0]?.home?.home === "pot";
  const decider = disputeDeciderOf(facts, claims, null, potSale);
  const me = personOfLogin(facts, principal.user.id);
  if (decider.kind !== "team_lead" || me === null || decider.personId !== me) throw new ForbiddenError("Only the owner decides");
}

/** The two people of a sale's dispute: the first claim's claimant, its side (null — none). */
function partiesOf(claims: readonly SaleClaimRow[]): { first: number | null; second: number | null } {
  const lead = claims.find((claim) => claim.state === "owner") ?? claims[0];
  return { first: lead?.claimantUserId ?? null, second: lead?.sideUserId ?? null };
}

/**
 * `saleDisputeDecide`: to the first, to the second, in halves, to nobody (who, when and why kept); every counting report
 * follows. `via` — the owner's agent door (owner-agent-door.ts `sale.dispute`), the owner as `principal`: what it writes
 * names the key and the owner it acts for (`ownerAgentSettleBy`, the decision's `agent_key_id`, an audit row when no
 * decision is written); absent — the decider's own press in Workboard. `ofClaim` (with the sale) — the claim the decider
 * named: it must be open among the sale's, in the decision's turn too, else 409 `claim_closed` (a closed claim never
 * decides a newer one). `supersedes` — the active decision the decider names as replaced (null — none): a decision
 * written over another unnamed is 409 `decision_exists`; absent — not asked (Workboard's window shows the decision and
 * no buttons). The answer names the decision written (`decisionId`, null — none).
 */
export async function decideSaleDispute(
  app: ClaimsApp,
  principal: HumanAuthPrincipal,
  input: {
    transactionId?: number | undefined; claimId?: number | undefined; ofClaim?: number | undefined;
    outcome: OwnerOutcome | "dismiss" | "pot" | "return" | "give" | "split" | "rule"; note: string | null;
    shares?: ReadonlyArray<{ userId: number; percent: number }> | undefined; seenSides?: readonly number[] | undefined; pot?: string | undefined;
    supersedes?: number | null | undefined;
  },
  now: Date = new Date(),
  via?: OperatorContext,
): Promise<{ decided: boolean; decisionId: number | null; versions: Array<{ shiftId: number; version: number }>; savedAt: string }> {
  const { db } = app;
  const by: SettleBy = via === undefined
    ? { door: "workboard", actorUserId: principal.user.id, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null }
    : ownerAgentSettleBy(via);
  const stale = () => new ConflictError("The dispute has changed: read it again", { reason: "claim_closed" });
  // What the decider names as replaced, against the decision active now (`supersedes` absent: not asked).
  const requireNamed = (active: number | null) => {
    if (input.supersedes === undefined) return;
    if (active !== null && input.supersedes !== active) {
      throw new ConflictError(`The sale has an active decision ${active}: name it in supersedes`, { reason: "decision_exists" });
    }
    if (active === null && input.supersedes !== null) throw new ConflictError("The decision it replaces is not active", { reason: "not_active" });
  };
  const claims = input.transactionId !== undefined
    ? await listSaleClaims(db, { transactionIds: [input.transactionId] })
    : await listSaleClaims(db, { ids: [input.claimId!] });
  const open = claims.filter((claim) => claim.state === "owner" || claim.state === "asked" || claim.state === "agreed");
  if (input.ofClaim !== undefined && !open.some((claim) => claim.id === input.ofClaim)) throw stale();
  // A sale its holder gave to the pot: the owner's three answers (the pot is always his: `deciderOf` kind pot).
  const offer = open.length === 0 && input.transactionId !== undefined ? await potOfferOf(db, input.transactionId) : null;
  if (offer !== null) {
    if (principal.user.role !== "owner" || principal.narrowDeviceTokenId !== undefined) throw new ForbiddenError("Only the owner decides");
    if (input.outcome !== "pot" && input.outcome !== "return" && input.outcome !== "nobody") throw new BadRequestError("A sale given to the pot takes «В общак», «Вернуть» or «Никому»", { reason: "pot_offer" });
    // An open offer is a sale with no active decision (`listOpenPotOffers`); in its turn, `decidePotOffer` reads that again.
    requireNamed(null);
    return decidePotOffer(app, principal, { offer, outcome: input.outcome, note: input.note, pot: input.pot ?? null, by, ledgerMarker: via === undefined }, now);
  }
  if (input.outcome === "return") throw new BadRequestError("Only a sale given to the pot takes this answer", { reason: "not_pot_offer" });
  if (principal.user.role !== "owner" && open.length === 0) throw new ForbiddenError("Only the owner decides");
  await requireDisputeDecider(app, principal, open);
  if (!open.length && claims.length) throw stale();
  if (open.length === 0) throw new NotFoundError("No dispute of this sale waits for a decision");
  const transactionId = input.transactionId ?? open[0]!.transactionId;
  // While Gengar holds the sale's dispute (`arbiterHolds`, the one word every door reads) it is not the decider's yet:
  // the decision waits for his deadline, as the decider's matter does.
  if (transactionId !== null) {
    const onLine = await listSaleClaims(db, { transactionIds: [transactionId], states: ["asked", "owner"], limit: null });
    if (arbiterHolds(onLine, await saleArbiterMinutesNow(app), now)) {
      const until = new Date(Math.min(...onLine.map((claim) => claim.arbiterUntil!.getTime())));
      throw new ConflictError(`Спор у Генгара до ${moscowClock(until)}: решить его можно после`, { reason: "arbiter" });
    }
  }
  const note = input.note === null || input.note.trim() === "" ? null : input.note.trim();
  // Why a question was closed without a decision: kept on the claim (`close_note`, which a fan's erasure clears), never in the audit.
  const closeNote = note === null ? {} : { closeNote: note };
  const activeDecisionId = async (db: Database) => transactionId === null ? null
    : (await listActiveSaleDecisions(db, [transactionId])).get(transactionId)?.id ?? null;
  const observedDecision = await activeDecisionId(db);
  const claimsNow = (txDb: Database, states?: readonly ("asked" | "owner" | "agreed")[]) => listSaleClaims(txDb, {
    ...(input.transactionId === undefined ? { ids: [input.claimId!] } : { transactionIds: [input.transactionId] }),
    ...(states === undefined ? {} : { states }), limit: null,
  });
  const requireOpen = async (txDb: Database) => {
    const current = await claimsNow(txDb, ["asked", "owner", "agreed"]);
    if (current.length !== open.length || open.some((one) => !current.some((row) => row.id === one.id && row.state === one.state))
      || await activeDecisionId(txDb) !== observedDecision) throw stale();
    await requireDisputeDecider({ ...app, db: txDb }, principal, current);
    return {};
  };
  if (input.outcome === "dismiss") {
    if (open.some((claim) => claim.kind !== "imported" && claim.kind !== "question")) throw new BadRequestError("Only a question closes without a decision", { reason: "not_imported" });
    // Named (null: none), as «Оставить по правилу»: a window that showed another decision closes nothing over one made meanwhile.
    requireNamed(observedDecision);
    await db.transaction(async (tx) => {
      const txDb = tx as unknown as Database;
      await lockSaleSettlements(txDb);
      await requireOpen(txDb);
      for (const claim of open) {
        if (!await updateSaleClaim(txDb, claim.id, { state: "decided", closedAt: now, ...closeNote }, now, { ifState: claim.state })) throw stale();
      }
      if (via !== undefined) {
        await recordOwnerWrite(txDb, via.onBehalfOfUserId, via, "sale.dispute_closed", { transactionId, claimIds: open.map((claim) => claim.id), outcome: "dismiss" });
      }
    });
    await runSaleClaims(app, now).catch(() => undefined);
    return { decided: false, decisionId: null, versions: [], savedAt: now.toISOString() };
  }
  if (transactionId === null) throw new BadRequestError("Tie the question to its sale first", { reason: "needs_link" });
  // The sides now, as the window computes them (`disputeSidesNow`): a button names a person among them, and a window
  // read before the sides changed is refused — the decider reads it again.
  // The same claims the window computes its sides from (every one but a withdrawn one: a decided question too), so the
  // sides it showed are compared with like (review round 3, 2); only the open ones are written below.
  const now_ = await disputeSidesNow(app, claims.filter((claim) => claim.state !== "withdrawn"), now);
  const sides = now_.sides;
  const sidesChanged = () => new ConflictError("The dispute's sides changed: read it again", { reason: "sides_changed" });
  if (input.seenSides !== undefined && (input.seenSides.length !== sides.length || input.seenSides.some((id) => !sides.includes(id)))) {
    throw sidesChanged();
  }
  // An answer that names its people is read again in the decision's turn: a side who stopped being one while the
  // decision waited for it (a holder no more, a claim withdrawn) is 409 then, nothing written.
  const sidesStill = async (txDb: Database) => {
    if (!["give", "split", "first", "second", "half"].includes(input.outcome)) return;
    const again = await disputeSidesNow({ ...app, db: txDb }, (await claimsNow(txDb)).filter((claim) => claim.state !== "withdrawn"), now);
    if (again.sides.length !== sides.length || again.sides.some((id) => !sides.includes(id))) throw sidesChanged();
  };
  // «Оставить по правилу» too: a window that showed another decision, or none, never cancels a verdict made meanwhile.
  requireNamed(observedDecision);
  if (input.outcome === "rule") {
    // «По правилу»: the questions are closed and the sale is as the rule has it — no decision is recorded, so a later fact
    // still moves it by the rule. Every handed-in report holding the sale holds what the rule gives its person now — one an
    // agreement or a silence had settled, one whose line waited for this answer (a card the person disagreed with) — by
    // the path a cancelled decision takes (review round 3, 1): in the settlements' turn, the paid days asked before. A line
    // that already counts what the rule gives is left as it is (`settleReport` makes no version then).
    // Over a move or a verdict the stored home is the decision's: the rule's own holder is read without it.
    const overGame = observedDecision !== null && [1, 2].includes((await listActiveSaleDecisions(db, [transactionId])).get(transactionId)?.line ?? 0);
    // Over a move or a verdict: the rule's own home without it, read first (a rule that gives the sale to nobody or the
    // pot is no answer «по правилу»: the decider decides it).
    const ruleHome = overGame && now_.sale !== undefined ? await ruleHomeWithoutDecision(db, { transactionId, occurredAt: now_.sale.occurredAt, now }) : null;
    const noRuleOwner = overGame
      ? ruleHome === null || ruleHome.kind === "pot" || ruleHome.shares.length === 0
      : now_.pot || (now_.sale?.home?.shares.length ?? 0) === 0;
    if (noRuleOwner) throw new BadRequestError("The rule gives this sale to nobody: decide it", { reason: "no_rule_owner" });
    // Asked strictly (review 2026-12, 7): a ledger that cannot say refuses (503), never writes a paid day unseen.
    const paid = await withPaidGuard(app, await listCurrentReportsOfSales(db, [transactionId]));
    const made: MadeVersion[] = [];
    await db.transaction(async (tx) => {
      const txDb = tx as unknown as Database;
      await lockSaleSettlements(txDb);
      await requireOpen(txDb);
      // «По правилу» over a move of the chatters or Gengar's verdict (line 1 or 2, the sale game): that decision ends here,
      // in the same turn — else it would go on ruling the sale over the decider's word. The owner's own decision (line 3,
      // or one from before the lines) is not a dispute's to undo.
      const active = (await listActiveSaleDecisions(txDb, [transactionId])).get(transactionId);
      if (active !== undefined && (active.line === 1 || active.line === 2)) {
        // The rule without it, read again in the turn: a rule that gives the sale to nobody or the pot cancels nothing.
        const again = now_.sale === undefined ? null : await ruleHomeWithoutDecision(txDb, { transactionId, occurredAt: now_.sale.occurredAt, now });
        if (again === null || again.kind === "pot" || again.shares.length === 0) throw new BadRequestError("The rule gives this sale to nobody: decide it", { reason: "no_rule_owner" });
        if (!(await cancelSaleDecision(txDb, { id: active.id, note: "По правилу", at: now }))) throw stale();
        await closeDeclinedDeliveryMatters(txDb, [active.id], now);
      }
      // The questions close. A settlement of two sides that stands (a take, an agreement) is no question: it is part of
      // what the rule has now — the home the window showed for this answer — and stays, with what it gives.
      const closing = (await listSaleClaims(txDb, { transactionIds: [transactionId] })).filter((claim) => claim.state === "owner" || claim.state === "asked");
      for (const claim of closing) {
        if (!await updateSaleClaim(txDb, claim.id, { state: "decided", closedAt: now, ...closeNote }, now, { ifState: claim.state })) throw stale();
      }
      if (via !== undefined) {
        await recordOwnerWrite(txDb, via.onBehalfOfUserId, via, "sale.dispute_closed", { transactionId, claimIds: closing.map((claim) => claim.id), outcome: "rule" });
      }
      // Defer pot reconciliation until post-commit refresh so we never invert lock order with `workboard_pots`.
      await refreshHomeWithin(txDb, now_.sale?.occurredAt ?? null, now, { deferPots: true });
      made.push(...await reportsBackToDraft(txDb, {
        transactionId, holds: () => true, madeFor: { kind: "claim", claimId: (closing[0] ?? open[0]!).id, transactionId, outcome: "rule" }, by, paid, at: now,
      }));
    });
    await refreshHomeOf(app, now_.sale?.occurredAt ?? null, now);
    await afterPaid(app, made, now);
    await runSaleClaims(app, now).catch(() => undefined);
    return { decided: false, decisionId: null, versions: made.map((one) => ({ shiftId: one.shiftId, version: one.version })), savedAt: now.toISOString() };
  }
  // The decision by the people it names: the shares sent (a button of the window), or a client before that read in the
  // window's own order (`first` — its first side, `second` — its second, `half` — the two).
  const among = (userId: number) => {
    if (!sides.includes(userId)) throw new ConflictError("This person is not a side of the dispute now: read it again", { reason: "sides_changed" });
    return userId;
  };
  let decision: { kind: "split" | "nobody" | "pot"; shares: Array<{ userId: number; percent: number }>; pot: string | null; outcome: "first" | "half" | "nobody" | "said"; made: "first" | "half" | "split" | "nobody" | "pot" };
  // The pot the decision was checked into, checked again in its turn (`recheckPotDecisionTarget`).
  let potCheck: { input: Parameters<typeof recheckPotDecisionTarget>[1]; target: Awaited<ReturnType<typeof validatePotDecisionTarget>> } | null = null;
  const sent = input.shares ?? [];
  switch (input.outcome) {
    case "first":
    case "second":
    case "give": {
      const userId = input.outcome === "give" ? sent.length === 1 && sent[0]!.percent === 100 ? sent[0]!.userId : null : sides[input.outcome === "first" ? 0 : 1] ?? null;
      if (userId === null) throw new BadRequestError("«целиком» names one person", { reason: "no_parties" });
      decision = { kind: "split", shares: [{ userId: among(userId), percent: 100 }], pot: null, outcome: "first", made: "first" };
      break;
    }
    case "half": {
      const two = [sides[0], sides[1]];
      if (two[0] === undefined || two[1] === undefined || two[0] === two[1]) throw new BadRequestError("«пополам» names two people", { reason: "no_second" });
      const [low, high] = [among(two[0]), among(two[1])].sort((a, b) => a - b) as [number, number];
      decision = { kind: "split", shares: [{ userId: low, percent: 50 }, { userId: high, percent: 50 }], pot: null, outcome: "half", made: "half" };
      break;
    }
    case "split": {
      // Any whole percents of 100 among the sides (line 3, the sale game): 50/50, 70/30, 33/33/34. The shares are checked
      // whole by `applySaleDecision` (`validateShares`) and split to the mill by the largest remainder (`splitShares`).
      if (sent.length < 2 || new Set(sent.map((one) => one.userId)).size !== sent.length || sent.some((one) => one.percent < 1 || one.percent > 99)) {
        throw new BadRequestError("«поделить» names two people or more, each a part of 1 to 99%", { reason: "no_second" });
      }
      const shares = sent.map((one) => ({ userId: among(one.userId), percent: one.percent })).sort((a, b) => a.userId - b.userId);
      const halves = shares.length === 2 && shares.every((one) => one.percent === 50);
      decision = { kind: "split", shares, pot: null, outcome: halves ? "half" : "said", made: halves ? "half" : "split" };
      break;
    }
    case "pot": {
      const requestedPot = input.pot !== undefined && input.pot.trim() !== "" ? input.pot.trim() : null;
      if (!now_.pot && requestedPot === null) throw new BadRequestError("Only a sale of the pot stays in the pot", { reason: "not_pot" });
      if (requestedPot === POT_OBSHAK) throw potMarkerNamed();
      let potCode: string = requestedPot ?? POT_OBSHAK;
      if (now_.sale !== undefined) {
        const target = { pageId: now_.sale.pageId, pageLabel: now_.sale.pageLabel, day: moscowDay(now_.sale.occurredAt.getTime()), isTest: realmOf(principal) === "test" };
        const validated = await validatePotDecisionTarget(app, {
          ...target,
          requestedPot,
          fallbackHomePot: now_.sale.home?.pot ?? null,
          fallbackReason: now_.sale.home?.reason ?? null,
        }, { ledgerMarker: via === undefined });
        potCode = validated.potCode;
        potCheck = { input: target, target: validated };
      }
      decision = { kind: "pot", shares: [], pot: potCode, outcome: "said", made: "pot" };
      break;
    }
    default:
      decision = { kind: "nobody", shares: [], pot: null, outcome: "nobody", made: "nobody" };
  }
  const sale = now_.sale;
  const checked = potCheck;
  const applied = await applySaleDecision(app, {
    transactionId,
    insert: {
      kind: decision.kind, shares: decision.shares, pot: decision.pot, outcome: decision.outcome, note, decidedByUserId: principal.user.id, decidedAt: now,
      saidBy: null, source: "dispute", ledgerDecisionId: null, ledgerRef: null, agentKeyId: by.agentKeyId,
      // The decider's word: line 3, final (the sale game).
      line: 3,
    },
    first: async (txDb) => {
      await requireOpen(txDb);
      await sidesStill(txDb);
      if (checked !== null) await recheckPotDecisionTarget(txDb, checked.input, checked.target);
      return {};
    },
    madeFor: () => ({ kind: "claim", claimId: open[0]!.id, transactionId, outcome: decision.made }),
    by,
    // A sale before the rule's first day: for the record only (the window promised as much).
    historyOnly: sale !== undefined && (sale.home?.home === "before_rule" || (sale.home === null && sale.occurredAt.getTime() < SALE_RULE.since)),
  }, sale, now);
  return { decided: true, decisionId: applied.decisionId, versions: applied.versions.map((one) => ({ shiftId: one.shiftId, version: one.version })), savedAt: now.toISOString() };
}

/**
 * A decision on a sale, written and followed (review R2b-3b): the active one before it superseded, every open claim and
 * question of the sale decided with it, every handed-in report holding the sale given what the decision gives its person
 * (a new version, settled; the ledger asked about paid days before any lock), the sale's home computed again and the
 * matters closed by the claims' pass. The owner's decision of a dispute and a decision recorded «со слов» through the
 * agent's door both go here, so they behave the same.
 *
 * Everything is read where it is written: in the transaction, in the sale settlements' turn (`lockSaleSettlements`) —
 * the claims open then, the reports handed in then, the people's logins then — never what was read before the wait for
 * the ledger. A share is its person's by any of their logins (`settledShareOf`, the one a later draft counts by); a
 * line another report of the person already holds stays at nothing here.
 */
export async function applySaleDecision(
  app: ClaimsApp,
  input: {
    transactionId: number;
    insert: Omit<SaleDecisionInsert, "transactionId" | "pageId" | "ruleHome">;
    /** Why the reports' new versions were made. */
    madeFor: (decisionId: number | null) => HandinVersionMadeFor;
    by: SettleBy;
    /**
     * The caller's own checks, run first in the decision's transaction, before anything is written (the agent's door:
     * what the decision replaces and what it answers, read there). It throws to refuse. What it returns the decision
     * takes with it: `supersedes` — another decision it replaces (one with no sale: the sale's own active one is
     * superseded by the write itself), `answers` — a question it closes that the sale's open claims do not hold.
     */
    first?: (txDb: Database) => Promise<{ supersedes?: number | null; answers?: number | null }>;
    /** The caller's own write right after the decision is inserted, in its transaction (the decision's id). */
    after?: (txDb: Database, decisionId: number) => Promise<void>;
    /**
     * `refuse` — a decision of the chatters' own (a line-1 move, its undo): never on a paid day. The ledger is asked of
     * every report holding the sale before the turn; one it said paid is 409 `day_paid`, and one that appeared after the
     * read (its day not asked) is 409 `stale`. Absent — the owner's way: a paid day's report gets its version and the
     * owner's matter «после выплаты».
     */
    paidPolicy?: "refuse";
    /**
     * A sale before the rule's first day: the decision is kept for the record only — its questions close, no share is
     * delivered and no report gets a version (the window says «отчёты и выплаты не изменятся»).
     */
    historyOnly?: boolean;
    /**
     * A decision written again as it was (a move's undo restoring what it replaced): its shares are not checked again
     * (they stood), and it rewrites what the move had settled at $0 as well (`cancelWrites`) — asked of the ledger too.
     */
    restoring?: boolean;
  },
  sale: HandinSaleRow | undefined,
  now: Date,
): Promise<{ decisionId: number | null; versions: MadeVersion[] }> {
  const { db } = app;
  const { transactionId } = input;
  const made: MadeVersion[] = [];
  // The shares in one order (by login), checked: whole percents of 100, one share a person, none worth nothing.
  const shares = [...input.insert.shares].sort((a, b) => a.userId - b.userId);
  const restoring = input.restoring === true;
  if (input.insert.kind === "split" && !restoring) {
    const people = await listHandinPeopleOfUsers(db, shares.map((share) => share.userId));
    const refused = validateShares(shares, { net: sale?.netMills ?? null, personOf: (userId) => people.get(userId)?.personId ?? null });
    if (refused !== null) throw new BadRequestError(`The shares are not valid: ${refused}`, { reason: refused });
  }
  // A decision writes only into reports that already hold the sale: their days are the only ones asked of the ledger. A
  // chatters' move asks only of the reports it changes, and a ledger that cannot say refuses it (503 `ledger_unavailable`).
  const holding = await listCurrentReportsOfSales(db, [transactionId]);
  // A report the decision leaves as it is (a third holder whose settled share stays the same) is no write: not asked.
  const holders = await listHandinPeopleOfUsers(db, holding.map((report) => report.userId));
  const writes = (line: HandinVersionLine, report: CurrentReport) => {
    if (!(restoring ? cancelWrites(line) : countsOrDisputes(line))) return false;
    if (line.settled !== "owner") return true;
    const logins = holders.get(report.userId)?.userIds;
    if (logins === undefined) return true;
    const next = settledShareOf({ netMills: sale?.netMills ?? line.netMills, userIds: new Set(logins), decision: { kind: input.insert.kind, shares }, agreed: [] })?.amountMills ?? 0;
    return next !== line.amountMills;
  };
  // Asked strictly on every path but the record's (review 2026-12, 7): a ledger that cannot say refuses (503), never lets
  // a decision write into a day that may be paid unseen — the owner's way too (its matter «после выплаты» needs the word).
  const paid = input.historyOnly === true ? new Map<number, boolean | null>()
    : await withPaidGuard(app, input.paidPolicy === "refuse" ? reportsWritten(holding, transactionId, writes) : holding);
  if (input.paidPolicy === "refuse") refusePaidDays(paid);
  let decisionId: number | null = null;
  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await lockSaleSettlements(txDb);
    const also = (await input.first?.(txDb)) ?? {};
    // The sale as it stands in the turn: a net, a page or a moment corrected since it was read (before the ledger's
    // HTTP) is 409 `stale` — the reports and the deliveries would count the old one. What the turn reads (a home the
    // caller's own check computed in it: `planMove`, Gengar's line) is what the decision binds, records and follows
    // (review 2026-12, f).
    let current = sale;
    if (sale !== undefined) {
      const fresh = (await listHandinSalesByIds(txDb, [transactionId]))[0];
      if (fresh === undefined || fresh.netMills !== sale.netMills || fresh.pageId !== sale.pageId || fresh.occurredAt.getTime() !== sale.occurredAt.getTime()) {
        throw new ConflictError("The sale has changed: read it again", { reason: "stale" });
      }
      current = fresh;
    }
    if (input.paidPolicy === "refuse") await refuseUnaskedReports(txDb, transactionId, paid, writes);
    const standing = (await listActiveSaleDecisions(txDb, [transactionId])).get(transactionId);
    const replacedIds = standing === undefined ? [] : [standing.id];
    if (also.supersedes != null) replacedIds.push(also.supersedes);
    // Where the sale's holders keep it in an open draft now, read before the decision replaces what stands.
    const held = current === undefined || input.historyOnly === true || input.insert.kind !== "split" ? new Map<number, number>()
      : await draftHoldersOf(txDb, {
        active: standing, homeShares: current.home?.shares ?? [], pageLabel: current.pageLabel, occurredAt: current.occurredAt, modelOf: modelOfCatalog(await pageCatalog(txDb)),
      });
    const saved = await insertSaleDecision(txDb, { ...input.insert, shares, transactionId, pageId: current?.pageId ?? null, ruleHome: current?.home?.home ?? null }, now);
    decisionId = saved?.id ?? null;
    if (saved !== null) await input.after?.(txDb, saved.id);
    if (saved !== null && input.historyOnly !== true) {
      await scheduleSaleDeliveries(txDb, saved);
      await keepHoldersInDraft(txDb, { decisionId: saved.id, held });
    }
    if (also.supersedes != null && !(await supersedeSaleDecision(txDb, { id: also.supersedes, at: now }))) {
      throw new ConflictError("The decision it replaces is not active", { reason: "not_active" });
    }
    await closeDeclinedDeliveryMatters(txDb, replacedIds, now);
    made.push(...await followDecision(txDb, {
      transactionId, decisionId, decision: { kind: input.insert.kind, shares }, answers: also.answers ?? null,
      madeFor: input.madeFor(decisionId), by: input.by, at: now, paid, saleNet: current?.netMills ?? 0,
      sale: current, ruleHome: current?.home?.home ?? null, historyOnly: input.historyOnly === true, restoring,
    }));
  });
  await afterPaid(app, made, now);
  await refreshHomeOf(app, sale?.occurredAt ?? null, now);
  await runSaleClaims(app, now).catch((error: unknown) => {
    app.logger.warn({ transactionId, err: error instanceof Error ? error.message : String(error) }, "sale claims: the pass after a decision failed; the next one will");
  });
  return { decisionId, versions: made };
}

/**
 * Whether a handed-in report's line of a sale really holds money or a dispute, so a decision updates it in place
 * (predicate B of the sale game): it counts something, or it is disputed. An empty «Рядом» at $0, a «не моё» at $0 and
 * an old settlement at $0 do not: a share that comes to that person lands in their open shift, never in the closed
 * report. Pure.
 */
export function countsOrDisputes(line: Pick<HandinVersionLine, "amountMills" | "disputed">): boolean {
  return line.amountMills !== 0 || line.disputed;
}

/**
 * In the caller's transaction (the settlements' turn taken), a decision that rules a sale from now is followed: every
 * claim and question of the sale open now is decided with it (and `answers`, a question the sale's own do not hold),
 * and every handed-in report whose line of the sale counts or disputes it (`countsOrDisputes`) gets what the decision
 * gives the report's person — their share under any of their logins, once per person (a second report of theirs gets
 * nothing: never paid twice). A closed report whose line holds nothing is never touched: a share that comes to its
 * person lands in their open shift of the sale's model (`landingShiftOf`), bound now, or waits for the next shift. Made
 * on the sale, or tied to it: the same. A claim is decided only from an open state: one a writer outside the
 * settlements' turn closed after the read (the claims' pass, a question's answer) is 409 before any report is touched,
 * and the caller's transaction writes nothing.
 */
async function followDecision(
  txDb: Database,
  input: {
    transactionId: number; decisionId: number | null; answers?: number | null;
    decision: { kind: SaleDecisionRow["kind"]; shares: ReadonlyArray<{ userId: number; percent: number }> };
    madeFor: HandinVersionMadeFor; by: SettleBy; at: Date; paid: ReadonlyMap<number, boolean | null>; saleNet: number;
    sale?: HandinSaleRow | undefined;
    ruleHome?: string | null;
    /** For the record only: the questions close, nothing else changes. */
    historyOnly?: boolean;
    /** A decision written again as it was: a line the move settled at $0 takes its share back too (`cancelWrites`). */
    restoring?: boolean;
  },
): Promise<MadeVersion[]> {
  const { transactionId, decisionId, at } = input;
  const made: MadeVersion[] = [];
  const openStates = ["owner", "asked", "agreed"] as const;
  const open = await listSaleClaims(txDb, { transactionIds: [transactionId], states: openStates });
  for (const id of new Set([...open.map((claim) => claim.id), ...(input.answers == null ? [] : [input.answers])])) {
    if (!(await updateSaleClaim(txDb, id, { state: "decided", decisionId, closedAt: at }, at, { ifState: openStates }))) {
      throw new ConflictError(`Claim ${id} of the sale is no longer open: read the sale again`, { reason: "claim_closed" });
    }
  }
  if (input.historyOnly === true) return made;
  const lineOf = (report: CurrentReport) => report.lines.find((one) => one.transactionId === transactionId);
  // A report whose line counts comes before one whose line only disputes it: a person's share is written where it counts.
  const reports = (await listCurrentReportsOfSales(txDb, [transactionId]))
    .map((report, order) => ({ report, order }))
    .sort((a, b) => Number((lineOf(b.report)?.amountMills ?? 0) !== 0) - Number((lineOf(a.report)?.amountMills ?? 0) !== 0) || a.order - b.order)
    .map(({ report }) => report);
  const people = await listHandinPeopleOfUsers(txDb, reports.map((report) => report.userId));
  // The sale's net now (a corrected transaction), the one a delivery counts by too: never a report's older net.
  const net = input.sale !== undefined ? input.sale.netMills
    : reports.flatMap((report) => report.lines).find((line) => line.transactionId === transactionId)?.netMills ?? input.saleNet;
  const deliveries = input.decision.kind === "split" && decisionId !== null ? await listSaleDeliveries(txDb, { decisionIds: [decisionId] }) : [];
  const coveredUsers = new Set<number>();
  const creditedUsers = new Set<number>();
  for (const report of reports) {
    const line = lineOf(report);
    // Another report of the person holds the sale: it counts there, nothing here.
    if (line === undefined || line.alreadyIn != null) continue;
    // A line that holds nothing (an empty «Рядом», a «не моё», an old settlement at $0): the closed report stays as it
    // is; what the decision gives this person lands in their open shift (below). A decision restored rewrites the line
    // the move it undoes settled at $0: the share goes back where it was.
    if (!(input.restoring === true ? cancelWrites(line) : countsOrDisputes(line))) continue;
    const logins = people.get(report.userId)?.userIds ?? [report.userId];
    const receipt = deliveries.find((row) => logins.includes(row.recipient));
    const alreadyDelivered = receipt !== undefined && receipt.state !== "pending" && (receipt.state === "declined" || receipt.shiftId !== report.shiftId);
    // The person's share is written once: a second report of theirs that holds the sale too gets nothing.
    const credited = logins.some((id) => creditedUsers.has(id));
    const amount = alreadyDelivered || credited ? 0 : settledShareOf({
      netMills: net, userIds: new Set(logins), decision: input.decision, agreed: [],
    })?.amountMills ?? 0;
    // A quiet new version (no phase moves, nothing reminds the person of their post): the giver's line falls, the
    // holder's line takes its share, a disputed one is settled.
    const one = await settleReport(txDb, {
      shiftId: report.shiftId, transactionId, to: { amountMills: amount, settled: "owner" },
      madeFor: input.madeFor, by: input.by, at, dayPaid: input.paid.get(report.shiftId) ?? null,
    });
    if (one !== null) made.push(one);
    if (amount !== 0) {
      for (const loginId of logins) {
        creditedUsers.add(loginId);
        coveredUsers.add(loginId);
      }
      await updateReportDeliveries(txDb, {
        transactionIds: [transactionId], userId: report.userId, shiftId: report.shiftId, reportDate: report.reportDate, state: "applied",
      });
    }
  }
  // Every other person the decision gives a share lands in their open shift of the sale's model (the going one, else the
  // next), bound now; none — the delivery waits, unbound, for the shift rows' sync to bind it to their next shift.
  if (input.decision.kind === "split" && decisionId !== null) {
    const saleRow = input.sale ?? (await listHandinSalesByIds(txDb, [transactionId]))[0];
    const waiting = deliveries.filter((row) => row.state === "pending");
    const uncovered = [...new Set(waiting.map((row) => row.recipient))];
    const recipientPeople = await listHandinPeopleOfUsers(txDb, uncovered);
    const notCovered = uncovered.filter((userId) => !(recipientPeople.get(userId)?.userIds ?? [userId]).some((id) => coveredUsers.has(id)));
    if (saleRow !== undefined && notCovered.length > 0) {
      const catalog = await pageCatalog(txDb);
      await landPendingDeliveries(txDb, {
        userIds: notCovered, modelOf: modelOfCatalog(catalog), pageLabelOf: (pageId) => catalog.labelOf.get(pageId) ?? null,
      });
    }
  }
  return made;
}

/** Where a claim a decision had closed waits again: where it was — the other side's to answer, or the owner's. */
function waitsAgain(claim: SaleClaimRow, now: Date): Pick<SaleClaimRow, "state" | "decisionId" | "closedAt" | "escalatedAt" | "escalatedWhy"> {
  const owner = claim.kind === "imported" || (claim.kind === "question" ? claim.askedOf !== "chatters" : claim.escalatedAt !== null);
  return {
    state: owner ? "owner" : "asked", decisionId: null, closedAt: null,
    escalatedAt: owner ? claim.escalatedAt ?? now : claim.escalatedAt,
    escalatedWhy: owner ? claim.escalatedWhy ?? (claim.kind === "imported" ? "imported" : "question") : claim.escalatedWhy,
  };
}

/**
 * A decision cancelled, and what follows it — the path a decision takes, the other way (final review, round 2). In one
 * transaction, in the settlements' turn: the decision is cancelled; nothing else decides its sale then (a decision it
 * had replaced does not come back), so the agreements a decision of the sale overrode stand again, the sale's home is
 * computed without it, and every handed-in report whose line a decision had settled gets a new version with what rules
 * now — the line as the shift's draft has it: an agreement of the two sides, else the rule with the person's own word,
 * what handing in again would write. The claims and questions a decision had closed wait again where they stand again:
 * a question always, a claim when the reports make it again. A day the ledger paid raises the owner's matter as after a
 * decision (asked before any lock).
 * `check` — the caller's own check of the decision as the transaction reads it (the agent's door: its page, whose it
 * is and whose message cancels it), on the connection it is read on; it throws to refuse and is asked once before the
 * ledger too, so a refusal costs no call.
 */
export async function cancelSaleDecisionApplied(
  app: ClaimsApp,
  input: {
    decisionId: number; note: string; by: SettleBy; check: (decision: SaleDecisionRow | null, db: Database) => Promise<SaleDecisionRow>;
    /** `refuse` — the undo of a chatters' move: never on a paid day (`applySaleDecision`'s `paidPolicy`). */
    paidPolicy?: "refuse";
    /** The caller's own write in the same turn, after its check there (a late card accepted with the undo); it throws to refuse. */
    also?: (txDb: Database) => Promise<void>;
  },
  now: Date,
): Promise<{ versions: MadeVersion[] }> {
  const { db } = app;
  const clock = refreshClock(now);
  const before = await input.check((await listSaleDecisions(db, { ids: [input.decisionId] }))[0] ?? null, db);
  const holding = before.transactionId === null ? [] : await listCurrentReportsOfSales(db, [before.transactionId]);
  // An undo of the chatters' own asks only of the reports it rewrites, and a ledger that cannot say refuses it.
  // Asked strictly (review 2026-12, 7): a ledger that cannot say refuses (503), the owner's way too.
  const paid = await withPaidGuard(app, input.paidPolicy === "refuse" ? reportsWritten(holding, before.transactionId ?? 0, cancelWrites) : holding);
  if (input.paidPolicy === "refuse") refusePaidDays(paid);
  const made: MadeVersion[] = [];
  const saleDay = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await lockSaleSettlements(txDb);
    const decision = await input.check((await listSaleDecisions(txDb, { ids: [input.decisionId] }))[0] ?? null, txDb);
    await input.also?.(txDb);
    const saleId = decision.transactionId;
    if (input.paidPolicy === "refuse" && saleId !== null) await refuseUnaskedReports(txDb, saleId, paid, cancelWrites);
    const sale = saleId === null ? undefined : (await listHandinSalesByIds(txDb, [saleId]))[0];
    const day = sale === undefined ? null : moscowDay(sale.occurredAt.getTime());
    if (day !== null) await lockSaleHomeRefreshDay(txDb, day);
    if (!(await cancelSaleDecision(txDb, { id: decision.id, note: input.note, at: now }))) {
      throw new ConflictError("Only an active decision is cancelled", { reason: "not_active" });
    }
    await closeDeclinedDeliveryMatters(txDb, [decision.id], now);
    const unruled = saleId !== null && !(await listActiveSaleDecisions(txDb, [saleId])).has(saleId);
    // What a decision closed and nothing decides now: the claims and questions of the sale, when no decision rules it
    // (also the ones a decision this one had replaced closed), and a question with no sale that this one answered.
    const closed = new Map<number, SaleClaimRow>();
    for (const claim of await listSaleClaims(txDb, { decisionIds: [decision.id], states: ["decided"] })) {
      if (claim.transactionId === null) closed.set(claim.id, claim);
    }
    if (unruled) {
      for (const claim of await listSaleClaims(txDb, { transactionIds: [saleId], states: ["decided"] })) if (claim.decisionId !== null) closed.set(claim.id, claim);
    }
    const agreed = [...closed.values()].filter((claim) => claim.answer === "agree");
    for (const claim of agreed) await updateSaleClaim(txDb, claim.id, { state: "agreed", decisionId: null, closedAt: claim.answeredAt }, now);
    let again: DerivedClaim[] = [];
    if (unruled) {
      // Reports need the new home in this transaction. Pot writers may be waiting for our due row.
      if (day !== null) await refreshSaleHomesForDay(txDb, day, clock, { deferPots: true });
      made.push(...await reportsBackToDraft(txDb, {
        transactionId: saleId, holds: (line) => line.settled === "owner",
        madeFor: { kind: "decision", decisionId: decision.id, transactionId: saleId, outcome: "cancelled" }, by: input.by, paid, at: now,
      }));
      again = deriveClaims((await listCurrentReportsOfSales(txDb, [saleId])).map(viewOf)).filter((one) => one.transactionId === saleId);
    }
    for (const claim of closed.values()) {
      if (claim.answer === "agree") continue;
      const stands = claim.kind === "question" || claim.kind === "imported"
        || again.some((one) => one.kind === claim.kind && one.claimantHandinId === claim.claimantHandinId && one.sideUserId === claim.sideUserId);
      if (stands) await updateSaleClaim(txDb, claim.id, waitsAgain(claim, now), now);
    }
    return unruled ? day : null;
  });
  // The due generation stays queued until the post-commit refresh succeeds.
  if (saleDay !== null) await refreshHomeOf(app, new Date(`${saleDay}T00:00:00+03:00`), clock);
  await afterPaid(app, made, now);
  await runSaleClaims(app, now).catch((error: unknown) => {
    app.logger.warn({ decisionId: input.decisionId, err: error instanceof Error ? error.message : String(error) }, "sale claims: the pass after a cancelled decision failed; the next one will");
  });
  return { versions: made };
}

// ── «Мимо площадки» ──────────────────────────────────────────────────────────

/** `offPlatformPending`: the reports with «мимо площадки» waiting for the owner. */
export async function readOffPlatformPending(app: ClaimsApp, principal: HumanAuthPrincipal, query: { shiftId?: number | undefined }, now: Date = new Date()): Promise<OffPlatformPendingResponse> {
  requireOwnerSession(principal);
  // The wall (sandbox/realm.ts): an owner reads the lines of his realm's people only.
  const test = await testUserIds(app);
  const realm = realmOf(principal) === "test";
  const pending = (await listPendingOffPlatform(app.db))
    .filter((line) => (query.shiftId === undefined || line.shiftId === query.shiftId) && test.has(line.userId) === realm);
  const names = await listHandinNames(app.db, pending.map((line) => line.userId));
  const versions = await listCurrentHandinVersions(app.db, [...new Set(pending.map((line) => line.handinId))]);
  const byReport = new Map<number, typeof pending>();
  for (const line of pending) byReport.set(line.handinId, [...(byReport.get(line.handinId) ?? []), line]);
  return {
    reports: [...byReport.entries()].map(([handinId, lines]) => ({
      shiftId: lines[0]!.shiftId,
      person: { userId: lines[0]!.userId, name: names.get(lines[0]!.userId) ?? "" },
      reportDate: lines[0]!.reportDate,
      pages: lines[0]!.pages,
      totalMills: versions.get(handinId)?.totalMills ?? 0,
      lines: lines.map((line) => ({ id: line.id, amountMills: line.amountMills, fromWhom: line.fromWhom, whatFor: line.whatFor, addedAt: line.createdAt.toISOString() })),
    })),
    serverNow: now.toISOString(),
  };
}

/**
 * `offPlatformDecide`: the owner's «Подтвердить» (the amount counts on a page of the report) or «Отклонить». The report
 * gets a new version made by the system with the line's state; the person never hands it in again for it.
 */
export async function decideOffPlatformLine(
  app: ClaimsApp,
  principal: HumanAuthPrincipal,
  input: { offPlatformId: number; decision: "confirm" | "reject"; pageLabel?: string | undefined; note: string | null },
  now: Date = new Date(),
) {
  requireOwnerSession(principal);
  const { db } = app;
  const row = await findOffPlatformWithReport(db, input.offPlatformId);
  if (row === null || row.state === "withdrawn") throw new NotFoundError("No such «мимо площадки» line");
  if (row.state !== "pending") throw new ConflictError("This line is already decided", { reason: "already_decided" });
  // The page by the report's own catalog (both realms, as a report names its pages): a test team's page is no live one,
  // and «мимо площадки» confirmed on it keeps it (review round 2, N6).
  const catalog = await pageCatalog(db);
  const state = input.decision === "confirm" ? "confirmed" as const : "rejected" as const;
  const note = input.note === null || input.note.trim() === "" ? null : input.note.trim();
  const person = await findHandinPersonOfUser(db, row.userId);
  // Asked before the report is locked, and only of a report handed in: the ledger's HTTP never runs under the lock.
  const report = await findHandinByShift(db, row.shiftId);
  const dayPaid = report === null || report.state !== "submitted" ? null : await ledgerDayPaid(app, { personCode: person?.code ?? null, reportDate: report.reportDate });
  let made: { version: number; versionId: number; dayPaid: boolean | null; shiftId: number } | null = null;
  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    // The settlements' lock first, then the report's row: the order every writer of a report's version takes (review
    // 2026-12, h), so this write never deadlocks with a sale's settling the same report.
    await lockSaleSettlements(txDb);
    const handin = await findHandinByShift(txDb, row.shiftId, { lock: true });
    const current = handin === null ? undefined : (await listCurrentHandinVersions(txDb, [handin.id])).get(handin.id);
    const reportPages = current?.pages.map((page) => page.pageLabel) ?? [];
    const label = input.decision === "confirm" ? input.pageLabel ?? reportPages[0] ?? null : null;
    if (input.decision === "confirm" && (label === null || !reportPages.includes(label))) {
      throw new BadRequestError("Confirm it on one of the report's pages", { reason: "page_not_in_report" });
    }
    const pageId = label === null ? null : catalog.idOf.get(label) ?? null;
    if (!(await decideOffPlatform(txDb, { id: row.id, state, pageId, note, byUserId: principal.user.id, at: now }))) {
      throw new ConflictError("This line is already decided", { reason: "already_decided" });
    }
    if (handin === null || current === undefined || handin.state !== "submitted") return;
    const offPlatform = current.offPlatform.map((line) => (line.id === row.id ? { ...line, state, pageLabel: label } : line));
    if (!offPlatform.some((line) => line.id === row.id)) offPlatform.push({ id: row.id, amountMills: row.amountMills, fromWhom: "", whatFor: "", state, pageLabel: label });
    const sums = reportSums(current.lines, reportPages, offPlatform);
    const version = await insertHandinVersion(txDb, {
      handin, door: "workboard", actorUserId: principal.user.id, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null,
      totalMills: sums.totalMills, pages: sums.pages, lines: current.lines, offPlatform, comment: current.comment, modelComments: current.modelComments, dayPaid,
      ruleVersion: SALE_RULE.version, madeFor: { kind: "off_platform", offPlatformId: row.id, decision: state },
      // The report's own date, the one the ledger was asked about above: only the person's hand-in dates a report.
      reportDate: handin.reportDate, at: now,
    });
    await insertHandinEvent(txDb, {
      handinId: handin.id, event: "shift_report.off_platform_decided", door: "workboard", actorUserId: principal.user.id, agentKeyId: null,
      onBehalfOfUserId: null, changes: { offPlatformId: row.id, state, pageLabel: label, version: version.version }, at: now,
    });
    made = { version: version.version, versionId: version.id, dayPaid, shiftId: row.shiftId };
  });
  const done = made as { version: number; versionId: number; dayPaid: boolean | null; shiftId: number } | null;
  if (done !== null) await afterPaid(app, [done], now);
  await syncOffPlatformMatters(app, now);
  return { state, version: done?.version ?? null, savedAt: now.toISOString() };
}

// ── Open nobody sales ────────────────────────────────────────────────────────

/** Suggest the sale day's sole worker and list current candidates for the owner's manual decision. */
async function liveNobodyContext(
  db: Database,
  sales: ReadonlyArray<{ transactionId: number; pageId: number; occurredAt: Date; home: string; reason: string; day: string }>,
  realm: "live" | "test",
): Promise<{
  suggestions: Map<number, SoloPageSuggestion | null>;
  candidates: SaleNobodyResponse["candidates"];
}> {
  const people = await listPersonRows(db, realm);
  const personIds = people.map((person) => person.id);
  const workingPages = personIds.length === 0 ? [] : await listPersonWorkingPageRows(db, personIds);
  const logins = personIds.length === 0 ? [] : await listPersonLoginRows(db, personIds);

  const loginOfPerson = new Map<number, number>();
  for (const person of people) {
    const sorted = logins
      .filter((login) => login.personId === person.id)
      .sort((a, b) => Number(b.disabledAt === null && b.deletedAt === null) - Number(a.disabledAt === null && a.deletedAt === null) || a.userId - b.userId);
    if (sorted[0] !== undefined) loginOfPerson.set(person.id, sorted[0].userId);
  }
  const labelsOfPerson = new Map<number, string[]>();
  for (const row of workingPages) {
    labelsOfPerson.set(row.personId, [...(labelsOfPerson.get(row.personId) ?? []), row.label]);
  }
  const candidates: SaleNobodyResponse["candidates"] = people
    .filter((person) => person.kind === "human" && (person.role === "chatter" || person.role === "team_lead") && person.state === "working" && loginOfPerson.has(person.id))
    .map((person) => ({
      userId: loginOfPerson.get(person.id)!,
      code: person.code,
      name: person.displayName,
      workingPageLabels: labelsOfPerson.get(person.id) ?? [],
    }));

  const suggestions = await soloPageSuggestions(db, realm, sales);
  return { suggestions, candidates };
}

/** Active unapplied `split` decisions still waiting for a recipient's shift report («ждёт отчёта»). */
async function waitingNobodyDecisions(db: Database, realm: "live" | "test"): Promise<SaleNobodyResponse["waitingDecisions"]> {
  const pending = await listSaleDeliveries(db, { realm, pendingOnly: true, linkedOnly: true });
  const active = new Map(pending.map(({ decision }) => [decision.id, decision]));
  const waitingRecipients = new Map<number, Set<number>>();
  for (const { decision, recipient } of pending) {
    const group = waitingRecipients.get(decision.id) ?? new Set<number>();
    group.add(recipient);
    waitingRecipients.set(decision.id, group);
  }
  const sales = await listHandinSalesByIds(db, pending.map(({ decision }) => decision.transactionId!));
  const saleMap = new Map(sales.map((sale) => [sale.transactionId, sale]));
  const recipients = pending.map((one) => one.recipient);
  const [people, names] = await Promise.all([listHandinPeopleOfUsers(db, recipients), listHandinNames(db, recipients)]);
  const out: SaleNobodyResponse["waitingDecisions"] = [];
  for (const decision of active.values()) {
    const sale = saleMap.get(decision.transactionId!);
    if (sale === undefined) continue;
    const waitingShares = decision.shares.filter((share) => waitingRecipients.get(decision.id)?.has(share.userId));
    out.push({
      decisionId: decision.id,
      transactionId: sale.transactionId,
      pageLabel: sale.pageLabel,
      platform: sale.platform,
      kind: sale.kind,
      occurredAt: sale.occurredAt.toISOString(),
      netMills: sale.netMills,
      fan: sale.fan,
      recipients: waitingShares.map((share) => {
        const person = people.get(share.userId);
        return {
          userId: share.userId,
          name: names.get(share.userId) ?? `#${share.userId}`,
          code: person?.code ?? null,
          isLeft: person?.state === "left",
          percent: share.percent,
        };
      }),
      decidedAt: decision.decidedAt.toISOString(),
      note: decision.note,
    });
  }
  return out;
}

export async function readSaleNobody(
  app: ClaimsApp,
  principal: HumanAuthPrincipal,
  _query: { week?: string | undefined } = {},
  now: Date = new Date(),
): Promise<SaleNobodyResponse> {
  requireOwnerSession(principal);
  const realm = realmOf(principal);
  const open = await openNobodySales(app.db, realm);
  const [saleRows, context, waitingDecisions] = await Promise.all([
    listHandinSalesByIds(app.db, open.map((sale) => sale.transactionId)),
    liveNobodyContext(app.db, open, realm),
    waitingNobodyDecisions(app.db, realm),
  ]);
  const rows = new Map(saleRows.map((row) => [row.transactionId, row]));
  const sales = open.flatMap((sale) => {
    const row = rows.get(sale.transactionId);
    if (row === undefined) return [];
    return [{
      transactionId: row.transactionId,
      pageLabel: row.pageLabel,
      platform: row.platform,
      kind: row.kind,
      occurredAt: row.occurredAt.toISOString(),
      netMills: row.netMills,
      fan: row.fan,
      home: sale.home,
      words: sale.home === "decide" ? "держали несколько смен, фану никто из них не писал" : SALE_HOME_REASON_TEXT[sale.reason as SaleHomeReason] ?? sale.reason,
      suggestion: context.suggestions.get(row.transactionId) ?? null,
    }];
  });
  const days = [...new Set(open.map((sale) => sale.day))].sort();
  const today = moscowDay(now.getTime());
  return {
    from: days[0] ?? today,
    to: days.at(-1) ?? today,
    days,
    sales,
    candidates: context.candidates,
    waitingDecisions,
    totalMills: sales.reduce((sum, sale) => sum + sale.netMills, 0),
    serverNow: now.toISOString(),
  };
}

/**
 * `saleNobodyGive`: owner gives an open nobody/decide sale to a recipient («Отдать <имя>», H8).
 * Validates sale & recipient in the owner's realm, checks open state under `lockSaleSettlements` (409 on stale/already
 * decided), writes the decision, and delivers via `applySaleDecision` ((a) open draft, (b) system version on submitted
 * report, or (c) waiting for next shift).
 */
export async function giveNobodySale(
  app: ClaimsApp,
  principal: HumanAuthPrincipal,
  input: { transactionId: number; userId: number; note?: string | null | undefined },
  now: Date = new Date(),
): Promise<{ decisionId: number; status: "delivered" | "draft" | "waiting_report"; versions: Array<{ shiftId: number; version: number }>; savedAt: string }> {
  requireOwnerSession(principal);
  const { db } = app;
  const realm = realmOf(principal);
  const sale = (await listHandinSalesByIds(db, [input.transactionId]))[0];
  if (sale === undefined) throw new NotFoundError("No such sale");
  const names = await listHandinNames(db, [input.userId]);
  const testUsers = await testUserIds(app);
  if (!names.has(input.userId) || testUsers.has(input.userId) !== (realm === "test")) {
    throw new NotFoundError("No such user");
  }
  const note = input.note === undefined || input.note === null || input.note.trim() === "" ? null : input.note.trim();
  const applied = await applySaleDecision(app, {
    transactionId: sale.transactionId,
    insert: {
      kind: "split",
      shares: [{ userId: input.userId, percent: 100 }],
      pot: null,
      outcome: "first",
      note,
      decidedByUserId: principal.user.id,
      decidedAt: now,
      saidBy: null,
      source: "dispute",
      ledgerDecisionId: null,
      ledgerRef: null,
      line: 3,
    },
    first: async (txDb) => {
      const active = (await listActiveSaleDecisions(txDb, [sale.transactionId])).get(sale.transactionId);
      if (active !== undefined) {
        throw new ConflictError("По этой продаже уже есть активное решение", { reason: "already_decided" });
      }
      const fresh = (await listHandinSalesByIds(txDb, [sale.transactionId]))[0];
      if (fresh === undefined) throw new NotFoundError("No such sale");
      if (fresh.home?.home !== "nobody" && fresh.home?.home !== "decide") {
        throw new ConflictError("Эта продажа уже не ничья: обновите список", { reason: "not_nobody" });
      }
      if ((await listSaleClaims(txDb, { transactionIds: [sale.transactionId], states: ["asked", "owner", "agreed"], limit: 1 })).length) {
        throw new ConflictError("Эта продажа уже оспорена: обновите список", { reason: "claim_open" });
      }
      const reports = await listCurrentReportsOfSales(txDb, [sale.transactionId]);
      const alreadyCounted = reports.some((report) => report.lines.some((line) => line.transactionId === sale.transactionId && (line.amountMills > 0 || (line.claimedMills ?? 0) > 0)));
      if (alreadyCounted) {
        throw new ConflictError("Эта продажа уже есть в сданном отчёте: обновите список", { reason: "already_decided" });
      }
      return {};
    },
    madeFor: (id) => ({ kind: "decision", decisionId: id ?? 0, transactionId: sale.transactionId, outcome: "said" }),
    by: { door: "workboard", actorUserId: principal.user.id, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null },
  }, sale, now);

  // Delivered: a handed-in report of theirs already counted it (updated in place); draft: it landed in their open shift
  // (the delivery is bound to it); else it waits for their next shift.
  let status: "delivered" | "draft" | "waiting_report";
  if (applied.versions.length > 0) {
    status = "delivered";
  } else {
    const delivery = (await listSaleDeliveries(db, { decisionIds: [applied.decisionId!] })).find((row) => row.recipient === input.userId);
    status = delivery?.state === "applied" ? "delivered" : delivery?.shiftId != null ? "draft" : "waiting_report";
  }
  return {
    decisionId: applied.decisionId!,
    status,
    versions: applied.versions.map((one) => ({ shiftId: one.shiftId, version: one.version })),
    savedAt: now.toISOString(),
  };
}

/** A share of a working person is the owner's to land by hand only after it waited this long (or it was handed to him). */
const LAND_BY_HAND_AFTER_MS = 7 * DAY_MS;

/**
 * `saleDeliveryLand` («Зачесть в последний отчёт», line 3): the owner lands a share that waits (handed to him, its person
 * left, it waited over a week; a fresh one of a working person — 409 `not_waiting`) in a real handed-in report of the person on a page of the sale's model — the one named
 * (`shiftId`), else their latest such report. Never a report made up for it: none — 409 `no_report`. The report gets a
 * system version with the share (`deliverSaleToReport`; a day the ledger paid opens the owner's matter «после выплаты»),
 * the delivery is applied there, the stuck matter closes by the pass. `via` — the owner's agent door (`sale.land`, the
 * owner as `principal`): what it writes names the key and the owner it acts for (`ownerAgentSettleBy`).
 */
export async function ownerLandInReport(
  app: ClaimsApp,
  principal: HumanAuthPrincipal,
  input: { decisionId: number; userId: number; shiftId?: number | undefined },
  now: Date = new Date(),
  via?: OperatorContext,
): Promise<{ landed: boolean; shiftId: number; version: number | null; savedAt: string }> {
  requireOwnerSession(principal);
  const { db } = app;
  const realm = realmOf(principal);
  const pickTarget = async (txDb: Database) => {
    const delivery = (await listSaleDeliveries(txDb, { decisionIds: [input.decisionId], pendingOnly: true, realm }))
      .find((row) => row.recipient === input.userId);
    if (delivery === undefined || delivery.decision.transactionId === null || delivery.decision.kind !== "split") {
      throw new NotFoundError("No such share waiting for a report");
    }
    const sale = (await listHandinSalesByIds(txDb, [delivery.decision.transactionId]))[0];
    if (sale === undefined) throw new NotFoundError("No such sale");
    const catalog = await pageCatalog(txDb);
    const modelOf = modelOfCatalog(catalog);
    const model = modelOf(sale.pageLabel);
    const logins = (await findHandinPersonOfUser(txDb, input.userId))?.userIds ?? [input.userId];
    const reports = (await listCurrentReportsSince(txDb, { since: "2000-01-01", userIds: logins }))
      .filter((report) => report.pages.some((page) => modelOf(page.pageLabel) === model))
      .sort((a, b) => b.reportDate.localeCompare(a.reportDate) || b.submittedAt.getTime() - a.submittedAt.getTime());
    const target = input.shiftId === undefined ? reports[0] : reports.find((report) => report.shiftId === input.shiftId);
    if (target === undefined) throw new ConflictError("The person has no handed-in report of this model to land it in", { reason: "no_report" });
    // Only a share that is the owner's to land: handed to him, its person left, or it waited over a week. A fresh share of a
    // working person lands in their own going or next shift (`landingShiftOf`), never by hand into a closed report.
    const person = await findHandinPersonOfUser(txDb, input.userId);
    const waited = now.getTime() - delivery.decision.decidedAt.getTime() > LAND_BY_HAND_AFTER_MS;
    if (delivery.ownerSince === null && person !== null && person.state !== "left" && !waited) {
      throw new ConflictError("The share still lands in the person's own shift: it is the owner's once it waited a week or the person left", { reason: "not_waiting" });
    }
    const allocation = splitShares(sale.netMills, delivery.decision.shares.filter((share) => share.percent > 0)).find((share) => share.userId === delivery.recipient);
    if (allocation === undefined || allocation.mills === 0) throw new ConflictError("The decision gives this person nothing", { reason: "no_share" });
    return { delivery, sale, target, mills: allocation.mills };
  };
  const planned = await pickTarget(db);
  const paid = realm === "test" ? new Map<number, boolean | null>() : await paidDaysOf(app, [planned.target]);
  const made: MadeVersion[] = [];
  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await lockSaleSettlements(txDb);
    const fresh = await pickTarget(txDb);
    if (fresh.target.shiftId !== planned.target.shiftId) throw new ConflictError("The person's reports changed: read it again", { reason: "stale" });
    const by: SettleBy = via === undefined
      ? { door: "workboard", actorUserId: principal.user.id, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null }
      : ownerAgentSettleBy(via);
    const decision = fresh.delivery.decision;
    // A share still bound to a draft the person never handed in leaves it first (review 2026-12, P1-7): the report
    // chosen takes it, never the draft too, and the delivery is applied there.
    await bindSaleDelivery(txDb, { decisionId: decision.id, recipientUserId: fresh.delivery.recipient, shiftId: null });
    const one = await deliverSaleToReport(txDb, {
      shiftId: fresh.target.shiftId, sale: fresh.sale, amountMills: fresh.mills,
      reason: decision.ruleHome === "nobody" && decision.shares.filter((share) => share.percent > 0).length === 1 ? "owner_claim" : "owner_split",
      madeFor: { kind: "decision", decisionId: decision.id, transactionId: fresh.sale.transactionId, outcome: "said" }, by, at: now,
      dayPaid: paid.get(fresh.target.shiftId) ?? null,
    });
    if (one !== null) made.push(one);
    // The version made applies the delivery itself (its line counts the share); a line that already said it, here.
    await updateReportDeliveries(txDb, {
      transactionIds: [fresh.sale.transactionId], userId: fresh.delivery.recipient, shiftId: fresh.target.shiftId, reportDate: fresh.target.reportDate, state: "applied",
    });
    const still = (await listSaleDeliveries(txDb, { decisionIds: [decision.id], pendingOnly: true })).some((row) => row.recipient === fresh.delivery.recipient);
    if (still) throw new ConflictError("The share is no longer waiting: read it again", { reason: "stale" });
    await recordOwnerWrite(txDb, via?.onBehalfOfUserId ?? principal.user.id, via, "sale.delivery_landed", {
      decisionId: decision.id, recipientUserId: fresh.delivery.recipient, shiftId: fresh.target.shiftId, version: one?.version ?? null,
    });
  });
  await afterPaid(app, made, now);
  await refreshHomeOf(app, planned.sale.occurredAt, now);
  await runSaleClaims(app, now).catch((error: unknown) => {
    app.logger.warn({ decisionId: input.decisionId, err: error instanceof Error ? error.message : String(error) }, "sale claims: the pass after a landed share failed; the next one will");
  });
  return { landed: made.length > 0, shiftId: planned.target.shiftId, version: made[0]?.version ?? null, savedAt: now.toISOString() };
}

/** `saleNobodyKeep`: the owner leaves open unclaimed sales nobody's: each is his decision «никому». */
export async function keepSalesNobody(app: ClaimsApp, principal: HumanAuthPrincipal, input: { transactionIds: readonly number[] }, now: Date = new Date()) {
  requireOwnerSession(principal);
  if (!input.transactionIds?.length) throw new BadRequestError("Select at least one sale");
  const ids = [...new Set(input.transactionIds)];
  if (ids.length > SALE_NOBODY_KEEP_MAX) throw new BadRequestError(`At most ${SALE_NOBODY_KEEP_MAX} sales per request`);
  const realm = realmOf(principal);
  const eligible = await listOpenUnownedSales(app.db, { since: new Date(SALE_RULE.since), realm, transactionIds: ids });
  if (eligible.length !== ids.length) throw new ConflictError("Обновите список ничьих продаж", { reason: "already_decided" });
  const paid = realm === "test" ? new Map<number, boolean | null>() : await paidDaysOf(app, await listCurrentReportsOfSales(app.db, ids));
  const made: MadeVersion[] = [];
  await app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    await lockSaleSettlements(db);
    const sales = (await openNobodySales(db, realm, ids))
      .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.transactionId - b.transactionId);
    if (sales.length !== ids.length) {
      throw new ConflictError("Часть продаж уже решена или оспорена: обновите список", { reason: "already_decided" });
    }
    for (const sale of sales) {
      const decision = await insertSaleDecision(db, {
        transactionId: sale.transactionId, pageId: sale.pageId, kind: "nobody", shares: [], pot: null, outcome: "nobody", ruleHome: sale.home,
        note: "ничья: никто не заявил, владелец оставил", decidedByUserId: principal.user.id, decidedAt: now, saidBy: null, source: "dispute",
        ledgerDecisionId: null, ledgerRef: null, line: 3,
      }, now);
      made.push(...await followDecision(db, {
        transactionId: sale.transactionId, decisionId: decision!.id, decision: decision!,
        madeFor: { kind: "decision", decisionId: decision!.id, transactionId: sale.transactionId, outcome: "said" },
        by: personSettleBy({ door: "workboard", userId: principal.user.id }), paid, at: now, saleNet: sale.netMills,
      }));
    }
  });
  await afterPaid(app, made, now);
  await syncNobodyWeek(app, now);
  return { kept: ids.length, savedAt: now.toISOString() };
}

// ── Decisions carried over from the ledger, tied to a sale by the owner ──────

/** The owner matter and its picker follow the same open decisions. A receipt ends the task
 * even if the historical link is still missing. The owner can still supply that link by id. */
async function decisionsToLink(db: Database, realm: "live" | "test", now: Date) {
  const decisions = await listSaleDecisions(db, { needsLink: true, open: true, realm });
  if (!decisions.length) return [];
  const { labelOf } = await listMatterPageLabels(db);
  const result = [];
  for (const decision of decisions) {
    const ref = decision.ledgerRef ?? {};
    const refLabel = typeof ref.pageLabel === "string" ? ref.pageLabel : null;
    const pageLabel = decision.pageId === null ? refLabel : labelOf.get(decision.pageId) ?? null;
    const fan = typeof ref.fanRef === "string" && ref.fanRef.trim() ? ref.fanRef : null;
    const netMills = typeof ref.netMills === "number" && ref.netMills > 0 ? ref.netMills : null;
    const paidAt = typeof ref.occurredAt === "string" ? Date.parse(ref.occurredAt) : NaN;
    const dated = Number.isFinite(paidAt);
    const assignsShare = decision.kind === "split";
    // Older agreements sometimes only name a fan and a price. Other purchases by that fan
    // are not evidence. An exact match can arrive later than the old two-day picker window.
    const quote = assignsShare && !dated && !ref.transactionRef;
    if (quote && (fan === null || netMills === null)) continue;
    if (assignsShare && paidAt > now.getTime()) continue;
    const around = dated ? new Date(paidAt) : decision.saidAt ?? decision.decidedAt;
    const candidates = pageLabel === null ? [] : await listSaleCandidates(db, {
      pageLabel, fan, netMills: assignsShare ? netMills : null, around, limit: 12,
      from: new Date(around.getTime() - 10 * DAY_MS), to: quote ? now : new Date(around.getTime() + 2 * DAY_MS),
    });
    if (assignsShare && !candidates.length) continue;
    result.push({ decision, pageLabel, candidates });
  }
  return result;
}

export async function readUnlinkedDecisions(app: ClaimsApp, principal: HumanAuthPrincipal, now: Date = new Date()): Promise<SaleDecisionsUnlinkedResponse> {
  requireOwnerSession(principal);
  const decisions = await decisionsToLink(app.db, realmOf(principal), now);
  const names = await listHandinNames(app.db, decisions.flatMap(({ decision }) => decision.shares.map((share) => share.userId)));
  const out: SaleDecisionsUnlinkedResponse["decisions"] = [];
  for (const { decision, pageLabel, candidates } of decisions) {
    out.push({
      id: decision.id,
      ledgerDecisionId: decision.ledgerDecisionId,
      pageLabel,
      words: ledgerWords(decision.ledgerRef ?? {}, decision.note),
      saidBy: decision.saidBy,
      shares: decision.shares.map((share) => ({ userId: share.userId, name: names.get(share.userId) ?? `#${share.userId}`, percent: share.percent })),
      kind: decision.kind,
      candidates: candidates.map((one) => ({
        transactionId: one.transactionId, pageLabel: one.pageLabel, platform: one.platform, kind: one.kind,
        occurredAt: one.occurredAt.toISOString(), netMills: one.netMills, fan: { fanRef: one.fanRef, name: one.fanName, username: one.fanUsername },
      })),
    });
  }
  return { decisions: out, serverNow: now.toISOString() };
}

/** The words that name a sale not tied yet, in one line: the fan's reference, the amount, the day, why (the decision's note). */
export function ledgerWords(ref: Record<string, unknown>, note: string | null = null): string {
  const parts = [
    typeof ref.fanRef === "string" && ref.fanRef !== "" ? ref.fanRef : null,
    typeof ref.netMills === "number" ? money(ref.netMills) : null,
    typeof ref.occurredAt === "string" && !Number.isNaN(Date.parse(ref.occurredAt)) ? `${dayWords(moscowDay(Date.parse(ref.occurredAt)))}` : null,
    note !== null && note !== "" ? note.slice(0, 200) : null,
  ];
  return parts.filter((part): part is string => part !== null).join(", ");
}

/**
 * `saleDecisionLink`: the owner ties a decision carried over from the ledger to its sale. `by` — who the reports' new
 * versions and their history name: the owner in Workboard by default; the owner's agent door names its key beside him
 * (`ownerAgentSettleBy`).
 */
export async function linkUnlinkedDecision(
  app: ClaimsApp, principal: HumanAuthPrincipal, input: { decisionId: number; transactionId: number }, now: Date = new Date(), by?: SettleBy,
) {
  requireOwnerSession(principal);
  const realm = realmOf(principal);
  async function readPair(db: Database) {
    const [sale] = await listHandinSalesByIds(db, [input.transactionId]);
    if (!sale || (await isTestPage(db, sale.pageId)) !== (realm === "test")) throw new NotFoundError("No such sale");
    const [decision] = await listSaleDecisions(db, { ids: [input.decisionId], needsLink: true, activeOnly: true, realm });
    if (!decision) throw new NotFoundError("No such decision waiting for a sale");
    const pageMismatch = decision.pageId !== null ? decision.pageId !== sale.pageId
      : typeof decision.ledgerRef?.pageLabel === "string" && decision.ledgerRef.pageLabel !== sale.pageLabel;
    if (pageMismatch) throw new BadRequestError("The sale is of another page", { reason: "page_mismatch" });
    return { sale, decision };
  }
  const planned = await readPair(app.db);
  // Paid-day reads may call the ledger and must finish before taking the settlement lock.
  const existingReports = await listCurrentReportsOfSales(app.db, [planned.sale.transactionId]);
  const paid = realm === "test" ? new Map<number, boolean | null>() : await paidDaysOf(app, existingReports);
  const made: MadeVersion[] = [];
  const linked = await app.db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await lockSaleSettlements(txDb);
    const { sale, decision } = await readPair(txDb);
    if ((await listSaleClaims(txDb, { transactionIds: [sale.transactionId], states: ["owner", "asked"], limit: 1 })).length > 0) {
      throw new ConflictError("The sale already has a claim", { reason: "open_dispute" });
    }
    const existing = await listActiveSaleDecisions(txDb, [sale.transactionId]);
    const replacedIds: number[] = [];
    for (const active of existing.values()) {
      await supersedeSaleDecision(txDb, { id: active.id, at: now });
      replacedIds.push(active.id);
    }
    await closeDeclinedDeliveryMatters(txDb, replacedIds, now);
    if (!(await linkSaleDecision(txDb, { id: input.decisionId, transactionId: sale.transactionId, pageId: sale.pageId, at: now }))) return false;
    await scheduleSaleDeliveries(txDb, { ...decision, transactionId: sale.transactionId, pageId: sale.pageId });
    made.push(...await followDecision(txDb, {
      transactionId: sale.transactionId, decisionId: decision.id, decision,
      madeFor: { kind: "decision", decisionId: decision.id, transactionId: sale.transactionId, outcome: "said" },
      by: by ?? { door: "workboard", actorUserId: principal.user.id, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null },
      at: now, paid, saleNet: sale.netMills, sale, ruleHome: sale.home?.home ?? null,
    }));
    return true;
  });
  await afterPaid(app, made, now);
  if (linked) await refreshHomeOf(app, planned.sale.occurredAt, now);
  await runSaleClaims(app, now).catch((error: unknown) => {
    app.logger.warn({ decisionId: input.decisionId, err: error instanceof Error ? error.message : String(error) }, "sale claims: the pass after a decision was tied to its sale failed; the next one will");
  });
  return { linked, savedAt: now.toISOString() };
}

// ── Reads ────────────────────────────────────────────────────────────────────

/** Claims on the wire: the people's names, the decision. */
async function claimWires(db: Database, claims: readonly SaleClaimRow[]): Promise<SaleClaim[]> {
  const names = await listHandinNames(db, claims.flatMap((claim) => [claim.claimantUserId, claim.sideUserId].filter((id): id is number => id !== null)));
  const decisions = new Map((await listSaleDecisions(db, { ids: claims.flatMap((claim) => (claim.decisionId === null ? [] : [claim.decisionId])) })).map((one) => [one.id, one]));
  const pages = await listMatterPageLabels(db);
  return claims.map((claim) => {
    const decision = claim.decisionId === null ? null : decisions.get(claim.decisionId) ?? null;
    return {
      id: claim.id,
      kind: claim.kind,
      transactionId: claim.transactionId,
      pageLabel: claim.pageId === null ? (typeof claim.ledgerRef?.pageLabel === "string" ? claim.ledgerRef.pageLabel : null) : pages.labelOf.get(claim.pageId) ?? null,
      claimant: claim.claimantUserId === null ? null : { userId: claim.claimantUserId, name: names.get(claim.claimantUserId) ?? `#${claim.claimantUserId}` },
      statement: claim.statement,
      note: claim.claimantNote,
      claimedAt: claim.claimedAt.toISOString(),
      side: claim.sideUserId === null ? null : { userId: claim.sideUserId, name: names.get(claim.sideUserId) ?? `#${claim.sideUserId}` },
      sideShiftId: claim.sideShiftId,
      state: claim.state,
      answer: claim.answer,
      answerNote: claim.answerNote,
      answeredAt: claim.answeredAt?.toISOString() ?? null,
      // An appeal of Gengar's decision says itself (`appeal`, PR-H3).
      escalatedWhy: claim.escalatedWhy,
      // A dispute on Gengar's line: until when he answers (PR-H3).
      arbiterUntil: claim.arbiterUntil?.toISOString() ?? null,
      decision: decision === null ? null : { outcome: decision.outcome, note: decision.note, decidedAt: decision.decidedAt.toISOString() },
      // No deadline: a colleague's word counts at once and the side may object whenever (owner, 2026-11-21).
      answerBy: null,
      question: claim.question,
    };
  });
}

/**
 * The claims of a shift report (`shiftReport.claims`): incoming — someone claims a sale of the person on this shift (by
 * the side's shift, or a line of the report); outgoing — the report's own; for another reader, those of the pages they
 * may open (the owner every one).
 */
export async function claimsOfReport(
  db: Database,
  input: {
    shiftId: number; handinId: number | null; userIds: readonly number[]; lineIds: readonly number[]; own: boolean; readerUserId: number; cutToPageIds: ReadonlySet<number> | null;
    /**
     * Another reader (review 2026-12, R11): only the claims of the lines they see (`lineIds`), and one they are no side
     * of says neither its people nor its why nor the decision unless they decide (`decides`). Null — the person's own.
     */
    reader?: { userIds: readonly number[]; decides: boolean } | null;
  },
): Promise<ShiftReportClaim[]> {
  const ofSales = input.lineIds.length === 0 ? [] : await listSaleClaims(db, { transactionIds: input.lineIds });
  const ofSide = await listSaleClaims(db, { sideUserIds: input.userIds });
  const byId = new Map<number, SaleClaimRow>();
  const seen = new Set(input.lineIds);
  for (const claim of [...ofSales, ...ofSide]) {
    if (claim.state === "withdrawn") continue;
    // Another reader: a sale the view hides from them has no claim either.
    if (!input.own && claim.transactionId !== null && !seen.has(claim.transactionId)) continue;
    const incoming = claim.sideUserId !== null && input.userIds.includes(claim.sideUserId)
      && (claim.sideShiftId === input.shiftId || (claim.transactionId !== null && input.lineIds.includes(claim.transactionId)));
    // The report's own: a word of its version or its draft; or a dispute of the board (`move`, no report of the claimant)
    // the person opened on a sale of this report.
    const outgoing = (input.handinId !== null && claim.claimantHandinId === input.handinId)
      || (claim.origin === "move" && claim.claimantUserId !== null && input.userIds.includes(claim.claimantUserId)
        && claim.transactionId !== null && input.lineIds.includes(claim.transactionId));
    if (!incoming && !outgoing) continue;
    if (input.cutToPageIds !== null && (claim.pageId === null || !input.cutToPageIds.has(claim.pageId))) continue;
    byId.set(claim.id, claim);
  }
  const claims = [...byId.values()].sort((a, b) => a.claimedAt.getTime() - b.claimedAt.getTime() || a.id - b.id);
  const wires = await claimWires(db, claims);
  const lines = new Set(input.lineIds);
  const missing = claims.filter((claim) => claim.transactionId !== null && !lines.has(claim.transactionId)).map((claim) => claim.transactionId!);
  const sales = new Map((await listHandinSalesByIds(db, missing)).map((sale) => [sale.transactionId, sale]));
  const { reader } = input;
  return claims.map((claim, at) => {
    const incoming = claim.sideUserId !== null && input.userIds.includes(claim.sideUserId);
    const sale = claim.transactionId === null ? undefined : sales.get(claim.transactionId);
    // A reader who is no side of it and does not decide it (S-5): the claim's kind, word and state, nothing of its people.
    const party = reader == null || reader.decides || [claim.claimantUserId, claim.sideUserId].some((id) => id !== null && reader.userIds.includes(id));
    const wire = party ? wires[at]! : {
      ...wires[at]!, claimant: null, side: null, note: null, answerNote: null, escalatedWhy: null, arbiterUntil: null, decision: null,
    };
    return {
      ...wire,
      direction: incoming ? "incoming" as const
        : claim.claimantHandinId === input.handinId || (claim.origin === "move" && claim.claimantUserId !== null && input.userIds.includes(claim.claimantUserId))
          ? "outgoing" as const : "other" as const,
      canAnswer: input.own && incoming && input.userIds.includes(input.readerUserId) && answerable(claim),
      sale: sale === undefined ? null : { kind: sale.kind, occurredAt: sale.occurredAt.toISOString(), netMills: sale.netMills, fan: sale.fan },
    };
  });
}

/** What a party said, in plain words, for the owner. */
function saysOf(claim: SaleClaimRow, userId: number, now: Date): string[] {
  const out: string[] = [];
  if (claim.claimantUserId === userId) {
    if (claim.kind === "double") out.push("посчитана в своём отчёте, без слова о ней");
    // «Спор» on the board (the sale game): no word «моё», only the dispute and its line of why.
    else if (claim.origin === "move") out.push(`«Спор»${claim.claimantNote ? `: ${claim.claimantNote}` : ""}`);
    else if (claim.statement === "share") out.push(`«Делим пополам»${claim.claimantNote ? `: ${claim.claimantNote}` : ""}`);
    else if (claim.statement === "mine") out.push(`«Моё»${claim.claimantNote ? `: ${claim.claimantNote}` : ""}`);
  }
  if (claim.sideUserId === userId) {
    if (claim.answer === "agree") out.push(`«Согласен»${claim.answerNote ? `: ${claim.answerNote}` : ""}`);
    else if (claim.answer === "disagree") out.push(claim.answerNote === null ? "«Не согласен»" : `«Не согласен»: ${claim.answerNote}`);
    else if (claim.escalatedWhy === "silence") out.push(`нет ответа ${Math.floor((now.getTime() - claim.createdAt.getTime()) / HOUR_MS)} ч`);
    else if (claim.escalatedWhy === "no_side") out.push("сдаёт смену не в системе: спросить в системе нельзя");
    else if (claim.kind === "double") out.push("посчитана в своём отчёте раньше");
  }
  return out;
}

/**
 * The sides of a disputed sale now — the one computation of the window and the decision (`disputeSidesOf`): everyone
 * who asked, whoever holds the sale by the rule now (its stored home, and the works holding it as the claimant's facts
 * read them — a «стык смен» names both shifts), the other side of each question, whoever's counted report counts it.
 */
async function disputeSidesNow(app: ClaimsApp, claims: readonly SaleClaimRow[], now: Date) {
  const { db } = app;
  const transactionId = claims.find((claim) => claim.transactionId !== null)?.transactionId ?? null;
  const sale = transactionId === null ? undefined : (await listHandinSalesByIds(db, [transactionId]))[0];
  const reports = transactionId === null ? [] : await listCurrentReportsOfSales(db, [transactionId]);
  const open = claims.filter((claim) => claim.state !== "withdrawn");
  let facts: ShiftReportLineFacts | null = null;
  if (transactionId !== null) {
    const shiftIds: number[] = [];
    for (const claim of [...open].sort((a, b) => a.id - b.id)) {
      if (claim.claimantHandinId !== null) {
        const handin = await findHandinById(db, claim.claimantHandinId);
        if (handin !== null) shiftIds.push(handin.shiftId);
      }
      if (claim.sideShiftId !== null) shiftIds.push(claim.sideShiftId);
    }
    for (const report of reports) shiftIds.push(report.shiftId);
    for (const shiftId of [...new Set(shiftIds)]) {
      facts = await saleLineFacts(app, shiftId, transactionId, now).catch(() => null);
      if (facts !== null) break;
    }
  }
  const holders = [...(sale?.home?.shares.map((share) => share.userId) ?? []), ...(facts?.holders?.map((holder) => holder.userId) ?? [])];
  const counting = reports.filter((report) => report.lines.some((line) => line.transactionId === transactionId && line.amountMills > 0)).map((report) => report.userId);
  const pot = sale?.home?.home === "pot" || reports.some((report) => report.lines.some((line) => line.transactionId === transactionId && line.rule.home === "pot"));
  return { transactionId, sale, reports, facts, pot, sides: transactionId === null ? [] : disputeSidesOf({ claims: open, holders, counting }) };
}

async function disputeOf(app: ClaimsApp, claims: readonly SaleClaimRow[], now: Date): Promise<SaleDisputeResponse> {
  const { db } = app;
  const { transactionId, sale, reports, facts: sideFacts, pot, sides } = await disputeSidesNow(app, claims, now);
  const legacy = partiesOf(claims.filter((claim) => claim.state !== "withdrawn"));
  const first = sides[0] ?? legacy.first;
  const decision = transactionId === null ? undefined : (await listActiveSaleDecisions(db, [transactionId])).get(transactionId);
  // Over a chatters' move or Gengar's verdict the stored home is the decision's: «По правилу» (and its money) is the
  // rule's own home without it, the one that answer gives.
  const overGame = decision !== undefined && (decision.line === 1 || decision.line === 2);
  const baseHome = overGame && sale !== undefined && transactionId !== null ? await ruleHomeWithoutDecision(db, { transactionId, occurredAt: sale.occurredAt, now }) : null;
  const ruleHome: { kind: string; reason: string; shares: ReadonlyArray<{ userId: number; mills: number }> } | null = overGame
    ? (baseHome === null ? null : { kind: baseHome.kind, reason: baseHome.reason, shares: baseHome.shares })
    : sale?.home == null ? null : { kind: sale.home.home, reason: sale.home.reason, shares: sale.home.shares };
  const ids = [...sides, ...(legacy.first === null ? [] : [legacy.first]), ...(ruleHome?.shares.map((share) => share.userId) ?? [])];
  const names = await listHandinNames(db, ids);
  // The person of each side's and each decision share's login: «Как решил Генгар» matches a side by person.
  const people = await listHandinPeopleOfUsers(db, [...ids, ...(decision?.shares.map((share) => share.userId) ?? [])]);
  const personOf = (userId: number) => people.get(userId)?.personId ?? null;
  const decider = decision?.decidedByUserId == null ? null : (await listHandinNames(db, [decision.decidedByUserId])).get(decision.decidedByUserId) ?? null;
  const counted = (userId: number) => {
    const report = reports.find((one) => one.userId === userId);
    const line = report?.lines.find((one) => one.transactionId === transactionId);
    return { mills: line === undefined ? null : line.amountMills, claimed: line?.claimedMills ?? null, shiftId: report?.shiftId ?? null };
  };
  const party = (userId: number, role: "first" | "second") => ({
    userId, personId: personOf(userId), name: names.get(userId) ?? `#${userId}`, role,
    says: claims.flatMap((claim) => saysOf(claim, userId, now)),
    countedMills: counted(userId).mills,
    claimedMills: counted(userId).claimed,
    shiftId: counted(userId).shiftId ?? (role === "second" ? claims.find((claim) => claim.sideUserId === userId)?.sideShiftId ?? null : null),
  });
  // The sides, each a party of the window: the decider's buttons name them (a question with nobody, the one who asked).
  const parties = (sides.length > 0 ? sides : first === null ? [] : [first]).map((userId, index) => party(userId, index === 0 ? "first" : "second"));
  const facts = sideFacts;
  const net = sale?.netMills ?? 0;
  const outcomes: SaleDisputeResponse["outcomes"] = [];
  const nameOf = (id: number | null) => (id === null ? "" : names.get(id) ?? `#${id}`);
  if (transactionId !== null) {
    const homeMills = (userId: number) => ruleHome?.shares.filter((share) => share.userId === userId).reduce((sum, share) => sum + share.mills, 0) ?? 0;
    const ruleNamesSomeone = overGame ? ruleHome !== null && ruleHome.kind !== "pot" && ruleHome.shares.length > 0 : !pot && (sale?.home?.shares.length ?? 0) > 0;
    for (const answer of disputeAnswersOf({ sides: parties.map((one) => one.userId), pot, ruleNamesSomeone })) {
      // What a split gives each, to the mill, by the one arithmetic of a decision (`splitShares`): 50/50 and any other.
      const halves = answer.outcome === "split" ? splitShares(net, answer.shares) : [];
      const gives = parties.map((one) => ({
        userId: one.userId,
        mills: answer.outcome === "give" ? (answer.shares[0]!.userId === one.userId ? net : 0)
          : answer.outcome === "split" ? halves.find((half) => half.userId === one.userId)?.mills ?? 0
            : answer.outcome === "rule" ? homeMills(one.userId) : 0,
      }));
      const label = answer.outcome === "give" ? `${nameOf(answer.shares[0]!.userId)}: целиком`
        : answer.outcome === "split" ? `Пополам: ${nameOf(answer.shares[0]!.userId)} и ${nameOf(answer.shares[1]!.userId)}`
          : answer.outcome === "pot" ? "Остаётся в общаке"
            : answer.outcome === "rule" ? "Оставить по правилу" : "Никому";
      outcomes.push({ outcome: answer.outcome, key: answer.key, label, gives, shares: answer.shares });
    }
  }
  if (claims.every((claim) => claim.kind === "imported" || claim.kind === "question")) outcomes.push({ outcome: "dismiss", key: "dismiss", label: "Закрыть без решения", gives: [], shares: [] });
  const cardRows = await declinedCardsOf(db, claims);
  const cardNames = await listHandinNames(db, cardRows.flatMap((card) => (card.toUserId === null ? [] : [card.toUserId])));
  const cardName = (id: number | null) => (id === null ? "" : cardNames.get(id) ?? `#${id}`);
  // Which handed-in reports a decision gives a new version: the window says so instead of promising it of every report.
  const held = reports.filter((report) => report.lines.some((line) => line.transactionId === transactionId));
  const heldNames = await listHandinNames(db, held.map((report) => report.userId));
  return {
    sale: sale === undefined ? null : {
      transactionId: sale.transactionId, pageLabel: sale.pageLabel, platform: sale.platform, kind: sale.kind, occurredAt: sale.occurredAt.toISOString(),
      netMills: sale.netMills, fan: sale.fan,
    },
    // A sale before the rule's first day has no stored home: the rule never moves it, a decision is kept for the record.
    home: sale !== undefined && sale.home === null && sale.occurredAt.getTime() < SALE_RULE.since
      ? { kind: "before_rule", reason: "sale_before_rule", words: SALE_HOME_REASON_TEXT.sale_before_rule, shares: [] }
      : ruleHome === null ? null : {
      kind: ruleHome.kind,
      reason: ruleHome.reason,
      words: SALE_HOME_REASON_TEXT[ruleHome.reason as SaleHomeReason] ?? ruleHome.reason,
      shares: ruleHome.shares.map((share) => ({ userId: share.userId, name: names.get(share.userId) ?? `#${share.userId}`, mills: share.mills })),
    },
    parties,
    claims: await claimWires(db, claims),
    // The card of Gengar a side disagreed with: the decider reads what it wanted and why.
    cards: cardRows.map((card) => ({
      words: card.to === "pot" ? "в общак" : card.to === "give" ? `отдать ${cardName(card.toUserId)}` : card.to === "share" ? `пополам с ${cardName(card.toUserId)}`
        : card.to === "mine" ? "это продажа спросившего" : card.to === "not_mine" ? "не продажа спросившего" : "по правилу",
      why: card.why,
    })),
    facts,
    outcomes,
    decision: decision === undefined ? null : {
      outcome: decision.outcome, note: decision.note, decidedAt: decision.decidedAt.toISOString(), by: decision.line === 2 ? "Генгар" : decider,
      decisionId: decision.id, line: decision.line,
      shares: decision.shares.filter((share) => share.percent > 0).map((share) => ({ userId: share.userId, personId: personOf(share.userId), percent: share.percent })),
    },
    reports: held.map((report) => ({ userId: report.userId, name: heldNames.get(report.userId) ?? `#${report.userId}`, shiftId: report.shiftId, reportDate: report.reportDate })),
    serverNow: now.toISOString(),
  };
}

/** `saleDispute`: the owner's dispute of a sale — or a sale its holder gave to the pot, waiting for his word. */
export async function readSaleDispute(app: ClaimsApp, principal: HumanAuthPrincipal, transactionId: number, now: Date = new Date()): Promise<SaleDisputeResponse> {
  const claims = (await listSaleClaims(app.db, { transactionIds: [transactionId] })).filter((claim) => claim.state !== "withdrawn");
  if (claims.length === 0) {
    const offer = await potOfferOf(app.db, transactionId);
    const decided = offer === null ? await decidedPotOfferOf(app.db, transactionId) : null;
    if (offer !== null || decided !== null) {
      if (principal.user.role !== "owner" || principal.narrowDeviceTokenId !== undefined) throw new ForbiddenError("Only the owner decides");
      return offer !== null ? potOfferDisputeOf(app, offer, now) : potOfferDisputeOf(app, decided!.offer, now, decided!.decision);
    }
  }
  if (principal.user.role !== "owner" && claims.length === 0) throw new ForbiddenError("Only the owner decides");
  await requireDisputeDecider(app, principal, claims);
  if (claims.length === 0) throw new NotFoundError("No dispute of this sale");
  return disputeOf(app, claims.sort((a, b) => Number(b.state === "owner") - Number(a.state === "owner") || a.id - b.id), now);
}

/** `saleDisputeOfClaim`: a question carried over from the ledger that names no sale. */
export async function readSaleDisputeOfClaim(app: ClaimsApp, principal: HumanAuthPrincipal, claimId: number, now: Date = new Date()): Promise<SaleDisputeResponse> {
  const claim = await findSaleClaim(app.db, claimId);
  if (claim === null && principal.user.role !== "owner") throw new ForbiddenError("Only the owner decides");
  await requireDisputeDecider(app, principal, claim === null ? [] : [claim]);
  if (claim === null) throw new NotFoundError("No such claim");
  return claim.transactionId === null ? disputeOf(app, [claim], now) : readSaleDispute(app, principal, claim.transactionId, now);
}

// ── A sale given to the pot ──────────────────────────────────────────────────

type PotOffer = Awaited<ReturnType<typeof listOpenPotOffers>>[number] & { note: string | null };

/** The open offer of the pot on a sale: its holder said «в общак» (their mark) and the owner has not decided. Null — none. */
export async function potOfferOf(db: Database, transactionId: number): Promise<PotOffer | null> {
  const offer = (await listOpenPotOffers(db)).find((one) => one.transactionId === transactionId);
  if (offer === undefined) return null;
  const mark = (await listHandinMarks(db, offer.handinId)).find((one) => one.transactionId === transactionId);
  return { ...offer, note: mark?.note ?? null };
}

/** The holder's word on their report after an answer to an offer of the pot (`potOfferDecision`): written with who answered. */
async function setPotOfferWord(txDb: Database, offer: PotOffer, word: "pot" | "not_mine" | null, by: SettleBy, at: Date): Promise<void> {
  if (word === "pot") return;
  await setHandinMark(txDb, {
    handinId: offer.handinId, transactionId: offer.transactionId, statement: word, shareWithUserId: null, note: offer.note,
    byUserId: by.actorUserId, byAgentKeyId: by.agentKeyId, at,
  });
}

/**
 * A decision written over an open offer of the pot (the owner's agent door, `sale.decide` with `overDispute`), in the
 * decision's own turn: the holder's word follows it as the offer's own answers set it (`potOfferDecision`) — a pot's
 * keeps «общак», nobody's makes it «ничья», shares withdraw it (the decision gives the sale). True — an offer was open
 * and is answered; false — none.
 */
export async function answerPotOfferWithin(
  txDb: Database,
  input: { transactionId: number; kind: SaleDecisionRow["kind"]; by: SettleBy; at: Date },
): Promise<boolean> {
  const offer = await potOfferOf(txDb, input.transactionId);
  if (offer === null) return false;
  await setPotOfferWord(txDb, offer, input.kind === "pot" ? "pot" : input.kind === "nobody" ? "not_mine" : null, input.by, input.at);
  return true;
}

/** An answered offer's matter leaves «Ждут вас» at once, as a dispute's does (the minute pass would close it later). */
export async function closePotOfferMatter(app: Pick<ClaimsApp, "db" | "logger">, transactionId: number, now: Date): Promise<void> {
  await closeMatter(app.db, { key: `${POT_OFFER_KIND}:${transactionId}`, how: "resolved", writer: "server" }, SYSTEM, now).catch((error: unknown) => {
    app.logger.warn({ transactionId, err: error instanceof Error ? error.message : String(error) }, "pot offer: the matter did not close; the next pass will");
  });
}

/**
 * What each answer to an offer of the pot decides, by the existing decisions (no kind, outcome or source the decisions'
 * feed does not know): «В общак» — kind pot, the page's pot; «Вернуть» — the whole sale to the person; «Никому» — nobody.
 * And what becomes of the person's word: kept «общак», withdrawn (the rule's word, the decision gives it back), «ничья».
 * Pure (tests/sale-claim-rules.test.ts).
 */
export function potOfferDecision(outcome: "pot" | "return" | "nobody", userId: number, potCode: string = POT_OBSHAK): {
  kind: "pot" | "split" | "nobody"; shares: Array<{ userId: number; percent: number }>; pot: string | null; outcome: "said" | "first" | "nobody";
  word: "pot" | "not_mine" | null;
} {
  if (outcome === "pot") return { kind: "pot", shares: [], pot: potCode, outcome: "said", word: "pot" };
  if (outcome === "return") return { kind: "split", shares: [{ userId, percent: 100 }], pot: null, outcome: "first", word: null };
  return { kind: "nobody", shares: [], pot: null, outcome: "nobody", word: "not_mine" };
}

/**
 * The owner's answer to an offer of the pot: a decision through `applySaleDecision` (the decisions door's own path), the
 * word with it. `by` names who answered — the key too, at the owner's agent door — on the decision and on the word.
 * `ledgerMarker` — Workboard's own press (`validatePotDecisionTarget`).
 */
async function decidePotOffer(
  app: ClaimsApp,
  principal: HumanAuthPrincipal,
  input: { offer: PotOffer; outcome: "pot" | "return" | "nobody"; note: string | null; pot?: string | null; by: SettleBy; ledgerMarker: boolean },
  now: Date,
) {
  const { db } = app;
  const { offer } = input;
  const note = input.note === null || input.note.trim() === "" ? null : input.note.trim();
  const sale = (await listHandinSalesByIds(db, [offer.transactionId]))[0];
  let potCode: string = POT_OBSHAK;
  let potCheck: { input: Parameters<typeof recheckPotDecisionTarget>[1]; target: Awaited<ReturnType<typeof validatePotDecisionTarget>> } | null = null;
  if (input.outcome === "pot" && sale !== undefined) {
    const target = { pageId: sale.pageId, pageLabel: sale.pageLabel, day: moscowDay(sale.occurredAt.getTime()), isTest: realmOf(principal) === "test" };
    const validated = await validatePotDecisionTarget(app, {
      ...target,
      requestedPot: input.pot ?? null,
      fallbackHomePot: sale.home?.pot ?? null,
      fallbackReason: sale.home?.reason ?? null,
    }, { ledgerMarker: input.ledgerMarker });
    potCode = validated.potCode;
    potCheck = { input: target, target: validated };
  }
  const decision = potOfferDecision(input.outcome, offer.userId, potCode);
  const applied = await applySaleDecision(app, {
    transactionId: offer.transactionId,
    insert: {
      kind: decision.kind, shares: decision.shares, pot: decision.pot, outcome: decision.outcome, note, decidedByUserId: principal.user.id, decidedAt: now,
      saidBy: null, source: "dispute", ledgerDecisionId: null, ledgerRef: null, agentKeyId: input.by.agentKeyId, line: 3,
    },
    madeFor: (decisionId) => ({ kind: "decision", decisionId: decisionId!, transactionId: offer.transactionId, outcome: "said" }),
    by: input.by,
    // The person's word follows the answer in the same turn: the next «Исправить» starts from it.
    first: async (txDb) => {
      const mark = (await listHandinMarks(txDb, offer.handinId)).find((one) => one.transactionId === offer.transactionId);
      if ((await listActiveSaleDecisions(txDb, [offer.transactionId])).size || mark?.statement !== "pot") throw new ConflictError("The sale is no longer given to the pot", { reason: "pot_offer_gone" });
      // The offer was read with no claim of the sale open: one opened while the answer waited is a dispute to read first.
      if ((await listSaleClaims(txDb, { transactionIds: [offer.transactionId], states: ["owner", "asked", "agreed"] })).length > 0) {
        throw new ConflictError("The dispute has changed: read it again", { reason: "claim_closed" });
      }
      if (potCheck !== null) await recheckPotDecisionTarget(txDb, potCheck.input, potCheck.target);
      await setPotOfferWord(txDb, { ...offer, note: mark.note }, decision.word, input.by, now);
      return {};
    },
  }, sale, now);
  await closePotOfferMatter(app, offer.transactionId, now);
  return { decided: true, decisionId: applied.decisionId, versions: applied.versions.map((one) => ({ shiftId: one.shiftId, version: one.version })), savedAt: now.toISOString() };
}

/**
 * An offer of the pot the owner already answered: the window re-read after the press shows what was decided, not a
 * 404. The person is the one whose counted report holds the sale. Null — no such answered offer.
 */
async function decidedPotOfferOf(db: Database, transactionId: number): Promise<{ offer: PotOffer; decision: SaleDecisionRow } | null> {
  const decision = (await listActiveSaleDecisions(db, [transactionId])).get(transactionId);
  if (decision === undefined || decision.source !== "dispute" || !["pot", "split", "nobody"].includes(decision.kind)) return null;
  const report = (await listCurrentReportsOfSales(db, [transactionId])).find((one) => one.lines.some((line) => line.transactionId === transactionId));
  if (report === undefined) return null;
  const handin = await findHandinByShift(db, report.shiftId);
  if (handin === null) return null;
  const mark = (await listHandinMarks(db, handin.id)).find((one) => one.transactionId === transactionId);
  // Only a sale that was given to the pot: its word was «общак» (kept, or withdrawn/«ничья» by the answer, by the owner).
  if (mark === undefined || (mark.statement !== "pot" && mark.statement !== null && mark.statement !== "not_mine")) return null;
  const sale = (await listHandinSalesByIds(db, [transactionId]))[0];
  return {
    offer: {
      handinId: handin.id, shiftId: report.shiftId, userId: report.userId, transactionId, pageId: sale?.pageId ?? 0, kind: sale?.kind ?? "",
      netMills: sale?.netMills ?? 0, occurredAt: sale?.occurredAt ?? new Date(0), note: mark.note,
    },
    decision,
  };
}

/** The window of an offer of the pot: the sale, the person and their why, the three answers with what each gives. */
async function potOfferDisputeOf(app: ClaimsApp, offer: PotOffer, now: Date, decided: SaleDecisionRow | null = null): Promise<SaleDisputeResponse> {
  const { db } = app;
  const sale = (await listHandinSalesByIds(db, [offer.transactionId]))[0];
  const names = await listHandinNames(db, [offer.userId, ...(sale?.home?.shares.map((share) => share.userId) ?? [])]);
  const name = names.get(offer.userId) ?? `#${offer.userId}`;
  const reports = await listCurrentReportsOfSales(db, [offer.transactionId]);
  const own = reports.find((report) => report.userId === offer.userId);
  const line = own?.lines.find((one) => one.transactionId === offer.transactionId);
  const net = sale?.netMills ?? 0;
  const held = reports.filter((report) => report.lines.some((one) => one.transactionId === offer.transactionId));
  const heldNames = await listHandinNames(db, held.map((report) => report.userId));
  return {
    sale: sale === undefined ? null : {
      transactionId: sale.transactionId, pageLabel: sale.pageLabel, platform: sale.platform, kind: sale.kind, occurredAt: sale.occurredAt.toISOString(),
      netMills: sale.netMills, fan: sale.fan,
    },
    home: sale?.home == null ? null : {
      kind: sale.home.home, reason: sale.home.reason, words: SALE_HOME_REASON_TEXT[sale.home.reason as SaleHomeReason] ?? sale.home.reason,
      shares: sale.home.shares.map((share) => ({ userId: share.userId, name: names.get(share.userId) ?? `#${share.userId}`, mills: share.mills })),
    },
    parties: [{
      userId: offer.userId, name, role: "first",
      says: [offer.note === null ? "в общак" : `в общак: ${offer.note}`],
      countedMills: line === undefined ? null : line.amountMills, claimedMills: line?.claimedMills ?? null, shiftId: own?.shiftId ?? offer.shiftId,
    }],
    claims: [],
    cards: [],
    facts: null,
    outcomes: decided !== null ? [] : [
      { outcome: "pot", key: "pot", label: "В общак", gives: [{ userId: offer.userId, mills: 0 }], shares: [] },
      { outcome: "return", key: "return", label: `Вернуть ${personNameForms(name).dat}`, gives: [{ userId: offer.userId, mills: net }], shares: [] },
      { outcome: "nobody", key: "nobody", label: "Никому", gives: [{ userId: offer.userId, mills: 0 }], shares: [] },
    ],
    decision: decided === null ? null : {
      outcome: decided.kind === "pot" ? "в общак" : decided.kind === "nobody" ? "никому" : `вернуть ${personNameForms(name).dat}`,
      note: decided.note,
      decidedAt: decided.decidedAt.toISOString(),
      by: decided.decidedByUserId === null ? null : (await listHandinNames(db, [decided.decidedByUserId])).get(decided.decidedByUserId) ?? null,
    },
    reports: held.map((report) => ({ userId: report.userId, name: heldNames.get(report.userId) ?? `#${report.userId}`, shiftId: report.shiftId, reportDate: report.reportDate })),
    potOffer: { userId: offer.userId, name, note: offer.note },
    serverNow: now.toISOString(),
  };
}

// ── The agent's read ─────────────────────────────────────────────────────────

function decisionWords(decision: SaleDecisionRow, nameOf: (id: number) => string, pageLabel: string | null): string {
  const where = pageLabel === null ? "" : `${pageLabel}: `;
  const what = decision.kind === "nobody" ? "никому"
    : decision.kind === "pot" ? `в общак ${decision.pot ?? ""}`.trim()
      : decision.shares.map((share) => `${nameOf(share.userId)}${share.percent === 100 ? "" : ` ${share.percent}%`}`).join(" и ");
  const by = decision.source === "ledger" ? `из ledger${decision.saidBy ? `, сказал ${decision.saidBy}` : ""}` : "решение владельца";
  return `${where}продажа ${decision.transactionId ?? "не привязана"}: ${what} (${by}${decision.note ? `; ${decision.note.slice(0, 160)}` : ""})`;
}

/** `agentSaleClaims`: the decisions and claims of a person or a sale on the key's pages, each with a line of words. */
export async function readAgentSaleClaims(
  app: ClaimsApp,
  input: { pageIds: readonly number[]; person?: string | undefined; telegramUserId?: number | undefined; transactionId?: number | undefined; scope: "open" | "all" },
  now: Date = new Date(),
): Promise<AgentSaleClaimsResponse> {
  const { db } = app;
  const granted = new Set(input.pageIds);
  let userIds: number[] | null = null;
  if (input.person !== undefined || input.telegramUserId !== undefined) {
    const named = await findHandinPersonBy(db, { ...(input.person !== undefined ? { code: input.person } : {}), ...(input.telegramUserId !== undefined ? { telegramUserId: input.telegramUserId } : {}) });
    if (named === null) throw new NotFoundError("Not found");
    userIds = named.userIds;
  }
  const of = {
    ...(input.transactionId !== undefined ? { transactionIds: [input.transactionId] } : {}),
    ...(userIds !== null ? { involvingUserIds: userIds } : {}),
  };
  const claims = [
    ...await listSaleClaims(db, { ...of, ...(input.scope === "open" ? { states: ["asked", "owner"] as const } : {}), limit: 500 }),
    // Not over either: a take the side was told of and has not answered while its notice is open (they may still
    // object). Read by its own days, so the agreements of months never crowd an open dispute out of the list.
    ...(input.scope !== "open" ? [] : (await listOpenTakeNotices(db, now, of)).slice(0, 500)),
  ].filter((claim) => claim.pageId !== null && granted.has(claim.pageId));
  const decisions = (await listSaleDecisions(db, {
    ...(input.transactionId !== undefined ? { transactionIds: [input.transactionId] } : {}),
    ...(userIds !== null ? { userIds } : {}),
    activeOnly: input.scope === "open",
    limit: 500,
  })).filter((decision) => decision.pageId !== null && granted.has(decision.pageId));
  const codes = await listHandinPeopleOfUsers(db, decisions.flatMap((one) => one.shares.map((share) => share.userId)));
  const names = await listHandinNames(db, decisions.flatMap((one) => one.shares.map((share) => share.userId)));
  const pages = await listMatterPageLabels(db);
  const sales = new Map((await listHandinSalesByIds(db, claims.flatMap((claim) => (claim.transactionId === null ? [] : [claim.transactionId])))).map((sale) => [sale.transactionId, sale]));
  const wires = await claimWires(db, claims);
  const nameOf = (id: number) => names.get(id) ?? `#${id}`;
  return {
    decisions: decisions.map((decision) => {
      const pageLabel = decision.pageId === null ? null : pages.labelOf.get(decision.pageId) ?? null;
      return {
        id: decision.id, transactionId: decision.transactionId, pageLabel, kind: decision.kind,
        shares: decision.shares.map((share) => ({ person: codes.get(share.userId)?.code ?? null, name: nameOf(share.userId), percent: share.percent })),
        pot: decision.pot, outcome: decision.outcome, note: decision.note, saidBy: decision.saidBy, decidedAt: decision.decidedAt.toISOString(),
        active: decision.state === "active", needsLink: decision.needsLink, words: decisionWords(decision, nameOf, pageLabel),
      };
    }),
    claims: wires.map((wire, at) => {
      const sale = claims[at]!.transactionId === null ? undefined : sales.get(claims[at]!.transactionId!);
      const who = wire.claimant?.name ?? "кто-то";
      const what = wire.statement === "share" ? `записывает пополам с ${wire.side?.name ?? "коллегой"}` : wire.kind === "double" ? `и ${wire.side?.name ?? "коллега"} посчитали в отчётах` : `записывает себе (по правилу ${wire.side?.name ?? "ничья"})`;
      // A take stands without the side's answer: counted as written, the side told.
      const state = wire.state === "agreed" && wire.answer === null ? "записано, вторая сторона не отвечала"
        : { asked: "ждёт ответа", agreed: "согласовано", owner: "у владельца", decided: "решено", withdrawn: "снято" }[wire.state];
      return {
        ...wire,
        netMills: sale?.netMills ?? null,
        occurredAt: sale?.occurredAt.toISOString() ?? null,
        words: `${wire.pageLabel ?? ""} ${sale ? money(sale.netMills) : ""}: ${who} ${what}; ${state}`.trim(),
      };
    }),
    serverNow: now.toISOString(),
  };
}
