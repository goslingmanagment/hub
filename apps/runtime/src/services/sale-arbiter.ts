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
  isTestPerson,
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
import {
  applySaleDecision, cancelWrites, countsOrDisputes, fanName, refreshHomeWithin, refusePaidDays, refuseUnaskedReports, runSaleClaims, withPaidGuard, type SettleBy,
} from "./sale-claims.ts";
import { currentSharesOf, isOwnersWord, moveWordsOf, openSaleDispute } from "./sale-moves.ts";
import { SALE_RULE, splitShares, validateShares } from "./sale-rule.ts";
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

/**
 * Who answers a sale's dispute now: Gengar while every open claim of the sale (`asked`, `owner`) waits on his line; a
 * question still asked of someone, or a claim already the decider's, makes the whole sale the decider's. The one word
 * every door reads (Gengar's list and decision, the decider's matter and decision), so a dispute never hangs between the
 * two. Pure.
 */
export function arbiterHolds(open: ReadonlyArray<Pick<SaleClaimRow, "state" | "arbiterUntil">>, minutes: number, now: Date): boolean {
  return open.length > 0 && open.every((claim) => inArbiter(claim, minutes, now));
}

/**
 * Whether the decider closed a dispute of the sale «По правилу» (a claim of the board decided with no decision, after it
 * went to them): their word is final as their decision is — no new «Спор» of the sale, never Gengar's line. Pure.
 */
