import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { MASS_SEND_MIN_CHATS, SHIFT_REVIEW_BROADCAST_OWN_WORDS, SHIFT_REVIEW_DELETED_UNSEEN_SECONDS } from "@agency_hub_core/contracts";
import {
  createFanslyPage, createModel, createOnlyFansPage, insertPersonLogin, insertPersonRow, listShiftPaidEvents, listShiftReviewMessages,
} from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount, type AuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { clearRecentPeopleWorkCache } from "../apps/runtime/src/services/recent-work.ts";
import { readAccountShiftLive } from "../apps/runtime/src/services/shift-live.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// Workboard's five live numbers of a going shift (`accountShiftLive`): the review's chats of the shift at this minute,
// the socket's fan messages the archive lacks yet, the fans' payments (a post's tip left out by its sender and time, an
// OnlyFans webhook late by its row's time, an answer from the payment's own time, a confirmed send of the chatter's or a
// colleague's before the archive has it), a purchase a minute ago taking its PPV off at once, a narrow session's counts
// with no fan, a page taken from the login naming no fan, a login of nobody alone, a stand-in page reading no chat, and
// the test realm's wall.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
const MIN = 60_000;
/** The minute the data is written around; every read asks as of it. */
const T0 = Math.floor(Date.now() / MIN) * MIN;
const NOW = new Date(T0);
const at = (minutesBefore: number) => new Date(T0 - minutesBefore * MIN);
const pages = { f: 0, o: 0, g: 0, standIn: 0 };
const users = { chatter: 0, lonely: 0, other: 0, tester: 0 };
let ref = 9_300_000_000;
const nextRef = () => String((ref += 1));

// Chats of the Fansly page (numeric, as the platform's), each with its fan.
const CONV = { wait: "7400000000000000001", ppv: "7400000000000000002", bought: "7400000000000000003", paid: "7400000000000000004",
  postTip: "7400000000000000005", live: "7400000000000000006", reply: "7400000000000000007" };
const FAN = { wait: "7410000000000000001", ppv: "7410000000000000002", bought: "7410000000000000003", paid: "7410000000000000004",
  postTip: "7410000000000000005", live: "7410000000000000006", reply: "7410000000000000007" };
const fanIds: Record<string, number> = {};
const OF_FAN = { late: "8100000001", fresh: "8100000002", colleague: "8100000003", noise: "8100000009" };

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);

/** A going shift: a minute of work each minute from `from` to `to` minutes before T0 on these pages, a send every two minutes on the first. */
async function going(userId: number, onPages: readonly number[], from: number, to: number) {
  for (const page of onPages) {
    await q(`insert into chatter_activity_minutes (user_id, page_id, minute, input)
             select $1, $2, minute, true from generate_series($3::timestamptz, $4::timestamptz, interval '1 minute') minute`,
    [userId, page, at(from), at(to)]);
  }
  const base = ref + 1;
  ref += 1_000;
  await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
           select 'fansly', $1, ($2::bigint + n)::text, '7490000000000000099', $3, 'fansly-extension', false, false, $4::timestamptz + interval '2 minutes' * n, 'hand'
           from generate_series(0, 299) n where $4::timestamptz + interval '2 minutes' * n < $5::timestamptz`,
  [onPages[0], base, userId, at(from), at(to)]);
}

async function fan(platform: "fansly" | "onlyfans", page: number, fanRef: string, conv: string, name: string) {
  const id = Number((await q("insert into fans (platform, platform_user_id, username, display_name) values ($1, $2, $3, $4) returning id",
    [platform, fanRef, `u${fanRef}`, name])).rows[0].id);
  await q(`insert into page_dm_threads (platform_account_id, fan_id, platform_conversation_id, partner_platform_user_id, partner_username, last_message_at)
           values ($1, $2, $3, $4, $5, now())`, [page, id, conv, fanRef, `u${fanRef}`]);
  fanIds[fanRef] = id;
  return id;
}

/** A message of the archive: the fan's, or the page's (then the chatter's when `by` is given: its send reported). */
async function message(page: number, conv: string, minutesBefore: number, side: "fan" | "page", extra: { price?: number; by?: number; fanRef?: string; ref?: string; platform?: string } = {}) {
  const messageRef = extra.ref ?? nextRef();
  const platform = extra.platform ?? "fansly";
  await q(`insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain,
             media_metadata, message_type, is_tip, tip_amount_mills, price_mills, fan_native_id)
           values ($1, $2, $3, $4, $5, $6, $7, $8, '[]'::jsonb, 1, false, 0, $9, $10)`,
  [page, platform, conv, messageRef, side === "fan" ? "fan" : "model", side === "page", at(minutesBefore),
    side === "fan" ? `fan words ${messageRef}` : `page words ${messageRef}`, extra.price ?? null, side === "fan" ? extra.fanRef ?? null : null]);
  if (side === "page" && extra.by !== undefined) {
    await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, conversation_ref, user_id, source, priced, with_media, observed_at, composed_with)
             values ($1, $2, $3, $4, $5, $6, $7, $8, false, $9, 'hand')`,
    [platform, page, messageRef, extra.fanRef ?? "7490000000000000099", platform === "fansly" ? conv : null, extra.by,
      platform === "fansly" ? "fansly-extension" : "chatspace-extension", extra.price !== undefined, at(minutesBefore)]);
  }
  return messageRef;
}

