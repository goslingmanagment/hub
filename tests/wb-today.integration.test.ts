import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { AccountShiftLiveResponse, TeamNewcomersResponse, WorkboardNavResponse, WorkboardTodayResponse } from "@agency_hub_core/contracts";
import {
  insertPersonDayLine, insertPersonLogin, insertPersonRow, insertPersonScheduleSlot, replacePersonWorkingPages, setConfigOverride, writeScheduleLeave,
} from "@agency_hub_core/db";
import { moscowDayOfMs, teamNewcomersBuilder, workboardTodayBuilder, type WbViewer, type WireRow } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount, principalOfLogin, setUserPassword, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { refreshShiftNumbers } from "../apps/runtime/src/services/shift-numbers.ts";
import { syncShiftRowsSince } from "../apps/runtime/src/services/shift-rows.ts";
import { rowsAskOf, runRowsChecks } from "../apps/runtime/src/services/workboard-compare/rows.ts";
import { accountShiftLiveExactly } from "../apps/runtime/src/services/workboard-compare/rows/accountShiftLive.ts";
import { rowsCheck } from "../apps/runtime/src/services/workboard-compare/rows/check.ts";
import { teamNewcomersCheck } from "../apps/runtime/src/services/workboard-compare/rows/teamNewcomers.ts";
import { workboardTodayCheck } from "../apps/runtime/src/services/workboard-compare/rows/workboardToday.ts";
import { previewPrincipal } from "../apps/runtime/src/services/workboard-preview.ts";
import { teamKind } from "../apps/runtime/src/workboard/kinds/team.ts";
import { workKind } from "../apps/runtime/src/workboard/kinds/work.ts";
import { WB_KINDS } from "../apps/runtime/src/workboard/registry.ts";
import { buildFromRows, inWbSnapshot } from "../apps/runtime/src/workboard/rows-read.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";
import { RowsBench, wirePaths } from "./helpers/workboard-rows.ts";
import { WorkFixture } from "./helpers/workboard-work.ts";

// «Сегодня» and «Новички» made of the rows: the teams with their schedule, what a colleague left for the next shift, the
// customs shot and not given, the first week of a chatter. Anna works, lena is late for her hours, nina has not come yet.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const [MINUTE, HOUR, DAY] = [60_000, 3_600_000, 86_400_000];
/** Every column of every table the fixture has a row in, one by one. */
const TOUCH_TIMEOUT_MS = 240_000;
const KINDS = ["page", "person", "work", "shiftQuality", "shiftLive", "team", "report", "custom"];
const CHECKS = [workboardTodayCheck, teamNewcomersCheck, rowsCheck(accountShiftLiveExactly)];

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let bench: RowsBench;
let team: WorkFixture;

type Name = keyof WorkFixture["users"];
const reader = async (name: Name): Promise<HumanAuthPrincipal> => ({ ...(await principalOfLogin(app, team.users[name]))!, authSessionId: 1 });
const viewerOf = async (name: Name): Promise<WbViewer> => wbViewerOf(app, await reader(name));
const built = async <Answer>(name: Name, builder: Parameters<typeof buildFromRows<object, Answer>>[1]) =>
  inWbSnapshot(app.db, async (tx) => (await buildFromRows(tx, builder, {}, await viewerOf(name), bench.now))!.value);
const today = (name: Name) => built(name, workboardTodayBuilder);
const minuteOfDay = (at: number) => ((at - Date.parse(`${moscowDayOfMs(at)}T00:00:00+03:00`)) / MINUTE) % 1440;

