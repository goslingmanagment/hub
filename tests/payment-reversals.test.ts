import { describe, expect, it } from "vitest";

import type { ReversalSaleRow } from "@agency_hub_core/db";

import { clientOnlyfansPollBodySchema, clientOnlyfansPollResponseSchema } from "@agency_hub_core/contracts";

import { deepLedgerMaxPages, deepLedgerStopBefore, deepPassFloor } from "../apps/runtime/src/services/client-onlyfans-poll.ts";
import { feedChargebackCandidates } from "../apps/runtime/src/services/client-onlyfans-feed-money.ts";
import { decideChatspaceTabReminder } from "../apps/runtime/src/services/notification-paging-policy.ts";
import { normalizeChargeback, ofapiPaymentKind } from "../apps/runtime/src/services/ofapi-chargebacks-sync.ts";
import { paymentReversalAlertRetryAt, renderPaymentReversalAlert } from "../apps/runtime/src/services/payment-reversal-alerts.ts";
import { totalChargebacksSummary } from "../apps/runtime/src/services/payment-reversals-cli.ts";
import { decideReversalState, REVERSALS_LIVE_FROM } from "../apps/runtime/src/services/payment-reversals.ts";
import { reversalPageLabels } from "../apps/runtime/src/services/transactions-writer-gate.ts";

// 0454: the pure rules of chargebacks and refunds. Synthetic data only.

const sale = (over: Partial<ReversalSaleRow> = {}): ReversalSaleRow => ({
  id: 1, transactionId: "pay-1", source: "chatspace:ws", canonicalType: "message_purchase", fanId: 5,
  grossAmountMills: 10_000n, creatorNetAmountMills: 8_000n, occurredAt: new Date("2026-12-01T10:00:00Z"),
  isActive: true, inactiveReason: null, settledState: "posted", ...over,
});

describe("the reversal's state", () => {
  const base = { notCountedState: "unresolved" as const, resolveReason: "no_sale_row" as const, isHistorical: false, reversedAtBasis: "first_seen" as const, saleAt: null };

  it("is money only beside a sale that counts", () => {
    expect(decideReversalState({ ...base, original: sale() })).toEqual({ state: "linked", resolveReason: null });
    expect(decideReversalState({ ...base, original: sale({ isActive: false, inactiveReason: "missing_from_sync_window" }) }))
      .toEqual({ state: "unresolved", resolveReason: "no_sale_row" });
    expect(decideReversalState({ ...base, original: sale({ settledState: "pending" }) }).state).toBe("unresolved");
    expect(decideReversalState({ ...base, original: null }).state).toBe("unresolved");
  });

  it("never makes history without the platform's date into money", () => {
    const old = sale({ occurredAt: new Date(REVERSALS_LIVE_FROM.getTime() - 1) });
    expect(decideReversalState({ ...base, isHistorical: true, original: old }))
      .toEqual({ state: "unresolved", resolveReason: "missing_platform_date" });
    // With the platform's own date it links (the ledger keeps history apart by that date).
    expect(decideReversalState({ ...base, isHistorical: true, reversedAtBasis: "platform", original: old }).state).toBe("linked");
    // A live event of an older sale is money of the day it was seen.
    expect(decideReversalState({ ...base, isHistorical: false, original: old }).state).toBe("linked");
    // History of a sale from the cutoff on links too.
    expect(decideReversalState({ ...base, isHistorical: true, original: sale({ occurredAt: REVERSALS_LIVE_FROM }) }).state).toBe("linked");
  });
});

describe("OFAPI's chargeback body", () => {
  const item = (payment: Record<string, unknown>, createdAt: unknown = "2026-12-02T10:00:00+00:00") => ({
    id: 77, createdAt, paymentType: "messages",
    payment: { id: "pay-9", amount: 4.99, net: 3.99, fee: 1, currency: "USD", createdAt: "2026-12-01T10:00:00+00:00", user: { id: 42 }, ...payment },
  });

  it("keeps the chargeback's date and the payment's apart, and never takes one for the other", () => {
    const parsed = normalizeChargeback(item({}));
    expect(parsed).toMatchObject({ status: "ok", row: { itemId: "77", paymentId: "pay-9", grossMills: 4_990n, netMills: 3_990n, fanPlatformUserId: "42" } });
    if (parsed.status !== "ok") throw new Error("parsed");
    expect(parsed.row.chargebackAt?.toISOString()).toBe("2026-12-02T10:00:00.000Z");
    expect(parsed.row.paymentAt?.toISOString()).toBe("2026-12-01T10:00:00.000Z");
    const undated = normalizeChargeback(item({}, null));
    expect(undated.status === "ok" && undated.row.chargebackAt).toBeNull();
  });

  it("refuses a body without its currency or its net", () => {
    expect(normalizeChargeback(item({ currency: undefined }))).toEqual({ status: "skipped", reason: "missing_currency" });
    expect(normalizeChargeback(item({ currency: "EUR" }))).toEqual({ status: "skipped", reason: "unsupported_currency" });
    expect(normalizeChargeback(item({ net: undefined }))).toEqual({ status: "skipped", reason: "missing_net_amount" });
  });

  it("reads the vendor's payment type as a sale's kind", () => {
    expect(["tips", "messages", "posts", "subscribes", "stream", null].map(ofapiPaymentKind))
      .toEqual(["tip", "message_purchase", "post_purchase", "subscription", "stream_tip", "other"]);
  });
});

