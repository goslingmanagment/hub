import { customOrderCode, type ReversalDeductionEvent, type ReversalDeductionQuote, type SaleReversalStatus } from "@agency_hub_core/contracts";
import {
  listActivePotDistPartsWithLines,
  listCurrentReportsOfSales,
  listHandinPeopleOfUsers,
  listLinkedReversalEvents,
  listPersonRows,
  listPots,
  listReversalDeductions,
  listSaleBlockerPeople,
  listSaleHomesForPotCheck,
  listShiftHandinComments,
  readPotsSwitch,
  sumActiveAbsorbedByDeductions,
  type Database,
  type LinkedReversalEventRow,
  type ReversalDeductionRow,
} from "@agency_hub_core/db";

import { resolveBlockerPersonFromRoster } from "./payout-sale-blockers.ts";
import {
  deductionTargetsOf,
  findActiveDeductionForTarget,
  hasInScopeDeductionExposure,
  outstandingPotDeduction,
  pendingOf,
  pendingTargetsOf,
  saleReversalStatusOf,
  type DeductionPersonInfo,
  type DeductionTarget,
} from "./reversal-deduction-rules.ts";

/**
 * Pure DB evaluation loader for chargeback/refund clawbacks (0456).
 * Kept free of Ledger HTTP imports so `ledger-payouts.ts`, `pots.ts`, `payment-reversal-matters.ts`,
 * `sale-chain.ts`, and `shift-report-board.ts` can all share one canonical evaluation without import cycles.
 */

export interface EvaluatedReversalEvent {
  event: LinkedReversalEventRow;
  targets: DeductionTarget[];
  allDeductions: ReversalDeductionRow[];
  activeDeductions: ReversalDeductionRow[];
  pending: boolean;
  pendingTargets: DeductionTarget[];
  inScope: boolean;
  absorbedByDeduction: ReadonlyMap<number, number>;
}

export async function evaluateReversalEvents(
  db: Database,
  input: {
    realm?: "live" | "test";
    eventIds?: readonly number[];
    transactionIds?: readonly number[];
    includeComments?: boolean;
  } = {},
): Promise<EvaluatedReversalEvent[]> {
  const realm = input.realm ?? "live";
  const events = await listLinkedReversalEvents(db, {
    realm,
    ...(input.eventIds === undefined ? {} : { eventIds: input.eventIds }),
    ...(input.transactionIds === undefined ? {} : { transactionIds: input.transactionIds }),
  });
  if (events.length === 0) return [];

  const txIds = [...new Set(events.map((event) => event.transactionId))];
  const reversalIds = events.map((event) => event.id);

  const [reports, potSwitch, pots, saleHomes, activePotParts, deductions, peopleRows] = await Promise.all([
    listCurrentReportsOfSales(db, txIds),
    readPotsSwitch(db),
    listPots(db, realm),
    listSaleHomesForPotCheck(db, txIds),
    listActivePotDistPartsWithLines(db, txIds),
    listReversalDeductions(db, { reversalIds }),
    listPersonRows(db, realm),
  ]);

  const reportUserIds = [...new Set(reports.map((report) => report.userId))];
  const handinIds = [...new Set(reports.map((report) => report.handinId))];
  const potDeductionIds = deductions.filter((row) => row.target === "pot" && row.state === "active").map((row) => row.id);

  const [peopleOfUsers, shiftComments, absorbedByDeduction] = await Promise.all([
    listHandinPeopleOfUsers(db, reportUserIds),
    input.includeComments === false ? Promise.resolve(new Map()) : listShiftHandinComments(db, handinIds),
    sumActiveAbsorbedByDeductions(db, potDeductionIds),
  ]);

  const personOfUser = new Map<number, DeductionPersonInfo>();
  for (const [userId, handinPerson] of peopleOfUsers) {
    personOfUser.set(userId, {
      personId: handinPerson.personId,
      code: handinPerson.code,
      displayName: handinPerson.displayName,
      state: handinPerson.state,
    });
  }
  const departedPersonCodes = new Set(peopleRows.filter((person) => person.state === "left").map((person) => person.code));

  const deductionsByReversal = new Map<number, ReversalDeductionRow[]>();
  for (const row of deductions) {
    const list = deductionsByReversal.get(row.reversalId);
    if (list === undefined) deductionsByReversal.set(row.reversalId, [row]);
    else list.push(row);
  }

  const partsByTx = new Map<number, typeof activePotParts>();
  for (const part of activePotParts) {
    const list = partsByTx.get(part.transactionId);
    if (list === undefined) partsByTx.set(part.transactionId, [part]);
    else list.push(part);
  }

  return events.map((event) => {
    const allDeductions = deductionsByReversal.get(event.id) ?? [];
    const activeDeductions = allDeductions.filter((row) => row.state === "active");
    const targets = deductionTargetsOf({
      transactionId: event.transactionId,
      modelSlug: event.modelSlug,
      reports,
      personOfUser,
      shiftComments,
      potSaleHome: saleHomes.get(event.transactionId),
      pots,
      potsFrom: potSwitch.potsFrom,
      activePotParts: partsByTx.get(event.transactionId) ?? [],
      departedPersonCodes,
    });
    const pendingTargets = pendingTargetsOf({ eventState: event.state, targets, activeDeductions });
    const pending = pendingTargets.length > 0;
    const inScope = hasInScopeDeductionExposure(targets, activeDeductions);
    return {
      event,
      targets,
      allDeductions,
      activeDeductions,
      pending,
      pendingTargets,
      inScope,
      absorbedByDeduction,
    };
  });
}

