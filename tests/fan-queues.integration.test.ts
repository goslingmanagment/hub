import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  agentFanQueueDetailSchema,
  agentFanQueuePreviewResponseSchema,
  agentFanQueueSchema,
  clientFanQueuesResponseSchema,
  clientFanQueueTakeResponseSchema,
} from "@agency_hub_core/contracts";
import { createFanslyPage, createModel, findHeldFanQueueHint, insertAgentKey } from "@agency_hub_core/db";
import { sha256Hex } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { AGENT_KEY_TOKEN_PREFIX, assignPageToUser, createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// Fan queues (docs/plans/2026-10-29-fan-queues/spec.md): an agent previews a
// rule and creates a queue on a person's word; two chatters taking portions at
// once never get one fan; a fan who wrote, bought or was written to since he
// was queued leaves at the take; the daily portion stops the take unless
// «Ещё 10», the page's limit stops it for good; «Не предлагать» is the team's
// mark; a fan already queued joins no other queue; a people queue hands each
// person their own fans; only the asker, the owner or a team lead changes a
// queue.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const VERSION = "chat-extension/3.9.0";
const AGENT = `${AGENT_KEY_TOKEN_PREFIX}fan-queues-gengar`;
const DAY = 24 * 60;
let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
let page = 0;
const tokens: Record<string, string> = {};
const fanIds = new Map<string, number>();
let messageSeq = 9_700_000_000;

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);

/** A Fansly follower of the page: seen `seenMinutesAgo`, paid `spentMills`, followed `followedDaysAgo`. */
async function follower(ref: string, input: { seenMinutesAgo?: number; spentMills?: number; followedDaysAgo?: number; alias?: string } = {}) {
  const id = Number((await q(
    "insert into fans (platform, platform_user_id, username, first_seen_at) values ('fansly', $1, $2, now() - interval '200 days') returning id",
    [ref, `fan${ref}`],
  )).rows[0].id);
  await q(`insert into page_fans (fan_id, platform_account_id, is_follower, follower_since, page_alias, external_presence_at,
             external_presence_observed_at, external_presence_source)
           values ($1, $2, true, now() - interval '1 day' * $3, $4,
             case when $5::int is null then null else now() - interval '1 minute' * $5 end,
             case when $5::int is null then null else now() - interval '1 minute' * $5 end, 'fansly_followers_last_seen')`,
    [id, page, input.followedDaysAgo ?? 120, input.alias ?? null, input.seenMinutesAgo ?? null]);
  if ((input.spentMills ?? 0) > 0) {
    await q(`insert into fan_spend_lifetime (platform_account_id, fan_id, gross_amount_mills, creator_net_amount_mills, last_transaction_at, updated_at)
             values ($1, $2, $3, $3, now() - interval '40 days', now())`, [page, id, input.spentMills]);
  }
  fanIds.set(ref, id);
  return id;
}

async function fanWrote(ref: string, minutesAgo: number) {
  const fanId = fanIds.get(ref)!;
  await q(`insert into page_dm_threads (platform_account_id, fan_id, platform_conversation_id, partner_platform_user_id, last_message_at,
             last_fan_message_at, is_visible)
           values ($1, $2, $3, $4, now() - interval '1 minute' * $5, now() - interval '1 minute' * $5, true)`,
    [page, fanId, `9${ref}`, ref, minutesAgo]);
  messageSeq += 1;
  await q(`insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain)
           values ($1, 'fansly', $2, $3, 'fan', false, now() - interval '1 minute' * $4, 'hey')`, [page, `9${ref}`, String(messageSeq), minutesAgo]);
}

/** The page's own personal message to the fan, as the archive holds it. */
async function pageWrote(ref: string, minutesAgo: number) {
  const fanId = fanIds.get(ref)!;
  await q(`insert into page_dm_threads (platform_account_id, fan_id, platform_conversation_id, partner_platform_user_id, last_message_at, is_visible)
           values ($1, $2, $3, $4, now() - interval '1 minute' * $5, true)`, [page, fanId, `9${ref}`, ref, minutesAgo]);
  messageSeq += 1;
  await q(`insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain)
           values ($1, 'fansly', $2, $3, 'model', true, now() - interval '1 minute' * $4, 'hey you')`, [page, `9${ref}`, String(messageSeq), minutesAgo]);
}