async function fixture(): Promise<void> {
  const { users, people, pages, minute } = team;
  const one = async (text: string, values: unknown[] = []) => (await team.query(text, values)).rows[0] as { id: number };
  await createUserAccount(app, { username: "nina", role: "chatter" }, { source: "cli" });
  const nina = await insertPersonRow(app.db, {
    code: "nina", displayName: "nina", kind: "human", role: "chatter", state: "invited", leftOn: null, telegramUserId: null, telegramHandle: null, reportTag: null,
    onboarding: [], note: null, importNotes: [], origin: "owner", createdByUserId: null,
  });
  await insertPersonLogin(app.db, { personId: nina.id, userId: await fixtureUserId(app, "nina"), linkedByUserId: null });
  await replacePersonWorkingPages(app.db, nina.id, [pages.mia2]);

  // Whose hours run now, and what an approved swap and a leave change of the days to come.
  const from = minute - 2 * HOUR;
  for (const person of ["lena", "anna"] as const) {
    await insertPersonScheduleSlot(app.db, {
      personId: people[person], pageId: null, startMinute: minuteOfDay(from), endMinute: minuteOfDay(from + 4 * HOUR), weekdays: null, validFrom: moscowDayOfMs(from), createdByUserId: users.boss,
    });
  }
  await writeScheduleLeave(app.db, people.lena, users.boss, { from: team.day(-3), to: team.day(-3) });
  const { id: question } = await one(`insert into team_questions (asker_user_id, page_id, kind, text, state, answer, swap) values ($1, $2, 'swap', 'Cannot come', 'answered', 'yes', '{}') returning id::int`, [users.anna, pages.mia]);
  for (const [person, kind] of [["anna", "off"], ["lena", "cover"]] as const) {
    await insertPersonDayLine(app.db, {
      personId: people[person], pageId: pages.mia, kind, day: team.day(-1), startMinute: 600, endMinute: 1200, questionId: question, createdByUserId: users.boss,
    });
  }

  // Lena's shift ended three hours ago and left a word; anna's two of yesterday: the review of one has a note.
  await team.works("lena", "mia", minute - 420 * MINUTE, minute - 200 * MINUTE);
  const { handin } = await team.handedIn("lena", minute - 420 * MINUTE, minute - 200 * MINUTE);
  await team.query(`update shift_handins set comment = 'Fan two is back', model_comments = '{"mia": "Fan two is back"}' where id = $1`, [handin]);
  await team.works("anna", "mia2", team.at(1, "06:00"), team.at(1, "08:00"));
  await team.works("anna", "mia", team.at(1, "14:00"), team.at(1, "16:00"));
  await syncShiftRowsSince(app.db, { from: new Date(team.now - 6 * DAY), now: new Date(team.now) });
  await team.query("insert into review_notes (shift_id, chatter_user_id, author_user_id, text) select id, user_id, $1, 'Well done' from shifts where user_id = $2 and started_at = to_timestamp($3 / 1000.0)",
    [users.lena, users.anna, team.at(1, "14:00")]);
  await refreshShiftNumbers(app, { from: new Date(team.at(7, "00:00")), now: new Date(team.now) });

  const { id: fan } = await one("insert into fans (platform, platform_user_id, username) values ('fansly', '79501', 'sam') returning id::int");
  const order = (page: Name | keyof WorkFixture["pages"], state: string, days: number, who: { fan?: number; buyer?: string } = {}) => team.query(
    "insert into custom_orders (page_id, state, state_at, origin, fan_id, buyer) values ($1, $2, $3, 'workboard', $4, $5)",
    [pages[page as "mia"], state, new Date(team.now - days * DAY), who.fan ?? null, who.buyer ?? null]);
  await order("mia", "shot", 1, { fan });
  await order("mia2", "shot", 2, { buyer: "Somebody" });
  await order("ada", "shot", 3);
  await order("mia", "at_model", 4);
}

/** The rows and the old reads of the bench's moment are asked the same, for every kind of reader. */
async function sayTheSame(): Promise<void> {
  await bench.settle();
  expect(await bench.failed()).toEqual([]);
  const boss = await reader("boss");
  for (const principal of [boss, await reader("lena"), await reader("anna"), await reader("bob"), await previewPrincipal(app, boss, team.users.anna)]) {
    const reports = await runRowsChecks(await rowsAskOf(app, principal, { days: 1, now: bench.now }), CHECKS);
    expect(reports.map(({ operation, unanswered, differs, errors }) => ({ operation, unanswered, differs: [...differs], errors })), principal.user.username)
      .toEqual(["workboardToday", "teamNewcomers", "accountShiftLive"].map((operation) => ({ operation, unanswered: 0, differs: [], errors: [] })));
  }
}

