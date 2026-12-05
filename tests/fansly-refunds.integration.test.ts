// FEAT-004, Fansly's refunds lane on real rows: Fansly names a refund only in its creator statistics (a day's revenue
// row counts `refunds` per product type; the sale stays `posted`, no debit row, no fan). The lane reads the day rows
// Hub already holds — never the month's, which repeat them — keeps a bucket per day and product, and records the
// day's unmatched refunds as one `unlinked` event with no money row. Local sales of exactly that net are hints in the
// owner's alert; `reversals link` is the owner's word that ties the event to a sale and writes its money on the
// statistics' day. refundState on a Fansly page follows the lane's receipt. Synthetic pages, fans, ids and sums only.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  createFanslyPage,
  createModel,
  createUser,
  findMatterByKey,
  getTelegramSettings,
  insertAgentKey,
  updateTelegramSettings,
  upsertCreatorStatsRevenue,
  upsertTransaction,
  type CreatorStatsRevenueRow,
  type Database,
} from "@agency_hub_core/db";
import { sha256Hex } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { AGENT_KEY_TOKEN_PREFIX } from "../apps/runtime/src/services/auth.ts";
import { getPersonChargebackRisk } from "../apps/runtime/src/services/chargeback-risk.ts";
import { runCustomOrderChecks } from "../apps/runtime/src/services/custom-orders/checks.ts";
import { runPaymentReversalAlerts } from "../apps/runtime/src/services/payment-reversal-alerts.ts";
import { linkPaymentReversal } from "../apps/runtime/src/services/payment-reversal-link.ts";
import { detectFanslyRefunds } from "../apps/runtime/src/services/payment-reversals-cli.ts";
import type { ApplyInput } from "../apps/runtime/src/sync/engine/resource.ts";
import { trailingDays } from "../apps/runtime/src/sync/fansly/lib/creator-stats.ts";
import { creatorStatsModule } from "../apps/runtime/src/sync/fansly/resources/creator-stats.ts";
import { transactionsModule } from "../apps/runtime/src/sync/fansly/resources/transactions.ts";
import { resetIntegrationDatabase, startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const TOKEN = `${AGENT_KEY_TOKEN_PREFIX}fansly-refunds-suite-token`;
const FAN_REF = "900100200300400501";
const REFUND_PRODUCT = 6101;
const SALE_PRODUCT = 15001;
/** A refund before the cutoff (2026-11-01 Moscow): history. */
const HISTORY_DAY = new Date("2026-06-12T00:00:00.000Z");
const SALE_AT = new Date("2026-06-03T15:20:00.000Z");
const GROSS = 31_241n;
const NET = 24_993n;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let pageId = 0;
let fanId = 0;
let nextRef = 910_000_000_000_000_000n;
let nextObservation = 7_000_000;

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);
const utcDay = (ms: number) => new Date(Math.floor(ms / DAY_MS) * DAY_MS);

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
}, 180_000);

afterAll(async () => {
  await testDb?.stop();
});

beforeEach(async (context) => {
  if (!testDb) {
    context.skip();
    return;
  }
  await resetIntegrationDatabase(testDb.pool);
  app = createTestAppContext(testDb);
  const model = await createModel(app.db, { slug: "demo-refunds", name: "Demo Refunds" });
  pageId = (await createFanslyPage(app.db, { modelId: model!.id, label: "demo-fansly" }))!.id;
  await q("update pages set transactions_writer = 'fansly' where id = $1", [pageId]);
  fanId = Number((await q("insert into fans (platform, platform_user_id, username) values ('fansly', $1, 'synthetic_fan') returning id", [FAN_REF])).rows[0].id);
});

