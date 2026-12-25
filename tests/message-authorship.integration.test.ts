import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createFanslyPage, createModel, listAllAutomatedTexts, listFanAuthorshipShifts, listPageAuthorshipDays, listShiftReviewMessages } from "@agency_hub_core/db";

import { homeOfSale, type RuleSale } from "../apps/runtime/src/services/sale-rule.ts";
import { saleGaps } from "../apps/runtime/src/services/send-coverage.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount } from "../apps/runtime/src/services/auth.ts";
import { autoOpenings, isAutomatedText, readAutomatedSentTexts } from "../apps/runtime/src/services/automated-texts.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// How many of a page's personal outgoing messages have an author (Chat Memory
// week 1, plan §1): a Fansly mass message and one text sent to five chats
// within an hour are not personal; an author joins by the message id; «in a
// shift» is a minute some chatter had the page open.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let pageId = 0;
let userId = 0;
const T0 = new Date(Date.UTC(2026, 9, 26, 15, 0));
const at = (minute: number) => new Date(T0.getTime() + minute * 60_000);

async function sent(ref: string, conversation: string, minute: number, text: string, messageType = 1) {
  await testDb!.pool.query(
    `insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain, message_type)
     values ($1, 'fansly', $2, $3, 'model', true, $4, $5, $6)`,
    [pageId, conversation, ref, at(minute), text, messageType],
  );
}

