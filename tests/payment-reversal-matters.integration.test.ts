// 0454, the owner's matters of chargebacks and refunds, on real rows and the real server.
//
// A custom's payment taken back is the order's own matter (`custom.paid_conflict`, the owner's, money), for open and
// given orders alike and never a test page's; any other live event waits for the owner's look (`chargeback.review`)
// from $50.00 gross ($40.00 net without a gross) or whenever its sale paid a closed custom; the two never stand for one
// sale at once. «Проверено» (the owner's session, the owner's agent `chargeback.ack`) acknowledges the event and
// resolves its matter in one step; the review's pass never opens it again; a chatter, an agent key and the other realm
// get nothing. Synthetic pages, fans and sums only.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createModel,
  createOnlyFansPage,
  findMatterByKey,
  insertPaymentReversal,
  upsertTransaction,
  type InsertPaymentReversalInput,
} from "@agency_hub_core/db";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { issueOwnerAgentKey } from "../apps/runtime/src/services/agent-keys.ts";
import { createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { runCustomOrderChecks } from "../apps/runtime/src/services/custom-orders/checks.ts";
import { agentOpenMatter } from "../apps/runtime/src/services/matters.ts";
import { reconcilePaymentReversalMatters } from "../apps/runtime/src/services/payment-reversal-matters.ts";
import { voidPaymentReversal } from "../apps/runtime/src/services/payment-reversals.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const AUDIT = { source: "cli" } as const;
const NOW = new Date("2026-12-05T12:00:00.000Z");
const HOUR = 3_600_000;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
const cookies: Record<string, string> = {};
let ownerKey = "";
let boss = 0;
let livePage = 0;
let testPage = 0;
let fanId = 0;
let nextRef = 8_800_000_000;
let nextEvent = 1;

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);

async function sale(pageId: number, gross: bigint, net: bigint): Promise<{ id: number; transactionId: string }> {
  const transactionId = String(nextRef++);
  const row = await upsertTransaction(app.db, {
    platformAccountId: pageId, source: "chatspace:ws", transactionId, rawType: "synthetic", canonicalType: "message_purchase",
    transactionState: "posted", rawStatus: "done", grossAmountMills: gross, sourceDestinationAmountMills: gross,
    creatorNetAmountMills: net, fanId, senderId: "700100", correlationAccountId: "700100", occurredAt: new Date(NOW.getTime() - 48 * HOUR),
  });
  return { id: row!.id, transactionId };
}

/** The sale's chargeback row as the reversal writer leaves it: counted beside a counted sale, its figures negated. */
async function chargebackRow(pageId: number, of: { id: number; transactionId: string }, gross: bigint, net: bigint, active = true): Promise<number> {
  const row = await upsertTransaction(app.db, {
    platformAccountId: pageId, source: "chatspace:ws", transactionId: `${of.transactionId}:chargeback`, rawType: "reversal",
    canonicalType: "chargeback", transactionState: "posted", rawStatus: "reversal", grossAmountMills: -gross,
    sourceDestinationAmountMills: -gross, creatorNetAmountMills: -net, fanId, occurredAt: new Date(NOW.getTime() - 2 * HOUR),
    ...(active ? {} : { suppressAs: "reversal_without_settled_original" as const }),
  });
  return row!.id;
}

async function reversal(pageId: number, over: Partial<InsertPaymentReversalInput>): Promise<number> {
  const id = nextEvent++;
  const event = await insertPaymentReversal(app.db, {
    pageId, platform: "onlyfans", kind: "chargeback", eventKey: `test:${id}:${nextRef++}`, providerEventRef: null, state: "linked",
    matchTier: "exact_id", isHistorical: false, fanId, originalRowId: null, reversalRowId: null, grossMills: 60_000n, netMills: 48_000n,
    saleAt: new Date(NOW.getTime() - 48 * HOUR), reversedAt: new Date(NOW.getTime() - 2 * HOUR), reversedAtBasis: "platform",
    firstSeenAt: new Date(NOW.getTime() - HOUR), source: "ofapi", proofObservationId: null, resolveReason: null, nextResolveAt: null,
    telegramState: "sent", telegramNextAttemptAt: null, metadata: {}, ...over,
  });
  return event.id;
}

async function order(pageId: number, state: string, saleRowId: number | null): Promise<number> {
  const givenAt = state === "given" || state === "closed" ? NOW : null;
  const id = Number((await q("insert into custom_orders (page_id, fan_id, state, given_at, origin) values ($1, $2, $3, $4, 'workboard') returning id", [pageId, fanId, state, givenAt])).rows[0].id);
  if (saleRowId !== null) await q("insert into custom_order_payments (transaction_id, order_id) values ($1, $2)", [saleRowId, id]);
  return id;
}

const matter = (key: string) => findMatterByKey(app.db, key);
const review = (eventId: number) => matter(`chargeback.review:${eventId}`);
const conflict = (orderId: number) => matter(`custom.paid_conflict:K-${orderId}`);