async function payment(page: number, fanRef: string, kind: "tip" | "message_purchase", minutesBefore: number, extra: { createdBefore?: number; transactionId?: string } = {}) {
  await q(`insert into transactions (platform_account_id, fan_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
             gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, occurred_at, source, currency, created_at)
           values ($1, $2, $3, $4::text, $4::text::transaction_type, 'posted', 'ok', 10000, 10000, 8000, $5, $6, 'USD', $7)`,
  [page, fanIds[fanRef], extra.transactionId ?? `tx-${nextRef()}`, kind, at(minutesBefore), page === pages.o ? "ofapi:webhook" : "fansly:rest",
    at(extra.createdBefore ?? minutesBefore)]);
}

function principalOf(userId: number, username: string, pageIds: number[], extra: Partial<AuthPrincipal> = {}): AuthPrincipal {
  return {
    authMethod: "session",
    authSessionId: 1,
    user: { id: userId, username, role: "chatter", mustChangePassword: false, assignedPages: [] },
    assignedPageIds: pageIds,
    ...extra,
  } as AuthPrincipal;
}

async function personOf(userId: number, code: string, pageIds: readonly number[], test = false) {
  const row = await insertPersonRow(app.db, {
    code, displayName: code, kind: "human", role: "chatter", state: "working", leftOn: null, telegramUserId: null,
    telegramHandle: null, reportTag: null, onboarding: [], note: null, importNotes: [], origin: "owner", createdByUserId: null, isTest: test,
  });
  await insertPersonLogin(app.db, { personId: row.id, userId, linkedByUserId: null });
  for (const [position, page] of pageIds.entries()) {
    await q("insert into person_working_pages (person_id, page_id, position) values ($1, $2, $3)", [row.id, page, position]);
  }
}

/** The live read as of T0, the shared recent read forgotten first (the rows changed under it). */
async function live(principal: AuthPrincipal) {
  clearRecentPeopleWorkCache();
  return readAccountShiftLive(app, principal, NOW);
}

const chatter = () => principalOf(users.chatter, "lv-chatter", [pages.f, pages.o]);

