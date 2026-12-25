import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  PageTape, createDb, createFanslyPage, createModel, grantTeamRole, insertPersonLogin, insertPersonRow, readShiftMessages, revokeTeamRole, sweepTapeMarks,
  withReadSnapshot, type Database,
} from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { readAgentShiftReview } from "../apps/runtime/src/services/agent-doors.ts";
import { createUserAccount, type AuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { computeShiftReview, readShiftReviewSummary, readTeamShiftReview } from "../apps/runtime/src/services/shift-review.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// «Разбор смены» of a shift going on is asked again and again while the shift is written. Whatever has changed since the
// time before is in the next answer: late reports, words said anew, a message gone or moved, money, rights.
//
// The process keeps the pages' rows between the reads (packages/db page-tape.ts), and that may never show: each review here
// is asked of the process that has read all the ones before it and of one just started, and the two are one answer. All of
// it twice: with the marks the tables' triggers make (0552), and with the triggers gone, by the rows' own versions.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
const MIN = 60_000;
const T0 = Math.floor(Date.now() / MIN) * MIN;
const at = (minutesBefore: number) => new Date(T0 - minutesBefore * MIN);
const pages = { a: 0, b: 0 };
const users = { boss: 0, lead: 0, me: 0, mate: 0 };
let modelId = 0;
const CONV = { one: "7600000000000000001", two: "7600000000000000002", other: "7600000000000000003" };
const FAN = { one: "7610000000000000001", two: "7610000000000000002", other: "7610000000000000003" };
const fanIds: Record<string, number> = {};
let ref = 9_600_000_000;

const q = async (text: string, values: unknown[] = []) => (await testDb!.pool.query<Record<string, unknown>>(text, values)).rows;

type Extra = { price?: number; by?: number; text?: string; fanRef?: string; messageRef?: string };

async function message(page: number, conv: string, minutesBefore: number, side: "fan" | "page", extra: Extra = {}) {
  const messageRef = extra.messageRef ?? String((ref += 1));
  await q(`insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain,
             media_metadata, message_type, is_tip, tip_amount_mills, price_mills, fan_native_id)
           values ($1, 'fansly', $2, $3, $4, $5, $6, $7, '[]'::jsonb, 1, false, 0, $8, $9)`,
  [page, conv, messageRef, side === "fan" ? "fan" : "model", side === "page", at(minutesBefore), extra.text ?? `words of ${messageRef}`,
    extra.price ?? null, side === "fan" ? extra.fanRef ?? null : null]);
  if (extra.by !== undefined) await sent(page, messageRef, extra.by, minutesBefore, conv, extra.fanRef);
  return messageRef;
}

const sent = (page: number, messageRef: string, userId: number, minutesBefore: number, conv: string, fanRef = FAN.one) =>
  q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, conversation_ref, user_id, source, priced, with_media, observed_at, composed_with)
     values ('fansly', $1, $2, $3, $4, $5, 'fansly-extension', false, false, $6, 'hand')`, [page, messageRef, fanRef, conv, userId, at(minutesBefore)]);

const sale = async (page: number, fanRef: string, minutesBefore: number, kind: "tip" | "message_purchase" = "tip") => Number((await q(
  `insert into transactions (platform_account_id, fan_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
     gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, occurred_at, source, currency)
   values ($1, $2, $3, $4::text, $4::text::transaction_type, 'posted', 'ok', 10000, 10000, 8000, $5, 'fansly:rest', 'USD') returning id`,
  [page, fanIds[fanRef], `going-${ref += 1}`, kind, at(minutesBefore)]))[0]!.id);

const work = (userId: number, page: number, from: number, to: number) =>
  q(`insert into chatter_activity_minutes (user_id, page_id, minute, input)
     select $1, $2, m, true from generate_series($3::timestamptz, $4::timestamptz, interval '1 minute') m on conflict do nothing`, [userId, page, at(from), at(to)]);

const query = () => ({ userId: users.me, at: at(60).toISOString() });

/** What `read` says as of T0, or so many minutes after it. */
async function asOfT0<T>(read: () => Promise<T>, after = 0): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"], now: T0 + after * MIN });
  try {
    return await read();
  } finally {
    vi.useRealTimers();
  }
}

const reviewBy = (db: Database, after?: number) => asOfT0(async () => (await computeShiftReview({ db }, query())).review, after);
type Review = Awaited<ReturnType<typeof reviewBy>>;
/** The review of the process that has read the ones before, which is what one just started says. */
async function review(after?: number): Promise<Review> {
  const kept = await reviewBy(app.db, after);
  expect(kept).toEqual(await reviewBy(createDb(testDb!.pool), after));
  return kept;
}

const principal = (login: "boss" | "lead", role: string) =>
  ({ kind: "human", authMethod: "session", user: { id: users[login], username: `gr-${login}`, role }, assignedPageIds: [] }) as unknown as AuthPrincipal;
const lineOf = (one: Review, messageRef: string) => one.chats.flatMap((chat) => chat.messages).find((line) => line.ref === messageRef);
const texts = (one: Review, conv = CONV.one) => one.chats.find((chat) => chat.conversationRef === conv)?.messages.map((line) => line.text) ?? [];
const money = (one: Review) => one.shift.pages.reduce((sum, page) => sum + (page.sales?.netMills ?? 0), 0);

describe.each(["by the marks", "by the rows' versions"])("the review of a shift going on, its rows held %s", (how) => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    if (how === "by the rows' versions") await q("drop trigger tape_update on message_archive");
    modelId = (await createModel(app.db, { slug: "gr", name: "Going" }))!.id;
    pages.a = (await createFanslyPage(app.db, { modelId, label: "gr-a" }))!.id;
    const other = (await createModel(app.db, { slug: "gr2", name: "Going 2" }))!.id;
    pages.b = (await createFanslyPage(app.db, { modelId: other, label: "gr-b" }))!.id;
    for (const key of ["boss", "lead", "me", "mate"] as const) {
      await createUserAccount(app, { username: `gr-${key}`, role: "chatter" }, { source: "cli" });
      users[key] = await fixtureUserId(app, `gr-${key}`);
    }
    for (const [page, key] of [[pages.a, "one"], [pages.a, "two"], [pages.b, "other"]] as const) {
      const id = Number((await q("insert into fans (platform, platform_user_id, username) values ('fansly', $1, $2) returning id", [FAN[key], `gr-${key}`]))[0]!.id);
      await q(`insert into page_dm_threads (platform_account_id, fan_id, platform_conversation_id, partner_platform_user_id, partner_username, last_message_at)
               values ($1, $2, $3, $4, $5, now())`, [page, id, CONV[key], FAN[key], `gr-${key}`]);
      fanIds[FAN[key]] = id;
    }
    // Three hours on both pages, going on; a colleague's shift that ended an hour in, and yesterday's of the chatter.
    for (const page of [pages.a, pages.b]) await work(users.me, page, 180, 1);
    await work(users.mate, pages.a, 400, 120);
    await work(users.me, pages.a, 1_700, 1_450);
    for (let n = 170; n > 5; n -= 5) await message(pages.a, CONV.one, n, "page", { by: users.me });
    for (let n = 168; n > 5; n -= 10) await message(pages.b, CONV.other, n, "page", { by: users.me, fanRef: FAN.other });
    for (let n = 390; n > 120; n -= 6) await message(pages.a, CONV.two, n, "page", { by: users.mate, fanRef: FAN.two });
    for (let n = 1_690; n > 1_450; n -= 6) await message(pages.a, CONV.one, n, "page", { by: users.me });
    await message(pages.a, CONV.one, 100, "fan", { fanRef: FAN.one });
    await sale(pages.a, FAN.one, 90);
    await sale(pages.a, FAN.two, 200);
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("has what was written since, late or anew, moved or gone", async (context) => {
    if (!testDb) return context.skip();
    const first = await review();
    expect(first.shift.ongoing).toBe(true);
    expect(texts(first).length).toBeGreaterThan(30);

    const line = await message(pages.a, CONV.one, 2, "fan", { text: "just now", fanRef: FAN.one });
    const late = await message(pages.a, CONV.one, 1_000, "fan", { text: "a late one", fanRef: FAN.one });
    expect(texts(await review())).toEqual(expect.arrayContaining(["just now", "a late one"]));
    await q("update message_archive set text_plain = 'said anew' where message_ref = $1", [line]);
    expect(texts(await review())).toContain("said anew");
    expect(texts(await review())).not.toContain("just now");

    // From one clock hour into another, and into another chat.
    await q("update message_archive set occurred_at = $2 where message_ref = $1", [late, at(130)]);
    expect(lineOf(await review(), late)?.at).toBe(at(130).toISOString());
    await q("update message_archive set conversation_ref = $2 where message_ref = $1", [late, CONV.two]);
    expect(texts(await review())).not.toContain("a late one");
    expect(texts(await review(), CONV.two)).toContain("a late one");

    // Taken back within a moment, and gone from the archive altogether.
    await q("update message_archive set deleted_at = occurred_at + interval '1 minute' where message_ref = $1", [line]);
    expect(lineOf(await review(), line)?.deletedAt).toBeTruthy();
    await q("delete from message_archive where message_ref = $1", [late]);
    expect(texts(await review(), CONV.two)).not.toContain("a late one");
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("has whose a message is as soon as it is reported, however late, and how it was written", async (context) => {
    if (!testDb) return context.skip();
    const authorless = await message(pages.a, CONV.one, 4, "page", { text: "tell me what you did all day long" });
    const early = await message(pages.a, CONV.one, 175, "page", { text: "the very first words of the day" });
    expect(lineOf(await review(), authorless)?.by).not.toBe("me");
    await sent(pages.a, authorless, users.me, 4, CONV.one);
    expect(lineOf(await review(), authorless)?.by).toBe("me");

    // A report that says of itself another hour than the message's: 16 hours after it.
    await sent(pages.a, early, users.me, 175 - 16 * 60, CONV.one);
    expect(lineOf(await review(), early)?.by).toBe("me");
    // How it was written may come with a later report of the client's.
    expect(lineOf(await review(), authorless)?.mine?.composedWith).toBe("hand");
    await q("update client_send_attributions set composed_with = 'reply' where platform_message_id = $1", [authorless]);
    expect(lineOf(await review(), authorless)?.mine?.composedWith).toBe("reply");
    await q("delete from client_send_attributions where platform_message_id = $1", [early]);
    expect(lineOf(await review(), early)?.by).not.toBe("me");

    // The page's socket has it before the archive does; then the archive's own words are shown, once.
    const socket = String((ref += 1));
    await sent(pages.a, socket, users.me, 3, CONV.one);
    await q(`insert into dm_live_messages (page_id, platform_message_id, platform_conversation_id, sender_platform_user_id, is_sent_by_page, created_at, content,
               message_type, source_received_at, decoder_version) values ($1, $2, $3, '1', true, $4, 'from the socket', 1, now(), 1)`, [pages.a, socket, CONV.one, at(3)]);
    expect(texts(await review())).toContain("from the socket");
    await message(pages.a, CONV.one, 3, "page", { messageRef: socket, text: "from the archive" });
    const archived = texts(await review());
    expect(archived).toContain("from the archive");
    expect(archived).not.toContain("from the socket");

    // An AI text of the shift, and the same one written anew.
    await q(`insert into ai_generation_content (generation_ref, feature, model, provider, user_id, page_id, conversation_ref, fan_ref, prompt_blocks, completion, params, created_at)
             values ('going-1', 'fast-reply', 'anthropic:test', 'anthropic', $1, $2, $3, $4, '[]'::jsonb, 'another thing altogether', '{}'::jsonb, $5)`,
    [users.me, pages.a, CONV.one, FAN.one, at(6)]);
    const before = lineOf(await review(), authorless)?.mine;
    await q("update ai_generation_content set completion = 'tell me what you did all day long' where generation_ref = 'going-1'");
    expect(lineOf(await review(), authorless)?.mine).not.toEqual(before);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("tells a chat nobody touched by the other chats and by the clock", async (context) => {
    if (!testDb) return context.skip();
    const words = "did you like what I left for you this morning";
    const line = await message(pages.a, CONV.one, 7, "page", { by: users.me, text: words });
    expect(lineOf(await review(), line)?.mine?.repeats).toBe(0);
    const again = await message(pages.a, CONV.two, 6, "page", { by: users.me, text: words, fanRef: FAN.two });
    expect(lineOf(await review(), line)?.mine?.repeats).toBe(1);
    await q("delete from message_archive where message_ref = $1", [again]);
    expect(lineOf(await review(), line)?.mine?.repeats).toBe(0);

    // A fan nobody has answered waits up to the moment asked about, three openings in a row.
    await message(pages.a, CONV.two, 3, "fan", { fanRef: FAN.two });
    const waitAt = async (after: number) => (await review(after)).waits.find((wait) => wait.chat.endsWith(CONV.two) && wait.by === null)?.to;
    for (const after of [0, 0.7, 1.7]) expect(await waitAt(after)).toBe(new Date(T0 + after * MIN).toISOString());

    // What a reader does to the review they were given is theirs alone.
    const before = await review();
    const given = await reviewBy(app.db);
    for (const chat of given.chats) chat.messages.length = 0;
    given.waits.length = 0;
    expect(await review()).toEqual(before);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("has the money as it is now: a sale, a PPV bought and given back", async (context) => {
    if (!testDb) return context.skip();
    const earned = money(await review());
    const tip = await sale(pages.a, FAN.one, 1);
    expect(money(await review())).toBe(earned + 8_000);
    await q("update transactions set is_active = false where id = $1", [tip]);
    expect(money(await review())).toBe(earned);

    const ppv = await message(pages.a, CONV.one, 8, "page", { by: users.me, price: 10_000 });
    expect(lineOf(await review(), ppv)?.bought).toBe(false);
    await q(`insert into message_media_offers (page_id, platform, message_ref, offer_ordinal, media_offer_ref, conversation_ref, fan_platform_user_id,
               message_created_at, offer_type, price_mills, purchase_state, first_observed_at, last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq)
             values ($1, 'fansly', $2, 0, 'going-ppv', $3, $4, $5, 1, 10000, 'purchased', now(), now(), $6, 1, 1, 1)`, [pages.a, ppv, CONV.one, FAN.one, at(8), "a".repeat(64)]);
    expect(lineOf(await review(), ppv)?.bought).toBe(true);
    await q("update message_media_offers set purchase_state = 'unknown' where message_ref = $1", [ppv]);
    expect(lineOf(await review(), ppv)?.bought).toBe(false);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("shows a reader their pages alone, until the right is taken back", async (context) => {
    if (!testDb) return context.skip();
    const { id: personId } = await insertPersonRow(app.db, {
      code: "gr-lead", displayName: "gr-lead", kind: "human", role: "chatter", state: "working", leftOn: null, telegramUserId: null,
      telegramHandle: null, reportTag: null, onboarding: [], note: null, importNotes: [], origin: "owner", createdByUserId: null,
    });
    await insertPersonLogin(app.db, { personId, userId: users.lead, linkedByUserId: null });
    const asLead = () => asOfT0(() => readTeamShiftReview(app, principal("lead", "team_lead"), query()));
    await expect(asLead()).rejects.toThrow("no shift");
    await grantTeamRole(app.db, { personId, modelId, kind: "lead", grantedByUserId: users.boss });
    expect(new Set((await asLead()).chats.map((chat) => chat.pageLabel))).toEqual(new Set(["gr-a"]));
    // The owner after them sees all of it again.
    expect(new Set((await review()).chats.map((chat) => chat.pageLabel))).toEqual(new Set(["gr-a", "gr-b"]));
    await revokeTeamRole(app.db, { personId, modelId, kind: "lead", revokedByUserId: users.boss });
    await expect(asLead()).rejects.toThrow("no shift");
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("gives an agent key without the messages no word of them, and the next reader all of them", async (context) => {
    if (!testDb) return context.skip();
    const before = await review();
    const both = [{ id: pages.a, pageLabel: "gr-a" }, { id: pages.b, pageLabel: "gr-b" }];
    const agent = (read: boolean, granted = both) => asOfT0(() => readAgentShiftReview(app, { texts: read, money: true, pages: granted }, query()));
    const silent = await agent(false);
    expect(silent.review.chats.flatMap((chat) => chat.messages).some((line) => line.text !== "" || (line.mine?.aiText ?? line.mine?.draft ?? null) !== null)).toBe(false);
    expect(await review()).toEqual(before);
    const told = await agent(true, both.slice(0, 1));
    expect(texts(told.review).length).toBeGreaterThan(30);
    expect(told.pagesLeftOut).toEqual(["gr-b"]);
    expect(await review()).toEqual(before);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("answers the first screen and the whole asked at once as it answers each alone", async (context) => {
    if (!testDb) return context.skip();
    const boss = principal("boss", "owner");
    const summary = () => readShiftReviewSummary(app, boss, query());
    const whole = () => readTeamShiftReview(app, boss, query());
    const alone = [await asOfT0(summary), await asOfT0(whole)];
    const together = await asOfT0(() => Promise.all([summary(), whole(), summary(), whole()]));
    expect(together).toEqual([...alone, ...alone]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("is read as of one moment, whatever is written while it is", async (context) => {
    if (!testDb) return context.skip();
    const [before, inside] = await withReadSnapshot(app.db, async (db) => {
      const opened = await reviewBy(db);
      await message(pages.a, CONV.one, 1, "page", { by: users.me, text: "while it is read" });
      await sale(pages.a, FAN.one, 1);
      return [opened, await reviewBy(db)];
    });
    expect(inside).toEqual(before);
    const after = await review();
    expect(texts(after)).toContain("while it is read");
    expect(money(after)).toBe(money(before) + 8_000);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("has what a transaction wrote that began before the last review and ended after it", async (context) => {
    if (!testDb) return context.skip();
    const slow = await testDb.pool.connect();
    try {
      await slow.query("begin");
      await slow.query("update message_archive set text_plain = 'said by a slow one' where message_ref = (select max(message_ref) from message_archive where conversation_ref = $1)", [CONV.other]);
      await slow.query(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, conversation_ref, user_id, source, priced, with_media, observed_at)
        values ('fansly', $1, '9900000001', $2, $3, $4, 'fansly-extension', false, false, $5)`, [pages.a, FAN.one, CONV.one, users.me, at(150)]);
      // A later transaction, of a later id, is committed first and read.
      await message(pages.a, CONV.one, 2, "fan", { text: "of a quick one", fanRef: FAN.one });
      const between = await review();
      expect(texts(between)).toContain("of a quick one");
      expect(texts(between, CONV.other)).not.toContain("said by a slow one");
      const { unarchived } = between;
      await slow.query("commit");
      const after = await review();
      expect(texts(after, CONV.other)).toContain("said by a slow one");
      expect(after.unarchived).toBe(unarchived + 1);
    } finally {
      slow.release();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("keeps what a rolled back transaction wrote out", async (context) => {
    if (!testDb) return context.skip();
    const before = await review();
    const client = await testDb.pool.connect();
    await client.query("begin");
    await client.query("delete from message_archive where conversation_ref = $1", [CONV.one]);
    await client.query("rollback");
    client.release();
    expect(await review()).toEqual(before);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("has a change whose mark was swept away before anyone read it", async (context) => {
    if (!testDb) return context.skip();
    await review();
    const line = await message(pages.a, CONV.one, 140, "fan", { text: "long unread", fanRef: FAN.one });
    await q("update tape_marks set made_at = now() - interval '3 hours'");
    expect(await sweepTapeMarks(app.db)).toBeGreaterThan(0);
    expect(await q("select 1 from tape_marks where kind <> 'swept'")).toEqual([]);
    expect(texts(await review())).toContain("long unread");
    await q("delete from message_archive where message_ref = $1", [line]);
    await sweepTapeMarks(app.db);
    expect(texts(await review())).not.toContain("long unread");
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("takes from the database the hours that changed and no other, and never those of a later moment", async (context) => {
    if (!testDb) return context.skip();
    const input = {
      userId: users.me, pageIds: [pages.a, pages.b], workedPageIds: [pages.a, pages.b], from: at(180), to: at(0), horizonHours: 48, burstMinChats: 5,
      deletedUnseenSeconds: 5, broadcastOwnWords: 3,
    };
    /** What is read through `tape` as of now, or as of a snapshot taken before; and the archive's rows asked for it. */
    const through = async (tape: PageTape, snapshot: Database) => {
      let rows = 0;
      const execute = snapshot.execute.bind(snapshot);
      const spy = vi.spyOn(snapshot, "execute").mockImplementation((async (asked: never) => {
        const result = await execute(asked);
        if (result.fields.some((field) => field.name === "mailing") && !result.fields.some((field) => field.name === "archived")) rows += result.rows.length;
        return result;
      }) as never);
      const rowsOf = ({ chats, sends }: Awaited<ReturnType<typeof readShiftMessages>>) => ({ sends, rows: chats.flatMap((chat) => chat.rows()) });
      const told = rowsOf(await readShiftMessages(snapshot, input, (windows) => tape.over(app.db, snapshot, windows)));
      spy.mockRestore();
      expect(told.rows.length).toBeGreaterThan(50);
      expect(told).toEqual(rowsOf(await readShiftMessages(snapshot, input)));
      return rows;
    };
    const tape = new PageTape();
    const now = () => withReadSnapshot(app.db, (db) => through(tape, db));
    expect(await now()).toBeGreaterThan(50);
    expect(await now()).toBe(0);
    const line = await message(pages.a, CONV.one, 1_600, "fan", { fanRef: FAN.one });
    expect(await now()).toBeLessThan(20);
    expect(await now()).toBe(0);

    // One who has looked at the tables before the change, and reads after the tape has it.
    await withReadSnapshot(app.db, async (earlier) => {
      await earlier.execute("select 1");
      await q("update message_archive set text_plain = 'later than the earlier one' where message_ref = $1", [line]);
      await now();
      expect(await through(tape, earlier)).toBeGreaterThan(how === "by the marks" ? 50 : 0);
    });
    // What the earlier one kept is of no harm to the later ones.
    await now();
    expect(await now()).toBe(0);

    // An unrelated older open write transaction holds `xmin` behind a later sweep: snapshots taken after the sweep still hit
    // the tape, and if that older transaction writes and commits later, its touched hour is read anew.
    const older = await testDb.pool.connect();
    try {
      await older.query("begin");
      await older.query("select pg_current_xact_id()");
      const swept = await message(pages.a, CONV.one, 1_550, "fan", { text: "before sweep", fanRef: FAN.one });
      await q("update tape_marks set made_at = now() - interval '3 hours'");
      expect(await sweepTapeMarks(app.db)).toBeGreaterThan(0);
      await now();
      expect(await now()).toBe(0);
      await older.query("update message_archive set text_plain = 'from older tx' where message_ref = $1", [swept]);
      await older.query("commit");
      expect(await now()).toBeLessThan(20);
      expect(await now()).toBe(0);
    } finally {
      await older.query("rollback").catch(() => undefined);
      older.release();
    }

    // Little room: the answers are the same, and the room is kept to.
    const small = new PageTape(20_000);
    for (let n = 0; n < 3; n += 1) await withReadSnapshot(app.db, (db) => through(small, db));
    expect(small.size.bytes).toBeLessThanOrEqual(20_000);
    expect(small.size.hours).toBeGreaterThan(0);
    expect(tape.size.bytes).toBeGreaterThan(20_000);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("has a table emptied, and one whose triggers were off for a while", async (context) => {
    if (!testDb) return context.skip();
    const line = await message(pages.a, CONV.one, 139, "fan", { text: "before", fanRef: FAN.one });
    await review();
    await q("alter table message_archive disable trigger tape_insert");
    await q("alter table message_archive disable trigger tape_delete");
    await q("delete from message_archive where message_ref = $1", [line]);
    await q("alter table message_archive enable trigger tape_delete");
    await q("alter table message_archive enable trigger tape_insert");
    expect(texts(await review())).not.toContain("before");
    await q("truncate client_send_attributions");
    expect((await review()).chats.flatMap((chat) => chat.messages).some((one) => one.by === "me")).toBe(false);
    await q("truncate message_archive");
    expect((await review()).chats).toEqual([]);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