async function sale(input: { net: bigint; gross?: bigint; at: Date; kind?: "subscription" | "tip" }): Promise<{ id: number; transactionId: string }> {
  const transactionId = String(nextRef++);
  const row = await upsertTransaction(app.db, {
    platformAccountId: pageId, source: "fansly:rest", transactionId, rawType: String(SALE_PRODUCT), canonicalType: input.kind ?? "subscription",
    transactionState: "posted", rawStatus: "2", grossAmountMills: input.gross ?? GROSS, sourceDestinationAmountMills: input.net,
    creatorNetAmountMills: input.net, fanId, correlationAccountId: FAN_REF, occurredAt: input.at,
  });
  return { id: row!.id, transactionId };
}

function revenueRow(over: Partial<CreatorStatsRevenueRow> & { bucketStart: Date }): CreatorStatsRevenueRow {
  return {
    productType: SALE_PRODUCT, transactions: 1, grossMills: GROSS, netMills: NET, refunds: 0, refundedGrossMills: 0n, refundedNetMills: 0n, ...over,
  };
}

/** The statistics' rows as the hourly pass writes them (captured now). */
async function stats(granularity: "day" | "month", rows: CreatorStatsRevenueRow[], capturedAt = new Date()) {
  await upsertCreatorStatsRevenue(app.db, { pageId, observationId: nextObservation++, capturedAt }, granularity, rows);
}

const refundDay = (bucketStart: Date, net = NET) =>
  revenueRow({ bucketStart, productType: REFUND_PRODUCT, transactions: 0, grossMills: 0n, netMills: 0n, refunds: 1, refundedNetMills: net });

const events = () => q(`
  select id::text as id, platform, kind, state, event_key, match_tier, is_historical, fan_id::text as fan_id,
    gross_mills::text as gross, net_mills::text as net, reversed_at, reversed_at_basis, resolve_reason, telegram_state,
    original_transaction_row_id::text as original, reversal_transaction_row_id::text as reversal, metadata
  from payment_reversals where platform_account_id = $1 order by id`, [pageId]).then((result) => result.rows);
const buckets = () => q(`
  select bucket_start, product_type, expected_refunds, expected_refunded_net_mills::text as expected_net, resolved_refunds,
    resolved_net_mills::text as resolved_net, status
  from fansly_refund_buckets where page_id = $1 order by bucket_start, product_type`, [pageId]).then((result) => result.rows);
const negatives = () => q(`
  select transaction_id, source, canonical_type::text as kind, gross_amount_mills::text as gross, creator_net_amount_mills::text as net,
    is_active, occurred_at
  from transactions where platform_account_id = $1 and transaction_id ~ ':(reversal|chargeback)$' order by id`, [pageId]).then((result) => result.rows);
const coverage = () => q(`
  select status, oldest_captured_at, newest_captured_at from capture_coverage
  where page_id = $1 and plane = 'refunds' and scope_ref = 'fansly_stats_refunds'`, [pageId]).then((result) => result.rows);

const detect = (execute: boolean) => detectFanslyRefunds(app, { pages: [{ id: pageId, label: "demo-fansly" }], from: null, execute });