describe("listPageAuthorshipDays", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "nikita", role: "chatter" }, { source: "cli" });
    userId = await fixtureUserId(app, "nikita");
    const model = await createModel(app.db, { slug: "ari", name: "Ari" });
    pageId = (await createFanslyPage(app.db, { modelId: model!.id, label: "ari-1" }))!.id;
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("counts personal messages only, with their authors and the ones sent in a shift", async (context) => {
    if (!testDb) return context.skip();
    // Two personal messages: one with an author, sent while the page was open; one from a phone, outside a shift.
    await sent("9100000001", "8100000001", 1, "hi babe");
    await sent("9100000002", "8100000002", 40, "you there?");
    // A Fansly mass message and one text to five chats within the hour: neither is personal.
    await sent("9100000003", "8100000003", 2, "new set is out", 2);
    for (let chat = 0; chat < 5; chat += 1) await sent(`910000001${chat}`, `810000001${chat}`, 10 + chat, "surprise in your dms");
    await testDb.pool.query(
      `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, conversation_ref, user_id, source, priced, with_media, observed_at)
       values ('fansly', $1, '9100000001', '7100000001', '8100000001', $2, 'fansly-extension', false, false, $3)`,
      [pageId, userId, at(1)],
    );
    await testDb.pool.query(
      "insert into chatter_activity_minutes (user_id, page_id, minute, input) values ($1, $2, $3, true)",
      [userId, pageId, at(1)],
    );

    const rows = await listPageAuthorshipDays(app.db, { from: at(0), to: at(120), pages: [pageId], burstMinFans: 5 });
    expect(rows).toEqual([{
      pageId, pageLabel: "ari-1", platform: "fansly", day: "2026-10-26",
      personal: 2, authored: 1, inShift: 1, inShiftAuthored: 1,
    }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("leaves out what one of our pages sends to another", async (context) => {
    if (!testDb) return context.skip();
    const model = await createModel(app.db, { slug: "own", name: "Own" });
    const from = (await createFanslyPage(app.db, { modelId: model!.id, label: "own-1" }))!.id;
    const to = (await createFanslyPage(app.db, { modelId: model!.id, label: "own-2" }))!.id;
    await testDb.pool.query("update pages set external_page_id = '7200000002' where id = $1", [to]);
    const archived = (ref: string, fan: string, minute: number) => testDb!.pool.query(
      `insert into message_archive (account_id, platform, conversation_ref, message_ref, fan_native_id, sender_role, is_sent_by_me, occurred_at, text_plain, message_type)
       values ($1, 'fansly', $2, $3, $2, 'model', true, $4, $3, 1)`, [from, fan, ref, at(minute)]);
    await archived("9200000001", "7200000002", 1);
    await archived("9200000002", "7200000009", 2);

    const rows = await listPageAuthorshipDays(app.db, { from: at(0), to: at(120), pages: [from], burstMinFans: 5 });
    expect(rows).toMatchObject([{ personal: 1, authored: 0 }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("leaves an automated welcome without an author out of the personal messages, never a chatter's message of the same text", async (context) => {
    if (!testDb) return context.skip();
    const model = await createModel(app.db, { slug: "welcome", name: "Welcome" });
    const page = (await createFanslyPage(app.db, { modelId: model!.id, label: "welcome-1" }))!.id;
    await testDb.pool.query(
      `insert into page_automated_messages (page_id, platform, automation_ref, trigger_type, message_text, first_observed_at, last_observed_at,
         content_hash, source_event_id, source_observation_id, source_account_seq)
       values ($1, 'fansly', 'auto-1', 3, 'Hey babe! Thanks for following, my menu is pinned on my page', $2, $2, $3, 1, 1, 1)`,
      [page, at(0), "c".repeat(64)],
    );
    const archived = (ref: string, conversation: string, minute: number, text: string) => testDb!.pool.query(
      `insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain, message_type)
       values ($1, 'fansly', $2, $3, 'model', true, $4, $5, 1)`, [page, conversation, ref, at(minute), text]);
    // Two welcomes from the platform (no author), in the chatter's open minute; one by hand with the same opening, authored;
    // one personal message from a phone.
    await archived("9200000001", "8200000001", 3, "hey babe!! thanks for following, my menu is pinned on my page 💕");
    await archived("9200000002", "8200000002", 4, "Hey babe! Thanks for following, my menu is pinned on my page");
    await archived("9200000003", "8200000003", 5, "Hey babe! Thanks for following, my menu is pinned on my page");
    await archived("9200000004", "8200000004", 6, "miss you already");
    await testDb.pool.query(
      `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, conversation_ref, user_id, source, priced, with_media, observed_at)
       values ('fansly', $1, '9200000003', '7200000003', '8200000003', $2, 'fansly-extension', false, false, $3)`,
      [page, userId, at(5)],
    );
    await testDb.pool.query(
      "insert into chatter_activity_minutes (user_id, page_id, minute, input) select $1, $2, m, true from generate_series($3::timestamptz, $4::timestamptz, interval '1 minute') m",
      [userId, page, at(3), at(5)],
    );
    const automatedTexts = await readAutomatedSentTexts(app.db, { from: at(0), to: at(120), pages: [page] });
    expect(automatedTexts.sort()).toEqual([
      "Hey babe! Thanks for following, my menu is pinned on my page",
      "hey babe!! thanks for following, my menu is pinned on my page 💕",
    ]);
    const rows = await listPageAuthorshipDays(app.db, { from: at(0), to: at(120), pages: [page], burstMinFans: 5, automatedTexts });
    expect(rows).toEqual([{
      pageId: page, pageLabel: "welcome-1", platform: "fansly", day: "2026-10-26",
      personal: 2, authored: 1, inShift: 1, inShiftAuthored: 1,
    }]);
    // Without them: the welcomes were personal messages without an author, in a shift.
    expect(await listPageAuthorshipDays(app.db, { from: at(0), to: at(120), pages: [page], burstMinFans: 5 }))
      .toMatchObject([{ personal: 4, authored: 1, inShift: 3, inShiftAuthored: 1 }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("knows a welcome behind a long run of punctuation, in Cyrillic, and with LIKE's own characters, never a mailing", async (context) => {
    if (!testDb) return context.skip();
    const model = await createModel(app.db, { slug: "edges", name: "Edges" });
    const page = (await createFanslyPage(app.db, { modelId: model!.id, label: "edges-1" }))!.id;
    const templates = [
      "Hello friend, welcome to my page",
      "Привет, котик! Спасибо за подписку, загляни в меню",
      "100% off_today \\ special deal for you",
    ];
    for (const [index, text] of templates.entries()) {
      await testDb.pool.query(
        `insert into page_automated_messages (page_id, platform, automation_ref, trigger_type, message_text, first_observed_at, last_observed_at,
           content_hash, source_event_id, source_observation_id, source_account_seq)
         values ($1, 'fansly', $2, 3, $3, $4, $4, $5, 1, 1, 1)`,
        [page, `edge-${index}`, text, at(0), String(index).repeat(64)],
      );
    }
    const archived = (ref: string, minute: number, text: string, messageType = 1) => testDb!.pool.query(
      `insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain, message_type)
       values ($1, 'fansly', $2, $3, 'model', true, $4, $5, $6)`, [page, `8${ref}`, ref, at(minute), text, messageType]);
    await archived("9400000001", 3, `${"!".repeat(401)}Hello friend, welcome to my page`);
    await archived("9400000002", 4, "ПРИВЕТ, котик!!! Спасибо за подписку, загляни в меню 💋");
    await archived("9400000003", 5, "100% OFF_TODAY \\ special deal for you!!");
    // `_` is a letter of the words here, never LIKE's any character: another text.
    await archived("9400000004", 6, "100% offXtoday special deal for you");
    // The welcome's text in a Fansly mass message: a mailing, not a candidate.
    await archived("9400000005", 7, "Hello friend, welcome to my page!", 2);
    const automatedTexts = await readAutomatedSentTexts(app.db, { from: at(0), to: at(120), pages: [page] });
    // Each as it is: the rule reads the text from its start, as «Разбор смены» does.
    expect([...automatedTexts].sort()).toEqual([
      `${"!".repeat(401)}Hello friend, welcome to my page`,
      "100% OFF_TODAY \\ special deal for you!!",
      "ПРИВЕТ, котик!!! Спасибо за подписку, загляни в меню 💋",
    ].sort());
    // The authorship read takes the same texts: of the four personal messages, only the other one stays.
    expect(await listPageAuthorshipDays(app.db, { from: at(0), to: at(120), pages: [page], burstMinFans: 5, automatedTexts }))
      .toMatchObject([{ personal: 1, authored: 0 }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("decides a text as «Разбор смены» reads it: its first 2000 characters, whatever stands between the words or their letters", async (context) => {
    if (!testDb) return context.skip();
    const model = await createModel(app.db, { slug: "bounds", name: "Bounds" });
    const page = (await createFanslyPage(app.db, { modelId: model!.id, label: "bounds-1" }))!.id;
    for (const [index, text] of ["Hello friend", "Привет, котик!", "İyi geceler"].entries()) {
      await testDb.pool.query(
        `insert into page_automated_messages (page_id, platform, automation_ref, trigger_type, message_text, first_observed_at, last_observed_at,
           content_hash, source_event_id, source_observation_id, source_account_seq)
         values ($1, 'fansly', $2, 3, $3, $4, $4, $5, 1, 1, 1)`,
        [page, `bounds-${index}`, text, at(0), String(index + 5).repeat(64)],
      );
    }
    const texts = {
      // A long run of punctuation between the words: the words open like the template.
      apart: `Hello${"!".repeat(401)}friend`,
      // The words past the 2000th character: neither read sees them.
      late: `${"!".repeat(2001)}Hello friend`,
      cyrillic: "ПРИВЕТ, котик!",
      turkish: "İyi geceler",
      other: "hello there",
    };
    for (const [index, text] of Object.values(texts).entries()) {
      // The fan wrote first: the chat is the shift's, and the review reads its page message.
      await testDb.pool.query(
        `insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain,
           message_type, fan_native_id)
         values ($1, 'fansly', $2, $3, 'fan', false, $4, 'hey', 1, $5), ($1, 'fansly', $2, $6, 'model', true, $7, $8, 1, null)`,
        [page, `850000000${index}`, `950000000${index}`, at(10 + index), `750000000${index}`, `950000001${index}`, at(11 + index), text],
      );
    }
    const automatedTexts = await readAutomatedSentTexts(app.db, { from: at(0), to: at(120), pages: [page] });
    expect([...automatedTexts].sort()).toEqual([texts.apart, texts.cyrillic, texts.turkish].sort());
    // The review's page messages, decided by the same rule on the text it reads: the same three.
    const openings = autoOpenings(await listAllAutomatedTexts(app.db));
    const rows = (await listShiftReviewMessages(app.db, {
      userId, pageIds: [page], workedPageIds: [page], from: at(0), to: at(120), horizonHours: 24, burstMinChats: 5,
      deletedUnseenSeconds: 60, broadcastOwnWords: 3, texts: "authorless",
    })).filter((row) => row.sent);
    expect(rows).toHaveLength(5);
    for (const row of rows) expect(isAutomatedText(row.text, openings)).toBe(automatedTexts.includes(row.text));
    expect(rows.filter((row) => isAutomatedText(row.text, openings)).map((row) => row.ref).sort()).toEqual(["9500000010", "9500000012", "9500000013"]);
    // And the authorship read leaves the same three out.
    expect(await listPageAuthorshipDays(app.db, { from: at(0), to: at(120), pages: [page], burstMinFans: 5, automatedTexts }))
      .toMatchObject([{ personal: 2, authored: 0 }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("takes a Fansly PPV the extension reported free for priced by the archive's price", async (context) => {
    if (!testDb) return context.skip();
    await testDb.pool.query(
      `insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain, message_type, price_mills)
       values ($1, 'fansly', '8300000001', '9300000001', 'model', true, $2, 'just for you', 1, 25000),
              ($1, 'fansly', '8300000001', '9300000002', 'model', true, $3, 'did you like it?', 1, null)`,
      [pageId, at(50), at(55)],
    );
    await testDb.pool.query(
      `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, conversation_ref, user_id, source, priced, with_media, observed_at)
       values ('fansly', $1, '9300000001', '7300000001', '8300000001', $2, 'fansly-extension', false, true, $3),
              ('fansly', $1, '9300000002', '7300000001', '8300000001', $2, 'fansly-extension', false, false, $4)`,
      [pageId, userId, at(50), at(55)],
    );
    expect(await listFanAuthorshipShifts(app.db, { pageId, fanRef: "7300000001" })).toMatchObject([{ messages: 2, priced: 1 }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);
  it("holds the colleague's sale in a gap but preserves a PPV sender", async (context) => {
    if (!testDb) return context.skip();
    const saleAt = new Date("2026-12-01T10:00:00Z");
    await testDb.pool.query(
      `insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain, message_type)
       values ($1, 'fansly', '8123', '991123', 'model', true, $2, 'personal', null)`, [pageId, saleAt]);
    const now = saleAt.getTime();
    const works = [{ ref: "held", userId, kind: "shift" as const, startedAt: now - 60_000, endedAt: now + 60_000 }];
    const sale: RuleSale = { ref: "123", pageId, occurredAt: now, netMills: 1000, kind: "tip", holders: ["held"],
      ppvSender: null, postTip: false, campaign: false, lastWriter: null, marks: [], resolution: null, claimedBy: null };
    expect(homeOfSale(sale, works, [], now).reason).toBe("holder");
    sale.authorsPending = (await saleGaps(app.db, [sale])).has(123);
    expect(homeOfSale(sale, works, [], now)).toMatchObject({ kind: "unknown", reason: "authors_pending", shares: [] });
    expect(homeOfSale({ ...sale, kind: "ppv", ppvSender: { userId, role: "chatter", leftAt: null } }, works, [], now))
      .toMatchObject({ kind: "shift", reason: "ppv_sender" });
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
