// W7.3 (A21+B4): negation guards for the OFAPI spend writers — since 0454 a door to the one reversal writer.
//
// Two independent negative rows can negate the SAME payment — the webhook
// truth ingest / REST backfill mint `<id>:reversal` for 8 raw statuses, and
// the chargebacks reconcile mints `<id>:chargeback`. A negative can also land
// whose original never settled (A21).
//
// Every negative these writers bring goes through `recordReversal`
// (services/payment-reversals.ts), which keeps the guards' rules as the one
// writer's: a twin already counted → this one is written inactive
// ('superseded_duplicate_negation', Guard 1); no counting original → written
// inactive ('reversal_without_settled_original', Guard 2), and the event is
// recorded as not counted. A settled positive that lands later brings an orphan
// back only through the same writer (`settleSuppressedNegations`), and never
// one dated before REVERSALS_LIVE_FROM. Redeliveries never resurrect (Guard 0,
// in upsertTransaction's conflict-set). Every caller runs inside
// withOfapiSpendTransactionPageLock.

import {
  getReversalSaleRow,
  getTransactionByTransactionId,
  upsertTransaction,
  type Database,
  type UpsertTransactionInput,
} from "@agency_hub_core/db";

import { recordReversal, REVERSALS_LIVE_FROM, reversalBaseOf, saleCounts, settleSuppressedNegations } from "./payment-reversals.ts";

export function negationBaseTransactionId(transactionId: string): string | null {
  return reversalBaseOf(transactionId);
}

export type NegationSuppressionReason =
  | "superseded_duplicate_negation"
  | "reversal_without_settled_original";

export interface GuardedUpsertResult {
  suppressedAs: NegationSuppressionReason | null;
  /** Earliest occurred_at a late-original fixup reactivated (extend the
   * caller's rollup dirtyFrom with it), null when nothing reactivated. */
  reactivatedFrom: Date | null;
  /** A new reversal event owes the owner an alert: wake the alerts worker after the transaction commits. */
  alertDue: boolean;
}

/** Drop-in for upsertTransaction on the OFAPI spend/backfill paths and the ChatSpace feed's own sales. Negative rows
 * go through the reversal writer; settled positives run the late-original fixup through it. */
export async function upsertTransactionWithNegationGuards(
  db: Database,
  input: UpsertTransactionInput,
): Promise<GuardedUpsertResult> {
  const base = negationBaseTransactionId(input.transactionId);
  if (base !== null) {
    const original = await getReversalSaleRow(db, { pageId: input.platformAccountId, transactionId: base });
    const gross = input.grossAmountMills < 0n ? -input.grossAmountMills : input.grossAmountMills;
    const net = input.creatorNetAmountMills < 0n ? -input.creatorNetAmountMills : input.creatorNetAmountMills;
    const recorded = await recordReversal(db, {
      pageId: input.platformAccountId,
      platform: "onlyfans",
      kind: input.canonicalType === "chargeback" ? "chargeback" : "refund",
      lane: "ofapi_legacy",
      eventKey: `of:${base}`,
      providerEventRef: base,
      original,
      matchTier: "exact_id",
      notCountedState: original === null ? "unresolved" : "sale_not_counted",
      resolveReason: original === null ? "no_sale_row" : "sale_not_settled",
      fanId: input.fanId ?? null,
      grossMills: gross,
      netMills: net,
      saleAt: original?.occurredAt ?? null,
      reversedAt: input.occurredAt,
      reversedAtBasis: "platform",
      firstSeenAt: new Date(),
      isHistorical: input.occurredAt < REVERSALS_LIVE_FROM,
      writeSuppressedRowWhenNotCounted: true,
      keepSupersededTwin: true,
      row: {
        transactionId: input.transactionId,
        source: input.source,
        rawType: String(input.rawType),
        rawStatus: String(input.rawStatus),
        canonicalType: input.canonicalType === "chargeback" ? "chargeback" : "refund",
        occurredAt: input.occurredAt,
        sourceObservationId: input.sourceObservationId ?? null,
        accountId: input.accountId ?? null,
        correlationAccountId: input.correlationAccountId ?? null,
        senderId: input.senderId ?? null,
        platformFeeMills: input.platformFeeMills ?? null,
        vatAmountMills: input.vatAmountMills ?? null,
        taxAmountMills: input.taxAmountMills ?? null,
      },
    });
    const row = await getTransactionByTransactionId(db, { platformAccountId: input.platformAccountId, transactionId: input.transactionId });
    const suppressedAs = row === null || row.isActive
      ? null
      : row.inactiveReason === "superseded_duplicate_negation" || row.inactiveReason === "reversal_without_settled_original"
        ? row.inactiveReason
        : null;
    return { suppressedAs, reactivatedFrom: recorded.dirtyFrom, alertDue: recorded.alertDue };
  }

  await upsertTransaction(db, input);
  if (input.transactionState !== "posted") {
    return { suppressedAs: null, reactivatedFrom: null, alertDue: false };
  }
  const sale = await getReversalSaleRow(db, { pageId: input.platformAccountId, transactionId: input.transactionId });
  if (!saleCounts(sale)) return { suppressedAs: null, reactivatedFrom: null, alertDue: false };
  const { reactivatedFrom, alertDue } = await settleSuppressedNegations(db, {
    pageId: input.platformAccountId,
    platform: "onlyfans",
    baseTransactionId: input.transactionId,
  });
  return { suppressedAs: null, reactivatedFrom, alertDue };
}
