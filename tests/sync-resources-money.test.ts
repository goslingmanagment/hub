import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FanslyEarningsTransaction } from "@agency_hub_core/fansly";

import {
  buildTopSpendersBootstrapWindows,
  findTransactionPageOverlap,
  inWindowItemsAfterOlder,
  mapFanslyTransactionItem,
  partitionTopSpenderItems,
  resolveFanslyCommissionRate,
  splitTopSpendersWindow,
} from "../apps/runtime/src/sync/fansly/lib/money-rules.ts";
import { fanslyPurchaseHistoryTargetOfTransaction } from "../apps/runtime/src/sync/fansly/lib/purchase-history.ts";
import {
  fanEarningsRequest,
  fanEarningsSubjectOfRequest,
} from "../apps/runtime/src/sync/fansly/resources/fan-earnings.ts";
import {
  parsePurchaseTargetSubject,
  purchaseTargetFollowups,
  purchaseTargetsOfTransactions,
  purchaseTargetSubject,
} from "../apps/runtime/src/sync/fansly/resources/purchases.ts";
import {
  headWalkDecision,
  parseTransactionsCursor,
  rescanLowerBound,
  TRANSACTIONS_HEAD_ESCALATE_OFFSET,
  TRANSACTIONS_LOOKBACK_MS,
  TRANSACTIONS_RESCAN_CAP_MS,
  transactionsModule,
  transactionsPageShift,
} from "../apps/runtime/src/sync/fansly/resources/transactions.ts";

// The pure parts of the money resources (design §5.6–§5.10): the ledger row a
// served transaction becomes (shared with the legacy lane), the walk rules of
// the transactions variants, the purchase targets a ledger page names, the
// earnings subject a request reads, and the top-spender windows.

const NOW = new Date("2026-10-02T12:00:00Z");
const DAY = 86_400_000;

function item(overrides: Partial<FanslyEarningsTransaction> = {}): FanslyEarningsTransaction {
  return {
    walletId: "wallet-1",
    transactionId: "tx-1",
    accountId: "300000000000000001",
    correlationId: null,
    correlationAccountId: "500000000000000001",
    type: 7001,
    destination: 1,
    amount: 10_000,
    destinationTax: 2_000,
    destinationAmount: 8_000,
    newBalance: null,
    newBalance64: 100_000,
    createdAt: NOW.getTime() - DAY,
    updatedAt: null,
    status: 2,
    senderId: "500000000000000001",
    receiverId: "300000000000000001",
    ...overrides,
  };
}

describe("a served transaction as its ledger row", () => {
  it("keeps a stated gross and net in mills", () => {
    const { row, commissionFellBack } = mapFanslyTransactionItem(item(), 0.3);
    expect(commissionFellBack).toBe(false);
    expect(row).toMatchObject({
      transactionId: "tx-1",
      grossAmountMills: 10_000n,
      creatorNetAmountMills: 8_000n,
      sourceDestinationAmountMills: 8_000n,
      newBalanceMills: 100_000n,
      rawType: 7001,
      canonicalType: "tip",
      transactionState: "posted",
      rawStatus: 2,
      rawDestinationTax: 2_000,
    });
    expect(row.occurredAt).toEqual(new Date(NOW.getTime() - DAY));
    expect(row.sourceUpdatedAt).toBeNull();
  });

  it("derives the gross of a net-only row from the stated commission, else the page's", () => {
    const stated = mapFanslyTransactionItem(item({ amount: 8_000, destinationAmount: 8_000, destinationTax: 2_000 }), 0.5);
    expect(stated.row.grossAmountMills).toBe(10_000n);
    expect(stated.commissionFellBack).toBe(false);

    const fallback = mapFanslyTransactionItem(item({ amount: 8_000, destinationAmount: 8_000, destinationTax: null }), 0.2);
    expect(fallback.row.grossAmountMills).toBe(10_000n);
    expect(fallback.commissionFellBack).toBe(true);
    // A gross the provider stated never counts as a fallback.
    expect(mapFanslyTransactionItem(item({ destinationTax: null }), 0.2).commissionFellBack).toBe(false);
  });

  it("refuses an out-of-range commission", () => {
    expect(resolveFanslyCommissionRate(2_000, 0.3)).toEqual({ commissionRate: 0.2, fellBack: false });
    expect(resolveFanslyCommissionRate(10_001, 0.3)).toEqual({ commissionRate: 0.3, fellBack: true });
    expect(resolveFanslyCommissionRate(-1, 0.3)).toEqual({ commissionRate: 0.3, fellBack: true });
    expect(resolveFanslyCommissionRate(12.5, 0.3)).toEqual({ commissionRate: 0.3, fellBack: true });
  });
});

