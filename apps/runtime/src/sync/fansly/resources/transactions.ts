import { sql } from "drizzle-orm";

import {
  countTransactionsBySource,
  getOldestPendingTransactionAt,
  getPageTransactionsWriterInfo,
  rebuildRevenueRollups,
  rebuildSpenderProjections,
  upsertFanslyTransactionWithEarningsDirty,
  type Database,
} from "@agency_hub_core/db";
import {
  isFanslyRefundTransactionType,
  isKnownFanslyTransactionType,
  type FanslyEarningsTransaction,
  type FanslyTransactionsPageContract,
} from "@agency_hub_core/fansly";

import { upsertHydratedFansForPage } from "../lib/fan-hydration.ts";
import {
  findTransactionPageOverlap,
  inWindowItemsAfterOlder,
  mapFanslyTransactionItem,
} from "../lib/money-rules.ts";
import { WrongTransactionsWriterError } from "../../../services/transactions-writer-gate.ts";
import { ApplyQuarantine } from "../../engine/commit.ts";
import type {
  ApplyInput,
  ApplyResult,
  DemandSignal,
  ResourceModule,
  StepPlan,
  WorkOutcome,
} from "../../engine/resource.ts";
import { offsetPageDone } from "../lib/offset-walk.ts";
import { fanEarningsRosterFollowups } from "./fan-earnings.ts";
import { lookupFollowups, partitionLookupIds } from "./fan-profiles.ts";
import { purchaseTargetFollowups, purchaseTargetsOfTransactions } from "./purchases.ts";
import { count, DAY_MS, iso, recordOf } from "../lib/values.ts";

// `transactions.head`, `.insurance`, `.rescan`, `.backfill` (plan §5, §7 p.5;
// design §5.6): the wallet earnings ledger from
// `GET /account/wallets/earnings/transactions?limit=<L>&offset=<O>` (never
// `after`/`before`: a bound makes `total` disagree with the rows), journaled
// as `earnings_transactions`, one page per step.
//
// - head (urgent, a WS money signal) and insurance (planned, every 15 min,
//   owner decision №5 as changed 09.10): pages of 20 [A2] from offset 0
//   until a page holds a transaction already stored with the served status
//   and every id the signals named has been served — or the list ends. A
//   walk that reaches offset 200 without that closes `escalated` and makes
//   the rescan due [D6].
// - rescan (planned, hourly): the legacy incremental window — from the
//   checkpoint minus 7 days, or the oldest pending row if older, never past 30
//   days — in pages of 100, early-stopped by the first page reaching below
//   the window; a full read must cover the first page's total. Only exact
//   boundary repeats accounting for growth are allowed. A certified round's
//   receipt (`ledgerRows`, `walkStartedAt`) is the row's `proof`, kept until
//   the next certified round: a withheld round's receipt goes to `result`
//   alone, so alert 4 reads the last round that proved something.
// - backfill (owner, a new page's birth): the whole list in pages of 100,
//   fetched = initial total, with the same boundary check as a rescan.
//
// Every page is one apply transaction: the erasure fence (registry fence
// `dm`: the writer below takes it again, re-entrantly), the fans of the page
// ensured (their profiles asked of `fan-profiles.lookup`, never a second
// request in the step), each row through the legacy writer
// `upsertFanslyTransactionWithEarningsDirty` with its observation id, the
// spender and revenue projections rebuilt from the page's oldest row, and
// the follow-ups: the purchase targets of NEW PPV rows, and the fan-earnings
// roster when a subject is due. Canonicalization (`transaction.posted`) is
// the engine's, from the same observation.
//
// The single-writer gate (`pages.transactions_writer = 'fansly'`) is an
// admission precondition: a page whose ledger has another writer sends no
// request — its transactions work waits on `dependency` — and an apply that
// finds the writer changed under it throws `WrongTransactionsWriterError`
// (deterministic: the file is held, the step quarantined).

export type TransactionsVariant = "head" | "insurance" | "rescan" | "backfill";

/** [A2] Rows per head page (`probe.manual` checks the route honours it;
 *  fallback 100). */
export const TRANSACTIONS_HEAD_LIMIT = 20;
export const TRANSACTIONS_SCAN_LIMIT = 100;
/** [D6] A head walk that reaches this offset hands over to the rescan. */
export const TRANSACTIONS_HEAD_ESCALATE_OFFSET = 200;
/** The rescan window (registry parameters: the lookback and the rescan cap the
 *  legacy engine ran with in production when it was retired). */
