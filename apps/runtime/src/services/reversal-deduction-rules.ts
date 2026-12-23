import type { SaleReversalStatus } from "@agency_hub_core/contracts";
import type {
  ActivePotDistPartWithLinesRow,
  CurrentReport,
  LinkedReversalEventRow,
  PotRow,
  PotSaleHomeRow,
  ReversalDeductionRow,
} from "@agency_hub_core/db";

import { routePotOfSale, type PotRoutingSpec } from "./pots-rules.ts";

/**
 * Pure domain rules for manual chargeback/refund clawbacks (0456):
 *  - cutover `REVERSAL_DEDUCTIONS_FROM = "2026-11-18"` (and `max('2026-11-18', potsFrom)` for Workboard pots);
 *  - `deductionTargetsOf`: computes current person targets (from handed-in shift reports, merging logins by person)
 *    and pot targets (from `sale_homes` and active `pot_distribution_parts`) with live `departedShareMills` cap;
 *  - `pendingOf`: single canonical predicate driving `chargeback.review`, `payoutSaleBlockers`, pot holds, and Ledger snapshot;
 *  - `remainingPotSaleBase`, `outstandingPotDeduction`, `planPotAbsorption`: unified pot debt formulas.
 * Zero database calls.
 */

export const REVERSAL_DEDUCTIONS_FROM = "2026-11-18";

export interface DeductionPersonInfo {
  personId: number;
  code: string;
  displayName: string;
  state: string;
}

export interface PersonDeductionTarget {
  target: "person";
  personId: number;
  personCode: string;
  personName: string;
  personDeparted: boolean;
  reportDate: string;
  shiftId: number;
  shiftComment: string | null;
  countedBaseMills: number;
  departedShareMills: 0;
  maxBaseMills: number;
}

export interface PotDeductionTarget {
  target: "pot";
  potId: number;
  potCode: string;
  potName: string;
  potState: "open" | "closed";
  countedBaseMills: number;
  departedShareMills: number;
  maxBaseMills: number;
}

export type DeductionTarget = PersonDeductionTarget | PotDeductionTarget;

export function maxDay(a: string, b: string): string {
  return a >= b ? a : b;
}

export function potDeductionsSince(potsFrom: string | null): string | null {
  return potsFrom === null ? null : maxDay(REVERSAL_DEDUCTIONS_FROM, potsFrom);
}

/** Exact integer ceiling of `(partBaseMills * departedLinesSum) / distributionBaseMills`, capped at `partBaseMills`. */
export function computePartDepartedShareMills(
  partBaseMills: number,
  distributionBaseMills: number,
  departedLinesSum: number,
): number {
  if (partBaseMills <= 0 || distributionBaseMills <= 0 || departedLinesSum <= 0) return 0;
  const num = BigInt(partBaseMills) * BigInt(departedLinesSum);
  const den = BigInt(distributionBaseMills);
  const ceilVal = (num + den - 1n) / den;
  const capped = ceilVal > BigInt(partBaseMills) ? BigInt(partBaseMills) : ceilVal;
  return Number(capped);
}

function commentOfShift(
  handinId: number,
  modelSlug: string,
  shiftComments?: ReadonlyMap<number, { comment: string | null; modelComments: Record<string, string> }>,
): string | null {
  const entry = shiftComments?.get(handinId);
  if (entry === undefined) return null;
  const byModel = entry.modelComments[modelSlug]?.trim();
  if (byModel) return byModel;
  const general = entry.comment?.trim();
  return general || null;
}

/** What tells the pots a sale was in. */
export interface PotExposureInput {
  transactionId: number;
  potSaleHome: PotSaleHomeRow | undefined;
  pots: readonly Pick<PotRow, "id" | "code" | "name" | "pageIds" | "intakeReasons" | "opensOn" | "closesOn" | "state">[];
  potsFrom: string | null;
  activePotParts: readonly ActivePotDistPartWithLinesRow[];
  departedPersonCodes: ReadonlySet<string>;
}

/**
 * Computes all eligible clawback targets (people from handed-in shift reports >= 2026-11-18, and Workboard pots
 * >= max('2026-11-18', potsFrom)) for one linked reversal event. Pure.
 */