describe("Fansly refunds from the creator statistics", () => {
  it("makes a day bucket's refund one unlinked event with no money, never counting the month's row again", async () => {
    const paid = await sale({ net: NET, at: SALE_AT });
    await stats("day", [revenueRow({ bucketStart: utcDay(SALE_AT.getTime()) }), refundDay(HISTORY_DAY)]);
    // The month repeats the day's refund: a second event from it would count the refund twice.
    await stats("month", [revenueRow({ bucketStart: new Date("2026-06-01T00:00:00.000Z"), productType: REFUND_PRODUCT, refunds: 1, refundedNetMills: NET })]);

    const first = await detect(true);
    expect(first.total).toMatchObject({ refundDays: 1, events: 1, eventsWithHints: 1 });
    expect(await buckets()).toEqual([{
      bucket_start: HISTORY_DAY, product_type: String(REFUND_PRODUCT), expected_refunds: 1, expected_net: String(NET),
      resolved_refunds: 0, resolved_net: "0", status: "unresolved",
    }]);
    const [event, ...more] = await events();
    expect(more).toEqual([]);
    expect(event).toMatchObject({
      platform: "fansly", kind: "refund", state: "unlinked", event_key: `fansly:2026-06-12:${REFUND_PRODUCT}:1`, match_tier: "none",
      is_historical: true, fan_id: null, gross: null, net: String(NET), reversed_at: HISTORY_DAY, reversed_at_basis: "day_bucket",
      resolve_reason: "fan_not_disclosed", telegram_state: "suppressed_backfill", original: null, reversal: null,
    });
    expect(event.metadata).toMatchObject({ refunds: 1, productType: String(REFUND_PRODUCT), candidateSales: [{ transactionId: paid.transactionId, netMills: String(NET) }] });
    // No money row: the ledger pairs a reversal with its sale, and Fansly named none.
    expect(await negatives()).toEqual([]);

    // Read again: the same bucket, the same one event.
    const again = await detect(true);
    expect(again.total.events).toBe(0);
    expect(await events()).toHaveLength(1);
  });

  it("hints only the sales of exactly that net in the 180 days before, newest first, none another event holds", async () => {
    const older = await sale({ net: NET, at: new Date(HISTORY_DAY.getTime() - 200 * DAY_MS) });
    const other = await sale({ net: NET + 1n, at: SALE_AT });
    const first = await sale({ net: NET, at: new Date(HISTORY_DAY.getTime() - 60 * DAY_MS) });
    const latest = await sale({ net: NET, at: SALE_AT, kind: "tip" });
    await stats("day", [refundDay(HISTORY_DAY)]);
    await detect(true);
    const hints = ((await events())[0]!.metadata as { candidateSales: Array<{ transactionId: string; kind: string }> }).candidateSales;
    expect(hints.map((hint) => hint.transactionId)).toEqual([latest.transactionId, first.transactionId]);
    expect(hints[0]!.kind).toBe("tip");
    expect(hints.map((hint) => hint.transactionId)).not.toContain(older.transactionId);
    expect(hints.map((hint) => hint.transactionId)).not.toContain(other.transactionId);
  });

  it("writes nothing on a dry run; --execute records the history quietly and leaves the lane's receipt", async () => {
    await sale({ net: NET, at: SALE_AT });
    const oldestDay = new Date("2026-04-01T00:00:00.000Z");
    await stats("day", [revenueRow({ bucketStart: oldestDay }), refundDay(HISTORY_DAY)]);

    const dry = await detect(false);
    expect(dry).toMatchObject({ mode: "dry_run", total: { pages: 1, refundDays: 1, events: 1, eventsWithHints: 1 } });
    expect(dry.pages[0]!.buckets[0]!.created).toMatchObject({ eventId: null, eventKey: `fansly:2026-06-12:${REFUND_PRODUCT}:1`, isHistorical: true });
    expect(await events()).toEqual([]);
    expect(await buckets()).toEqual([]);
    expect(await coverage()).toEqual([]);
    expect((await q("select count(*)::int as n from audit_events where event_type = 'admin.reversals_detect'")).rows[0].n).toBe(0);

    const done = await detect(true);
    expect(done).toMatchObject({ mode: "execute", total: { events: 1 } });
    expect((await events())[0]).toMatchObject({ state: "unlinked", is_historical: true, telegram_state: "suppressed_backfill" });
    const [receipt] = await coverage();
    expect(receipt).toMatchObject({ status: "window_captured", oldest_captured_at: oldestDay });
    expect(receipt!.newest_captured_at).not.toBeNull();
    expect((await q("select count(*)::int as n from audit_events where event_type = 'admin.reversals_detect'")).rows[0].n).toBe(1);
  });
});

