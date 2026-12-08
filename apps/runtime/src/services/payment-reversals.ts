import {
  activateReversalTransaction,
  deactivateReversalTransaction,
  findPaymentReversalByReversalRow,
  findPaymentReversalFor,
  getPaymentReversal,
  getReversalSaleRow,
  insertPaymentReversal,
  listReversalRowsOfSale,
  listSuppressedOrphanNegations,
  markReversalRowsSuperseded,
  rebuildRevenueRollups,
  rebuildSpenderProjections,
  setPaymentReversalVoided,
  updatePaymentReversal,
  upsertTransaction,
  withOfapiSpendTransactionPageLock,
  type Database,
  type PaymentReversalDateBasis,
  type PaymentReversalMatchTier,
  type PaymentReversalRow,
  type PaymentReversalSource,
  type PaymentReversalState,
  type ReversalSaleRow,
  type TransactionSource,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { reconcileReversalDeductions, reconcileReversalDeductionsTx } from "./reversal-deductions.ts";

/**
 * The one writer of chargebacks and refunds (0454, `recordReversal`).
 *
 * Two homes, kept apart:
 * - The money a reversal takes back is a row of `transactions` beside the sale (`<sale>:chargeback` from OFAPI,
 *   `<sale>:reversal` from ChatSpace and Fansly). The sale itself is never changed: the shift reports, sale homes, pots
 *   and the ledger's pairing (one pay, one refund) read it as it was. A negative row COUNTS only when the event is
 *   tied for sure to a sale that counts (active, settled), and then it carries exactly the sale's figures negated —
 *   the ledger pairs them by that. Its money date is written once (repositories/transactions.ts keeps it on every
 *   later write).
 * - What happened — which sale, which lanes saw it, the platform's own date, how sure the match is, whether the owner
 *   was told — is one row of `payment_reversals` per platform event, and its Telegram alert rides that row.
 *
 * Every lane that writes or brings back a negative goes through here, under the page's money lock (the caller holds
 * it): OFAPI's chargebacks reconcile, the ChatSpace feed's `undo`, OFAPI's legacy webhook and REST writers (through
 * the negation guards), and a settled sale that lands after its reversal (`settleSuppressedNegations`). A second lane
 * that sees the same event joins it: one event, one negative row, one message.
 */

/** The first day reversals are live money (2026-11-01 00:00 Moscow): before it, history the ledger keeps apart. */
export const REVERSALS_LIVE_FROM = new Date("2026-10-31T21:00:00.000Z");

/** The `refunds` plane's scopes in capture_coverage: each lane's receipt. */
export const REFUNDS_COVERAGE_SCOPES = Object.freeze({
  /** A complete OFAPI walk of a page's chargebacks (the whole history once, then 90-day windows). */
  ofapiChargebacks: "ofapi_chargebacks",
  /** The ChatSpace ledger's deep pass (stage 1: fresh, depth unknown). */
  chatspaceLedgerDeep: "chatspace_ledger_deep",
  /** Fansly's refunds statistics. */
  fanslyStatsRefunds: "fansly_stats_refunds",
} as const);

/** Why an event that names no counting sale is not money. */
export type ReversalResolveReason =
  | "no_sale_row"
  | "ambiguous_sale"
  | "missing_platform_date"
  | "sale_not_settled"
  | "sale_retired"
  | "undo_without_sale"
  | "fan_not_disclosed";

export interface ReversalNegativeRow {
  /** `<sale>:chargeback` / `<sale>:reversal`; null takes `<original's id>:<suffix by lane>`. */
  transactionId: string | null;
  source: TransactionSource;
  rawType: string;
  rawStatus: string;
  canonicalType: "chargeback" | "refund";
  /** The row's money date, set once. */
  occurredAt: Date;
  sourceObservationId?: number | null;
  accountId?: string | null;
  correlationAccountId?: string | null;
  senderId?: string | null;
  platformFeeMills?: bigint | null;
  vatAmountMills?: bigint | null;
  taxAmountMills?: bigint | null;
}

export interface RecordReversalInput {
  pageId: number;
  platform: "onlyfans" | "fansly";
  kind: "chargeback" | "refund";
  lane: PaymentReversalSource;
  eventKey: string;
  providerEventRef: string | null;
  /** The sale matched for sure; null: none. */
  original: ReversalSaleRow | null;
  matchTier: PaymentReversalMatchTier;
  /** The state when the original does not count (or there is none). */
  notCountedState: Extract<PaymentReversalState, "sale_not_counted" | "unresolved" | "unlinked">;
  resolveReason: ReversalResolveReason | null;
  fanId: number | null;
  /** Magnitudes as the platform gave them; null when it did not. */
  grossMills: bigint | null;
  netMills: bigint | null;
  saleAt: Date | null;
  reversedAt: Date | null;
  reversedAtBasis: PaymentReversalDateBasis;
  firstSeenAt: Date;
  /** A backfill's event, or one before the cutoff: recorded quietly, the owner gets the summary. */
  isHistorical: boolean;
  row: ReversalNegativeRow;
  /** Not counted, but a custom order names the sale: a guard-suppressed negative row still says it was taken back. */
  writeSuppressedRowWhenNotCounted?: boolean;
  /** The legacy OFAPI writers keep their twin row on record, inactive as a duplicate. */
  keepSupersededTwin?: boolean;
  proofObservationId?: number | null;
  /** Telegram waits this long for a lane that names the fan (Fansly); default: none. */
  enrichWaitMs?: number;
  /**
   * Recorded without an alert of its own: the owner already heard of it (the rest of a Fansly day's refunds left
   * when they linked one of them to a sale). Not history: it counts and waits for review as any live event.
   */
  quiet?: boolean;
  metadata?: Record<string, unknown>;
}

export interface RecordReversalResult {
  event: PaymentReversalRow;
  created: boolean;
  /** The earliest money date a write touched: rebuild the page's rollups from it. */
  dirtyFrom: Date | null;
  /** A new alert is owed (wake the alerts worker after commit). */
  alertDue: boolean;
}

const SUFFIX_RE = /:(reversal|chargeback)$/;

/** The sale's id under a negative row's id, or null. Pure. */
export function reversalBaseOf(transactionId: string): string | null {
  return SUFFIX_RE.test(transactionId) ? transactionId.replace(SUFFIX_RE, "") : null;
}

/** Whether a sale counts: active, settled as readers count it, a positive amount. Pure. */
export function saleCounts(sale: ReversalSaleRow | null): boolean {
  return sale !== null && sale.isActive && sale.settledState === "posted" && sale.grossAmountMills > 0n;
}

/**
 * The state an event takes now (pure): linked to a sale that counts — unless it is history whose date is only when
 * Hub first saw it (`first_seen`: the money would land on a day the reversal never happened, so not money:
 * `unresolved / missing_platform_date`); a platform's own date or its statistics' day (`day_bucket`) is a real date
 * and may carry the money. Else what the caller says.
 */
export function decideReversalState(input: Pick<RecordReversalInput,
  "original" | "notCountedState" | "resolveReason" | "isHistorical" | "reversedAtBasis" | "saleAt">):
  { state: PaymentReversalState; resolveReason: ReversalResolveReason | null } {
  const saleAt = input.saleAt ?? input.original?.occurredAt ?? null;
  if (input.isHistorical && input.reversedAtBasis === "first_seen" && saleAt !== null && saleAt < REVERSALS_LIVE_FROM) {
    return { state: "unresolved", resolveReason: "missing_platform_date" };
  }
  if (saleCounts(input.original)) return { state: "linked", resolveReason: null };
  return { state: input.notCountedState, resolveReason: input.resolveReason };
}

/**
 * The sale's counted negative: an active one under its id already (another lane's) is it; else an earlier suppressed
 * orphan comes back; else this lane's row is written. Exactly the sale's figures, negated. Other suppressed negatives
 * of the sale are duplicates from now on.
 */
async function writeCountedNegative(
  db: Database,
  input: RecordReversalInput & { original: ReversalSaleRow },
): Promise<{ rowId: number | null; dirtyFrom: Date | null }> {
  const sale = input.original;
  const rows = await listReversalRowsOfSale(db, { pageId: input.pageId, baseTransactionId: sale.transactionId });
  const transactionId = input.row.transactionId ?? `${sale.transactionId}:${input.lane === "ofapi" || input.lane === "ofapi_legacy" ? "chargeback" : "reversal"}`;
  const active = rows.find((row) => row.isActive);
  if (active !== undefined) {
    if (input.keepSupersededTwin === true && !rows.some((row) => row.transactionId === transactionId)) {
      await upsertTransaction(db, negativeRow(input, transactionId, sale, "superseded_duplicate_negation"));
    }
    return { rowId: active.id, dirtyFrom: null };
  }
  const revivable = rows.filter((row) => row.inactiveReason === "reversal_without_settled_original" || row.inactiveReason === "superseded_duplicate_negation");
  const own = revivable.find((row) => row.transactionId === transactionId) ?? revivable[0];
  if (own !== undefined) {
    const at = await activateReversalTransaction(db, { rowId: own.id, grossMills: sale.grossAmountMills, netMills: sale.creatorNetAmountMills });
    await markReversalRowsSuperseded(db, rows.filter((row) => row.id !== own.id && row.inactiveReason !== "voided_reversal").map((row) => row.id));
    return { rowId: own.id, dirtyFrom: at };
  }
  if (rows.some((row) => row.inactiveReason === "voided_reversal")) {
    // The owner voided this sale's reversal (a won dispute): a later sighting does not take the money again.
    return { rowId: null, dirtyFrom: null };
  }
  const written = await upsertTransaction(db, negativeRow(input, transactionId, sale, null));
  return { rowId: written?.id ?? null, dirtyFrom: written?.isActive ? written.occurredAt : null };
}

function negativeRow(
  input: RecordReversalInput,
  transactionId: string,
  sale: ReversalSaleRow | null,
  suppressAs: "superseded_duplicate_negation" | "reversal_without_settled_original" | null,
) {
  const gross = sale !== null ? sale.grossAmountMills : input.grossMills ?? 0n;
  const net = sale !== null ? sale.creatorNetAmountMills : input.netMills ?? gross;
  return {
    platformAccountId: input.pageId,
    source: input.row.source,
    sourceObservationId: input.row.sourceObservationId ?? null,
    fanId: input.fanId ?? sale?.fanId ?? null,
    transactionId,
    accountId: input.row.accountId ?? null,
    correlationAccountId: input.row.correlationAccountId ?? null,
    rawType: input.row.rawType,
    canonicalType: input.row.canonicalType,
    transactionState: "posted" as const,
    rawStatus: input.row.rawStatus,
    grossAmountMills: -gross,
    sourceDestinationAmountMills: -gross,
    creatorNetAmountMills: -net,
    platformFeeMills: input.row.platformFeeMills ?? null,
    vatAmountMills: input.row.vatAmountMills ?? null,
    taxAmountMills: input.row.taxAmountMills ?? null,
    senderId: input.row.senderId ?? null,
    occurredAt: input.row.occurredAt,
    sourceUpdatedAt: input.row.occurredAt,
    ...(suppressAs === null ? {} : { suppressAs }),
  };
}

/**
 * Records one reversal event a lane saw. The caller holds the page's money lock and rebuilds the rollups from
 * `dirtyFrom`; after its transaction commits it wakes the alerts worker when `alertDue`.
 */
export async function recordReversal(db: Database, input: RecordReversalInput): Promise<RecordReversalResult> {
  const existing = await findPaymentReversalFor(db, {
    pageId: input.pageId,
    platform: input.platform,
    providerEventRef: input.providerEventRef,
    originalRowId: input.original?.id ?? null,
    eventKey: input.eventKey,
  });
  // History stays history: a later live lane never turns an event recorded as history into money dated now.
  const decided = decideReversalState({ ...input, isHistorical: input.isHistorical || (existing?.isHistorical ?? false) });

  if (existing !== null) {
    const patch: Parameters<typeof updatePaymentReversal>[2] = {
      addSource: input.lane,
      providerEventRef: input.providerEventRef,
      fanId: input.fanId,
      saleAt: input.saleAt ?? input.original?.occurredAt ?? null,
      // Only the platform's own date replaces the event's date; the money row's date never moves.
      platformReversedAt: input.reversedAtBasis === "platform" ? input.reversedAt : null,
    };
    if (existing.state === "voided" || existing.state === "merged") {
      return { event: await updatePaymentReversal(db, existing.id, patch), created: false, dirtyFrom: null, alertDue: false };
    }
    let dirtyFrom: Date | null = null;
    // One sale, one live event: a sale another event already holds is not this one's to take (a match gone wrong).
    const heldElsewhere = input.original !== null && existing.originalTransactionRowId !== input.original.id
      && (await findPaymentReversalFor(db, { pageId: input.pageId, platform: input.platform, originalRowId: input.original.id }))?.id !== undefined;
    if (heldElsewhere) {
      Object.assign(patch, existing.state === "unresolved" ? { bumpResolveAttempts: true, resolveReason: "ambiguous_sale" } : {});
    } else if (existing.state !== "linked" && decided.state === "linked") {
      const written = await writeCountedNegative(db, { ...input, original: input.original! });
      dirtyFrom = written.dirtyFrom;
      Object.assign(patch, {
        state: written.rowId === null ? existing.state : "linked",
        matchTier: input.matchTier,
        originalRowId: input.original!.id,
        reversalRowId: written.rowId,
        grossMills: input.original!.grossAmountMills,
        netMills: input.original!.creatorNetAmountMills,
        resolveReason: written.rowId === null ? existing.resolveReason : null,
        nextResolveAt: null,
      });
    } else if (existing.state === "unresolved" && decided.state !== "unresolved") {
      Object.assign(patch, {
        state: decided.state,
        matchTier: input.matchTier,
        resolveReason: decided.resolveReason,
        nextResolveAt: null,
        ...(input.original !== null ? { originalRowId: input.original.id } : {}),
      });
    } else if (existing.state === "unresolved") {
      Object.assign(patch, { bumpResolveAttempts: true, resolveReason: decided.resolveReason ?? existing.resolveReason });
    }
    return { event: await updatePaymentReversal(db, existing.id, patch), created: false, dirtyFrom, alertDue: false };
  }

  let reversalRowId: number | null = null;
  let dirtyFrom: Date | null = null;
  if (decided.state === "linked") {
    const written = await writeCountedNegative(db, { ...input, original: input.original! });
    reversalRowId = written.rowId;
    dirtyFrom = written.dirtyFrom;
  } else if (input.writeSuppressedRowWhenNotCounted === true) {
    // Guard 2: the sale did not count (or is not here yet); the custom order it paid still learns it was taken back,
    // and a settled sale that lands later brings it back through settleSuppressedNegations.
    const transactionId = input.row.transactionId
      ?? (input.original === null ? null : `${input.original.transactionId}:${input.lane === "ofapi" ? "chargeback" : "reversal"}`);
    const base = transactionId === null ? null : reversalBaseOf(transactionId);
    if (transactionId !== null && base !== null) {
      const rows = await listReversalRowsOfSale(db, { pageId: input.pageId, baseTransactionId: base });
      const same = rows.find((row) => row.transactionId === transactionId);
      const twinActive = rows.some((row) => row.isActive && row.transactionId !== transactionId);
      if (same !== undefined) {
        reversalRowId = same.id;
      } else {
        const written = await upsertTransaction(db, negativeRow(input, transactionId, null,
          twinActive ? "superseded_duplicate_negation" : "reversal_without_settled_original"));
        reversalRowId = written?.id ?? null;
      }
    }
  }
  const linked = decided.state === "linked" && reversalRowId !== null;
  const state: PaymentReversalState = decided.state === "linked" && !linked ? "sale_not_counted" : decided.state;
  const original = input.original;
  const quiet = input.isHistorical || input.quiet === true;
  const enrichWait = input.enrichWaitMs ?? 0;
  const event = await insertPaymentReversal(db, {
    pageId: input.pageId,
    platform: input.platform,
    kind: input.kind,
    eventKey: input.eventKey,
    providerEventRef: input.providerEventRef,
    state,
    matchTier: input.matchTier,
    isHistorical: input.isHistorical,
    fanId: input.fanId ?? original?.fanId ?? null,
    originalRowId: original?.id ?? null,
    reversalRowId,
    grossMills: linked ? original!.grossAmountMills : input.grossMills,
    netMills: linked ? original!.creatorNetAmountMills : input.netMills,
    saleAt: input.saleAt ?? original?.occurredAt ?? null,
    reversedAt: input.reversedAt,
    reversedAtBasis: input.reversedAtBasis,
    firstSeenAt: input.firstSeenAt,
    source: input.lane,
    proofObservationId: input.proofObservationId ?? input.row.sourceObservationId ?? null,
    resolveReason: decided.state === "linked" && !linked ? "sale_not_settled" : decided.resolveReason,
    nextResolveAt: state === "unresolved" ? new Date(input.firstSeenAt.getTime() + 12 * 60 * 60_000) : null,
    telegramState: quiet ? "suppressed_backfill" : enrichWait > 0 ? "waiting_enrich" : "pending",
    telegramNextAttemptAt: quiet ? null : new Date(input.firstSeenAt.getTime() + enrichWait),
    metadata: input.metadata ?? {},
  });
  return { event, created: true, dirtyFrom, alertDue: !quiet };
}

/**
 * A settled sale just landed under an id that has guard-suppressed reversals (the orphan guard): the earliest one
 * comes back through `recordReversal` — tied to the sale, with its figures — unless it is history (its money date
 * before REVERSALS_LIVE_FROM): a pre-cutoff orphan never counts by itself. The earliest money date it touched.
 */
export async function settleSuppressedNegations(
  db: Database,
  input: { pageId: number; platform: "onlyfans" | "fansly"; baseTransactionId: string; now?: Date },
): Promise<{ reactivatedFrom: Date | null; alertDue: boolean }> {
  const suppressed = await listSuppressedOrphanNegations(db, { platformAccountId: input.pageId, baseTransactionId: input.baseTransactionId });
  const live = suppressed.filter((row) => row.occurredAt >= REVERSALS_LIVE_FROM);
  const first = live[0];
  if (first === undefined) return { reactivatedFrom: null, alertDue: false };
  const sale = await getReversalSaleRow(db, { pageId: input.pageId, transactionId: input.baseTransactionId });
  if (sale === null || !saleCounts(sale)) return { reactivatedFrom: null, alertDue: false };
  const event = await findPaymentReversalByReversalRow(db, { pageId: input.pageId, reversalRowId: first.id });
  const lane: PaymentReversalSource = first.source.startsWith("chatspace") ? "chatspace"
    : first.source.startsWith("fansly") ? "fansly"
    : first.transactionId.endsWith(":chargeback") && first.source === "ofapi:rest" ? "ofapi" : "ofapi_legacy";
  const result = await recordReversal(db, {
    pageId: input.pageId,
    platform: input.platform,
    kind: input.platform === "fansly" ? "refund" : "chargeback",
    lane,
    eventKey: event?.eventKey ?? `sale:${sale.id}`,
    providerEventRef: event?.providerEventRef ?? null,
    original: sale,
    matchTier: event?.matchTier ?? "exact_id",
    notCountedState: "unresolved",
    resolveReason: "sale_not_settled",
    fanId: sale.fanId,
    grossMills: sale.grossAmountMills,
    netMills: sale.creatorNetAmountMills,
    saleAt: sale.occurredAt,
    reversedAt: event?.reversedAt ?? first.occurredAt,
    reversedAtBasis: event?.reversedAtBasis ?? "first_seen",
    firstSeenAt: input.now ?? new Date(),
    isHistorical: event?.isHistorical ?? false,
    row: {
      transactionId: first.transactionId,
      source: first.source as TransactionSource,
      rawType: "reversal",
      rawStatus: "reversal",
      canonicalType: input.platform === "fansly" ? "refund" : "chargeback",
      occurredAt: first.occurredAt,
    },
  });
  return { reactivatedFrom: result.dirtyFrom, alertDue: result.alertDue };
}

/**
 * The owner's `reversals void`: the event was wrong or the platform gave the money back (a won dispute).
 * TX1 (under `withOfapiSpendTransactionPageLock`): turns off the negative row (`voided_reversal`, sticky) and rebuilds rollups.
 * TX2 (separate tx under `lockSaleSettlements -> lockWorkboardPots`): cancels any active `reversal_deductions`, releases
 * `pot_charge_absorptions`, and enqueues freed donor days. A minutely sweep (`reconcileReversalDeductions`) recovers TX2 if needed.
 */
export async function voidPaymentReversal(
  app: { db: Database; config?: AppContext["config"]; logger?: AppContext["logger"] },
  input: { id: number; reason: string; now?: Date },
): Promise<{ event: PaymentReversalRow; deactivatedFrom: Date | null } | null> {
  const found = await getPaymentReversal(app.db, input.id);
  if (found === null) return null;
  const now = input.now ?? new Date();
  const result = await withOfapiSpendTransactionPageLock(app.db, found.platformAccountId, async (db) => {
    const voided = await setPaymentReversalVoided(db, { id: input.id, reason: input.reason, at: now });
    if (voided === null) {
      const current = await getPaymentReversal(db, input.id);
      return current === null ? null : { event: current, deactivatedFrom: null };
    }
    const from = voided.reversalTransactionRowId === null ? null : await deactivateReversalTransaction(db, { rowId: voided.reversalTransactionRowId });
    if (from !== null) {
      await rebuildSpenderProjections(db, voided.platformAccountId, from);
      await rebuildRevenueRollups(db, voided.platformAccountId, from);
    }
    return { event: voided, deactivatedFrom: from };
  });
  if (result !== null && result.event.state === "voided") {
    if (app.config !== undefined && app.logger !== undefined) {
      await reconcileReversalDeductions({ db: app.db, config: app.config, logger: app.logger }, { now }).catch((error: unknown) => {
        app.logger?.error({ err: error, eventId: input.id }, "payment reversals void: TX2 deduction cleanup failed (sweep will retry)");
      });
    } else {
      await reconcileReversalDeductionsTx(app.db, now);
    }
  }
  return result;
}
