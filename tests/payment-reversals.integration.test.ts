// 0454 — chargebacks and refunds through the one reversal writer, on real rows.
//
// The sale is never changed; a negative row counts only beside a sale that
// counts, with its exact figures; every platform event is one row of
// payment_reversals that every lane joins; the owner hears of it once.
// Synthetic pages, fans and payments only.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  createModel,
  createOnlyFansPage,
  getTelegramSettings,
  insertOnlyfansFeedMoneyClaim,
  recordOnlyfansFeedDeepPass,
  setPageOfapiAccountId,
  takeOnlyfansFeedPoll,
  upsertCaptureCoverage,
  updateTelegramSettings,
  upsertTransaction,
  withOfapiSpendTransactionPageLock,
  type Database,
} from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { applyFeedMoneySighting, type FeedMoneySightingInput } from "../apps/runtime/src/services/client-onlyfans-feed-money.ts";
import { upsertTransactionWithNegationGuards } from "../apps/runtime/src/services/money-negation-guards.ts";
import { notifyOfapiGlobalIncident } from "../apps/runtime/src/services/notification-incidents.ts";
import { runOfapiChargebacksReconcile } from "../apps/runtime/src/services/ofapi-chargebacks-sync.ts";
import type { OfapiClient, OfapiListPage } from "../apps/runtime/src/services/ofapi.ts";
import { runPaymentReversalAlerts } from "../apps/runtime/src/services/payment-reversal-alerts.ts";
import { voidPaymentReversal } from "../apps/runtime/src/services/payment-reversals.ts";
import { resetIntegrationDatabase, startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let enabled: string[] = [];
let observation = 9_000_000;
const items = new Map<string, Record<string, unknown>[]>();

const FAN = "700100";
const DECEMBER = (day: number, hour = 12, minute = 0) => new Date(Date.UTC(2026, 11, day, hour, minute));

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
}, 120_000);

afterAll(async () => {
  await testDb?.stop();
});

beforeEach(async (context) => {
  if (!testDb) {
    context.skip();
    return;
  }
  await resetIntegrationDatabase(testDb.pool);
  enabled = [];
  items.clear();
  app = withClient(createTestAppContext(testDb));
});

function withClient(context: AppContext): AppContext {
  const client = {
    async listChargebacks(_context: unknown, accountId: string): Promise<OfapiListPage> {
      const list = items.get(accountId) ?? [];
      return { items: list, hasNextPage: false, nextMarker: null, nextPageUrl: null, meta: null, rawBody: { data: { list } } };
    },
  } as unknown as OfapiClient;
  return { ...context, ofapi: client, config: { ...context.config, ofapiReversalPages: enabled.join(",") } };
}

/** An OnlyFans page the ChatSpace feed writes, switched on for OFAPI's chargebacks; `receipt`: walked whole before (live). */
async function seedPage(label: string, options: { receipt?: boolean; writer?: string; test?: boolean } = {}) {
  // A test model is test from birth (0414): the realm mark never changes later.
  const model = options.test
    ? { id: Number((await testDb!.pool.query("insert into models (slug, name, is_test) values ($1, $2, true) returning id", [`model-${label}`, `Model ${label}`])).rows[0].id) }
    : (await createModel(app.db, { slug: `model-${label}`, name: `Model ${label}` }))!;
  const page = (await createOnlyFansPage(app.db, { modelId: model.id, label }))!;
  await setPageOfapiAccountId(app.db, { pageId: page.id, ofapiAccountId: `acct_${label}` });
  await testDb!.pool.query("update pages set transactions_writer = $1 where id = $2", [options.writer ?? "chatspace", page.id]);
  if (options.receipt !== false) {
    await upsertCaptureCoverage(app.db, {
      pageId: page.id, platform: "onlyfans", plane: "refunds", scopeRef: "ofapi_chargebacks",
      status: "provider_exhausted", acquisitionMode: "retroactive", proof: "none",
    });
  }
  enabled = [...enabled, label];
  app = withClient(app);
  return page;
}