describe("the owner's reversals link", () => {
  it("ties a history day's refund to the sale: money on the statistics' day, the bucket resolved, the fan's badge, the custom's conflict", async () => {
    const paid = await sale({ net: NET, at: SALE_AT });
    const orderId = Number((await q("insert into custom_orders (page_id, fan_id, state, origin) values ($1, $2, 'at_model', 'workboard') returning id", [pageId, fanId])).rows[0].id);
    await q("insert into custom_order_payments (transaction_id, order_id) values ($1, $2)", [paid.id, orderId]);
    await stats("day", [refundDay(HISTORY_DAY)]);
    await detect(true);
    const eventId = Number((await events())[0]!.id);
    expect(await getPersonChargebackRisk(app.db, { fanId, pageId, realm: "live", allowedPageIds: null })).toBeNull();

    const linked = await linkPaymentReversal(app, { id: eventId, sale: paid.transactionId, reason: "сверил в Fansly" });
    expect(linked.event).toMatchObject({ state: "linked", matchTier: "fansly_unique_net", fanId, grossMills: GROSS, netMills: NET, isHistorical: true });
    expect(linked.event.metadata).toMatchObject({ refunds: 1, link: { by: "owner", reason: "сверил в Fansly", sale: paid.transactionId } });
    // The sale's own figures negated, on the statistics' day (before the cutoff: the ledger keeps it as history).
    expect(await negatives()).toEqual([{
      transaction_id: `${paid.transactionId}:reversal`, source: "fansly:refunds", kind: "refund", gross: String(-GROSS), net: String(-NET),
      is_active: true, occurred_at: HISTORY_DAY,
    }]);
    expect((await q("select is_active, gross_amount_mills::text as gross from transactions where id = $1", [paid.id])).rows[0]).toEqual({ is_active: true, gross: String(GROSS) });
    expect(await buckets()).toMatchObject([{ resolved_refunds: 1, resolved_net: String(NET), status: "resolved" }]);
    expect(linked.bucket).toMatchObject({ status: "resolved", created: null });
    expect(await getPersonChargebackRisk(app.db, { fanId, pageId, realm: "live", allowedPageIds: null }))
      .toMatchObject({ count: 1, onThisPageCount: 1, kind: "refund" });

    await runCustomOrderChecks(app, new Date());
    expect(await findMatterByKey(app.db, `custom.paid_conflict:K-${orderId}`)).toMatchObject({ state: "open", money: true });

    // Once linked, the event and the sale are taken: neither is linked again.
    await expect(linkPaymentReversal(app, { id: eventId, sale: paid.transactionId, reason: "again" })).rejects.toThrow(/is linked/);
    await stats("day", [refundDay(new Date(HISTORY_DAY.getTime() + DAY_MS))]);
    await detect(true);
    const second = Number((await events())[1]!.id);
    await expect(linkPaymentReversal(app, { id: second, sale: paid.transactionId, reason: "same sale" })).rejects.toThrow(/already held by event/);
    expect(await negatives()).toHaveLength(1);
  });

  it("refuses a sale of another page or one that does not count, writing nothing", async () => {
    const model = await createModel(app.db, { slug: "demo-other", name: "Demo Other" });
    const otherPage = (await createFanslyPage(app.db, { modelId: model!.id, label: "demo-fansly-2" }))!.id;
    const foreign = await upsertTransaction(app.db, {
      platformAccountId: otherPage, source: "fansly:rest", transactionId: "920000000000000001", rawType: "15001", canonicalType: "subscription",
      transactionState: "posted", rawStatus: "2", grossAmountMills: GROSS, sourceDestinationAmountMills: NET, creatorNetAmountMills: NET,
      fanId, occurredAt: SALE_AT,
    });
    const pending = await upsertTransaction(app.db, {
      platformAccountId: pageId, source: "fansly:rest", transactionId: "920000000000000002", rawType: "15001", canonicalType: "subscription",
      transactionState: "pending", rawStatus: "1", grossAmountMills: GROSS, sourceDestinationAmountMills: NET, creatorNetAmountMills: NET,
      fanId, occurredAt: SALE_AT,
    });
    await stats("day", [refundDay(HISTORY_DAY)]);
    await detect(true);
    const eventId = Number((await events())[0]!.id);
    await expect(linkPaymentReversal(app, { id: eventId, sale: foreign!.transactionId, reason: "x" })).rejects.toThrow(/No sale/);
    await expect(linkPaymentReversal(app, { id: eventId, sale: pending!.transactionId, reason: "x" })).rejects.toThrow(/does not count/);
    expect((await events())[0]).toMatchObject({ state: "unlinked", original: null });
    expect(await negatives()).toEqual([]);
  });

  it("splits a day of several refunds: the linked one resolves its sale, the rest stays one quiet event", async () => {
    const paid = await sale({ net: 4_000n, gross: 5_000n, at: SALE_AT });
    await stats("day", [revenueRow({ bucketStart: HISTORY_DAY, productType: REFUND_PRODUCT, transactions: 0, grossMills: 0n, netMills: 0n, refunds: 3, refundedNetMills: 10_000n })]);
    await detect(true);
    const [day] = await events();
    expect(day).toMatchObject({ net: "10000", state: "unlinked" });
    expect(day!.metadata).toMatchObject({ refunds: 3 });
    // A sum of three refunds is no sale's net: no hint by it.
    expect(day!.metadata.candidateSales).toBeUndefined();

    const linked = await linkPaymentReversal(app, { id: Number(day!.id), sale: paid.transactionId, reason: "сверил в Fansly" });
    expect(linked.bucket).toMatchObject({ status: "unresolved", resolvedRefunds: 1, resolvedNetMills: "4000", created: { refunds: 2, netMills: "6000" } });
    const after = await events();
    expect(after).toHaveLength(2);
    expect(after[1]).toMatchObject({ state: "unlinked", net: "6000", event_key: `fansly:2026-06-12:${REFUND_PRODUCT}:2`, telegram_state: "suppressed_backfill" });
  });
});

