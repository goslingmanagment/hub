import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createFanslyPage, createModel, listShiftReviewMessages, shiftInputsMark, upsertTransaction } from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount } from "../apps/runtime/src/services/auth.ts";
import { chattersByPerson, numbersOf, readJobNumbers, readTeamChatterNumbers, shiftRowsOf, teamShiftJobs } from "../apps/runtime/src/services/chatter-numbers.ts";
import { compareShiftNumbers, refreshShiftNumbers, storedRowsFor } from "../apps/runtime/src/services/shift-numbers.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// The stored numbers of closed shifts (0417 `shift_numbers`, products package N): a row is what the live count
// (`readShiftNumbers`) gives for the shift, written by the same function; a late author report rewrites it, a merged
// shift is counted again, a whose-sale decision moves nothing; the team's read takes the table and answers as the live
// count does; a person with two logins is one line.

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let page = 0;
let nina = 0;
let ninaNew = 0;
let fanTransaction = 0;
const MIN = 60_000;
const start = new Date(Math.floor((Date.now() - 14 * 60 * MIN) / MIN) * MIN);
const minute = (offset: number) => new Date(start.getTime() + offset * MIN);
const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);
const OWNER = () => ({ authMethod: "session", user: { id: nina, role: "owner" } }) as never;

const minutes = (user: number, fromMin: number, toMin: number) => q(
  `insert into chatter_activity_minutes (user_id, page_id, minute, input)
   select $1, $2, minute, true from generate_series($3::timestamptz, $4::timestamptz, interval '1 minute') minute
   on conflict do nothing`,
  [user, page, minute(fromMin), minute(toMin)]);
const sends = (user: number, firstRef: number, count: number, fromMin: number) => q(
  `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
   select 'fansly', $1, ($2::bigint + n)::text, '7950000001', $3, 'fansly-extension', false, false, $4::timestamptz + interval '1 minute' * n, 'hand'
   from generate_series(0, $5::int - 1) n`, [page, firstRef, user, minute(fromMin), count]);
const archive = (chat: string, ref: string, fromFan: boolean, offset: number, fan: string) => q(
  `insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain,
     media_metadata, message_type, fan_native_id)
   values ($1, 'fansly', $2, $3, $4, $5, $6, 'hello there friend', '[]'::jsonb, 1, $7)`,
  [page, chat, ref, fromFan ? "fan" : "model", !fromFan, minute(offset), fromFan ? fan : null]);
const authored = (user: number, ref: string, offset: number, fan: string) => q(
  `insert into client_send_attributions (platform, page_id, platform_message_id, conversation_ref, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
   values ('fansly', $1, $2, $3, $4, $5, 'fansly-extension', false, false, $6, 'hand')`, [page, ref, `88${fan}`, fan, user, minute(offset)]);

const window = () => ({ from: new Date(start.getTime() - 60 * MIN), to: new Date(), now: new Date() });

/** Every closed shift's stored numbers against its live count, as the reads show them (`numbersOf`). */
async function storedEqualsLive(): Promise<number> {
  const found = await teamShiftJobs(app, { ...window(), scope: "all" });
  const closed = { ...found, jobs: found.jobs.filter((job) => !job.shift.ongoing) };
  const stored = await storedRowsFor(app, closed);
  for (const [job, row] of stored) {
    const live = await readJobNumbers(app.db, job, closed.openings);
    expect(numbersOf([{ row, workedMinutes: 0 }])).toEqual(numbersOf([{ row: live, workedMinutes: 0 }]));
  }
  return stored.size;
}

/** The team's read: a closed shift from its stored row, one without a fresh row counted live. */
async function teamAnswer() {
  return (await readTeamChatterNumbers(app, OWNER(), { from: window().from.toISOString(), to: new Date().toISOString(), pageScope: undefined })).chatters;
}

/** The same lines with every shift counted live. */
async function liveAnswer() {
  const found = await teamShiftJobs(app, { ...window(), scope: "all" });
  return chattersByPerson(app, found.jobs, (await shiftRowsOf(app, found, { fromTable: false })).map((row) => row!));
}