describe("offset pages of the ledger", () => {
  it.each([
    { previous: ["a", "b", "c"], page: ["c", "d", "e"], shift: 1 },
    { previous: ["a", "b", "c"], page: ["b", "c", "d"], shift: 2 },
    { previous: ["a", "b"], page: ["a", "b", "c"], shift: 2 },
    { previous: [], page: ["a"], shift: 0 },
    { previous: ["a"], page: [], shift: 0 },
    { previous: ["a", "b"], page: ["a", "b"], shift: 0 },
    { previous: ["a", "b"], page: ["b"], shift: 0 },
    { previous: ["a", "b"], page: ["b", "c", "d", "e"], shift: 0 },
    { previous: ["a", "b"], page: ["a", "c"], shift: 0 },
    { previous: ["a", "b"], page: ["c", "b"], shift: 0 },
    { previous: ["a", "b"], page: ["b", "c", "a"], shift: 0 },
    { previous: ["a", "b"], page: ["b", "a", "c"], shift: 0 },
    { previous: ["a", "a", "b"], page: ["b", "c"], shift: 0 },
    { previous: ["a", "b"], page: ["b", "c", "c"], shift: 0 },
  ])("recognizes only an ordered boundary with progress from $previous to $page", ({ previous, page, shift }) => {
    expect(transactionsPageShift(previous, page, 3)).toBe(shift);
  });

  it("name the rows served on two pages", () => {
    expect(findTransactionPageOverlap(undefined, [item()])).toEqual([]);
    expect(findTransactionPageOverlap(["tx-0", "tx-1"], [item(), item({ transactionId: "tx-2" })])).toEqual(["tx-1"]);
  });

  it("name the in-window rows listed after an older one", () => {
    const after = new Date(NOW.getTime() - 2 * DAY);
    const rows = [
      item({ transactionId: "a", createdAt: NOW.getTime() - DAY }),
      item({ transactionId: "b", createdAt: NOW.getTime() - 3 * DAY }),
      item({ transactionId: "c", createdAt: NOW.getTime() - DAY }),
    ];
    expect(inWindowItemsAfterOlder(rows, after).map((row) => row.transactionId)).toEqual(["c"]);
  });
});

