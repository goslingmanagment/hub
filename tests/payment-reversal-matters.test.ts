import { describe, expect, it } from "vitest";

import type { ChargebackReviewCandidateRow, CustomOrderRow } from "@agency_hub_core/db";

import { paidConflictFindings } from "../apps/runtime/src/services/custom-orders/checks.ts";
import { chargebackDecisionFindings, chargebackReviewFindings, chargebackReviewWanted } from "../apps/runtime/src/services/payment-reversal-matters.ts";

// 0454, the owner's matters of chargebacks and refunds: a custom's payment taken back is the order's own matter
// (`custom.paid_conflict`); any other event waits for the owner's look (`chargeback.review`) from $50.00 gross, or
// $40.00 net when the platform names no gross, or whenever its sale paid a custom already closed. Synthetic rows only.

const event = (over: Partial<ChargebackReviewCandidateRow> = {}): ChargebackReviewCandidateRow => ({
  id: 41, pageId: 7, pageLabel: "page-of", platform: "onlyfans", kind: "chargeback", state: "linked", resolveReason: null,
  grossMills: 50_000n, netMills: 40_000n, saleAt: new Date("2026-12-01T10:00:00Z"), reversedAt: new Date("2026-12-03T10:00:00Z"),
  reversedAtBasis: "platform", firstSeenAt: new Date("2026-12-03T10:05:00Z"), fanRef: "700100",
  customOrderId: null, customOrderState: null, customPaidConflict: false, ...over,
});

describe("chargeback.review: which events wait for the owner's look", () => {
  it("takes $50.00 gross and more, $40.00 net when no gross is named", () => {
    expect(chargebackReviewWanted(event({ grossMills: 49_999n }))).toBe(false);
    expect(chargebackReviewWanted(event({ grossMills: 50_000n }))).toBe(true);
    expect(chargebackReviewWanted(event({ grossMills: null, netMills: 39_999n }))).toBe(false);
    expect(chargebackReviewWanted(event({ grossMills: null, netMills: 40_000n }))).toBe(true);
    // A named gross under the line is not saved by a big net, and no amount at all is no matter.
    expect(chargebackReviewWanted(event({ grossMills: 10_000n, netMills: 45_000n }))).toBe(false);
    expect(chargebackReviewWanted(event({ grossMills: null, netMills: null }))).toBe(false);
    for (const state of ["linked", "unresolved", "unlinked"] as const) {
      expect(chargebackReviewWanted(event({ state })), state).toBe(true);
    }
  });

  it("takes any amount whose sale paid a custom already closed; a hold bounce only then", () => {
    expect(chargebackReviewWanted(event({ grossMills: 5_000n, customOrderId: 12, customOrderState: "closed" }))).toBe(true);
    expect(chargebackReviewWanted(event({ state: "sale_not_counted", grossMills: 90_000n }))).toBe(false);
    expect(chargebackReviewWanted(event({ state: "sale_not_counted", grossMills: 5_000n, customOrderId: 12, customOrderState: "closed" }))).toBe(true);
    // A cancelled order is no custom of the money: the amount decides.
    expect(chargebackReviewWanted(event({ grossMills: 5_000n, customOrderId: 12, customOrderState: "cancelled" }))).toBe(false);
  });

  it("leaves the event to its order's own matter while the order stands on the money taken back", () => {
    expect(chargebackReviewWanted(event({ grossMills: 90_000n, customOrderId: 12, customOrderState: "given", customPaidConflict: true }))).toBe(false);
  });

  it("opens the owner's money matter under the event's key, linking to Workboard Chargebacks without fanRef PII", () => {
    const [matter] = chargebackReviewFindings([event({ grossMills: 60_000n, netMills: 48_000n })]);
    expect(matter).toMatchObject({
      key: "chargeback.review:41", kind: "chargeback.review", source: "server", owner: { role: "owner" }, money: true, pageIds: [7],
      object: { type: "payment_reversal", id: "41" }, link: "/workboard/waiting#chargebacks",
    });
    expect(matter!.title).toBe("Проверьте чарджбэк $60.00: page-of");
    expect(matter!.evidence).toMatchObject({ eventId: 41, needsDecision: false, grossMills: 60_000, netMills: 48_000, state: "linked", since: "2026-12-03T10:05:00.000Z" });
    expect("fanRef" in matter!.evidence).toBe(false);
    const [refund] = chargebackReviewFindings([event({ kind: "refund", platform: "fansly", grossMills: null, netMills: 40_000n, fanRef: null, state: "unlinked" })]);
    expect(refund!.title).toBe("Проверьте возврат $40.00 на руки: page-of");
    expect(refund!.link).toBe("/workboard/waiting#chargebacks");
    const [custom] = chargebackReviewFindings([event({ grossMills: 5_000n, customOrderId: 12, customOrderState: "closed" })]);
    expect(custom!.title).toBe("Проверьте чарджбэк по закрытому кастому K-12 ($5.00): page-of");
    expect(custom!.evidence).toMatchObject({ customCode: "K-12", customState: "closed", needsDecision: false });
  });

  it("opens needsDecision matters for in-scope pending events regardless of $50 threshold or isHistorical", () => {
    const [matter] = chargebackDecisionFindings([{
      event: {
        id: 55, pageId: 7, pageLabel: "page-of", modelSlug: "mia", modelName: "Mia", platform: "fansly", kind: "refund",
        state: "linked", isHistorical: true, transactionId: 9001, saleTransactionRef: "t9001", saleKind: "message_purchase",
        saleOccurredAt: new Date("2026-12-02T10:00:00Z"), saleGrossMills: 15_000, saleNetMills: 12_000,
        grossMills: 15_000n, netMills: 12_000n, reversedAt: new Date("2026-12-03T10:00:00Z"), reversedAtBasis: "day_bucket",
        firstSeenAt: new Date("2026-12-03T12:00:00Z"), acknowledgedAt: null, fanId: 1, fanRef: "999", fanName: "Demo", fanUsername: "demo",
        customOrderId: null, customOrderState: null,
      },
      targets: [{
        target: "person", personId: 1, personCode: "alex", personName: "Alex", personDeparted: false,
        reportDate: "2026-12-02", shiftId: 10, shiftComment: null, countedBaseMills: 12_000, departedShareMills: 0, maxBaseMills: 12_000,
      }],
      allDeductions: [],
      activeDeductions: [],
      pending: true,
      pendingTargets: [{
        target: "person", personId: 1, personCode: "alex", personName: "Alex", personDeparted: false,
        reportDate: "2026-12-02", shiftId: 10, shiftComment: null, countedBaseMills: 12_000, departedShareMills: 0, maxBaseMills: 12_000,
      }],
      inScope: true,
      absorbedByDeduction: new Map(),
    }]);
    expect(matter).toMatchObject({
      key: "chargeback.review:55",
      kind: "chargeback.review",
      link: "/workboard/waiting#chargebacks",
      evidence: { eventId: 55, transactionId: 9001, needsDecision: true, targetsCount: 1 },
    });
    expect("fanRef" in matter!.evidence).toBe(false);
  });
});