/** Converts an evaluated reversal event (plus optional Ledger pay quotes) to the Workboard wire shape. */
export function toReversalDeductionEventWire(
  evaluated: EvaluatedReversalEvent,
  quoteOf?: (input: { transactionId: number; personCode: string; reportDate: string }) => ReversalDeductionQuote | null,
): ReversalDeductionEvent {
  const { event, targets, activeDeductions, pending, absorbedByDeduction } = evaluated;
  const hasAgency = activeDeductions.some((row) => row.target === "agency");
  const mode: "pending" | "deduct" | "agency" = pending
    ? "pending"
    : hasAgency
      ? "agency"
      : activeDeductions.length > 0
        ? "deduct"
        : "agency";
  const decidedAt = activeDeductions.length > 0
    ? activeDeductions.reduce((latest, row) => (row.decidedAt > latest ? row.decidedAt : latest), activeDeductions[0]!.decidedAt).toISOString()
    : null;

  return {
    reversalId: event.id,
    transactionId: event.transactionId,
    pageId: event.pageId,
    pageLabel: event.pageLabel,
    modelSlug: event.modelSlug,
    modelName: event.modelName,
    platform: event.platform,
    kind: event.kind,
    saleKind: event.saleKind,
    saleOccurredAt: event.saleOccurredAt.toISOString(),
    saleGrossMills: event.saleGrossMills,
    saleNetMills: event.saleNetMills,
    reversedAt: event.reversedAt?.toISOString() ?? null,
    firstSeenAt: event.firstSeenAt.toISOString(),
    isHistorical: event.isHistorical,
    fanRef: event.fanRef,
    fanName: event.fanName ?? event.fanUsername,
    fanUsername: event.fanUsername,
    customOrderCode: event.customOrderId === null ? null : customOrderCode(event.customOrderId),
    customOrderState: event.customOrderState,
    pending,
    mode,
    decidedAt,
    targets: targets.map((target) => {
      const active = findActiveDeductionForTarget(target, activeDeductions);
      if (target.target === "person") {
        const quote = quoteOf?.({
          transactionId: event.transactionId,
          personCode: target.personCode,
          reportDate: target.reportDate,
        }) ?? null;
        return {
          target: "person",
          personId: target.personId,
          personCode: target.personCode,
          personName: target.personName,
          personDeparted: target.personDeparted,
          reportDate: target.reportDate,
          shiftId: target.shiftId,
          shiftComment: target.shiftComment,
          potId: null,
          potCode: null,
          potName: null,
          potState: null,
          countedBaseMills: target.countedBaseMills,
          departedShareMills: 0,
          maxBaseMills: target.maxBaseMills,
          activeDeductionId: active?.id ?? null,
          activeBaseMills: active?.baseMills ?? null,
          absorbedMills: 0,
          outstandingMills: 0,
          quote,
        };
      }
      const absorbed = active === undefined ? 0 : absorbedByDeduction.get(active.id) ?? 0;
      const outstanding = active === undefined ? 0 : outstandingPotDeduction(target.potState, active.baseMills, absorbed);
      return {
        target: "pot",
        personId: null,
        personCode: null,
        personName: null,
        personDeparted: false,
        reportDate: null,
        shiftId: null,
        shiftComment: null,
        potId: target.potId,
        potCode: target.potCode,
        potName: target.potName,
        potState: target.potState,
        countedBaseMills: target.countedBaseMills,
        departedShareMills: target.departedShareMills,
        maxBaseMills: target.maxBaseMills,
        activeDeductionId: active?.id ?? null,
        activeBaseMills: active?.baseMills ?? null,
        absorbedMills: absorbed,
        outstandingMills: outstanding,
        quote: null,
      };
    }),
  };
}