async function sale(pageId: number, input: {
  id: string; gross: bigint; net: bigint; at: Date; source?: "chatspace:ws" | "chatspace:ledger" | "ofapi:webhook";
  kind?: "tip" | "message_purchase"; state?: "posted" | "pending";
}) {
  const row = await upsertTransaction(app.db, {
    platformAccountId: pageId,
    source: input.source ?? "chatspace:ws",
    transactionId: input.id,
    rawType: "synthetic",
    canonicalType: input.kind ?? "message_purchase",
    transactionState: input.state ?? "posted",
    rawStatus: "done",
    grossAmountMills: input.gross,
    sourceDestinationAmountMills: input.gross,
    creatorNetAmountMills: input.net,
    senderId: FAN,
    correlationAccountId: FAN,
    occurredAt: input.at,
  });
  return row!.id;
}

function chargeback(paymentId: string, input: { gross: number; net: number; paidAt: Date | null; at: Date | null; type?: string }) {
  return {
    id: Number(paymentId.replace(/\D/g, "")) || 1,
    createdAt: input.at === null ? null : input.at.toISOString(),
    paymentType: input.type ?? "messages",
    payment: {
      id: paymentId,
      amount: input.gross,
      net: input.net,
      fee: Number((input.gross - input.net).toFixed(2)),
      createdAt: input.paidAt === null ? null : input.paidAt.toISOString(),
      currency: "USD",
      status: "undo",
      user: { id: Number(FAN), name: "Synthetic Fan", username: "synthetic_fan" },
    },
  };
}

const rows = (pageId: number) => testDb!.pool.query<{ transaction_id: string; gross: string; net: string; is_active: boolean; reason: string | null; at: Date }>(
  `select transaction_id, gross_amount_mills::text as gross, creator_net_amount_mills::text as net, is_active,
     inactive_reason::text as reason, occurred_at as at
   from transactions where platform_account_id = $1 and transaction_id ~ ':(reversal|chargeback)$' order by id`,
  [pageId],
).then((result) => result.rows);

const events = (pageId: number) => testDb!.pool.query<{
  id: string; state: string; tier: string | null; reason: string | null; sources: string[]; historical: boolean; telegram: string;
  net: string | null; basis: string; key: string;
}>(
  `select id::text, state, match_tier as tier, resolve_reason as reason, sources, is_historical as historical,
     telegram_state as telegram, net_mills::text as net, reversed_at_basis as basis, event_key as key
   from payment_reversals where platform_account_id = $1 order by id`,
  [pageId],
).then((result) => result.rows);

function ledgerSighting(input: { ref: string; gross: bigint; net: bigint; at: Date; status: "done" | "undo"; seenAt?: Date }): FeedMoneySightingInput {
  observation += 1;
  return {
    sighting: "ledger",
    feedKey: `ledger:${input.ref}`,
    transactionId: input.ref,
    fanRef: FAN,
    fanId: null,
    kind: "message_purchase",
    grossMills: input.gross,
    netMills: input.net,
    occurredAt: input.at,
    chargeback: input.status === "undo",
    rawType: "chatspace:ledger:message_purchase",
    rawStatus: input.status,
    observationId: observation,
    seenAt: input.seenAt ?? new Date(),
  };
}

const feed = (pageId: number, sighting: FeedMoneySightingInput) =>
  withOfapiSpendTransactionPageLock(app.db, pageId, (db: Database) => applyFeedMoneySighting(db, pageId, sighting));

