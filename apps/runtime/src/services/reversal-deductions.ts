import { createHash } from "node:crypto";

import type {
  AgentReversalDeductionsResponse,
  ReversalDeductionSavedRow,
  ReversalDeductionsDecideBody,
  ReversalDeductionsDecideResponse,
  ReversalDeductionsQueueResponse,
  ReversalDeductionsQuoteBody,
  ReversalDeductionsQuoteResponse,
} from "@agency_hub_core/contracts";
import {
  cancelReversalDeductions,
  enqueueSaleHomeRefreshDays,
  insertPaymentReversalEvent,
  insertPotChargeAbsorption,
  insertReversalDeduction,
  isTestPage,
  listActiveDeductionsOfVoidedOrMergedReversals,
  listLiveSnapshotReversalDeductions,
  listPotSaleHomesSince,
  listPots,
  listReversalDeductions,
  listSaleHomesForPotCheck,
  lockPaymentReversalsByIds,
  lockSaleSettlements,
  lockWorkboardPots,
  readLiveReversalDeductionsRev,
  readPotsSwitch,
  releasePotChargeAbsorptions,
  sumActiveAbsorbedByDeductions,
  sumActiveAbsorbedByTransactions,
  sumActiveDistributedByTransactions,
  type Database,
  type MatterActor,
  type PotRow,
  type ReversalDeductionRow,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { recordOwnerWrite, type HumanAuthPrincipal, type OperatorContext } from "./auth.ts";
import { BadRequestError, ConflictError, NotFoundError } from "./errors.ts";
import {
  pingLedgerClawbacksSync,
  readLedgerClawbackQuote,
  type ClawbackQuoteQueryItem,
} from "./ledger-payouts.ts";
import { reconcilePaymentReversalMatters } from "./payment-reversal-matters.ts";
import { routePotOfSale, type PotRoutingSpec } from "./pots-rules.ts";
import {
  outstandingPotDeduction,
  planPotAbsorption,
  remainingPotSaleBase,
  type DeductionTarget,
} from "./reversal-deduction-rules.ts";
import {
  evaluateReversalEvents,
  listPendingPotChargebackTransactionIds,
  toReversalDeductionEventWire,
} from "./reversal-deductions-read.ts";
import { realmOf, requireSameRealm } from "./sandbox/realm.ts";

/**
 * Manual chargeback/refund clawback service (0456):
 *  - Workboard owner queue (`readReversalDeductionsQueue`) & live pay preview (`quoteReversalDeductions`);
 *  - Atomic decision writer (`decideReversalsAs`) under strict lock order `settlements -> [pots] -> payment_reversals`,
 *    with state idempotency, smart re-decision without `+X/-X` noise, pot debt absorption, post-commit matter
 *    reconciliation, and best-effort Ledger sync ping;
 *  - Reversal void/merge cleanup (`reconcileReversalDeductions`) used by TX2 and the minutely sweep;
 *  - Full Ledger snapshot (`readAgentReversalDeductionsSnapshot`) with deterministic `ETag` / 304.
 */

export type ReversalDeductionsApp = Pick<AppContext, "db" | "config" | "logger">;

function toSavedRowWire(row: ReversalDeductionRow): ReversalDeductionSavedRow {
  return {
    id: row.id,
    reversalId: row.reversalId,
    transactionId: row.transactionId,
    target: row.target,
    personCode: row.personCode,
    reportDate: row.reportDate,
    potCode: row.potCode,
    countedBaseMills: row.countedBaseMills,
    baseMills: row.baseMills,
    state: row.state,
    decidedAt: row.decidedAt.toISOString(),
    updatedRev: row.updatedRev,
  };
}

/**
 * Workboard owner queue of in-scope chargebacks and refunds with current targets and best-effort Ledger pay quotes.
 */
export async function readReversalDeductionsQueue(
  app: ReversalDeductionsApp,
  principal: HumanAuthPrincipal,
  query: { state: "pending" | "decided" | "all"; person?: string | undefined; eventId?: number | undefined },
  options: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<ReversalDeductionsQueueResponse> {
  const now = options.now ?? new Date();
  const realm = realmOf(principal);
  const [evaluatedAll, rev] = await Promise.all([
    evaluateReversalEvents(app.db, {
      realm,
      ...(query.eventId === undefined ? {} : { eventIds: [query.eventId] }),
      includeComments: true,
    }),
    realm === "live" ? readLiveReversalDeductionsRev(app.db) : Promise.resolve(0),
  ]);

  const filtered = evaluatedAll.filter((item) => {
    if (!item.inScope) return false;
    if (query.state === "pending" && !item.pending) return false;
    if (query.state === "decided" && item.pending) return false;
    if (query.person !== undefined) {
      const needle = query.person.trim().toLowerCase();
      const hasPerson = item.targets.some((t) => t.target === "person" && t.personCode.toLowerCase() === needle)
        || item.activeDeductions.some((d) => d.target === "person" && d.personCode?.toLowerCase() === needle);
      if (!hasPerson) return false;
    }
    return true;
  });

  const quoteRequests: ClawbackQuoteQueryItem[] = [];
  if (realm === "live") {
    for (const item of filtered) {
      for (const target of item.targets) {
        if (target.target !== "person") continue;
        const active = item.activeDeductions.find((d) => d.target === "person" && d.personId === target.personId);
        const baseMills = !item.pending && active !== undefined ? active.baseMills : target.maxBaseMills;
        quoteRequests.push({
          transactionId: item.event.transactionId,
          person: target.personCode,
          reportDate: target.reportDate,
          modelSlug: item.event.modelSlug,
          baseMills,
        });
      }
    }
  }

  const quoted = realm === "live" && quoteRequests.length > 0
    ? await readLedgerClawbackQuote(app, quoteRequests, options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl })
    : { available: realm === "live", items: [] };
  const quoteByKey = new Map(quoted.items.map((item) => [`${item.transactionId}|${item.person}|${item.reportDate}`, item.quote]));

  return {
    rev,
    quoteAvailable: quoted.available,
    events: filtered.map((item) => toReversalDeductionEventWire(
      item,
      (key) => quoteByKey.get(`${key.transactionId}|${key.personCode}|${key.reportDate}`) ?? null,
    )),
    serverNow: now.toISOString(),
  };
}

/** Read-only proxy to Ledger `GET /v1/payouts/clawback-quote` for partial/custom live previews. */
export async function quoteReversalDeductions(
  app: ReversalDeductionsApp,
  principal: HumanAuthPrincipal,
  body: ReversalDeductionsQuoteBody,
  options: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<ReversalDeductionsQuoteResponse> {
  const now = options.now ?? new Date();
  if (realmOf(principal) !== "live") {
    return { available: false, items: [], serverNow: now.toISOString() };
  }
  const result = await readLedgerClawbackQuote(
    app,
    body.items,
    options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl },
  );
  return {
    available: result.available,
    items: result.items,
    serverNow: now.toISOString(),
  };
}

/**
 * Absorbs outstanding active pot chargeback debts against free pot sale base (self-absorption first, then oldest
 * donors in the same pot). MUST be called inside a transaction that ALREADY holds `lockWorkboardPots(tx)`.
 */
export async function absorbPotChargesWithin(
  tx: Database,
  input: { potIds: readonly number[]; realm: "live" | "test"; now: Date },
): Promise<number> {
  const uniquePotIds = [...new Set(input.potIds.filter(Number.isSafeInteger))];
  if (uniquePotIds.length === 0) return 0;

  const { potsFrom } = await readPotsSwitch(tx);
  if (potsFrom === null) return 0;

  const realmPots = await listPots(tx, input.realm);
  const openTargetPots = realmPots.filter((pot) => pot.state === "open" && uniquePotIds.includes(pot.id));
  if (openTargetPots.length === 0) return 0;

  const openPotIds = openTargetPots.map((pot) => pot.id);
  const activePotDeductions = await listReversalDeductions(tx, {
    potIds: openPotIds,
    targets: ["pot"],
    states: ["active"],
  });
  if (activePotDeductions.length === 0) return 0;

  const absorbedByDed = await sumActiveAbsorbedByDeductions(tx, activePotDeductions.map((d) => d.id));
  const pendingDeductionsByPot = new Map<number, Array<{
    deductionId: number;
    potId: number;
    transactionId: number;
    decidedAt: Date;
    outstandingMills: number;
  }>>();
  const touchedPageIds = new Set<number>();

  for (const ded of activePotDeductions) {
    if (ded.potId === null) continue;
    const outstanding = outstandingPotDeduction("open", ded.baseMills, absorbedByDed.get(ded.id) ?? 0);
    if (outstanding <= 0) continue;
    const list = pendingDeductionsByPot.get(ded.potId) ?? [];
    list.push({
      deductionId: ded.id,
      potId: ded.potId,
      transactionId: ded.transactionId,
      decidedAt: ded.decidedAt,
      outstandingMills: outstanding,
    });
    pendingDeductionsByPot.set(ded.potId, list);
  }
  if (pendingDeductionsByPot.size === 0) return 0;

  for (const pot of openTargetPots) {
    if (!pendingDeductionsByPot.has(pot.id)) continue;
    for (const pageId of pot.pageIds) touchedPageIds.add(pageId);
  }

  const candidateSales = await listPotSaleHomesSince(tx, {
    sinceDay: potsFrom,
    realm: input.realm,
    pageIds: [...touchedPageIds],
  });
  if (candidateSales.length === 0) return 0;

  const saleTxIds = candidateSales.map((sale) => sale.transactionId);
  const [distributedAll, absorbedAll, pendingHeld] = await Promise.all([
    sumActiveDistributedByTransactions(tx, saleTxIds),
    sumActiveAbsorbedByTransactions(tx, saleTxIds),
    listPendingPotChargebackTransactionIds(tx, input.realm, saleTxIds),
  ]);

  const specs: PotRoutingSpec[] = realmPots.map((pot) => ({
    id: pot.id,
    code: pot.code,
    pageIds: pot.pageIds,
    intakeReasons: pot.intakeReasons,
    opensOn: pot.opensOn,
    closesOn: pot.closesOn,
    state: pot.state,
  }));

  const donorsByPot = new Map<number, Array<{ transactionId: number; day: string; occurredAt: Date; remainingMills: number }>>();
  for (const sale of candidateSales) {
    if (pendingHeld.has(sale.transactionId)) continue;
    const routed = routePotOfSale(sale, specs, potsFrom);
    if (routed.status !== "routed" || !pendingDeductionsByPot.has(routed.potId)) continue;
    const remaining = remainingPotSaleBase(
      sale.netMills,
      distributedAll.get(sale.transactionId) ?? 0,
      absorbedAll.get(sale.transactionId) ?? 0,
    );
    if (remaining <= 0) continue;
    const list = donorsByPot.get(routed.potId) ?? [];
    list.push({
      transactionId: sale.transactionId,
      day: sale.day,
      occurredAt: sale.occurredAt,
      remainingMills: remaining,
    });
    donorsByPot.set(routed.potId, list);
  }

  let insertedCount = 0;
  for (const [potId, deductions] of pendingDeductionsByPot) {
    const donors = donorsByPot.get(potId) ?? [];
    if (donors.length === 0) continue;
    const planned = planPotAbsorption({ deductions, donors });
    for (const row of planned) {
      await insertPotChargeAbsorption(tx, { ...row, at: input.now });
      insertedCount += 1;
    }
  }
  return insertedCount;
}

interface DesiredRow {
  target: "person" | "pot" | "agency";
  personId: number | null;
  reportDate: string | null;
  potId: number | null;
  countedBaseMills: number;
  baseMills: number;
}

function matchesActiveRow(active: ReversalDeductionRow, desired: DesiredRow): boolean {
  if (active.state !== "active" || active.target !== desired.target) return false;
  if (desired.target === "agency") {
    return active.baseMills === 0 && active.countedBaseMills === 0;
  }
  if (desired.target === "person") {
    return active.personId === desired.personId
      && active.reportDate === desired.reportDate
      && active.countedBaseMills === desired.countedBaseMills
      && active.baseMills === desired.baseMills;
  }
  return active.potId === desired.potId
    && active.countedBaseMills === desired.countedBaseMills
    && active.baseMills === desired.baseMills;
}

function buildDesiredRows(
  item: ReversalDeductionsDecideBody["decisions"][number],
  targets: readonly DeductionTarget[],
  saleNetMills: number,
  hasActive: boolean,
): DesiredRow[] {
  // «На агентство» stays possible while a decision is active even when its targets are gone (the report line was
  // removed): the owner can always take an earlier deduction back onto the agency.
  if (item.mode === "agency" && (targets.length > 0 || hasActive)) {
    return [{
      target: "agency",
      personId: null,
      reportDate: null,
      potId: null,
      countedBaseMills: 0,
      baseMills: 0,
    }];
  }

  if (targets.length === 0) {
    throw new ConflictError(`Возврат #${item.reversalId} вне охвата вычетов (продажа не входит в отчёты с 18.11 или общаки Workboard)`, {
      reason: "not_in_scope",
    });
  }

  const eligible = targets.filter((t) => t.maxBaseMills > 0);
  if (item.targets === undefined) {
    if (eligible.length === 0) {
      throw new ConflictError(`По возврату #${item.reversalId} нет доступной базы для вычета — выберите «На агентство»`, {
        reason: "no_deductible_targets",
      });
    }
    const desired: DesiredRow[] = eligible.map((t) => (
      t.target === "person"
        ? { target: "person", personId: t.personId, reportDate: t.reportDate, potId: null, countedBaseMills: t.countedBaseMills, baseMills: t.maxBaseMills }
        : { target: "pot", personId: null, reportDate: null, potId: t.potId, countedBaseMills: t.countedBaseMills, baseMills: t.maxBaseMills }
    ));
    const total = desired.reduce((sum, row) => sum + row.baseMills, 0);
    if (total > saleNetMills) {
      throw new ConflictError(`Сумма вычета (${total} mills) превышает net продажи (${saleNetMills} mills): укажите доли по целям вручную`, {
        reason: "exceeds_sale_net",
      });
    }
    return desired;
  }

  if (item.targets.length === 0) {
    throw new BadRequestError(`Для возврата #${item.reversalId} укажите цели вычета или выберите «На агентство»`, {
      reason: "empty_targets",
    });
  }

  const seenKeys = new Set<string>();
  const matchedEligibleKeys = new Set<string>();
  const desired: DesiredRow[] = [];
  let sumBase = 0;

  for (const spec of item.targets) {
    const key = spec.target === "person" ? `person:${spec.personCode!.toLowerCase()}` : `pot:${spec.potCode!.toLowerCase()}`;
    if (seenKeys.has(key)) {
      throw new BadRequestError(`Цель ${key} указана дважды для возврата #${item.reversalId}`, { reason: "duplicate_target" });
    }
    seenKeys.add(key);

    const matched = targets.find((t) => (
      spec.target === "person"
        ? t.target === "person" && t.personCode.toLowerCase() === spec.personCode!.toLowerCase()
        : t.target === "pot" && t.potCode.toLowerCase() === spec.potCode!.toLowerCase()
    ));
    if (matched === undefined) {
      throw new ConflictError(`Цели возврата #${item.reversalId} изменились: обновите карточку`, { reason: "targets_changed" });
    }
    if (matched.target === "person" && spec.reportDate !== undefined && spec.reportDate !== matched.reportDate) {
      throw new ConflictError(`Дата отчёта для ${matched.personCode} по возврату #${item.reversalId} изменилась`, { reason: "targets_changed" });
    }
    if (spec.expectedCountedBaseMills !== undefined && spec.expectedCountedBaseMills !== matched.countedBaseMills) {
      throw new ConflictError(`Учтённая база по возврату #${item.reversalId} изменилась: обновите карточку`, { reason: "targets_changed" });
    }
    if (matched.target === "pot" && matched.potState === "closed" && spec.baseMills > 0) {
      throw new ConflictError(`Общак «${matched.potCode}» закрыт: нельзя повесить новый долг`, { reason: "pot_closed" });
    }
    if (spec.baseMills > matched.maxBaseMills) {
      throw new ConflictError(
        `Сумма вычета (${spec.baseMills} mills) превышает доступный потолок цели (${matched.maxBaseMills} mills)`,
        { reason: "cap_exceeded" },
      );
    }

    if (matched.maxBaseMills > 0) {
      matchedEligibleKeys.add(
        matched.target === "person" ? `person:${matched.personCode.toLowerCase()}` : `pot:${matched.potCode.toLowerCase()}`,
      );
    }
    sumBase += spec.baseMills;
    desired.push(
      matched.target === "person"
        ? {
          target: "person",
          personId: matched.personId,
          reportDate: matched.reportDate,
          potId: null,
          countedBaseMills: matched.countedBaseMills,
          baseMills: spec.baseMills,
        }
        : {
          target: "pot",
          personId: null,
          reportDate: null,
          potId: matched.potId,
          countedBaseMills: matched.countedBaseMills,
          baseMills: spec.baseMills,
        },
    );
  }

  for (const target of eligible) {
    const key = target.target === "person" ? `person:${target.personCode.toLowerCase()}` : `pot:${target.potCode.toLowerCase()}`;
    if (!matchedEligibleKeys.has(key)) {
      throw new ConflictError(`Цели возврата #${item.reversalId} изменились (не покрыта цель ${key}): обновите карточку`, {
        reason: "targets_changed",
      });
    }
  }

  if (sumBase > saleNetMills) {
    throw new BadRequestError(`Сумма вычетов по возврату #${item.reversalId} превышает net продажи`, { reason: "exceeds_sale_net" });
  }

  return desired;
}

/**
 * Records or updates owner clawback decisions for a batch of reversal events.
 * Lock order: `lockSaleSettlements` -> `lockWorkboardPots` -> `payment_reversals FOR UPDATE`.
 * Never holds any DB lock across Ledger HTTP calls.
 */
export async function decideReversalsAs(
  app: ReversalDeductionsApp,
  principal: HumanAuthPrincipal,
  body: ReversalDeductionsDecideBody,
  options: {
    actor: MatterActor;
    operator?: OperatorContext;
    now?: Date;
    pingLedger?: boolean;
    fetchImpl?: typeof fetch;
  },
): Promise<ReversalDeductionsDecideResponse> {
  const now = options.now ?? new Date();
  const realm = realmOf(principal);
  const eventIds = body.decisions.map((d) => d.reversalId);
  if (new Set(eventIds).size !== eventIds.length) {
    throw new BadRequestError("Один и тот же возврат указан в запросе дважды", { reason: "duplicate_reversal" });
  }
  const note = body.note?.trim() ? body.note.trim() : null;

  const txResult = await app.db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    // Always both locks, strictly settlements -> pots -> payment_reversals: a sale's home may turn into a pot between
    // any unlocked look and the decision, so whether pots are touched is only known under the pots' lock.
    await lockSaleSettlements(tx);
    await lockWorkboardPots(tx);

    const lockedRows = await lockPaymentReversalsByIds(tx, eventIds);
    const lockedById = new Map(lockedRows.map((row) => [row.id, row]));
    for (const id of eventIds) {
      const row = lockedById.get(id);
      if (row === undefined) throw new NotFoundError(`Возврат #${id} не найден`);
      requireSameRealm(principal, await isTestPage(tx, row.pageId), () => new NotFoundError(`Возврат #${id} не найден`));
      if (row.state !== "linked" || row.originalTransactionRowId === null) {
        throw new ConflictError(`Возврат #${id} сейчас в статусе ${row.state}: решение по вычету доступно только для linked`, {
          reason: "reversal_not_linked",
        });
      }
    }

    const evaluatedList = await evaluateReversalEvents(tx, { realm, eventIds, includeComments: false });
    const evaluatedById = new Map(evaluatedList.map((item) => [item.event.id, item]));

    let changed = false;
    const touchedPotIds = new Set<number>();
    const releasedDonorDays = new Set<string>();
    const decidedPotSaleTxIds = new Set<number>();
    let realmPots: PotRow[] | null = null;

    for (const item of body.decisions) {
      const evaluated = evaluatedById.get(item.reversalId);
      if (evaluated === undefined) throw new NotFoundError(`Возврат #${item.reversalId} не найден`);

      let desired = buildDesiredRows(
        item,
        evaluated.targets,
        evaluated.event.saleNetMills,
        evaluated.activeDeductions.length > 0,
      );
      let active = evaluated.activeDeductions;

      if (item.mode === "deduct") {
        // A closed pot's debt stays as it was on a re-decision «Вычесть»: its row is neither re-written (the partial
        // unique index allows one active row per pot) nor cancelled (that would release its absorptions and hand the
        // donors' base out again). Only «На агентство», a void or a merge lets it go.
        const closedPotIds = new Set<number>();
        for (const target of evaluated.targets) {
          if (target.target === "pot" && target.potState === "closed") closedPotIds.add(target.potId);
        }
        const untargetedPotIds = active
          .filter((row) => row.target === "pot" && row.potId !== null)
          .map((row) => row.potId!)
          .filter((potId) => !evaluated.targets.some((t) => t.target === "pot" && t.potId === potId));
        if (untargetedPotIds.length > 0) {
          realmPots ??= await listPots(tx, realm);
          for (const pot of realmPots) {
            if (pot.state === "closed" && untargetedPotIds.includes(pot.id)) closedPotIds.add(pot.id);
          }
        }
        if (closedPotIds.size > 0) {
          const onClosedPot = (row: { target: string; potId: number | null }) =>
            row.target === "pot" && row.potId !== null && closedPotIds.has(row.potId);
          desired = desired.filter((row) => !onClosedPot(row));
          active = active.filter((row) => !onClosedPot(row));
        }
      }

      const keptActiveIds = new Set<number>();
      const toInsert: DesiredRow[] = [];

      for (const want of desired) {
        const match = active.find((row) => !keptActiveIds.has(row.id) && matchesActiveRow(row, want));
        if (match !== undefined) {
          keptActiveIds.add(match.id);
        } else {
          toInsert.push(want);
        }
      }

      const toCancel = active.filter((row) => !keptActiveIds.has(row.id));
      if (toCancel.length === 0 && toInsert.length === 0) {
        // State idempotency: exact match -> clean no-op.
        continue;
      }

      changed = true;
      if (evaluated.targets.some((t) => t.target === "pot")) decidedPotSaleTxIds.add(evaluated.event.transactionId);
      if (toCancel.length > 0) {
        const cancelIds = toCancel.map((row) => row.id);
        await cancelReversalDeductions(tx, { ids: cancelIds, reason: "redecided", at: now });
        const cancelledPotIds = toCancel.filter((row) => row.target === "pot").map((row) => row.id);
        if (cancelledPotIds.length > 0) {
          const released = await releasePotChargeAbsorptions(tx, {
            deductionIds: cancelledPotIds,
            reason: "superseded",
            at: now,
          });
          for (const day of released.donorSaleDays) releasedDonorDays.add(day);
          for (const row of toCancel) {
            if (row.potId !== null) touchedPotIds.add(row.potId);
          }
        }
      }

      const insertedRows: ReversalDeductionRow[] = [];
      for (const want of toInsert) {
        const created = await insertReversalDeduction(tx, {
          reversalId: evaluated.event.id,
          transactionId: evaluated.event.transactionId,
          pageId: evaluated.event.pageId,
          target: want.target,
          personId: want.personId,
          reportDate: want.reportDate,
          potId: want.potId,
          countedBaseMills: want.countedBaseMills,
          baseMills: want.baseMills,
          decidedByUserId: principal.user.id,
          decidedAt: now,
        });
        insertedRows.push(created);
        if (created.target === "pot" && created.potId !== null) {
          touchedPotIds.add(created.potId);
        }
      }

      await insertPaymentReversalEvent(tx, {
        reversalId: evaluated.event.id,
        event: "reversal_deduction.decided",
        actor: options.actor,
        changes: {
          mode: item.mode,
          cancelledIds: toCancel.map((row) => row.id),
          insertedIds: insertedRows.map((row) => row.id),
          ...(note === null ? {} : { note }),
        },
        at: now,
      });
    }

    if (decidedPotSaleTxIds.size > 0) {
      // The decided pot sale leaves its hold: its own day is refreshed so an auto-post pot posts it promptly.
      const homes = await listSaleHomesForPotCheck(tx, [...decidedPotSaleTxIds]);
      for (const home of homes.values()) releasedDonorDays.add(home.day);
    }
    if (releasedDonorDays.size > 0) {
      await enqueueSaleHomeRefreshDays(tx, [...releasedDonorDays]);
    }
    if (touchedPotIds.size > 0) {
      await absorbPotChargesWithin(tx, { potIds: [...touchedPotIds], realm, now });
    }

    if (changed) {
      await recordOwnerWrite(tx, principal.user.id, options.operator, "reversal_deduction.decided", {
        reversalIds: eventIds,
      });
    }

    const finalRows = await listReversalDeductions(tx, { reversalIds: eventIds, states: ["active"] });
    const rev = realm === "live" ? await readLiveReversalDeductionsRev(tx) : 0;
    return { changed, deductions: finalRows.map(toSavedRowWire), rev };
  });

  if (realm === "live") {
    await reconcilePaymentReversalMatters(app, now).catch((error: unknown) => {
      app.logger.error({ err: error }, "reversal deductions: post-commit matter reconcile failed");
    });
  }

  let ledgerSynced = false;
  if (options.pingLedger !== false && realm === "live" && txResult.changed) {
    ledgerSynced = await pingLedgerClawbacksSync(
      app,
      options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl },
    );
  }

  return {
    rev: txResult.rev,
    changed: txResult.changed,
    deductions: txResult.deductions,
    ledgerSynced,
    serverNow: now.toISOString(),
  };
}

