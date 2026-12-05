import {
  findOnlyfansFeedMoneyClaim,
  findOnlyfansFeedTransactionRow,
  getReversalSaleRow,
  insertOnlyfansFeedMoneyClaim,
  listOnlyfansFeedMoneyCandidates,
  enqueueSaleHomeRefreshForSales,
  refineOnlyfansFeedWsTransaction,
  settleOnlyfansFeedMoneyClaim,
  type Database,
  type OnlyfansFeedMoneyCandidate,
  type OnlyfansFeedMoneySighting,
  type PaymentReversalMatchTier,
} from "@agency_hub_core/db";
import { millsFromDollars, type TransactionType } from "@agency_hub_core/shared";

import { upsertTransactionWithNegationGuards } from "./money-negation-guards.ts";
import { recordReversal, REVERSALS_LIVE_FROM, type ReversalResolveReason } from "./payment-reversals.ts";

/**
 * The OnlyFans feed's money (services/client-onlyfans-feed.ts): a purchase or a
 * tip the page's socket announced (`ws`), and a row of the page's sales ledger
 * (`ledger`), as transactions of the page under the writer `chatspace`.
 *
 * ONE PURCHASE, ONE ROW. The same purchase may be seen three ways: by the
 * socket the moment it happens (fan, gross, no time of OnlyFans' own, no id of
 * the transaction), by the ledger later (OnlyMonster's id, OnlyFans' time,
 * gross and net), and — before the cutoff — by OFAPI (OnlyFans' id). None of
 * them names another's id for sure, so a sighting first looks for the row that
 * already counts its purchase and claims it (onlyfans_feed_money_claims);
 * only when there is none it writes a row of its own. A row is claimed at most
 * once by each kind of sighting, and a sighting never claims a row of its own
 * kind: two socket tips of $5 are two tips, and so are two ledger rows. The
 * match is the same fan, the same gross amount, a kind that agrees, within
 * MATCH_WINDOW_MS; of several, the nearest in time.
 *
 * - A ledger row whose id the page already holds (OnlyMonster's id is
 *   OnlyFans' own, as OFAPI wrote it) is that row.
 * - The ledger's figures refine a row the socket wrote (its net replaces the
 *   socket's 80 % estimate); a row of another writer is never changed.
 * - A ledger row with status `undo` is a chargeback, recorded by the one
 *   reversal writer (services/payment-reversals.ts `recordReversal`): its
 *   reversal `<id>:reversal` counts beside the purchase only when the purchase
 *   counts, dated when the hub first saw the `undo`. An `undo` that names no
 *   purchase the page holds never writes one (the event is recorded as not
 *   counted), and one that two purchases could be is recorded as ambiguous,
 *   never guessed.
 * - No purchase dated before REVERSALS_LIVE_FROM is ever written here: that
 *   month is OFAPI's, closed.
 * - A ledger row with status `done` (or `undo`) settles the purchase: the
 *   feed records it on its OWN claim (`settled_at`), and readers count a
 *   pending row of another writer it claims as posted
 *   (settledTransactionStateSql). OFAPI wrote its purchases `pending` until its
 *   own rescan settled them; on a page the feed writes, that rescan never runs,
 *   so without this they stayed pending for good. The row is still not changed.
 *
 * Every write of a sighting carries its journal entry (`source_observation_id`):
 * the person whose tab saw it is that observation's actor. The caller holds
 * the page's money lock and rebuilds the rollups from the earliest time it
 * wrote.
 */

/** How far apart two sightings of one purchase may be dated. */
export const ONLYFANS_FEED_MATCH_WINDOW_MS = 10 * 60_000;
/** The creator's share OnlyFans pays out of a gross amount: the net of a socket's sighting. */
export const ONLYFANS_CREATOR_SHARE_PERCENT = 80n;

export type FeedMoneyKind = Extract<
  TransactionType,
  "tip" | "message_purchase" | "post_purchase" | "subscription" | "stream_tip" | "other"
>;

export interface FeedMoneySightingInput {
  sighting: OnlyfansFeedMoneySighting;
  /** `ws:tip:<tip>`, `ws:ppv:message:<message>`, `ws:ppv:post:<post>:<fan digest>`, `ledger:<id>`. */
  feedKey: string;
  /** The row's own transaction id when it writes one. */
  transactionId: string;
  fanRef: string | null;
  fanId: number | null;
  kind: FeedMoneyKind;
  /** Positive. */
  grossMills: bigint;
  netMills: bigint;
  occurredAt: Date;
  /** The ledger's `undo`: the purchase was charged back. */
  chargeback: boolean;
  rawType: string;
  rawStatus: string;
  observationId: number;
  /** When the hub first saw this record (its journal receipt): a reversal's money date. */
  seenAt: Date;
}