describe("OFAPI chargebacks: the strict matcher", () => {
  it("links by the payment's id, the ledger's claim, the exact second and the socket's window, each with the sale's own figures", async () => {
    const page = await seedPage("rv-tiers");
    await sale(page.id, { id: "pay-1001", gross: 10_000n, net: 8_000n, at: DECEMBER(1), source: "ofapi:webhook" });
    const claimed = await sale(page.id, { id: "chatspace:ppv:message:51", gross: 20_000n, net: 16_000n, at: DECEMBER(1, 13) });
    await insertOnlyfansFeedMoneyClaim(app.db, { pageId: page.id, feedKey: "ledger:pay-1002", sighting: "ledger", transactionRowId: claimed, observationId: null });
    await sale(page.id, { id: "om-other-id", gross: 30_000n, net: 24_000n, at: DECEMBER(1, 14), source: "chatspace:ledger" });
    await sale(page.id, { id: "chatspace:ppv:message:53", gross: 4_990n, net: 3_992n, at: DECEMBER(1, 15, 4) });
    items.set("acct_rv-tiers", [
      chargeback("pay-1001", { gross: 10, net: 8, paidAt: DECEMBER(1), at: DECEMBER(3) }),
      chargeback("pay-1002", { gross: 20, net: 16, paidAt: DECEMBER(1, 13), at: DECEMBER(3) }),
      chargeback("pay-1003", { gross: 30, net: 24, paidAt: new Date(DECEMBER(1, 14).getTime() + 1_000), at: DECEMBER(3) }),
      chargeback("pay-1004", { gross: 4.99, net: 3.99, paidAt: DECEMBER(1, 15), at: DECEMBER(3) }),
    ]);

    const result = await runOfapiChargebacksReconcile(app);
    expect(result.pages[0]).toMatchObject({ status: "written", writtenRows: 4 });
    expect((await events(page.id)).map((event) => [event.key, event.state, event.tier, event.telegram])).toEqual([
      ["of:pay-1001", "linked", "exact_id", "pending"],
      ["of:pay-1002", "linked", "ledger_claim", "pending"],
      ["of:pay-1003", "linked", "exact_second", "pending"],
      ["of:pay-1004", "linked", "ws_window", "pending"],
    ]);
    // Exactly the sale's figures negated — the socket's estimate included — and the platform's chargeback date.
    expect((await rows(page.id)).map((row) => [row.transaction_id, row.gross, row.net, row.is_active, row.at.toISOString()])).toEqual([
      ["pay-1001:chargeback", "-10000", "-8000", true, DECEMBER(3).toISOString()],
      ["chatspace:ppv:message:51:chargeback", "-20000", "-16000", true, DECEMBER(3).toISOString()],
      ["om-other-id:chargeback", "-30000", "-24000", true, DECEMBER(3).toISOString()],
      ["chatspace:ppv:message:53:chargeback", "-4990", "-3992", true, DECEMBER(3).toISOString()],
    ]);

    // The ledger refines the socket's estimate later: the reversal and its event follow (+3990 / -3990).
    await feed(page.id, ledgerSighting({ ref: "pay-1004", gross: 4_990n, net: 3_990n, at: DECEMBER(1, 15, 1), status: "done" }));
    const refined = await testDb!.pool.query<{ transaction_id: string; net: string }>(
      "select transaction_id, creator_net_amount_mills::text as net from transactions where platform_account_id = $1 and transaction_id like 'chatspace:ppv:message:53%' order by id",
      [page.id],
    );
    expect(refined.rows).toEqual([
      { transaction_id: "chatspace:ppv:message:53", net: "3990" },
      { transaction_id: "chatspace:ppv:message:53:chargeback", net: "-3990" },
    ]);
    expect((await events(page.id)).find((event) => event.key === "of:pay-1004")?.net).toBe("3990");

    // A re-run converges: no second row, no second event.
    await runOfapiChargebacksReconcile(app);
    expect(await rows(page.id)).toHaveLength(4);
    expect(await events(page.id)).toHaveLength(4);
  });

  it("calls two identical sales ambiguous — even when one is already charged back — and a retired hold not counted", async () => {
    const page = await seedPage("rv-ambiguous");
    await sale(page.id, { id: "chatspace:ppv:message:61", gross: 15_000n, net: 12_000n, at: DECEMBER(2, 10, 0) });
    await sale(page.id, { id: "chatspace:ppv:message:62", gross: 15_000n, net: 12_000n, at: DECEMBER(2, 10, 3) });
    const held = await sale(page.id, { id: "pay-held", gross: 9_000n, net: 7_200n, at: DECEMBER(2, 20), source: "ofapi:webhook", state: "pending" });
    await testDb!.pool.query("update transactions set is_active = false, inactive_reason = 'missing_from_sync_window' where id = $1", [held]);
    items.set("acct_rv-ambiguous", [
      chargeback("pay-2001", { gross: 15, net: 12, paidAt: DECEMBER(2, 10, 1), at: DECEMBER(4) }),
    ]);
    await runOfapiChargebacksReconcile(app);
    // The first chargeback is ambiguous already; charge one of the two back through the feed's own claim, then a second.
    await feed(page.id, { ...ledgerSighting({ ref: "pay-2002", gross: 15_000n, net: 12_000n, at: DECEMBER(2, 10, 0), status: "undo" }), transactionId: "chatspace:ppv:message:61" });
    items.set("acct_rv-ambiguous", [
      chargeback("pay-2001", { gross: 15, net: 12, paidAt: DECEMBER(2, 10, 1), at: DECEMBER(4) }),
      chargeback("pay-2003", { gross: 9, net: 7.2, paidAt: DECEMBER(2, 20, 2), at: DECEMBER(4), type: "tips" }),
    ]);
    await testDb!.pool.query("update transactions set canonical_type = 'tip' where id = $1", [held]);
    await runOfapiChargebacksReconcile(app);

    const byKey = Object.fromEntries((await events(page.id)).map((event) => [event.key, [event.state, event.reason, event.tier]]));
    expect(byKey["of:pay-2001"]).toEqual(["unresolved", "ambiguous_sale", "none"]);
    expect(byKey["of:pay-2003"]).toEqual(["sale_not_counted", "sale_retired", "retired_hold"]);
    // Only the feed's own sure reversal counts; the ambiguous and the held write no money.
    expect((await rows(page.id)).filter((row) => row.is_active).map((row) => row.transaction_id)).toEqual(["chatspace:ppv:message:61:reversal"]);
  });

  it("records history the vendor gave no chargeback date for as unresolved, never money, and the dry run counts it", async () => {
    const page = await seedPage("rv-history", { receipt: false });
    const october = new Date("2026-10-12T10:00:00.000Z");
    await sale(page.id, { id: "pay-3001", gross: 25_000n, net: 20_000n, at: october, source: "ofapi:webhook" });
    items.set("acct_rv-history", [chargeback("pay-3001", { gross: 25, net: 20, paidAt: october, at: null })]);

    const dry = await runOfapiChargebacksReconcile(app, { mode: "dry_run" });
    expect(dry.pages[0]?.summary).toMatchObject({ items: 1, missingPlatformDate: 1, withoutChargebackDate: 1, unresolved: 1, linked: 0 });
    expect(await events(page.id)).toEqual([]);

    await runOfapiChargebacksReconcile(app, { mode: "backfill" });
    expect(await events(page.id)).toMatchObject([
      { state: "unresolved", reason: "missing_platform_date", historical: true, telegram: "suppressed_backfill" },
    ]);
    expect(await rows(page.id)).toEqual([]);
    // The backfill left the receipt: the next live run reads the trailing window, and still writes no money for it.
    await runOfapiChargebacksReconcile(app);
    expect(await rows(page.id)).toEqual([]);
    expect(await events(page.id)).toHaveLength(1);
  });

  it("resolves its incident on a pass where every page it reads was written, pages it stands down on aside", async () => {
    await seedPage("rv-resolve-a");
    const other = await seedPage("rv-resolve-b", { writer: "onlymonster" });
    expect(other.id).toBeGreaterThan(0);
    await notifyOfapiGlobalIncident(app, { kind: "ofapi_chargebacks_reconcile_failed", errorSummary: "1 page(s) failed: synthetic" });
    const result = await runOfapiChargebacksReconcile(app);
    expect(result.pages.map((page) => page.status)).toEqual(["written", "skipped"]);
    const incident = await testDb!.pool.query<{ status: string }>("select status::text from notification_incidents where kind = 'ofapi_chargebacks_reconcile_failed'");
    expect(incident.rows).toEqual([{ status: "resolved" }]);
  });
});

