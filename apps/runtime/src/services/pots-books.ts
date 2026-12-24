import type {
  PotChargeItem,
  PotDistributionItem,
  PotEligibleSale,
  PotsListResponse,
  PotSummary,
  PotUnroutedSale,
} from "@agency_hub_core/contracts";
import {
  listActivePotChargeAbsorptions,
  listHandinNames,
  listPotAutoPostHeldTransactionIds,
  listPots,
  listPotSaleHomesSince,
  listReversalDeductions,
  listReversalFanNames,
  readPotsSwitch,
  sumActiveAbsorbedByDeductions,
  sumActiveDistributedByPotOfTransactions,
  summarizeActiveDistributionsByPot,
  type Database,
  type listPotCatalogModelsAndPages,
  type PersonRow,
  type PotDistributionRow,
  type PotRow,
  type PotSaleHomeRow,
  type ReversalDeductionRow,
} from "@agency_hub_core/db";
import { moscowDayOfMs, potContentHash, type WbPotMine } from "@agency_hub_core/shared";

import { workersOn, type WorkingDays } from "./page-workers.ts";
import { computePotDistributionLines, resolvePotParticipants, routePotOfSale, type PotRoutingSpec } from "./pots-rules.ts";
import { outstandingPotDeduction, remainingPotSaleBase } from "./reversal-deduction-rules.ts";
import { listPendingPotChargebackTransactionIds } from "./reversal-deductions-read.ts";

const DAY_MS = 86_400_000;

/**
 * What is in the pots, for whoever shows it: the reads of «Общаки» and «Из общака» (pots.ts, pots-mine.ts) and their rows
 * (workboard/kinds/pot.ts). Reads alone: what is posted is decided in pots.ts, under `lockWorkboardPots`.
 */

export interface PotStatsEntry {
  eligibleBaseMills: number;
  postedBaseMills: number;
  balanceMills: number;
  chargedMills: number;
  outstandingChargeMills: number;
  eligibleCount: number;
  distributionsCount: number;
}

/** A sale in the pot the routing puts it in; «here» is that pot, «elsewhere» — all the others. */
export interface RoutedPotSale {
  sale: PotSaleHomeRow;
  distributedHere: number;
  distributedElsewhere: number;
  absorbedHere: number;
  absorbedElsewhere: number;
  remaining: number;
  chargebackHeld: boolean;
}

export interface PotsSnapshot {
  potsFrom: string | null;
  pots: PotRow[];
  statsByPot: Map<number, PotStatsEntry>;
  /** Oldest first. */
  routedSalesByPot: Map<number, RoutedPotSale[]>;
  unrouted: PotUnroutedSale[];
  /** Every chargeback decided on a pot, the cancelled ones too. */
  deductions: ReversalDeductionRow[];
  /** What of the active ones is paid. */
  absorbedByDeduction: Map<number, number>;
}

export function routingSpecsOf(pots: readonly PotRow[]): PotRoutingSpec[] {
  return pots.map((pot) => ({
    id: pot.id,
    code: pot.code,
    pageIds: pot.pageIds,
    intakeReasons: pot.intakeReasons,
    opensOn: pot.opensOn,
    closesOn: pot.closesOn,
    state: pot.state,
  }));
}

