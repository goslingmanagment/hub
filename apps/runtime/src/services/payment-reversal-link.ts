import {
  findPaymentReversalFor,
  getPaymentReversal,
  getReversalSaleRow,
  rebuildRevenueRollups,
  rebuildSpenderProjections,
  updatePaymentReversal,
  withOfapiSpendTransactionPageLock,
  type Database,
  type PaymentReversalRow,
  type ReversalSaleRow,
} from "@agency_hub_core/db";

import { refreshFanslyRefundBucketOfEvent, type FanslyRefundBucketOutcome } from "./fansly-refunds.ts";
import {
  decideReversalState,
  recordReversal,
  reversalBaseOf,
  saleCounts,
  type RecordReversalInput,
  type ReversalResolveReason,
} from "./payment-reversals.ts";

/**
 * The owner's `reversals link`: an event the platform tied to no sale it disclosed (a Fansly day's refund) or one
 * Hub could not match for sure (`unresolved`) is tied by the owner, who confirmed the sale outside Hub, to one sale
 * of the page that counts. Then it is money like any linked event: through the one reversal writer, the sale's own
 * figures negated beside it (`<sale>:reversal` from Fansly's refunds lane, `<sale>:chargeback` on OnlyFans), dated the
 * event's own day (the statistics' day on Fansly) — never the day of the link. The fan's badge and a custom order the
 * sale paid follow from it.
 *
 * Refused, writing nothing: an event already linked, merged or voided; a sale of another page, not counted, or held
 * by another live event; history whose only date is when Hub first saw it (the money would land on a wrong day).
 */

export class ReversalLinkRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReversalLinkRefusedError";
  }
}

export interface ReversalLinkResult {
  event: PaymentReversalRow;
  sale: ReversalSaleRow;
  reversalRowId: number | null;
  /** The page's rollups were rebuilt from here. */
  rollupsFrom: Date;
  /** The Fansly day bucket after the link; null on OnlyFans. */
  bucket: FanslyRefundBucketOutcome | null;
}

/** The sale a reference names on the page: its transaction id first, then its row id (both — refused as ambiguous). */
async function findLinkSale(db: Database, pageId: number, ref: string): Promise<ReversalSaleRow> {
  const trimmed = ref.trim();
  if (trimmed === "") throw new ReversalLinkRefusedError("--sale names no sale");
  const byTransactionId = await getReversalSaleRow(db, { pageId, transactionId: trimmed });
  const rowId = /^\d+$/.test(trimmed) ? Number(trimmed) : null;
  const byRowId = rowId !== null && Number.isSafeInteger(rowId) ? await getReversalSaleRow(db, { pageId, rowId }) : null;
  if (byTransactionId !== null && byRowId !== null && byTransactionId.id !== byRowId.id) {
    throw new ReversalLinkRefusedError(`--sale ${trimmed} names two rows of the page (transaction ${byTransactionId.id}, row ${byRowId.id}): pass the transaction id`);
  }
  const sale = byTransactionId ?? byRowId;
  if (sale === null) throw new ReversalLinkRefusedError(`No sale ${trimmed} on the event's page`);
  return sale;
}

export async function linkPaymentReversal(
  app: { db: Database },
  input: { id: number; sale: string; reason: string; now?: Date },
): Promise<ReversalLinkResult> {
  const found = await getPaymentReversal(app.db, input.id);
  if (found === null) throw new ReversalLinkRefusedError(`No reversal event ${input.id}`);
  const now = input.now ?? new Date();
  return withOfapiSpendTransactionPageLock(app.db, found.platformAccountId, async (db) => {
    const event = (await getPaymentReversal(db, input.id))!;
    if (event.state !== "unlinked" && event.state !== "unresolved") {
      throw new ReversalLinkRefusedError(`Event ${event.id} is ${event.state}: only an unlinked or unresolved event is linked by hand`);
    }
    const pageId = event.platformAccountId;
    const sale = await findLinkSale(db, pageId, input.sale);
    if (reversalBaseOf(sale.transactionId) !== null) {
      throw new ReversalLinkRefusedError(`${sale.transactionId} is a reversal row, not a sale`);
    }
    if (!saleCounts(sale)) {
      throw new ReversalLinkRefusedError(`Sale ${sale.transactionId} does not count (active, settled, positive): nothing to take back`);
    }
    const holder = await findPaymentReversalFor(db, { pageId, platform: event.platform, originalRowId: sale.id });
    if (holder !== null && holder.id !== event.id) {
      throw new ReversalLinkRefusedError(`Sale ${sale.transactionId} is already held by event ${holder.id}`);
    }
    const fansly = event.platform === "fansly";
    const kind = event.kind;
    const linkInput: RecordReversalInput = {
      pageId,
      platform: fansly ? "fansly" : "onlyfans",
      kind,
      lane: "owner",
      eventKey: event.eventKey,
      providerEventRef: event.providerEventRef,
      original: sale,
      matchTier: fansly ? "fansly_unique_net" : "exact_id",
      notCountedState: event.state,
      resolveReason: event.resolveReason as ReversalResolveReason | null,
      fanId: sale.fanId,
      grossMills: sale.grossAmountMills,
      netMills: sale.creatorNetAmountMills,
      saleAt: sale.occurredAt,
      reversedAt: event.reversedAt,
      reversedAtBasis: event.reversedAtBasis,
      firstSeenAt: now,
      isHistorical: event.isHistorical,
      row: {
        transactionId: `${sale.transactionId}:${fansly ? "reversal" : "chargeback"}`,
        source: fansly ? "fansly:refunds" : "ofapi:rest",
        rawType: "reversal",
        rawStatus: "owner_link",
        canonicalType: kind === "refund" ? "refund" : "chargeback",
        // The event's own day: the statistics' day on Fansly, the platform's date on OnlyFans.
        occurredAt: event.reversedAt ?? event.firstSeenAt,
      },
    };
    const decided = decideReversalState({ ...linkInput, saleAt: sale.occurredAt });
    if (decided.state !== "linked") {
      throw new ReversalLinkRefusedError(`Event ${event.id} cannot carry money: ${decided.resolveReason ?? decided.state}`);
    }
    const recorded = await recordReversal(db, linkInput);
    if (recorded.event.id !== event.id || recorded.event.state !== "linked") {
      // A voided reversal of the sale (a won dispute) keeps it from being taken again: nothing is written.
      throw new ReversalLinkRefusedError(`Sale ${sale.transactionId} could not be linked to event ${event.id} (its reversal was voided before)`);
    }
    const linked = await updatePaymentReversal(db, event.id, {
      metadata: {
        ...(fansly ? { refunds: 1 } : {}),
        link: { by: "owner", reason: input.reason, at: now.toISOString(), sale: sale.transactionId, previousState: event.state },
      },
    });
    const rollupsFrom = recorded.dirtyFrom !== null && recorded.dirtyFrom < sale.occurredAt ? recorded.dirtyFrom : sale.occurredAt;
    await rebuildSpenderProjections(db, pageId, rollupsFrom);
    await rebuildRevenueRollups(db, pageId, rollupsFrom);
    const bucket = fansly
      ? await refreshFanslyRefundBucketOfEvent(db, { pageId, eventKey: event.eventKey, isHistorical: event.isHistorical, now })
      : null;
    return { event: linked, sale, reversalRowId: linked.reversalTransactionRowId, rollupsFrom, bucket };
  });
}
