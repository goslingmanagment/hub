import {
  fanslyRefundStatsReach,
  listFanslyRefundBucketEvents,
  listFanslyRefundCandidateSales,
  listFanslyRefundStatDays,
  updatePaymentReversal,
  upsertCaptureCoverage,
  upsertFanslyRefundBucket,
  type Database,
  type FanslyRefundBucketEvent,
  type FanslyRefundCandidateSale,
  type FanslyRefundStatDay,
} from "@agency_hub_core/db";
import { CAPTURE_COVERAGE_PLANES } from "@agency_hub_core/shared";

import { recordReversal, REFUNDS_COVERAGE_SCOPES, REVERSALS_LIVE_FROM } from "./payment-reversals.ts";

/**
 * Fansly's refunds lane (FEAT-004): a refund is known from the creator statistics alone. The day buckets of the
 * revenue series (`fansly_creator_stats_revenue`, granularity `day` — never `month`, which sums the same days) count
 * `refunds` and `refunded_net_mills` per product type; Fansly's per-fan statistics, its fans' top list and the wallet
 * keep the refunded sale `posted` with no debit row and name no fan (probed on a live page, 2026-12-05). So the lane
 * spends no request of its own: it reads what the hourly statistics pass already wrote.
 *
 * Every day bucket that names refunds is kept in `fansly_refund_buckets` (what the statistics expect, what linked
 * events resolved). Refunds no event stands for yet become ONE event of `payment_reversals` through the one reversal
 * writer: `unlinked` (Fansly disclosed no fan and no sale), dated the bucket's day (`day_bucket`), with the net the
 * statistics name — several refunds of one day and product stay one event with their sum, never a net divided by a
 * count. No money row is written for it: the ledger pairs a reversal with its sale, and here there is none. Local sales
 * of exactly that net in the 180 days before are kept on the event as hints (`metadata.candidateSales`), never as a
 * match: the owner confirms one with `reversals link`, which ties the event to the sale and writes its money.
 *
 * Its receipt is the `refunds` plane's `fansly_stats_refunds` scope (capture_coverage), from the oldest day the
 * revenue statistics were read: refundState on a Fansly page reads it.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** How far back a hint looks for the refunded sale. */
export const FANSLY_REFUND_CANDIDATE_LOOKBACK_MS = 180 * DAY_MS;
/** The most hints an event keeps. */
export const FANSLY_REFUND_CANDIDATE_LIMIT = 5;

/** `live`: the hourly statistics pass (a day before the cutoff is history); `backfill`: quiet, history all. */
export type FanslyRefundsMode = "live" | "backfill";

/** The event key of a bucket's refunds: `fansly:<YYYY-MM-DD>:<product type>:<seq>`. Pure. */
export function fanslyRefundEventKey(bucketStart: Date, productType: string, seq: number): string {
  return `${fanslyRefundKeyPrefix(bucketStart, productType)}${seq}`;
}

function fanslyRefundKeyPrefix(bucketStart: Date, productType: string): string {
  return `fansly:${bucketStart.toISOString().slice(0, 10)}:${productType}:`;
}

/** The bucket an event key names, or null for any other key. Pure. */
export function fanslyRefundBucketOfEventKey(eventKey: string): { bucketStart: Date; productType: string } | null {
  const match = /^fansly:(\d{4}-\d{2}-\d{2}):([^:]+):\d+$/.exec(eventKey);
  if (match === null) return null;
  const bucketStart = new Date(`${match[1]}T00:00:00.000Z`);
  return Number.isNaN(bucketStart.getTime()) ? null : { bucketStart, productType: match[2]! };
}

export interface FanslyRefundBucketPlan {
  expectedRefunds: number;
  expectedRefundedNetMills: bigint;
  resolvedRefunds: number;
  resolvedNetMills: bigint;
  status: "resolved" | "unresolved";
  /** Refunds of the day no event stands for yet: one new event for all of them. */
  create: { seq: number; refunds: number; netMills: bigint } | null;
  /** The statistics corrected the day's net: the open event follows (it is not money). */
  adjust: { eventId: number; refunds: number; netMills: bigint } | null;
}

const sum = (values: readonly bigint[]) => values.reduce((total, value) => total + value, 0n);