/**
 * DB-only TX2: cancels active `reversal_deductions` whose `payment_reversals` row is now `voided` or `merged`,
 * releases their `pot_charge_absorptions`, and enqueues freed `donor_sale_day`s for pot reconciliation.
 * Runs under `lockSaleSettlements -> lockWorkboardPots`, strictly outside `withOfapiSpendTransactionPageLock`.
 */
export async function reconcileReversalDeductionsTx(
  db: Database,
  now: Date = new Date(),
): Promise<{ cancelled: number; releasedAbsorptions: number }> {
  const stale = await listActiveDeductionsOfVoidedOrMergedReversals(db);
  if (stale.length === 0) return { cancelled: 0, releasedAbsorptions: 0 };

  return db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    await lockSaleSettlements(tx);
    await lockWorkboardPots(tx);

    const current = await listActiveDeductionsOfVoidedOrMergedReversals(tx);
    if (current.length === 0) return { cancelled: 0, releasedAbsorptions: 0 };

    const voidedIds = current.filter((row) => row.reversalState === "voided").map((row) => row.id);
    const mergedIds = current.filter((row) => row.reversalState === "merged").map((row) => row.id);
    const cancelledVoided = await cancelReversalDeductions(tx, { ids: voidedIds, reason: "reversal_voided", at: now });
    const cancelledMerged = await cancelReversalDeductions(tx, { ids: mergedIds, reason: "reversal_merged", at: now });

    let releasedAbsorptions = 0;
    const donorDays = new Set<string>();
    const voidedPotIds = current.filter((row) => row.reversalState === "voided" && row.target === "pot").map((row) => row.id);
    const mergedPotIds = current.filter((row) => row.reversalState === "merged" && row.target === "pot").map((row) => row.id);
    if (voidedPotIds.length > 0) {
      const rel = await releasePotChargeAbsorptions(tx, { deductionIds: voidedPotIds, reason: "voided", at: now });
      releasedAbsorptions += rel.count;
      for (const day of rel.donorSaleDays) donorDays.add(day);
    }
    if (mergedPotIds.length > 0) {
      const rel = await releasePotChargeAbsorptions(tx, { deductionIds: mergedPotIds, reason: "superseded", at: now });
      releasedAbsorptions += rel.count;
      for (const day of rel.donorSaleDays) donorDays.add(day);
    }
    if (donorDays.size > 0) {
      await enqueueSaleHomeRefreshDays(tx, [...donorDays]);
    }
    return { cancelled: cancelledVoided.length + cancelledMerged.length, releasedAbsorptions };
  });
}