export async function computePotsSnapshot(db: Database): Promise<PotsSnapshot> {
  const { potsFrom } = await readPotsSwitch(db);
  const pots = await listPots(db);
  const specs = routingSpecsOf(pots);
  const potIds = pots.map((p) => p.id);
  const distSummaries = await summarizeActiveDistributionsByPot(db, potIds);
  const deductions = await listReversalDeductions(db, { potIds, targets: ["pot"] });
  const activeDeductions = deductions.filter((ded) => ded.state === "active");
  const absorbedByDeduction = await sumActiveAbsorbedByDeductions(db, activeDeductions.map((ded) => ded.id));

  const statsByPot = new Map<number, PotStatsEntry>();
  const routedSalesByPot = new Map<number, RoutedPotSale[]>();
  const potStateById = new Map(pots.map((pot) => [pot.id, pot.state]));

  for (const pot of pots) {
    const dist = distSummaries.get(pot.id) ?? { postedBaseMills: 0, distributionsCount: 0 };
    statsByPot.set(pot.id, {
      eligibleBaseMills: dist.postedBaseMills,
      postedBaseMills: dist.postedBaseMills,
      balanceMills: 0,
      chargedMills: 0,
      outstandingChargeMills: 0,
      eligibleCount: 0,
      distributionsCount: dist.distributionsCount,
    });
    routedSalesByPot.set(pot.id, []);
  }

  for (const ded of activeDeductions) {
    if (ded.potId === null) continue;
    const stats = statsByPot.get(ded.potId);
    const state = potStateById.get(ded.potId);
    if (stats === undefined || state === undefined) continue;
    stats.chargedMills += ded.baseMills;
    stats.outstandingChargeMills += outstandingPotDeduction(state, ded.baseMills, absorbedByDeduction.get(ded.id) ?? 0);
  }

  const unrouted: PotUnroutedSale[] = [];
  if (potsFrom !== null) {
    const sales = await listPotSaleHomesSince(db, { sinceDay: potsFrom });
    const saleTxIds = sales.map((sale) => sale.transactionId);
    const distributed = await sumActiveDistributedByPotOfTransactions(db, saleTxIds);
    const pendingHeld = await listPendingPotChargebackTransactionIds(db, saleTxIds);
    const absorbed = new Map<number, Map<number, number>>();
    for (const { donorTransactionId, potId, baseMills } of await listActivePotChargeAbsorptions(db, { donorTransactionIds: saleTxIds })) {
      const byPot = absorbed.get(donorTransactionId) ?? new Map<number, number>();
      absorbed.set(donorTransactionId, byPot.set(potId, (byPot.get(potId) ?? 0) + baseMills));
    }

    for (const sale of sales) {
      const distributedByPot = distributed.get(sale.transactionId) ?? NOTHING;
      const absorbedByPot = absorbed.get(sale.transactionId) ?? NOTHING;
      const distributedAll = sumOf(distributedByPot);
      const absorbedAll = sumOf(absorbedByPot);
      const remaining = remainingPotSaleBase(sale.netMills, distributedAll, absorbedAll);
      const chargebackHeld = pendingHeld.has(sale.transactionId);
      const routed = routePotOfSale(sale, specs, potsFrom);
      if (routed.status === "routed") {
        const distributedHere = distributedByPot.get(routed.potId) ?? 0;
        const absorbedHere = absorbedByPot.get(routed.potId) ?? 0;
        routedSalesByPot.get(routed.potId)!.push({
          sale, distributedHere, distributedElsewhere: distributedAll - distributedHere,
          absorbedHere, absorbedElsewhere: absorbedAll - absorbedHere, remaining, chargebackHeld,
        });
        const stats = statsByPot.get(routed.potId)!;
        if (!chargebackHeld) {
          stats.balanceMills += remaining;
          if (remaining > 0) stats.eligibleCount += 1;
        }
      } else if (routed.status === "unrouted" && remaining > 0) {
        unrouted.push({
          transactionId: sale.transactionId,
          pageId: sale.pageId,
          pageLabel: sale.pageLabel,
          modelSlug: sale.modelSlug,
          kind: sale.canonicalType,
          occurredAt: sale.occurredAt.toISOString(),
          day: sale.day,
          netMills: sale.netMills,
          remainingBaseMills: remaining,
          reason: sale.reason,
          pot: sale.pot,
          why: routed.why,
          matchingPotCodes: routed.matchingPotCodes,
        });
      }
    }
  }

  for (const stats of statsByPot.values()) {
    const rawRemaining = stats.balanceMills;
    stats.balanceMills = rawRemaining - stats.outstandingChargeMills;
    stats.eligibleBaseMills = stats.postedBaseMills + rawRemaining;
  }

  return { potsFrom, pots, statsByPot, routedSalesByPot, unrouted, deductions, absorbedByDeduction };
}

const NOTHING: ReadonlyMap<number, number> = new Map();
const sumOf = (byPot: ReadonlyMap<number, number>) => [...byPot.values()].reduce((sum, mills) => sum + mills, 0);

/** A pot sale whose base is not (all) distributed yet, where the routing puts it: its open pot, its day, what remains. */
export interface PendingPotSale {
  pot: PotRow;
  transactionId: number;
  day: string;
  remainingMills: number;
}

/**
 * The base the pots will still post by themselves, sale by sale: a sale routed to an open auto-post pot with remaining base
 * > 0, not held against auto-post (an owner's reversal leaves it to a post by hand, as does a pot without auto-post: no
 * promise to a person there), and not held by a pending chargeback or unpaid pot debt.
 */