describe("transactions walks", () => {
  it("the rescan reaches back 7 days from the checkpoint, or to an older pending row, never past 30 days", () => {
    const cursor = new Date(NOW.getTime() - DAY);
    expect(rescanLowerBound({ cursorTimestamp: cursor, oldestPendingAt: null, now: NOW })).toEqual({
      after: new Date(cursor.getTime() - TRANSACTIONS_LOOKBACK_MS),
      clamped: false,
    });
    const pending = new Date(NOW.getTime() - 20 * DAY);
    expect(rescanLowerBound({ cursorTimestamp: cursor, oldestPendingAt: pending, now: NOW }).after).toEqual(pending);
    const ancient = new Date(NOW.getTime() - 90 * DAY);
    expect(rescanLowerBound({ cursorTimestamp: cursor, oldestPendingAt: ancient, now: NOW })).toEqual({
      after: new Date(NOW.getTime() - TRANSACTIONS_RESCAN_CAP_MS),
      clamped: true,
    });
    // A checkpoint older than the cap: the bound stays just above it, so the
    // page holding the checkpoint row still stops the walk.
    const stale = new Date(NOW.getTime() - 40 * DAY);
    expect(rescanLowerBound({ cursorTimestamp: stale, oldestPendingAt: null, now: NOW }).after).toEqual(new Date(stale.getTime() + 1));
    expect(rescanLowerBound({ cursorTimestamp: null, oldestPendingAt: null, now: NOW }).after).toBeNull();
  });

  it("the head stops on a known unchanged row only once every demanded id was served", () => {
    const base = { offset: 0, itemCount: 20, total: 500, demanded: [] as string[], demandOverflow: false, seenDemanded: [] as string[] };
    expect(headWalkDecision({ ...base, knownUnchanged: true }).stop).toBe("known_item");
    expect(headWalkDecision({ ...base, knownUnchanged: true, demanded: ["tx-9"] })).toEqual({ stop: null, unseen: ["tx-9"] });
    expect(headWalkDecision({ ...base, knownUnchanged: true, demanded: ["tx-9"], seenDemanded: ["tx-9"] }).stop).toBe("known_item");
    // Demand that overflowed its id list never proves the walk reached it.
    expect(headWalkDecision({ ...base, knownUnchanged: true, demandOverflow: true }).stop).toBeNull();
  });

  it("the head ends with the list, or escalates at offset 200", () => {
    const base = { total: 500, knownUnchanged: false, demanded: [] as string[], demandOverflow: false, seenDemanded: [] as string[] };
    expect(headWalkDecision({ ...base, offset: 40, itemCount: 7 }).stop).toBe("end");
    expect(headWalkDecision({ ...base, offset: 0, itemCount: 20, total: 20 }).stop).toBe("end");
    expect(headWalkDecision({ ...base, offset: TRANSACTIONS_HEAD_ESCALATE_OFFSET - 40, itemCount: 20 }).stop).toBeNull();
    expect(headWalkDecision({ ...base, offset: TRANSACTIONS_HEAD_ESCALATE_OFFSET - 20, itemCount: 20 }).stop).toBe("escalated");
  });

  it("a cursor survives whatever its row holds", () => {
    expect(parseTransactionsCursor(null)).toEqual({ cursorTimestamp: null, walk: null, restartCount: 0, last: null });
    expect(parseTransactionsCursor({ cursorTimestamp: "nope", walk: { offset: -1 }, restartCount: "2", shadow: { steps: 3, done: 1 } }))
      .toEqual({ cursorTimestamp: null, walk: null, restartCount: 0, last: null });
    const walk = { startedAt: NOW.toISOString(), offset: 40, pages: 2, fetched: 40, total: 99, lastPageIds: ["a", 1], after: null, newestSeenAt: null, seenDemanded: [] };
    expect(parseTransactionsCursor({ walk, restartCount: 1 }).walk).toMatchObject({ offset: 40, total: 99, grown: 0, lastPageIds: ["a"] });
  });
});

// Exercise the real plan, apply and row mapping, substituting only the database.
const writes = vi.hoisted(() => new Map<string, number>());
vi.mock("@agency_hub_core/db", async (original) => ({
  ...await original<Record<string, unknown>>(),
  getPageTransactionsWriterInfo: async () => ({ transactionsWriter: "fansly" }),
  getOldestPendingTransactionAt: async () => null,
  countTransactionsBySource: async () => writes.size,
  upsertFanslyTransactionWithEarningsDirty: async (_db: unknown, row: { transactionId: string; rawStatus: number }) => {
    writes.set(row.transactionId, row.rawStatus);
  },
  rebuildSpenderProjections: async () => undefined,
  rebuildRevenueRollups: async () => undefined,
}));

