import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MASS_SEND_MIN_CHATS, REPLY_DELAY_BUCKETS } from "@agency_hub_core/contracts";
import { createFanslyPage, createModel, createOnlyFansPage, listPpvFacts, listReplyDelayCounts, upsertTransaction } from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount } from "../apps/runtime/src/services/auth.ts";
import { readReplyDelayCounts } from "../apps/runtime/src/services/automated-texts.ts";
import { byDelayOf, byPriceOf } from "../apps/runtime/src/services/team-sales.ts";
import { ppvCountOf } from "../apps/runtime/src/services/team-stat-days.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// «Продажи» (week-6.md). A: a personal PPV is bought by Fansly's offer state or
// OnlyFans' purchase time; its net is the fan's own purchase — of the offer on
// Fansly (never the offer's total over all its buyers), of the price within 3
// minutes one to one on OnlyFans; mass messages and bursts are not PPVs; the
// first PPV of a chat is the first priced personal message Hub holds there.
// B: a reply answers the fan's messages since the page's last personal one,
// timed from the first of them; a mass message answers nobody; a tip within
// 24 hours is a purchase, a subscription renewal is not.

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let fansly = 0;
let onlyfans = 0;
let lora = 0;
let vanya = 0;
const MIN = 60_000;
const now = Date.now();
const at = (minutesAgo: number) => new Date(now - minutesAgo * MIN);

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);

async function sent(pageId: number, platform: string, ref: string, input: { conv: string; minutesAgo: number; priceMills?: number; text?: string; type?: number }) {
  await q(`insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain,
             media_metadata, price_mills, message_type)
           values ($1, $2, $3, $4, 'model', true, $5, $6, '[{"type":"video"}]'::jsonb, $7, $8)`,
    [pageId, platform, input.conv, ref, at(input.minutesAgo), input.text ?? `ppv ${ref}`, input.priceMills ?? null, input.type ?? 1]);
}

async function fromFan(pageId: number, ref: string, input: { conv: string; fanRef: string; minutesAgo: number }) {
  await q(`insert into message_archive (account_id, platform, conversation_ref, message_ref, fan_native_id, sender_role, is_sent_by_me, occurred_at, text_plain)
           values ($1, 'fansly', $2, $3, $4, 'fan', false, $5, 'hey')`,
    [pageId, input.conv, ref, input.fanRef, at(input.minutesAgo)]);
}