describe("an undo two sales could be", () => {
  const at = new Date("2026-12-01T10:00:00Z");
  const candidate = (id: number, over: Record<string, unknown> = {}) => ({
    id, transactionId: `t-${id}`, source: "chatspace:ws", canonicalType: "message_purchase", grossAmountMills: 5_000n,
    occurredAt: at, claimedByWs: false, claimedByLedger: false, ...over,
  });
  const undo = { sighting: "ledger" as const, kind: "message_purchase" as const, occurredAt: at, grossMills: 5_000n };

  it("counts every fitting sale, claimed ones too, and leaves out the ledger's own rows and other amounts", () => {
    expect(feedChargebackCandidates(undo, [candidate(1), candidate(2, { claimedByLedger: true })])).toHaveLength(2);
    expect(feedChargebackCandidates(undo, [candidate(1), candidate(2, { source: "chatspace:ledger" })])).toHaveLength(1);
    expect(feedChargebackCandidates(undo, [candidate(1), candidate(2, { grossAmountMills: 6_000n })])).toHaveLength(1);
    expect(feedChargebackCandidates(undo, [candidate(1), candidate(2, { occurredAt: new Date(at.getTime() + 11 * 60_000) })])).toHaveLength(1);
  });
});

describe("the owner's message", () => {
  const alert = {
    id: 12, kind: "chargeback" as const, platform: "onlyfans", pageLabel: "synthetic-of", state: "linked" as const, resolveReason: null,
    grossMills: 12_340n, netMills: 9_870n, saleAt: new Date("2026-12-01T09:00:00Z"), reversedAt: new Date("2026-12-03T09:00:00Z"),
    reversedAtBasis: "platform" as const, firstSeenAt: new Date("2026-12-03T10:00:00Z"), fanPlatformUserId: "700100",
    fanUsername: "synthetic_fan", saleKind: "message_purchase", metadata: {},
  };

  it("says what was taken back, from what, when and on what basis, with the custom and the fan", () => {
    const text = renderPaymentReversalAlert(alert, { customOrderId: 31, workboardOrigin: "https://workboard.example" });
    expect(text.split("\n")).toEqual([
      "⚠️ Чарджбэк · synthetic-of · OnlyFans",
      "Сумма: $12.34 · на руки $9.87",
      expect.stringMatching(/^Продажа: .+ · PPV в сообщении$/),
      expect.stringMatching(/^Чарджбэк: .+ \(дата площадки\)$/),
      "Статус: вычтено из выручки страницы",
      "Кастом: K-31 (оплата забрана)",
      "Фан: https://workboard.example/workboard/fans/synthetic-of/onlyfans/700100 (@synthetic_fan)",
      "Событие #12",
    ]);
  });

  it("names the state that is not money, and a won dispute's sign", () => {
    expect(renderPaymentReversalAlert({ ...alert, state: "unresolved", resolveReason: "ambiguous_sale" }, { customOrderId: null }))
      .toContain("подходят несколько одинаковых продаж");
    expect(renderPaymentReversalAlert({ ...alert, state: "sale_not_counted", resolveReason: "sale_retired" }, { customOrderId: null }))
      .toContain("отбита в холде");
    expect(renderPaymentReversalAlert({ ...alert, metadata: { alert: "restored" } }, { customOrderId: null }))
      .toContain("reversals void --id 12");
  });

  it("tries a failed send again after 1, 2, 4, 8, then every 15 minutes", () => {
    const now = new Date("2026-12-03T10:00:00Z");
    expect([1, 2, 3, 4, 5, 9].map((attempts) => (paymentReversalAlertRetryAt(attempts, now).getTime() - now.getTime()) / 60_000))
      .toEqual([1, 2, 4, 8, 15, 15]);
  });
});