export const TRANSACTIONS_LOOKBACK_MS = 7 * DAY_MS;
export const TRANSACTIONS_RESCAN_CAP_MS = 30 * DAY_MS;
/** Restarts of an unstable scan before the walk closes withheld. */
export const TRANSACTIONS_MAX_WALK_RESTARTS = 2;
export const TRANSACTIONS_WALK_RESTART_DELAY_MS = 60_000;
/** A page whose ledger has another writer re-checks this often. */
export const TRANSACTIONS_WRONG_WRITER_RECHECK_MS = 30 * 60_000;

type RestartReason = "total_changed" | "offset_overlap" | "total_mismatch" | "empty_page_before_done";

interface TransactionsWalk {
  /** ISO: the admission of the walk's first page. */
  startedAt: string;
  offset: number;
  pages: number;
  fetched: number;
  /** Confirmed boundary repeats: offset counts these positions, fetched does not. */
  grown: number;
  /** `total` as the first page stated it. */
  total: number | null;
  lastPageIds: string[];
  /** Rescan: the local lower bound (ISO), never sent. */
  after: string | null;
  /** The newest `createdAt` seen (ISO), the rescan's next checkpoint. */
  newestSeenAt: string | null;
  /** Head: the ids the signals named that a page has served. */
  seenDemanded: string[];
}