async function authored(pageId: number, platform: string, ref: string, fanRef: string, minutesAgo: number) {
  await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
           values ($1, $2, $3, $4, $5, $6, true, true, $7, 'hand')`,
    [platform, pageId, ref, fanRef, vanya, platform === "fansly" ? "fansly-extension" : "chatspace-extension", at(minutesAgo)]);
}

describe("«Продажи»", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "vanya", role: "chatter" }, { source: "cli" });
    vanya = await fixtureUserId(app, "vanya");
    const ari = await createModel(app.db, { slug: "ari", name: "Ari" });
    fansly = (await createFanslyPage(app.db, { modelId: ari!.id, label: "ari-1" }))!.id;
    onlyfans = (await createOnlyFansPage(app.db, { modelId: ari!.id, label: "ari-of" }))!.id;

    // Fansly: Ваня's $25 PPV bought ($20 net — the offer's total of $60 is its three buyers'), then a $8 PPV without an author nobody bought.
    const sam = Number((await q("insert into fans (platform, platform_user_id, username) values ('fansly', '7000000001', 'sam') returning id")).rows[0].id);
    await q(`insert into page_dm_threads (platform_account_id, fan_id, platform_conversation_id, partner_platform_user_id, stored_message_count,
               message_coverage_status, last_message_at, oldest_stored_message_id, newest_stored_message_id)
             values ($1, $2, '8800000001', '7000000001', 1, 'complete', $3, '9000000001', '9000000001')`, [fansly, sam, at(120)]);
    await sent(fansly, "fansly", "9000000001", { conv: "8800000001", minutesAgo: 120, priceMills: 25_000 });
    await authored(fansly, "fansly", "9000000001", "7000000001", 120);
    await q(`insert into message_media_offers (page_id, platform, message_ref, offer_ordinal, media_offer_ref, conversation_ref, fan_platform_user_id,
               message_created_at, offer_type, mime_type, duration_ms, price_mills, purchase_state, sales_net_mills, first_observed_at, last_observed_at,
               content_hash, source_event_id, source_observation_id, source_account_seq)
             values ($1, 'fansly', '9000000001', 0, 'offer-1', '8800000001', '7000000001', $2, 1, 'video/mp4', 1000, 25000, 'purchased', 60000,
               now(), now(), $3, 1, 1, 1)`, [fansly, at(120), "a".repeat(64)]);
    await upsertTransaction(app.db, {
      platformAccountId: fansly, source: "fansly:rest", fanId: sam, transactionId: "sales-fansly-ppv", rawType: "7001",
      canonicalType: "message_purchase", transactionState: "posted", rawStatus: "ok", grossAmountMills: 25_000n,
      sourceDestinationAmountMills: 25_000n, creatorNetAmountMills: 20_000n, occurredAt: at(110), correlationId: "offer-1",
    });
    await sent(fansly, "fansly", "9000000002", { conv: "8800000001", minutesAgo: 60, priceMills: 8_000 });
    // A Fansly mass message and a burst of one text to five chats within the hour are not PPVs.
    await sent(fansly, "fansly", "9000000003", { conv: "8800000001", minutesAgo: 50, priceMills: 5_000, type: 2 });
    for (let chat = 0; chat < MASS_SEND_MIN_CHATS; chat += 1) {
      await sent(fansly, "fansly", `90000000${20 + chat}`, { conv: `88000000${10 + chat}`, minutesAgo: 30, priceMills: 12_000, text: "burst" });
    }

    // OnlyFans: Ваня's $15 PPV bought ($12 net); a $50 PPV of the same fan unlocked a minute later ($40 net) —
    // each purchase lies nearer the other's unlock, the price tells them apart.
    const fanId = Number((await q("insert into fans (platform, platform_user_id, username) values ('onlyfans', '500001', 'tom') returning id")).rows[0].id);
    const thread = Number((await q(
      `insert into page_dm_threads (platform_account_id, fan_id, platform_conversation_id, partner_platform_user_id, stored_message_count,
         message_coverage_status, last_message_at, oldest_stored_message_id, newest_stored_message_id)
       values ($1, $2, '500001', '500001', 1, 'complete', $3, '7000000100', '7000000100') returning id`, [onlyfans, fanId, at(90)])).rows[0].id);
    await sent(onlyfans, "onlyfans", "7000000100", { conv: "500001", minutesAgo: 90, priceMills: 15_000 });
    await authored(onlyfans, "onlyfans", "7000000100", "500001", 90);
    await q(`insert into page_dm_messages (conversation_id, platform_account_id, platform_message_id, sender_platform_user_id, sender_role, created_at,
               content, purchased_at)
             values ($1, $2, '7000000100', '1', 'model', $3, 'ppv', $4)`, [thread, onlyfans, at(90), at(80)]);
    await upsertTransaction(app.db, {
      platformAccountId: onlyfans, source: "ofapi:webhook", fanId, transactionId: "sales-of-ppv", rawType: "message",
      canonicalType: "message_purchase", transactionState: "posted", rawStatus: "ok", grossAmountMills: 15_000n,
      sourceDestinationAmountMills: 15_000n, creatorNetAmountMills: 12_000n, occurredAt: at(79),
    });
    await sent(onlyfans, "onlyfans", "7000000101", { conv: "500001", minutesAgo: 85, priceMills: 50_000 });
    await q(`insert into page_dm_messages (conversation_id, platform_account_id, platform_message_id, sender_platform_user_id, sender_role, created_at,
               content, purchased_at)
             values ($1, $2, '7000000101', '1', 'model', $3, 'ppv', $4)`, [thread, onlyfans, at(85), at(79)]);
    await upsertTransaction(app.db, {
      platformAccountId: onlyfans, source: "ofapi:webhook", fanId, transactionId: "sales-of-ppv-2", rawType: "message",
      canonicalType: "message_purchase", transactionState: "posted", rawStatus: "ok", grossAmountMills: 50_000n,
      sourceDestinationAmountMills: 50_000n, creatorNetAmountMills: 40_000n, occurredAt: at(80),
    });

    // B on lora-1: the fan wrote twice, Ваня answered 10 minutes after the first and the fan tipped;
    // then a mass message (no reply) and an answer 100 minutes late followed only by a renewal; then a quick answer.
    lora = (await createFanslyPage(app.db, { modelId: ari!.id, label: "lora-1" }))!.id;
    const rick = Number((await q("insert into fans (platform, platform_user_id, username) values ('fansly', '7000000050', 'rick') returning id")).rows[0].id);
    const chat = { conv: "8800000050", fanRef: "7000000050" };
    await fromFan(lora, "9100000001", { ...chat, minutesAgo: 300 });
    await fromFan(lora, "9100000002", { ...chat, minutesAgo: 298 });
    await sent(lora, "fansly", "9100000003", { conv: chat.conv, minutesAgo: 290 });
    await authored(lora, "fansly", "9100000003", chat.fanRef, 290);
    await fromFan(lora, "9100000004", { ...chat, minutesAgo: 200 });
    await sent(lora, "fansly", "9100000005", { conv: chat.conv, minutesAgo: 199, type: 2 });
    await sent(lora, "fansly", "9100000006", { conv: chat.conv, minutesAgo: 100 });
    await fromFan(lora, "9100000007", { ...chat, minutesAgo: 50 });
    await sent(lora, "fansly", "9100000008", { conv: chat.conv, minutesAgo: 48 });
    const paid = async (id: string, canonicalType: "tip" | "subscription", minutesAgo: number) => upsertTransaction(app.db, {
      platformAccountId: lora, source: "fansly:rest", fanId: rick, transactionId: id, rawType: canonicalType,
      canonicalType, transactionState: "posted", rawStatus: "ok", grossAmountMills: 10_000n,
      sourceDestinationAmountMills: 10_000n, creatorNetAmountMills: 8_000n, occurredAt: at(minutesAgo),
    });
    await paid("sales-tip", "tip", 280);
    await paid("sales-renewal", "subscription", 90);
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("finds each personal PPV with its author, purchase, net and whether it is the chat's first", async (context) => {
    if (!testDb) return context.skip();
    const rows = await listPpvFacts(app.db, { from: at(24 * 60), to: new Date(now + MIN), pages: "all", burstMinFans: MASS_SEND_MIN_CHATS });
    const facts = rows
      .map(({ pageLabel, priceMills, bought, netMills, firstPpv, username }) => ({ pageLabel, priceMills, bought, netMills, firstPpv, username }))
      .sort((a, b) => a.pageLabel.localeCompare(b.pageLabel) || b.priceMills - a.priceMills);
    expect(facts).toEqual([
      { pageLabel: "ari-1", priceMills: 25_000, bought: true, netMills: 20_000, firstPpv: true, username: "vanya" },
      { pageLabel: "ari-1", priceMills: 8_000, bought: false, netMills: 0, firstPpv: false, username: null },
      { pageLabel: "ari-of", priceMills: 50_000, bought: true, netMills: 40_000, firstPpv: false, username: null },
      { pageLabel: "ari-of", priceMills: 15_000, bought: true, netMills: 12_000, firstPpv: true, username: "vanya" },
    ]);

    // $25 is the top of the $10–25 bucket; every bucket is listed, empty ones too.
    expect(byPriceOf(rows.filter((row) => row.userId === vanya).map(ppvCountOf))).toEqual([
      { bucket: "upTo10", sent: 0, bought: 0, netMills: 0 },
      { bucket: "10to25", sent: 2, bought: 2, netMills: 32_000 },
      { bucket: "25to50", sent: 0, bought: 0, netMills: 0 },
      { bucket: "50to100", sent: 0, bought: 0, netMills: 0 },
      { bucket: "over100", sent: 0, bought: 0, netMills: 0 },
    ]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("times each reply from the fan's first waiting message and sees a purchase within 24 hours", async (context) => {
    if (!testDb) return context.skip();
    const bounds = REPLY_DELAY_BUCKETS.flatMap((bucket) => (bucket.underSeconds === null ? [] : [bucket.underSeconds]));
    const rows = await listReplyDelayCounts(app.db, {
      from: at(24 * 60), to: new Date(now + MIN), pages: [lora], burstMinFans: MASS_SEND_MIN_CHATS, delayBounds: bounds,
    });
    expect(rows.map(({ username, bucket, replies, bought }) => ({ username, bucket, replies, bought })).sort((a, b) => a.bucket - b.bucket)).toEqual([
      { username: null, bucket: 0, replies: 1, bought: 0 },
      { username: "vanya", bucket: 1, replies: 1, bought: 1 },
      { username: null, bucket: 3, replies: 1, bought: 0 },
    ]);
    expect(byDelayOf(rows).map((cell) => [cell.bucket, cell.replies, cell.bought])).toEqual([
      ["under5m", 1, 0], ["5to15m", 1, 1], ["15to60m", 0, 0], ["1to6h", 1, 0], ["over6h", 0, 0],
    ]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("takes no reply from an automated welcome without an author: the fan's wait goes on to the chatter's answer", async (context) => {
    if (!testDb) return context.skip();
    const model = await createModel(app.db, { slug: "greeted", name: "Greeted" });
    const page = (await createFanslyPage(app.db, { modelId: model!.id, label: "greeted-1" }))!.id;
    await q(`insert into page_automated_messages (page_id, platform, automation_ref, trigger_type, message_text, first_observed_at, last_observed_at,
               content_hash, source_event_id, source_observation_id, source_account_seq)
             values ($1, 'fansly', 'auto-welcome', 3, 'Welcome cutie! So happy you are here, my menu is on my wall', now(), now(), $2, 1, 1, 1)`,
      [page, "d".repeat(64)]);
    const chat = { conv: "8800000090", fanRef: "7000000090" };
    // The fan wrote; the platform's welcome went a second later (no author); the chatter answered 10 minutes after the fan.
    await fromFan(page, "9190000001", { ...chat, minutesAgo: 120 });
    await sent(page, "fansly", "9190000002", { conv: chat.conv, minutesAgo: 120 - 1 / 60, text: "Welcome cutie! So happy you are here, my menu is on my wall" });
    await sent(page, "fansly", "9190000003", { conv: chat.conv, minutesAgo: 110, text: "hey you, how is your evening going?" });
    await authored(page, "fansly", "9190000003", chat.fanRef, 110);
    const bounds = REPLY_DELAY_BUCKETS.flatMap((bucket) => (bucket.underSeconds === null ? [] : [bucket.underSeconds]));
    const input = { from: at(24 * 60), to: new Date(now + MIN), pages: [page], burstMinFans: MASS_SEND_MIN_CHATS, delayBounds: bounds };
    const shape = (rows: Awaited<ReturnType<typeof listReplyDelayCounts>>) => rows.map(({ username, bucket, replies }) => ({ username, bucket, replies }));
    // «Продажи → Ответы» and «Статистика» read it through the one helper.
    expect(shape(await readReplyDelayCounts(app.db, input))).toEqual([{ username: "vanya", bucket: 1, replies: 1 }]);
    // Before: the welcome «answered» in a second, and the chatter's answer was nobody's reply.
    expect(shape(await listReplyDelayCounts(app.db, input))).toEqual([{ username: null, bucket: 0, replies: 1 }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("says the same of a day whatever period it is read in: a fan waiting since before the read is known", async (context) => {
    if (!testDb) return context.skip();
    const model = await createModel(app.db, { slug: "waited", name: "Waited" });
    const page = (await createFanslyPage(app.db, { modelId: model!.id, label: "waited-1" }))!.id;
    const DAY = 24 * 60;
    // The fan wrote six days ago and a day ago, the answer came an hour after that: a wait of days is no reply time.
    const waiting = { conv: "8800000095", fanRef: "7000000095" };
    await fromFan(page, "9195000001", { ...waiting, minutesAgo: 6 * DAY });
    await fromFan(page, "9195000002", { ...waiting, minutesAgo: DAY });
    await sent(page, "fansly", "9195000003", { conv: waiting.conv, minutesAgo: DAY - 60, text: "sorry, I was away" });
    // Here the old message was answered: the hour is the fan's wait.
    const answered = { conv: "8800000096", fanRef: "7000000096" };
    await fromFan(page, "9196000001", { ...answered, minutesAgo: 6 * DAY });
    await sent(page, "fansly", "9196000002", { conv: answered.conv, minutesAgo: 6 * DAY - 10, text: "hey" });
    await fromFan(page, "9196000003", { ...answered, minutesAgo: DAY });
    await sent(page, "fansly", "9196000004", { conv: answered.conv, minutesAgo: DAY - 60, text: "back again?" });
    const bounds = REPLY_DELAY_BUCKETS.flatMap((bucket) => (bucket.underSeconds === null ? [] : [bucket.underSeconds]));
    const late = async (minutesBack: number) => (await listReplyDelayCounts(app.db, {
      from: at(minutesBack), to: new Date(now + MIN), pages: [page], burstMinFans: MASS_SEND_MIN_CHATS, delayBounds: bounds,
    })).filter((row) => row.bucket > 1).map(({ bucket, replies }) => ({ bucket, replies }));
    expect(await late(2 * DAY)).toEqual([{ bucket: 3, replies: 1 }]);
    expect(await late(10 * DAY)).toEqual([{ bucket: 3, replies: 1 }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("pairs two OnlyFans unlocks of one price with their own purchases, one to one", async (context) => {
    if (!testDb) return context.skip();
    // Two $10 PPVs unlocked at T and T+2:30; purchases at T−1:00 and T+3:00. The first purchase lies outside
    // the second unlock's 3 minutes, the second within both: each unlock still gets its own $8.
    const model = await createModel(app.db, { slug: "pair", name: "Pair" });
    const page = (await createOnlyFansPage(app.db, { modelId: model!.id, label: "pair-of" }))!.id;
    const fanId = Number((await q("insert into fans (platform, platform_user_id, username) values ('onlyfans', '500077', 'twin') returning id")).rows[0].id);
    const thread = Number((await q(
      `insert into page_dm_threads (platform_account_id, fan_id, platform_conversation_id, partner_platform_user_id, stored_message_count,
         message_coverage_status, last_message_at, oldest_stored_message_id, newest_stored_message_id)
       values ($1, $2, '500077', '500077', 2, 'complete', $3, '7000000700', '7000000701') returning id`, [page, fanId, at(40)])).rows[0].id);
    const unlockAt = now - 30 * MIN;
    for (const [ref, sentAgo, unlockedAt] of [["7000000700", 40, unlockAt], ["7000000701", 39, unlockAt + 150_000]] as const) {
      await sent(page, "onlyfans", ref, { conv: "500077", minutesAgo: sentAgo, priceMills: 10_000 });
      await q(`insert into page_dm_messages (conversation_id, platform_account_id, platform_message_id, sender_platform_user_id, sender_role, created_at,
                 content, purchased_at)
               values ($1, $2, $3, '1', 'model', $4, 'ppv', $5)`, [thread, page, ref, at(sentAgo), new Date(unlockedAt)]);
    }
    for (const [id, offset] of [["pair-of-1", -60_000], ["pair-of-2", 180_000]] as const) {
      await upsertTransaction(app.db, {
        platformAccountId: page, source: "ofapi:webhook", fanId, transactionId: id, rawType: "message",
        canonicalType: "message_purchase", transactionState: "posted", rawStatus: "ok", grossAmountMills: 10_000n,
        sourceDestinationAmountMills: 10_000n, creatorNetAmountMills: 8_000n, occurredAt: new Date(unlockAt + offset),
      });
    }
    const rows = await listPpvFacts(app.db, { from: at(24 * 60), to: new Date(now + MIN), pages: [page], burstMinFans: MASS_SEND_MIN_CHATS });
    expect(rows.map((row) => [row.bought, row.netMills])).toEqual([[true, 8_000], [true, 8_000]]);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