describe.each(["rescan", "backfill"] as const)("transactions.%s snapshot coverage", (variant) => {
  const resource = transactionsModule(variant);
  const db = { execute: async () => ({ rows: [] }) } as never;
  const initial = { cursorTimestamp: new Date(NOW.getTime() - 2 * DAY).toISOString() };
  const rows = Array.from({ length: 250 }, (_, i) => item({
    transactionId: "tx-" + i, correlationAccountId: null, createdAt: NOW.getTime() - i * 60_000,
  }));
  beforeEach(() => { writes.clear(); });

  async function step(cursor: unknown, offset: number, total: number, data: FanslyEarningsTransaction[]) {
    const work = { cursor } as never;
    const plan = await resource.plan(work, { db, now: NOW, pageId: 1 } as never);
    expect(plan).toMatchObject({ kind: "request", request: { params: { offset, limit: 100 } } });
    if (plan.kind !== "request") throw new Error("expected a transactions page");
    return resource.apply(db, {
      pageId: 1, now: NOW, work, request: plan.request, attempt: { admittedAt: NOW },
      observation: { id: offset + 1, receivedAt: NOW }, parsed: { total, data },
    } as never);
  }

  it.each([
    { total: 150, growth: [0] },
    { total: 150, growth: [1] },
    { total: 200, growth: [2, 0] },
    { total: 250, growth: [1, 1] },
  ])("covers the original $total rows through growth $growth and upserts changed boundary rows", async ({ total, growth }) => {
    const original = rows.slice(0, total);
    const listing = [...original];
    let result = await step(initial, 0, total, listing.slice(0, 100));
    const cursor = parseTransactionsCursor(result.work.cursor);
    // The first page may have been stored before the cursor gained a growth counter.
    const legacy = { ...cursor, walk: { ...cursor.walk, grown: undefined } };
    for (const [index, added] of growth.entries()) {
      const offset = (index + 1) * 100;
      for (let i = 0; i < added; i++) listing.unshift(item({ transactionId: "new-" + listing.length }));
      const page = listing.slice(offset, offset + 100);
      if (added > 0) page[0] = { ...page[0]!, status: 1, createdAt: NOW.getTime() + DAY };
      result = await step(index === 0 ? legacy : result.work.cursor, offset, listing.length, page);
      if (added > 0) expect(writes.get(page[0]!.transactionId)).toBe(1);
      if (index + 1 < growth.length) {
        expect(result.work.cursor).toMatchObject({ walk: {
          total, offset: offset + 100, fetched: offset + 100 - added, grown: added,
          lastPageIds: page.map((row) => row.transactionId), newestSeenAt: NOW.toISOString(),
        } });
      }
    }
    expect([...writes.keys()]).toEqual(original.map((row) => row.transactionId));
    expect(result.work.closeReason).toBe(variant === "rescan" ? "end" : "backfill_complete");
    expect(result.work.proof).toMatchObject({ total, fetched: total, pages: growth.length + 1 });
    if (variant === "rescan") {
      expect(result.work.cursor).toMatchObject({ cursorTimestamp: NOW.toISOString() });
      expect(result.work.proof).toMatchObject({ ledgerRows: total, earlyStopped: false });
      expect(result.work.proof).not.toHaveProperty("ledgerIncomplete");
    }
  });

  it("restarts before writing a changed total without an exact shift or an overlap without growth", async () => {
    const first = await step(initial, 0, 150, rows.slice(0, 100));
    const cursor = first.work.cursor;
    const late = await step(cursor, 100, 151, [item({ transactionId: "tx-late" })]);
    expect(late.work).toMatchObject({ cursor: { walk: null, restartCount: 1 }, result: { restartReason: "total_changed" } });
    const mismatch = await step(cursor, 100, 152, rows.slice(99, 150));
    expect(mismatch.work.result).toMatchObject({ restartReason: "total_changed" });
    const incomplete = { walk: { ...parseTransactionsCursor(cursor).walk, fetched: undefined } };
    const unproven = await step(incomplete, 100, 151, rows.slice(99, 150));
    expect(unproven.work.result).toMatchObject({ restartReason: "total_changed" });
    const overlap = await step(cursor, 100, 150, rows.slice(99, 149));
    expect(overlap.work.result).toMatchObject({ restartReason: "offset_overlap" });
    expect(writes.size).toBe(100);
  });

  it("rejects shrinkage after growth and withholds an incomplete last page", async () => {
    const first = await step(initial, 0, 250, rows.slice(0, 100));
    const second = await step(first.work.cursor, 100, 252, rows.slice(98, 198));
    const shrink = await step(second.work.cursor, 200, 251, rows.slice(198));
    expect(shrink.work.result).toMatchObject({ restartReason: "total_changed", previousTotal: 252 });
    const lastAttempt = { ...parseTransactionsCursor(second.work.cursor), restartCount: 2 };
    const withheld = await step(lastAttempt, 200, 251, rows.slice(198));
    expect(withheld.work.closeReason).toBe("walk_withheld");
    if (variant === "rescan") expect(withheld.work.proof).toBeUndefined();
    else expect(withheld.work.proof).toMatchObject({ withheld: "total_changed", total: 250, previousTotal: 252, observedTotal: 251 });
    expect(writes.size).toBe(198);
    const short = await step(lastAttempt, 200, 252, rows.slice(198, 249));
    expect(short.work.closeReason).toBe("walk_withheld");
    expect(variant === "rescan" ? short.work.result : short.work.proof).toMatchObject({ withheld: "total_mismatch", fetched: 249, total: 250 });
    if (variant === "rescan") expect(short.work.proof).toBeUndefined();
  });

  it("only stops a rescan early, and only for fresh rows below the window", async () => {
    const first = await step(initial, 0, 400, rows.slice(0, 100));
    const old = { ...rows[99]!, createdAt: NOW.getTime() - 15 * DAY };
    const second = await step(first.work.cursor, 100, 401, [old, ...rows.slice(100, 199)]);
    expect(second.work).toMatchObject({ satisfiesRevision: false, cursor: { walk: { offset: 200, fetched: 199 } } });
    expect(second.counters).not.toHaveProperty("listing_unordered");
    const older = Array.from({ length: 100 }, (_, i) => ({ ...old, transactionId: "old-" + i }));
    const third = await step(second.work.cursor, 200, 401, older);
    if (variant === "rescan") {
      expect(third.work).toMatchObject({ closeReason: "early_stop", proof: { total: 400, fetched: 299, earlyStopped: true } });
    } else {
      expect(third.work).toMatchObject({ satisfiesRevision: false, cursor: { walk: { offset: 300, fetched: 299 } } });
    }
  });
});