async function bought(ref: string, minutesAgo: number) {
  await q(`update fan_spend_lifetime set last_transaction_at = now() - interval '1 minute' * $3 where platform_account_id = $1 and fan_id = $2`,
    [page, fanIds.get(ref)!, minutesAgo]);
  await q(`insert into fan_spend_lifetime (platform_account_id, fan_id, gross_amount_mills, creator_net_amount_mills, last_transaction_at, updated_at)
           values ($1, $2, 5000, 5000, now() - interval '1 minute' * $3, now()) on conflict do nothing`, [page, fanIds.get(ref)!, minutesAgo]);
}

const agent = (method: "GET" | "POST" | "PATCH", url: string, payload?: Record<string, unknown>) =>
  server!.inject({ method, url, headers: { authorization: `Bearer ${AGENT}` }, ...(payload ? { payload } : {}) });
const client = (who: string, method: "GET" | "POST", url: string, payload?: Record<string, unknown>) =>
  server!.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}`, "x-client-version": VERSION }, ...(payload ? { payload } : {}) });

const COLD_RULE = { audience: "followers", fanWrote: "never", lifetimeSpend: { max: 0 }, seen: { withinDays: 7 } };
const TEMPLATE_B = { action: "template", templates: "b", sendMode: "batch" };

async function create(body: Record<string, unknown>) {
  const response = await agent("POST", "/api/v1/agent/pages/lora-1/fan-queues", body);
  expect(response.statusCode, response.body).toBe(200);
  return agentFanQueueSchema.parse(response.json());
}
async function take(who: string, queueId: number, body: Record<string, unknown> = {}) {
  const response = await client(who, "POST", `/api/v1/client/pages/lora-1/fan-queues/${queueId}/take`, { checked: true, ...body });
  expect(response.statusCode, response.body).toBe(200);
  return clientFanQueueTakeResponseSchema.parse(response.json());
}
const check = ({ itemId, queueId, check: { version } }: Awaited<ReturnType<typeof take>>["items"][number]) =>
  ({ itemId, queueId, version });
const done = (who: string, itemId: number, body: Record<string, unknown>) =>
  client(who, "POST", `/api/v1/client/pages/lora-1/fan-queues/items/${itemId}/done`, body);
/** The extension's report of a send it saw go in the chat. */
async function sentFromChat(who: string, fanRef: string, composedWith: string, again = false) {
  if (!again) messageSeq += 1;
  const response = await client(who, "POST", "/api/v1/client/pages/lora-1/send-attributions", {
    source: "fansly-extension",
    facts: [{ platformMessageId: String(messageSeq), fanRef, conversationRef: `9${fanRef}`, observedAt: new Date().toISOString(), priced: false, withMedia: false, composedWith }],
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().results[0]).toMatchObject({ outcome: "recorded", ...(again ? { enriched: true } : {}) });
}

describe("fan queues", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    const owner = await createUserAccount(app, { username: "dima", role: "owner", password: "dima-secret" }, { source: "cli" });
    for (const name of ["max", "vanya", "outsider"]) {
      await createUserAccount(app, { username: name, role: "chatter" }, { source: "cli" });
      await setUserPassword(app, { userId: await fixtureUserId(app, name), password: `${name}-secret` }, { source: "cli" });
    }
    const model = await createModel(app.db, { slug: "lora", name: "Lora" });
    page = (await createFanslyPage(app.db, { modelId: model!.id, label: "lora-1" }))!.id;
    await assignPageToUser(app, { userId: await fixtureUserId(app, "max"), pageLabel: "lora-1" }, { source: "cli" });
    await assignPageToUser(app, { userId: await fixtureUserId(app, "vanya"), pageLabel: "lora-1" }, { source: "cli" });
    await insertAgentKey(testDb.db, {
      name: "gengar",
      keyPrefix: AGENT.slice(0, AGENT_KEY_TOKEN_PREFIX.length + 6),
      keyDigest: sha256Hex(AGENT),
      capabilities: ["write:fan_queues"] as never,
      pageIds: [page],
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      createdBy: owner?.id ?? 0,
    });

    // Twelve cold followers seen this week, newest first by presence.
    for (let i = 1; i <= 12; i++) await follower(`80${String(i).padStart(2, "0")}`, { seenMinutesAgo: i * 30 });
    // Left out: not seen for a month, a payer, one who wrote, a 💩, one marked «Не предлагать», a deleted one.
    await follower("8101", { seenMinutesAgo: 40 * DAY });
    await follower("8102", { seenMinutesAgo: 60, spentMills: 25_000 });
    await follower("8103", { seenMinutesAgo: 60 });
    await fanWrote("8103", 5 * DAY);
    await follower("8104", { seenMinutesAgo: 60, alias: "Mike 💩" });
    await follower("8105", { seenMinutesAgo: 60 });
    await q(`insert into online_attempts (page_id, fan_id, fan_ref, user_id, action, attempted_at)
             values ($1, $2, '8105', $3, 'dismissed', now() - interval '1 day')`, [page, fanIds.get("8105"), owner?.id ?? 0]);
    await follower("8106", { seenMinutesAgo: 60 });
    await q("update fans set deleted_detected_at = now() where id = $1", [fanIds.get("8106")]);
    // Fansly will not let the page write to these two: the public check found no account, and one who unfollowed.
    await follower("8107", { seenMinutesAgo: 60 });
    await q("update fans set public_found = false, public_checked_at = now() where id = $1", [fanIds.get("8107")]);
    await follower("8108", { seenMinutesAgo: 60 });
    await q("update page_fans set is_follower = false where fan_id = $1 and platform_account_id = $2", [fanIds.get("8108"), page]);

    server = await buildApiServer(app);
    await server.ready();
    for (const name of ["max", "vanya"]) {
      const signIn = await server.inject({
        method: "POST", url: "/api/v1/auth/device-tokens/password", headers: { "x-client-version": VERSION },
        payload: { username: name, password: `${name}-secret`, label: "Firefox", mode: "active", client: "chat-extension" },
      });
      tokens[name] = signIn.json<{ token: string }>().token;
    }
  }, 180_000);

  afterAll(async () => {
    await server?.close();
    await testDb?.stop();
  });

  it("previews a rule: how many, what it leaves out, the first fans and the days at the limit", async (context) => {
    if (!testDb) return context.skip();
    const response = await agent("POST", "/api/v1/agent/pages/lora-1/fan-queues/preview", { rule: COLD_RULE, dailyLimit: 5 });
    expect(response.statusCode, response.body).toBe(200);
    const preview = agentFanQueuePreviewResponseSchema.parse(response.json());
    expect(preview.count).toBe(12);
    expect(preview.excluded).toMatchObject({ unreachable: 2, dismissed: 1, markers: 1, inOtherQueues: 0 });
    expect(preview.samples.map((one) => one.fanRef)).toEqual(["8001", "8002", "8003", "8004", "8005"]);
    expect(preview.daysAtLimit).toBe(3);

    // Without «followers» in the rule, the one who unfollowed is still left out: Fansly will not let the page write to him.
    const anyone = agentFanQueuePreviewResponseSchema.parse((await agent("POST", "/api/v1/agent/pages/lora-1/fan-queues/preview", {
      rule: { fanWrote: "never", lifetimeSpend: { max: 0 }, seen: { withinDays: 7 } },
    })).json());
    expect(anyone.count).toBe(12);
    expect(anyone.excluded).toMatchObject({ unreachable: 3, dismissed: 1, markers: 1 });
  });

  it("creates a queue only on the word of a person of the page, and replays by its key", async (context) => {
    if (!testDb) return context.skip();
    const refused = await agent("POST", "/api/v1/agent/pages/lora-1/fan-queues", {
      name: "Холодные", rule: COLD_RULE, scenario: TEMPLATE_B, requestedBy: "outsider", idempotencyKey: "cold-outsider-1",
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ reason: "requester_not_granted" });

    const body = {
      name: "Холодные живые", goal: "Познакомиться", rule: COLD_RULE, scenario: TEMPLATE_B,
      perPerson: 3, dailyLimit: 5, requestedBy: "dima", idempotencyKey: "cold-live-0001",
    };
    const queue = await create(body);
    expect(queue.counts.pending).toBe(12);
    expect(queue.requestedBy).toBe("dima");
    const again = await create(body);
    expect(again.queueId).toBe(queue.queueId);
    expect(again.counts.pending).toBe(12);

    // A fan already queued joins no other queue.
    const preview = agentFanQueuePreviewResponseSchema.parse((await agent("POST", "/api/v1/agent/pages/lora-1/fan-queues/preview", { rule: COLD_RULE })).json());
    expect(preview.count).toBe(0);
    expect(preview.excluded.inOtherQueues).toBe(12);
  });

  it("hands two chatters different fans, re-checks each fan, and keeps the day's portion and limit", async (context) => {
    if (!testDb) return context.skip();
    const queueId = agentFanQueueSchema.array().parse(
      (await agent("GET", "/api/v1/agent/fan-queues")).json().queues,
    ).find((one) => one.name === "Холодные живые")!.queueId;
    const listed = clientFanQueuesResponseSchema.parse((await client("max", "GET", "/api/v1/client/pages/lora-1/fan-queues")).json());
    expect(listed.queues.map((one) => [one.name, one.pending, one.perPerson])).toEqual([["Холодные живые", 12, 3]]);

    // Since he was queued (just now): 8001 wrote, 8002 bought.
    await fanWrote("8001", 0);
    await bought("8002", 0);
    const [maxPortion, vanyaPortion] = await Promise.all([take("max", queueId, { count: 3 }), take("vanya", queueId, { count: 2 })]);
    const maxIds = maxPortion.items.map((item) => item.itemId);
    const vanyaIds = vanyaPortion.items.map((item) => item.itemId);
    expect(maxIds.filter((id) => vanyaIds.includes(id))).toEqual([]);
    expect(maxPortion.items.length + vanyaPortion.items.length).toBe(5);
    expect(maxPortion.dropped + vanyaPortion.dropped).toBe(2);
    expect([...maxPortion.items, ...vanyaPortion.items].map((item) => item.fanRef)).not.toContain("8001");
    expect(maxPortion.items[0]!.act).toBe("template_b");
    expect(maxPortion.items[0]!.templateId).toMatch(/^B\d$/);

    // The page's limit (5) is taken by the two portions: nothing more today.
    const more = await take("max", queueId, { count: 10, more: true });
    expect(more.items.length).toBe(3);
    expect(more.stopped).toBe("limit_reached");

    // Max sends all three: his portion (3) is done.
    for (const item of maxPortion.items) {
      const start = await done("max", item.itemId, { outcome: "begin", check: check(item), batch: true, act: "template", templateId: item.templateId });
      expect(start.statusCode, start.body).toBe(200);
      const sent = await done("max", item.itemId, { outcome: "sent", attempt: start.json().attempt, act: "template", templateId: item.templateId });
      expect(sent.statusCode, sent.body).toBe(200);
      expect(sent.json()).toMatchObject({ state: "sent" });
    }
    const again = await done("max", maxPortion.items[0]!.itemId, { outcome: "sent", act: "template" });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ reason: "fan_queue_item_not_leased" });
    const after = await take("max", queueId, { count: 10 });
    expect(after.items).toEqual([]);
    expect(after.stopped).toBe("portion_done");
    expect(after.today).toEqual({ mine: 3, page: 3 });

    // Vanya: «Не предлагать» marks the fan for the team; «Позже» puts the other back for three days.
    const [first, second] = vanyaPortion.items;
    expect((await done("vanya", first!.itemId, { outcome: "skipped", skipReason: "dismiss", check: check(first!) })).json()).toMatchObject({ state: "skipped" });
    expect((await q("select action from online_attempts where fan_id = $1 order by id desc limit 1", [fanIds.get(first!.fanRef)])).rows[0].action)
      .toBe("dismissed");
    expect((await done("vanya", second!.itemId, { outcome: "skipped", skipReason: "later", check: check(second!) })).json()).toMatchObject({ state: "pending" });
    const later = await q("select state, not_before > now() + interval '2 days' as later from fan_queue_items where id = $1", [second!.itemId]);
    expect(later.rows[0]).toEqual({ state: "pending", later: true });

    // Only the asker, the owner or a team lead changes a queue.
    const byChatter = await agent("PATCH", `/api/v1/agent/fan-queues/${queueId}`, { requestedBy: "vanya", status: "paused" });
    expect(byChatter.statusCode).toBe(403);
    const paused = await agent("PATCH", `/api/v1/agent/fan-queues/${queueId}`, { requestedBy: "dima", status: "paused" });
    expect(agentFanQueueSchema.parse(paused.json())).toMatchObject({ status: "paused", pausedBy: "dima" });
    expect((await take("vanya", queueId)).stopped).toBe("paused");

    const detail = agentFanQueueDetailSchema.parse((await agent("GET", `/api/v1/agent/fan-queues/${queueId}`)).json());
    expect(detail.results.sent).toBe(3);
    expect(detail.results.byPerson.map((one) => [one.username, one.sent])).toEqual([["max", 3]]);
    expect(detail.results.dropped).toMatchObject({ fan_wrote: 1, bought: 1 });
    expect(detail.results.skipped).toMatchObject({ dismiss: 1, later: 1 });
    expect(detail.today.byPerson.find((one) => one.username === "max")?.sent).toBe(3);
  });

  it("splits a people queue between its people and moves one person's fans to another", async (context) => {
    if (!testDb) return context.skip();
    for (let i = 1; i <= 6; i++) await follower(`82${String(i).padStart(2, "0")}`, { seenMinutesAgo: i * 10, followedDaysAgo: 30 });
    const queue = await create({
      name: "Для двоих", rule: { audience: "followers", followed: { withinDays: 60 } }, scenario: { action: "ping" },
      distribution: "people", people: ["max", "vanya"], requestedBy: "max", idempotencyKey: "people-queue-1",
    });
    expect(queue.counts.pending).toBe(6);
    const maxPortion = await take("max", queue.queueId);
    expect(maxPortion.items.length).toBe(3);
    const moved = await agent("PATCH", `/api/v1/agent/fan-queues/${queue.queueId}`, { requestedBy: "max", move: { from: "vanya", to: "max" } });
    expect(moved.statusCode, moved.body).toBe(200);
    const vanyaPortion = await take("vanya", queue.queueId);
    expect(vanyaPortion.items).toEqual([]);
    expect(vanyaPortion.stopped).toBe("empty");
    const maxAgain = await take("max", queue.queueId, { count: 10 });
    expect(maxAgain.items.length).toBe(6);
    // A short chat: Ping falls back to the guide's A text, as in «Онлайн».
    expect(maxAgain.items[0]!.act).toBe("template_a");
    const released = await client("max", "POST", `/api/v1/client/pages/lora-1/fan-queues/${queue.queueId}/release`, {});
    expect(released.json()).toEqual({ released: 6 });
  });

  it("counts a person's own send from the chat, re-checks the portion in hand, and ends a campaign with nobody left", async (context) => {
    if (!testDb) return context.skip();
    for (let i = 1; i <= 6; i++) await follower(`83${String(i).padStart(2, "0")}`, { seenMinutesAgo: i * 10, followedDaysAgo: 400 });
    const queue = await create({
      name: "Из чата", rule: { audience: "followers", followed: { olderThanDays: 300 } }, scenario: { action: "own" },
      distribution: "people", people: ["max"], perPerson: 3, dailyLimit: 3, requestedBy: "max", idempotencyKey: "from-chat-1",
    });
    const queueId = queue.queueId;
    const first = await take("max", queueId);
    expect(first.items.map((item) => item.fanRef)).toEqual(["8301", "8302", "8303"]);
    expect(first.results).toEqual({ sent: 0, answered: 0, spentMills: 0 });

    // Max writes to his fan in the chat, with Ping: the queue counts it, and he is out of the portion.
    // The send is reported at once, before its button is known, and named a moment later: one send, with its act.
    await sentFromChat("max", "8301", "unknown");
    expect((await q("select state, act from fan_queue_items where queue_id = $1 and fan_ref = '8301'", [queueId])).rows[0]).toEqual({ state: "sent", act: "own" });
    await sentFromChat("max", "8301", "ping", true);
    const sent = await q("select state, act, reason, done_by_user_id is not null as by from fan_queue_items where queue_id = $1 and fan_ref = '8301'", [queueId]);
    expect(sent.rows[0]).toEqual({ state: "sent", act: "ping", reason: "chat", by: true });

    // Someone else writes to a fan in Max's hands: he leaves Max's portion, and it is nobody's send.
    await sentFromChat("vanya", "8302", "hand");
    expect((await q("select state from fan_queue_items where queue_id = $1 and fan_ref = '8302'", [queueId])).rows[0].state).toBe("leased");
    // The archive has Max's own send before its report does: he leaves on the re-check, and the late report counts him.
    await pageWrote("8303", 0);
    const second = await take("max", queueId);
    // Their places go to the next fans: only one of the day's three went.
    expect(second.items.map((item) => item.fanRef)).toEqual(["8304", "8305"]);
    expect(second.left).toEqual(expect.arrayContaining([
      expect.objectContaining({ fanRef: "8302", reason: "messaged" }),
      expect.objectContaining({ fanRef: "8303", reason: "messaged" }),
    ]));
    expect(second.today).toEqual({ mine: 1, page: 1 });
    expect(second.results.sent).toBe(1);
    await sentFromChat("max", "8303", "hand");
    const late = await q("select state, act, reason from fan_queue_items where queue_id = $1 and fan_ref = '8303'", [queueId]);
    expect(late.rows[0]).toEqual({ state: "sent", act: "own", reason: "chat" });
    expect((await q("select state, reason from fan_queue_items where queue_id = $1 and fan_ref = '8302'", [queueId])).rows[0])
      .toEqual({ state: "dropped", reason: "messaged" });

    // Past his portion a queue written one by one goes on, whatever the page's limit says.
    await sentFromChat("max", "8304", "hand");
    // The asker's hint goes only with a fan the person holds: Hi and Ping read it.
    await q(`update fan_queues set scenario = scenario || '{"hint": "was close, be warm"}'::jsonb where id = $1`, [queueId]);
    expect(await findHeldFanQueueHint(app.db, { pageId: page, fanRef: "8305", userId: await fixtureUserId(app, "max") })).toBe("was close, be warm");
    expect(await findHeldFanQueueHint(app.db, { pageId: page, fanRef: "8305", userId: await fixtureUserId(app, "vanya") })).toBeNull();
    expect(await findHeldFanQueueHint(app.db, { pageId: page, fanRef: "8301", userId: await fixtureUserId(app, "max") })).toBeNull();

    // A renewal hands out nobody.
    expect((await take("max", queueId, { count: 0, more: true })).items.map((item) => item.fanRef)).toEqual(["8305"]);
    const dayDone = await take("max", queueId, { count: 10 });
    expect(dayDone.today.mine).toBe(3);
    expect(dayDone.items.map((item) => item.fanRef)).toEqual(["8305"]);
    expect(dayDone.stopped).toBe("portion_done");
    const more = await take("max", queueId, { count: 10, more: true });
    expect(more.items.map((item) => item.fanRef)).toEqual(["8305", "8306"]);

    // A card's report after the chat's own says what it was written with; a second one is refused.
    await sentFromChat("max", "8305", "hand");
    const noted = await done("max", more.items[0]!.itemId, { outcome: "sent", act: "template", templateId: "Q1" });
    expect(noted.statusCode, noted.body).toBe(200);
    expect(noted.json()).toMatchObject({ state: "sent" });
    expect((await q("select act, template_id, reason from fan_queue_items where id = $1", [more.items[0]!.itemId])).rows[0])
      .toEqual({ act: "template", template_id: "Q1", reason: null });
    expect((await done("max", more.items[0]!.itemId, { outcome: "sent", act: "template" })).statusCode).toBe(409);

    // A fan who came back by himself before the send: an answer to him, not the queue's work.
    await fanWrote("8306", 0);
    // The rule compares milliseconds: a send within the fan's own millisecond is not after him.
    await sleep(2);
    await sentFromChat("max", "8306", "reply");
    const last = await take("max", queueId, { count: 10, more: true });
    expect(last.left).toEqual([expect.objectContaining({ fanRef: "8306", reason: "fan_wrote" })]);
    expect(last.results.sent).toBe(4);

    // Nobody is left: the campaign is over, and it goes from the person's list.
    const listed = clientFanQueuesResponseSchema.parse((await client("max", "GET", "/api/v1/client/pages/lora-1/fan-queues")).json());
    expect(listed.queues.map((one) => one.queueId)).not.toContain(queueId);
    expect(agentFanQueueDetailSchema.parse((await agent("GET", `/api/v1/agent/fan-queues/${queueId}`)).json())).toMatchObject({ status: "done" });
  });

  it("carries the asker's own message for a fan of a list to the chatter as it is", async (context) => {
    if (!testDb) return context.skip();
    for (const ref of ["8401", "8402"]) await follower(ref, { seenMinutesAgo: 60 });
    const message = "hey Mark 🙃 little christmas favor to ask\nyou're one of the first people I thought of\n\nhttps://fansly.com/post/1";
    const tooLong = await agent("POST", "/api/v1/agent/pages/lora-1/fan-queues/preview", { fans: [{ ref: "8401", text: "x".repeat(2001) }] });
    expect(tooLong.statusCode).toBe(400);
    const preview = agentFanQueuePreviewResponseSchema.parse((await agent("POST", "/api/v1/agent/pages/lora-1/fan-queues/preview", {
      fans: [{ ref: "8401", why: "Писал про собак", text: message }, { ref: "8402" }],
    })).json());
    expect(preview.count).toBe(2);

    const queue = await create({
      name: "Санта лично", goal: "Отправить готовый текст", fans: [{ ref: "8401", why: "Писал про собак", text: `  ${message}  ` }, { ref: "8402" }],
      scenario: { action: "own" }, requestedBy: "dima", idempotencyKey: "santa-text-0001",
    });
    expect(queue.counts.pending).toBe(2);
    const edit = (replaceDrafts: object[]) =>
      agent("PATCH", `/api/v1/agent/fan-queues/${queue.queueId}`, { requestedBy: "dima", replaceDrafts });
    const draft = { fanRef: "8401", expectedText: message, expectedWhy: "Писал про собак", text: "shorter\nreply", why: "Check first" };
    expect((await edit([draft, draft])).statusCode).toBe(400);
    expect((await edit([{ ...draft, expectedWhy: null }])).statusCode).toBe(409);
    // The second fan has no draft. A conflict must roll back the first edit too.
    const conflict = await edit([draft, { ...draft, fanRef: "8402" }]);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ reason: "fan_queue_draft_conflict" });
    const edited = await edit([draft]);
    expect(edited.statusCode, edited.body).toBe(200);
    expect(edited.json().counts.pending).toBe(2);
    const next = { ...draft, expectedWhy: draft.why, text: "another" };
    expect((await edit([next])).statusCode).toBe(409); // stale message
    const portion = await take("vanya", queue.queueId, { count: 2 });
    const byRef = new Map(portion.items.map((item) => [item.fanRef, item]));
    expect(byRef.get("8401")).toMatchObject({ why: draft.why, text: draft.text });
    expect(byRef.get("8402")).toMatchObject({ text: null });
    expect((await edit([{ ...next, expectedText: draft.text }])).statusCode).toBe(409); // now leased
  });

  it("reserves each send once, invalidates the portion on edits and accepts only its receipt after closure", async (context) => {
    if (!testDb) return context.skip();
    const fans = [{ ref: "8501" }, { ref: "8502" }, { ref: "8503" }];
    for (const { ref } of fans) await follower(ref);
    const { queueId } = await create({
      name: "One task", goal: "Review first", fans, scenario: { action: "own" }, requestedBy: "dima", idempotencyKey: "single-attempt",
    });
    const edit = (body: Record<string, unknown>) => agent("PATCH", `/api/v1/agent/fan-queues/${queueId}`, { requestedBy: "dima", ...body });
    const legacy = await client("max", "POST", `/api/v1/client/pages/lora-1/fan-queues/${queueId}/take`, {});
    expect(legacy.json()).toMatchObject({ items: [], stopped: "update_required" });
    const start = (item: Awaited<ReturnType<typeof take>>["items"][number]) =>
      done("max", item.itemId, { outcome: "begin", act: "own", check: check(item) });
    const before = (await take("max", queueId)).items[0]!;
    expect((await edit({ goal: "Different instructions" })).statusCode).toBe(200);
    expect((await start(before)).statusCode).toBe(409);
    const [first, second, third] = (await take("max", queueId)).items;
    await fanWrote(third!.fanRef, 0);
    expect((await start(third!)).statusCode).toBe(409);
    const starts = await Promise.all([start(first!), start(first!)]);
    expect(starts.map((one) => one.statusCode).sort()).toEqual([200, 409]);
    const { attempt } = starts.find((one) => one.statusCode === 200)!.json();
    const closed = await edit({ status: "done" });
    expect(closed.json().counts).toMatchObject({ leased: 0, pending: 0, dropped: 2, uncertain: 1, sent: 0 });
    expect((await start(second!)).statusCode).toBe(409);
    const confirm = (who: string) => done(who, first!.itemId, { outcome: "sent", act: "own", attempt, platformMessageId: "777101" });
    expect((await confirm("vanya")).statusCode).toBe(409);
    expect((await confirm("max")).json()).toMatchObject({ state: "sent", today: { mine: 1, page: 1 } });
    expect((await q("select receipt_message_ref from fan_queue_items where id=$1", [first!.itemId])).rows[0].receipt_message_ref).toBe("777101");
    expect((await confirm("max")).statusCode).toBe(409);
  });

  it("keeps a personal message separate and a conditional task locked until a recent incoming is selected", async (context) => {
    if (!testDb) return context.skip();
    await follower("8601");
    const { queueId } = await create({
      name: "Specific request", fans: [{ ref: "8601", condition: "on_request", text: "Here it is" }],
      scenario: { action: "own" }, requestedBy: "dima", idempotencyKey: "specific-request",
    });
    const held = (await take("max", queueId)).items[0]!;
    expect(held.check).toMatchObject({ condition: "on_request", blockedBy: "waiting", chatCounts: false, evidence: [] });
    await sentFromChat("max", held.fanRef, "hand");
    expect((await done("max", held.itemId, { outcome: "sent", act: "own" })).statusCode).toBe(409);
    await fanWrote(held.fanRef, 0);
    await q("update message_archive set text_plain = 'where is the link?' where account_id = $1 and conversation_ref = $2", [page, `9${held.fanRef}`]);
    const fresh = (await take("max", queueId)).items[0]!;
    const begin = (evidence?: string) => done("max", fresh.itemId, { outcome: "begin", act: "own", check: { ...check(fresh), evidence } });
    expect(fresh.check.evidence).toMatchObject([{ text: "where is the link?" }]);
    expect((await begin()).statusCode).toBe(409);
    expect((await begin("unrelated")).statusCode).toBe(409);
    const { attempt } = (await begin(fresh.check.evidence[0]!.ref)).json();
    expect((await done("max", fresh.itemId, { outcome: "sent", act: "own", attempt, uncertain: true })).json())
      .toMatchObject({ state: "uncertain", today: { mine: 0, page: 0 } });
    expect((await take("max", queueId)).items).toEqual([]);
    expect((await begin(fresh.check.evidence[0]!.ref)).statusCode).toBe(409);
    const summary = async (who: string) => clientFanQueuesResponseSchema.parse(
      (await client(who, "GET", "/api/v1/client/pages/lora-1/fan-queues")).json(),
    ).queues.find((queue) => queue.queueId === queueId);
    expect(await summary("max")).toMatchObject({ uncertain: 1, pendingReceipts: [{ fanRef: "8601" }] });
    expect(await summary("vanya")).toMatchObject({ uncertain: 0, pendingReceipts: [] });
    // ChatSpace can provide a late matching receipt and echo. This closes
    // the original attempt, with no second reservation or send.
    const proof = () => done("max", fresh.itemId, { outcome: "sent", act: "own", attempt });
    expect((await proof()).json()).toMatchObject({ state: "sent", today: { mine: 1, page: 1 } });
    expect((await proof()).statusCode).toBe(409);
  });

  it("revokes a moved or expired lease, and refuses an impossible deferral without changing the saved date", async (context) => {
    if (!testDb) return context.skip();
    await follower("8701");
    const { queueId } = await create({
      name: "Deadline", fans: [{ ref: "8701" }], scenario: { action: "own" },
      distribution: "people", people: ["max"], requestedBy: "dima", idempotencyKey: "lease-recheck",
      endsAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    });
    const start = (who: string, item: Awaited<ReturnType<typeof take>>["items"][number]) =>
      done(who, item.itemId, { outcome: "begin", act: "own", check: check(item) });
    const first = (await take("max", queueId)).items[0]!;
    const moved = await agent("PATCH", `/api/v1/agent/fan-queues/${queueId}`, { requestedBy: "dima", move: { from: "max", to: "vanya" } });
    expect(moved.json().counts).toMatchObject({ pending: 1, leased: 0 });
    expect((await start("max", first)).statusCode).toBe(409);
    const second = (await take("vanya", queueId)).items[0]!;
    await q("update fan_queue_items set lease_until=now() - interval '1 minute' where id=$1", [second.itemId]);
    expect((await start("vanya", second)).statusCode).toBe(409);
    const current = (await take("vanya", queueId)).items[0]!;
    expect(current.check.version).not.toBe(second.check.version);
    expect((await start("vanya", second)).statusCode).toBe(409);
    const laterThanEnd = new Date(Date.now() + 24 * 60 * 60_000);
    await q("update fan_queue_items set not_before=$2 where id=$1", [current.itemId, laterThanEnd]);
    expect((await start("vanya", current)).statusCode).toBe(409);
    expect((await take("vanya", queueId)).items).toEqual([]);
    const summary = await agent("GET", `/api/v1/agent/fan-queues/${queueId}`);
    expect(summary.json().counts).toMatchObject({ pastDeadline: 1, leased: 0 });
    expect((await q("select not_before from fan_queue_items where id=$1", [current.itemId])).rows[0].not_before).toEqual(laterThanEnd);
  });
});
