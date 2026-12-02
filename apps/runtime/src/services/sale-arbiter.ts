import type {
  AgentSaleDispute,
  AgentSaleDisputesResponse,
  AgentSaleDisputeWriteResponse,
  AgentSaleVerdict,
  AgentSaleVerdictResponse,
  AgentSaleVerdictsResponse,
} from "@agency_hub_core/contracts";
import { moscowDayOfMs } from "@agency_hub_core/shared";
import {
  announceSaleDecision,
  findHandinPersonBy,
  insertSaleClaim,
  isTestPage,
  listActiveSaleDecisions,
  listCurrentReportsOfSales,
  listHandinNames,
  listHandinPeopleOfUsers,
  listHandinSalesByIds,
  listSaleClaims,
  listSaleDecisions,
  listShiftReportReviewers,
  lockSaleSettlements,
  type Database,
  type HandinPerson,
  type HandinSaleRow,
  type SaleClaimRow,
  type SaleDecisionRow,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { loadEffectiveConfigField } from "./effective-config.ts";
import { BadRequestError, ConflictError, NotFoundError } from "./errors.ts";
import { applySaleDecision, countsOrDisputes, fanName, paidDaysOf, refusePaidDays, runSaleClaims, type SettleBy } from "./sale-claims.ts";
import { currentSharesOf, isOwnersWord, moveWordsOf, openSaleDispute } from "./sale-moves.ts";
import { splitShares, validateShares } from "./sale-rule.ts";
import { isCardDispute } from "./shift-report-board.ts";

/**
 * Gengar's line of a sale's dispute (the sale game, PR-H3; plan §1.2). A dispute of two chatters who hand shifts in by
 * the board stays the decider's claim (`sale_claims.state = 'owner'`) and waits for Gengar until `arbiter_until`: while
 * the live setting `saleArbiterMinutes` is above 0 and that moment has not come, the decider does not see it (no matter
 * of «Ждут вас»), both sides read «спор у Генгара, ответит до ЧЧ:ММ» on their boards and Gengar's routine may decide it
 * (`agentSaleVerdict`, line 2). Past it, or with the setting at 0 (the ones already waiting too), the decider sees it at
 * once: on the claims' pass, or when «Ждут вас» is read.
 *
 * It goes to Gengar only when all of these hold (`arbiterUntilFor`): the setting is on; the sale is not the pot's and
 * not «мимо площадки»; the day is not paid; no decision of the owner's or Gengar's stands on it; both sides are working
 * chatters who hand shifts in by the board; a reviewer agent's key covers the sale's page; and it is not a dispute of
 * Gengar's own card (`isCardDispute`). Anything else is the decider's at once, as before.
 *
 * Gengar's decision takes effect at once (the decisions' own path, a quiet version of the reports holding the sale, a
 * share landing in its person's current or next shift); it is announced once (`announced_at`), and either side may
 * appeal it to the decider (`appealSaleVerdict`): the decision stands until the decider's word, and the payouts of both
 * sides wait for it (the ledger reads the appeal's people).
 */

type ArbiterApp = Pick<AppContext, "db" | "config" | "logger">;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** The live setting: how long a board dispute waits for Gengar, in minutes; 0 — Gengar's line is off. */
export async function saleArbiterMinutesNow(app: Pick<AppContext, "db" | "config">): Promise<number> {
  const value = await loadEffectiveConfigField(app.db, app.config, "saleArbiterMinutes");
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(1440, Math.trunc(value)) : 0;
}

/** Whether a dispute is on Gengar's line now: the decider's claim, the setting on, its deadline still ahead. Pure. */
export function inArbiter(claim: Pick<SaleClaimRow, "state" | "arbiterUntil">, minutes: number, now: Date): boolean {
  return minutes > 0 && claim.state === "owner" && claim.arbiterUntil !== null && claim.arbiterUntil.getTime() > now.getTime();
}

/** «ЧЧ:ММ» of a moment, Moscow time. Pure. */
export function moscowClock(at: Date): string {
  return new Date(at.getTime() + 3 * HOUR_MS).toISOString().slice(11, 16);
}

/** What a dispute is, as the routing reads it: the claim as it is about to be written. */
export type ArbiterDispute = Pick<SaleClaimRow, "transactionId" | "kind" | "origin" | "escalatedWhy" | "answer" | "claimantUserId" | "sideUserId">;

/**
 * When a dispute about to go to the decider waits for Gengar until instead (now + the setting's minutes), or null — the
 * decider's at once. Read in the caller's transaction (the settlements' turn taken); `minutes` is the setting read
 * before it, `dayPaid` the ledger's word on the reports' days read before it too.
 */
export async function arbiterUntilFor(
  db: Database,
  input: { minutes: number; claim: ArbiterDispute; dayPaid: boolean; now: Date },
): Promise<Date | null> {
  const { minutes, claim, now } = input;
  if (minutes <= 0 || input.dayPaid) return null;
  // A colleague's «Не согласен» or the board's «Спор»: never a paid day's, a third holder's, a question with nobody to ask.
  if (claim.kind !== "claim" || claim.escalatedWhy !== "disagree") return null;
  // Gengar never judges his own card of the report check.
  if (isCardDispute(claim)) return null;
  if (claim.transactionId === null || claim.claimantUserId === null || claim.sideUserId === null) return null;
  const sale = (await listHandinSalesByIds(db, [claim.transactionId]))[0];
  if (sale === undefined || sale.home?.home === "pot") return null;
  const active = (await listActiveSaleDecisions(db, [claim.transactionId])).get(claim.transactionId);
  if (active !== undefined) {
    if (active.line === 2 || active.line === 3 || active.kind !== "split") return null;
    if (await isOwnersWord(db, active)) return null;
  }
  // Two working chatters of the board, two people.
  const people = await listHandinPeopleOfUsers(db, [claim.claimantUserId, claim.sideUserId]);
  const onBoard = (userId: number) => {
    const one = people.get(userId);
    return one !== undefined && one.kind !== "agent" && one.state !== "left" && one.submitsShiftSince !== null ? one : null;
  };
  const claimant = onBoard(claim.claimantUserId);
  const side = onBoard(claim.sideUserId);
  if (claimant === null || side === null || claimant.personId === side.personId) return null;
  // A reviewer agent's live key covers the sale's page (as the report check's reviewer is found).
  const realm = (await isTestPage(db, sale.pageId)) ? "test" as const : "live" as const;
  if ((await listShiftReportReviewers(db, { pageIds: [sale.pageId], realm, at: now })).length === 0) return null;
  return new Date(now.getTime() + minutes * MINUTE_MS);
}

// ── What the agent reads ─────────────────────────────────────────────────────

/** The agent's scope: the key's pages and its realm. */
export interface ArbiterScope {
  pageIds: readonly number[];
  realm: "live" | "test";
}

/** How the agent names the people of a sale: code, name, Telegram id. */
async function namer(db: Database, userIds: readonly number[]) {
  const unique = [...new Set(userIds)];
  const people = await listHandinPeopleOfUsers(db, unique);
  const names = await listHandinNames(db, unique);
  return (userId: number) => {
    const person = people.get(userId);
    return {
      userId,
      personCode: person?.code ?? null,
      name: person?.displayName ?? names.get(userId) ?? `#${userId}`,
      telegramUserId: person?.telegramUserId ?? null,
    };
  };
}

const saleWordsOf = (sale: HandinSaleRow) => ({
  transactionId: sale.transactionId,
  pageLabel: sale.pageLabel,
  saleKind: sale.kind,
  fanName: fanName(sale.fan),
  netMills: sale.netMills,
  occurredAt: sale.occurredAt.toISOString(),
  day: moscowDayOfMs(sale.occurredAt.getTime()),
});

/**
 * `agentSaleDisputes`: the disputes of the key's pages that wait for Gengar now (`due`, the default), or every open one
 * that was routed to him (`due=false`: past their deadline too, `due: false` on each), the oldest deadline first.
 */
export async function readArbiterDisputes(
  app: ArbiterApp,
  scope: ArbiterScope,
  input: { due?: "true" | "false" | undefined },
  now: Date = new Date(),
): Promise<AgentSaleDisputesResponse> {
  const { db } = app;
  const minutes = await saleArbiterMinutesNow(app);
  const dueOnly = input.due !== "false";
  const routed = (await listSaleClaims(db, { states: ["owner"], pageIds: scope.pageIds, realm: scope.realm, withArbiter: true, limit: null }))
    .filter((claim) => claim.transactionId !== null && (!dueOnly || inArbiter(claim, minutes, now)));
  const byTx = new Map<number, SaleClaimRow[]>();
  for (const claim of routed) byTx.set(claim.transactionId!, [...(byTx.get(claim.transactionId!) ?? []), claim]);
  const ids = [...byTx.keys()];
  const sales = new Map((await listHandinSalesByIds(db, ids)).map((sale) => [sale.transactionId, sale]));
  const decisions = await listActiveSaleDecisions(db, ids);
  const sharesOf = (sale: HandinSaleRow) => currentSharesOf(sale, decisions.get(sale.transactionId)) ?? [];
  const person = await namer(db, [
    ...routed.flatMap((claim) => [claim.claimantUserId, claim.sideUserId]).filter((id): id is number => id !== null),
    ...[...sales.values()].flatMap((sale) => sharesOf(sale).map((share) => share.userId)),
  ]);
  const disputes: AgentSaleDispute[] = [];
  for (const [transactionId, claims] of byTx) {
    const sale = sales.get(transactionId);
    if (sale === undefined) continue;
    const lead = [...claims].sort((a, b) => a.claimedAt.getTime() - b.claimedAt.getTime() || a.id - b.id)[0]!;
    if (lead.claimantUserId === null) continue;
    const sides = [...new Set(claims.flatMap((claim) => [claim.claimantUserId, claim.sideUserId]).filter((id): id is number => id !== null))];
    const words = claims.flatMap((claim) => [
      claim.claimantNote === null || claim.claimantUserId === null ? null : `${person(claim.claimantUserId).name}: ${claim.claimantNote}`,
      claim.answerNote === null || claim.sideUserId === null ? null : `${person(claim.sideUserId).name}: ${claim.answerNote}`,
    ]).filter((line): line is string => line !== null);
    const deadline = claims.map((claim) => claim.arbiterUntil!.getTime()).sort((a, b) => a - b)[0]!;
    disputes.push({
      ...saleWordsOf(sale),
      claimIds: claims.map((claim) => claim.id),
      claimant: person(lead.claimantUserId),
      sides: sides.map(person),
      question: words.join("\n"),
      shares: sharesOf(sale).map((share) => ({ userId: share.userId, personCode: person(share.userId).personCode, percent: share.percent })),
      decisionId: decisions.get(transactionId)?.id ?? null,
      arbiterUntil: new Date(deadline).toISOString(),
      due: claims.some((claim) => inArbiter(claim, minutes, now)),
    });
  }
  disputes.sort((a, b) => a.arbiterUntil.localeCompare(b.arbiterUntil) || a.transactionId - b.transactionId);
  return { arbiterMinutes: minutes, disputes };
}

/** The Moscow day a sale counts in: the newest report whose line counts it, else the sale's own day. */
async function reportDateOf(db: Database, sale: HandinSaleRow): Promise<string> {
  const reports = (await listCurrentReportsOfSales(db, [sale.transactionId]))
    .filter((report) => report.lines.some((line) => line.transactionId === sale.transactionId && line.amountMills !== 0))
    .sort((a, b) => b.reportDate.localeCompare(a.reportDate));
  return reports[0]?.reportDate ?? moscowDayOfMs(sale.occurredAt.getTime());
}

/**
 * `agentSaleVerdictsUnannounced`: Gengar's decisions standing on the key's pages that were not announced yet, younger
 * than a day, with what the one message names: the sale, each share's person (name, code, Telegram id) and amount, why.
 */
export async function readUnannouncedVerdicts(app: ArbiterApp, scope: ArbiterScope, now: Date = new Date()): Promise<AgentSaleVerdictsResponse> {
  const { db } = app;
  const decisions = (await listSaleDecisions(db, {
    activeOnly: true, lines: [2], unannounced: true, pageIds: scope.pageIds, realm: scope.realm, since: new Date(now.getTime() - DAY_MS),
  })).filter((decision) => decision.transactionId !== null && decision.kind === "split");
  const sales = new Map((await listHandinSalesByIds(db, decisions.map((decision) => decision.transactionId!))).map((sale) => [sale.transactionId, sale]));
  const person = await namer(db, decisions.flatMap((decision) => decision.shares.map((share) => share.userId)));
  const verdicts: AgentSaleVerdict[] = [];
  for (const decision of decisions.sort((a, b) => a.decidedAt.getTime() - b.decidedAt.getTime() || a.id - b.id)) {
    const sale = sales.get(decision.transactionId!);
    if (sale === undefined) continue;
    const mills = splitShares(sale.netMills, decision.shares);
    verdicts.push({
      decisionId: decision.id,
      ...saleWordsOf(sale),
      reportDate: await reportDateOf(db, sale),
      decidedAt: decision.decidedAt.toISOString(),
      why: decision.note ?? "",
      shares: decision.shares.map((share) => ({ ...person(share.userId), percent: share.percent, mills: mills.find((one) => one.userId === share.userId)?.mills ?? 0 })),
    });
  }
  return { verdicts };
}

// ── Gengar's decision ────────────────────────────────────────────────────────

/** The agent who decides, and the pages its key reaches. */
export interface ArbiterActor {
  agentKeyId: number;
  pageIds: readonly number[];
}

const LONG_DASH = "—";

/**
 * `agentSaleVerdict`: Gengar's decision of a dispute on his line. Refused before anything is written: a long dash in why
 * (400 `long_dash`); a sale off the key's pages (404); a paid day (409 `day_paid`, the ledger asked first, 503 when it
 * cannot say). In the settlements' turn: the dispute on Gengar's line now (else 409 `arbiter_expired`, or `no_dispute`),
 * not a dispute of his own card, no decision of Gengar's or the owner's on the sale (409); the shares whole of 100 among
 * the dispute's sides only, by person, none of $0 on a sale that is not (400). `dryRun` — all of it, nothing written.
 * Written: a decision of line 2 (no person decided it: `decided_by_user_id` null, the key named), replacing what stood;
 * its questions closed, a quiet version of every report holding the sale, the shares landing (`applySaleDecision`).
 */
export async function decideSaleAsArbiter(
  app: ArbiterApp,
  actor: ArbiterActor,
  input: { transactionId: number; shares: ReadonlyArray<{ person: string; percent: number }>; why: string; ref?: string | undefined; dryRun?: boolean | undefined },
  now: Date = new Date(),
): Promise<AgentSaleVerdictResponse> {
  const { db } = app;
  const why = input.why.trim();
  if (why === "") throw new BadRequestError("Gengar's decision says why", { reason: "why_required" });
  if (why.includes(LONG_DASH)) throw new BadRequestError("No long dash in why: people read it as written", { reason: "long_dash" });
  const sale = (await listHandinSalesByIds(db, [input.transactionId]))[0];
  if (sale === undefined || !actor.pageIds.includes(sale.pageId)) throw new NotFoundError("Not found");
  const transactionId = sale.transactionId;

  /** The dispute on Gengar's line, read where it is used: its sides by person, and the decision standing. */
  const check = async (txDb: Database) => {
    const minutes = await saleArbiterMinutesNow(app);
    const open = await listSaleClaims(txDb, { transactionIds: [transactionId], states: ["asked", "owner"], limit: null });
    const routed = open.filter((claim) => claim.state === "owner" && claim.arbiterUntil !== null);
    if (routed.length === 0) throw new ConflictError("No dispute of this sale waits for Gengar", { reason: "no_dispute" });
    if (!routed.some((claim) => inArbiter(claim, minutes, now))) {
      throw new ConflictError("Gengar's time on this dispute is over: the decider has it now", { reason: "arbiter_expired" });
    }
    if (routed.some((claim) => isCardDispute(claim))) throw new ConflictError("A dispute of Gengar's own card is the decider's", { reason: "card_dispute" });
    const active = (await listActiveSaleDecisions(txDb, [transactionId])).get(transactionId);
    if (active?.line === 2) throw new ConflictError("Gengar has decided this sale already", { reason: "verdict" });
    if (active !== undefined && (active.line === 3 || (await isOwnersWord(txDb, active)))) {
      throw new ConflictError("The owner decided this sale: the decision is final", { reason: "owner_decision" });
    }
    const sideIds = [...new Set(routed.flatMap((claim) => [claim.claimantUserId, claim.sideUserId]).filter((id): id is number => id !== null))];
    return { active: active ?? null, sides: await listHandinPeopleOfUsers(txDb, sideIds) };
  };

  /** The shares by the sides' logins, checked whole: of 100, a person once, none of $0 on a sale that is not. */
  const sharesOf = (sides: ReadonlyMap<number, HandinPerson>) => {
    const byCode = new Map<string, number>();
    for (const [userId, person] of sides) if (!byCode.has(person.code)) byCode.set(person.code, userId);
    const strangers = input.shares.map((share) => share.person).filter((code) => !byCode.has(code));
    if (strangers.length > 0) {
      throw new BadRequestError(`Not a side of the dispute: ${strangers.join(", ")} (its sides: ${[...byCode.keys()].join(", ")})`, { reason: "not_a_side" });
    }
    const shares = input.shares.map((share) => ({ userId: byCode.get(share.person)!, percent: share.percent })).sort((a, b) => a.userId - b.userId);
    const refused = validateShares(shares, { net: sale.netMills, personOf: (userId) => sides.get(userId)?.personId ?? null });
    if (refused !== null) throw new BadRequestError(`The shares are not valid: ${refused}`, { reason: refused });
    return shares;
  };

  // The days of the reports that count the sale, asked of the ledger before the turn: a paid one is never Gengar's.
  const counting = (await listCurrentReportsOfSales(db, [transactionId]))
    .filter((report) => report.lines.some((line) => line.transactionId === transactionId && countsOrDisputes(line)));
  refusePaidDays(await paidDaysOf(app, counting, { strict: true }));

  const before = await check(db);
  const shares = sharesOf(before.sides);
  const person = await namer(db, shares.map((share) => share.userId));
  const mills = splitShares(sale.netMills, shares);
  const sharesWire = shares.map((share) => ({ ...person(share.userId), percent: share.percent, mills: mills.find((one) => one.userId === share.userId)?.mills ?? 0 }));
  if (input.dryRun === true) {
    return { written: false, decisionId: null, transactionId, shares: sharesWire, versions: [], savedAt: now.toISOString() };
  }

  const by: SettleBy = { door: "telegram", actorUserId: null, agentKeyId: actor.agentKeyId, telegramMessageRef: null, telegramSenderId: null };
  const applied = await applySaleDecision(app, {
    transactionId,
    insert: {
      kind: "split", shares, pot: null, outcome: shares.length === 1 ? "first" : "said", note: why, decidedByUserId: null, decidedAt: now,
      saidBy: "Генгар", source: "agent", ledgerDecisionId: null, ledgerRef: null, sourceLink: input.ref ?? null, agentKeyId: actor.agentKeyId,
      // Gengar's line; it replaces what stood (a move of the chatters), and its one announcement is still to come.
      line: 2, replacesDecisionId: before.active?.id ?? null, announcedAt: null,
    },
    // Again in the turn: still on Gengar's line, the same decision standing, the same sides.
    first: async (txDb) => {
      const again = await check(txDb);
      if ((again.active?.id ?? null) !== (before.active?.id ?? null)) throw new ConflictError("The sale has changed: read it again", { reason: "stale" });
      sharesOf(again.sides);
      return {};
    },
    madeFor: (decisionId) => ({ kind: "decision", decisionId: decisionId!, transactionId, outcome: "said" }),
    by,
    // Never a paid day: the ledger asked of every report it writes, one that appeared since is 409 `stale`.
    paidPolicy: "refuse",
  }, sale, now);
  if (applied.decisionId === null) throw new Error("Gengar's decision was not written");
  return {
    written: true, decisionId: applied.decisionId, transactionId, shares: sharesWire,
    versions: applied.versions.map((one) => ({ shiftId: one.shiftId, version: one.version })), savedAt: now.toISOString(),
  };
}

/**
 * `agentSaleVerdictAnnounce`: the one announcement of Gengar's decision reserved (`announced_at`), atomically. A decision
 * off the key's pages, not Gengar's, or none — 404; replaced or cancelled — 409 `superseded`; announced already — 409
 * `already_announced`.
 */
export async function announceSaleVerdict(app: ArbiterApp, actor: Pick<ArbiterActor, "pageIds">, decisionId: number, now: Date = new Date()) {
  const { db } = app;
  const found = (await listSaleDecisions(db, { ids: [decisionId] }))[0];
  if (found === undefined || found.pageId === null || !actor.pageIds.includes(found.pageId) || found.line !== 2) throw new NotFoundError("Not found");
  if (await announceSaleDecision(db, { id: decisionId, at: now })) return { decisionId, announcedAt: now.toISOString() };
  const again = (await listSaleDecisions(db, { ids: [decisionId] }))[0] ?? found;
  if (again.state !== "active") throw new ConflictError("Gengar's decision was replaced or cancelled", { reason: "superseded" });
  throw new ConflictError("Gengar's decision is announced already", { reason: "already_announced" });
}

// ── An appeal ────────────────────────────────────────────────────────────────

/**
 * The people of Gengar's decision who may appeal it: each share's (the 0% too), and both sides of the dispute it closed.
 */
async function verdictSides(db: Database, verdict: SaleDecisionRow): Promise<number[]> {
  const closed = await listSaleClaims(db, { decisionIds: [verdict.id], limit: null });
  const words = moveWordsOf(verdict);
  return [...new Set([
    ...verdict.shares.map((share) => share.userId),
    ...closed.flatMap((claim) => [claim.claimantUserId, claim.sideUserId]),
    ...(words === null ? [] : [words.fromUserId, words.toUserId]),
  ].filter((id): id is number => id !== null))];
}

/**
 * «Не согласен: владельцу» on Gengar's decision (the board's `shiftReportAppeal`, the agent's `agentSaleAppeal`): either
 * side of it, the one it gave nothing too (`userIds` — the appellant's logins). A paid day — 409 `day_paid`; not
 * Gengar's decision standing — 409 `not_verdict`; another than the one shown (`expectedDecisionId`) — 409 `stale`;
 * not a side — `notSide()`. An appeal already open is the same one. Written: the decider's claim of the board (origin
 * `move`, no report of the claimant, `appeal`), never Gengar's again; the decision stands until the decider's word,
 * and the ledger holds the payouts of both sides while it is open (the claims' trigger tells its feed).
 */
export async function appealSaleVerdict(
  app: ArbiterApp,
  input: { transactionId: number; userIds: readonly number[]; expectedDecisionId?: number | undefined; note: string | null; notSide: () => Error },
  now: Date = new Date(),
): Promise<{ claimId: number | null }> {
  const { db } = app;
  const note = input.note === null || input.note.trim() === "" ? null : input.note.trim();
  const sale = (await listHandinSalesByIds(db, [input.transactionId]))[0];
  if (sale === undefined) throw input.notSide();
  const verdictOf = async (txDb: Database) => {
    const active = (await listActiveSaleDecisions(txDb, [input.transactionId])).get(input.transactionId);
    if (active === undefined || active.line !== 2) throw new ConflictError("Это не решение Генгара: его можно оспорить только «Спором»", { reason: "not_verdict" });
    if (input.expectedDecisionId !== undefined && active.id !== input.expectedDecisionId) {
      throw new ConflictError("Продажа изменилась: обновите отчёт", { reason: "stale" });
    }
    const sides = await verdictSides(txDb, active);
    const people = await listHandinPeopleOfUsers(txDb, [...sides, ...input.userIds]);
    const personOf = (userId: number) => people.get(userId)?.personId ?? -userId;
    const mine = new Set(input.userIds.map(personOf));
    if (!sides.some((userId) => mine.has(personOf(userId)))) throw input.notSide();
    return { active, sides, personOf, mine };
  };
  await verdictOf(db);
  // The days of the reports that count the sale: a paid one is the owner's alone, by his own way (409 `day_paid`).
  const counting = (await listCurrentReportsOfSales(db, [input.transactionId]))
    .filter((report) => report.lines.some((line) => line.transactionId === input.transactionId && countsOrDisputes(line)));
  refusePaidDays(await paidDaysOf(app, counting));
  const claimId = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await lockSaleSettlements(txDb);
    const { sides, personOf, mine } = await verdictOf(txDb);
    // One open question of a sale: an appeal (or a dispute) already waits — the same one.
    const open = await listSaleClaims(txDb, { transactionIds: [input.transactionId], states: ["asked", "owner"], limit: null });
    if (open.length > 0) return open[0]!.id;
    const claimant = sides.find((userId) => mine.has(personOf(userId)) && input.userIds.includes(userId))
      ?? sides.find((userId) => mine.has(personOf(userId)))!;
    const side = sides.find((userId) => !mine.has(personOf(userId))) ?? null;
    const inserted = await insertSaleClaim(txDb, {
      transactionId: input.transactionId, pageId: sale.pageId, kind: "claim", claimantUserId: claimant, claimantHandinId: null, claimantVersion: null,
      statement: null, shareWithUserId: null, claimantNote: note, claimedAt: now, sideUserId: side, sideShiftId: null,
      state: "owner", escalatedAt: now, escalatedWhy: "appeal", origin: "move", arbiterUntil: null,
    }, now);
    if (inserted === null) throw new ConflictError("Продажа изменилась: обновите отчёт", { reason: "stale" });
    return inserted.id;
  });
  await runSaleClaims(app, now).catch((error: unknown) => warn(app, error, "the claims pass after an appeal"));
  return { claimId };
}

