// FEAT-004, Fansly's refunds lane (pure parts): a day bucket's plan never divides a sum of refunds by their count
// and never stands two events for one refund; the event key names its bucket; the owner's alert names one to three
// local sales of the same net as hints with the command that links each; a statistics day is a real date that may
// carry money once linked, unlike the day Hub first saw an event. Synthetic sums and ids only.

import { describe, expect, it } from "vitest";

import { isFanslyRefundTransactionType, mapFanslyTransactionType } from "@agency_hub_core/fansly";

import {
  fanslyRefundBucketOfEventKey,
  fanslyRefundEventKey,
  planFanslyRefundBucket,
} from "../apps/runtime/src/services/fansly-refunds.ts";
import { candidateSaleLines, renderPaymentReversalAlert } from "../apps/runtime/src/services/payment-reversal-alerts.ts";
import { decideReversalState, REVERSALS_LIVE_FROM } from "../apps/runtime/src/services/payment-reversals.ts";

const event = (over: Partial<{ id: number; state: string; refunds: number; netMills: bigint | null }> = {}) => ({
  id: 1, eventKey: "fansly:2026-06-12:6101:1", state: "unlinked", refunds: 1, netMills: 24_993n, ...over,
});

describe("a Fansly refund day's plan", () => {
  it("makes one event of the day's refunds, its whole net, and resolves nothing", () => {
    expect(planFanslyRefundBucket({ refunds: 1, refundedNetMills: 24_993n, events: [] })).toEqual({
      expectedRefunds: 1, expectedRefundedNetMills: 24_993n, resolvedRefunds: 0, resolvedNetMills: 0n, status: "unresolved",
      create: { seq: 1, refunds: 1, netMills: 24_993n }, adjust: null,
    });
  });

  it("keeps several refunds of a day as one event with their sum, never a net divided by the count", () => {
    expect(planFanslyRefundBucket({ refunds: 3, refundedNetMills: 10_000n, events: [] }).create).toEqual({ seq: 1, refunds: 3, netMills: 10_000n });
  });

  it("is quiet once the day's refunds stand as events, and resolved when linked ones cover them", () => {
    expect(planFanslyRefundBucket({ refunds: 1, refundedNetMills: 24_993n, events: [event()] })).toMatchObject({ create: null, adjust: null, status: "unresolved" });
    expect(planFanslyRefundBucket({ refunds: 1, refundedNetMills: 24_993n, events: [event({ state: "linked" })] }))
      .toMatchObject({ create: null, status: "resolved", resolvedRefunds: 1, resolvedNetMills: 24_993n });
  });

  it("makes the rest of a day an event of its own when the owner linked one of several, or a refund came later", () => {
    const linkedOne = [event({ state: "linked", refunds: 1, netMills: 4_000n })];
    expect(planFanslyRefundBucket({ refunds: 3, refundedNetMills: 10_000n, events: linkedOne }).create).toEqual({ seq: 2, refunds: 2, netMills: 6_000n });
    expect(planFanslyRefundBucket({ refunds: 2, refundedNetMills: 30_000n, events: [event()] }).create).toEqual({ seq: 2, refunds: 1, netMills: 5_007n });
  });

  it("does not raise a dismissed refund again, and lets a merged event stand for none", () => {
    expect(planFanslyRefundBucket({ refunds: 1, refundedNetMills: 24_993n, events: [event({ state: "voided" })] }).create).toBeNull();
    expect(planFanslyRefundBucket({ refunds: 1, refundedNetMills: 24_993n, events: [event({ state: "merged" })] }).create)
      .toEqual({ seq: 2, refunds: 1, netMills: 24_993n });
  });

  it("moves the open event's net when the statistics correct the day's sum, never a linked one", () => {
    expect(planFanslyRefundBucket({ refunds: 1, refundedNetMills: 25_000n, events: [event()] }).adjust).toEqual({ eventId: 1, refunds: 1, netMills: 25_000n });
    expect(planFanslyRefundBucket({ refunds: 1, refundedNetMills: 25_000n, events: [event({ state: "linked" })] }).adjust).toBeNull();
  });

  it("reads a day that names refunded money without a count as one refund, and a day gone to zero as resolved", () => {
    expect(planFanslyRefundBucket({ refunds: 0, refundedNetMills: 700n, events: [] }).create).toEqual({ seq: 1, refunds: 1, netMills: 700n });
    expect(planFanslyRefundBucket({ refunds: 0, refundedNetMills: 0n, events: [] })).toMatchObject({ create: null, status: "resolved" });
  });
});

