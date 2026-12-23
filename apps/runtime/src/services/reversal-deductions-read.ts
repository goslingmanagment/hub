import { customOrderCode, type ReversalDeductionEvent, type ReversalDeductionQuote, type SaleReversalStatus } from "@agency_hub_core/contracts";
import {
  listActivePotDistPartsWithLines,
  listCurrentReportsOfSales,
  listLinkedReversalEvents,
  listLinkedReversalSales,
  listLoginPeople,
  listPersonRows,
  listPots,
  listReversalDeductions,
  listSaleHomesForPotCheck,
  listShiftHandinComments,
  readPotsSwitch,
  sumActiveAbsorbedByDeductions,
  type Database,
  type LinkedReversalEventRow,
  type ReversalDeductionRow,
} from "@agency_hub_core/db";

import {
  deductionTargetsOf,
  findActiveDeductionForTarget,
  hasInScopeDeductionExposure,
  outstandingPotDeduction,
  pendingOf,
  pendingTargetsOf,
  potDeductionTargetsOf,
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
    eventIds?: readonly number[];
    transactionIds?: readonly number[];
    includeComments?: boolean;
  } = {},
): Promise<EvaluatedReversalEvent[]> {
  const events = await listLinkedReversalEvents(db, {
    ...(input.eventIds === undefined ? {} : { eventIds: input.eventIds }),
    ...(input.transactionIds === undefined ? {} : { transactionIds: input.transactionIds }),
  });
  if (events.length === 0) return [];

  const txIds = [...new Set(events.map((event) => event.transactionId))];
  const reversalIds = events.map((event) => event.id);

  const [reports, potSwitch, pots, saleHomes, activePotParts, deductions, peopleRows, logins] = await Promise.all([
    listCurrentReportsOfSales(db, txIds),
    readPotsSwitch(db),
    listPots(db),
    listSaleHomesForPotCheck(db, txIds),
    listActivePotDistPartsWithLines(db, txIds),
    listReversalDeductions(db, { reversalIds }),
    listPersonRows(db),
    listLoginPeople(db),
  ]);

  const handinIds = [...new Set(reports.map((report) => report.handinId))];
  const potDeductionIds = deductions.filter((row) => row.target === "pot" && row.state === "active").map((row) => row.id);

  const [shiftComments, absorbedByDeduction] = await Promise.all([
    input.includeComments === false ? Promise.resolve(new Map()) : listShiftHandinComments(db, handinIds),
    sumActiveAbsorbedByDeductions(db, potDeductionIds),
  ]);

  const people = new Map(peopleRows.map((person) => [person.id, person]));
  const personOfUser = new Map<number, DeductionPersonInfo>(logins.flatMap(({ userId, personId }) => {
    const person = personId === null ? undefined : people.get(personId);
    return person === undefined ? [] : [[userId, { personId: person.id, code: person.code, displayName: person.displayName, state: person.state }]];
  }));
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

/** Which of these pot sales wait for the owner's decision on a chargeback, and are held from auto-post and manual post. */
export async function listPendingPotChargebackTransactionIds(db: Database, transactionIds: readonly number[]): Promise<Set<number>> {
  const events = await listLinkedReversalSales(db, transactionIds);
  if (events.length === 0) return new Set();
  const txIds = [...new Set(events.map((event) => event.transactionId))];
  const { potsFrom } = await readPotsSwitch(db);
  const pots = await listPots(db);
  const saleHomes = await listSaleHomesForPotCheck(db, txIds);
  const activePotParts = await listActivePotDistPartsWithLines(db, txIds);
  const deductions = await listReversalDeductions(db, { reversalIds: events.map((event) => event.id), states: ["active"] });
  const departedPersonCodes = new Set((await listPersonRows(db)).filter((person) => person.state === "left").map((person) => person.code));
  return new Set(events.filter(({ id, transactionId }) => pendingTargetsOf({
    eventState: "linked",
    targets: potDeductionTargetsOf({ transactionId, potSaleHome: saleHomes.get(transactionId), pots, potsFrom, activePotParts, departedPersonCodes }),
    activeDeductions: deductions.filter((row) => row.reversalId === id),
  }).length > 0).map((event) => event.transactionId));
}

/** Compact chargeback badge per sale for `SaleChain` and `ShiftReportRow`. */
export async function loadSaleReversalStatuses(
  db: Database,
  input: { transactionIds: readonly number[]; viewerPersonId?: number | null },
): Promise<Map<number, SaleReversalStatus>> {
  if (input.transactionIds.length === 0) return new Map();
  const evaluated = await evaluateReversalEvents(db, {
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

/** A sale's badge for every reader at once: the whole of it, what each person it is taken back of reads, what anybody else does. */
export interface SaleReversalBadges {
  whole: SaleReversalStatus;
  own: Array<{ personId: number; status: SaleReversalStatus }>;
  others: SaleReversalStatus;
}

export async function loadSaleReversalBadges(db: Database, transactionIds: readonly number[]): Promise<Map<number, SaleReversalBadges>> {
  const out = new Map<number, SaleReversalBadges>();
  for (const { event, targets, activeDeductions } of await evaluateReversalEvents(db, { transactionIds, includeComments: false })) {
    const badgeOf = (viewerPersonId: number | null) => saleReversalStatusOf({ event, targets, activeDeductions, viewerPersonId })!;
    const people = [...new Set(activeDeductions.flatMap((row) => (row.target === "person" && row.personId !== null ? [row.personId] : [])))];
    out.set(event.transactionId, {
      whole: badgeOf(null), own: people.map((personId) => ({ personId, status: badgeOf(personId) })), others: badgeOf(NOBODY),
    });
  }
  return out;
}
/** No person's id. */
const NOBODY = -1;

/** Returns `pendingOf` for one specific reversal event id (used by ack 409 guard). */
export async function isReversalInScopeForDeduction(
  db: Database,
  eventId: number,
): Promise<{ evaluated: EvaluatedReversalEvent | null; inScope: boolean; pending: boolean }> {
  const [evaluated] = await evaluateReversalEvents(db, { eventIds: [eventId], includeComments: false });
  if (evaluated === undefined) return { evaluated: null, inScope: false, pending: false };
  return { evaluated, inScope: evaluated.inScope, pending: evaluated.pending };
}

export { pendingOf };