export async function listPendingPotSales(db: Database, snapshot: PotsSnapshot): Promise<PendingPotSale[]> {
  const candidates: PendingPotSale[] = [];
  for (const pot of snapshot.pots) {
    const outstanding = snapshot.statsByPot.get(pot.id)?.outstandingChargeMills ?? 0;
    if (pot.state !== "open" || !pot.autoPost || outstanding > 0) continue;
    for (const entry of snapshot.routedSalesByPot.get(pot.id) ?? []) {
      if (entry.remaining > 0 && !entry.chargebackHeld) {
        candidates.push({ pot, transactionId: entry.sale.transactionId, day: entry.sale.day, remainingMills: entry.remaining });
      }
    }
  }
  const held = await listPotAutoPostHeldTransactionIds(db, candidates.map((sale) => sale.transactionId));
  return candidates.filter((sale) => !held.has(sale.transactionId));
}

export const potParticipantsOn = (pot: PotRow, workers: WorkingDays, day: string): string[] =>
  resolvePotParticipants({ ...workersOn(workers, day), day, mode: pot.participantsMode, pageIds: pot.pageIds, listed: pot.participants });

/**
 * Who has something in each pot now, by their codes: the participants of today, and everybody with a line of what the pot
 * will still post, as reconcilePotsOfDay will split it — equally among the participants of the sale's day.
 */
export function potPeopleOf(
  { potsFrom, pots }: Pick<PotsSnapshot, "potsFrom" | "pots">, pending: readonly PendingPotSale[], workers: WorkingDays, today: string,
): Map<number, Map<string, WbPotMine>> {
  const people = new Map(pots.map((pot) => [pot.id, new Map<string, WbPotMine>()]));
  for (const { pot, day, remainingMills } of pending) {
    const computed = computePotDistributionLines({ baseMills: remainingMills, formula: { kind: "equal", params: {} }, participants: potParticipantsOn(pot, workers, day) });
    if (!computed.ok) continue;
    const mine = people.get(pot.id)!;
    for (const { personCode, baseMills } of computed.lines) {
      if (baseMills > 0) mine.set(personCode, { today: false, pendingMills: (mine.get(personCode)?.pendingMills ?? 0) + baseMills });
    }
  }
  for (const pot of pots) {
    if (potsFrom === null || today < potsFrom || pot.state !== "open" || pot.opensOn > today || (pot.closesOn !== null && today > pot.closesOn)) continue;
    const mine = people.get(pot.id)!;
    for (const code of potParticipantsOn(pot, workers, today)) mine.set(code, { today: true, pendingMills: mine.get(code)?.pendingMills ?? 0 });
  }
  return people;
}

/** A pot that waited longer shows the participants of these days alone. */
const POSTABLE_DAYS_MAX = 62;

const toGive = (sale: Pick<PotEligibleSale, "remainingBaseMills" | "chargebackHeld">) => sale.remainingBaseMills > 0 && !sale.chargebackHeld;

/** What «Провести» on a day gives, of the pot's sales and that day's participants (packages/shared/src/wb/content-hash.ts). */
export const potHashOf = (
  potId: number, day: string, sales: readonly Pick<PotEligibleSale, "transactionId" | "remainingBaseMills" | "chargebackHeld">[], participants: readonly string[],
): string => potContentHash({
  potId, day, participants, sales: sales.filter(toGive).map((sale) => ({ transactionId: sale.transactionId, baseMills: sale.remainingBaseMills })),
});

/** The days a distribution of these sales may be posted for: from the first one still to be given out to today. */
export function postableDays(sales: readonly Pick<PotEligibleSale, "day" | "remainingBaseMills" | "chargebackHeld">[], today: string): string[] {
  const first = sales.find(toGive)?.day ?? today;
  const days = [today];
  const midnight = Date.parse(`${today}T00:00:00+03:00`);
  for (let back = 1; back < POSTABLE_DAYS_MAX; back += 1) {
    const day = moscowDayOfMs(midnight - back * DAY_MS);
    if (day < first) break;
    days.unshift(day);
  }
  return days;
}

// ── As the contract says it ──────────────────────────────────────────────────

export const potPageLabels = (pot: Pick<PotRow, "pageIds">, labelOf: ReadonlyMap<number, string>): string[] =>
  pot.pageIds.map((id) => labelOf.get(id) ?? `#${id}`);