describe("«Сегодня» and «Новички» of the rows", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    team = new WorkFixture(app, testDb.pool);
    await team.seed();
    for (const name of ["anna", "bob"] as const) await setUserPassword(app, { userId: team.users[name], password: `${name}-password-for-tests` }, { source: "cli" });
    await fixture();
    bench = new RowsBench(testDb.pool, WB_KINDS.filter((kind) => KINDS.includes(kind.kind)));
    bench.now = new Date(team.now);
    await bench.settle();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("learn of every change of a team", async (context) => {
    if (!testDb) return context.skip();
    const alone = new RowsBench(testDb.pool, [workKind, teamKind]);
    alone.now = bench.now;
    const { idle, ...report } = await alone.touch("team");
    expect(report).toMatchObject({ missed: [], unseeded: [], unlisted: [], broken: [] });
    // Of a piece of work a team knows that it goes on: not these, of days ago.
    expect([...idle].sort()).toEqual(["chatter_activity_minutes", "client_send_attributions", "review_notes", "shift_handin_versions", "shift_handins", "shifts"]);
    expect(await alone.failed()).toEqual([]);
  }, TOUCH_TIMEOUT_MS);

  it("say what the old reads say, to each reader", async (context) => {
    if (!testDb) return context.skip();
    await sayTheSame();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("name whoever is late, the reviews nobody wrote, the word of the shift before, the orders to give", async (context) => {
    if (!testDb) return context.skip();
    await bench.settle();
    const [boss, lena, anna, bob] = [await today("boss"), await today("lena"), await today("anna"), await today("bob")];
    expect(lena.team!.teams.map((one) => [one.name, one.leadName, one.people, one.onShift.map((shift) => shift.name), one.absent.map((late) => late.name), one.noSchedule]))
      .toEqual([["Mia", "lena", 3, ["anna"], ["lena"], false]]);
    // The swap gives lena tomorrow's ten to eight, joined to her own hours when they meet.
    const tomorrow = lena.team!.teams[0]!.schedule.filter((run) => run.userId === team.users.lena && run.day === team.day(-1));
    expect(tomorrow.some((run) => run.start <= "10:00" && run.end >= "20:00"), JSON.stringify(tomorrow)).toBe(true);
    expect(lena.team!.reviews.map(({ name, startedAt, pages }) => ({ name, startedAt, pages }))).toEqual([{ name: "anna", startedAt: new Date(team.at(1, "06:00")).toISOString(), pages: ["mia-2"] }]);
    expect(boss.team!.teams.map((one) => one.name)).toEqual(["Ada", "Mia"]);
    expect([anna.team, bob.team]).toEqual([null, null]);
    // To whoever works the page after it, and not to the one who wrote it.
    expect(anna.handover.map(({ person, pages, comment }) => ({ name: person.name, pages, comment }))).toEqual([{ name: "lena", pages: ["mia-1"], comment: "Fan two is back" }]);
    expect([boss.handover, lena.handover, bob.handover]).toEqual([[], [], []]);
    expect([boss, lena, anna, bob].map((one) => one.customsToGive.map((order) => order.pageLabel))).toEqual([[], ["mia-2", "mia-1"], ["mia-2", "mia-1"], ["ada-1"]]);

    const newcomers = (await built("lena", teamNewcomersBuilder))!.newcomers;
    expect(newcomers.map((one) => [one.name, one.state, one.shifts.map((shift) => shift.noted)])).toEqual([["nina", "invited", []], ["anna", "working", [false, false, true, false]]]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("give each reader these fields and no others", async (context) => {
    if (!testDb) return context.skip();
    const rowsOf = async (name: Name, kind: "team" | "work" | "report") => await bench.rows(await viewerOf(name), kind);
    const fields = [
      "leadName", ...["endMinute", "kind", "pageId", "personId", "startMinute", "validFrom", "validTo", "weekdays"].map((field) => `lines[].${field}`),
      ...["name", "onShift", "pageIds[]", "personId", "userIds[]"].map((field) => `members[].${field}`), "name", "pages[].id", "pages[].label", "scheduled",
    ];
    expect([wirePaths(await rowsOf("boss", "team")), wirePaths(await rowsOf("lena", "team"))]).toEqual([fields, fields]);
    // Who leads no team has none, and is not told whose review has a note.
    for (const name of ["anna", "bob"] as const) {
      expect(await rowsOf(name, "team"), name).toEqual([]);
      expect(wirePaths(await rowsOf(name, "work")), name).not.toContain("review");
    }
    expect(wirePaths(await rowsOf("lena", "work"))).toContain("review");
    const words = async (name: Name) => (await rowsOf(name, "report") as WireRow<"report">[]).flatMap((row) => (row.x.is === "report" && row.x.handover ? [row.x.handover] : []));
    expect([await words("anna"), await words("lena"), await words("boss"), await words("bob")]).toEqual([[{ pages: ["mia-1"], text: "Fan two is back" }], [], [], []]);
  });

  it("answer the old addresses, and leave to them whom they refuse", async (context) => {
    if (!testDb) return context.skip();
    // The menu is made of the most kinds of all.
    const every = new RowsBench(testDb.pool);
    every.now = bench.now;
    await every.settle();
    await setConfigOverride(app.db, { key: "workboardRows", value: "serve", userId: null, groupId: randomUUID() });
    const server = await buildApiServer(app);
    await server.ready();
    try {
      const signedIn = async (name: Name) => {
        const answer = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: name, password: `${name}-password-for-tests` } });
        const cookie = String([answer.headers["set-cookie"]].flat()[0]).split(";")[0]!;
        return (path: string) => server.inject({ method: "GET", url: `/api/v1/${path}`, headers: { cookie } });
      };
      const [lena, anna] = [await signedIn("lena"), await signedIn("anna")];
      // The rows say otherwise than the tables: whoever answers, it is the rows.
      const say = (kind: string, path: string, value: unknown, more = "true") =>
        team.query(`update wb_rows set doc = jsonb_set(doc, $2::text[], $3::jsonb) where kind = $1 and ${more}`, [kind, path, JSON.stringify(value)]);
      await say("team", "{name}", "Of the row", "doc->>'name' = 'Mia'");
      await say("person", "{displayName}", "Anna of the row", "doc->>'displayName' = 'anna'");
      await say("shiftLive", "{pace,hourReplies}", 77);
      expect((await lena("workboard/today")).json<WorkboardTodayResponse>().team?.teams.map((one) => one.name)).toEqual(["Of the row"]);
      expect((await lena("team/newcomers")).json<TeamNewcomersResponse>().newcomers.map((one) => one.name)).toEqual(["nina", "Anna of the row"]);
      expect((await anna("workboard/nav")).json<WorkboardNavResponse>().ownName).toBe("Anna of the row");
      expect((await anna("account/shift-live")).json<AccountShiftLiveResponse>().shifts.map((shift) => shift.pace.hourReplies)).toEqual([77]);
      expect((await anna("team/newcomers")).statusCode).toBe(403);
    } finally {
      await server.close();
      await team.query("update wb_kinds set rule_hash = 'another'");
      await bench.settle();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("know by the clock alone who is on a shift no more, and whose hours are over", async (context) => {
    if (!testDb) return context.skip();
    bench.now = new Date(team.now + 130 * MINUTE);
    await syncShiftRowsSince(app.db, { from: new Date(team.now - 6 * DAY), now: bench.now });
    await sayTheSame();
    const [mia] = (await today("lena")).team!.teams;
    expect([mia!.onShift, mia!.absent]).toEqual([[], []]);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
