import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createFanslyPage, createModel, insertPersonLogin, insertPersonRow, setSaleRuleSwitch } from "@agency_hub_core/db";
import { shiftReportDay } from "@agency_hub_core/look";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { readAccountShiftNumbers } from "../apps/runtime/src/services/account-shift-numbers.ts";
import { createUserAccount, type AuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { readAccountChatterStats } from "../apps/runtime/src/services/chatter-stats.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// A person's own numbers (`accountShiftNumbers`) asked by `days`/`until` count the very shifts `accountShifts` lists:
// the same window, each shift by its report day (`shiftReportDay`: a night begun at 22:00 or later and mostly past
// midnight is the next day's), so «Сегодня» and «Мои смены» never disagree on a night. The period's quality is of its
// closed shifts alone: the shift going on still moves.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let pageId = 0;
let testPageId = 0;
const users = { nights: 0, live: 0, edge: 0, middle: 0, going: 0, tester: 0, teammate: 0 };
const DAY = 86_400_000;
const MINUTE = 60_000;
const started = new Date();
/** The Moscow day `n` days back. */
const dayBack = (n: number) => new Date(started.getTime() + 3 * 3_600_000 - n * DAY).toISOString().slice(0, 10);
const at = (day: string, time: string) => new Date(`${day}T${time}:00+03:00`);
const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
let ref = 9_820_000_000;

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);