describe("one event across lanes", () => {
  it("ChatSpace first, OFAPI second: OFAPI joins the event — one row, one event, one message", async () => {
    const page = await seedPage("rv-race-cs");
    await sale(page.id, { id: "chatspace:ppv:message:71", gross: 12_000n, net: 9_600n, at: DECEMBER(2, 9) });
    const seen = DECEMBER(3, 8);
    await feed(page.id, ledgerSighting({ ref: "pay-4001", gross: 12_000n, net: 9_600n, at: DECEMBER(2, 9, 1), status: "undo", seenAt: seen }));
    items.set("acct_rv-race-cs", [chargeback("pay-4001", { gross: 12, net: 9.6, paidAt: DECEMBER(2, 9), at: DECEMBER(3, 6) })]);
    await runOfapiChargebacksReconcile(app);

    expect((await rows(page.id)).map((row) => [row.transaction_id, row.is_active, row.at.toISOString()])).toEqual([
      // Dated when the hub first saw the undo; the platform's later date moves only the event's.
      ["chatspace:ppv:message:71:reversal", true, seen.toISOString()],
    ]);
    const [event] = await events(page.id);
    expect(event).toMatchObject({ state: "linked", basis: "platform" });
    expect([...event!.sources].sort()).toEqual(["chatspace", "ofapi"]);
    const sent: string[] = [];
    await runPaymentReversalAlerts(app, { sender: async ({ text }) => { sent.push(text); return { status: "sent", chatId: "1", messageId: 1 }; } });
    await runPaymentReversalAlerts(app, { sender: async ({ text }) => { sent.push(text); return { status: "sent", chatId: "1", messageId: 2 }; } });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Чарджбэк · rv-race-cs · OnlyFans");
    expect(sent[0]).toContain("вычтено из выручки");
  });

  it("OFAPI first, ChatSpace second: the feed's undo joins it — one row, one event", async () => {
    const page = await seedPage("rv-race-of");
    await sale(page.id, { id: "chatspace:ppv:message:81", gross: 12_000n, net: 9_600n, at: DECEMBER(2, 9) });
    items.set("acct_rv-race-of", [chargeback("pay-5001", { gross: 12, net: 9.6, paidAt: DECEMBER(2, 9, 2), at: DECEMBER(3, 6) })]);
    await runOfapiChargebacksReconcile(app);
    const outcome = await feed(page.id, ledgerSighting({ ref: "pay-5001", gross: 12_000n, net: 9_600n, at: DECEMBER(2, 9, 1), status: "undo" }));
    expect(outcome.alertDue).toBe(false);
    expect((await rows(page.id)).map((row) => [row.transaction_id, row.is_active])).toEqual([["chatspace:ppv:message:81:chargeback", true]]);
    const [event] = await events(page.id);
    expect([...event!.sources].sort()).toEqual(["chatspace", "ofapi"]);
    expect(await events(page.id)).toHaveLength(1);
  });
});