export function toPotSummary(pot: PotRow, labelOf: ReadonlyMap<number, string>, stats: PotStatsEntry): PotSummary {
  return {
    id: pot.id,
    code: pot.code,
    name: pot.name,
    modelId: pot.modelId,
    modelSlug: pot.modelSlug,
    modelName: pot.modelName,
    pageIds: pot.pageIds,
    pageLabels: potPageLabels(pot, labelOf),
    intakeReasons: pot.intakeReasons,
    opensOn: pot.opensOn,
    closesOn: pot.closesOn,
    participantsMode: pot.participantsMode,
    participants: pot.participants,
    formula: pot.formula,
    autoPost: pot.autoPost,
    state: pot.state,
    eligibleBaseMills: stats.eligibleBaseMills,
    postedBaseMills: stats.postedBaseMills,
    balanceMills: stats.balanceMills,
    chargedMills: stats.chargedMills,
    outstandingChargeMills: stats.outstandingChargeMills,
    eligibleCount: stats.eligibleCount,
    distributionsCount: stats.distributionsCount,
    createdAt: pot.createdAt.toISOString(),
    updatedAt: pot.updatedAt.toISOString(),
  };
}

export const toPotSale = ({ sale, ...entry }: RoutedPotSale): PotEligibleSale => ({
  transactionId: sale.transactionId,
  pageId: sale.pageId,
  pageLabel: sale.pageLabel,
  kind: sale.canonicalType,
  occurredAt: sale.occurredAt.toISOString(),
  day: sale.day,
  netMills: sale.netMills,
  distributedElsewhereMills: entry.distributedElsewhere,
  distributedHereMills: entry.distributedHere,
  absorbedElsewhereMills: entry.absorbedElsewhere,
  absorbedHereMills: entry.absorbedHere,
  remainingBaseMills: entry.remaining,
  chargebackHeld: entry.chargebackHeld,
  reason: sale.reason,
});

/** The chargebacks decided on these pots, in the order of the decisions. */
export async function readPotCharges(
  db: Database, { deductions, absorbedByDeduction }: PotsSnapshot, pots: readonly PotRow[], labelOf: ReadonlyMap<number, string>,
): Promise<Map<number, PotChargeItem[]>> {
  const charges = new Map(pots.map((pot) => [pot.id, deductions.filter((ded) => ded.potId === pot.id)]));
  const fanNames = await listReversalFanNames(db, [...new Set([...charges.values()].flat().map((ded) => ded.reversalId))]);
  return new Map(pots.map((pot) => [pot.id, charges.get(pot.id)!.map((ded): PotChargeItem => {
    const absorbed = absorbedByDeduction.get(ded.id) ?? 0;
    return {
      deductionId: ded.id,
      reversalId: ded.reversalId,
      transactionId: ded.transactionId,
      pageLabel: labelOf.get(ded.pageId) ?? `#${ded.pageId}`,
      fanName: fanNames.get(ded.reversalId) ?? null,
      countedBaseMills: ded.countedBaseMills,
      baseMills: ded.baseMills,
      absorbedMills: absorbed,
      outstandingMills: ded.state === "active" ? outstandingPotDeduction(pot.state, ded.baseMills, absorbed) : 0,
      state: ded.state,
      decidedAt: ded.decidedAt.toISOString(),
    };
  })]));
}

export async function toDistributionWires(db: Database, rows: readonly PotDistributionRow[]): Promise<PotDistributionItem[]> {
  const userIds = [...new Set(rows.flatMap((row) => [row.postedByUserId, row.reversedByUserId].filter((id): id is number => id !== null)))];
  const names = await listHandinNames(db, userIds);
  return rows.map((row) => ({
    id: row.id,
    potId: row.potId,
    day: row.day,
    formula: row.formula,
    baseMills: row.baseMills,
    lines: row.lines,
    parts: row.parts.map((part) => ({
      transactionId: part.transactionId,
      pageId: part.pageId,
      pageLabel: part.pageLabel ?? `#${part.pageId}`,
      baseMills: part.baseMills,
    })),
    postedAt: row.postedAt.toISOString(),
    postedByName: row.postedByUserId === null ? null : names.get(row.postedByUserId) ?? `#${row.postedByUserId}`,
    reversedAt: row.reversedAt?.toISOString() ?? null,
    reversedByName: row.reversedByUserId === null ? null : names.get(row.reversedByUserId) ?? `#${row.reversedByUserId}`,
    reversedReason: row.reversedReason,
  }));
}

/** Of what a pot is made, for its form. */
export const potsCatalogOf = (
  models: Awaited<ReturnType<typeof listPotCatalogModelsAndPages>>, people: readonly PersonRow[],
): Pick<PotsListResponse, "models" | "people"> => ({
  models: models.map((m) => ({ id: m.modelId, slug: m.modelSlug, name: m.modelName, pages: m.pages })),
  people: people
    .filter((person) => person.kind === "human" && (person.role === "chatter" || person.role === "team_lead"))
    .map((person) => ({ code: person.code, displayName: person.displayName, role: person.role, state: person.state })),
});