// ── The agent's doors «со слов» ──────────────────────────────────────────────

/** Whose words: the key, its pages, the message's sender and the message. */
export interface ArbiterSaidActor extends ArbiterActor {
  telegramUserId: number;
  sourceRef: string;
}

const senderNotPerson = () => new ConflictError("The message's sender is no side of this sale", { reason: "sender_not_person" });

/** The sender of the message: a working person of the board, their logins. */
async function senderOf(db: Database, telegramUserId: number): Promise<{ personId: number; userIds: number[] }> {
  const sender = await findHandinPersonBy(db, { telegramUserId });
  if (sender === null || sender.userIds.length === 0) throw senderNotPerson();
  const person = (await listHandinPeopleOfUsers(db, [sender.userIds[0]!])).get(sender.userIds[0]!);
  if (person === undefined || person.submitsShiftSince === null) {
    throw new ConflictError("The sender does not hand shifts in by the board", { reason: "not_on_board" });
  }
  return sender;
}

/**
 * `agentSaleDisputeOpen`: «Спор» on a sale on a chatter's behalf, from their own message — the board's «Спор» exactly
 * (`openSaleDispute`): to Gengar (`arbiterUntil`) or to the decider. The sender must hold a share of the sale now, be
 * named by the move it stands by, or hold it in a report of theirs (else 409 `sender_not_person`).
 */