/**
 * What a bucket needs now (pure). Every event of the day stands for `refunds` of them (a merged one for none); the
 * linked ones resolve theirs; refunds beyond what all events stand for (a voided one too: the owner dismissed it)
 * become one new event with the rest of the net; the same count with another net moves the open event's net.
 */
export function planFanslyRefundBucket(input: {
  refunds: number;
  refundedNetMills: bigint;
  events: readonly FanslyRefundBucketEvent[];
}): FanslyRefundBucketPlan {
  const live = input.events.filter((event) => event.state !== "merged");
  const linked = live.filter((event) => event.state === "linked");
  const resolvedRefunds = linked.reduce((total, event) => total + event.refunds, 0);
  const resolvedNetMills = sum(linked.map((event) => event.netMills ?? 0n));
  const expectedRefunds = input.refunds;
  const expectedNet = input.refundedNetMills;
  // A day that names refunded money names at least one refund.
  const needed = expectedRefunds > 0 ? expectedRefunds : expectedNet > 0n ? 1 : 0;
  const standing = live.reduce((total, event) => total + event.refunds, 0);
  const standingNet = sum(live.map((event) => event.netMills ?? 0n));
  const status = resolvedRefunds >= needed && resolvedNetMills >= expectedNet ? "resolved" : "unresolved";
  let create: FanslyRefundBucketPlan["create"] = null;
  let adjust: FanslyRefundBucketPlan["adjust"] = null;
  if (needed > standing) {
    const rest = expectedNet - standingNet;
    create = { seq: input.events.length + 1, refunds: needed - standing, netMills: rest > 0n ? rest : 0n };
  } else if (needed === standing && needed > 0 && expectedNet !== standingNet) {
    const open = [...live].reverse().find((event) => event.state === "unlinked" || event.state === "unresolved");
    const moved = open === undefined ? null : (open.netMills ?? 0n) + (expectedNet - standingNet);
    if (open !== undefined && moved !== null && moved >= 0n) adjust = { eventId: open.id, refunds: open.refunds, netMills: moved };
  }
  return {
    expectedRefunds,
    expectedRefundedNetMills: expectedNet,
    resolvedRefunds,
    resolvedNetMills,
    status,
    create,
    adjust,
  };
}

/** A hint as the event keeps it (JSON: mills as strings). */
export interface FanslyRefundCandidateHint {
  rowId: number;
  transactionId: string;
  occurredAt: string;
  kind: string;
  grossMills: string;
  netMills: string;
  fanRef: string | null;
  fanUsername: string | null;
}

function hintOf(sale: FanslyRefundCandidateSale): FanslyRefundCandidateHint {
  return {
    rowId: sale.rowId,
    transactionId: sale.transactionId,
    occurredAt: sale.occurredAt.toISOString(),
    kind: sale.canonicalType,
    grossMills: sale.grossMills.toString(),
    netMills: sale.netMills.toString(),
    fanRef: sale.fanRef,
    fanUsername: sale.fanUsername,
  };
}

/** The page's sales of exactly this net in the 180 days up to the bucket's day, newest first: an event of one refund only. */
async function candidateHints(
  db: Database,
  input: { pageId: number; bucketStart: Date; refunds: number; netMills: bigint },
): Promise<FanslyRefundCandidateHint[]> {
  // A sum of several refunds is no sale's net: a hint by it would point at the wrong sale.
  if (input.refunds !== 1 || input.netMills <= 0n) return [];
  const sales = await listFanslyRefundCandidateSales(db, {
    pageId: input.pageId,
    netMills: input.netMills,
    from: new Date(input.bucketStart.getTime() - FANSLY_REFUND_CANDIDATE_LOOKBACK_MS),
    to: new Date(input.bucketStart.getTime() + DAY_MS),
    limit: FANSLY_REFUND_CANDIDATE_LIMIT,
  });
  return sales.map(hintOf);
}

export interface FanslyRefundBucketOutcome {
  day: string;
  productType: string;
  expectedRefunds: number;
  expectedRefundedNetMills: string;
  resolvedRefunds: number;
  resolvedNetMills: string;
  status: "resolved" | "unresolved";
  /** The event the bucket's unmatched refunds became (or would become, on a dry run: `eventId` null). */
  created: {
    eventId: number | null;
    eventKey: string;
    refunds: number;
    netMills: string;
    isHistorical: boolean;
    candidateSales: FanslyRefundCandidateHint[];
  } | null;
  adjusted: { eventId: number; netMills: string } | null;
}