export function deductionTargetsOf(input: PotExposureInput & {
  modelSlug: string;
  reports: readonly CurrentReport[];
  personOfUser: ReadonlyMap<number, DeductionPersonInfo>;
  shiftComments?: ReadonlyMap<number, { comment: string | null; modelComments: Record<string, string> }>;
}): DeductionTarget[] {
  // Person targets from current handed-in report versions >= REVERSAL_DEDUCTIONS_FROM (merging all logins of one person).
  const byPerson = new Map<number, {
    person: DeductionPersonInfo;
    reportDate: string;
    shiftId: number;
    shiftComment: string | null;
    countedBaseMills: number;
  }>();
  for (const report of input.reports) {
    if (report.reportDate < REVERSAL_DEDUCTIONS_FROM) continue;
    const person = input.personOfUser.get(report.userId);
    if (person === undefined) continue;
    for (const line of report.lines) {
      if (line.transactionId !== input.transactionId) continue;
      if (line.amountMills <= 0 || line.alreadyIn != null || line.disputed) continue;
      const existing = byPerson.get(person.personId);
      const comment = commentOfShift(report.handinId, input.modelSlug, input.shiftComments);
      if (existing === undefined) {
        byPerson.set(person.personId, {
          person,
          reportDate: report.reportDate,
          shiftId: report.shiftId,
          shiftComment: comment,
          countedBaseMills: line.amountMills,
        });
      } else {
        existing.countedBaseMills += line.amountMills;
        if (report.reportDate < existing.reportDate) {
          existing.reportDate = report.reportDate;
          existing.shiftId = report.shiftId;
        }
        if (existing.shiftComment === null && comment !== null) existing.shiftComment = comment;
      }
    }
  }
  const personTargets = [...byPerson.values()]
    .sort((a, b) => a.person.code.localeCompare(b.person.code) || a.person.personId - b.person.personId)
    .map((entry): PersonDeductionTarget => ({
      target: "person",
      personId: entry.person.personId,
      personCode: entry.person.code,
      personName: entry.person.displayName,
      personDeparted: entry.person.state === "left",
      reportDate: entry.reportDate,
      shiftId: entry.shiftId,
      shiftComment: entry.shiftComment,
      countedBaseMills: entry.countedBaseMills,
      departedShareMills: 0,
      maxBaseMills: entry.countedBaseMills,
    }));
  return [...personTargets, ...potDeductionTargetsOf(input)];
}

/** The pots' half of it: Workboard pot targets >= max('2026-11-18', potsFrom). It asks nothing of the reports. */
export function potDeductionTargetsOf(input: PotExposureInput): PotDeductionTarget[] {
  const potSince = potDeductionsSince(input.potsFrom);
  if (potSince === null) return [];
  const potById = new Map(input.pots.map((pot) => [pot.id, pot]));
  const specs: PotRoutingSpec[] = input.pots.map((pot) => ({
    id: pot.id,
    code: pot.code,
    pageIds: pot.pageIds,
    intakeReasons: pot.intakeReasons,
    opensOn: pot.opensOn,
    closesOn: pot.closesOn,
    state: pot.state,
  }));

  const distByPot = new Map<number, { distributed: number; departed: number; potCode: string; potName: string; potState: "open" | "closed" }>();
  let distributedAllPots = 0;
  for (const part of input.activePotParts) {
    if (part.transactionId !== input.transactionId) continue;
    const saleDay = input.potSaleHome?.day ?? part.distributionDay;
    if (saleDay < potSince && part.distributionDay < potSince) continue;
    distributedAllPots += part.partBaseMills;
    const departedLinesSum = part.lines.reduce(
      (sum, line) => sum + (input.departedPersonCodes.has(line.personCode) ? line.baseMills : 0),
      0,
    );
    const partDeparted = computePartDepartedShareMills(part.partBaseMills, part.distributionBaseMills, departedLinesSum);
    const prev = distByPot.get(part.potId);
    if (prev === undefined) {
      distByPot.set(part.potId, {
        distributed: part.partBaseMills,
        departed: partDeparted,
        potCode: part.potCode,
        potName: part.potName,
        potState: part.potState,
      });
    } else {
      prev.distributed += part.partBaseMills;
      prev.departed += partDeparted;
    }
  }

  const potExposure = new Map<number, { potCode: string; potName: string; potState: "open" | "closed"; countedBaseMills: number; departedShareMills: number }>();
  for (const [potId, info] of distByPot) {
    potExposure.set(potId, {
      potCode: info.potCode,
      potName: info.potName,
      potState: info.potState,
      countedBaseMills: info.distributed,
      departedShareMills: Math.min(info.distributed, info.departed),
    });
  }

  if (input.potSaleHome !== undefined && input.potSaleHome.home === "pot" && input.potSaleHome.day >= potSince) {
    const routed = routePotOfSale(input.potSaleHome, specs, input.potsFrom);
    if (routed.status === "routed") {
      const pot = potById.get(routed.potId);
      if (pot !== undefined) {
        const prev = potExposure.get(pot.id);
        const distHere = prev?.countedBaseMills ?? 0;
        const distElsewhere = Math.max(0, distributedAllPots - distHere);
        const routedExposure = Math.max(distHere, Math.max(0, input.potSaleHome.netMills - distElsewhere));
        if (routedExposure > 0) {
          potExposure.set(pot.id, {
            potCode: pot.code,
            potName: pot.name,
            potState: pot.state,
            countedBaseMills: routedExposure,
            departedShareMills: Math.min(routedExposure, prev?.departedShareMills ?? 0),
          });
        }
      }
    }
  }

  return [...potExposure.entries()]
    .filter(([, info]) => info.countedBaseMills > 0)
    .sort((a, b) => a[1].potCode.localeCompare(b[1].potCode) || a[0] - b[0])
    .map(([potId, info]): PotDeductionTarget => ({
      target: "pot",
      potId,
      potCode: info.potCode,
      potName: info.potName,
      potState: info.potState,
      countedBaseMills: info.countedBaseMills,
      departedShareMills: info.departedShareMills,
      maxBaseMills: info.potState === "open" ? Math.max(0, info.countedBaseMills - info.departedShareMills) : 0,
    }));
}