describe("the ChatSpace feed's money", () => {
  it("never writes a sale before the cutoff, and an undo of a sale it does not hold invents none", async () => {
    const page = await seedPage("rv-feed");
    const before = await feed(page.id, {
      sighting: "ws", feedKey: "ws:tip:901", transactionId: "chatspace:tip:901", fanRef: FAN, fanId: null, kind: "tip",
      grossMills: 5_000n, netMills: 4_000n, occurredAt: new Date("2026-10-30T12:00:00.000Z"), chargeback: false,
      rawType: "chatspace:tip", rawStatus: "received", observationId: 1, seenAt: new Date(),
    });
    expect(before.status).toBe("known");
    const solo = await feed(page.id, ledgerSighting({ ref: "pay-6001", gross: 7_000n, net: 5_600n, at: DECEMBER(2), status: "undo" }));
    expect(solo).toMatchObject({ status: "known", alertDue: true });
    const all = await testDb!.pool.query("select 1 from transactions where platform_account_id = $1", [page.id]);
    expect(all.rowCount).toBe(0);
    expect(await events(page.id)).toMatchObject([{ state: "sale_not_counted", reason: "undo_without_sale", telegram: "pending" }]);
  });

  it("keeps a pre-cutoff orphan off when its sale settles, and brings a live one back with the sale's figures", async () => {
    const page = await seedPage("rv-orphans", { writer: "ofapi" });
    const legacy = (id: string, at: Date) => upsertTransactionWithNegationGuards(app.db, {
      platformAccountId: page.id, source: "ofapi:webhook", transactionId: `${id}:reversal`, rawType: "ofapi:message",
      canonicalType: "refund", transactionState: "posted", rawStatus: "refunded", grossAmountMills: -6_000n,
      sourceDestinationAmountMills: -6_000n, creatorNetAmountMills: -4_800n, senderId: FAN, occurredAt: at,
    });
    const original = (id: string, at: Date) => upsertTransactionWithNegationGuards(app.db, {
      platformAccountId: page.id, source: "ofapi:webhook", transactionId: id, rawType: "ofapi:message",
      canonicalType: "message_purchase", transactionState: "posted", rawStatus: "settled", grossAmountMills: 6_000n,
      sourceDestinationAmountMills: 6_000n, creatorNetAmountMills: 4_800n, senderId: FAN, occurredAt: at,
    });
    expect((await legacy("pay-old", new Date("2026-09-10T10:00:00.000Z"))).suppressedAs).toBe("reversal_without_settled_original");
    expect((await legacy("pay-new", DECEMBER(2))).suppressedAs).toBe("reversal_without_settled_original");

    expect((await original("pay-old", new Date("2026-09-09T10:00:00.000Z"))).reactivatedFrom).toBeNull();
    const live = await original("pay-new", DECEMBER(1));
    expect(live.reactivatedFrom?.toISOString()).toBe(DECEMBER(2).toISOString());
    expect((await rows(page.id)).map((row) => [row.transaction_id, row.is_active, row.reason])).toEqual([
      ["pay-old:reversal", false, "reversal_without_settled_original"],
      ["pay-new:reversal", true, null],
    ]);
  });
});