export interface FanslyRefundsPageResult {
  pageId: number;
  buckets: FanslyRefundBucketOutcome[];
  created: number;
  /** A new live event owes the owner an alert (the minutely sweep delivers it; a waker can hurry it). */
  alertDue: boolean;
}

/** One bucket: planned, and written unless `dryRun`. The caller holds the page's money lock when it writes. */
async function reconcileBucket(
  db: Database,
  input: { pageId: number; day: FanslyRefundStatDay; mode: FanslyRefundsMode; now: Date; dryRun: boolean; quiet?: boolean },
): Promise<{ outcome: FanslyRefundBucketOutcome; alertDue: boolean }> {
  const { day, pageId } = input;
  const prefix = fanslyRefundKeyPrefix(day.bucketStart, day.productType);
  const events = await listFanslyRefundBucketEvents(db, { pageId, keyPrefix: prefix, forUpdate: !input.dryRun });
  const plan = planFanslyRefundBucket({ refunds: day.refunds, refundedNetMills: day.refundedNetMills, events });
  const isHistorical = day.bucketStart < REVERSALS_LIVE_FROM || input.mode === "backfill";
  let created: FanslyRefundBucketOutcome["created"] = null;
  let adjusted: FanslyRefundBucketOutcome["adjusted"] = null;
  let alertDue = false;
  if (plan.create !== null) {
    const eventKey = fanslyRefundEventKey(day.bucketStart, day.productType, plan.create.seq);
    const hints = await candidateHints(db, { pageId, bucketStart: day.bucketStart, refunds: plan.create.refunds, netMills: plan.create.netMills });
    let eventId: number | null = null;
    if (!input.dryRun) {
      const recorded = await recordReversal(db, {
        pageId,
        platform: "fansly",
        kind: "refund",
        lane: "fansly",
        eventKey,
        providerEventRef: null,
        original: null,
        matchTier: "none",
        notCountedState: "unlinked",
        resolveReason: "fan_not_disclosed",
        fanId: null,
        grossMills: null,
        netMills: plan.create.netMills,
        saleAt: null,
        reversedAt: day.bucketStart,
        reversedAtBasis: "day_bucket",
        firstSeenAt: input.now,
        isHistorical,
        ...(input.quiet === true ? { quiet: true } : {}),
        // Never written: an unlinked event has no money row (the shape the one writer asks for).
        row: {
          transactionId: null,
          source: "fansly:refunds",
          rawType: day.productType,
          rawStatus: "refund",
          canonicalType: "refund",
          occurredAt: day.bucketStart,
          sourceObservationId: day.observationId,
        },
        proofObservationId: day.observationId,
        metadata: {
          refunds: plan.create.refunds,
          productType: day.productType,
          bucketDay: day.bucketStart.toISOString().slice(0, 10),
          statsRefunds: day.refunds,
          statsRefundedNetMills: day.refundedNetMills.toString(),
          ...(hints.length === 0 ? {} : { candidateSales: hints }),
        },
      });
      eventId = recorded.event.id;
      alertDue = recorded.alertDue;
    }
    created = {
      eventId,
      eventKey,
      refunds: plan.create.refunds,
      netMills: plan.create.netMills.toString(),
      isHistorical,
      candidateSales: hints,
    };
  }
  if (plan.adjust !== null) {
    if (!input.dryRun) {
      const hints = await candidateHints(db, { pageId, bucketStart: day.bucketStart, refunds: plan.adjust.refunds, netMills: plan.adjust.netMills });
      await updatePaymentReversal(db, plan.adjust.eventId, {
        netMills: plan.adjust.netMills,
        metadata: {
          statsRefunds: day.refunds,
          statsRefundedNetMills: day.refundedNetMills.toString(),
          candidateSales: hints,
        },
      });
    }
    adjusted = { eventId: plan.adjust.eventId, netMills: plan.adjust.netMills.toString() };
  }
  if (!input.dryRun) {
    await upsertFanslyRefundBucket(db, {
      pageId,
      bucketStart: day.bucketStart,
      productType: day.productType,
      expectedRefunds: plan.expectedRefunds,
      expectedRefundedNetMills: plan.expectedRefundedNetMills,
      resolvedRefunds: plan.resolvedRefunds,
      resolvedNetMills: plan.resolvedNetMills,
      status: plan.status,
      checkedAt: input.now,
    });
  }
  return {
    outcome: {
      day: day.bucketStart.toISOString().slice(0, 10),
      productType: day.productType,
      expectedRefunds: plan.expectedRefunds,
      expectedRefundedNetMills: plan.expectedRefundedNetMills.toString(),
      resolvedRefunds: plan.resolvedRefunds,
      resolvedNetMills: plan.resolvedNetMills.toString(),
      status: plan.status,
      created,
      adjusted,
    },
    alertDue,
  };
}