describe("the live numbers of a going shift", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    const model = await createModel(app.db, { slug: "lv", name: "Live" });
    pages.f = (await createFanslyPage(app.db, { modelId: model!.id, label: "lv-f" }))!.id;
    pages.o = (await createOnlyFansPage(app.db, { modelId: model!.id, label: "lv-o" }))!.id;
    pages.g = (await createFanslyPage(app.db, { modelId: model!.id, label: "lv-g" }))!.id;
    // The test team's model (0414) and its page standing in for the live Fansly page (0435).
    const testModel = Number((await q("insert into models (slug, name, is_test) values ('tst', 'Test team', true) returning id")).rows[0].id);
    pages.standIn = (await createFanslyPage(app.db, { modelId: testModel, label: "tst-1" }))!.id;
    await q("update pages set stands_in_for_page_id = $1 where id = $2", [pages.f, pages.standIn]);
    for (const [key, username] of [["chatter", "lv-chatter"], ["lonely", "lv-lonely"], ["other", "lv-other"], ["tester", "tst-chatter"]] as const) {
      await createUserAccount(app, { username, role: "chatter" }, { source: "cli" });
      users[key] = await fixtureUserId(app, username);
    }
    await personOf(users.chatter, "lv-chatter", [pages.f, pages.o]);
    await personOf(users.tester, "tst-chatter", [pages.standIn], true);

    // The chatter's shift: two and a half hours on both pages, going on; enough sends to be a shift.
    await going(users.chatter, [pages.f, pages.o], 150, 1);
    // An OnlyFans send of the chatter's the archive holds: the page is no stranger to it.
    await message(pages.o, OF_FAN.noise, 100, "page", { by: users.chatter, fanRef: OF_FAN.noise, platform: "onlyfans" });

    for (const key of Object.keys(CONV) as Array<keyof typeof CONV>) await fan("fansly", pages.f, FAN[key], CONV[key], `Live Fan ${key}`);
    // M3: wrote 50 minutes ago, quiet twenty minutes, wrote again; the socket holds its second message too (one message).
    await message(pages.f, CONV.wait, 50, "fan", { fanRef: FAN.wait });
    const second = await message(pages.f, CONV.wait, 30, "fan", { fanRef: FAN.wait });
    await q(`insert into dm_live_messages (page_id, platform_message_id, platform_conversation_id, sender_platform_user_id, is_sent_by_page,
               created_at, content, attachments, message_type, decoder_version)
             values ($1, $2, $3, $4, false, $5, 'socket copy', '[]'::jsonb, 1, 1)`, [pages.f, second, CONV.wait, FAN.wait, at(30)]);
    // M3 from the socket alone: a fan's message the archive does not hold yet; a deleted one and one the check refused are none.
    for (const [minutes, deleted, outcome] of [[40, false, null], [35, true, null], [33, false, "not_found"]] as const) {
      await q(`insert into dm_live_messages (page_id, platform_message_id, platform_conversation_id, sender_platform_user_id, is_sent_by_page,
                 created_at, content, attachments, message_type, decoder_version, deleted_at, confirm_outcome)
               values ($1, $2, $3, $4, false, $5, 'only the socket', '[]'::jsonb, 1, 1, $6, $7)`,
      [pages.f, nextRef(), CONV.live, FAN.live, at(minutes), deleted ? at(minutes - 1) : null, outcome]);
    }
    // M1: the chatter answered with a PPV 100 minutes ago and nobody wrote since; the fan is online.
    await message(pages.f, CONV.ppv, 120, "fan", { fanRef: FAN.ppv });
    await message(pages.f, CONV.ppv, 100, "page", { by: users.chatter, price: 20_000, fanRef: FAN.ppv });
    await q("insert into page_fans (fan_id, platform_account_id, external_presence_at) values ($1, $2, $3)", [fanIds[FAN.ppv], pages.f, at(2)]);
    // M1: a PPV 90 minutes ago the fan buys in a test below.
    await message(pages.f, CONV.bought, 90, "page", { by: users.chatter, price: 25_000, fanRef: FAN.bought });
    // M5: a reply in the last hour, three minutes after the fan.
    await message(pages.f, CONV.reply, 40, "fan", { fanRef: FAN.reply });
    await message(pages.f, CONV.reply, 37, "page", { by: users.chatter, fanRef: FAN.reply });
    // M2: a tip 20 minutes ago with no word since; a post's tip 25 minutes ago, which waits for no answer in a chat. As
    // on production, the post's tip names no transaction: it is told by its sender and its time.
    await payment(pages.f, FAN.paid, "tip", 20);
    await payment(pages.f, FAN.postTip, "tip", 25);
    await q(`insert into creator_post_tips (account_id, platform, platform_post_id, platform_tip_id, tip_sender_platform_user_id, post_tip_amount_mills,
               occurred_at, receiver_transaction_ref, first_observed_at, last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq)
             values ($1, 'fansly', 'post-1', 'tip-1', $2, 10000, $3, null, $3, $3, $4, 1, 1, 1)`, [pages.f, FAN.postTip, at(25), "e".repeat(64)]);

    // Logins of nobody (no person behind them), each with a short shift of their own on another page.
    await going(users.lonely, [pages.g], 60, 1);
    await going(users.other, [pages.g], 45, 1);

    // The test team's chatter on the stand-in: a going shift, and a fan's message there it must never read.
    await going(users.tester, [pages.standIn], 150, 1);
    await message(pages.standIn, "7499000000000000001", 50, "fan", { fanRef: "7499000000000000011" });
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("counts M1 to M5 of the chatter's shift going on, the fans named for a full session", async (context) => {
    if (!testDb) return context.skip();
    const answer = await live(chatter());
    expect(answer.serverNow).toBe(NOW.toISOString());
    expect(answer.shifts).toHaveLength(1);
    const [shift] = answer.shifts;
    expect(shift!.key.startsWith(`${users.chatter}:`)).toBe(true);
    expect([...shift!.pages].sort()).toEqual(["lv-f", "lv-o"]);
    // M4: two and a half hours and 75 sends: a shift were it closed now.
    expect(shift!.threshold).toBeNull();
    // M1: two PPVs without a word for an hour and more; the first fan online.
    expect(shift!.ppv).toMatchObject({ count: 2, chats: 2, oldestSeconds: 100 * 60, fanActive: 1, twoInRowChats: 0 });
    expect(shift!.ppv.items!.map((item) => [item.conversationRef, item.fanName, item.fanOnline])).toEqual([
      [CONV.ppv, "Live Fan ppv", true],
      [CONV.bought, "Live Fan bought", null],
    ]);
    // M2: the tip, not the post's tip.
    expect(shift!.paid).toMatchObject({ count: 1, oldestSeconds: 20 * 60 });
    expect(shift!.paid.items).toEqual([{ pageLabel: "lv-f", platform: "fansly", conversationRef: CONV.paid, fanName: "Live Fan paid", kind: "tip", waitingSeconds: 20 * 60 }]);
    // M3: the fan who came back, then the socket's fan; the deleted and refused socket messages start no wait.
    expect(shift!.waiting).toMatchObject({ over: 2, oldestSeconds: 50 * 60, cameBack: 1 });
    expect(shift!.waiting.items!.map((item) => [item.conversationRef, item.waitingSeconds, item.cameBack])).toEqual([
      [CONV.wait, 50 * 60, true],
      [CONV.live, 40 * 60, false],
    ]);
    // M5: the last hour's reply beside the shift's two (the PPV answered a fan too).
    expect(shift!.pace).toEqual({ hourMedianSeconds: 180, hourReplies: 1, shiftMedianSeconds: 690, shiftReplies: 2 });
    expect(shift!.stalePages).toEqual([]);
    // No amount anywhere.
    expect(JSON.stringify(answer)).not.toMatch(/\b(10000|8000|20000|25000)\b|[Mm]ills|[Aa]mount/);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("names no fan of a page taken from the login, even when a disabled login of the same person still holds an assignment", async (context) => {
    if (!testDb) return context.skip();
    // A disabled old login of the same person still holds an assignment row to the revoked Fansly page.
    await createUserAccount(app, { username: "lv-chatter-old", role: "chatter" }, { source: "cli" });
    const oldLogin = await fixtureUserId(app, "lv-chatter-old");
    const personId = Number((await q("select person_id from person_logins where user_id = $1", [users.chatter])).rows[0].person_id);
    await q("insert into person_logins (user_id, person_id) values ($1, $2)", [oldLogin, personId]);
    await q("insert into user_page_assignments (user_id, platform_account_id) values ($1, $2) on conflict do nothing", [oldLogin, pages.f]);
    await q("update users set disabled_at = now() where id = $1", [oldLogin]);
    // The Fansly page was taken from the active login; the person still works the OnlyFans page of the same model.
    const answer = await live(principalOf(users.chatter, "lv-chatter", [pages.o]));
    expect(answer.shifts).toHaveLength(1);
    const [shift] = answer.shifts;
    expect(shift!.ppv).toMatchObject({ count: 0, items: [] });
    expect(shift!.paid).toMatchObject({ count: 0, items: [] });
    expect(shift!.waiting).toMatchObject({ over: 0, items: [] });
    const body = JSON.stringify(answer);
    expect(body).not.toContain("Live Fan");
    for (const conv of Object.values(CONV)) expect(body).not.toContain(conv);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("reads the socket's fan messages the archive lacks without a second copy of one it holds", async (context) => {
    if (!testDb) return context.skip();
    const read = (liveIncoming: boolean) => listShiftReviewMessages(app.db, {
      userId: users.chatter, pageIds: [pages.f], workedPageIds: [pages.f], from: at(150), to: new Date(T0 + 1), horizonHours: 72,
      burstMinChats: MASS_SEND_MIN_CHATS, deletedUnseenSeconds: SHIFT_REVIEW_DELETED_UNSEEN_SECONDS, broadcastOwnWords: SHIFT_REVIEW_BROADCAST_OWN_WORDS,
      texts: "mine", liveIncoming,
    });
    const withSocket = await read(true);
    const waitRefs = withSocket.filter((row) => row.conv === CONV.wait).map((row) => row.ref);
    expect(waitRefs).toHaveLength(2);
    expect(new Set(waitRefs).size).toBe(2);
    expect(withSocket.filter((row) => row.conv === CONV.wait).every((row) => !row.unarchived)).toBe(true);
    const socket = withSocket.filter((row) => row.conv === CONV.live);
    expect(socket.map((row) => [row.sent, row.unarchived, row.at.getTime()])).toEqual([[false, true, at(40).getTime()]]);
    // Off by default: a closed shift's numbers read the archive alone.
    expect((await read(false)).some((row) => row.conv === CONV.live)).toBe(false);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("leaves a post's tip out of the payments and names no amount or seller", async (context) => {
    if (!testDb) return context.skip();
    const events = await listShiftPaidEvents(app.db, { pageIds: [pages.f], from: at(150), to: new Date(T0 + 1) });
    expect(events.map((one) => [one.conv, one.kind])).toEqual([[CONV.paid, "tip"]]);
    expect(Object.keys(events[0]!).sort()).toEqual(["conv", "kind", "knownAt", "messageRef", "occurredAt", "pageId", "platform"]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("gives a narrow session every count and no fan: no names, no chats", async (context) => {
    if (!testDb) return context.skip();
    const answer = await live(principalOf(users.chatter, "lv-chatter", [pages.f, pages.o], { narrowDeviceTokenId: 1 }));
    const [shift] = answer.shifts;
    expect(shift!.ppv).toEqual({ count: 2, chats: 2, oldestSeconds: 100 * 60, fanActive: 0, twoInRowChats: 0 });
    expect(shift!.paid).toEqual({ count: 1, oldestSeconds: 20 * 60 });
    expect(shift!.waiting).toEqual({ over: 2, oldestSeconds: 50 * 60, cameBack: 1 });
    expect(JSON.stringify(answer)).not.toContain("Live Fan");
    expect(JSON.stringify(answer)).not.toContain(CONV.wait);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("takes a PPV off M1 the moment its fan's purchase of a minute ago is known, before any offer or archive catches up", async (context) => {
    if (!testDb) return context.skip();
    await payment(pages.f, FAN.bought, "message_purchase", 1);
    const [shift] = (await live(chatter())).shifts;
    expect(shift!.ppv).toMatchObject({ count: 1, chats: 1 });
    expect(shift!.ppv.items!.map((item) => item.conversationRef)).toEqual([CONV.ppv]);
    // A purchase of a minute ago waits for no answer yet.
    expect(shift!.paid.items!.map((item) => item.conversationRef)).toEqual([CONV.paid]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("waits on OnlyFans from when Hub knew of a payment, answered by the chatter's send before the archive has it", async (context) => {
    if (!testDb) return context.skip();
    await fan("onlyfans", pages.o, OF_FAN.late, OF_FAN.late, "Of Fan late");
    await fan("onlyfans", pages.o, OF_FAN.fresh, OF_FAN.fresh, "Of Fan fresh");
    // Paid half an hour ago, the webhook came 20 minutes ago: waits. The other came 5 minutes ago: not yet.
    await payment(pages.o, OF_FAN.late, "tip", 30, { createdBefore: 20 });
    await payment(pages.o, OF_FAN.fresh, "tip", 30, { createdBefore: 5 });
    const before = (await live(chatter())).shifts[0]!;
    expect(before.paid.items!.map((item) => [item.pageLabel, item.conversationRef, item.waitingSeconds])).toEqual([
      ["lv-o", OF_FAN.late, 30 * 60],
      ["lv-f", CONV.paid, 20 * 60],
    ]);

    // The chatter answered 25 minutes ago: a confirmed send the OnlyFans archive does not hold yet.
    await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
             values ('onlyfans', $1, $2, $3, $4, 'chatspace-extension', false, false, $5, 'hand')`, [pages.o, nextRef(), OF_FAN.late, users.chatter, at(25)]);
    const after = (await live(chatter())).shifts[0]!;
    expect(after.paid.items!.map((item) => item.conversationRef)).toEqual([CONV.paid]);
    // That send is still not in the archive after fifteen minutes: the page's data is late, by its age.
    expect(after.stalePages).toEqual([{ pageLabel: "lv-o", lagMinutes: 25 }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("is answered on OnlyFans by a colleague's confirmed send the archive lacks yet: the fan got a word, whoever sent it", async (context) => {
    if (!testDb) return context.skip();
    await fan("onlyfans", pages.o, OF_FAN.colleague, OF_FAN.colleague, "Of Fan colleague");
    // Paid half an hour ago, the webhook came 20 minutes ago: waits.
    await payment(pages.o, OF_FAN.colleague, "tip", 30, { createdBefore: 20 });
    expect((await live(chatter())).shifts[0]!.paid.items!.map((item) => item.conversationRef)).toContain(OF_FAN.colleague);

    // A colleague answered 27 minutes ago: a confirmed send the OnlyFans archive does not hold yet.
    await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
             values ('onlyfans', $1, $2, $3, $4, 'chatspace-extension', false, false, $5, 'hand')`, [pages.o, nextRef(), OF_FAN.colleague, users.other, at(27)]);
    const after = (await live(chatter())).shifts[0]!;
    expect(after.paid.items!.map((item) => item.conversationRef)).not.toContain(OF_FAN.colleague);
    // The page's late data is the chatter's own sends' alone: the colleague's changes nothing there.
    expect(after.stalePages).toEqual([{ pageLabel: "lv-o", lagMinutes: 25 }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("keeps a login of nobody to its own shift: two such logins never see each other's", async (context) => {
    if (!testDb) return context.skip();
    const lonely = await live(principalOf(users.lonely, "lv-lonely", [pages.g]));
    const other = await live(principalOf(users.other, "lv-other", [pages.g]));
    expect(lonely.shifts.map((shift) => shift.key.split(":")[0])).toEqual([String(users.lonely)]);
    expect(other.shifts.map((shift) => shift.key.split(":")[0])).toEqual([String(users.other)]);
    // M4: an hour of work and thirty sends would be no shift were it closed now.
    expect(lonely.shifts[0]!.threshold).not.toBeNull();
    expect(lonely.shifts[0]!.threshold!.leftMessages).toBeGreaterThan(0);
    // The chatter's read names neither.
    expect((await live(chatter())).shifts.map((shift) => shift.key.split(":")[0])).toEqual([String(users.chatter)]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("keeps to the realm both ways, and a stand-in page reads no chat and names no fan", async (context) => {
    if (!testDb) return context.skip();
    const tester = principalOf(users.tester, "tst-chatter", [pages.standIn], {
      sandbox: { test: true, testPageIds: [pages.standIn], livePageIds: null },
    });
    const answer = await live(tester);
    expect(answer.shifts).toHaveLength(1);
    const [shift] = answer.shifts;
    expect(shift!.key.startsWith(`${users.tester}:`)).toBe(true);
    expect(shift!.pages).toEqual(["tst-1"]);
    expect(shift!.ppv).toMatchObject({ count: 0, chats: 0, items: [] });
    expect(shift!.paid).toMatchObject({ count: 0, items: [] });
    expect(shift!.waiting).toMatchObject({ over: 0, oldestSeconds: 0, items: [] });
    expect(shift!.stalePages).toEqual([]);
    const body = JSON.stringify(answer);
    for (const word of ["lv-f", "lv-o", "Live Fan", CONV.wait, "7499000000000000001"]) expect(body).not.toContain(word);
    // The live chatter's read names nothing of the test team.
    const liveBody = JSON.stringify(await live(chatter()));
    expect(liveBody).not.toContain("tst-1");
    expect(liveBody).not.toContain(`"${users.tester}:`);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("pairs OnlyFans unlocks one to one by native chat id even without fan_id or beyond 72 h", async (context) => {
    if (!testDb) return context.skip();
    const fanRef = "8100000011";
    const threadId = Number((await q(
      `insert into page_dm_threads (platform_account_id, fan_id, platform_conversation_id, partner_platform_user_id, partner_username, last_message_at)
       values ($1, null, $2, $2, 'uof11', now()) returning id`,
      [pages.o, fanRef],
    )).rows[0].id);
    // An old colleague PPV sent 73 hours before the shift, unlocked 20 minutes ago; chatter's own PPV sent 90 minutes ago.
    const oldRef = await message(pages.o, fanRef, 73 * 60 + 150, "page", { price: 10_000, fanRef, platform: "onlyfans" });
    await message(pages.o, fanRef, 90, "page", { by: users.chatter, price: 10_000, fanRef, platform: "onlyfans" });
    await q(
      `insert into page_dm_messages (conversation_id, platform_account_id, platform_message_id, sender_role, created_at, purchased_at)
       values ($1, $2, $3, 'model', $4, $5)`,
      [threadId, pages.o, oldRef, at(73 * 60 + 150), at(20)],
    );
    // Purchase 1 (sender_id only, fan_id null) buys the 73h-old PPV: personal unbought PPV stays in M1.
    await q(
      `insert into transactions (platform_account_id, fan_id, sender_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
         gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, occurred_at, source, currency, created_at)
       values ($1, null, $2, $3, 'message_purchase', 'message_purchase'::transaction_type, 'posted', 'ok', 10000, 10000, 8000, $4, 'ofapi:webhook', 'USD', $4)`,
      [pages.o, fanRef, `tx-${nextRef()}`, at(20)],
    );
    const first = (await live(chatter())).shifts[0]!;
    expect(first.ppv.items!.some((item) => item.conversationRef === fanRef)).toBe(true);

    // Purchase 2 two minutes later buys the chatter's PPV before its unlock is imported: one-to-one pairing leaves tx2
    // unmatched (`messageRef: null`), so M1 clears the chatter's PPV instead of pairing both purchases to `oldRef`.
    await q(
      `insert into transactions (platform_account_id, fan_id, sender_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
         gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, occurred_at, source, currency, created_at)
       values ($1, null, $2, $3, 'message_purchase', 'message_purchase'::transaction_type, 'posted', 'ok', 10000, 10000, 8000, $4, 'ofapi:webhook', 'USD', $4)`,
      [pages.o, fanRef, `tx-${nextRef()}`, at(18)],
    );
    const events = (await listShiftPaidEvents(app.db, { pageIds: [pages.o], from: at(150), to: new Date(T0 + 1) }))
      .filter((one) => one.conv === fanRef);
    expect(events.map((one) => one.messageRef)).toEqual([oldRef, null]);
    const second = (await live(chatter())).shifts[0]!;
    expect(second.ppv.items!.some((item) => item.conversationRef === fanRef)).toBe(false);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("matches a Fansly offer through the fan's threads when fan_platform_user_id still holds the model's id", async (context) => {
    if (!testDb) return context.skip();
    const fanRef = "7410000000000000021";
    const oldConv = "7400000000000000021";
    const newConv = "7400000000000000022";
    const fanId = await fan("fansly", pages.f, fanRef, newConv, "Live Fan two-threads");
    await q(
      `insert into page_dm_threads (platform_account_id, fan_id, platform_conversation_id, partner_platform_user_id, partner_username, is_visible, last_message_at)
       values ($1, $2, $3, $4, 'uold21', false, $5)`,
      [pages.f, fanId, oldConv, fanRef, at(200)],
    );
    const oldPpvRef = await message(pages.f, oldConv, 240, "page", { price: 15_000, fanRef });
    // Chatter's own unbought personal PPV in the old thread where the offer lives.
    await message(pages.f, oldConv, 95, "page", { by: users.chatter, price: 20_000, fanRef });
    // Projection recorded the offer under the model's id (not the buyer's) before purchase.
    await q(
      `insert into message_media_offers (page_id, platform, message_ref, offer_ordinal, media_offer_ref, conversation_ref, fan_platform_user_id,
         message_created_at, first_observed_at, last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq)
       values ($1, 'fansly', $2, 0, 'offer-model-id-1', $3, 'model-self-id', $4, $4, $4, $5, 1, 1, 1)`,
      [pages.f, oldPpvRef, oldConv, at(240), "f".repeat(64)],
    );
    await q(
      `insert into transactions (platform_account_id, fan_id, correlation_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
         gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, occurred_at, source, currency, created_at)
       values ($1, $2, 'offer-model-id-1', $3, 'message_purchase', 'message_purchase'::transaction_type, 'posted', 'ok', 15000, 15000, 12000, $4, 'fansly:rest', 'USD', $4)`,
      [pages.f, fanId, `tx-${nextRef()}`, at(25)],
    );
    const events = (await listShiftPaidEvents(app.db, { pageIds: [pages.f], from: at(150), to: new Date(T0 + 1) }))
      .filter((one) => one.conv === oldConv || one.conv === newConv);
    expect(events.map((one) => [one.conv, one.messageRef])).toEqual([[oldConv, oldPpvRef]]);
    // Before reply: old PPV's exact messageRef keeps the chatter's unbought personal PPV in M1, and M2 points to oldConv.
    const beforeReply = (await live(chatter())).shifts[0]!;
    expect(beforeReply.ppv.items!.some((item) => item.conversationRef === oldConv)).toBe(true);
    expect(beforeReply.paid.items!.some((item) => item.conversationRef === oldConv)).toBe(true);
    expect(beforeReply.paid.items!.some((item) => item.conversationRef === newConv)).toBe(false);
    // After replying in oldConv: M2 clears (never leaks the fan via newConv).
    await message(pages.f, oldConv, 20, "page", { by: users.chatter, fanRef });
    const afterReply = (await live(chatter())).shifts[0]!;
    expect(afterReply.paid.items!.some((item) => item.conversationRef === oldConv || item.conversationRef === newConv)).toBe(false);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("keeps a separate chat tip sent 1.2 s after a post tip matched by platform_tip_id", async (context) => {
    if (!testDb) return context.skip();
    const fanRef = "7410000000000000023";
    const conv = "7400000000000000023";
    const fanId = await fan("fansly", pages.f, fanRef, conv, "Live Fan double-tip");
    const postAt = at(22);
    const chatTipAt = new Date(postAt.getTime() + 1200);
    // Second pair: post tip row at T2, its exact matched transaction at T2 + 3 s, and a separate chat tip with null
    // correlation_id at T2 + 1.2 s — the claimed post tip must never swallow the chat tip even beyond ±2 s.
    const post2At = at(19);
    const chat2TipAt = new Date(post2At.getTime() + 1200);
    const post2TxAt = new Date(post2At.getTime() + 3000);
    await q(
      `insert into creator_post_tips (account_id, platform, platform_post_id, platform_tip_id, tip_sender_platform_user_id, post_tip_amount_mills,
         occurred_at, receiver_transaction_ref, first_observed_at, last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq)
       values
         ($1, 'fansly', 'post-2', 'tip-exact-2', $2, 10000, $3, null, $3, $3, $4, 1, 1, 1),
         ($1, 'fansly', 'post-3', 'tip-exact-3', $2, 10000, $5, null, $5, $5, $6, 1, 1, 1)`,
      [pages.f, fanRef, postAt, "a".repeat(64), post2At, "b".repeat(64)],
    );
    await q(
      `insert into transactions (platform_account_id, fan_id, correlation_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
         gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, occurred_at, source, currency, created_at)
       values
         ($1, $2, 'tip-exact-2', $3, 'tip', 'tip'::transaction_type, 'posted', 'ok', 10000, 10000, 8000, $4, 'fansly:rest', 'USD', $4),
         ($1, $2, 'tip-chat-2', $5, 'tip', 'tip'::transaction_type, 'posted', 'ok', 10000, 10000, 8000, $6, 'fansly:rest', 'USD', $6),
         ($1, $2, 'tip-exact-3', $7, 'tip', 'tip'::transaction_type, 'posted', 'ok', 10000, 10000, 8000, $8, 'fansly:rest', 'USD', $8),
         ($1, $2, null, $9, 'tip', 'tip'::transaction_type, 'posted', 'ok', 10000, 10000, 8000, $10, 'fansly:rest', 'USD', $10)`,
      [pages.f, fanId, `tx-${nextRef()}`, postAt, `tx-${nextRef()}`, chatTipAt, `tx-${nextRef()}`, post2TxAt, `tx-${nextRef()}`, chat2TipAt],
    );
    const events = (await listShiftPaidEvents(app.db, { pageIds: [pages.f], from: at(150), to: new Date(T0 + 1) }))
      .filter((one) => one.conv === conv);
    expect(events.map((one) => one.occurredAt.getTime())).toEqual([chatTipAt.getTime(), chat2TipAt.getTime()]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("never pulls a colleague's waiting fan on a shared page into M3 when that fan pays", async (context) => {
    if (!testDb) return context.skip();
    // users.other keeps pages.g (>= 10 sends over 45..1); give users.chatter only 2 sends on pages.g so pages.g is
    // shared and stays OUTSIDE chatter's allFans (pagesWithAllFans).
    const otherFanRef = "7410000000000000025";
    const otherConv = "7400000000000000025";
    await fan("fansly", pages.g, otherFanRef, otherConv, "Shared Fan mine");
    await q("insert into chatter_activity_minutes (user_id, page_id, minute, input) values ($1, $2, $3, true), ($1, $2, $4, true)",
      [users.chatter, pages.g, at(40), at(30)]);
    await message(pages.g, otherConv, 40, "page", { by: users.chatter, fanRef: otherFanRef });
    await message(pages.g, otherConv, 30, "page", { by: users.chatter, fanRef: otherFanRef });
    // A colleague's waiting fan on pages.g whom users.chatter never wrote to.
    const fanRef = "7410000000000000024";
    const conv = "7400000000000000024";
    await fan("fansly", pages.g, fanRef, conv, "Shared Fan waiting");
    await message(pages.g, conv, 50, "fan", { fanRef });

    const withShared = () => principalOf(users.chatter, "lv-chatter", [pages.f, pages.o, pages.g]);
    const before = (await live(withShared())).shifts[0]!;
    expect(before.pages).toContain("lv-g");
    expect(before.waiting.items!.some((item) => item.conversationRef === conv)).toBe(false);

    await payment(pages.g, fanRef, "tip", 20);
    const after = (await live(withShared())).shifts[0]!;
    expect(after.waiting.over).toBe(before.waiting.over);
    expect(after.waiting.items!.some((item) => item.conversationRef === conv)).toBe(false);
    expect(after.paid.items!.some((item) => item.conversationRef === conv)).toBe(false);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