/** Matches an active `reversal_deductions` row to a computed `DeductionTarget`. */
export function findActiveDeductionForTarget(
  target: DeductionTarget,
  activeDeductions: readonly ReversalDeductionRow[],
): ReversalDeductionRow | undefined {
  if (target.target === "person") {
    return activeDeductions.find((row) => row.state === "active" && row.target === "person" && row.personId === target.personId);
  }
  return activeDeductions.find((row) => row.state === "active" && row.target === "pot" && row.potId === target.potId);
}

/**
 * Single canonical selector for whether a linked reversal event still waits for an owner clawback decision.
 * Used identically by `chargeback.review` matters, `payoutSaleBlockers`, pot holds, and the Ledger snapshot. Pure.
 */
export function pendingTargetsOf(input: {
  eventState: string;
  targets: readonly DeductionTarget[];
  activeDeductions: readonly ReversalDeductionRow[];
}): DeductionTarget[] {
  if (input.eventState !== "linked") return [];
  if (input.targets.length === 0) return [];
  if (input.activeDeductions.some((row) => row.state === "active" && row.target === "agency")) return [];

  const pending: DeductionTarget[] = [];
  for (const target of input.targets) {
    if (target.maxBaseMills <= 0) continue;
    const active = findActiveDeductionForTarget(target, input.activeDeductions);
    if (active === undefined || target.countedBaseMills > active.countedBaseMills) {
      pending.push(target);
    }
  }
  return pending;
}

export function pendingOf(input: {
  eventState: string;
  targets: readonly DeductionTarget[];
  activeDeductions: readonly ReversalDeductionRow[];
}): boolean {
  return pendingTargetsOf(input).length > 0;
}

/** Whether an event has any in-scope exposure (person or open pot target with positive maxBaseMills, or existing active decision). */
export function hasInScopeDeductionExposure(
  targets: readonly DeductionTarget[],
  activeDeductions: readonly ReversalDeductionRow[],
): boolean {
  return targets.some((target) => target.maxBaseMills > 0)
    || activeDeductions.some((row) => row.state === "active");
}

// ── Pot debt formulas (shared by every pot reader/writer) ────────────────────

/** Free remaining base of a pot sale across ALL pots after active distributions and active chargeback absorptions. */
export function remainingPotSaleBase(netMills: number, distributedActiveAllPots: number, absorbedActiveAllPots: number): number {
  return Math.max(0, netMills - distributedActiveAllPots - absorbedActiveAllPots);
}

/** Remaining unpaid chargeback debt of an active pot deduction (`0` once the pot is closed). */
export function outstandingPotDeduction(potState: "open" | "closed", baseMills: number, absorbedActive: number): number {
  if (potState === "closed") return 0;
  return Math.max(0, baseMills - absorbedActive);
}

export interface PotAbsorptionDeductionInput {
  deductionId: number;
  potId: number;
  transactionId: number;
  decidedAt: Date;
  outstandingMills: number;
}