/** Transaction ids of pot sales held from auto-post and manual post because a chargeback decision is pending. */
export async function listPendingPotChargebackTransactionIds(
  db: Database,
  realm: "live" | "test",
  transactionIds?: readonly number[],
): Promise<Set<number>> {
  const evaluated = await evaluateReversalEvents(db, {
    realm,
    ...(transactionIds === undefined ? {} : { transactionIds }),
    includeComments: false,
  });
  const held = new Set<number>();
  for (const item of evaluated) {
    if (item.pendingTargets.some((target) => target.target === "pot")) {
      held.add(item.event.transactionId);
    }
  }
  return held;
}

/** Compact chargeback badge per sale for `SaleChain` and `ShiftReportRow`. */
export async function loadSaleReversalStatuses(
  db: Database,
  input: { transactionIds: readonly number[]; realm: "live" | "test"; viewerPersonId?: number | null },
): Promise<Map<number, SaleReversalStatus>> {
  if (input.transactionIds.length === 0) return new Map();
  const evaluated = await evaluateReversalEvents(db, {
    realm: input.realm,
    transactionIds: input.transactionIds,
    includeComments: false,
  });
  const out = new Map<number, SaleReversalStatus>();
  for (const item of evaluated) {
    const badge = saleReversalStatusOf({
      event: item.event,
      targets: item.targets,
      activeDeductions: item.activeDeductions,
      viewerPersonId: input.viewerPersonId ?? null,
    });
    if (badge !== null) out.set(item.event.transactionId, badge);
  }
  return out;
}

/**
 * Live pending chargebacks targeting one person (resolved across all logins via the people roster),
 * used by Workboard's PayoutBrief (even at zero balance) and `payoutSaleBlockers`.
 */
export async function listPendingChargebacksForPerson(
  db: Database,
  input: { personRef: string; realm?: "live" | "test"; pageScope?: "owner" | readonly number[] },
): Promise<EvaluatedReversalEvent[]> {
  const realm = input.realm ?? "live";
  const roster = await listSaleBlockerPeople(db, realm);
  const resolved = resolveBlockerPersonFromRoster(input.personRef, roster);
  if (resolved === null || resolved.person.personId === null) return [];
  const personId = resolved.person.personId;
  const pageSet = input.pageScope === undefined || input.pageScope === "owner" ? null : new Set(input.pageScope);

  const evaluated = await evaluateReversalEvents(db, { realm, includeComments: true });
  return evaluated.filter((item) => {
    if (!item.pending) return false;
    if (pageSet !== null && !pageSet.has(item.event.pageId)) return false;
    return item.pendingTargets.some((target) => target.target === "person" && target.personId === personId);
  });
}

/** Returns `pendingOf` for one specific reversal event id (used by ack 409 guard). */
export async function isReversalInScopeForDeduction(
  db: Database,
  eventId: number,
  realm: "live" | "test" = "live",
): Promise<{ evaluated: EvaluatedReversalEvent | null; inScope: boolean; pending: boolean }> {
  const [evaluated] = await evaluateReversalEvents(db, { realm, eventIds: [eventId], includeComments: false });
  if (evaluated === undefined) return { evaluated: null, inScope: false, pending: false };
  return { evaluated, inScope: evaluated.inScope, pending: evaluated.pending };
}

export { pendingOf };