describe("the switches, the reminders and the deep pass", () => {
  it("reads the page switch exactly, failing closed", () => {
    expect([...reversalPageLabels(" synthetic-of , synthetic-vip-of,,")]).toEqual(["synthetic-of", "synthetic-vip-of"]);
    expect(reversalPageLabels("").size).toBe(0);
    expect(reversalPageLabels(undefined).size).toBe(0);
  });

  it("reminds of the ChatSpace tab every four hours from its opening or the last reminder", () => {
    const opened = new Date("2026-12-03T00:00:00Z");
    const latch = { incidentId: 1, subKey: "signed_out" as const, openedAt: opened };
    const at = (hours: number) => new Date(opened.getTime() + hours * 3_600_000);
    expect(decideChatspaceTabReminder({ open: [latch], lastReminderAt: null }, at(3.9))).toEqual([]);
    expect(decideChatspaceTabReminder({ open: [latch], lastReminderAt: null }, at(4))).toEqual([latch]);
    expect(decideChatspaceTabReminder({ open: [latch], lastReminderAt: at(4) }, at(7))).toEqual([]);
    expect(decideChatspaceTabReminder({ open: [], lastReminderAt: null }, at(10))).toEqual([]);
  });

  it("sizes the deep pass by the window's sales, 5 to 25 pages", () => {
    expect([0, 20, 80, 240, 10_000].map(deepLedgerMaxPages)).toEqual([5, 5, 7, 15, 25]);
  });

  it("reads the deep pass back 45 days, never before reversals were live money", () => {
    expect(deepLedgerStopBefore(new Date("2026-12-05T12:00:00Z")).toISOString()).toBe(REVERSALS_LIVE_FROM.toISOString());
    expect(deepLedgerStopBefore(new Date("2027-02-14T12:00:00Z")).toISOString()).toBe("2026-12-31T12:00:00.000Z");
  });

  it("takes a stage-2 report's depth, and an old extension's report without one (stage 1)", () => {
    const now = new Date("2026-12-05T12:00:00Z");
    const old = { hostAccountRef: "onlymonster:900001", creatorRef: "100200300", passed: { subscribers: true, ledger: true } };
    expect(clientOnlyfansPollBodySchema.parse(old).passed).toEqual({ subscribers: true, ledger: true });
    expect(deepPassFloor(old.passed, now)).toBeNull();
    const deep = { ...old, passed: { ...old.passed, deep: { ledgerOldestAt: "2026-11-02T08:00:00.000Z", ledgerPages: 6 } } };
    expect(deepPassFloor(clientOnlyfansPollBodySchema.parse(deep).passed!, now)?.toISOString()).toBe("2026-11-02T08:00:00.000Z");
    // No row read, or a depth after the report itself: no depth.
    expect(deepPassFloor({ ...old.passed, deep: { ledgerOldestAt: null, ledgerPages: 0 } }, now)).toBeNull();
    expect(deepPassFloor({ ...old.passed, deep: { ledgerOldestAt: "2026-12-06T00:00:00.000Z", ledgerPages: 1 } }, now)).toBeNull();
    // The body stays strict: an unknown field of the depth is refused.
    expect(clientOnlyfansPollBodySchema.safeParse({ ...old, passed: { ...old.passed, deep: { ledgerOldestAt: null, ledgerPages: 0, extra: 1 } } }).success).toBe(false);
  });

  it("answers an old extension as before: `deep` is optional", () => {
    const base = { pageLabel: "page-of", granted: true, holder: "server", nextAt: "2026-12-05T12:10:00.000Z", cursors: { subscribers: null, ledger: null }, maxPages: 5, serverNow: "2026-12-05T12:00:00.000Z" };
    expect(clientOnlyfansPollResponseSchema.parse(base).deep).toBeUndefined();
    expect(clientOnlyfansPollResponseSchema.parse({ ...base, deep: { ledgerStopBeforeAt: "2026-10-31T21:00:00.000Z", ledgerMaxPages: 12 } }).deep)
      .toEqual({ ledgerStopBeforeAt: "2026-10-31T21:00:00.000Z", ledgerMaxPages: 12 });
  });

  it("totals a backfill's pages", () => {
    const page = {
      items: 2, linked: 1, saleNotCounted: 1, unresolved: 0, ambiguous: 0, missingPlatformDate: 0, withoutChargebackDate: 1,
      historical: 2, alreadyRecorded: 0, byTier: { exact_id: 1, retired_hold: 1 }, linkedGrossMills: "1000", linkedNetMills: "800",
    };
    expect(totalChargebacksSummary([page, undefined, page])).toMatchObject({
      items: 4, linked: 2, withoutChargebackDate: 2, byTier: { exact_id: 2, retired_hold: 2 }, linkedGrossMills: "2000", linkedNetMills: "1600",
    });
  });
});