const asSession = (who: string, method: "POST", url: string) => server!.inject({ method, url, headers: { cookie: cookies[who]! } });
const ownerCall = (op: string, args: Record<string, unknown>) => server!.inject({
  method: "POST",
  url: "/api/v1/owner-agent/call",
  headers: { authorization: `Bearer ${ownerKey}`, "x-hub-owner-reason": encodeURIComponent("разбираю чарджбэки") },
  payload: { op, args },
});

describe("the owner's matters of chargebacks and refunds", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "boss", role: "owner", password: "boss-password-for-tests" }, AUDIT);
    await createUserAccount(app, { username: "anna", role: "chatter" }, AUDIT);
    await setUserPassword(app, { userId: await fixtureUserId(app, "anna"), password: "anna-password-for-tests" }, AUDIT);
    boss = await fixtureUserId(app, "boss");
    const model = await createModel(app.db, { slug: "demo-model", name: "Demo Model" });
    livePage = (await createOnlyFansPage(app.db, { modelId: model!.id, label: "demo-of" }))!.id;
    // The test realm's page: its model is a test model from birth (0414).
    const testModel = Number((await q("insert into models (slug, name, is_test) values ('t-demo', 'T Demo', true) returning id")).rows[0].id);
    testPage = (await createOnlyFansPage(app.db, { modelId: testModel, label: "t-demo-of" }))!.id;
    fanId = Number((await q("insert into fans (platform, platform_user_id, username) values ('onlyfans', '700100', 'synthetic_fan') returning id")).rows[0].id);

    server = await buildApiServer(app);
    await server.ready();
    for (const user of ["boss", "anna"]) {
      const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: user, password: `${user}-password-for-tests` } });
      expect(login.statusCode, login.body).toBe(200);
      const header = login.headers["set-cookie"];
      cookies[user] = String(Array.isArray(header) ? header[0] : header).split(";")[0]!;
    }
    ownerKey = (await issueOwnerAgentKey(app, { name: "owner-desk-reversals", ownerLogin: "boss", expiresInDays: 30 }, { source: "cli", actorUserId: boss })).token;
  }, 180_000);

  afterAll(async () => {
    await server?.close();
    await testDb?.stop();
  });

  it("opens a review from $50.00 gross, $40.00 net without a gross, a closed custom's at any sum; never history or a test page", async (context) => {
    if (!testDb) return context.skip();
    const under = await reversal(livePage, { grossMills: 49_999n });
    const at = await reversal(livePage, { grossMills: 50_000n });
    const netUnder = await reversal(livePage, { state: "unlinked", grossMills: null, netMills: 39_999n });
    const netAt = await reversal(livePage, { state: "unlinked", grossMills: null, netMills: 40_000n });
    const history = await reversal(livePage, { grossMills: 90_000n, isHistorical: true, telegramState: "suppressed_backfill" });
    const test = await reversal(testPage, { grossMills: 90_000n, telegramState: "suppressed_test_realm" });
    const bounce = await reversal(livePage, { state: "sale_not_counted", grossMills: 90_000n });
    const merged = await reversal(livePage, { state: "merged", grossMills: 90_000n });
    // A sale that never counted, of a custom already closed: the owner looks at it whatever the sum.
    const smallSale = await sale(livePage, 5_000n, 4_000n);
    await chargebackRow(livePage, smallSale, 5_000n, 4_000n, false);
    const closedBounce = await reversal(livePage, { state: "sale_not_counted", grossMills: 5_000n, netMills: 4_000n, originalRowId: smallSale.id });
    await order(livePage, "closed", smallSale.id);

    await reconcilePaymentReversalMatters(app, NOW);
    const opened = async (id: number) => (await review(id))?.state ?? "none";
    expect({
      under: await opened(under), at: await opened(at), netUnder: await opened(netUnder), netAt: await opened(netAt),
      history: await opened(history), test: await opened(test), bounce: await opened(bounce), merged: await opened(merged),
      closedBounce: await opened(closedBounce),
    }).toEqual({
      under: "none", at: "open", netUnder: "none", netAt: "open", history: "none", test: "none", bounce: "none", merged: "none", closedBounce: "open",
    });
    expect(await review(at)).toMatchObject({ source: "server", owner: { role: "owner" }, money: true, pageIds: [livePage] });
    expect((await review(closedBounce))?.title).toMatch(/закрытому кастому K-\d+/u);
  });

  it("keeps one matter per taken-back custom payment: the order's while it stands on it, the review's once it does not", async (context) => {
    if (!testDb) return context.skip();
    const paid = await sale(livePage, 60_000n, 48_000n);
    const negative = await chargebackRow(livePage, paid, 60_000n, 48_000n);
    const event = await reversal(livePage, { grossMills: 60_000n, originalRowId: paid.id, reversalRowId: negative });
    const orderId = await order(livePage, "at_model", paid.id);

    await runCustomOrderChecks(app, NOW);
    await reconcilePaymentReversalMatters(app, NOW);
    expect(await conflict(orderId)).toMatchObject({ state: "open", owner: { role: "owner" }, money: true, link: `/workboard/customs/K-${orderId}` });
    expect(await review(event)).toBeNull();

    // The owner's word on the payment settles the order: its matter goes, the event waits for the owner's look.
    await q(`update custom_orders set paid_word = '{"kind":"gift"}'::jsonb where id = $1`, [orderId]);
    await runCustomOrderChecks(app, NOW);
    await reconcilePaymentReversalMatters(app, NOW);
    expect(await conflict(orderId)).toMatchObject({ state: "closed", closedHow: "cause_gone" });
    expect((await review(event))?.state).toBe("open");

    // Given, no word: the order's matter again (a given order is read apart), the review gives way.
    await q("update custom_orders set paid_word = null, state = 'given', state_at = $2, given_at = $2 where id = $1", [orderId, NOW]);
    await runCustomOrderChecks(app, NOW);
    await reconcilePaymentReversalMatters(app, NOW);
    expect((await conflict(orderId))?.state).toBe("open");
    expect(await review(event)).toMatchObject({ state: "closed", closedHow: "cause_gone" });

    // The reversal voided (a won dispute): nothing stands against the order any more, and no review opens.
    await voidPaymentReversal(app, { id: event, reason: "спор выигран", now: NOW });
    await runCustomOrderChecks(app, NOW);
    await reconcilePaymentReversalMatters(app, NOW);
    expect(await conflict(orderId)).toMatchObject({ state: "closed", closedHow: "cause_gone" });
    expect((await review(event))?.state).toBe("closed");
  });

  it("opens no order's matter for a test page's custom", async (context) => {
    if (!testDb) return context.skip();
    const paid = await sale(testPage, 60_000n, 48_000n);
    await chargebackRow(testPage, paid, 60_000n, 48_000n);
    const orderId = await order(testPage, "at_model", paid.id);
    await runCustomOrderChecks(app, NOW);
    expect(await conflict(orderId)).toBeNull();
  });

  it("acknowledges an event and resolves its review in one step; the pass never opens it again", async (context) => {
    if (!testDb) return context.skip();
    const event = await reversal(livePage, { grossMills: 75_000n });
    await reconcilePaymentReversalMatters(app, NOW);
    expect((await review(event))?.state).toBe("open");

    expect((await asSession("anna", "POST", `/api/v1/payment-reversals/${event}/ack`)).statusCode).toBe(403);
    const acked = await asSession("boss", "POST", `/api/v1/payment-reversals/${event}/ack`);
    expect(acked.statusCode, acked.body).toBe(200);
    expect(acked.json()).toMatchObject({ event: { id: event, state: "linked" }, matter: { key: `chargeback.review:${event}`, transition: "closed" } });
    expect(await review(event)).toMatchObject({ state: "closed", closedHow: "resolved" });
    const row = (await q("select acknowledged_at, acknowledged_by_user_id from payment_reversals where id = $1", [event])).rows[0]!;
    expect([row.acknowledged_at !== null, Number(row.acknowledged_by_user_id)]).toEqual([true, boss]);

    await reconcilePaymentReversalMatters(app, new Date(NOW.getTime() + HOUR));
    expect((await review(event))?.state).toBe("closed");
    const again = await asSession("boss", "POST", `/api/v1/payment-reversals/${event}/ack`);
    expect(again.json()).toMatchObject({ matter: { transition: "unchanged" } });

    // The other realm's event answers as one that does not exist; a missing one too.
    const test = await reversal(testPage, { grossMills: 90_000n });
    expect((await asSession("boss", "POST", `/api/v1/payment-reversals/${test}/ack`)).statusCode).toBe(404);
    expect((await asSession("boss", "POST", "/api/v1/payment-reversals/987654321/ack")).statusCode).toBe(404);
  });

  it("lets the owner's agent acknowledge by the event's number, never close the review as a matter, never an agent key open one", async (context) => {
    if (!testDb) return context.skip();
    const event = await reversal(livePage, { grossMills: 80_000n });
    await reconcilePaymentReversalMatters(app, NOW);
    const closeAsMatter = await ownerCall("matter.close", { key: `chargeback.review:${event}`, how: "resolved" });
    expect(closeAsMatter.statusCode).toBe(409);
    expect((await review(event))?.state).toBe("open");

    const acked = await ownerCall("chargeback.ack", { eventId: event });
    expect(acked.statusCode, acked.body).toBe(200);
    expect(acked.json().result).toMatchObject({ event: { id: event }, matter: { transition: "closed" } });
    expect(await review(event)).toMatchObject({ state: "closed", closedHow: "resolved" });
    const by = (await q("select acknowledged_by_user_id from payment_reversals where id = $1", [event])).rows[0]!;
    expect(Number(by.acknowledged_by_user_id)).toBe(boss);

    await expect(agentOpenMatter(app, { principal: { kind: "agent", agentKeyId: 1 } as never, pages: [] }, {
      key: `chargeback.review:${event}`, kind: "chargeback.review", title: "x", owner: { role: "owner" },
    })).rejects.toMatchObject({ statusCode: 409 });
  });
});