describe("a Fansly refund's event key", () => {
  it("names its bucket's day, product type and seq", () => {
    const key = fanslyRefundEventKey(new Date("2026-06-12T00:00:00.000Z"), "6101", 2);
    expect(key).toBe("fansly:2026-06-12:6101:2");
    expect(fanslyRefundBucketOfEventKey(key)).toEqual({ bucketStart: new Date("2026-06-12T00:00:00.000Z"), productType: "6101" });
    expect(fanslyRefundBucketOfEventKey("of:12345")).toBeNull();
    expect(fanslyRefundBucketOfEventKey("sale:9")).toBeNull();
  });
});

describe("the reversal writer's state of a statistics day", () => {
  const sale = {
    id: 1, transactionId: "910000000000000001", source: "fansly:rest", canonicalType: "subscription", fanId: 5,
    grossAmountMills: 31_241n, creatorNetAmountMills: 24_993n, occurredAt: new Date(REVERSALS_LIVE_FROM.getTime() - 90 * 86_400_000),
    isActive: true, inactiveReason: null, settledState: "posted",
  };
  const base = { notCountedState: "unlinked" as const, resolveReason: "fan_not_disclosed" as const, saleAt: null };

  it("lets history dated by the statistics' day carry money once tied to a sale, never history dated when Hub first saw it", () => {
    expect(decideReversalState({ ...base, isHistorical: true, reversedAtBasis: "day_bucket", original: sale })).toEqual({ state: "linked", resolveReason: null });
    expect(decideReversalState({ ...base, isHistorical: true, reversedAtBasis: "first_seen", original: sale }))
      .toEqual({ state: "unresolved", resolveReason: "missing_platform_date" });
  });

  it("keeps a day without a sale unlinked: Fansly named no fan", () => {
    expect(decideReversalState({ ...base, isHistorical: true, reversedAtBasis: "day_bucket", original: null }))
      .toEqual({ state: "unlinked", resolveReason: "fan_not_disclosed" });
  });
});

describe("a Fansly refund's alert", () => {
  const hint = (n: number) => ({
    rowId: n, transactionId: `91000000000000000${n}`, occurredAt: "2026-06-03T15:20:00.000Z", kind: "subscription",
    grossMills: "31241", netMills: "24993", fanRef: `90010020030040050${n}`, fanUsername: n === 1 ? "synthetic_fan" : null,
  });
  const alert = {
    id: 42, kind: "refund" as const, platform: "fansly", pageLabel: "demo-fansly", state: "unlinked" as const,
    resolveReason: "fan_not_disclosed", grossMills: null, netMills: 24_993n, saleAt: null,
    reversedAt: new Date("2026-06-12T00:00:00.000Z"), reversedAtBasis: "day_bucket" as const, firstSeenAt: new Date("2026-12-05T10:00:00.000Z"),
    fanPlatformUserId: null, fanUsername: null, saleKind: null, metadata: { candidateSales: [hint(1)] } as Record<string, unknown>,
  };

  it("names one to three local sales of the same net, each with its link command, as hints", () => {
    const text = renderPaymentReversalAlert(alert, { customOrderId: null });
    expect(text).toContain("Возврат · demo-fansly · Fansly");
    expect(text).toContain("на руки $24.99");
    expect(text).toContain("Возврат: 12.06.2026 (день по статистике площадки, UTC)");
    expect(text).toContain("фан или продажа не раскрыты площадкой");
    expect(text).toContain("Похоже на продажу (та же сумма на руки, не наверняка):");
    expect(text).toContain("подписка · @synthetic_fan: reversals link --id 42 --sale 910000000000000001 --reason \"сверил в Fansly\"");

    const three = candidateSaleLines({ ...alert, metadata: { candidateSales: [hint(1), hint(2), hint(3)] } });
    expect(three).toHaveLength(4);
    expect(three.filter((line) => line.includes("reversals link --id 42 --sale"))).toHaveLength(3);
  });

  it("only counts more than three, and says nothing of hints once the event is linked or has none", () => {
    const many = candidateSaleLines({ ...alert, metadata: { candidateSales: [hint(1), hint(2), hint(3), hint(4)] } });
    expect(many).toHaveLength(1);
    expect(many[0]).toContain("Продаж с той же суммой на руки за 180 дней: 4");
    expect(candidateSaleLines({ ...alert, state: "linked" })).toEqual([]);
    expect(candidateSaleLines({ ...alert, metadata: {} })).toEqual([]);
    expect(candidateSaleLines({ ...alert, metadata: { candidateSales: [{ transactionId: 5 }] } })).toEqual([]);
  });
});

describe("a refund's debit in Fansly's wallet", () => {
  it("is told apart from earnings (it is never written as money)", () => {
    expect(isFanslyRefundTransactionType(6101)).toBe(true);
    expect(isFanslyRefundTransactionType(15001)).toBe(false);
    expect(mapFanslyTransactionType(6101)).toBe("other");
  });
});