const order = (over: Partial<CustomOrderRow> = {}) => ({
  id: 12, pageId: 7, pageLabel: "page-of", state: "at_model", paymentReversed: true, paidWord: null,
  paidGrossMills: 60_000, paidNetMills: 48_000, payments: 1, ...over,
}) as CustomOrderRow;

describe("custom.paid_conflict: a custom's payment taken back", () => {
  it("is the owner's money matter for an open order and a given one, whatever the amount", () => {
    const found = paidConflictFindings({ orders: [order(), order({ id: 13, state: "given", paidGrossMills: 1_000 })] });
    expect(found.map((one) => [one.key, one.owner, one.money, one.link])).toEqual([
      ["custom.paid_conflict:K-12", { role: "owner" }, true, "/workboard/customs/K-12"],
      ["custom.paid_conflict:K-13", { role: "owner" }, true, "/workboard/customs/K-13"],
    ]);
  });

  it("is none once settled: closed, cancelled, the owner's word, nothing taken back; never a test page's", () => {
    const settled = [
      order({ state: "closed" }), order({ id: 14, state: "cancelled" }), order({ id: 15, paidWord: { kind: "gift" } }),
      order({ id: 16, paymentReversed: false }),
    ];
    expect(paidConflictFindings({ orders: settled })).toEqual([]);
    expect(paidConflictFindings({ orders: [order({ pageId: 99 })], testPageIds: new Set([99]) })).toEqual([]);
    // An order read twice (open and given lists) is one matter.
    expect(paidConflictFindings({ orders: [order(), order()] })).toHaveLength(1);
  });
});