export async function openSaleDisputeSaid(
  app: ArbiterApp,
  actor: ArbiterSaidActor,
  input: { transactionId: number; note: string | null },
  now: Date = new Date(),
): Promise<AgentSaleDisputeWriteResponse> {
  const { db } = app;
  const sale = (await listHandinSalesByIds(db, [input.transactionId]))[0];
  if (sale === undefined || !actor.pageIds.includes(sale.pageId)) throw new NotFoundError("Not found");
  const sender = await senderOf(db, actor.telegramUserId);
  const seen = async (txDb: Database): Promise<number | null> => {
    const active = (await listActiveSaleDecisions(txDb, [input.transactionId])).get(input.transactionId);
    const words = active === undefined ? null : moveWordsOf(active);
    const holders = (currentSharesOf(sale, active) ?? []).map((share) => share.userId);
    const named = [...holders, ...(active?.movedByUserId != null ? [active.movedByUserId] : []), ...(words === null ? [] : [words.toUserId])];
    const own = named.find((userId) => sender.userIds.includes(userId));
    if (own !== undefined) return own;
    const report = (await listCurrentReportsOfSales(txDb, [input.transactionId])).find((one) => sender.userIds.includes(one.userId));
    return report?.userId ?? null;
  };
  const claimantUserId = await seen(db);
  if (claimantUserId === null) throw senderNotPerson();
  const opened = await openSaleDispute(app, {
    transactionId: input.transactionId, claimantUserId, userIds: sender.userIds, note: input.note,
    seen: async (txDb) => (await seen(txDb)) !== null, ownPaid: null,
  }, now);
  return { transactionId: input.transactionId, claimId: opened.claimId, arbiterUntil: opened.arbiterUntil?.toISOString() ?? null, savedAt: now.toISOString() };
}