describe("stored shift numbers", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "nina", role: "chatter" }, { source: "cli" });
    await createUserAccount(app, { username: "nina2", role: "chatter" }, { source: "cli" });
    nina = await fixtureUserId(app, "nina");
    ninaNew = await fixtureUserId(app, "nina2");
    // One person, two logins: an old one and a new one.
    const person = Number((await q(
      "insert into people (code, display_name, role, state) values ('nina', 'Nina', 'chatter', 'working') returning id")).rows[0].id);
    await q("insert into person_logins (user_id, person_id) values ($1, $3), ($2, $3)", [nina, ninaNew, person]);
    const model = await createModel(app.db, { slug: "numbers-model", name: "Numbers model" });
    page = (await createFanslyPage(app.db, { modelId: model!.id, label: "numbers-1" }))!.id;
    const fanId = Number((await q("insert into fans (platform, platform_user_id, username) values ('fansly', '7950000002', 'sam') returning id")).rows[0].id);

    // Shift A (old login): 0–179; shift B (old login): 260–439, apart by more than an hour of silence.
    await minutes(nina, 0, 179);
    await sends(nina, 9950000000, 60, 0);
    await minutes(nina, 260, 439);
    await sends(nina, 9951000000, 60, 260);
    // Shift C (new login): 520–699.
    await minutes(ninaNew, 520, 699);
    await sends(ninaNew, 9952000000, 60, 520);
    // In shift A a fan wrote and Nina answered 5 minutes later; the fan wrote again and the page answered (no author yet).
    await archive("88795000002", "9953000001", true, 30, "7950000002");
    await archive("88795000002", "9953000002", false, 35, "7950000002");
    await authored(nina, "9953000002", 35, "7950000002");
    await archive("88795000002", "9953000003", true, 60, "7950000002");
    await archive("88795000002", "9953000004", false, 70, "7950000002");
    // The fan bought in shift A.
    await upsertTransaction(app.db, {
      platformAccountId: page, source: "fansly:rest", fanId, transactionId: "numbers-tip", rawType: "7001",
      canonicalType: "tip", transactionState: "posted", rawStatus: "ok", grossAmountMills: 10_000n,
      sourceDestinationAmountMills: 10_000n, creatorNetAmountMills: 8_000n, occurredAt: minute(80),
    });
    fanTransaction = Number((await q("select id from transactions where transaction_id = 'numbers-tip'")).rows[0].id);
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("stores each closed shift as the live count gives it", async (context) => {
    if (!testDb) return context.skip();
    const first = await refreshShiftNumbers(app, { from: window().from, now: new Date() });
    expect(first).toMatchObject({ closed: 3, written: 3, kept: 0 });
    expect(await storedEqualsLive()).toBe(3);
    // Nothing moved: the next pass keeps every row.
    expect(await refreshShiftNumbers(app, { from: window().from, now: new Date() })).toMatchObject({ written: 0, kept: 3 });
    expect(await compareShiftNumbers(app, { from: window().from, now: new Date() })).toMatchObject({ compared: 3, differ: 0, missing: 0 });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("rewrites a shift whose author report came late, and the check sees the difference until then", async (context) => {
    if (!testDb) return context.skip();
    const before = (await liveAnswer())[0]!.shifts.find((shift) => shift.startedAt === minute(0).toISOString())!;
    await authored(nina, "9953000004", 70, "7950000002");
    const after = (await liveAnswer())[0]!.shifts.find((shift) => shift.startedAt === minute(0).toISOString())!;
    expect(after.numbers.messages).toBe(before.numbers.messages + 1);
    expect(await compareShiftNumbers(app, { from: window().from, now: new Date() })).toMatchObject({ compared: 3, differ: 1 });
    // The report lies in the wait horizon of the later shifts too: the mark is a superset, they are counted again as well.
    expect((await refreshShiftNumbers(app, { from: window().from, now: new Date() })).written).toBeGreaterThanOrEqual(1);
    expect(await storedEqualsLive()).toBe(3);
    expect(await compareShiftNumbers(app, { from: window().from, now: new Date() })).toMatchObject({ compared: 3, differ: 0 });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("moves no number when a decision moves the shift's sale", async (context) => {
    if (!testDb) return context.skip();
    await q(`insert into sale_homes (transaction_id, page_id, occurred_at, net_mills, home, reason, rule_version, computed_at)
             values ($1, $2, $3, 8000, 'shift', 'held', 'test', now())`, [fanTransaction, page, minute(80)]);
    await q("update sale_homes set home = 'nobody', reason = 'owner decision' where transaction_id = $1", [fanTransaction]);
    expect(await refreshShiftNumbers(app, { from: window().from, now: new Date() })).toMatchObject({ written: 0, kept: 3 });
    expect(await compareShiftNumbers(app, { from: window().from, now: new Date() })).toMatchObject({ differ: 0 });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("reads the table and answers as the live count does; one line a person", async (context) => {
    if (!testDb) return context.skip();
    const live = await liveAnswer();
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ userId: nina, userIds: [nina, ninaNew] });
    expect(live[0]!.shifts.map((shift) => shift.userId).sort()).toEqual([nina, nina, ninaNew].sort());
    expect(await teamAnswer()).toEqual(live);
    // The answer is the stored row's (its pages' parts): a part changed by hand shows, and the check names it.
    await q("update shift_numbers set numbers = jsonb_set(numbers, array['byPage', $3::text, 'messages'], '999') where user_id = $1 and started_at = $2",
      [nina, minute(260), String(page)]);
    expect((await teamAnswer())[0]!.shifts.find((shift) => shift.startedAt === minute(260).toISOString())!.numbers.messages).toBe(999);
    const check = await compareShiftNumbers(app, { from: window().from, now: new Date() });
    expect(check).toMatchObject({ differ: 1 });
    expect(check.first[0]).toContain("messages");
    // A row of another revision is counted again.
    await q("update shift_numbers set revision = 0 where user_id = $1 and started_at = $2", [nina, minute(260)]);
    expect(await teamAnswer()).toEqual(live);
    expect(await refreshShiftNumbers(app, { from: window().from, now: new Date() })).toMatchObject({ written: 1 });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("counts a merged shift again", async (context) => {
    if (!testDb) return context.skip();
    // Late activity fills the silence between A and B: one shift 0–439.
    await minutes(nina, 180, 259);
    const live = await liveAnswer();
    expect(live[0]!.shifts.filter((shift) => shift.userId === nina)).toHaveLength(1);
    // The stored row of A is of a shift that ended earlier: not used, the answer is the live count's.
    expect(await teamAnswer()).toEqual(live);
    expect(await refreshShiftNumbers(app, { from: window().from, now: new Date() })).toMatchObject({ closed: 2, written: 1, kept: 1 });
    expect(await storedEqualsLive()).toBe(2);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("keeps each page's part: a read cut to one model's page takes it, as that page read alone; the light mark moves it", async (context) => {
    if (!testDb) return context.skip();
    await createUserAccount(app, { username: "tess", role: "chatter" }, { source: "cli" });
    const tess = await fixtureUserId(app, "tess");
    const pageOf = async (slug: string) => (await createFanslyPage(app.db, { modelId: (await createModel(app.db, { slug, name: slug }))!.id, label: `${slug}-1` }))!.id;
    const pageA = await pageOf("split-a");
    const pageB = await pageOf("split-b");
    // One shift (100–279) on two models' pages.
    for (const [onPage, firstRef] of [[pageA, 9960000000], [pageB, 9961000000]] as const) {
      await q(`insert into chatter_activity_minutes (user_id, page_id, minute, input)
               select $1, $2, minute, true from generate_series($3::timestamptz, $4::timestamptz, interval '1 minute') minute`,
        [tess, onPage, minute(100), minute(279)]);
      await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
               select 'fansly', $1, ($2::bigint + n)::text, '7960000001', $3, 'fansly-extension', false, false, $4::timestamptz + interval '1 minute' * n, 'hand'
               from generate_series(0, 29) n`, [onPage, firstRef, tess, minute(100)]);
    }
    const said = (onPage: number, chat: string, ref: string, fromFan: boolean, offset: number, priceMills: number | null) => q(
      `insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain,
         media_metadata, message_type, fan_native_id, price_mills)
       values ($1, 'fansly', $2, $3, $4, $5, $6, 'hello there friend', '[]'::jsonb, 1, $7, $8)`,
      [onPage, chat, ref, fromFan ? "fan" : "model", !fromFan, minute(offset), fromFan ? "7960000002" : null, priceMills]);
    const byTess = (onPage: number, chat: string, ref: string, offset: number) => q(
      `insert into client_send_attributions (platform, page_id, platform_message_id, conversation_ref, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
       values ('fansly', $1, $2, $3, '7960000002', $4, 'fansly-extension', false, false, $5, 'hand')`, [onPage, ref, chat, tess, minute(offset)]);
    // A: the fan wrote, Tess sent a $20 PPV nobody bought or followed up. B: the fan wrote, Tess answered.
    await said(pageA, "8896000001", "9962000001", true, 120, null);
    await said(pageA, "8896000001", "9962000002", false, 125, 20_000);
    await byTess(pageA, "8896000001", "9962000002", 125);
    await said(pageB, "8896000002", "9962000003", true, 130, null);
    await said(pageB, "8896000002", "9962000004", false, 135, null);
    await byTess(pageB, "8896000002", "9962000004", 135);

    await refreshShiftNumbers(app, { from: window().from, now: new Date() });
    const storedOf = async () => (await q("select revision, numbers from shift_numbers where user_id = $1", [tess])).rows as Array<{
      revision: number; numbers: { byPage: Record<string, Record<string, unknown>>; pageKeys: Record<string, string> };
    }>;
    const [stored] = await storedOf();
    expect(stored!.revision).toBe(3);
    expect(Object.keys(stored!.numbers.byPage).sort()).toEqual([String(pageA), String(pageB)].sort());
    expect(Object.keys(stored!.numbers.pageKeys).sort()).toEqual([String(pageA), String(pageB)].sort());
    expect(stored!.numbers.byPage[String(pageA)]).toMatchObject({ ppvSent: 1, sentPrices: [20_000], abandonedPpv: 1, messages: 1 });
    expect(stored!.numbers.byPage[String(pageB)]).toMatchObject({ ppvSent: 0, abandonedPpv: 0, replyDelays: [300] });

    // The read cut to model A's page (a team's norm): the row serves it with A's part, as A read alone counts it.
    const cut = await teamShiftJobs(app, { ...window(), scope: [pageA], userIds: [tess] });
    expect(cut.jobs.map((job) => job.pages.map((one) => one.id))).toEqual([[pageA]]);
    const served = await storedRowsFor(app, cut);
    expect(served.size).toBe(1);
    const fromRow = numbersOf([{ row: served.get(cut.jobs[0]!)!, workedMinutes: 0 }]);
    expect(fromRow).toEqual(numbersOf([{ row: await readJobNumbers(app.db, cut.jobs[0]!, cut.openings), workedMinutes: 0 }]));
    expect(fromRow).toMatchObject({ messages: 1, ppvSent: 1, ppvSentAveragePriceMills: 20_000, ppvAveragePriceMills: null, abandonedPpv: 1 });
    // The check weighs each page's part against its page read alone.
    const check = await compareShiftNumbers(app, { from: window().from, now: new Date() });
    expect(check).toMatchObject({ differ: 0 });
    expect(check.pagesCompared).toBeGreaterThanOrEqual(2);

    // What the light mark sees rewrites the row: a price the archive learned, the client's PPV flag, a Hi greeting.
    const written = async () => (await refreshShiftNumbers(app, { from: window().from, now: new Date() })).written;
    expect(await written()).toBe(0);
    await q("update message_archive set price_mills = 15000 where account_id = $1 and message_ref = '9962000004'", [pageB]);
    expect(await written()).toBe(1);
    expect((await storedOf())[0]!.numbers.byPage[String(pageB)]).toMatchObject({ ppvSent: 1, sentPrices: [15_000] });
    await q("update client_send_attributions set priced = true where page_id = $1 and platform_message_id = '9960000003'", [pageA]);
    expect(await written()).toBe(1);
    await q("update client_send_attributions set composed_with = 'hi' where page_id = $1 and platform_message_id = '9961000003'", [pageB]);
    expect(await written()).toBe(1);
    expect(await written()).toBe(0);
    expect(await storedEqualsLive()).toBeGreaterThanOrEqual(1);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("moves the light mark on an edited text and on prices or a PPV flag changing places, every count the same", async (context) => {
    if (!testDb) return context.skip();
    const pageOf = async (slug: string) => (await createFanslyPage(app.db, { modelId: (await createModel(app.db, { slug, name: slug }))!.id, label: `${slug}-1` }))!.id;
    const pageA = await pageOf("mark-a");
    const pageB = await pageOf("mark-b");
    const said = (onPage: number, ref: string, offset: number, text: string, priceMills: number | null) => q(
      `insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain,
         media_metadata, message_type, price_mills)
       values ($1, 'fansly', '8897000001', $2, 'model', true, $3, $4, '[]'::jsonb, 1, $5)`, [onPage, ref, minute(offset), text, priceMills]);
    const reported = (onPage: number, ref: string, offset: number, priced: boolean) => q(
      `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
       values ('fansly', $1, $2, '7970000001', $3, 'fansly-extension', $4, false, $5, 'hand')`, [onPage, ref, nina, priced, minute(offset)]);
    await said(pageA, "9970000001", 110, "just for you", 20_000);
    await said(pageA, "9970000002", 115, "ok", null);
    await said(pageB, "9970000003", 120, "a little gift", 30_000);
    await reported(pageA, "9970000001", 110, true);
    await reported(pageA, "9970000002", 115, false);
    const mark = () => shiftInputsMark(app.db, {
      userId: nina, pageIds: [pageA, pageB], start: minute(100), end: minute(279), horizonHours: 24, aiLookbackMinutes: 30, deletedUnseenSeconds: 60,
    });
    const first = await mark();
    expect(await mark()).toBe(first);
    // «ok» became words: now it follows the PPV up.
    await q("update message_archive set text_plain = 'did you see it?' where account_id = $1 and message_ref = '9970000002'", [pageA]);
    const edited = await mark();
    expect(edited).not.toBe(first);
    // The two pages' prices change places: the same count and sum of prices.
    await q("update message_archive set price_mills = 30000 where account_id = $1 and message_ref = '9970000001'", [pageA]);
    await q("update message_archive set price_mills = 20000 where account_id = $1 and message_ref = '9970000003'", [pageB]);
    const swapped = await mark();
    expect(swapped).not.toBe(edited);
    // The client's PPV flag moves from one message to the other: the same count of flags.
    await q("update client_send_attributions set priced = not priced where page_id = $1 and platform_message_id in ('9970000001', '9970000002')", [pageA]);
    expect(await mark()).not.toBe(swapped);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  // A late purchase: Ulla's shift (100–279) on its own page, a priced send the archive does not hold yet.
  let ulla = 0;
  let late = 0;
  const lateMark = () => shiftInputsMark(app.db, {
    userId: ulla, pageIds: [late], start: minute(100), end: minute(279), horizonHours: 24, aiLookbackMinutes: 30, deletedUnseenSeconds: 60,
  });
  const ullaNumbers = async () => ((await q("select numbers from shift_numbers where user_id = $1", [ulla])).rows[0] as {
    numbers: { byPage: Record<string, { ppvSent: number; ppvBought: number; abandonedPpv: number; boughtPrices: number[] }> };
  }).numbers.byPage[String(late)]!;
  const ordered = (ref: string, offer: string, offset: number) => q(
    `insert into media_orders (page_id, platform, media_offer_ref, buyer_platform_user_id, occurred_at, message_ref, first_observed_at,
       last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq)
     values ($1, 'fansly', $2, '7980000002', $3, $4, now(), now(), repeat('b', 64), 1, 1, 1)`, [late, offer, minute(offset), ref]);
  const ullaSaid = (chat: string, ref: string, fromFan: boolean, offset: number, priceMills: number | null) => q(
    `insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain,
       media_metadata, message_type, fan_native_id, price_mills)
     values ($1, 'fansly', $2, $3, $4, $5, $6, 'something for you', '[]'::jsonb, 1, $7, $8)`,
    [late, chat, ref, fromFan ? "fan" : "model", !fromFan, minute(offset), fromFan ? "7980000002" : null, priceMills]);
  const byUlla = (chat: string, ref: string, offset: number, priced: boolean) => q(
    `insert into client_send_attributions (platform, page_id, platform_message_id, conversation_ref, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
     values ('fansly', $1, $2, $3, '7980000002', $4, 'fansly-extension', $5, true, $6, 'hand')`, [late, ref, chat, ulla, priced, minute(offset)]);

  it("rewrites a shift whose priced send, not in the archive yet, was bought late: bought, no longer abandoned", async (context) => {
    if (!testDb) return context.skip();
    await createUserAccount(app, { username: "ulla", role: "chatter" }, { source: "cli" });
    ulla = await fixtureUserId(app, "ulla");
    late = (await createFanslyPage(app.db, { modelId: (await createModel(app.db, { slug: "late", name: "late" }))!.id, label: "late-1" }))!.id;
    await q(`insert into chatter_activity_minutes (user_id, page_id, minute, input)
             select $1, $2, minute, true from generate_series($3::timestamptz, $4::timestamptz, interval '1 minute') minute`,
      [ulla, late, minute(100), minute(279)]);
    await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
             select 'fansly', $1, (9981000000 + n)::text, '7980000001', $2, 'fansly-extension', false, false, $3::timestamptz + interval '1 minute' * n, 'hand'
             from generate_series(0, 59) n`, [late, ulla, minute(100)]);
    // The fan wrote; Ulla sent a PPV her extension reported priced. The archive has no row of it yet, the page's socket has.
    await ullaSaid("8898000001", "9980000001", true, 120, null);
    await byUlla("8898000001", "9980000002", 125, true);
    await q(`insert into dm_live_messages (page_id, platform_message_id, platform_conversation_id, sender_platform_user_id, is_sent_by_page,
               created_at, content, attachments, message_type, decoder_version)
             values ($1, '9980000002', '8898000001', '7980000009', true, $2, 'something for you', '[{"id":"7990000001"}]'::jsonb, 1, 1)`,
      [late, minute(125)]);
    await refreshShiftNumbers(app, { from: window().from, now: new Date() });
    expect(await ullaNumbers()).toMatchObject({ ppvSent: 1, ppvBought: 0, abandonedPpv: 1 });
    const before = await lateMark();
    expect(await lateMark()).toBe(before);

    // Hours after the shift the fan bought it: an order names the message.
    await ordered("9980000002", "6990000001", 400);
    expect(await lateMark()).not.toBe(before);
    expect((await refreshShiftNumbers(app, { from: window().from, now: new Date() })).written).toBeGreaterThanOrEqual(1);
    expect(await ullaNumbers()).toMatchObject({ ppvSent: 1, ppvBought: 1, abandonedPpv: 0 });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("moves the mark when the PPV bought is another one, at the same count", async (context) => {
    if (!testDb) return context.skip();
    // Two archived PPVs of Ulla's in two chats: $30 and $10. The fan of the first bought it.
    await ullaSaid("8898000002", "9980000011", true, 130, null);
    await ullaSaid("8898000002", "9980000012", false, 131, 30_000);
    await byUlla("8898000002", "9980000012", 131, false);
    await ullaSaid("8898000003", "9980000021", true, 135, null);
    await ullaSaid("8898000003", "9980000022", false, 136, 10_000);
    await byUlla("8898000003", "9980000022", 136, false);
    await ordered("9980000012", "6990000002", 410);
    await refreshShiftNumbers(app, { from: window().from, now: new Date() });
    expect(await ullaNumbers()).toMatchObject({ ppvSent: 3, ppvBought: 2, boughtPrices: [30_000] });
    const first = await lateMark();
    // Not that one: the order was the other PPV's. As many bought, another one.
    await q("update media_orders set message_ref = '9980000022' where page_id = $1 and message_ref = '9980000012'", [late]);
    expect(await lateMark()).not.toBe(first);
    expect((await refreshShiftNumbers(app, { from: window().from, now: new Date() })).written).toBeGreaterThanOrEqual(1);
    expect(await ullaNumbers()).toMatchObject({ ppvSent: 3, ppvBought: 2, boughtPrices: [10_000] });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("reads an archived send without a price, reported priced and ordered, as a bought PPV of unknown price", async (context) => {
    if (!testDb) return context.skip();
    await ullaSaid("8898000004", "9980000031", true, 140, null);
    await ullaSaid("8898000004", "9980000032", false, 141, null);
    await byUlla("8898000004", "9980000032", 141, true);
    await ordered("9980000032", "6990000003", 420);
    const rows = await listShiftReviewMessages(app.db, {
      userId: ulla, pageIds: [late], workedPageIds: [late], from: minute(100), to: minute(280), horizonHours: 24, burstMinChats: 5,
      deletedUnseenSeconds: 60, broadcastOwnWords: 3,
    });
    expect(rows.find((row) => row.ref === "9980000032")).toMatchObject({ unarchived: false, priceMills: null, pricedHint: true, bought: true });
    // And the late order of the socket's copy reads the same.
    expect(rows.find((row) => row.ref === "9980000002")).toMatchObject({ unarchived: true, priceMills: null, pricedHint: true, bought: true });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("moves the mark and rewrites a shift when a thread fan link or a later re-send changes an unarchived offer's purchase", async (context) => {
    if (!testDb) return context.skip();
    const fanId = Number((await q("insert into fans (platform, platform_user_id, username) values ('fansly', '7980000099', 'latefan') returning id")).rows[0].id);
    await q(`insert into page_dm_threads (platform_account_id, platform_conversation_id, partner_platform_user_id) values ($1, '8898000099', '7980000099')`, [late]);
    await ullaSaid("8898000099", "9980000091", true, 150, null);
    await byUlla("8898000099", "9980000092", 155, true);
    await q(`insert into dm_live_messages (page_id, platform_message_id, platform_conversation_id, sender_platform_user_id, is_sent_by_page,
               created_at, content, attachments, message_type, decoder_version)
             values ($1, '9980000092', '8898000099', '7980000009', true, $2, 'for you', '[{"id":"7990000099"}]'::jsonb, 1, 1)`,
      [late, minute(155)]);
    await q(`insert into message_media_offers (page_id, platform, message_ref, offer_ordinal, media_offer_ref, conversation_ref, fan_platform_user_id,
               message_created_at, offer_type, mime_type, duration_ms, price_mills, purchase_state, first_observed_at, last_observed_at,
               content_hash, source_event_id, source_observation_id, source_account_seq)
             values ($1, 'fansly', '9980000092', 0, 'offer-unarchived-late', '8898000099', '7980000099', $2, 1, 'video/mp4', 1000, 15000, 'unknown',
               now(), now(), repeat('c', 64), 1, 1, 1)`, [late, minute(155)]);
    await upsertTransaction(app.db, {
      platformAccountId: late, source: "fansly:rest", fanId, transactionId: "tx-unarchived-offer", rawType: "7001",
      canonicalType: "message_purchase", transactionState: "posted", rawStatus: "ok",
      grossAmountMills: 15_000n, sourceDestinationAmountMills: 15_000n, creatorNetAmountMills: 12_000n,
      occurredAt: minute(420), correlationId: "offer-unarchived-late",
    });
    await refreshShiftNumbers(app, { from: window().from, now: new Date() });
    const base = await ullaNumbers();
    const markUnlinked = await lateMark();

    // Thread fan link arrives later -> the unarchived offer now matches the purchase (not abandoned).
    await q(`update page_dm_threads set fan_id = $2 where platform_account_id = $1 and platform_conversation_id = '8898000099'`, [late, fanId]);
    const markLinked = await lateMark();
    expect(markLinked).not.toBe(markUnlinked);
    expect((await refreshShiftNumbers(app, { from: window().from, now: new Date() })).written).toBeGreaterThanOrEqual(1);
    expect(await ullaNumbers()).toMatchObject({ ppvBought: base.ppvBought + 1, abandonedPpv: base.abandonedPpv - 1 });

    // Archive later learns of a re-send of the same offer between the shift and the purchase -> no longer bought here.
    await ullaSaid("8898000099", "9980000098", false, 380, 15_000);
    await q(`insert into message_media_offers (page_id, platform, message_ref, offer_ordinal, media_offer_ref, conversation_ref, fan_platform_user_id,
               message_created_at, offer_type, mime_type, duration_ms, price_mills, purchase_state, first_observed_at, last_observed_at,
               content_hash, source_event_id, source_observation_id, source_account_seq)
             values ($1, 'fansly', '9980000098', 0, 'offer-unarchived-late', '8898000099', '7980000099', $2, 1, 'video/mp4', 1000, 15000, 'unknown',
               now(), now(), repeat('d', 64), 1, 1, 1)`, [late, minute(380)]);
    expect(await lateMark()).not.toBe(markLinked);
    expect((await refreshShiftNumbers(app, { from: window().from, now: new Date() })).written).toBeGreaterThanOrEqual(1);
    expect(await ullaNumbers()).toMatchObject({ ppvBought: base.ppvBought, abandonedPpv: base.abandonedPpv });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("moves the mark when a file id set right makes five personal PPVs a broadcast", async (context) => {
    if (!testDb) return context.skip();
    const files = (await createFanslyPage(app.db, { modelId: (await createModel(app.db, { slug: "files", name: "files" }))!.id, label: "files-1" }))!.id;
    // Five chats in an hour, one price, the texts with no word of their own; the fifth names another file.
    for (let n = 0; n < 5; n += 1) {
      await q(`insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain,
                 media_metadata, message_type, fan_native_id, price_mills)
               values ($1, 'fansly', $2, $3, 'fan', false, $4, 'hey', '[]'::jsonb, 1, $5, null),
                      ($1, 'fansly', $2, $6, 'model', true, $7, $8, $9::jsonb, 1, null, 20000)`,
        [files, `889900000${n}`, `999000000${n}`, minute(110 + n), `799000000${n}`, `999000001${n}`, minute(111 + n), `just for you ${n}`,
          JSON.stringify([{ id: n < 4 ? "7991000001" : "7991000002" }])]);
    }
    const read = async () => (await listShiftReviewMessages(app.db, {
      userId: nina, pageIds: [files], workedPageIds: [files], from: minute(100), to: minute(280), horizonHours: 24, burstMinChats: 5,
      deletedUnseenSeconds: 60, broadcastOwnWords: 3,
    })).filter((row) => row.sent).map((row) => row.mass);
    const mark = () => shiftInputsMark(app.db, {
      userId: nina, pageIds: [files], start: minute(100), end: minute(279), horizonHours: 24, aiLookbackMinutes: 30, deletedUnseenSeconds: 60,
    });
    expect(await read()).toEqual([false, false, false, false, false]);
    const first = await mark();
    await q(`update message_archive set media_metadata = '[{"id":"7991000001"}]'::jsonb where account_id = $1 and message_ref = '9990000014'`, [files]);
    expect(await read()).toEqual([true, true, true, true, true]);
    expect(await mark()).not.toBe(first);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
