import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createFanslyPage, createModel, upsertSaleHomes } from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount, type AuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { computeChatterStats, personStatsPages, readTeamChatterStats } from "../apps/runtime/src/services/chatter-stats.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// A person's statistics, of every login of theirs (review 2026-12): in the old count two logins of one person on one page
// at once both kept a sale they held (the person's money twice); a page taken from the reader brought the colleagues still
// working it into the team's comparisons; a short window missed the page of a sale that waited days for its sender.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
const users = { main: 0, alt: 0, colleague: 0, newcomer: 0, edgeA: 0, edgeB: 0, offShift: 0, night: 0, joinA: 0, joinB: 0, wroteA: 0, wroteB: 0 };
const pages = { shared: 0, taken: 0, edge: 0, lone: 0, night: 0, join: 0, wrote: 0 };
const DAY = 86_400_000;
const now = new Date();
/** The Moscow day `n` days back. */
const dayBack = (n: number) => new Date(now.getTime() + 3 * 3_600_000 - n * DAY).toISOString().slice(0, 10);
const at = (day: string, time: string) => new Date(`${day}T${time}:00+03:00`);
let ref = 9_810_000_000;

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);

/** A shift: activity minutes and a message every two minutes to a fan nobody buys from (a shift's least messages and time). */
async function shift(userId: number, pageId: number, day: string, from: string, to: string) {
  await shiftBetween(userId, pageId, at(day, from), at(day, to));
}

async function shiftBetween(userId: number, pageId: number, from: Date, to: Date) {
  await q(`insert into chatter_activity_minutes (user_id, page_id, minute, input)
           select $1, $2, minute, true from generate_series($3::timestamptz, $4::timestamptz, interval '1 minute') minute`,
  [userId, pageId, from, to]);
  const base = ref + 1;
  ref += 1_000;
  await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
           select 'fansly', $1, ($2::bigint + n)::text, '7810000099', $3, 'fansly-extension', false, false, $4::timestamptz + interval '2 minutes' * n, 'hand'
           from generate_series(0, 299) n where $4::timestamptz + interval '2 minutes' * n < $5::timestamptz`,
  [pageId, base, userId, from, to]);
}

/** A message of the page's: by `userId` (its author), or the fan's own (`userId` null). */
async function message(pageId: number, fanRef: string, when: Date, userId: number | null, priceMills: number | null = null) {
  ref += 1;
  const messageRef = String(ref);
  if (userId !== null) {
    await q(`insert into page_dm_threads (platform_account_id, platform_conversation_id, partner_platform_user_id)
             values ($1, $2, $2) on conflict (platform_account_id, platform_conversation_id) do nothing`, [pageId, fanRef]);
    await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, conversation_ref, user_id,
               source, priced, with_media, observed_at, recorded_at)
             values ('fansly', $1, $2, $3, $3, $4, 'fansly-extension', $5, false, $6, $6::timestamptz + interval '10 seconds')`,
      [pageId, messageRef, fanRef, userId, priceMills !== null, when]);
  }
  await q(`insert into message_archive (account_id, platform, conversation_ref, message_ref, fan_native_id, sender_role, is_sent_by_me, occurred_at,
             text_plain, price_mills, media_metadata, message_type, is_tip, tip_amount_mills)
           values ($1, 'fansly', $2, $3, case when $5::boolean then null else $2 end, $4, $5, $6, 'hey', $7, '[]'::jsonb, 1, false, 0)`,
  [pageId, fanRef, messageRef, userId === null ? "fan" : "model", userId !== null, when, priceMills]);
}

async function tip(pageId: number, fanRef: string, net: number, when: Date): Promise<number> {
  const fan = Number((await q("insert into fans (platform, platform_user_id, username) values ('fansly', $1, $1) returning id", [fanRef])).rows[0].id);
  return Number((await q(`insert into transactions (platform_account_id, fan_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
             gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, occurred_at, source)
           values ($1, $2, $3, '7101', 'tip', 'pending', 'test', $4, $4, $4, $5, 'fansly:rest') returning id`, [pageId, fan, `person-${fanRef}`, net, when])).rows[0].id);
}