export type FeedMoneyOutcome = (
  | { status: "known" }
  | { status: "claimed"; rowId: number; reversed: boolean }
  | { status: "written"; rowId: number; reversed: boolean }
) & {
  /**
   * Where the rollups start when it is before the sighting's own time: a settled positive that brought a suppressed
   * negation back (the negation guards), or the claimed row this sighting settled (its time is the writer's).
   */
  reactivatedFrom: Date | null;
  /** The ledger settled a pending row this sighting claims: readers count it as posted from now on. */
  settled: boolean;
  /** A new reversal event owes the owner an alert: wake the alerts worker once this commits. */
  alertDue: boolean;
};

/** Whether a ledger reading of this status settles the purchase it lists: OnlyFans paid it (`done`) or took it back (`undo`). Pure. */
export function ledgerSettles(sighting: Pick<FeedMoneySightingInput, "sighting" | "rawStatus" | "chargeback">): boolean {
  return sighting.sighting === "ledger" && (sighting.rawStatus === "done" || sighting.chargeback);
}

/** What a ledger row is, by OnlyFans' description of it. Pure. */
export function ledgerKindOf(description: string): FeedMoneyKind {
  const text = description.trim().toLowerCase();
  if (/^tip\b|\btip from\b/.test(text)) return text.includes("stream") ? "stream_tip" : "tip";
  if (/stream/.test(text)) return "stream_tip";
  if (/subscription|subscribe/.test(text)) return "subscription";
  if (/payment for message|message/.test(text)) return "message_purchase";
  if (/post/.test(text)) return "post_purchase";
  return "other";
}

/** The socket's purchase as a kind: a message or a post. Pure. */
export function ppvKindOf(contentType: string): FeedMoneyKind {
  return contentType === "post" ? "post_purchase" : contentType === "message" ? "message_purchase" : "other";
}

/** Whether a row of this canonical type may be the purchase a sighting of this kind saw. Pure. */
export function kindsAgree(kind: FeedMoneyKind, canonicalType: string): boolean {
  if (kind === "other" || canonicalType === "other") return true;
  if (kind === "tip" || kind === "stream_tip") return canonicalType === "tip" || canonicalType === "stream_tip";
  return kind === canonicalType;
}

/** The creator's net of a gross amount the socket named. Pure. */
export function socketNetMills(grossMills: bigint): bigint {
  return (grossMills * ONLYFANS_CREATOR_SHARE_PERCENT) / 100n;
}

/** Dollars as the feed carries them, in mills; null when not a finite amount. Pure. */
export function feedDollarsToMills(dollars: number): bigint | null {
  if (!Number.isFinite(dollars)) return null;
  return millsFromDollars(dollars);
}

/**
 * The row a sighting claims among the candidates, or null (a row of its own is
 * written). Pure: the candidates are the page's active rows of the fan with
 * this gross amount near the sighting's time.
 */
export function pickFeedMoneyClaim(
  sighting: Pick<FeedMoneySightingInput, "sighting" | "kind" | "occurredAt" | "grossMills">,
  candidates: readonly OnlyfansFeedMoneyCandidate[],
): OnlyfansFeedMoneyCandidate | null {
  const own = sighting.sighting === "ws" ? "chatspace:ws" : "chatspace:ledger";
  let best: OnlyfansFeedMoneyCandidate | null = null;
  let bestGap = Number.POSITIVE_INFINITY;
  for (const row of candidates) {
    if (row.source === own) continue;
    if (sighting.sighting === "ws" ? row.claimedByWs : row.claimedByLedger) continue;
    if (row.grossAmountMills !== sighting.grossMills) continue;
    if (!kindsAgree(sighting.kind, row.canonicalType)) continue;
    const gap = Math.abs(row.occurredAt.getTime() - sighting.occurredAt.getTime());
    if (gap > ONLYFANS_FEED_MATCH_WINDOW_MS) continue;
    if (gap < bestGap || (gap === bestGap && best !== null && row.id < best.id)) {
      best = row;
      bestGap = gap;
    }
  }
  return best;
}

/**
 * The purchases a chargeback may be about (pure): every candidate of another writer with its gross, an agreeing kind,
 * in the window — claimed or not. Two or more: ambiguous, never the nearest.
 */
export function feedChargebackCandidates(
  sighting: Pick<FeedMoneySightingInput, "sighting" | "kind" | "occurredAt" | "grossMills">,
  candidates: readonly OnlyfansFeedMoneyCandidate[],
): OnlyfansFeedMoneyCandidate[] {
  const own = sighting.sighting === "ws" ? "chatspace:ws" : "chatspace:ledger";
  return candidates.filter((row) => row.source !== own
    && row.grossAmountMills === sighting.grossMills
    && kindsAgree(sighting.kind, row.canonicalType)
    && Math.abs(row.occurredAt.getTime() - sighting.occurredAt.getTime()) <= ONLYFANS_FEED_MATCH_WINDOW_MS);
}

