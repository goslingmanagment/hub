import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createFanslyPage,
  createModel,
  ensureHandin,
  insertPersonLogin,
  insertPersonRow,
  recordClientSendAttributions,
  setHandinPhase,
  type Database,
} from "@agency_hub_core/db";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { readPeopleWorkViews } from "../apps/runtime/src/services/chatter-shifts.ts";
import { compareShiftBook, fillShiftBook } from "../apps/runtime/src/services/shift-book-check.ts";
import { firstWorkDifference, readPeopleWorkBookViews } from "../apps/runtime/src/services/shift-book.ts";
import { syncShiftRowsSince } from "../apps/runtime/src/services/shift-rows.ts";
import { compareShiftWork, shiftWindows } from "../apps/runtime/src/services/workboard-compare/shifts.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// The shift book (0469, shift-book.ts): the shift-rows job keeps everyone's closed work as it computes it, and the
// team's reads take their old days from it — the same answer to the byte as computed live: «Смены», «Команда»'s list and
// a card, the numbers. A fact of an old day changed late marks the day, and the day is computed live; the owner's fill
// writes only the book (no shift moves, no trace, no landing); a hole of the job starts the book anew, a stop marks its
// days; the test team's reads never take the book.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
const users = { owner: 0, a: 0, b: 0, c: 0 };
const pages = { p1: 0, p2: 0, p3: 0 };
let cookie = "";
const DAY = 86_400_000;
const HOUR = 3_600_000;
const start = new Date();
/** The Moscow day `n` days back. */
const dayBack = (n: number) => new Date(start.getTime() + 3 * HOUR - n * DAY).toISOString().slice(0, 10);
const at = (day: string, time: string) => new Date(`${day}T${time}:00+03:00`);
let ref = 9_950_000_000;

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);
const db = () => app.db as unknown as Database;

/** Work: a minute of activity each minute and a message every two minutes. */
async function work(userId: number, pageId: number, from: Date, to: Date) {
  await q(`insert into chatter_activity_minutes (user_id, page_id, minute, input)
           select $1, $2, minute, true from generate_series($3::timestamptz, $4::timestamptz, interval '1 minute') minute
           on conflict do nothing`, [userId, pageId, from, to]);
  const base = ref + 1;
  ref += 1_000;
  await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
           select 'fansly', $1, ($2::bigint + n)::text, '9950000099', $3, 'fansly-extension', false, false, $4::timestamptz + interval '2 minutes' * n, 'hand'
           from generate_series(0, 499) n where $4::timestamptz + interval '2 minutes' * n < $5::timestamptz`,
  [pageId, base, userId, from, to]);
}

/** Messages on a page nobody has open: a page of messages alone in the work. */
async function messagesAlone(userId: number, pageId: number, when: Date, count: number) {
  for (let n = 0; n < count; n += 1) {
    ref += 1;
    await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
             values ('fansly', $1, $2, '9950000098', $3, 'fansly-extension', false, false, $4, 'hand')`,
    [pageId, String(ref), userId, new Date(when.getTime() + n * 60_000)]);
  }
}