/**
 * Minutely sweep and post-void/merge reconcile: cancels stale deductions in TX2, refreshes matters, and pings Ledger.
 */
export async function reconcileReversalDeductions(
  app: Pick<AppContext, "db" | "config" | "logger">,
  options: { now?: Date; pingLedger?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<{ cancelled: number; releasedAbsorptions: number }> {
  const now = options.now ?? new Date();
  const txRes = await reconcileReversalDeductionsTx(app.db, now);

  if (txRes.cancelled > 0) {
    await reconcilePaymentReversalMatters(app, now).catch((error: unknown) => {
      app.logger.error({ err: error }, "reversal deductions reconcile: matter refresh failed");
    });
    if (options.pingLedger !== false) {
      await pingLedgerClawbacksSync(app, options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl });
    }
  }
  return txRes;
}

function normalizeEtag(header: string | undefined): string | null {
  if (!header) return null;
  const trimmed = header.trim();
  return trimmed.startsWith("W/") ? trimmed.slice(2).trim() : trimmed;
}

/**
 * Full live-realm snapshot for Ledger (`GET /api/v1/agent/reversal-deductions`, scope `read:money`).
 * Deterministic `ETag` is computed over `{ rev, heldPages, deductions, pending }` (excluding `serverNow`).
 * `pending[]` carries ZERO `fanName` / PII. Test-realm rows never enter the snapshot.
 */
export async function readAgentReversalDeductionsSnapshot(
  app: Pick<AppContext, "db">,
  input: {
    pageIds: readonly number[];
    realm: "live" | "test";
    ifNoneMatch?: string | undefined;
    now?: Date;
  },
): Promise<{ notModified: true; etag: string } | { notModified: false; etag: string; body: AgentReversalDeductionsResponse }> {
  const now = input.now ?? new Date();
  if (input.realm !== "live") {
    const emptyPayload = { rev: 0, heldPages: [] as string[], deductions: [], pending: [] };
    const etag = `"${createHash("sha256").update(JSON.stringify(emptyPayload)).digest("hex")}"`;
    if (normalizeEtag(input.ifNoneMatch) === etag) return { notModified: true, etag };
    return { notModified: false, etag, body: { ...emptyPayload, serverNow: now.toISOString() } };
  }

  // One consistent read: rows and pending from the same snapshot, so a decision committed between them is never
  // missing from both.
  const { snapshotRows, evaluated } = await app.db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    const rows = await listLiveSnapshotReversalDeductions(tx);
    const events = await evaluateReversalEvents(tx, { realm: "live", includeComments: false });
    return { snapshotRows: rows, evaluated: events };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });

  const granted = new Set(input.pageIds);
  const heldSet = new Set<string>();
  let rev = 0;

  const deductions: AgentReversalDeductionsResponse["deductions"] = [];
  for (const row of snapshotRows) {
    if (row.updatedRev > rev) rev = row.updatedRev;
    if (!granted.has(row.pageId)) {
      // Only a live deduction from a person's pay holds a page: a cancelled row or «на агентство» moves no money.
      if (row.state === "active" && row.target === "person") heldSet.add(row.pageLabel);
      continue;
    }
    deductions.push({
      id: row.id,
      reversalId: row.reversalId,
      reversalKind: row.reversalKind,
      platform: row.platform,
      transactionId: row.transactionId,
      pageLabel: row.pageLabel,
      modelSlug: row.modelSlug,
      target: row.target,
      person: row.personCode,
      reportDate: row.reportDate,
      baseMills: row.baseMills,
      countedBaseMills: row.countedBaseMills,
      state: row.state,
      fanName: row.fanName,
      decidedAt: row.decidedAt.toISOString(),
    });
  }

  const pending: AgentReversalDeductionsResponse["pending"] = [];
  for (const item of evaluated) {
    if (!item.pending) continue;
    for (const target of item.pendingTargets) {
      if (target.target !== "person") continue;
      if (!granted.has(item.event.pageId)) {
        heldSet.add(item.event.pageLabel);
        continue;
      }
      pending.push({
        reversalId: item.event.id,
        transactionId: item.event.transactionId,
        pageLabel: item.event.pageLabel,
        modelSlug: item.event.modelSlug,
        person: target.personCode,
        reportDate: target.reportDate,
        countedBaseMills: target.countedBaseMills,
        since: item.event.firstSeenAt.toISOString(),
      });
    }
  }
  pending.sort((a, b) => a.reversalId - b.reversalId || a.person.localeCompare(b.person) || a.reportDate.localeCompare(b.reportDate));
  const heldPages = [...heldSet].sort();

  const stablePayload = { rev, heldPages, deductions, pending };
  const etag = `"${createHash("sha256").update(JSON.stringify(stablePayload)).digest("hex")}"`;
  if (normalizeEtag(input.ifNoneMatch) === etag) {
    return { notModified: true, etag };
  }
  return {
    notModified: false,
    etag,
    body: {
      ...stablePayload,
      serverNow: now.toISOString(),
    },
  };
}