/**
 * `agentSaleAppeal`: «Не согласен: владельцу» on Gengar's decision on a side's behalf, from their own message
 * (`appealSaleVerdict`). The sender must be a side of the decision (else 409 `sender_not_person`).
 */
export async function appealSaleVerdictSaid(
  app: ArbiterApp,
  actor: ArbiterSaidActor,
  input: { transactionId: number; decisionId?: number | undefined; note: string | null },
  now: Date = new Date(),
): Promise<AgentSaleDisputeWriteResponse> {
  const sale = (await listHandinSalesByIds(app.db, [input.transactionId]))[0];
  if (sale === undefined || !actor.pageIds.includes(sale.pageId)) throw new NotFoundError("Not found");
  const sender = await senderOf(app.db, actor.telegramUserId);
  const appealed = await appealSaleVerdict(app, {
    transactionId: input.transactionId, userIds: sender.userIds, expectedDecisionId: input.decisionId, note: input.note, notSide: senderNotPerson,
  }, now);
  return { transactionId: input.transactionId, claimId: appealed.claimId, arbiterUntil: null, savedAt: now.toISOString() };
}

function warn(app: Pick<AppContext, "logger">, error: unknown, what: string) {
  app.logger.warn({ err: error instanceof Error ? error.message : String(error) }, `sale arbiter: ${what} failed; the next pass will`);
}