describe("the creator statistics' hourly pass", () => {
  it("reconciles the refund days it just wrote, leaves the receipt, and the owner's alert names the hint", async () => {
    const now = new Date(Date.UTC(2026, 11, 5, 9, 30));
    const window = trailingDays(now, 14);
    const refundAt = new Date(window.beforeMs - 2 * DAY_MS);
    const paid = await sale({ net: NET, at: new Date(refundAt.getTime() - 9 * DAY_MS) });
    const receivedAt = new Date(now.getTime() - 5_000);
    const input = {
      pageId,
      now,
      ownRef: null,
      work: { cursor: { stepIndex: 4 } },
      attempt: {},
      request: {
        spec: "stats.series",
        params: { family: "revenue", granularity: "day", afterMs: window.afterMs, beforeMs: window.beforeMs },
        step: { index: 4, window },
      },
      parsed: null,
      response: {
        family: "revenue",
        granularity: "day",
        afterBucket: window.afterMs,
        beforeBucket: window.beforeMs,
        rows: [
          { productType: SALE_PRODUCT, bucket: String(window.afterMs), transactions: 1, grossMills: 31_241, netMills: 24_993, refunds: 0, refundedGrossMills: 0, refundedNetMills: 0 },
          { productType: REFUND_PRODUCT, bucket: String(refundAt.getTime()), transactions: 0, grossMills: 0, netMills: 0, refunds: 1, refundedGrossMills: 0, refundedNetMills: 24_993 },
        ],
      },
      observation: { id: nextObservation++, receivedAt },
      fenced: false,
      page: {},
    } as unknown as ApplyInput;

    const result = await app.db.transaction(async (tx) => creatorStatsModule("account").apply(tx as unknown as Database, input));
    expect(result.counters).toMatchObject({ series_revenue_day: 2, fansly_refund_buckets: 1, fansly_refund_events_created: 1 });
    const [event] = await events();
    expect(event).toMatchObject({ state: "unlinked", is_historical: false, reversed_at: refundAt, reversed_at_basis: "day_bucket", telegram_state: "pending" });
    expect(await coverage()).toEqual([{ status: "window_captured", oldest_captured_at: new Date(window.afterMs), newest_captured_at: receivedAt }]);
    expect(await negatives()).toEqual([]);

    // The same answer again (the next hour): nothing new.
    const again = await app.db.transaction(async (tx) => creatorStatsModule("account").apply(tx as unknown as Database, input));
    expect(again.counters).not.toHaveProperty("fansly_refund_events_created");
    expect(await events()).toHaveLength(1);

    await getTelegramSettings(app.db);
    await updateTelegramSettings(app.db, { enabled: true });
    const sent: string[] = [];
    await runPaymentReversalAlerts(app, {
      now: () => new Date(),
      sender: async ({ text }) => { sent.push(text); return { status: "sent", chatId: "1", messageId: 1 }; },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Возврат · demo-fansly · Fansly");
    expect(sent[0]).toContain(`reversals link --id ${event!.id} --sale ${paid.transactionId}`);
  });

  it("never lets the lane cost the statistics: a month answer reconciles nothing", async () => {
    const now = new Date(Date.UTC(2026, 11, 5, 9, 30));
    const window = { afterMs: Date.UTC(2026, 5, 1), beforeMs: Date.UTC(2026, 10, 1) };
    const input = {
      pageId, now, ownRef: null, work: { cursor: { phase: "revenue_month", window: null, floorMs: Date.UTC(2026, 0, 1) } }, attempt: {},
      request: { spec: "stats.series", params: { family: "revenue", granularity: "month", ...window }, step: { phase: "revenue_month", window, floorMs: Date.UTC(2026, 0, 1) } },
      parsed: null,
      response: {
        family: "revenue", granularity: "month", afterBucket: window.afterMs, beforeBucket: window.beforeMs,
        rows: [{ productType: REFUND_PRODUCT, bucket: String(Date.UTC(2026, 5, 1)), transactions: 0, grossMills: 0, netMills: 0, refunds: 1, refundedGrossMills: 0, refundedNetMills: 24_993 }],
      },
      observation: { id: nextObservation++, receivedAt: now }, fenced: false, page: {},
    } as unknown as ApplyInput;
    const result = await app.db.transaction(async (tx) => creatorStatsModule("history").apply(tx as unknown as Database, input));
    expect(result.counters).toMatchObject({ series_revenue_month: 1 });
    expect(result.counters).not.toHaveProperty("fansly_refund_buckets");
    expect(await events()).toEqual([]);
    expect(await buckets()).toEqual([]);
  });
});

describe("a refund's debit in the wallet listing", () => {
  it("is never written as money: positive on the wire, it would count as an earning", async () => {
    const now = new Date(Date.UTC(2026, 11, 5, 9, 30));
    const item = (over: Record<string, unknown>) => ({
      walletId: "930000000000000001", accountId: "930000000000000002", correlationId: null, correlationAccountId: FAN_REF,
      destination: 2, amount: 31_241, destinationTax: 2000, destinationAmount: 24_993, newBalance: null, newBalance64: null,
      createdAt: now.getTime() - DAY_MS, updatedAt: null, status: 2, senderId: FAN_REF, receiverId: null, ...over,
    });
    const input = {
      pageId, now, ownRef: null,
      work: { cursor: {}, demand: { txIds: [] } },
      attempt: { admittedAt: now },
      request: { spec: "transactions.page", params: { limit: 50, offset: 0 } },
      parsed: {
        total: 2,
        itemViolation: null,
        data: [
          item({ transactionId: "930000000000000010", type: SALE_PRODUCT }),
          item({ transactionId: "930000000000000011", type: REFUND_PRODUCT, destination: 1, createdAt: now.getTime() - 1_000 }),
        ],
      },
      response: null,
      observation: { id: nextObservation++, receivedAt: now },
      fenced: false,
      page: {},
    } as unknown as ApplyInput;
    const result = await app.db.transaction(async (tx) => transactionsModule("head").apply(tx as unknown as Database, input));
    expect(result.counters).toMatchObject({ rows: 2, refund_debit_not_written: 1 });
    const written = await q("select transaction_id from transactions where platform_account_id = $1 order by id", [pageId]);
    expect(written.rows).toEqual([{ transaction_id: "930000000000000010" }]);
  });
});

describe("refundState of a Fansly page", () => {
  let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;

  afterAll(async () => {
    await server?.close();
  });

  type Answer = {
    items: Array<{ fields: Record<string, unknown> }>;
    capture: { scopeFieldStates: Record<string, { state: string }> };
    conclusion: { blockers: string[] };
  };

  async function chargebacks(): Promise<Answer> {
    const response = await server!.inject({
      method: "POST",
      url: "/api/v1/agent/pages/demo-fansly/datasets/chargebacks/query",
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: {
        from: new Date(Date.now() - 30 * DAY_MS).toISOString(),
        to: new Date().toISOString(),
        claim: { fields: ["refundState"], targets: "all_in_scope" },
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<Answer>();
  }

  it("goes not_captured, observed_empty, source_did_not_provide, present as the lane and the owner learn", async () => {
    const owner = await createUser(app.db, { username: "owner", role: "owner", passwordHash: null });
    await insertAgentKey(app.db, {
      name: "fansly-refunds", keyPrefix: TOKEN.slice(0, AGENT_KEY_TOKEN_PREFIX.length + 6), keyDigest: sha256Hex(TOKEN),
      capabilities: ["read:money", "read:datasets"], pageIds: [pageId], expiresAt: new Date(Date.now() + 30 * DAY_MS), createdBy: owner?.id ?? null,
    });
    await server?.close();
    server = await buildApiServer(app);
    await server.ready();

    const today = utcDay(Date.now());
    const paid = await sale({ net: NET, at: new Date(today.getTime() - 9 * DAY_MS) });
    await stats("day", [revenueRow({ bucketStart: new Date(today.getTime() - 60 * DAY_MS) }), revenueRow({ bucketStart: utcDay(Date.now() - 9 * DAY_MS) })]);

    // No receipt of the lane yet: never a false «no refunds».
    expect((await chargebacks()).capture.scopeFieldStates.refundState?.state).toBe("not_captured");

    await detect(true);
    const empty = await chargebacks();
    expect(empty.items).toEqual([]);
    expect(empty.capture.scopeFieldStates.refundState?.state).toBe("observed_empty");
    expect(empty.conclusion.blockers).not.toContain("field_state_insufficient");

    await stats("day", [refundDay(new Date(today.getTime() - 3 * DAY_MS))]);
    await detect(true);
    const unlinked = await chargebacks();
    expect(unlinked.items).toHaveLength(1);
    expect(unlinked.items[0]!.fields).toMatchObject({ platform: "fansly", kind: "refund", state: "unlinked", reversedAtBasis: "day_bucket", netMills: Number(NET) });
    expect(unlinked.capture.scopeFieldStates.refundState?.state).toBe("source_did_not_provide");

    await linkPaymentReversal(app, { id: Number(unlinked.items[0]!.fields.eventId), sale: paid.transactionId, reason: "сверил в Fansly" });
    const present = await chargebacks();
    expect(present.items[0]!.fields).toMatchObject({ state: "linked", fanRef: FAN_REF, originalTransactionRef: paid.transactionId });
    expect(present.capture.scopeFieldStates.refundState?.state).toBe("present");
    expect(present.conclusion.blockers).not.toContain("field_state_insufficient");
  });
});