const NOTHING: Pick<FeedMoneyOutcome, "reactivatedFrom" | "settled" | "alertDue"> = { reactivatedFrom: null, settled: false, alertDue: false };

/**
 * Applies one sighting to the page's transactions; the caller holds the page's
 * money lock and the writer is `chatspace`.
 */
export async function applyFeedMoneySighting(
  db: Database,
  pageId: number,
  sighting: FeedMoneySightingInput,
): Promise<FeedMoneyOutcome> {
  if (sighting.grossMills <= 0n) return { status: "known", ...NOTHING };
  /** The chargeback, through the one reversal writer. Null sale: the `undo` names no purchase the page counts. */
  const reverse = async (
    saleRowId: number | null,
    tier: PaymentReversalMatchTier,
    notCounted: ReversalResolveReason,
  ): Promise<{ reversed: boolean; dirtyFrom: Date | null; alertDue: boolean }> => {
    if (!sighting.chargeback) return { reversed: false, dirtyFrom: null, alertDue: false };
    const sale = saleRowId === null ? null : await getReversalSaleRow(db, { pageId, rowId: saleRowId });
    const result = await recordReversal(db, {
      pageId,
      platform: "onlyfans",
      kind: "chargeback",
      lane: "chatspace",
      // The ledger's id is OnlyFans' own payment id, as OFAPI names the payment it reverses.
      eventKey: `of:${sighting.transactionId}`,
      providerEventRef: sighting.transactionId,
      original: sale,
      matchTier: tier,
      notCountedState: notCounted === "ambiguous_sale" ? "unresolved" : "sale_not_counted",
      resolveReason: notCounted,
      fanId: sighting.fanId,
      grossMills: sighting.grossMills,
      netMills: sighting.netMills,
      saleAt: sale?.occurredAt ?? sighting.occurredAt,
      reversedAt: sighting.seenAt,
      reversedAtBasis: "first_seen",
      firstSeenAt: sighting.seenAt,
      isHistorical: false,
      // A sale that did not count still learns it was taken back (a custom order it paid reads it).
      writeSuppressedRowWhenNotCounted: sale !== null,
      row: {
        transactionId: sale === null ? null : `${sale.transactionId}:reversal`,
        source: "chatspace:ledger",
        rawType: sighting.rawType,
        rawStatus: sighting.rawStatus,
        canonicalType: "chargeback",
        occurredAt: sighting.seenAt,
        sourceObservationId: sighting.observationId,
        correlationAccountId: sighting.fanRef,
        senderId: sighting.fanRef,
      },
      proofObservationId: sighting.observationId,
    });
    return { reversed: result.event.state === "linked", dirtyFrom: result.dirtyFrom, alertDue: result.alertDue };
  };
  // Before any reversal: the reversal writer then finds the original settled.
  const settle = async (): Promise<{ settled: boolean; reactivatedFrom: Date | null }> => {
    if (!ledgerSettles(sighting)) return { settled: false, reactivatedFrom: null };
    const claim = await settleOnlyfansFeedMoneyClaim(db, { pageId, feedKey: sighting.feedKey, observationId: sighting.observationId });
    return claim?.countedAsPosted === true ? { settled: true, reactivatedFrom: claim.occurredAt } : { settled: false, reactivatedFrom: null };
  };
  const earliest = (...dates: Array<Date | null>): Date | null =>
    dates.reduce<Date | null>((min, date) => (date === null ? min : min === null || date < min ? date : min), null);

  // Seen before: its purchase is counted. A ledger row may since have been paid out or charged back.
  const claimed = await findOnlyfansFeedMoneyClaim(db, { pageId, feedKey: sighting.feedKey });
  if (claimed !== null) {
    const settled = await settle();
    const reversal = await reverse(claimed.transactionRowId, "ledger_claim", "sale_not_settled");
    return reversal.reversed || reversal.alertDue || settled.settled
      ? {
        status: "claimed", rowId: claimed.transactionRowId, reversed: reversal.reversed,
        settled: settled.settled, reactivatedFrom: earliest(settled.reactivatedFrom, reversal.dirtyFrom), alertDue: reversal.alertDue,
      }
      : { status: "known", ...NOTHING };
  }
  // The page holds this very id: OnlyMonster's id of a ledger row is OnlyFans' own, as OFAPI wrote it.
  const same = await findOnlyfansFeedTransactionRow(db, { pageId, transactionId: sighting.transactionId });
  if (same !== null) {
    await insertOnlyfansFeedMoneyClaim(db, {
      pageId, feedKey: sighting.feedKey, sighting: sighting.sighting, transactionRowId: same.id, observationId: sighting.observationId,
    });
    const settled = await settle();
    const reversal = await reverse(same.id, "exact_id", same.isActive ? "sale_not_settled" : "sale_retired");
    return {
      status: "claimed", rowId: same.id, reversed: reversal.reversed, settled: settled.settled,
      reactivatedFrom: earliest(settled.reactivatedFrom, reversal.dirtyFrom), alertDue: reversal.alertDue,
    };
  }

  const candidates = sighting.fanRef === null
    ? []
    : await listOnlyfansFeedMoneyCandidates(db, {
      pageId,
      fanId: sighting.fanId,
      fanRef: sighting.fanRef,
      grossAmountMills: sighting.grossMills,
      from: new Date(sighting.occurredAt.getTime() - ONLYFANS_FEED_MATCH_WINDOW_MS),
      to: new Date(sighting.occurredAt.getTime() + ONLYFANS_FEED_MATCH_WINDOW_MS),
    });
  if (sighting.chargeback && feedChargebackCandidates(sighting, candidates).length >= 2) {
    // Two purchases could be the one taken back: recorded as ambiguous, nothing is claimed or written.
    const reversal = await reverse(null, "none", "ambiguous_sale");
    return { status: "known", ...NOTHING, alertDue: reversal.alertDue };
  }
  const match = pickFeedMoneyClaim(sighting, candidates);
  if (match !== null && await insertOnlyfansFeedMoneyClaim(db, {
    pageId, feedKey: sighting.feedKey, sighting: sighting.sighting, transactionRowId: match.id, observationId: sighting.observationId,
  })) {
    let refinedFrom: Date | null = null;
    if (sighting.sighting === "ledger" && match.source === "chatspace:ws") {
      // The ledger's figures replace the socket's estimate on the row the socket wrote; its reversal follows.
      const refined = await refineOnlyfansFeedWsTransaction(db, {
        rowId: match.id,
        creatorNetAmountMills: sighting.netMills,
        rawStatus: sighting.rawStatus,
        sourceObservationId: sighting.observationId,
      });
      refinedFrom = earliest(refined.saleAt, refined.reversalFrom);
      await enqueueSaleHomeRefreshForSales(db, [match.id]);
    }
    const settled = await settle();
    const reversal = await reverse(match.id, match.source === "chatspace:ws" ? "ws_window" : "ledger_claim", "sale_not_settled");
    return {
      status: "claimed", rowId: match.id, reversed: reversal.reversed, settled: settled.settled,
      reactivatedFrom: earliest(settled.reactivatedFrom, reversal.dirtyFrom, refinedFrom), alertDue: reversal.alertDue,
    };
  }
  if (sighting.chargeback) {
    // An `undo` of a purchase the page does not hold: the event is recorded, no purchase is invented for it.
    const reversal = await reverse(null, "none", "undo_without_sale");
    return { status: "known", ...NOTHING, alertDue: reversal.alertDue };
  }
  if (sighting.occurredAt < REVERSALS_LIVE_FROM) {
    // Before the cutoff the page's money was OFAPI's and its months are closed: nothing new is written there.
    return { status: "known", ...NOTHING };
  }

  const guarded = await upsertTransactionWithNegationGuards(db, {
    platformAccountId: pageId,
    source: sighting.sighting === "ws" ? "chatspace:ws" : "chatspace:ledger",
    sourceObservationId: sighting.observationId,
    fanId: sighting.fanId,
    transactionId: sighting.transactionId,
    correlationAccountId: sighting.fanRef,
    rawType: sighting.rawType,
    canonicalType: sighting.kind,
    transactionState: "posted",
    rawStatus: sighting.rawStatus,
    grossAmountMills: sighting.grossMills,
    sourceDestinationAmountMills: sighting.grossMills,
    creatorNetAmountMills: sighting.netMills,
    senderId: sighting.fanRef,
    occurredAt: sighting.occurredAt,
    sourceUpdatedAt: sighting.occurredAt,
  });
  const written = await findOnlyfansFeedTransactionRow(db, { pageId, transactionId: sighting.transactionId });
  if (written === null) return { status: "known", ...NOTHING };
  await insertOnlyfansFeedMoneyClaim(db, {
    pageId, feedKey: sighting.feedKey, sighting: sighting.sighting, transactionRowId: written.id, observationId: sighting.observationId,
  });
  // Its own row is posted already: the claim keeps the ledger's reading all the same.
  await settle();
  return { status: "written", rowId: written.id, reversed: false, reactivatedFrom: guarded.reactivatedFrom, settled: false, alertDue: guarded.alertDue };
}