describe("purchase targets", () => {
  it("are the NEW PPV rows' content ids: 2010/2110 media, 2016/2116 bundle", () => {
    expect(purchaseTargetsOfTransactions([
      { rawType: 2110, correlationId: "880000000000000002" },
      { rawType: "2016", correlationId: "770000000000000001" },
      { rawType: 2010, correlationId: "880000000000000002" },
      { rawType: 7001, correlationId: "990000000000000001" },
      { rawType: 2116, correlationId: null },
    ])).toEqual({
      targets: [{ kind: "bundle", id: "770000000000000001" }, { kind: "media", id: "880000000000000002" }],
      conflicts: [],
    });
  });

  it("are named one per money fact, the content id trimmed", () => {
    expect(fanslyPurchaseHistoryTargetOfTransaction({ rawType: "2110", correlationId: " 880000000000000002 " }))
      .toEqual({ kind: "single", contentId: "880000000000000002" });
    expect(fanslyPurchaseHistoryTargetOfTransaction({ rawType: 2016, correlationId: "770000000000000001" }))
      .toEqual({ kind: "bundle", contentId: "770000000000000001" });
    for (const row of [
      { rawType: 7001, correlationId: "990000000000000001" },
      { rawType: 2010, correlationId: null },
      { rawType: 2116, correlationId: "  " },
    ]) {
      expect(fanslyPurchaseHistoryTargetOfTransaction(row), JSON.stringify(row)).toBeNull();
    }
  });

  it("leave out a content id seen as both kinds instead of guessing", () => {
    expect(purchaseTargetsOfTransactions([
      { rawType: 2010, correlationId: "880000000000000003" },
      { rawType: 2016, correlationId: "880000000000000003" },
      { rawType: 2010, correlationId: "880000000000000004" },
    ])).toEqual({ targets: [{ kind: "media", id: "880000000000000004" }], conflicts: ["880000000000000003"] });
  });

  it("are one work row each, named by their subject", () => {
    const target = { kind: "bundle" as const, id: "770000000000000001" };
    expect(purchaseTargetSubject(target)).toBe("bundle:770000000000000001");
    expect(parsePurchaseTargetSubject("bundle:770000000000000001")).toEqual(target);
    for (const bad of ["", "media:", "single:1", "media:12a", ":1"]) expect(parsePurchaseTargetSubject(bad), bad).toBeNull();
    expect(purchaseTargetFollowups([target], "transactions.head")).toEqual([{
      resource: "purchases.targets",
      subject: "bundle:770000000000000001",
      params: { target },
      demand: { reason: "transactions.head" },
    }]);
  });
});