describe("a person's statistics, every login of theirs", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    const model = await createModel(app.db, { slug: "person-stats", name: "Person stats" });
    pages.shared = (await createFanslyPage(app.db, { modelId: model!.id, label: "person-a" }))!.id;
    pages.taken = (await createFanslyPage(app.db, { modelId: model!.id, label: "person-b" }))!.id;
    pages.edge = (await createFanslyPage(app.db, { modelId: model!.id, label: "person-c" }))!.id;
    pages.lone = (await createFanslyPage(app.db, { modelId: model!.id, label: "person-d" }))!.id;
    pages.night = (await createFanslyPage(app.db, { modelId: model!.id, label: "person-e" }))!.id;
    pages.join = (await createFanslyPage(app.db, { modelId: model!.id, label: "person-f" }))!.id;
    pages.wrote = (await createFanslyPage(app.db, { modelId: model!.id, label: "person-g" }))!.id;
    for (const [key, username] of [
      ["main", "person-main"], ["alt", "person-alt"], ["colleague", "person-colleague"], ["newcomer", "person-new"],
      ["edgeA", "person-edge-a"], ["edgeB", "person-edge-b"], ["offShift", "person-off-shift"], ["night", "person-night"],
      ["joinA", "person-join-a"], ["joinB", "person-join-b"], ["wroteA", "person-wrote-a"], ["wroteB", "person-wrote-b"],
    ] as const) {
      await createUserAccount(app, { username, role: "chatter" }, { source: "cli" });
      users[key] = await fixtureUserId(app, username);
    }
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("counts a sale two of the person's logins held at once once, on the writer's shift, else the earlier", async (context) => {
    if (!testDb) return context.skip();
    const written = dayBack(4);
    const silent = dayBack(3);
    for (const day of [written, silent]) {
      await shift(users.main, pages.shared, day, "10:00", "14:30");
      await shift(users.alt, pages.shared, day, "10:30", "13:30");
    }
    // The second login wrote to the buyer five minutes before; nobody wrote to the other day's buyer.
    await message(pages.shared, "7810000001", at(written, "11:55"), users.alt);
    await tip(pages.shared, "7810000001", 10_001, at(written, "12:00"));
    await tip(pages.shared, "7810000002", 10_001, at(silent, "12:00"));

    const statsOf = (until: string) => computeChatterStats(app.db, {
      userId: users.main, username: "person-main", userIds: [users.main, users.alt],
      pages: [{ pageId: pages.shared, label: "person-a", platform: "fansly" }], days: 1, until, now, rule: null,
    });
    for (const [day, keeper] of [[written, users.alt], [silent, users.main]] as const) {
      const stats = await statsOf(day);
      expect(stats.totals).toMatchObject({ salesNetMills: 10_001, sales: 1 });
      expect(stats.pages.find((one) => one.pageLabel === "person-a")).toMatchObject({ salesNetMills: 10_001, sales: 1 });
      expect(stats.daily.find((one) => one.date === day)?.salesNetMills).toBe(10_001);
      expect(stats.shifts.map((one) => [one.userId, one.salesNetMills]).sort()).toEqual([[users.main, keeper === users.main ? 10_001 : 0], [users.alt, keeper === users.alt ? 10_001 : 0]].sort());
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("compares a person with nothing of their own with nobody on a page taken from the reader", async (context) => {
    if (!testDb) return context.skip();
    const day = dayBack(2);
    // The colleague works the page: a fan writes, the colleague answers, then sends a PPV.
    await message(pages.taken, "7810000011", at(day, "12:00"), null);
    await message(pages.taken, "7810000011", at(day, "12:05"), users.colleague);
    await message(pages.taken, "7810000011", at(day, "12:10"), users.colleague, 15_000);
    const statsOf = (detailPageIds: ReadonlySet<number> | null) => computeChatterStats(app.db, {
      userId: users.newcomer, username: "person-new", pages: [{ pageId: pages.taken, label: "person-b", platform: "fansly" }],
      detailPageIds, days: 7, now, rule: null,
    });
    const teamOf = (stats: Awaited<ReturnType<typeof statsOf>>) => ({
      sent: stats.ppv.byPrice.reduce((sum, cell) => sum + cell.teamSent, 0),
      replies: stats.replies.byDelay.reduce((sum, cell) => sum + cell.teamReplies, 0),
    });
    // The reader has the page: the colleague's work is the team's beside the person's.
    expect(teamOf(await statsOf(null))).toEqual({ sent: 1, replies: 1 });
    // Taken from the reader: none of the colleague's, and nothing of the person's own either.
    const taken = await statsOf(new Set());
    expect(teamOf(taken)).toEqual({ sent: 0, replies: 0 });
    expect({ sent: taken.ppv.sent, replies: taken.replies.replies }).toEqual({ sent: 0, replies: 0 });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  // On the switch's edge (review 2026-12, round 2): login A's night shift of the day before the switch (the old count) and
  // login B's shift of its day (the rule) both hold a sale at 01:00 B wrote to last. The old row read B as the person
  // and kept it; the ruled row read the logins apart and counted it too: the person's money twice.
  it("counts a sale the person's two logins hold across the switch once", async (context) => {
    if (!testDb) return context.skip();
    const before = dayBack(7);
    const switched = dayBack(6);
    await shiftBetween(users.edgeA, pages.edge, at(before, "20:00"), at(switched, "03:00"));
    await shift(users.edgeB, pages.edge, switched, "00:00", "04:00");
    await message(pages.edge, "7810000021", at(switched, "00:55"), users.edgeB);
    await tip(pages.edge, "7810000021", 10_001, at(switched, "01:00"));

    const stats = await computeChatterStats(app.db, {
      userId: users.edgeA, username: "person-edge-a", userIds: [users.edgeA, users.edgeB],
      pages: [{ pageId: pages.edge, label: "person-c", platform: "fansly" }], days: 2, until: switched, now,
      rule: { from: switched, live: true },
    });
    expect(stats.totals).toMatchObject({ salesNetMills: 10_001, sales: 1 });
    expect(stats.daily.reduce((sum, day) => sum + day.salesNetMills, 0)).toBe(10_001);
    expect(stats.shifts.reduce((sum, one) => sum + one.salesNetMills, 0) + (stats.withoutShift ?? []).reduce((sum, one) => sum + one.netMills, 0)).toBe(10_001);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  // Fixed days after the cut of the fixed facts (SALE_FACTS_FIX_FROM, 2026-12-10), read as of the 20th; the switch is the 11th.
  const SWITCH = { from: "2026-12-11", live: false };
  const LATER = new Date("2026-12-20T12:00:00+03:00");

  // A night shift of the 10th (the old count) holds a purchase at 01:00 on the 11th that a report of the 16th counts
  // (review 2026-12, round 3): a window of the 16th alone read none of the 10th's shift and counted the share there too,
  // the 10th's and the 16th's, though the week had it once.
  it("keeps a sale an old shift holds out of a later day's share, in a window of that day alone too", async (context) => {
    if (!testDb) return context.skip();
    const start = at("2026-12-10", "20:00");
    await shiftBetween(users.night, pages.night, start, at("2026-12-11", "02:00"));
    const id = await tip(pages.night, "7810000041", 10_001, at("2026-12-11", "01:00"));
    await upsertSaleHomes(app.db, [{
      transactionId: id, pageId: pages.night, occurredAt: at("2026-12-11", "01:00"), netMills: 10_001, home: "shift", reason: "holder",
      pot: null, waitsUntil: null, ruleVersion: "test",
      shares: [{ userId: users.night, shiftId: null, workRef: `${users.night}:${start.toISOString()}`, reportDate: "2026-12-16", daySource: "report", percent: 100, mills: 10_001 }],
    }], LATER);
    // The report of a shift of the 16th counts it («долёт»).
    const later = Number((await q(
      `insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages)
       values ($1, 'closed', $2, $3, 480, 50, '2026-12-16'::date, '[]'::jsonb) returning id`,
      [users.night, at("2026-12-16", "10:00"), at("2026-12-16", "18:00")],
    )).rows[0].id);
    const handin = Number((await q(
      `insert into shift_handins (shift_id, user_id, report_date, state, phase, current_version, submitted_at)
       values ($1, $2, '2026-12-16'::date, 'submitted', 'counted', 1, $3) returning id`,
      [later, users.night, at("2026-12-16", "18:30")],
    )).rows[0].id);
    await q(
      `insert into shift_handin_versions (handin_id, version, door, actor_user_id, total_mills, pages, lines, off_platform, comment, rule_version, report_date, submitted_at)
       values ($1, 1, 'workboard', $2, 10001, '[]'::jsonb, $3::jsonb, '[]'::jsonb, '', 'test', '2026-12-16'::date, $4)`,
      [handin, users.night, JSON.stringify([{
        transactionId: id, offPlatformId: null, group: "mine", pageLabel: "person-e", kind: "tip", occurredAt: null, netMills: 10_001,
        rule: { home: "shift", reason: "holder", shareMills: 10_001, toUserId: null, senderUserId: null },
        alreadyIn: null, statement: null, shareWithUserId: null, note: null, amountMills: 10_001, added: true,
      }]), at("2026-12-16", "18:30")],
    );
    const statsOf = (days: number, until: string) => computeChatterStats(app.db, {
      userId: users.night, username: "person-night", userIds: [users.night],
      pages: [{ pageId: pages.night, label: "person-e", platform: "fansly" }], days, until, now: LATER, rule: SWITCH,
    });
    expect((await statsOf(1, "2026-12-10")).totals.salesNetMills).toBe(10_001);
    const sixteenth = await statsOf(1, "2026-12-16");
    expect(sixteenth.totals.salesNetMills).toBe(0);
    expect(sixteenth.withoutShift ?? []).toEqual([]);
    expect((await statsOf(7, "2026-12-16")).totals.salesNetMills).toBe(10_001);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  // On the switch's edge, as «Смены» and «Разбор смены» settle it (review 2026-12, round 3): login A 22:30–01:15 (the
  // 10th's, the old count) and login B 22:15–03:15 (the 11th's, the rule) both hold a purchase at 00:30 the rule gave B.
  // Nobody wrote: A's old shift keeps it, B counts none of it (it gave it to B, the earlier shift). B wrote last: B's.
  it("keeps a sale two logins hold across the switch on the old shift unless the ruled one's login wrote last", async (context) => {
    if (!testDb) return context.skip();
    const cases = [
      { a: users.joinA, b: users.joinB, page: pages.join, label: "person-f", fan: "7810000051", wrote: false },
      { a: users.wroteA, b: users.wroteB, page: pages.wrote, label: "person-g", fan: "7810000061", wrote: true },
    ];
    for (const one of cases) {
      await shiftBetween(one.a, one.page, at("2026-12-10", "22:30"), at("2026-12-11", "01:15"));
      const startB = at("2026-12-10", "22:15");
      await shiftBetween(one.b, one.page, startB, at("2026-12-11", "03:15"));
      if (one.wrote) await message(one.page, one.fan, at("2026-12-11", "00:25"), one.b);
      const id = await tip(one.page, one.fan, 10_001, at("2026-12-11", "00:30"));
      await upsertSaleHomes(app.db, [{
        transactionId: id, pageId: one.page, occurredAt: at("2026-12-11", "00:30"), netMills: 10_001, home: "shift", reason: "holder",
        pot: null, waitsUntil: null, ruleVersion: "test",
        shares: [{ userId: one.b, shiftId: null, workRef: `${one.b}:${startB.toISOString()}`, reportDate: "2026-12-11", daySource: "shift", percent: 100, mills: 10_001 }],
      }], LATER);
      const stats = await computeChatterStats(app.db, {
        userId: one.a, username: "person-join", userIds: [one.a, one.b],
        pages: [{ pageId: one.page, label: one.label, platform: "fansly" }], days: 2, until: "2026-12-11", now: LATER, rule: SWITCH,
      });
      const byLogin = new Map(stats.shifts.map((shift) => [shift.userId, shift.salesNetMills]));
      expect([byLogin.get(one.a), byLogin.get(one.b)]).toEqual(one.wrote ? [0, 10_001] : [10_001, 0]);
      expect(stats.totals.salesNetMills).toBe(10_001);
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  // «Команда → Продажи» asked for a person with no minute of activity whose only money is a share the rule gave with no
  // shift answered with the first active person instead (review 2026-12, round 2).
  it("answers a team read of a person with only a share and no minute of activity with that person", async (context) => {
    if (!testDb) return context.skip();
    const day = dayBack(1);
    // A page of its own: every sale there has its stored home, none is computed again.
    const id = await tip(pages.lone, "7810000031", 30_000, at(day, "12:00"));
    await upsertSaleHomes(app.db, [{
      transactionId: id, pageId: pages.lone, occurredAt: at(day, "12:00"), netMills: 30_000, home: "shift", reason: "owner",
      pot: null, waitsUntil: null, ruleVersion: "test",
      shares: [{ userId: users.offShift, shiftId: null, workRef: null, reportDate: day, daySource: "sale_day", percent: 100, mills: 30_000 }],
    }], now);
    const owner = {
      authMethod: "session",
      user: { id: users.colleague, username: "person-colleague", role: "owner", assignedPages: [], mustChangePassword: false },
      assignedPageIds: [],
    } as AuthPrincipal;
    vi.stubEnv("HUB_SALE_RULE_SCREENS_FROM", dayBack(10));
    try {
      const answer = await readTeamChatterStats(app, owner, { query: { days: 7, userId: users.offShift }, pageScope: undefined });
      expect(answer.people.some((one) => one.userId === users.offShift)).toBe(false);
      expect(answer.stats?.user.userId).toBe(users.offShift);
      expect(answer.stats?.totals).toMatchObject({ shifts: 0, salesNetMills: 30_000, withoutShiftNetMills: 30_000 });
    } finally {
      vi.unstubAllEnvs();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("reads the page of a share whose sale waited days for its sender, in a window of a day or two", async (context) => {
    if (!testDb) return context.skip();
    // A PPV bought five days back, the person's once their work came: no work of theirs on that page in the window.
    await upsertSaleHomes(app.db, [{
      transactionId: 9_810_000_501, pageId: pages.taken, occurredAt: at(dayBack(5), "12:00"), netMills: 30_000, home: "shift", reason: "ppv_sender",
      pot: null, waitsUntil: null, ruleVersion: "test",
      shares: [{ userId: users.newcomer, shiftId: null, workRef: null, reportDate: dayBack(0), daySource: "sale_day", percent: 100, mills: 30_000 }],
    }], now);
    for (const days of [1, 2]) {
      const { pages: read } = await personStatsPages(app, { userIds: [users.newcomer], assigned: [], days, now, realm: "live" });
      expect(read.map((one) => one.label)).toContain("person-b");
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