/**
 * The page's refund days from `from` (null: the whole history), reconciled with their buckets and events. Writes
 * only when not `dryRun`, and then the caller holds the page's money lock (`withOfapiSpendTransactionPageLock`).
 * No Fansly request, no money row.
 */
export async function reconcileFanslyStatsRefundsForPage(
  db: Database,
  input: { pageId: number; from: Date | null; mode: FanslyRefundsMode; now: Date; dryRun?: boolean },
): Promise<FanslyRefundsPageResult> {
  const days = await listFanslyRefundStatDays(db, { pageId: input.pageId, from: input.from });
  const result: FanslyRefundsPageResult = { pageId: input.pageId, buckets: [], created: 0, alertDue: false };
  for (const day of days) {
    const { outcome, alertDue } = await reconcileBucket(db, { ...input, day, dryRun: input.dryRun === true });
    result.buckets.push(outcome);
    if (outcome.created !== null) result.created += 1;
    result.alertDue ||= alertDue;
  }
  return result;
}

/**
 * The bucket of a Fansly event again, after the owner linked the event to a sale: what it resolves now, and the rest
 * of a day's refunds the event stood for as an event of its own — quiet, the owner heard of them already. Under the
 * page's money lock. Null: the key names no bucket.
 */
export async function refreshFanslyRefundBucketOfEvent(
  db: Database,
  input: { pageId: number; eventKey: string; isHistorical: boolean; now: Date },
): Promise<FanslyRefundBucketOutcome | null> {
  const bucket = fanslyRefundBucketOfEventKey(input.eventKey);
  if (bucket === null) return null;
  const days = await listFanslyRefundStatDays(db, { pageId: input.pageId, from: bucket.bucketStart });
  const day = days.find((one) => one.bucketStart.getTime() === bucket.bucketStart.getTime() && one.productType === bucket.productType);
  if (day === undefined) return null;
  const { outcome } = await reconcileBucket(db, {
    // The rest is history exactly when the linked event was.
    pageId: input.pageId, day, mode: input.isHistorical ? "backfill" : "live", now: input.now, dryRun: false, quiet: true,
  });
  return outcome;
}

/**
 * The lane's receipt (capture_coverage, plane `refunds`, scope `fansly_stats_refunds`): from the oldest day the
 * revenue statistics were read, through `newestCapturedAt` (the read just applied; absent — the last one recorded).
 * Nothing when the statistics were never read.
 */
export async function stampFanslyRefundsCoverage(
  db: Database,
  input: { pageId: number; newestCapturedAt?: Date | null; proofObservationId?: number | null },
): Promise<{ oldest: Date; newest: Date } | null> {
  const reach = await fanslyRefundStatsReach(db, input.pageId);
  const newest = input.newestCapturedAt ?? reach.newest;
  if (reach.oldest === null || newest === null) return null;
  await upsertCaptureCoverage(db, {
    pageId: input.pageId,
    platform: "fansly",
    plane: CAPTURE_COVERAGE_PLANES.refunds,
    scopeRef: REFUNDS_COVERAGE_SCOPES.fanslyStatsRefunds,
    status: "window_captured",
    acquisitionMode: "retroactive",
    proof: "none",
    proofObservationId: input.proofObservationId ?? null,
    oldestCapturedAt: reach.oldest,
    newestCapturedAt: newest,
    replaceWindowBounds: true,
    cursor: { source: "fansly_creator_stats_revenue", granularity: "day" },
  });
  return { oldest: reach.oldest, newest };
}