/** A shift: a minute of activity each minute and a message every two minutes (enough time and messages for a shift). */
async function shift(userId: number, from: Date, to: Date, page = pageId) {
  await q(`insert into chatter_activity_minutes (user_id, page_id, minute, input)
           select $1, $2, minute, true from generate_series($3::timestamptz, $4::timestamptz, interval '1 minute') minute`,
  [userId, page, from, to]);
  const base = ref + 1;
  ref += 1_000;
  await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
           select 'fansly', $1, ($2::bigint + n)::text, '7820000099', $3, 'fansly-extension', false, false, $4::timestamptz + interval '2 minutes' * n, 'hand'
           from generate_series(0, 299) n where $4::timestamptz + interval '2 minutes' * n < $5::timestamptz`,
  [page, base, userId, from, to]);
}

function principalOf(userId: number, username: string, extra: Partial<AuthPrincipal> = {}, page = { id: pageId, label: "numbers-a", modelSlug: "numbers", modelName: "Numbers" }): AuthPrincipal {
  return {
    authMethod: "session",
    authSessionId: 1,
    user: {
      id: userId, username, role: "chatter", mustChangePassword: false,
      assignedPages: [{ ...page, platform: "fansly" }],
    },
    assignedPageIds: [page.id],
    ...extra,
  } as AuthPrincipal;
}

/** A person of the registry behind a login, working these pages; a test person with `test`. */
async function personOf(userId: number, code: string, pageIds: readonly number[], test = false) {
  const row = await insertPersonRow(app.db, {
    code, displayName: code, kind: "human", role: "chatter", state: "working", leftOn: null, telegramUserId: null,
    telegramHandle: null, reportTag: null, onboarding: [], note: null, importNotes: [], origin: "owner", createdByUserId: null, isTest: test,
  });
  await insertPersonLogin(app.db, { personId: row.id, userId, linkedByUserId: null });
  for (const [position, page] of pageIds.entries()) {
    await q("insert into person_working_pages (person_id, page_id, position) values ($1, $2, $3)", [row.id, page, position]);
  }
  return row.id;
}

describe("a person's own numbers by `days`/`until`", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    const model = await createModel(app.db, { slug: "numbers", name: "Numbers" });
    pageId = (await createFanslyPage(app.db, { modelId: model!.id, label: "numbers-a" }))!.id;
    // The test team's model (0414): its page is a test page.
    const testModel = Number((await q("insert into models (slug, name, is_test) values ('t-numbers', 'Test numbers', true) returning id")).rows[0].id);
    testPageId = (await createFanslyPage(app.db, { modelId: testModel, label: "t-numbers-a" }))!.id;
    for (const [key, username] of [
      ["nights", "numbers-nights"], ["live", "numbers-live"], ["edge", "numbers-edge"], ["middle", "numbers-middle"],
      ["going", "numbers-going"], ["tester", "numbers-tester"], ["teammate", "numbers-teammate"],
    ] as const) {
      await createUserAccount(app, { username, role: "chatter" }, { source: "cli" });
      users[key] = await fixtureUserId(app, username);
    }
    // The screens count by the rule: a shift is listed by its report day.
    await setSaleRuleSwitch(app.db, { screensFrom: dayBack(20), setBy: "test", at: started });
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("counts the shifts `accountShifts` lists: by report day, nights at 21:59 and 22:00 on their own sides", async (context) => {
    if (!testDb) return context.skip();
    // The window: three days, the last of them two days back.
    const base = dayBack(5);
    const first = addDays(base, 1);
    const until = addDays(base, 3);
    // 20:00 the evening before the window to 04:30: the evening's (its middle is in the window, its report day is not).
    await shift(users.nights, at(base, "20:00"), at(first, "04:30"));
    // 21:59 to 06:00: two hours and a minute before midnight, the evening's: the window's first day.
    await shift(users.nights, at(first, "21:59"), at(addDays(base, 2), "06:00"));
    await shift(users.nights, at(addDays(base, 2), "14:00"), at(addDays(base, 2), "18:00"));
    // 22:00 on the window's last day to 06:00: the morning's, the day after the window.
    await shift(users.nights, at(until, "22:00"), at(addDays(base, 4), "06:00"));
    const me = principalOf(users.nights, "numbers-nights");

    const numbers = await readAccountShiftNumbers(app, me, { days: 3, until });
    const stats = await readAccountChatterStats(app, me, { days: 3, until });
    const starts = (list: ReadonlyArray<{ startedAt: string }>) => list.map((one) => Date.parse(one.startedAt)).sort((a, b) => a - b);
    expect(numbers.shifts).toHaveLength(2);
    expect(starts(numbers.shifts)).toEqual(starts(stats.shifts));
    expect(numbers.shifts.map((one) => shiftReportDay(one.startedAt, one.endedAt)).sort()).toEqual([first, addDays(base, 2)]);
    expect(numbers.period.shifts).toBe(2);
    expect(numbers.from).toBe(at(first, "00:00").toISOString());
    expect(numbers.to).toBe(at(addDays(base, 4), "00:00").toISOString());

    // `from`/`to` keep the old window: the shifts whose middle falls in it, the evening's night too.
    const legacy = await readAccountShiftNumbers(app, me, { from: at(first, "00:00").toISOString(), to: at(addDays(base, 4), "00:00").toISOString() });
    expect(legacy.shifts.map((one) => shiftReportDay(one.startedAt, one.endedAt)).sort()).toEqual([base, first, addDays(base, 2)]);
    // The two windows at once are refused.
    await expect(readAccountShiftNumbers(app, me, { days: 3, from: at(first, "00:00").toISOString() })).rejects.toThrow(/days/);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("averages the period's quality over its closed shifts alone, and gives a narrow session the same", async (context) => {
    if (!testDb) return context.skip();
    await shift(users.live, at(dayBack(1), "10:00"), at(dayBack(1), "13:00"));
    // Going on: the last minute a minute ago.
    const minute = Math.floor(Date.now() / MINUTE) * MINUTE;
    await shift(users.live, new Date(minute - 180 * MINUTE), new Date(minute - MINUTE));

    const full = await readAccountShiftNumbers(app, principalOf(users.live, "numbers-live"), { days: 2 });
    expect(full.shifts.map((one) => one.ongoing).sort()).toEqual([false, true]);
    expect(full.period.shifts).toBe(2);
    expect(full.period.quality.shifts).toBe(1);
    expect(full.period.workedMinutes).toBe(full.shifts.reduce((sum, one) => sum + one.workedMinutes, 0));

    const narrow = await readAccountShiftNumbers(app, principalOf(users.live, "numbers-live", { narrowDeviceTokenId: 1 }), { days: 2 });
    expect(narrow.shifts.map((one) => one.startedAt)).toEqual(full.shifts.map((one) => one.startedAt));
    expect(narrow.period.quality.shifts).toBe(1);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("counts a night begun before the window whose report day is the window's first", async (context) => {
    if (!testDb) return context.skip();
    const base = dayBack(9);
    const first = addDays(base, 1);
    const until = addDays(base, 3);
    // 22:00 the evening before the window to 06:00: two hours before midnight, six after: the first day's.
    await shift(users.edge, at(base, "22:00"), at(first, "06:00"));
    const me = principalOf(users.edge, "numbers-edge");

    const numbers = await readAccountShiftNumbers(app, me, { days: 3, until, groupBy: "day" });
    expect(numbers.daily).toEqual([{ date: first, numbers: numbers.period.numbers, quality: numbers.period.quality }]);
    const stats = await readAccountChatterStats(app, me, { days: 3, until });
    expect(numbers.shifts.map((one) => [one.startedAt, shiftReportDay(one.startedAt, one.endedAt)])).toEqual([[at(base, "22:00").toISOString(), first]]);
    expect(stats.shifts.map((one) => one.startedAt)).toEqual([at(base, "22:00").toISOString()]);
    expect(numbers.period.shifts).toBe(1);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("with the screens' rule off, takes a shift by its middle, as the stats do", async (context) => {
    if (!testDb) return context.skip();
    const base = dayBack(13);
    const first = addDays(base, 1);
    const until = addDays(base, 3);
    // 20:00 the evening before to 04:30: the evening's by the rule, the window's by its middle (00:15).
    await shift(users.middle, at(base, "20:00"), at(first, "04:30"));
    // 21:59 on the window's last day to 06:00: that day's by the rule, the next day's by its middle (02:00).
    await shift(users.middle, at(until, "21:59"), at(addDays(base, 4), "06:00"));
    const me = principalOf(users.middle, "numbers-middle");
    const byRule = await readAccountShiftNumbers(app, me, { days: 3, until });
    expect(byRule.shifts.map((one) => one.startedAt)).toEqual([at(until, "21:59").toISOString()]);

    await setSaleRuleSwitch(app.db, { screensFrom: null, setBy: "test", at: new Date() });
    try {
      const numbers = await readAccountShiftNumbers(app, me, { days: 3, until });
      const stats = await readAccountChatterStats(app, me, { days: 3, until });
      expect(numbers.shifts.map((one) => one.startedAt)).toEqual([at(base, "20:00").toISOString()]);
      expect(stats.shifts.map((one) => one.startedAt)).toEqual(numbers.shifts.map((one) => one.startedAt));
    } finally {
      await setSaleRuleSwitch(app.db, { screensFrom: dayBack(20), setBy: "test", at: new Date() });
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("counts a window of one shift going on and averages no quality of it", async (context) => {
    if (!testDb) return context.skip();
    const minute = Math.floor(Date.now() / MINUTE) * MINUTE;
    await shift(users.going, new Date(minute - 180 * MINUTE), new Date(minute - MINUTE));

    const numbers = await readAccountShiftNumbers(app, principalOf(users.going, "numbers-going"), { days: 2 });
    expect(numbers.shifts.map((one) => one.ongoing)).toEqual([true]);
    expect(numbers.period.shifts).toBe(1);
    expect(numbers.period.workedMinutes).toBe(numbers.shifts[0]!.workedMinutes);
    expect(numbers.period.quality).toEqual({ shifts: 0, replyMedianSeconds: null, unansweredAtEnd: null, aiUneditedShare: null });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("gives a test login its own shifts and its test team alone: no live shift, no live colleague", async (context) => {
    if (!testDb) return context.skip();
    const day = dayBack(3);
    await personOf(users.tester, "numbers-tester", [testPageId], true);
    await personOf(users.teammate, "numbers-teammate", [pageId]);
    await shift(users.tester, at(day, "10:00"), at(day, "13:00"), testPageId);
    await shift(users.teammate, at(day, "10:00"), at(day, "13:00"));
    const testPage = { id: testPageId, label: "t-numbers-a", modelSlug: "t-numbers", modelName: "Test numbers" };
    const tester = principalOf(users.tester, "numbers-tester", { sandbox: { test: true, testPageIds: [testPageId], livePageIds: null } }, testPage);

    const numbers = await readAccountShiftNumbers(app, tester, { days: 7 });
    expect(numbers.shifts.map((one) => [one.userId, one.pages])).toEqual([[users.tester, ["t-numbers-a"]]]);
    expect(numbers.team?.people).toBe(1);

    // The live colleague's own read: their shift, their live team, never the test one's.
    const live = await readAccountShiftNumbers(app, principalOf(users.teammate, "numbers-teammate"), { days: 7 });
    expect(live.shifts.map((one) => [one.userId, one.pages])).toEqual([[users.teammate, ["numbers-a"]]]);
    expect(live.team?.people).toBe(1);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