describe("fan earnings subjects", () => {
  it("one endpoint for one fan per request, the whole history up to now", () => {
    const lifetime = fanEarningsRequest({ fanRef: "500000000000000007", window: "lifetime" }, NOW);
    expect(lifetime).toEqual({
      spec: "earnings.stats_accounts",
      params: { correlationAccountId: "500000000000000007", afterMs: 0, beforeMs: NOW.getTime() },
    });
    expect(fanEarningsSubjectOfRequest(lifetime)).toEqual({ fanRef: "500000000000000007", window: "lifetime" });
    const monthly = fanEarningsRequest({ fanRef: "500000000000000007", window: "monthly" }, NOW);
    expect(monthly.spec).toBe("earnings.monthly_accounts");
    expect(fanEarningsSubjectOfRequest(monthly)).toEqual({ fanRef: "500000000000000007", window: "monthly" });
    expect(fanEarningsSubjectOfRequest({ spec: "earnings.accounts", params: { afterMs: 0, beforeMs: NOW.getTime() } })).toBeNull();
    expect(fanEarningsSubjectOfRequest({ spec: "earnings.stats_accounts", params: {} })).toBeNull();
  });
});

describe("top spenders", () => {
  it("bootstrap windows are UTC months from the account's creation to now", () => {
    const windows = buildTopSpendersBootstrapWindows(new Date("2026-08-15T00:00:00Z"), NOW);
    expect(windows.map((window) => [window.monthKey, window.startedAt, window.endedAt])).toEqual([
      ["2026-08", "2026-08-15T00:00:00.000Z", "2026-09-01T00:00:00.000Z"],
      ["2026-09", "2026-09-01T00:00:00.000Z", "2026-10-01T00:00:00.000Z"],
      ["2026-10", "2026-10-01T00:00:00.000Z", NOW.toISOString()],
    ]);
  });

  it("a capped window splits month → weeks → days, and a day no further", () => {
    const [month] = buildTopSpendersBootstrapWindows(new Date("2026-09-01T00:00:00Z"), new Date("2026-10-01T00:00:00Z"));
    const weeks = splitTopSpendersWindow(month!)!;
    expect(weeks.map((week) => week.kind)).toEqual(["week", "week", "week", "week", "week"]);
    expect(weeks.at(-1)!.endedAt).toBe("2026-10-01T00:00:00.000Z");
    const days = splitTopSpendersWindow(weeks[0]!)!;
    expect(days).toHaveLength(7);
    expect(splitTopSpendersWindow(days[0]!)).toBeNull();
  });

  it("a row names its spender by correlation account, else by account", () => {
    const partition = partitionTopSpenderItems([
      { totalGross: 1_000, totalNet: 800, correlationAccountId: "500000000000000001", accountId: "300000000000000001" },
      { totalGross: 500, totalNet: 400, correlationAccountId: "", accountId: "600000000000000001" },
      { totalGross: 100, totalNet: 80, correlationAccountId: null, accountId: null },
    ]);
    expect(partition.valid.map((row) => row.sourceIdentityKey)).toEqual(["fan:500000000000000001", "account:600000000000000001"]);
    expect(partition.skippedCount).toBe(1);
    expect(partition.skippedExamples).toEqual([{ accountId: null, correlationAccountId: null }]);
  });
});