export function closedByRule(claims: ReadonlyArray<Pick<SaleClaimRow, "kind" | "state" | "decisionId" | "escalatedAt">>): boolean {
  return claims.some((claim) => claim.kind === "claim" && claim.state === "decided" && claim.decisionId === null && claim.escalatedAt !== null);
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
 * before it, `dayPaid` the ledger's word on the reports' days read before it too. `claim.id` — the claim itself when it
 * is written already (an answer): every OTHER open claim of the sale must wait on Gengar's line too (`arbiterHolds`).
 * After the commit the caller computes the sale's home again (`refreshHomeOf`): its pots are never touched in the turn.
 */
export async function arbiterUntilFor(
  db: Database,
  input: { minutes: number; claim: ArbiterDispute & { id?: number }; dayPaid: boolean; now: Date },
): Promise<Date | null> {
  const { minutes, claim, now } = input;
  if (minutes <= 0 || input.dayPaid) return null;
  // A colleague's «Не согласен» or the board's «Спор»: never a paid day's, a third holder's, a question with nobody to ask.
  if (claim.kind !== "claim" || claim.escalatedWhy !== "disagree") return null;
  // Gengar never judges his own card of the report check.
  if (isCardDispute(claim)) return null;
  if (claim.transactionId === null || claim.claimantUserId === null || claim.sideUserId === null) return null;
  const claims = await listSaleClaims(db, { transactionIds: [claim.transactionId], limit: null });
  // The decider closed a dispute of the sale «По правилу»: final, never Gengar's to judge again.
  if (closedByRule(claims)) return null;
  // Any other open claim of the sale not on Gengar's line (a question still asked, one the decider has): the decider's.
  const others = claims.filter((one) => one.id !== claim.id && (one.state === "asked" || one.state === "owner"));
  if (others.length > 0 && !arbiterHolds(others, minutes, now)) return null;
  const found = (await listHandinSalesByIds(db, [claim.transactionId]))[0];
  if (found === undefined) return null;
  const { sale, off } = await arbiterSaleOf(db, found, now);
  if (off) return null;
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
  // Nobody else holds the sale: Gengar decides between the two alone, never a third holder's share.
  if (await thirdHolds(db, sale, active, new Set([claimant.personId, side.personId]))) return null;
  // A reviewer agent's live key covers the sale's page (as the report check's reviewer is found).
  const realm = (await isTestPage(db, sale.pageId)) ? "test" as const : "live" as const;
  if ((await listShiftReportReviewers(db, { pageIds: [sale.pageId], realm, at: now })).length === 0) return null;
  return new Date(now.getTime() + minutes * MINUTE_MS);
}

/**
 * The sale as the rule has it now, and whether it is off Gengar's line (`off`): the pot's (as any report holding it has
 * it, or as stored), one before the rule, or one whose home is not known. Nothing stored yet: its day is computed now
 * (the hourly job's own computation, as `isPotSale` does) rather than taken for anyone's — in the settlements' turn its
 * pots deferred (the caller's `refreshHomeOf` after the commit), a failure the turn's own (never swallowed: it would
 * leave the transaction aborted).
 */
async function arbiterSaleOf(db: Database, found: HandinSaleRow, now: Date): Promise<{ sale: HandinSaleRow; off: boolean }> {
  let sale = found;
  if (sale.home === null && sale.occurredAt.getTime() >= SALE_RULE.since) {
    await refreshHomeWithin(db, sale.occurredAt, now, { deferPots: true });
    sale = (await listHandinSalesByIds(db, [found.transactionId]))[0] ?? found;
  }
  if (sale.home === null || sale.home.home === "pot" || sale.home.home === "before_rule") return { sale, off: true };
  const potLine = (await listCurrentReportsOfSales(db, [sale.transactionId]))
    .some((report) => report.lines.some((line) => line.transactionId === sale.transactionId && line.rule.home === "pot"));
  return { sale, off: potLine };
}

/**
 * Whether anyone outside the dispute's people (`pair`, by person) holds the sale now: a share of it (the decision
 * standing, else the rule), or a handed-in report of theirs that counts or disputes it. Gengar's decision is between the
 * pair alone: it would take such a holder's share away.
 */
async function thirdHolds(db: Database, sale: HandinSaleRow, active: SaleDecisionRow | undefined, pair: ReadonlySet<number>): Promise<boolean> {
  const transactionId = sale.transactionId;
  const shares = currentSharesOf(sale, active);
  // No decision and the rule does not give the sale whole to its holders ($10 of $40 a third person's, a home of nobody):
  // nobody may say the pair alone holds it — the decider's.
  if (shares === null && active === undefined) {
    const ruled = sale.home?.shares ?? [];
    if (sale.home === null || ruled.reduce((sum, share) => sum + share.mills, 0) !== sale.netMills) return true;
    const people = await listHandinPeopleOfUsers(db, ruled.map((share) => share.userId));
    if (ruled.some((share) => share.mills > 0 && !pair.has(people.get(share.userId)?.personId ?? -share.userId))) return true;
  }
  const holders = [
    ...(shares ?? []).map((share) => share.userId),
    ...(await listCurrentReportsOfSales(db, [transactionId]))
      .filter((report) => report.lines.some((line) => line.transactionId === transactionId && countsOrDisputes(line)))
      .map((report) => report.userId),
  ];
  const people = await listHandinPeopleOfUsers(db, holders);
  return holders.some((userId) => !pair.has(people.get(userId)?.personId ?? -userId));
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
  // Due: a sale Gengar holds now as a whole (`arbiterHolds`) — one with a question still asked, or a claim the decider
  // has, is the decider's and never shown to Gengar as his to decide.
  if (dueOnly && byTx.size > 0) {
    const open = await listSaleClaims(db, { transactionIds: [...byTx.keys()], states: ["asked", "owner"], limit: null });
    for (const transactionId of [...byTx.keys()]) {
      if (!arbiterHolds(open.filter((claim) => claim.transactionId === transactionId), minutes, now)) byTx.delete(transactionId);
    }
  }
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
 * than a day, with what the one message names: the sale, every side's person (name, code, Telegram id) and amount —
 * the one it gave nothing too, at 0 — and why. A decision already appealed to the decider is not announced: the
 * decider's word comes instead.
 */
export async function readUnannouncedVerdicts(app: ArbiterApp, scope: ArbiterScope, now: Date = new Date()): Promise<AgentSaleVerdictsResponse> {
  const { db } = app;
  const listed = (await listSaleDecisions(db, {
    activeOnly: true, lines: [2], unannounced: true, pageIds: scope.pageIds, realm: scope.realm, since: new Date(now.getTime() - DAY_MS),
  })).filter((decision) => decision.transactionId !== null && decision.kind === "split");
  const appealed = new Set((await listSaleClaims(db, { transactionIds: listed.map((decision) => decision.transactionId!), states: ["owner"], limit: null }))
    .filter((claim) => claim.escalatedWhy === "appeal").map((claim) => claim.transactionId));
  const decisions = listed.filter((decision) => !appealed.has(decision.transactionId));
  const sales = new Map((await listHandinSalesByIds(db, decisions.map((decision) => decision.transactionId!))).map((sale) => [sale.transactionId, sale]));
  const sidesOf = new Map<number, number[]>();
  for (const decision of decisions) sidesOf.set(decision.id, await verdictSides(db, decision));
  const everyone = [...new Set([...sidesOf.values()].flat())];
  const person = await namer(db, everyone);
  const people = await listHandinPeopleOfUsers(db, everyone);
  const personOf = (userId: number) => people.get(userId)?.personId ?? -userId;
  const verdicts: AgentSaleVerdict[] = [];
  for (const decision of decisions.sort((a, b) => a.decidedAt.getTime() - b.decidedAt.getTime() || a.id - b.id)) {
    const sale = sales.get(decision.transactionId!);
    if (sale === undefined) continue;
    const mills = splitShares(sale.netMills, decision.shares);
    const shares = decision.shares.filter((share) => share.percent > 0)
      .map((share) => ({ ...person(share.userId), percent: share.percent, mills: mills.find((one) => one.userId === share.userId)?.mills ?? 0 }));
    // Every side of the dispute it decided is told: a person it gave nothing to, once, at 0.
    const told = new Set(shares.map((share) => personOf(share.userId)));
    for (const userId of sidesOf.get(decision.id) ?? []) {
      if (told.has(personOf(userId))) continue;
      told.add(personOf(userId));
      shares.push({ ...person(userId), percent: 0, mills: 0 });
    }
    verdicts.push({
      decisionId: decision.id,
      ...saleWordsOf(sale),
      reportDate: await reportDateOf(db, sale),
      decidedAt: decision.decidedAt.toISOString(),
      why: decision.note ?? "",
      shares,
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
 * cannot say). In the settlements' turn, at its own moment and setting: every open question of the sale on Gengar's line
 * now (else 409 `arbiter_expired`, none — `no_dispute`), none of his own card (`card_dispute`), not the pot's or before
 * the rule (`not_arbiter_sale`), no decision of Gengar's or the owner's on the sale (`verdict`, `owner_decision`), two
 * people as its sides (`not_two_sides`) and nobody else holding the sale (`third_holder`); the shares whole of 100 among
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

  /**
   * The dispute on Gengar's line, read where it is used, at the moment and by the setting of that read (in the turn: a
   * deadline passed or a setting turned off while the decision waited for it is the decider's): every open question of
   * the sale on his line, none of his own card; not the pot's, not before the rule; no decision of Gengar's or the
   * owner's; exactly two people as its sides, and nobody else holding the sale. Its sides by login, the decision standing.
   */
  const check = async (txDb: Database) => {
    const at = new Date();
    const minutes = await saleArbiterMinutesNow({ db: txDb, config: app.config });
    // His own decision first: a verdict repeated after its answer was lost hears it was written (its questions are
    // closed by it, so «no dispute» would hide what stands).
    const active = (await listActiveSaleDecisions(txDb, [transactionId])).get(transactionId);
    if (active?.line === 2) throw new ConflictError("Gengar has decided this sale already", { reason: "verdict" });
    const open = await listSaleClaims(txDb, { transactionIds: [transactionId], states: ["asked", "owner"], limit: null });
    if (open.length === 0) throw new ConflictError("No dispute of this sale waits for Gengar", { reason: "no_dispute" });
    if (open.some((claim) => isCardDispute(claim))) throw new ConflictError("A dispute of Gengar's own card is the decider's", { reason: "card_dispute" });
    if (!arbiterHolds(open, minutes, at)) {
      throw new ConflictError("This dispute is not on Gengar's line now: the decider has it", { reason: "arbiter_expired" });
    }
    const { sale: fresh, off } = await arbiterSaleOf(txDb, (await listHandinSalesByIds(txDb, [transactionId]))[0] ?? sale, at);
    if (off) throw new ConflictError("A sale of the pot or before the rule is the decider's", { reason: "not_arbiter_sale" });
    if (active !== undefined && (active.line === 3 || (await isOwnersWord(txDb, active)))) {
      throw new ConflictError("The owner decided this sale: the decision is final", { reason: "owner_decision" });
    }
    const sideIds = [...new Set(open.flatMap((claim) => [claim.claimantUserId, claim.sideUserId]).filter((id): id is number => id !== null))];
    const sides = await listHandinPeopleOfUsers(txDb, sideIds);
    const pair = new Set(sideIds.map((userId) => sides.get(userId)?.personId ?? -userId));
    if (pair.size !== 2) throw new ConflictError("Gengar decides a dispute of two people only: the decider has it", { reason: "not_two_sides" });
    if (await thirdHolds(txDb, fresh, active, pair)) {
      throw new ConflictError("Someone else holds this sale too: the decider has it", { reason: "third_holder" });
    }
    return { active: active ?? null, sides };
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
  refusePaidDays(await withPaidGuard(app, counting));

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
 * off the key's pages or realm, not Gengar's, or none — 404; replaced or cancelled — 409 `superseded`; appealed (an appeal
 * open, read in the same statement) — 409 `appealed`; announced already — 409 `already_announced`.
 */
export async function announceSaleVerdict(app: ArbiterApp, scope: ArbiterScope, decisionId: number, now: Date = new Date()) {
  const { db } = app;
  const found = (await listSaleDecisions(db, { ids: [decisionId] }))[0];
  if (found === undefined || found.pageId === null || !scope.pageIds.includes(found.pageId) || found.line !== 2) throw new NotFoundError("Not found");
  // The key's realm too: a test key never announces a live decision, nor a live key a test one.
  if ((await isTestPage(db, found.pageId)) !== (scope.realm === "test")) throw new NotFoundError("Not found");
  if (await announceSaleDecision(db, { id: decisionId, at: now })) return { decisionId, announcedAt: now.toISOString() };
  const again = (await listSaleDecisions(db, { ids: [decisionId] }))[0] ?? found;
  if (again.state !== "active") throw new ConflictError("Gengar's decision was replaced or cancelled", { reason: "superseded" });
  if (again.announcedAt === null) throw new ConflictError("Gengar's decision is appealed: the decider's word comes instead", { reason: "appealed" });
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

/** The refusal of an appeal on a paid day: the money is out, nothing moves by a word. */
const VERDICT_DAY_PAID = "Решение Генгара по выплаченному дню оспорить нельзя";

/**
 * «Не согласен: владельцу» on Gengar's decision (the board's `shiftReportAppeal`, the agent's `agentSaleAppeal`): either
 * side of it, the one it gave nothing too (`userIds` — the appellant's logins). A sale the appellant is neither a side of
 * nor sees (`seen`: the caller's own check, a line of their report, a share, their move) is `notSide()` whatever stands
 * on it, before anything else is said; then not Gengar's decision standing — 409 `not_verdict`; not a side of it —
 * `notSide()`; another than the one shown (`expectedDecisionId`) — 409 `stale`; a paid day — 409 `day_paid` (the ledger
 * asked first, 503 when it cannot say; a report that appeared since — `stale`). An appeal already open is the same one.
 * Written: the decider's claim of the board (origin `move`, no report of the claimant, `appeal`), never Gengar's again;
 * the decision stands until the decider's word, and the ledger holds the payouts of both sides while it is open (the
 * claims' trigger tells its feed). `sourceLink`, `agentKeyId` — the message and the key of an appeal «со слов».
 */
export async function appealSaleVerdict(
  app: ArbiterApp,
  input: {
    transactionId: number; userIds: readonly number[]; expectedDecisionId?: number | undefined; note: string | null;
    seen: (txDb: Database) => Promise<boolean>; notSide: () => Error; sourceLink?: string | null; agentKeyId?: number | null;
  },
  now: Date = new Date(),
): Promise<{ claimId: number | null }> {
  const { db } = app;
  const note = input.note === null || input.note.trim() === "" ? null : input.note.trim();
  const sale = (await listHandinSalesByIds(db, [input.transactionId]))[0];
  if (sale === undefined) throw input.notSide();
  const verdictOf = async (txDb: Database) => {
    const active = (await listActiveSaleDecisions(txDb, [input.transactionId])).get(input.transactionId);
    const verdict = active?.line === 2 ? active : undefined;
    const sides = verdict === undefined ? [] : await verdictSides(txDb, verdict);
    const people = await listHandinPeopleOfUsers(txDb, [...sides, ...input.userIds]);
    const personOf = (userId: number) => people.get(userId)?.personId ?? -userId;
    const mine = new Set(input.userIds.map(personOf));
    const isSide = sides.some((userId) => mine.has(personOf(userId)));
    // A stranger's sale: one and the same refusal whatever stands on it (no word of a decision, of its id).
    if (!isSide && !(await input.seen(txDb))) throw input.notSide();
    if (verdict === undefined) throw new ConflictError("Это не решение Генгара: его можно оспорить только «Спором»", { reason: "not_verdict" });
    if (!isSide) throw input.notSide();
    if (input.expectedDecisionId !== undefined && verdict.id !== input.expectedDecisionId) {
      throw new ConflictError("Продажа изменилась: обновите отчёт", { reason: "stale" });
    }
    return { sides, personOf, mine };
  };
  await verdictOf(db);
  // The days of the reports the verdict wrote, asked of the ledger before the turn: a paid one is never appealed — the
  // losing side's too, whose line it settled at $0 (`cancelWrites`: what undoing the verdict would rewrite).
  const counting = (await listCurrentReportsOfSales(db, [input.transactionId]))
    .filter((report) => report.lines.some((line) => line.transactionId === input.transactionId && cancelWrites(line)));
  const paid = await withPaidGuard(app, counting);
  refusePaidDays(paid, VERDICT_DAY_PAID);
  const claimId = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await lockSaleSettlements(txDb);
    const { sides, personOf, mine } = await verdictOf(txDb);
    // A report the verdict wrote that appeared since the ledger was asked: its day is not known unpaid.
    await refuseUnaskedReports(txDb, input.transactionId, paid, cancelWrites);
    // An appeal already open is the same one; any other open question of the sale does not stand in its way.
    const open = await listSaleClaims(txDb, { transactionIds: [input.transactionId], states: ["asked", "owner"], limit: null });
    const appeal = open.find((claim) => claim.state === "owner" && claim.escalatedWhy === "appeal" && claim.origin === "move");
    if (appeal !== undefined) return appeal.id;
    const claimant = sides.find((userId) => mine.has(personOf(userId)) && input.userIds.includes(userId))
      ?? sides.find((userId) => mine.has(personOf(userId)))!;
    const side = sides.find((userId) => !mine.has(personOf(userId))) ?? null;
    const inserted = await insertSaleClaim(txDb, {
      transactionId: input.transactionId, pageId: sale.pageId, kind: "claim", claimantUserId: claimant, claimantHandinId: null, claimantVersion: null,
      statement: null, shareWithUserId: null, claimantNote: note, claimedAt: now, sideUserId: side, sideShiftId: null,
      state: "owner", escalatedAt: now, escalatedWhy: "appeal", origin: "move", arbiterUntil: null,
      sourceLink: input.sourceLink ?? null, askedByAgentKeyId: input.agentKeyId ?? null,
    }, now);
    if (inserted !== null) return inserted.id;
    // Another open question of the board on the sale (one a sale): it is the decider's already, the appeal is that one.
    const board = open.find((claim) => claim.origin === "move" && claim.state === "owner");
    if (board !== undefined) return board.id;
    throw new ConflictError("Продажа изменилась: обновите отчёт", { reason: "stale" });
  });
  await runSaleClaims(app, now).catch((error: unknown) => warn(app, error, "the claims pass after an appeal"));
  return { claimId };
}

// ── The agent's doors «со слов» ──────────────────────────────────────────────

/** Whose words: the key, its pages and realm, the message's sender and the message. */
export interface ArbiterSaidActor extends ArbiterActor {
  realm: "live" | "test";
  telegramUserId: number;
  sourceRef: string;
}

const senderNotPerson = () => new ConflictError("The message's sender is no side of this sale", { reason: "sender_not_person" });

/** The sender of the message: a working person of the board of the key's realm, their logins. */
async function senderOf(db: Database, telegramUserId: number, realm: "live" | "test"): Promise<{ personId: number; userIds: number[] }> {
  const sender = await findHandinPersonBy(db, { telegramUserId });
  if (sender === null || sender.userIds.length === 0) throw senderNotPerson();
  // A person of the other realm is no sender of this key's: the same refusal as nobody.
  if ((await isTestPerson(db, sender.personId)) !== (realm === "test")) throw senderNotPerson();
  const person = (await listHandinPeopleOfUsers(db, [sender.userIds[0]!])).get(sender.userIds[0]!);
  if (person === undefined || person.submitsShiftSince === null) {
    throw new ConflictError("The sender does not hand shifts in by the board", { reason: "not_on_board" });
  }
  return sender;
}

/**
 * Whether the sale is the sender's to say a word of: a share of theirs now, named by the move it stands by, or held in a
 * report of theirs — the login, null — none.
 */
async function senderSees(db: Database, sale: HandinSaleRow, userIds: readonly number[]): Promise<number | null> {
  const active = (await listActiveSaleDecisions(db, [sale.transactionId])).get(sale.transactionId);
  const words = active === undefined ? null : moveWordsOf(active);
  const holders = (currentSharesOf(sale, active) ?? []).map((share) => share.userId);
  const named = [...holders, ...(active?.movedByUserId != null ? [active.movedByUserId] : []), ...(words === null ? [] : [words.toUserId])];
  const own = named.find((userId) => userIds.includes(userId));
  if (own !== undefined) return own;
  const report = (await listCurrentReportsOfSales(db, [sale.transactionId])).find((one) => userIds.includes(one.userId));
  return report?.userId ?? null;
}

/**
 * `agentSaleDisputeOpen`: «Спор» on a sale on a chatter's behalf, from their own message — the board's «Спор» exactly
 * (`openSaleDispute`): to Gengar (`arbiterUntil`) or to the decider, a paid day of a report of the sender's holding the
 * sale the owner's. The sender must hold a share of the sale now, be named by the move it stands by, or hold it in a
 * report of theirs (else 409 `sender_not_person`). The message and the key are kept on the claim.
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
  const sender = await senderOf(db, actor.telegramUserId, actor.realm);
  const claimantUserId = await senderSees(db, sale, sender.userIds);
  if (claimantUserId === null) throw senderNotPerson();
  // The sender's own reports holding the sale (a «Рядом» at $0 too): a paid day of one is the owner's, as on the board.
  const own = (await listCurrentReportsOfSales(db, [input.transactionId])).filter((report) => sender.userIds.includes(report.userId));
  const ownDays = [...(await withPaidGuard(app, own)).values()];
  const ownPaid = ownDays.some((one) => one === true) ? true : ownDays.length > 0 && ownDays.every((one) => one === false) ? false : null;
  const by: SettleBy = { door: "telegram", actorUserId: null, agentKeyId: actor.agentKeyId, telegramMessageRef: actor.sourceRef, telegramSenderId: actor.telegramUserId };
  const opened = await openSaleDispute(app, {
    transactionId: input.transactionId, claimantUserId, userIds: sender.userIds, note: input.note,
    seen: async (txDb) => (await senderSees(txDb, sale, sender.userIds)) !== null, ownPaid, by,
    sourceLink: actor.sourceRef, agentKeyId: actor.agentKeyId,
  }, now);
  return { transactionId: input.transactionId, claimId: opened.claimId, arbiterUntil: opened.arbiterUntil?.toISOString() ?? null, savedAt: now.toISOString() };
}

/**
 * `agentSaleAppeal`: «Не согласен: владельцу» on Gengar's decision on a side's behalf, from their own message
 * (`appealSaleVerdict`). The sender must be a side of the decision or see the sale (else 409 `sender_not_person`). The
 * message and the key are kept on the claim.
 */
export async function appealSaleVerdictSaid(
  app: ArbiterApp,
  actor: ArbiterSaidActor,
  input: { transactionId: number; decisionId?: number | undefined; note: string | null },
  now: Date = new Date(),
): Promise<AgentSaleDisputeWriteResponse> {
  const sale = (await listHandinSalesByIds(app.db, [input.transactionId]))[0];
  if (sale === undefined || !actor.pageIds.includes(sale.pageId)) throw new NotFoundError("Not found");
  const sender = await senderOf(app.db, actor.telegramUserId, actor.realm);
  const appealed = await appealSaleVerdict(app, {
    transactionId: input.transactionId, userIds: sender.userIds, expectedDecisionId: input.decisionId, note: input.note,
    seen: async (txDb) => (await senderSees(txDb, sale, sender.userIds)) !== null, notSide: senderNotPerson,
    sourceLink: actor.sourceRef, agentKeyId: actor.agentKeyId,
  }, now);
  return { transactionId: input.transactionId, claimId: appealed.claimId, arbiterUntil: null, savedAt: now.toISOString() };
}

function warn(app: Pick<AppContext, "logger">, error: unknown, what: string) {
  app.logger.warn({ err: error instanceof Error ? error.message : String(error) }, `sale arbiter: ${what} failed; the next pass will`);
}
