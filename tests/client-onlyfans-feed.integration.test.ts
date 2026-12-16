import { createHash } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { clientOnlyfansFeedResponseSchema, clientOnlyfansPollResponseSchema, errorResponseSchema, type ClientOnlyfansFeedResponse } from "@agency_hub_core/contracts";
import {
  createModel,
  createOnlyFansPage,
  insertObservation,
  listOnlyfansFeedMoneyObservations,
  listStalePendingOfapiTransactions,
  recordOnlyfansFeedDeepPass,
  recordOnlyfansFeedPollPass,
  takeOnlyfansFeedPoll,
  upsertCaptureCoverage,
  upsertFans,
} from "@agency_hub_core/db";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { assignPageToUser, createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { runCanonicalization } from "../apps/runtime/src/services/canonicalize-driver.ts";
import { settleOnlyfansFeedPendings, takeOnlyfansFeedMoney } from "../apps/runtime/src/services/client-onlyfans-feed.ts";
import { runOfapiPendingReconcile } from "../apps/runtime/src/services/ofapi-pending-reconcile.ts";
import { runMessageArchiveProjection } from "../apps/runtime/src/services/projections/message-archive.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// onlyfans-feed-v1: what a chatter's ChatSpace already received, as a route.
//   POST /api/v1/client/pages/:pageLabel/onlyfans-feed   (clientOnlyfansFeed)
// On real rows: each accepted record is journaled under the person, a repeat writes
// nothing, a socket message is news for the page's chats and a history page's
// is not, and money — held until the page's writer is `chatspace`, then
// replayed — counts one purchase once however many ways it was seen.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const PASSWORDS = { owner: "owner-secret", grisha: "grisha-secret", "chatspace-server": "server-secret" } as const;
const AUDIT = { source: "cli" } as const;
const EXTENSION_VERSION = "chat-extension/3.15.0";
const CREATOR = "433999001";
const HOST = "onlymonster:36408";
const FAN = "518588958";

type ApiServer = Awaited<ReturnType<typeof buildApiServer>>;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: ApiServer | null = null;
let ownerCookie = "";
let grishaToken = "";
let serverToken = "";
let pageId = 0;
let seq = 7_200_000_000;
const nextId = () => String(++seq);
const now = () => new Date().toISOString();

const query = <Row extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  testDb!.pool.query<Row>(text, values).then((result) => result.rows);

function report(records: readonly Record<string, unknown>[], token = grishaToken, creatorRef = CREATOR) {
  return server!.inject({
    method: "POST",
    url: "/api/v1/client/pages/lora-of/onlyfans-feed",
    headers: { authorization: `Bearer ${token}`, "x-client-version": EXTENSION_VERSION },
    payload: { hostAccountRef: HOST, creatorRef, records },
  });
}

async function ok(records: readonly Record<string, unknown>[], token = grishaToken): Promise<ClientOnlyfansFeedResponse> {
  const response = await report(records, token);
  expect(response.statusCode, response.body).toBe(200);
  return clientOnlyfansFeedResponseSchema.parse(response.json());
}

const serverOk = (records: readonly Record<string, unknown>[]) => ok(records, serverToken);

function poll(token: string, passed?: Record<string, unknown>) {
  return server!.inject({
    method: "POST",
    url: "/api/v1/client/pages/lora-of/onlyfans-feed/poll",
    headers: { authorization: `Bearer ${token}`, "x-client-version": EXTENSION_VERSION },
    payload: { hostAccountRef: HOST, creatorRef: CREATOR, ...(passed === undefined ? {} : { passed }) },
  });
}

async function serverPoll(passed?: Record<string, unknown>) {
  const response = await poll(serverToken, passed);
  expect(response.statusCode, response.body).toBe(200);
  return clientOnlyfansPollResponseSchema.parse(response.json());
}

const leases = () => query("select * from onlyfans_feed_poll_leases where platform_account_id = $1", [pageId]);

const message = (over: Record<string, unknown> = {}) => ({
  kind: "message", messageRef: nextId(), fanRef: FAN, fromFan: true, sentAt: now(), observedAt: now(), via: "socket",
  textHtml: "<p>hey there</p>", price: null, isFree: true, isOpened: null, isNew: true, isTip: false, tipText: null,
  mediaCount: 0, media: [], automatic: false, changedAt: null,
  fan: {
    username: "u518588958", name: "Mike", displayName: null, subscribedOn: true, subscribedOnExpiredNow: false,
    subscribeAt: null, expiredAt: null, renewedAt: null, subscriptionStatus: null, subscribePrice: null, regularPrice: null, spend: null,
  },
  ...over,
});
const tip = (over: Record<string, unknown> = {}) => ({ kind: "tip", fanRef: FAN, tipRef: nextId(), amountGross: 5, observedAt: now(), ...over });
const ledger = (over: Record<string, unknown> = {}) => ({
  kind: "ledger", transactionRef: `om${nextId()}`, fanRef: FAN, createdAt: now(), amountGross: 5, amountNet: 4,
  description: "Tip from Mike", status: null, observedAt: now(), ...over,
});

const money = () => query<{ transaction_id: string; source: string; gross: string; net: string; canonical_type: string; is_active: boolean }>(
  `select transaction_id, source, gross_amount_mills::text as gross, creator_net_amount_mills::text as net, canonical_type::text, is_active
   from transactions where platform_account_id = $1 order by id`,
  [pageId],
);
const setWriter = (writer: string | null) => testDb!.pool.query("update pages set transactions_writer = $1 where id = $2", [writer, pageId]);

describe("the OnlyFans feed route", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "owner", role: "owner", password: PASSWORDS.owner }, AUDIT);
    await createUserAccount(app, { username: "grisha", role: "chatter" }, AUDIT);
    const grisha = await fixtureUserId(app, "grisha");
    await setUserPassword(app, { userId: grisha, password: PASSWORDS.grisha }, AUDIT);
    const lora = await createModel(app.db, { slug: "lora", name: "Lora" });
    pageId = (await createOnlyFansPage(app.db, { modelId: lora!.id, label: "lora-of" }))!.id;
    await testDb.pool.query("update pages set external_page_id = $1 where id = $2", [CREATOR, pageId]);
    await assignPageToUser(app, { userId: grisha, pageLabel: "lora-of" }, AUDIT);
    await createUserAccount(app, { username: "chatspace-server", role: "chatter" }, AUDIT);
    const steady = await fixtureUserId(app, "chatspace-server");
    await setUserPassword(app, { userId: steady, password: PASSWORDS["chatspace-server"] }, AUDIT);
    await assignPageToUser(app, { userId: steady, pageLabel: "lora-of" }, AUDIT);

    server = await buildApiServer(app);
    await server.ready();
    const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "owner", password: PASSWORDS.owner } });
    const header = login.headers["set-cookie"];
    ownerCookie = (Array.isArray(header) ? header[0] : header)!.split(";")[0]!;
    const tokenOf = async (username: keyof typeof PASSWORDS) => {
      const signIn = await server!.inject({
        method: "POST",
        url: "/api/v1/auth/device-tokens/password",
        headers: { "x-client-version": EXTENSION_VERSION },
        payload: { username, password: PASSWORDS[username], label: "Firefox · ChatSpace", mode: "active", client: "chat-extension" },
      });
      expect(signIn.statusCode, signIn.body).toBe(200);
      return signIn.json<{ token: string }>().token;
    };
    grishaToken = await tokenOf("grisha");
    serverToken = await tokenOf("chatspace-server");
    const patched = await server.inject({
      method: "PATCH",
      url: "/api/v1/admin/config",
      headers: { cookie: ownerCookie },
      payload: { patches: [{ key: "chatExtensionEnabled", value: true }, { key: "chatExtensionFeatures", value: JSON.stringify({ "*": { ofFeed: true, ofPoll: true } }) }] },
    });
    expect(patched.statusCode, patched.body).toBe(200);
  }, 120_000);

  beforeEach((context) => {
    if (!testDb || !server) context.skip();
  });

  afterAll(async () => {
    await server?.close();
    await testDb?.stop();
  });

  it("journals each record under the person and makes a socket message news, a history page's not", async () => {
    const live = message();
    expect(await ok([live])).toMatchObject({ taken: 1, duplicates: 0 });
    // Another tab reports the same message the same way: nothing changes.
    expect(await ok([{ ...live, observedAt: now(), via: "history" }])).toMatchObject({ taken: 0, duplicates: 1 });
    const older = message({ via: "history", sentAt: new Date(Date.now() - 3_600_000).toISOString() });
    expect(await ok([older])).toMatchObject({ taken: 1 });

    const [thread] = await query<{ unread_count: number; last_message_id: string; partner_username: string | null }>(
      "select unread_count, last_message_id, partner_username from page_dm_threads where platform_account_id = $1 and platform_conversation_id = $2",
      [pageId, FAN],
    );
    expect(thread).toEqual({ unread_count: 1, last_message_id: live.messageRef, partner_username: "u518588958" });
    const journal = await query<{ actor_principal_id: string; producer: string }>(
      "select actor_principal_id::text, producer from observations where kind = 'client.onlyfans_feed.v1' and account_id = $1",
      [pageId],
    );
    expect(journal).toHaveLength(2);
    expect(new Set(journal.map((row) => row.producer))).toEqual(new Set(["chat-extension@3.15.0"]));
    expect(new Set(journal.map((row) => row.actor_principal_id)).size).toBe(1);

    // The chat list's own count wins.
    expect(await ok([{ kind: "chat", fanRef: FAN, unreadCount: 0, lastMessageRef: live.messageRef, observedAt: now() }])).toMatchObject({ taken: 1 });
    const [read] = await query<{ unread_count: number }>("select unread_count from page_dm_threads where platform_account_id = $1", [pageId]);
    expect(read!.unread_count).toBe(0);
  });

  it("reaches the archive the AI context and the feed read, with OFAPI's own event key", async () => {
    const sent = message({ fromFan: false, fan: null, textHtml: "<p>miss you</p>", price: 12.5, isFree: false, isOpened: false, mediaCount: 2,
      media: [{ ref: "77", type: "photo", canView: true, duration: null }, { ref: "78", type: "video", canView: true, duration: 12 }] });
    expect(await ok([sent])).toMatchObject({ taken: 1 });
    await runCanonicalization(app, {});
    await runMessageArchiveProjection(app, { accountId: pageId });
    const [archived] = await query<{ text_plain: string; is_sent_by_me: boolean; price_mills: string; is_opened: boolean; media: number; origin_class: string }>(
      `select text_plain, is_sent_by_me, price_mills::text, is_opened, jsonb_array_length(media_metadata) as media, origin_class
       from message_archive where account_id = $1 and message_ref = $2`,
      [pageId, sent.messageRef],
    );
    expect(archived).toEqual({ text_plain: "miss you", is_sent_by_me: true, price_mills: "12500", is_opened: false, media: 2, origin_class: "chatspace_feed" });
    const keys = await query<{ dedup_key: string }>("select dedup_key from domain_event_keys where account_id = $1 and dedup_key like $2", [pageId, `%${sent.messageRef}%`]);
    expect(keys.map((row) => row.dedup_key)).toContain(`msg:sent:${sent.messageRef}`);

    // The fan bought it: the archive and the page's chats know.
    expect(await serverOk([{ kind: "ppv", fanRef: FAN, contentType: "message", contentRef: sent.messageRef, priceGross: 12.5, observedAt: now() }])).toMatchObject({ taken: 0, held: 1 });
    await runCanonicalization(app, {});
    await runMessageArchiveProjection(app, { accountId: pageId });
    const [opened] = await query<{ is_opened: boolean }>("select is_opened from message_archive where account_id = $1 and message_ref = $2", [pageId, sent.messageRef]);
    expect(opened!.is_opened).toBe(true);
    const [bought] = await query<{ purchased_at: Date | null }>(
      "select purchased_at from page_dm_messages where platform_account_id = $1 and platform_message_id = $2", [pageId, sent.messageRef],
    );
    expect(bought!.purchased_at).not.toBeNull();
  });

  it("keeps materialized text, identity and time when a later ChatSpace read changes price and opened state", async () => {
    const sent = message({ fromFan: false, fan: null, textHtml: "<p>original</p>", price: 10, isOpened: false, isFree: false });
    const archived = async () => {
      await runCanonicalization(app, {});
      await runMessageArchiveProjection(app, { accountId: pageId });
      return query(
        `select conversation_ref, fan_native_id, sender_role, is_sent_by_me, occurred_at, text_plain, text_html,
                price_mills::text, is_opened, jsonb_array_length(media_metadata) as media, is_tip
         from message_archive where account_id = $1 and message_ref = $2`, [pageId, sent.messageRef],
      );
    };
    const original = {
      conversation_ref: FAN, fan_native_id: FAN, sender_role: "model", is_sent_by_me: true,
      occurred_at: new Date(sent.sentAt), text_plain: "original", text_html: sent.textHtml,
    };
    expect(await ok([sent])).toMatchObject({ taken: 1 });
    expect(await archived()).toEqual([{ ...original, price_mills: "10000", is_opened: false, media: 0, is_tip: false }]);
    expect(await ok([{
      ...sent, via: "history", fanRef: nextId(), fromFan: true, textHtml: "<p>replacement</p>",
      sentAt: new Date(Date.now() - 3_600_000).toISOString(), observedAt: now(), changedAt: now(),
      price: 15, isOpened: true, isTip: true, mediaCount: 1, media: [{ ref: "78", type: "photo", canView: true, duration: null }],
    }])).toMatchObject({ taken: 1 });
    expect(await archived()).toEqual([{ ...original, price_mills: "15000", is_opened: true, media: 1, is_tip: true }]);
  });

  it("hydrates a deletion stub and accepts the first material reading after message.sent", async () => {
    const sent = message({ fromFan: false, fan: null, via: "history", sentAt: new Date(Date.now() - 3_600_000).toISOString() });
    const project = async () => {
      await runCanonicalization(app, {});
      await runMessageArchiveProjection(app, { accountId: pageId });
      return query(
        `select content_pending, deleted_at is not null as deleted, text_html, is_sent_by_me, occurred_at
         from message_archive where account_id = $1 and message_ref = $2`, [pageId, sent.messageRef],
      );
    };
    expect(await serverOk([{ kind: "deleted", messageRef: sent.messageRef, observedAt: now() }])).toMatchObject({ taken: 1 });
    expect(await project()).toMatchObject([{ content_pending: true, deleted: true }]);
    expect(await ok([sent])).toMatchObject({ taken: 1 });
    expect(await project()).toEqual([{
      content_pending: false, deleted: true, text_html: sent.textHtml, is_sent_by_me: true, occurred_at: new Date(sent.sentAt),
    }]);
  });

  it("keeps the price and the media of a PPV when the chat list then shows it as the chat's last message", async () => {
    // 31.10: a chat list's head (no price, no media) overwrote 7 PPV prices of lora-vip-of in one batch.
    const sent = message({ fromFan: false, fan: null, textHtml: "<p>just for you</p>", price: 25, isFree: false, isOpened: false, mediaCount: 1,
      media: [{ ref: "91", type: "video", canView: true, duration: 30 }] });
    expect(await ok([sent])).toMatchObject({ taken: 1 });
    expect(await ok([{ ...sent, via: "chat_list", observedAt: now(), price: null, isFree: null, mediaCount: 0, media: [] }])).toMatchObject({ taken: 1 });
    await runCanonicalization(app, {});
    await runMessageArchiveProjection(app, { accountId: pageId });
    const [archived] = await query<{ price_mills: string | null; media: number }>(
      "select price_mills::text, jsonb_array_length(media_metadata) as media from message_archive where account_id = $1 and message_ref = $2",
      [pageId, sent.messageRef],
    );
    expect(archived).toEqual({ price_mills: "25000", media: 1 });
  });

  it("keeps a fan's known subscription prices when a later read gives none, and takes a free one as 0", async () => {
    const fanRef = "700000201";
    const fan = (over: Record<string, unknown> = {}) => ({
      kind: "fan", fanRef, observedAt: now(),
      username: "u700000201", name: "Sam", displayName: null, subscribedOn: true, subscribedOnExpiredNow: false,
      subscribeAt: null, expiredAt: null, renewedAt: null, subscriptionStatus: null, subscribePrice: null, regularPrice: null, spend: null,
      ...over,
    });
    const prices = async () => (await query<{ price: string; renew: string }>(
      `select price_mills::text as price, renew_price_mills::text as renew
       from page_subscriptions where platform_account_id = $1 and platform_subscription_id = $2`,
      [pageId, fanRef],
    ))[0];

    // A new subscription without prices starts at 0 (the columns are NOT NULL).
    expect(await ok([fan()])).toMatchObject({ taken: 1 });
    expect(await prices()).toEqual({ price: "0", renew: "0" });
    expect(await ok([fan({ subscribePrice: 9.99, regularPrice: 14.99 })])).toMatchObject({ taken: 1 });
    expect(await prices()).toEqual({ price: "9990", renew: "14990" });
    // A later read that names no price keeps both.
    expect(await ok([fan({ subscriptionStatus: "Active" })])).toMatchObject({ taken: 1 });
    expect(await prices()).toEqual({ price: "9990", renew: "14990" });
    // A free price is known: 0; the renew price it does not name stays.
    expect(await ok([fan({ subscribePrice: 0 })])).toMatchObject({ taken: 1 });
    expect(await prices()).toEqual({ price: "0", renew: "14990" });
  });

  it("refuses a chatter before creating a lease, even for an out-of-turn read", async () => {
    expect((await poll(grishaToken)).statusCode).toBe(403);
    const at = new Date();
    expect(await takeOnlyfansFeedPoll(app.db, {
      pageId, userId: await fixtureUserId(app, "grisha"), server: false, now: at, everyMs: 600_000, serverHoldMs: 900_000, awaitedSince: at,
    })).toEqual({ granted: false, holder: null, cursors: { subscribers: null, ledger: null }, nextAt: at, deep: false });
    expect(await leases()).toEqual([]);
  });

  it("keeps polling and reports server-only even after the last server sighting expires", async () => {
    expect(await serverPoll()).toMatchObject({ granted: true, holder: "server", cursors: { subscribers: null } });
    await testDb!.pool.query(
      `update onlyfans_feed_poll_leases set next_at = now() - interval '1 second', server_seen_at = now() - interval '20 minutes'
       where platform_account_id = $1`, [pageId],
    );
    const before = await leases();
    const passed = { subscribers: true, ledger: true };
    expect((await poll(grishaToken)).statusCode).toBe(403);
    expect((await poll(grishaToken, passed)).statusCode).toBe(403);
    expect((await poll(grishaToken, { ...passed, deep: { ledgerOldestAt: now(), ledgerPages: 1 } })).statusCode).toBe(403);
    expect(await leases()).toEqual(before);
    expect(await serverPoll()).toMatchObject({ granted: true, holder: "server" });

    // What the poll read reaches «Новые» under OFAPI's own key, and the hub's cursor moves to it.
    const createdAt = "2026-10-31T21:05:00.000Z";
    expect(await serverOk([{ kind: "subscriber", notificationRef: "88001", fanRef: FAN, subType: "new_subscriber", createdAt, observedAt: now() }])).toMatchObject({ taken: 1 });
    await runCanonicalization(app, {});
    const [event] = await query<{ type: string; sub_type: string }>(
      "select e.type, e.data->>'subType' as sub_type from domain_events e join domain_event_keys k on k.account_id = e.account_id and k.dedup_key = $2 where e.account_id = $1 and e.id = k.event_id",
      [pageId, `sub:started:${FAN}:${createdAt}`],
    );
    expect(event).toEqual({ type: "subscription.started", sub_type: "new_subscriber" });
    await testDb!.pool.query("update onlyfans_feed_poll_leases set next_at = now() - interval '1 second' where platform_account_id = $1", [pageId]);
    expect((await serverPoll()).cursors.subscribers).toBe("88001");
  });

  it("lends the read a handed-in report waits for out of turn, once a hand-in", async () => {
    const always = await fixtureUserId(app, "chatspace-server");
    const take = (awaitedSince: Date | null) =>
      takeOnlyfansFeedPoll(app.db, { pageId, userId: always, server: true, now: new Date(), everyMs: 600_000, serverHoldMs: 15 * 60_000, awaitedSince });
    const lease = (granted: string, passed: string | null) => testDb!.pool.query(
      `update onlyfans_feed_poll_leases set user_id = $2, server = true, granted_at = now() - interval '${granted}',
         ledger_passed_at = ${passed === null ? "null" : `now() - interval '${passed}'`}, failed_at = null,
         next_at = now() + interval '9 minutes', server_seen_at = now() where platform_account_id = $1`,
      [pageId, always],
    );
    // The always-on tab read the page a minute ago and waits its turn.
    await lease("1 minute", "58 seconds");
    expect((await take(null)).granted).toBe(false);
    // A report handed in now waits for the page's statement: the board's ask is lent at once (19.11: ten minutes of «Ждём выписку»).
    const handedIn = new Date();
    expect(await take(handedIn)).toMatchObject({ granted: true, holder: "server" });
    // One read a hand-in: the same wait does not lend it again.
    expect((await take(handedIn)).granted).toBe(false);

    // A pass lent before the hand-in is still reading: its report covers the hand-in, a second tab is not lent the read.
    await lease("20 seconds", null);
    expect((await take(new Date())).granted).toBe(false);

    // A hand-in later than the ask's clock: the grant is stamped at the hand-in, so the next ask is not lent it again.
    await lease("5 minutes", "5 minutes");
    const later = new Date(Date.now() + 5_000);
    expect((await take(later)).granted).toBe(true);
    expect((await take(later)).granted).toBe(false);
  });

  it("names the ledger's deep pass in the answer and takes its depth from the report; an old report leaves the depth unknown", async () => {
    const lease = async () => (await query<{ floor: Date | null; passed: Date | null }>(
      "select deep_ledger_floor_at as floor, deep_ledger_passed_at as passed from onlyfans_feed_poll_leases where platform_account_id = $1", [pageId],
    ))[0]!;
    const receipt = async () => (await query<{ status: string; oldest: Date | null; newest: Date | null }>(
      `select status, oldest_captured_at as oldest, newest_captured_at as newest from capture_coverage
        where page_id = $1 and plane = 'refunds' and scope_ref = 'chatspace_ledger_deep'`, [pageId],
    ))[0];
    const dueDeep = () => testDb!.pool.query(
      `update onlyfans_feed_poll_leases set next_at = now() - interval '1 second', deep_ledger_granted_at = null, server_seen_at = now()
        where platform_account_id = $1`, [pageId],
    );
    // OFAPI walked the page's chargebacks whole: the deep pass may be lent.
    await upsertCaptureCoverage(app.db, {
      pageId, platform: "onlyfans", plane: "refunds", scopeRef: "ofapi_chargebacks", status: "provider_exhausted", acquisitionMode: "retroactive", proof: "none",
    });

    await dueDeep();
    const first = await serverPoll();
    expect(first).toMatchObject({ granted: true, cursors: { ledger: null } });
    expect(first.deep).toEqual({ ledgerStopBeforeAt: expect.any(String), ledgerMaxPages: first.maxPages });
    expect(Date.parse(first.deep!.ledgerStopBeforeAt)).toBeLessThan(Date.now());
    // An extension of stage 1 reports without the depth: the pass is fresh, its depth stays unknown.
    await serverPoll({ subscribers: true, ledger: true });
    expect((await lease()).floor).toBeNull();
    expect(await receipt()).toMatchObject({ status: "sampled", oldest: null });

    // Stage 2: the report says how deep it read; that is the pass's floor and the receipt's window.
    await dueDeep();
    expect((await serverPoll()).deep).toBeDefined();
    const floor = new Date(Date.now() - 20 * 86_400_000);
    await serverPoll({ subscribers: true, ledger: true, deep: { ledgerOldestAt: floor.toISOString(), ledgerPages: 4 } });
    expect((await lease()).floor?.toISOString()).toBe(floor.toISOString());
    const proven = await receipt();
    expect(proven).toMatchObject({ status: "window_captured" });
    expect(proven!.oldest?.toISOString()).toBe(floor.toISOString());

    // An ordinary poll names no deep pass.
    await testDb!.pool.query("update onlyfans_feed_poll_leases set next_at = now() - interval '1 second' where platform_account_id = $1", [pageId]);
    expect((await serverPoll()).deep).toBeUndefined();
  });

  it("rejects reports on a legacy tab lease and grants a waiting statement only to the server", async () => {
    const userId = await fixtureUserId(app, "grisha");
    await testDb!.pool.query(
      `insert into onlyfans_feed_poll_leases (platform_account_id, user_id, server, next_at, granted_at, deep_ledger_granted_at)
       values ($1, $2, false, now() + interval '5 minutes', now() - interval '3 minutes', now() - interval '3 minutes')
       on conflict (platform_account_id) do update set user_id = excluded.user_id, server = false,
         next_at = excluded.next_at, granted_at = excluded.granted_at, deep_ledger_granted_at = excluded.deep_ledger_granted_at`,
      [pageId, userId],
    );
    await testDb!.pool.query(
      `with shift as (
         insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date)
         values ($1, 'closed', now() - interval '1 hour', now(), 60, 2, current_date) returning id
       ), handin as (
         insert into shift_handins (shift_id, user_id, report_date) select id, $1, current_date from shift returning id
       )
       insert into shift_handin_candidates (handin_id, number, door, actor_user_id, cutoff_at, total_mills, rule_version, hub_check)
       select id, 1, 'extension', $1, now(), 0, 'test', '[{"pageLabel":"lora-of","state":"statement"}]' from handin`, [userId],
    );
    const before = await leases();
    const pass = { pageId, userId, now: new Date(), holdMs: 900_000, passed: { subscribers: true, ledger: true } };
    expect(await recordOnlyfansFeedPollPass(app.db, pass)).toBe(false);
    expect(await recordOnlyfansFeedDeepPass(app.db, pass)).toBe(false);
    expect((await poll(grishaToken)).statusCode).toBe(403);
    expect(await leases()).toEqual(before);
    expect(await serverPoll()).toMatchObject({ granted: true, holder: "server" });
    expect((await serverPoll()).granted).toBe(false);
  });

  it("refuses a report whose account is not the page's", async () => {
    const response = await report([message()], grishaToken, "999");
    expect(response.statusCode, response.body).toBe(409);
    expect(errorResponseSchema.parse(response.json()).reason).toBe("binding_mismatch");
  });

  it("holds money while OFAPI writes, then the cutoff applies it once", async () => {
    await setWriter("ofapi");
    const held = tip();
    expect(await serverOk([held])).toMatchObject({ held: 1, taken: 0 });
    expect(await money()).toEqual([]);

    const first = await takeOnlyfansFeedMoney(app, { pageLabel: "lora-of", since: new Date(Date.now() - 3_600_000), dryRun: false });
    // The tip, and the purchase held in the test before (the page had no writer then).
    expect(first).toMatchObject({ previousWriter: "ofapi", records: 2, written: 2 });
    const again = await takeOnlyfansFeedMoney(app, { pageLabel: "lora-of", since: new Date(Date.now() - 3_600_000), dryRun: false });
    expect(again).toMatchObject({ previousWriter: "chatspace", written: 0, known: 2 });
    const rows = await money();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.transaction_id === `chatspace:tip:${held.tipRef}`)).toEqual({
      transaction_id: `chatspace:tip:${held.tipRef}`, source: "chatspace:ws", gross: "5000", net: "4000", canonical_type: "tip", is_active: true,
    });
    expect(rows.find((row) => row.canonical_type === "message_purchase")).toMatchObject({ source: "chatspace:ws", gross: "12500", net: "10000" });
  });

  async function startWithEmptyFeedMoney() {
    await testDb!.pool.query("delete from onlyfans_feed_money_claims where platform_account_id = $1", [pageId]);
    await testDb!.pool.query("delete from transactions where platform_account_id = $1", [pageId]);
    await setWriter("chatspace");
  }

  it("keeps a chatter's message without claiming any of the server's five journal keys", async () => {
    await startWithEmptyFeedMoney();
    await testDb!.pool.query("delete from onlyfans_feed_poll_leases where platform_account_id = $1", [pageId]);
    const sent = message({ fromFan: false, fan: null, price: 12, isFree: false });
    const sale = ledger({ description: "Subscription from Mike", amountGross: 10, amountNet: 8 });
    const sub = { kind: "subscriber", notificationRef: nextId(), fanRef: FAN, subType: "new_subscriber", createdAt: now(), observedAt: now() };
    const restricted = [
      tip(), sale, { kind: "ppv", fanRef: FAN, contentType: "message", contentRef: sent.messageRef, priceGross: 12, observedAt: now() },
      sub, { kind: "deleted", messageRef: nextId(), observedAt: now() },
    ];
    const journal = () => query(
      "select payload->'record'->>'kind' as kind from observations where account_id = $1 and kind = 'client.onlyfans_feed.v1' order by id",
      [pageId],
    );
    const purchase = () => query("select purchased_at from page_dm_messages where platform_account_id = $1 and platform_message_id = $2", [pageId, sent.messageRef]);
    const before = (await journal()).length;
    expect(await ok([...restricted, sent])).toMatchObject({ held: 5, taken: 1, duplicates: 0 });
    expect((await journal()).slice(before)).toEqual([{ kind: "message" }]);
    expect(await money()).toEqual([]);
    expect(await leases()).toEqual([]);
    expect(await purchase()).toEqual([{ purchased_at: null }]);

    expect(await serverOk(restricted)).toMatchObject({ held: 0, taken: 5, duplicates: 0 });
    expect(await money()).toHaveLength(3);
    expect(await leases()).toMatchObject([{ ledger_cursor: sale.transactionRef, subscribers_cursor: sub.notificationRef }]);
    expect(await purchase()).toEqual([{ purchased_at: expect.any(Date) }]);
  });

  it("keeps future ledger, subscriber and message times out of money, cursors, chats and events", async () => {
    await startWithEmptyFeedMoney();
    const before = await leases();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const sent = message({ sentAt: future });
    const sub = { kind: "subscriber", notificationRef: nextId(), fanRef: FAN, subType: null, createdAt: future, observedAt: now() };
    expect(await serverOk([ledger({ createdAt: future }), sub])).toMatchObject({ outOfRange: 2, taken: 0 });
    expect(await ok([sent])).toMatchObject({ outOfRange: 1, taken: 0 });
    expect(await money()).toEqual([]);
    expect(await leases()).toEqual(before);
    expect(await query("select 1 from page_dm_messages where platform_account_id = $1 and platform_message_id = $2", [pageId, sent.messageRef])).toEqual([]);
    await runCanonicalization(app, {});
    expect(await query(
      "select 1 from domain_event_keys where account_id = $1 and (dedup_key like $2 or dedup_key = $3)",
      [pageId, `%${sent.messageRef}%`, `sub:started:${FAN}:${future}`],
    )).toEqual([]);
  });

  it("counts a purchase the socket and the ledger both saw once, two equal tips twice, and a chargeback beside it", async () => {
    await startWithEmptyFeedMoney();

    const one = tip();
    const two = tip();
    expect(await serverOk([one, two])).toMatchObject({ taken: 2 });
    await testDb!.pool.query("delete from sale_home_refresh_due");
    // The ledger lists both under its own ids, with their nets: each claims one row, none is added.
    expect(await serverOk([ledger({ amountNet: 4.1 }), ledger({ amountNet: 4.1 })])).toMatchObject({ taken: 2 });
    const due = await testDb!.pool.query("select 1 from sale_home_refresh_due where day = ($1::timestamptz at time zone 'Europe/Moscow')::date", [one.observedAt]);
    expect(due.rowCount).toBe(1);
    let rows = await money();
    expect(rows.map((row) => [row.source, row.gross, row.net])).toEqual([
      ["chatspace:ws", "5000", "4100"],
      ["chatspace:ws", "5000", "4100"],
    ]);

    // A purchase an earlier writer counted: the socket's sighting claims it.
    await testDb!.pool.query(
      `insert into transactions (platform_account_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
         gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, correlation_account_id, occurred_at, source)
       values ($1, 'e940b5fb905ba0815d5842a7bde1118c', 'ofapi:message', 'message_purchase', 'posted', 'done', 25000, 25000, 20000, $2, now(), 'ofapi:webhook')`,
      [pageId, FAN],
    );
    expect(await serverOk([{ kind: "ppv", fanRef: FAN, contentType: "message", contentRef: nextId(), priceGross: 25, observedAt: now() }])).toMatchObject({ taken: 1 });
    rows = await money();
    expect(rows).toHaveLength(3);

    // The ledger shows that purchase charged back, under OnlyFans' own id: the reversal is written beside it.
    expect(await serverOk([ledger({
      transactionRef: "e940b5fb905ba0815d5842a7bde1118c", amountGross: 25, amountNet: 20, description: "Payment for message from Mike", status: "undo",
    })])).toMatchObject({ taken: 1 });
    rows = await money();
    expect(rows.at(-1)).toMatchObject({
      transaction_id: "e940b5fb905ba0815d5842a7bde1118c:reversal", source: "chatspace:ledger", gross: "-25000", net: "-20000", canonical_type: "chargeback",
    });
    expect(rows).toHaveLength(4);
  });
  // OFAPI wrote its purchases `pending` until its own rescan settled them; on a page the feed writes that rescan never
  // runs. A row of another writer is never changed: the ledger's `done` settles it on the feed's own claim, and the
  // money readers count it posted.
  const ofapiPending = async (transactionId: string, occurredAt: Date, accountId = pageId) => {
    const [fan] = await upsertFans(app.db, [{ platform: "onlyfans", platformUserId: FAN }]);
    await testDb!.pool.query(
      `insert into transactions (platform_account_id, fan_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
         gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, correlation_account_id, sender_id, occurred_at, source)
       values ($1, $2, $3, 'ofapi:message', 'message_purchase', 'pending', 'pending', 30000, 30000, 24000, $4, $4, $5, 'ofapi:webhook')`,
      [accountId, fan!.id, transactionId, FAN, occurredAt],
    );
  };
  const counted = (transactionId: string) => query<{ writer_state: string; raw_status: string; source: string; fan_spend: string; revenue: string }>(
    `select t.transaction_state::text as writer_state, t.raw_status, t.source,
            (select string_agg(d.transaction_state::text || ':' || d.gross_amount_mills, ',' order by d.transaction_state)
               from fan_spend_daily d where d.platform_account_id = t.platform_account_id and d.fan_id = t.fan_id) as fan_spend,
            (select string_agg(r.transaction_state::text || ':' || r.gross_amount_mills, ',' order by r.transaction_state)
               from revenue_daily r where r.platform_account_id = t.platform_account_id and r.canonical_type = t.canonical_type) as revenue
     from transactions t where t.platform_account_id = $1 and t.transaction_id = $2`,
    [pageId, transactionId],
  ).then((rows) => rows[0]);
  const purchaseLedger = (transactionRef: string, createdAt: Date, status: string) => ledger({
    transactionRef, createdAt: createdAt.toISOString(), amountGross: 30, amountNet: 24, description: "Payment for message from Mike", status,
  });

  it("settles an OFAPI pending purchase by the ledger's done, leaves the row as OFAPI wrote it, and subtracts a later chargeback", async () => {
    await startWithEmptyFeedMoney();
    const id = "f3c1a2b4d5e6f7a8b9c0d1e2f3a4b5c6";
    const occurredAt = new Date(Date.now() - 3_600_000);
    await ofapiPending(id, occurredAt);

    // OnlyFans' hold: the ledger lists it `loading` — claimed, still pending.
    expect(await serverOk([purchaseLedger(id, occurredAt, "loading")])).toMatchObject({ taken: 1 });
    expect((await counted(id))!.writer_state).toBe("pending");
    const [unsettled] = await query<{ settled_at: Date | null }>("select settled_at from onlyfans_feed_money_claims where platform_account_id = $1", [pageId]);
    expect(unsettled!.settled_at).toBeNull();

    // Paid out: OFAPI's row is unchanged, the feed's claim holds the ledger's reading, the readers count it posted.
    expect(await serverOk([purchaseLedger(id, occurredAt, "done")])).toMatchObject({ taken: 1 });
    expect(await counted(id)).toEqual({ writer_state: "pending", raw_status: "pending", source: "ofapi:webhook", fan_spend: "posted:30000", revenue: "posted:30000" });
    const [claim] = await query<{ settled: boolean; ledger_obs: boolean }>(
      `select c.settled_at is not null as settled,
              exists (select 1 from observations o where o.id = c.settled_observation_id and o.payload -> 'record' ->> 'status' = 'done') as ledger_obs
       from onlyfans_feed_money_claims c where c.platform_account_id = $1`,
      [pageId],
    );
    expect(claim).toEqual({ settled: true, ledger_obs: true });
    // The daily reconcile no longer carries it as stale, however old it gets.
    expect((await listStalePendingOfapiTransactions(app.db, { olderThan: new Date(Date.now() + 86_400_000) })).map((row) => row.transactionId)).not.toContain(id);

    // Charged back later: the reversal counts — its original is settled — and the purchase nets to zero.
    expect(await serverOk([purchaseLedger(id, occurredAt, "undo")])).toMatchObject({ taken: 1 });
    const [reversal] = await query<{ is_active: boolean; inactive_reason: string | null; gross: string }>(
      "select is_active, inactive_reason, gross_amount_mills::text as gross from transactions where platform_account_id = $1 and transaction_id = $2",
      [pageId, `${id}:reversal`],
    );
    expect(reversal).toEqual({ is_active: true, inactive_reason: null, gross: "-30000" });
  });

  it("tells the owner once when a charged-back sale is listed done again (a won dispute), past the journal's dedup", async () => {
    await testDb!.pool.query("delete from onlyfans_feed_money_claims where platform_account_id = $1", [pageId]);
    await testDb!.pool.query("delete from payment_reversals where platform_account_id = $1", [pageId]);
    await testDb!.pool.query("delete from transactions where platform_account_id = $1", [pageId]);
    await setWriter("chatspace");
    const id = "d4e5f6a7b8c9d0e1f2a3b4c5d6e7f809";
    const occurredAt = new Date(Date.now() - 3_600_000);
    await ofapiPending(id, occurredAt);
    const done = purchaseLedger(id, occurredAt, "done");
    expect(await serverOk([done])).toMatchObject({ taken: 1 });
    expect(await serverOk([purchaseLedger(id, occurredAt, "undo")])).toMatchObject({ taken: 1 });
    const [event] = await query<{ id: string; state: string; telegram_state: string }>(
      "select id::text, state, telegram_state from payment_reversals where platform_account_id = $1", [pageId],
    );
    expect(event).toMatchObject({ state: "linked", telegram_state: "pending" });
    await testDb!.pool.query("update payment_reversals set telegram_state = 'sent' where id = $1", [event!.id]);

    // A chatter's copy cannot mark the reversal restored, even before deduplication.
    expect(await ok([{ ...done, observedAt: now() }])).toMatchObject({ held: 1, duplicates: 0 });
    expect(await query("select telegram_state, metadata->>'restoredSeenAt' as restored_at from payment_reversals where id = $1", [event!.id]))
      .toEqual([{ telegram_state: "sent", restored_at: null }]);

    // OnlyFans lists it paid again: the same `done` the journal already holds — a duplicate, yet the event marks it.
    expect(await serverOk([{ ...done, observedAt: now() }])).toMatchObject({ duplicates: 1 });
    const [restored] = await query<{ telegram_state: string; alert: string | null; reversal_active: boolean }>(
      `select r.telegram_state, r.metadata ->> 'alert' as alert,
              (select t.is_active from transactions t where t.id = r.reversal_transaction_row_id) as reversal_active
       from payment_reversals r where r.id = $1`,
      [event!.id],
    );
    // The money stays taken back until the owner voids it; the alert is owed once more.
    expect(restored).toEqual({ telegram_state: "pending", alert: "restored", reversal_active: true });
    // Said again: nothing new.
    await testDb!.pool.query("update payment_reversals set telegram_state = 'sent' where id = $1", [event!.id]);
    expect(await serverOk([{ ...done, observedAt: now() }])).toMatchObject({ duplicates: 1 });
    expect((await query<{ telegram_state: string }>("select telegram_state from payment_reversals where id = $1", [event!.id]))[0]!.telegram_state).toBe("sent");
  });

  it("settles from the journal a done the ledger read before it could settle, through the daily reconcile", async () => {
    await testDb!.pool.query("delete from onlyfans_feed_money_claims where platform_account_id = $1", [pageId]);
    await testDb!.pool.query("delete from transactions where platform_account_id = $1", [pageId]);
    const id = "0a1b2c3d4e5f60718293a4b5c6d7e8f9";
    const occurredAt = new Date(Date.now() - 8 * 86_400_000);
    await ofapiPending(id, occurredAt);
    // The ledger's `done` came while OFAPI still wrote the page: journaled, held.
    await setWriter("ofapi");
    expect(await serverOk([purchaseLedger(id, occurredAt, "done")])).toMatchObject({ held: 1 });
    await setWriter("chatspace");
    expect((await counted(id))!.writer_state).toBe("pending");

    const result = await runOfapiPendingReconcile(app);
    expect(result).toMatchObject({ stalePendings: 1, settledByLedger: 1, expired: 0, deferred: 0 });
    expect(await counted(id)).toMatchObject({ writer_state: "pending", source: "ofapi:webhook", fan_spend: "posted:30000" });
    // Idempotent: nothing is left to settle.
    expect(await runOfapiPendingReconcile(app)).toMatchObject({ stalePendings: 0, settledByLedger: 0 });
  });

  it("replays only the active server login's journal, before pagination and pending settlement", async () => {
    const model = await createModel(app.db, { slug: "replay", name: "Replay" });
    const page = await createOnlyFansPage(app.db, { modelId: model.id, label: "replay-of" });
    const actorPrincipalId = await fixtureUserId(app, "chatspace-server");
    const receivedAt = new Date(Date.now() - 2 * 3_600_000);
    const cutoff = { pageLabel: page.label, since: receivedAt, dryRun: false };
    const seed = async (actor: number | null, createdAt = receivedAt) => {
      const ref = nextId();
      await ofapiPending(ref, receivedAt, page.id);
      const payload = { record: { ...purchaseLedger(ref, createdAt, "done"), observedAt: receivedAt.toISOString() } };
      return insertObservation(app.db, {
        source: "client_capture", producer: "chat-extension@3.15.0", platform: "onlyfans", accountId: page.id,
        kind: "client.onlyfans_feed.v1", payload, payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest(),
        idempotencyKey: `legacy:${ref}`, actorPrincipalId: actor, receivedAt,
      });
    };
    await seed(await fixtureUserId(app, "grisha"));
    await seed(null);
    const valid = await seed(actorPrincipalId);
    // Already in the past at replay, but an hour ahead at receipt. This last row must still advance the page cursor.
    await seed(actorPrincipalId, new Date(receivedAt.getTime() + 3_600_000));
    const first = await listOnlyfansFeedMoneyObservations(app.db, { pageId: page.id, actorPrincipalId, since: receivedAt, after: null, limit: 1 });
    expect(first.map((row) => row.id)).toEqual([valid.observationId]);

    await testDb!.pool.query("insert into users (username, role, disabled_at) values ('retired-server', 'chatter', now())");
    const unavailable = ["retired-server", "missing-server"].map((chatspaceServerUsername) => ({
      ...app, config: { ...app.config, chatspaceServerUsername },
    }));
    for (const context of unavailable) {
      await expect(takeOnlyfansFeedMoney(context, cutoff)).rejects.toThrow(/active live ChatSpace/);
    }
    expect(await query("select transactions_writer from pages where id = $1", [page.id])).toEqual([{ transactions_writer: null }]);
    await testDb!.pool.query("update pages set transactions_writer = 'chatspace' where id = $1", [page.id]);
    for (const context of unavailable) {
      expect(await settleOnlyfansFeedPendings(context, page.id)).toEqual({ pending: 0, records: 0, settled: 0 });
    }
    expect(await settleOnlyfansFeedPendings(app, page.id)).toEqual({ pending: 4, records: 2, settled: 1 });
    expect(await takeOnlyfansFeedMoney(app, cutoff)).toMatchObject({ records: 2, known: 1, written: 0, claimed: 0, settled: 0 });
    expect(await query("select settled_observation_id::text as id from onlyfans_feed_money_claims where platform_account_id = $1", [page.id]))
      .toEqual([{ id: String(valid.observationId) }]);
  });
});