export interface PotAbsorptionDonorInput {
  transactionId: number;
  day: string;
  occurredAt: Date;
  remainingMills: number;
}

export interface PlannedPotAbsorption {
  deductionId: number;
  potId: number;
  donorTransactionId: number;
  donorSaleDay: string;
  baseMills: number;
}

/**
 * Deterministic greedy allocation of free pot sale base against active pot chargeback deductions:
 * oldest deductions first `(decidedAt, id)`; donors prioritize the reversed sale itself, then `(day, occurredAt, transactionId)`.
 * Mutates nothing; caller writes the returned rows under `lockWorkboardPots`.
 */
export function planPotAbsorption(input: {
  deductions: readonly PotAbsorptionDeductionInput[];
  donors: readonly PotAbsorptionDonorInput[];
}): PlannedPotAbsorption[] {
  const orderedDeductions = [...input.deductions]
    .filter((d) => d.outstandingMills > 0)
    .sort((a, b) => a.decidedAt.getTime() - b.decidedAt.getTime() || a.deductionId - b.deductionId);
  if (orderedDeductions.length === 0) return [];

  const donors = [...input.donors]
    .filter((d) => d.remainingMills > 0)
    .sort((a, b) => a.day.localeCompare(b.day) || a.occurredAt.getTime() - b.occurredAt.getTime() || a.transactionId - b.transactionId)
    .map((d) => ({ ...d }));
  if (donors.length === 0) return [];

  const planned: PlannedPotAbsorption[] = [];
  for (const ded of orderedDeductions) {
    let need = ded.outstandingMills;
    // 1. Self-absorption first: free base of the reversed sale itself.
    const selfDonor = donors.find((d) => d.transactionId === ded.transactionId && d.remainingMills > 0);
    if (selfDonor !== undefined && need > 0) {
      const take = Math.min(need, selfDonor.remainingMills);
      if (take > 0) {
        planned.push({
          deductionId: ded.deductionId,
          potId: ded.potId,
          donorTransactionId: selfDonor.transactionId,
          donorSaleDay: selfDonor.day,
          baseMills: take,
        });
        selfDonor.remainingMills -= take;
        need -= take;
      }
    }
    // 2. Remaining free sales of the same pot in chronological order.
    for (const donor of donors) {
      if (need <= 0) break;
      if (donor.remainingMills <= 0) continue;
      const take = Math.min(need, donor.remainingMills);
      if (take > 0) {
        planned.push({
          deductionId: ded.deductionId,
          potId: ded.potId,
          donorTransactionId: donor.transactionId,
          donorSaleDay: donor.day,
          baseMills: take,
        });
        donor.remainingMills -= take;
        need -= take;
      }
    }
  }
  return planned;
}

/**
 * Compact badge status for a sale row or SaleChain.
 * When `viewerPersonId` is passed (chatter's view), reports only their own deduction amount (never a colleague's).
 */
export function saleReversalStatusOf(input: {
  event: Pick<LinkedReversalEventRow, "id" | "kind" | "state" | "fanName" | "fanUsername"> | null;
  targets: readonly DeductionTarget[];
  activeDeductions: readonly ReversalDeductionRow[];
  viewerPersonId?: number | null;
}): SaleReversalStatus | null {
  if (input.event === null || input.event.state !== "linked") return null;
  const fanName = input.event.fanName ?? input.event.fanUsername ?? null;
  const isPending = pendingOf({
    eventState: input.event.state,
    targets: input.targets,
    activeDeductions: input.activeDeductions,
  });
  if (isPending) {
    return {
      reversalId: input.event.id,
      kind: input.event.kind,
      status: "pending",
      fanName,
      deductedBaseMills: 0,
    };
  }
  const active = input.activeDeductions.filter((row) => row.state === "active");
  if (active.length === 0 || active.some((row) => row.target === "agency")) {
    return {
      reversalId: input.event.id,
      kind: input.event.kind,
      status: "agency",
      fanName,
      deductedBaseMills: 0,
    };
  }
  const relevant = input.viewerPersonId != null
    ? active.filter((row) => row.target === "person" && row.personId === input.viewerPersonId)
    : active;
  const deductedBaseMills = relevant.reduce((sum, row) => sum + row.baseMills, 0);
  return {
    reversalId: input.event.id,
    kind: input.event.kind,
    status: deductedBaseMills > 0 ? "deducted" : "agency",
    fanName,
    deductedBaseMills,
  };
}