export interface TransactionsCursor {
  /** Rescan: the newest `createdAt` a finished scan saw (ISO). */
  cursorTimestamp: string | null;
  walk: TransactionsWalk | null;
  /** The next walk starts over an unstable one (its restart count). */
  restartCount: number;
  /** The receipt of the last finished walk. */
  last: Record<string, unknown> | null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function parseWalk(value: unknown): TransactionsWalk | null {
  const record = recordOf(value);
  const offset = count(record.offset);
  const startedAt = iso(record.startedAt);
  if (offset === null || startedAt === null) return null;
  return {
    startedAt,
    offset,
    pages: count(record.pages) ?? 0,
    fetched: count(record.fetched) ?? 0,
    grown: count(record.grown) ?? 0,
    total: count(record.total),
    lastPageIds: strings(record.lastPageIds),
    after: iso(record.after),
    newestSeenAt: iso(record.newestSeenAt),
    seenDemanded: strings(record.seenDemanded),
  };
}

export function parseTransactionsCursor(value: unknown): TransactionsCursor {
  const record = recordOf(value);
  return {
    cursorTimestamp: iso(record.cursorTimestamp),
    walk: parseWalk(record.walk),
    restartCount: count(record.restartCount) ?? 0,
    last: typeof record.last === "object" && record.last !== null ? record.last as Record<string, unknown> : null,
  };
}

function limitOf(variant: TransactionsVariant): number {
  return variant === "head" || variant === "insurance" ? TRANSACTIONS_HEAD_LIMIT : TRANSACTIONS_SCAN_LIMIT;
}

function maxIso(a: string | null, b: Date | null): string | null {
  if (b === null) return a;
  if (a === null) return b.toISOString();
  return Date.parse(a) >= b.getTime() ? a : b.toISOString();
}

/** An exact suffix repeated at the start of the next page, followed only by new IDs. */
export function transactionsPageShift(lastPageIds: readonly string[], pageIds: readonly string[], limit: number): number {
  if (!lastPageIds.length || !pageIds.length || pageIds.length > limit) return 0;
  const previous = new Set(lastPageIds);
  if (previous.size !== lastPageIds.length || new Set(pageIds).size !== pageIds.length) return 0;
  // With unique IDs the first ID identifies the only possible suffix.
  const start = lastPageIds.indexOf(pageIds[0]!);
  if (start < 0) return 0;
  const shift = lastPageIds.length - start;
  if (shift >= pageIds.length) return 0;
  for (const [index, id] of pageIds.entries()) {
    if (index < shift ? id !== lastPageIds[start + index] : previous.has(id)) return 0;
  }
  return shift;
}

/** Both money scans certify the initial total. A larger listing is evidence of
 * head growth only when the boundary moved by precisely the same number of rows. */
function advanceScan(walk: TransactionsWalk, page: FanslyTransactionsPageContract, limit: number):
  | { reason: RestartReason; detail: Record<string, unknown> }
  | { next: TransactionsWalk; freshItems: FanslyEarningsTransaction[]; done: boolean } {
  const items = page.data;
  const pageIds = items.map((item) => item.transactionId);
  const total = walk.total ?? page.total;
  const previousTotal = total + walk.grown;
  const offset = walk.offset + items.length;
  let shift = 0;
  if (page.total !== previousTotal) {
    shift = transactionsPageShift(walk.lastPageIds, pageIds, limit);
    if (shift === 0 || page.total - previousTotal !== shift || !Number.isSafeInteger(page.total) ||
        walk.lastPageIds.length !== limit || walk.offset !== walk.pages * limit ||
        walk.fetched < limit || walk.offset !== walk.fetched + walk.grown || offset > page.total) {
      return { reason: "total_changed", detail: { previousTotal, total: page.total } };
    }
  } else {
    const overlap = findTransactionPageOverlap(walk.lastPageIds, items);
    if (overlap.length > 0) return { reason: "offset_overlap", detail: { overlap: overlap.slice(0, 10) } };
  }

  const freshItems = shift > 0 ? items.slice(shift) : items;
  const newest = freshItems.reduce<Date | null>((latest, item) => {
    const at = new Date(item.createdAt);
    return latest === null || at > latest ? at : latest;
  }, null);
  return {
    next: {
      ...walk,
      offset,
      pages: walk.pages + 1,
      fetched: walk.fetched + freshItems.length,
      grown: walk.grown + shift,
      total,
      lastPageIds: pageIds,
      newestSeenAt: maxIso(walk.newestSeenAt, newest),
    },
    freshItems,
    done: offsetPageDone({ offset: walk.offset, itemCount: items.length, limit, total: page.total }),
  };
}

/**
 * The rescan's local lower bound at a walk's start (the legacy incremental
 * scan's rule): the checkpoint minus the lookback, or the
 * oldest pending row if older, clamped to the rescan cap — but never above
 * the checkpoint itself (cursor + 1 ms keeps the cursor row older, so a quiet
 * page still stops on the page that holds it).
 */
export function rescanLowerBound(input: {
  cursorTimestamp: Date | null;
  oldestPendingAt: Date | null;
  now: Date;
  lookbackMs?: number;
  capMs?: number;
}): { after: Date | null; clamped: boolean } {
  const lookbackStart = input.cursorTimestamp === null
    ? null
    : new Date(input.cursorTimestamp.getTime() - (input.lookbackMs ?? TRANSACTIONS_LOOKBACK_MS));
  const earliest = lookbackStart !== null && input.oldestPendingAt !== null
    ? (input.oldestPendingAt < lookbackStart ? input.oldestPendingAt : lookbackStart)
    : (lookbackStart ?? input.oldestPendingAt);
  const capStart = new Date(input.now.getTime() - (input.capMs ?? TRANSACTIONS_RESCAN_CAP_MS));
  let after = earliest !== null && earliest < capStart ? capStart : earliest;
  const clamped = after !== earliest;
  if (after !== null && input.cursorTimestamp !== null && after > input.cursorTimestamp) {
    after = new Date(input.cursorTimestamp.getTime() + 1);
  }
  return { after, clamped };
}

/**
 * The head walk's stop rule (design §5.6): a page that holds a transaction
 * already stored with the served status, once every id the signals named has
 * been served; or the end of the list.
 */
export function headWalkDecision(input: {
  offset: number;
  itemCount: number;
  total: number | null;
  knownUnchanged: boolean;
  demanded: readonly string[];
  demandOverflow: boolean;
  seenDemanded: readonly string[];
}): { stop: "known_item" | "end" | "escalated" | null; unseen: string[] } {
  const seen = new Set(input.seenDemanded);
  const unseen = input.demanded.filter((id) => !seen.has(id));
  const allSeen = unseen.length === 0 && !input.demandOverflow;
  if (input.knownUnchanged && allSeen) return { stop: "known_item", unseen };
  if (offsetPageDone({ offset: input.offset, itemCount: input.itemCount, limit: TRANSACTIONS_HEAD_LIMIT, total: input.total })) {
    return { stop: "end", unseen };
  }
  if (input.offset + input.itemCount >= TRANSACTIONS_HEAD_ESCALATE_OFFSET) return { stop: "escalated", unseen };
  return { stop: null, unseen };
}

async function writerIsFansly(db: Database, pageId: number): Promise<{ ok: boolean; assigned: string | null }> {
  const info = await getPageTransactionsWriterInfo(db, pageId);
  const assigned = info?.transactionsWriter ?? null;
  return { ok: info !== null && assigned === "fansly", assigned };
}

async function storedRawStatuses(db: Database, pageId: number, ids: readonly string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const result = await db.execute<{ id: string; rawStatus: string }>(sql`
    select transaction_id as id, raw_status as "rawStatus" from transactions
     where platform_account_id = ${pageId} and transaction_id = any(${sql.param([...ids])}::text[])
  `);
  return new Map(result.rows.map((row) => [row.id, String(row.rawStatus)] as const));
}

async function newestLedgerAt(db: Database, pageId: number): Promise<Date | null> {
  const result = await db.execute<{ at: Date | string | null }>(sql`
    select max(occurred_at) as at from transactions where platform_account_id = ${pageId} and source = 'fansly:rest'
  `);
  const raw = result.rows[0]?.at ?? null;
  return raw === null ? null : new Date(raw);
}

async function pageCommissionRate(db: Database, pageId: number): Promise<number> {
  const result = await db.execute<{ rate: number | string | null }>(sql`
    select commission_rate as rate from pages where id = ${pageId}
  `);
  const rate = Number(result.rows[0]?.rate ?? 0);
  return Number.isFinite(rate) ? rate : 0;
}

interface PageWrite {
  /** A served row was already stored with the served status. */
  knownUnchanged: boolean;
  followups: DemandSignal[];
  counters: Record<string, number>;
}

/** One served page into the ledger (the apply's writes, in lock order:
 *  hot tables only; the follow-ups are upserted by the engine afterwards). */
async function writeTransactionsPage(
  tx: Database,
  input: ApplyInput,
  key: string,
  served: readonly FanslyEarningsTransaction[],
): Promise<PageWrite> {
  const pageId = input.pageId;
  const writer = await writerIsFansly(tx, pageId);
  if (!writer.ok) {
    throw new WrongTransactionsWriterError({ platformAccountId: pageId, attemptedWriter: "fansly", assignedWriter: writer.assigned });
  }
  const counters: Record<string, number> = { rows: served.length };
  // A refund's debit (6101) is never written as money: positive on the wire, it would count as an earning. It stays
  // in the journal; the refund itself is the refunds lane's, from the creator statistics (services/fansly-refunds.ts).
  const items = served.filter((item) => !isFanslyRefundTransactionType(item.type));
  if (items.length < served.length) counters.refund_debit_not_written = served.length - items.length;
  const stored = await storedRawStatuses(tx, pageId, items.map((item) => item.transactionId));
  const knownUnchanged = items.some((item) => stored.get(item.transactionId) === String(item.status));

  // Fans: every correlation account is ensured (unverified); the profiles not
  // read through the page within the day go to the lookup walk.
  const correlationIds = [...new Set(items.flatMap((item) => (item.correlationAccountId ? [item.correlationAccountId] : [])))];
  const lookup = await partitionLookupIds(tx, { pageId, ids: correlationIds, now: input.now });
  const fanMap = await upsertHydratedFansForPage(tx, {
    platformAccountId: pageId,
    accounts: [],
    unverifiedIds: lookup.due,
    reusedIds: lookup.fresh,
  });

  const commissionRate = await pageCommissionRate(tx, pageId);
  let dirtyFrom: Date | null = null;
  for (const item of items) {
    if (!isKnownFanslyTransactionType(item.type)) counters.unknown_type = (counters.unknown_type ?? 0) + 1;
    const { row, commissionFellBack } = mapFanslyTransactionItem(item, commissionRate);
    if (commissionFellBack) counters.commission_fallback = (counters.commission_fallback ?? 0) + 1;
    await upsertFanslyTransactionWithEarningsDirty(tx, {
      platformAccountId: pageId,
      source: "fansly:rest",
      fanId: item.correlationAccountId ? (fanMap.get(item.correlationAccountId) ?? null) : null,
      sourceObservationId: input.observation.id,
      ...row,
    });
    if (dirtyFrom === null || row.occurredAt < dirtyFrom) dirtyFrom = row.occurredAt;
  }
  if (dirtyFrom !== null) {
    await rebuildSpenderProjections(tx, pageId, dirtyFrom);
    await rebuildRevenueRollups(tx, pageId, dirtyFrom);
  }

  // PPV sales first seen now name the order histories to read.
  const fresh = items.filter((item) => !stored.has(item.transactionId));
  const purchases = purchaseTargetsOfTransactions(fresh.map((item) => ({ rawType: item.type, correlationId: item.correlationId })));
  if (purchases.conflicts.length > 0) counters.purchase_target_conflict = purchases.conflicts.length;
  if (fresh.length > 0) counters.new_rows = fresh.length;
  const followups: DemandSignal[] = [
    ...lookupFollowups(lookup.due, key),
    ...purchaseTargetFollowups(purchases.targets, key),
    // After the writer's dirty marks (stamped with the wall clock as it ran).
    ...(await fanEarningsRosterFollowups(tx, { pageId, now: new Date(), reason: key })),
  ];
  return { knownUnchanged, followups, counters };
}

function restartOutcome(
  cursor: TransactionsCursor,
  walk: TransactionsWalk,
  reason: RestartReason,
  now: Date,
  detail: Record<string, unknown> = {},
): WorkOutcome {
  return {
    satisfiesRevision: false,
    nextDueAt: new Date(now.getTime() + TRANSACTIONS_WALK_RESTART_DELAY_MS),
    waitingReason: "not_due",
    cursor: { ...cursor, walk: null, restartCount: cursor.restartCount + 1 } satisfies TransactionsCursor,
    result: { restartReason: reason, restartCount: cursor.restartCount + 1, pages: walk.pages, ...detail },
  };
}

/** Where a withheld walk's receipt goes besides `cursor.last`: the backfill's
 *  `proof` (the account of its closed goal row); the rescan's `result` alone,
 *  so its standing row's `proof` keeps the last certified round (alert 4's
 *  fact) across rounds and restarts. */
type WithheldReceipt = "proof" | "result";

function withheldOutcome(
  cursor: TransactionsCursor,
  walk: TransactionsWalk,
  reason: RestartReason,
  detail: Record<string, unknown>,
  receiptIn: WithheldReceipt,
): WorkOutcome {
  // A rejected page's total is diagnostic only. Even a withheld backfill names its initial snapshot.
  const receipt = {
    withheld: reason, pages: walk.pages, fetched: walk.fetched, total: walk.total, ...detail,
    ...(receiptIn === "proof" && reason === "total_changed" ? { observedTotal: detail.total, total: walk.total } : {}),
  };
  return {
    satisfiesRevision: true,
    close: "done",
    closeReason: "walk_withheld",
    cursor: { ...cursor, walk: null, restartCount: 0, last: receipt } satisfies TransactionsCursor,
    ...(receiptIn === "proof" ? { proof: receipt } : { result: receipt }),
  };
}

/** A restart while the bound allows one, else the walk closes withheld. */
function unstable(
  cursor: TransactionsCursor,
  walk: TransactionsWalk,
  reason: RestartReason,
  now: Date,
  detail: Record<string, unknown>,
  receiptIn: WithheldReceipt,
): ApplyResult {
  return cursor.restartCount < TRANSACTIONS_MAX_WALK_RESTARTS
    ? { work: restartOutcome(cursor, walk, reason, now, detail), followups: [], counters: { [`walk_restart_${reason}`]: 1 } }
    : { work: withheldOutcome(cursor, walk, reason, detail, receiptIn), followups: [], counters: { walk_withheld: 1 } };
}

export function transactionsModule(variant: TransactionsVariant): ResourceModule {
  const key = `transactions.${variant}`;
  const limit = limitOf(variant);

  async function applyHead(tx: Database, input: ApplyInput, page: FanslyTransactionsPageContract, cursor: TransactionsCursor): Promise<ApplyResult> {
    const walk: TransactionsWalk = cursor.walk ?? {
      startedAt: input.attempt.admittedAt.toISOString(),
      offset: 0,
      pages: 0,
      fetched: 0,
      grown: 0,
      total: null,
      lastPageIds: [],
      after: null,
      newestSeenAt: null,
      seenDemanded: [],
    };
    const write = await writeTransactionsPage(tx, input, key, page.data);
    const demanded = input.work.demand.txIds;
    const served = new Set(page.data.map((item) => item.transactionId));
    const seenDemanded = [...new Set([...walk.seenDemanded, ...demanded.filter((id) => served.has(id))])];
    const decision = headWalkDecision({
      offset: walk.offset,
      itemCount: page.data.length,
      total: page.total,
      knownUnchanged: write.knownUnchanged,
      demanded,
      demandOverflow: input.work.demand.overflow,
      seenDemanded,
    });
    const next: TransactionsWalk = {
      ...walk,
      offset: walk.offset + page.data.length,
      pages: walk.pages + 1,
      fetched: walk.fetched + page.data.length,
      total: walk.total ?? page.total,
      lastPageIds: page.data.map((item) => item.transactionId),
      seenDemanded,
    };
    if (decision.stop === null) {
      return {
        work: { satisfiesRevision: false, nextDueAt: input.now, cursor: { ...cursor, walk: next } },
        followups: write.followups,
        counters: write.counters,
      };
    }
    const receipt = {
      stop: decision.stop,
      pages: next.pages,
      fetched: next.fetched,
      total: page.total,
      ...(decision.unseen.length === 0 ? {} : { demandUnseen: decision.unseen.slice(0, 20) }),
    };
    const followups = decision.stop === "escalated"
      ? [...write.followups, { resource: "transactions.rescan", demand: { reason: `escalated:${key}` } } satisfies DemandSignal]
      : write.followups;
    return {
      work: {
        satisfiesRevision: true,
        close: "done",
        closeReason: decision.stop,
        cursor: { ...cursor, walk: null, last: receipt },
        proof: receipt,
      },
      followups,
      counters: {
        ...write.counters,
        ...(decision.stop === "escalated" ? { head_escalated: 1 } : {}),
        ...(decision.unseen.length > 0 ? { demand_unseen: decision.unseen.length } : {}),
      },
    };
  }

  async function applyRescan(tx: Database, input: ApplyInput, page: FanslyTransactionsPageContract, cursor: TransactionsCursor): Promise<ApplyResult> {
    const items = page.data;
    let walk = cursor.walk;
    const counters: Record<string, number> = {};
    if (walk === null) {
      const checkpoint = cursor.cursorTimestamp === null ? await newestLedgerAt(tx, input.pageId) : new Date(cursor.cursorTimestamp);
      const bound = rescanLowerBound({
        cursorTimestamp: checkpoint,
        oldestPendingAt: await getOldestPendingTransactionAt(tx, input.pageId),
        now: input.now,
      });
      if (bound.clamped) counters.rescan_cap_clamped = 1;
      walk = {
        startedAt: input.attempt.admittedAt.toISOString(),
        offset: 0,
        pages: 0,
        fetched: 0,
        grown: 0,
        total: null,
        lastPageIds: [],
        after: bound.after?.toISOString() ?? null,
        newestSeenAt: checkpoint?.toISOString() ?? null,
        seenDemanded: [],
      };
    }
    const scan = advanceScan(walk, page, limit);
    if ("reason" in scan) return unstable(cursor, walk, scan.reason, input.now, scan.detail, "result");
    const { next, freshItems, done } = scan;
    // Repeated rows may have changed status, so upsert the full physical page.
    const write = await writeTransactionsPage(tx, input, key, items);
    const after = walk.after === null ? null : new Date(walk.after);
    if (after !== null && inWindowItemsAfterOlder(freshItems, after).length > 0) counters.listing_unordered = 1;
    const earlyStopped = !done && after !== null && freshItems.some((item) => item.createdAt < after.getTime());
    const allCounters = { ...write.counters, ...counters };
    if (!done && !earlyStopped) {
      return {
        work: { satisfiesRevision: false, nextDueAt: input.now, cursor: { ...cursor, walk: next } },
        followups: write.followups,
        counters: allCounters,
      };
    }
    if (!earlyStopped && (next.fetched !== next.total || next.offset !== page.total)) {
      const result = unstable(cursor, next, "total_mismatch", input.now, { total: next.total, fetched: next.fetched }, "result");
      return { ...result, followups: write.followups, counters: { ...allCounters, ...result.counters } };
    }
    // Whole-ledger completeness: every listed row is stored under
    // `fansly:rest` and captured rows are never deleted, so the ledger holds
    // at least the lifetime total — or a hole outside this window needs a
    // backfill (metric; alert 4 `transactions_ledger_incomplete` reads this
    // receipt, the row's `proof`, until the next certified round).
    const ledgerRows = await countTransactionsBySource(tx, { platformAccountId: input.pageId, source: "fansly:rest" });
    const receipt = {
      after: next.after,
      walkStartedAt: next.startedAt,
      pages: next.pages,
      fetched: next.fetched,
      total: next.total,
      earlyStopped,
      ledgerRows,
      ...(next.total !== null && ledgerRows < next.total ? { ledgerIncomplete: next.total - ledgerRows } : {}),
    };
    return {
      work: {
        satisfiesRevision: true,
        close: "done",
        closeReason: earlyStopped ? "early_stop" : "end",
        cursor: { cursorTimestamp: next.newestSeenAt, walk: null, restartCount: 0, last: receipt },
        proof: receipt,
      },
      followups: write.followups,
      counters: {
        ...allCounters,
        ...(next.total !== null && ledgerRows < next.total ? { ledger_incomplete: 1 } : {}),
      },
    };
  }

  async function applyBackfill(tx: Database, input: ApplyInput, page: FanslyTransactionsPageContract, cursor: TransactionsCursor): Promise<ApplyResult> {
    const items = page.data;
    const walk: TransactionsWalk = cursor.walk ?? {
      startedAt: input.attempt.admittedAt.toISOString(),
      offset: 0,
      pages: 0,
      fetched: 0,
      grown: 0,
      total: null,
      lastPageIds: [],
      after: null,
      newestSeenAt: null,
      seenDemanded: [],
    };
    const scan = advanceScan(walk, page, limit);
    if ("reason" in scan) return unstable(cursor, walk, scan.reason, input.now, scan.detail, "proof");
    const { next, done } = scan;
    if (items.length === 0 && (!done || (walk.offset === 0 && page.total > 0))) {
      return unstable(cursor, walk, "empty_page_before_done", input.now, { total: page.total, offset: walk.offset }, "proof");
    }
    const write = await writeTransactionsPage(tx, input, key, items);
    if (!done) {
      return {
        work: { satisfiesRevision: false, nextDueAt: input.now, cursor: { ...cursor, walk: next } },
        followups: write.followups,
        counters: write.counters,
      };
    }
    // Cover the initial snapshot and reach the physical end of the current list.
    if (next.fetched !== next.total || next.offset !== page.total) {
      return {
        work: withheldOutcome(cursor, next, "total_mismatch", { total: next.total, fetched: next.fetched }, "proof"),
        followups: write.followups,
        counters: { ...write.counters, walk_withheld: 1 },
      };
    }
    const receipt = { walkStartedAt: next.startedAt, pages: next.pages, fetched: next.fetched, total: next.total };
    return {
      work: {
        satisfiesRevision: true,
        close: "done",
        closeReason: "backfill_complete",
        cursor: { ...cursor, walk: null, restartCount: 0, last: receipt },
        proof: receipt,
      },
      followups: write.followups,
      counters: write.counters,
    };
  }

  return {
    async plan(work, ctx): Promise<StepPlan> {
      const writer = await writerIsFansly(ctx.db, ctx.pageId);
      if (!writer.ok) {
        return { kind: "wait", reason: "dependency", until: new Date(ctx.now.getTime() + TRANSACTIONS_WRONG_WRITER_RECHECK_MS) };
      }
      const cursor = parseTransactionsCursor(work.cursor);
      if (variant === "rescan" && cursor.walk === null && cursor.cursorTimestamp === null &&
        (await countTransactionsBySource(ctx.db, { platformAccountId: ctx.pageId, source: "fansly:rest" })) === 0) {
        // Nothing stored yet: the window has no checkpoint to reach back from.
        const enqueue: DemandSignal[] = [{ resource: "transactions.backfill", demand: { reason: `dependency:${key}` } }];
        return { kind: "wait", reason: "dependency", until: new Date(ctx.now.getTime() + TRANSACTIONS_WRONG_WRITER_RECHECK_MS), enqueue };
      }
      return { kind: "request", request: { spec: "transactions.page", params: { limit, offset: cursor.walk?.offset ?? 0 } } };
    },

    async apply(tx, input: ApplyInput): Promise<ApplyResult> {
      const page = input.parsed as FanslyTransactionsPageContract;
      const cursor = parseTransactionsCursor(input.work.cursor);
      const requestedOffset = count(recordOf(input.request.params).offset);
      const walkOffset = cursor.walk?.offset ?? 0;
      if (requestedOffset !== walkOffset) {
        throw new ApplyQuarantine("transactions_cursor_mismatch", { requestedOffset, walkOffset });
      }
      switch (variant) {
        case "head":
        case "insurance":
          return applyHead(tx, input, page, cursor);
        case "rescan":
          return applyRescan(tx, input, page, cursor);
        case "backfill":
          return applyBackfill(tx, input, page, cursor);
      }
    },
  };
}