describe("the owner's word and the alerts", () => {
  it("voids an event: its row stops counting for good, a later walk does not bring it back", async () => {
    const page = await seedPage("rv-void");
    await sale(page.id, { id: "pay-7001", gross: 10_000n, net: 8_000n, at: DECEMBER(1), source: "ofapi:webhook" });
    items.set("acct_rv-void", [chargeback("pay-7001", { gross: 10, net: 8, paidAt: DECEMBER(1), at: DECEMBER(2) })]);
    await runOfapiChargebacksReconcile(app);
    const [event] = await events(page.id);
    const voided = await voidPaymentReversal(app, { id: Number(event!.id), reason: "won dispute (synthetic)" });
    expect(voided?.event.state).toBe("voided");
    expect(voided?.deactivatedFrom?.toISOString()).toBe(DECEMBER(2).toISOString());
    await runOfapiChargebacksReconcile(app);
    expect((await rows(page.id)).map((row) => [row.is_active, row.reason])).toEqual([[false, "voided_reversal"]]);
    expect((await events(page.id)).map((row) => row.state)).toEqual(["voided"]);
  });

  it("never tells of a test page or of history, holds while Telegram is off, retries a failed send", async () => {
    const live = await seedPage("rv-alert-live");
    const test = await seedPage("rv-alert-test", { test: true });
    await sale(live.id, { id: "pay-8001", gross: 10_000n, net: 8_000n, at: DECEMBER(1), source: "ofapi:webhook" });
    items.set("acct_rv-alert-live", [chargeback("pay-8001", { gross: 10, net: 8, paidAt: DECEMBER(1), at: DECEMBER(2) })]);
    await runOfapiChargebacksReconcile(app);
    // OFAPI never reads a test page; the feed's lane records one there.
    await feed(test.id, ledgerSighting({ ref: "pay-8002", gross: 7_000n, net: 5_600n, at: DECEMBER(2), status: "undo" }));
    const now = new Date();

    await getTelegramSettings(app.db);
    await updateTelegramSettings(app.db, { enabled: false });
    const held = await runPaymentReversalAlerts(app, { now: () => now, sender: async () => { throw new Error("must not send"); } });
    expect(held).toMatchObject({ suppressed: 1, held: 1, sent: 0 });
    expect((await events(test.id))[0]?.telegram).toBe("suppressed_test_realm");
    expect((await events(live.id))[0]?.telegram).toBe("pending");

    await updateTelegramSettings(app.db, { enabled: true });
    const later = new Date(now.getTime() + 16 * 60_000);
    const failed = await runPaymentReversalAlerts(app, { now: () => later, sender: async () => ({ status: "failed", error: "synthetic outage" }) });
    expect(failed).toMatchObject({ retried: 1, stoppedOnFailure: true });
    const due = await testDb!.pool.query<{ attempts: number; next: Date }>(
      "select telegram_attempts as attempts, telegram_next_attempt_at as next from payment_reversals where platform_account_id = $1",
      [live.id],
    );
    expect(due.rows[0]!.attempts).toBe(1);
    expect(due.rows[0]!.next.getTime()).toBe(later.getTime() + 60_000);
    const keys: string[] = [];
    const sent = await runPaymentReversalAlerts(app, {
      now: () => new Date(later.getTime() + 61_000),
      sender: async ({ idempotencyKey }) => { keys.push(idempotencyKey); return { status: "sent", chatId: "1", messageId: 7 }; },
    });
    expect(sent.sent).toBe(1);
    expect(keys).toEqual([`payment_reversal:${(await events(live.id))[0]!.id}`]);
  });
});