/** A message of a login to a fan: the last writer of a sale. */
async function wrote(userId: number, pageId: number, fanRef: string, when: Date) {
  ref += 1;
  await q(`insert into page_dm_threads (platform_account_id, platform_conversation_id, partner_platform_user_id)
           values ($1, $2, $2) on conflict (platform_account_id, platform_conversation_id) do nothing`, [pageId, fanRef]);
  await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, conversation_ref, user_id,
             source, priced, with_media, observed_at, recorded_at)
           values ('fansly', $1, $2, $3, $3, $4, 'fansly-extension', false, false, $5, $5::timestamptz + interval '10 seconds')`,
  [pageId, String(ref), fanRef, userId, when]);
  await q(`insert into message_archive (account_id, platform, conversation_ref, message_ref, fan_native_id, sender_role, is_sent_by_me, occurred_at,
             text_plain, price_mills, media_metadata, message_type, is_tip, tip_amount_mills)
           values ($1, 'fansly', $2, $3, null, 'model', true, $4, 'hey', null, '[]'::jsonb, 1, false, 0)`, [pageId, fanRef, String(ref), when]);
}

async function tip(pageId: number, fanRef: string, net: number, when: Date) {
  const fan = Number((await q("insert into fans (platform, platform_user_id, username) values ('fansly', $1, $1) returning id", [fanRef])).rows[0].id);
  await q(`insert into transactions (platform_account_id, fan_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
             gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, occurred_at, source)
           values ($1, $2, $3, '7101', 'tip', 'pending', 'test', $4, $4, $4, $5, 'fansly:rest')`, [pageId, fan, `shift-book-${fanRef}`, net, when]);
}

async function person(code: string, userIds: readonly number[]) {
  const row = await insertPersonRow(app.db, {
    code, displayName: code, kind: "human", role: "chatter", state: "working", leftOn: null, telegramUserId: null,
    telegramHandle: null, reportTag: null, onboarding: [], note: null, importNotes: [], origin: "owner", createdByUserId: null,
  });
  for (const userId of userIds) await insertPersonLogin(app.db, { personId: row.id, userId, linkedByUserId: null });
}

/** An answer without the moments it was read at (a window's end is now). */
function stable(value: unknown, path = ""): unknown {
  if (Array.isArray(value)) return value.map((one) => stable(one, `${path}[]`));
  if (value === null || typeof value !== "object") return value;
  const now = (key: string) => ["serverNow", "asOf", "endsAt"].includes(key) || ((path === "" || path === ".stats") && (key === "from" || key === "to"))
    || ((path === ".meta.window" || path === ".stats.replies") && key === "to");
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !now(key))
    .map(([key, one]) => [key, stable(one, `${path}.${key}`)]));
}

async function screens() {
  const period = `from=${dayBack(6)}&to=${dayBack(0)}`;
  const urls = [
    "/api/v1/team/shift-sales?days=7",
    "/api/v1/team/shift-sales?days=14",
    `/api/v1/team/people-summary?${period}`,
    `/api/v1/team/person-shifts?userId=${users.a}&${period}`,
    `/api/v1/team/person-shifts?userId=${users.c}&${period}`,
    "/api/v1/team/chatter-numbers",
    `/api/v1/team/chatter-numbers?userId=${users.b}`,
    `/api/v1/team/chatter-stats?userId=${users.a}&days=7`,
    `/api/v1/team/chatter-stats?userId=${users.b}&days=7`,
    "/api/v1/team/shift-reports?days=7",
  ];
  const out: unknown[] = [];
  for (const url of urls) {
    const response = await server!.inject({ method: "GET", url, headers: { cookie } });
    expect(response.statusCode, `${url}: ${response.body}`).toBe(200);
    out.push(stable(response.json()));
  }
  return out;
}

const bookWindows = async (days: number[]) => (await compareShiftBook(app, { now: new Date(), days })).windows;

describe("the shift book", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "sb-owner", role: "owner", password: "sb-owner-password-for-tests" }, { source: "cli" });
    users.owner = await fixtureUserId(app, "sb-owner");
    for (const [key, username] of [["a", "sb-a"], ["b", "sb-b"], ["c", "sb-c"]] as const) {
      await createUserAccount(app, { username, role: "chatter" }, { source: "cli" });
      users[key] = await fixtureUserId(app, username);
    }
    await setUserPassword(app, { userId: users.owner, password: "sb-owner-password-for-tests" }, { source: "cli" });
    const model = await createModel(app.db, { slug: "shift-book", name: "Shift book" });
    pages.p1 = (await createFanslyPage(app.db, { modelId: model!.id, label: "sb-1" }))!.id;
    pages.p2 = (await createFanslyPage(app.db, { modelId: model!.id, label: "sb-2" }))!.id;
    pages.p3 = (await createFanslyPage(app.db, { modelId: model!.id, label: "sb-3" }))!.id;
    await person("sb-a", [users.a]);
    await person("sb-b", [users.b]);
    await person("sb-c", [users.c]);

    for (let n = 14; n >= 1; n -= 1) {
      const day = dayBack(n);
      // A day shift with a pause of 40 minutes, money in it, and messages on a page nobody had open.
      await work(users.a, pages.p1, at(day, "10:00"), at(day, "13:30"));
      await work(users.a, pages.p1, at(day, "14:10"), at(day, "17:00"));
      await messagesAlone(users.a, pages.p3, at(day, "11:00"), 3);
      await tip(pages.p1, `995000${n}01`, 10_000 + n, at(day, "12:00"));
      // A night across midnight.
      if (n >= 2) {
        await work(users.b, pages.p2, at(day, "22:00"), at(day, "23:59"));
        await work(users.b, pages.p2, at(dayBack(n - 1), "00:00"), at(dayBack(n - 1), "04:00"));
      }
      // A look-in whose sale is the look-in's (it wrote last).
      await work(users.c, pages.p1, at(day, "18:00"), at(day, "18:15"));
      await wrote(users.c, pages.p1, `995000${n}02`, at(day, "18:05"));
      await tip(pages.p1, `995000${n}02`, 3_000 + n, at(day, "18:10"));
      // The owner's own work, now and then.
      if (n % 3 === 0) await work(users.owner, pages.p2, at(day, "12:00"), at(day, "15:00"));
    }
    // Rows and book for the whole stretch, as `shifts:sync --days 16` writes them.
    const now = new Date();
    await syncShiftRowsSince(db(), { from: new Date(now.getTime() - 16 * DAY), now });

    server = await buildApiServer(app);
    await server.ready();
    const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "sb-owner", password: "sb-owner-password-for-tests" } });
    expect(login.statusCode, login.body).toBe(200);
    const header = login.headers["set-cookie"];
    cookie = String(Array.isArray(header) ? header[0] : header).split(";")[0]!;
  }, 240_000);

  afterAll(async () => {
    await server?.close();
    await testDb?.stop();
  });

  it("is written by the shift-rows job: every closed shift's work into its row, the look-ins, the coverage", async (context) => {
    if (!testDb) return context.skip();
    const shifts = (await q(`select count(*) filter (where work is not null and work_revision = 1)::int as written, count(*)::int as closed
                             from shifts where state = 'closed'`)).rows[0];
    expect(shifts.closed).toBeGreaterThan(20);
    expect(shifts.written).toBe(shifts.closed);
    const visits = (await q("select count(*)::int as n from chatter_visits where user_id = $1", [users.c])).rows[0].n;
    expect(visits).toBeGreaterThanOrEqual(12);
    // A page of messages alone keeps its place in the work: messages, no active minute.
    const work = (await q(`select work from shifts where user_id = $1 and state = 'closed' order by started_at limit 1`, [users.a])).rows[0].work;
    expect(work.messages.map((pair: [string, number]) => pair[0])).toContain("sb-3");
    const coverage = (await q("select realm, work_revision from shift_book_coverage order by realm")).rows;
    expect(coverage).toEqual([{ realm: "live", work_revision: 1 }, { realm: "test", work_revision: 1 }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("reads as the live count: the work piece by piece and the money of 7 and 14 days", async (context) => {
    if (!testDb) return context.skip();
    for (const window of await bookWindows([7, 14])) {
      expect(window.pieces, `${window.days} days`).not.toBeNull();
      expect(window.fromBook, `${window.days} days`).toBeGreaterThan(10);
      expect(window.work, `${window.days} days`).toBeNull();
      expect(window.money, `${window.days} days`).toBeNull();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("is the live work of the whole team and of each login alone (workboard:compare's `shifts`)", async (context) => {
    if (!testDb) return context.skip();
    const now = new Date();
    for (const window of shiftWindows(8, now)) {
      const one = await compareShiftWork(db(), { ...window, now });
      expect({ onlyOld: one.onlyOld, onlyNew: one.onlyNew, difference: one.difference }, window.from.toISOString())
        .toEqual({ onlyOld: 0, onlyNew: 0, difference: undefined });
      if (window.whole) expect(one.rows).toBeGreaterThan(20);
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("answers the team's screens as the live count does", async (context) => {
    if (!testDb || !server) return context.skip();
    const fromBook = await screens();
    // Without its coverage the book holds nothing: every screen is computed live.
    const coverage = (await q("delete from shift_book_coverage returning realm, covered_from, covered_to, work_revision")).rows;
    try {
      expect((await bookWindows([7]))[0]!.pieces).toBeNull();
      const live = await screens();
      fromBook.forEach((answer, at) => expect(JSON.stringify(answer), `screen ${at}`).toBe(JSON.stringify(live[at])));
    } finally {
      for (const row of coverage) {
        await q("insert into shift_book_coverage (realm, covered_from, covered_to, work_revision) values ($1, $2, $3, $4)",
          [row.realm, row.covered_from, row.covered_to, row.work_revision]);
      }
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("marks a late send's day of its login, and that day is computed live", async (context) => {
    if (!testDb) return context.skip();
    const late = at(dayBack(5), "12:30");
    await recordClientSendAttributions(db(), {
      platform: "fansly", pageId: pages.p1, userId: users.a, source: "fansly-extension", clientVersion: null,
      facts: [{
        platformMessageId: "995000099901", fanRef: "9950000097", conversationRef: null, observedAt: late, priced: false, withMedia: false,
        composedWith: "hand", edited: null, observationId: 1,
      }],
    });
    const marked = (await q("select to_char(day, 'YYYY-MM-DD') as day, user_id::int as user_id, reason from shift_book_dirty_days where user_id = $1", [users.a])).rows;
    expect(marked).toContainEqual({ day: dayBack(5), user_id: users.a, reason: "late send" });
    expect((await bookWindows([7]))[0]!.work).toBeNull();
    // Unmarked, the book would still say the old count: the mark is what keeps it right.
    await q("delete from shift_book_dirty_days where user_id = $1", [users.a]);
    expect((await bookWindows([7]))[0]!.work).toMatch(new RegExp(`^login ${users.a}, `));
    await q("insert into shift_book_dirty_days (day, user_id, reason) values ($1::date, $2, 'late send')", [dayBack(5), users.a]);
    expect((await bookWindows([7]))[0]!.work).toBeNull();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("marks an old shift's days when its report moves without a version (a hand-in's phase)", async (context) => {
    if (!testDb) return context.skip();
    const shift = (await q(`select id, to_char(report_date, 'YYYY-MM-DD') as report_date, to_char(started_at at time zone 'Europe/Moscow', 'YYYY-MM-DD') as day
                            from shifts where user_id = $1 and state = 'closed' and started_at < now() - interval '4 days' order by started_at desc limit 1`, [users.b])).rows[0];
    const handin = await ensureHandin(db(), { shiftId: Number(shift.id), userId: users.b, personId: null, reportDate: shift.report_date });
    expect(await setHandinPhase(db(), { handinId: handin.id, phase: "checking", at: new Date() })).toBe(true);
    const marked = (await q("select to_char(day, 'YYYY-MM-DD') as day from shift_book_dirty_days where user_id = $1 and reason = 'hand-in phase'", [users.b])).rows;
    expect(marked.map((row) => row.day)).toContain(shift.day);
    expect((await bookWindows([7]))[0]!.work).toBeNull();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("is never read for the test team (0414): a wrong book changes the live agency's read, never the test team's", async (context) => {
    if (!testDb) return context.skip();
    const row = (await q(`select id, work from shifts where user_id = $1 and state = 'closed' and started_at < now() - interval '6 days'
                          and started_at > now() - interval '10 days' order by started_at limit 1`, [users.a])).rows[0];
    await q(`update shifts set work = jsonb_set(work, '{workedMinutes}', '1') where id = $1`, [row.id]);
    try {
      const now = new Date();
      const input = { from: new Date(now.getTime() - 15 * DAY), to: now, now, scope: "all" as const };
      const liveBook = await readPeopleWorkBookViews(db(), { ...input, realm: "live" }, { book: true });
      const liveLive = await readPeopleWorkViews(db(), { ...input, realm: "live" });
      expect(firstWorkDifference(liveLive.scoped, liveBook.scoped)).toMatch(new RegExp(`^login ${users.a}, `));
      // A read of named pages holds whoever worked them: the test team's read of the page still never takes the book.
      const testBook = await readPeopleWorkBookViews(db(), { ...input, scope: [pages.p1], realm: "test" }, { book: true });
      const testLive = await readPeopleWorkViews(db(), { ...input, scope: [pages.p1], realm: "test" });
      expect(testLive.scoped.has(users.a)).toBe(true);
      expect(firstWorkDifference(testLive.scoped, testBook.scoped)).toBeNull();
      expect(firstWorkDifference(testLive.everyone, testBook.everyone)).toBeNull();
      // Not asked for the book, the live agency's read is live too.
      const off = await readPeopleWorkBookViews(db(), { ...input, realm: "live" }, { book: false });
      expect(firstWorkDifference(liveLive.scoped, off.scoped)).toBeNull();
    } finally {
      await q("update shifts set work = $2::jsonb where id = $1", [row.id, JSON.stringify(row.work)]);
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("is filled by the owner's fill alone in its own columns: no shift moves, no trace, no landing", async (context) => {
    if (!testDb) return context.skip();
    // The book as it is the day this revision is deployed: the job has kept it for two days only.
    await q("update shifts set work = null, work_revision = null");
    await q("delete from chatter_visits");
    await q("delete from shift_book_coverage");
    const now = new Date();
    await syncShiftRowsSince(db(), { from: new Date(now.getTime() - 2 * DAY), now });
    const snapshot = async () => ({
      shifts: (await q(`select id, user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages, pauses, merged_into, updated_at
                        from shifts order by id`)).rows,
      changes: (await q("select count(*)::int as n from shift_changes")).rows[0].n,
      deliveries: (await q("select count(*)::int as n from sale_decision_deliveries")).rows[0].n,
    });
    const before = await snapshot();
    expect((await bookWindows([7]))[0]!.pieces).toBeNull();

    const fill = await fillShiftBook(app, { from: dayBack(15) });
    expect(fill.matched).toBeGreaterThan(20);
    expect(fill.unmatched).toBe(0);
    expect(fill.visits).toBeGreaterThanOrEqual(10);
    expect(fill.coveredFrom).toBe(at(dayBack(15), "00:00").toISOString());
    expect(await snapshot()).toEqual(before);
    for (const window of await bookWindows([7, 14])) {
      expect(window.fromBook, `${window.days} days`).toBeGreaterThan(10);
      expect(window.work, `${window.days} days`).toBeNull();
      expect(window.money, `${window.days} days`).toBeNull();
    }
    // Again: nothing more to fill.
    expect((await fillShiftBook(app, { from: dayBack(15) })).to).toBeNull();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("starts anew after a hole of the job, and marks the days a stop of it left unrewritten", async (context) => {
    if (!testDb) return context.skip();
    const now = new Date();
    // A stop of three hours: the coverage goes on, the days the stop could leave wrong are marked.
    await q("update shift_book_coverage set covered_to = $1", [new Date(now.getTime() - 3 * HOUR)]);
    const stopped = await syncShiftRowsSince(db(), { from: new Date(now.getTime() - 2 * DAY), now });
    expect(stopped.book?.warning).toMatch(/перерыв/);
    expect((await q("select count(*)::int as n from shift_book_dirty_days where user_id = 0 and reason = 'shift-rows stopped'")).rows[0].n).toBeGreaterThan(0);
    expect((await q("select covered_from from shift_book_coverage where realm = 'live'")).rows[0].covered_from.getTime())
      .toBe(at(dayBack(15), "00:00").getTime());
    // A hole (the job's last write before its look-back): the book begins at this write's start.
    await q("update shift_book_coverage set covered_to = $1", [new Date(now.getTime() - 3 * DAY)]);
    const from = new Date(now.getTime() - 2 * DAY);
    const holed = await syncShiftRowsSince(db(), { from, now });
    expect(holed.book?.warning).toMatch(/дыра/);
    expect((await q("select covered_from from shift_book_coverage where realm = 'live'")).rows[0].covered_from.getTime()).toBe(from.getTime());
    expect((await bookWindows([7]))[0]!.pieces).toBeNull();
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