describe("the ledger's deep pass", () => {
  it("lends the ledger from its newest row every six hours, keeps the subscribers' cursor, and takes the holder's report", async () => {
    const page = await seedPage("rv-deep");
    await testDb!.pool.query(
      "insert into onlyfans_feed_poll_leases (platform_account_id, subscribers_cursor, ledger_cursor) values ($1, 'sub-9', 'led-9')",
      [page.id],
    );
    const user = await testDb!.pool.query<{ id: string }>("insert into users (username, role) values ('rv-deep-tab', 'chatter') returning id");
    const userId = Number(user.rows[0]!.id);
    const now = new Date();
    const take = (at: Date) => takeOnlyfansFeedPoll(app.db, {
      pageId: page.id, userId, server: true, now: at, everyMs: 600_000, serverHoldMs: 15 * 60_000, deepEveryMs: 6 * 60 * 60_000,
    });
    const first = await take(now);
    expect(first).toMatchObject({ granted: true, deep: true, cursors: { subscribers: "sub-9", ledger: null } });
    expect(await recordOnlyfansFeedDeepPass(app.db, { pageId: page.id, userId, now: new Date(now.getTime() + 30_000), holdMs: 15 * 60_000 })).toBe(true);
    const second = await take(new Date(now.getTime() + 11 * 60_000));
    expect(second).toMatchObject({ granted: true, deep: false, cursors: { ledger: "led-9" } });
    expect(await recordOnlyfansFeedDeepPass(app.db, { pageId: page.id, userId, now: new Date(now.getTime() + 11 * 60_000 + 5_000), holdMs: 15 * 60_000 })).toBe(false);
    const third = await take(new Date(now.getTime() + 6 * 60 * 60_000 + 1_000));
    expect(third.deep).toBe(true);
  });
});
