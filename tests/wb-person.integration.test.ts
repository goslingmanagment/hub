import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createFanslyPage, createModel, grantTeamRole, insertPersonLogin, insertPersonRow, insertPersonScheduleSlot, replacePersonRights,
  replacePersonWorkingPages, setConfigOverride, upsertPersonPayoutDetails, writeScheduleLeave,
} from "@agency_hub_core/db";
import { accountStartBuilder, moscowDayOfMs, type WbViewer, type WireRow } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { assignPageToUser, createUserAccount, principalOfLogin, setUserPassword, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { rowsAskOf, runRowsChecks } from "../apps/runtime/src/services/workboard-compare/rows.ts";
import { accountStartCheck } from "../apps/runtime/src/services/workboard-compare/rows/accountStart.ts";
import { teamPeopleCheck } from "../apps/runtime/src/services/workboard-compare/rows/teamPeople.ts";
import { teamRolesCheck } from "../apps/runtime/src/services/workboard-compare/rows/teamRoles.ts";
import { previewPrincipal } from "../apps/runtime/src/services/workboard-preview.ts";
import { WB_KINDS } from "../apps/runtime/src/workboard/registry.ts";
import { buildFromRows, inWbSnapshot } from "../apps/runtime/src/workboard/rows-read.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";
import { RowsBench, wirePaths } from "./helpers/workboard-rows.ts";

// The rows of people: Mia's team (lena leads it, anna works in it, nina has just come, vera works Ada and is let to see it),
// Ada's (bob), one who left, an agent, and a login of nobody. Where a person is paid must be in no row, a person's own
// things in nobody else's, and a team must be who works its pages, not whose login was given one.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const HOUR = 3_600_000;
/** Every column of every table the fixture has a row in, one by one. */
const TOUCH_TIMEOUT_MS = 180_000;
const PAYOUT = "UID 55501-test-marker";
const password = (name: string) => `${name}-password-for-tests`;
const CHECKS = [accountStartCheck, teamPeopleCheck, teamRolesCheck];

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let bench: RowsBench;
const users = {} as Record<"boss" | "lena" | "anna" | "nina" | "vera" | "bob" | "guest", number>;
const people = {} as Record<"boss" | "lena" | "anna" | "nina" | "vera" | "bob" | "gone" | "robot", number>;
const pages = {} as Record<"mia" | "mia2" | "ada", number>;

const query = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);
const reader = async (name: keyof typeof users): Promise<HumanAuthPrincipal> => ({ ...(await principalOfLogin(app, users[name]))!, authSessionId: 1 });
const viewerOf = async (name: keyof typeof users): Promise<WbViewer> => wbViewerOf(app, await reader(name));
const rowsOf = async (name: keyof typeof users) => await bench.rows(await viewerOf(name), "person") as WireRow<"person">[];
const codesOf = async (name: keyof typeof users) => (await rowsOf(name)).map((row) => row.x.code).sort();

async function fixture(): Promise<void> {
  const [ada, mia] = [await createModel(app.db, { slug: "ada", name: "Ada" }), await createModel(app.db, { slug: "mia", name: "Mia" })];
  pages.mia = (await createFanslyPage(app.db, { modelId: mia!.id, label: "mia-1" }))!.id;
  pages.mia2 = (await createFanslyPage(app.db, { modelId: mia!.id, label: "mia-2" }))!.id;
  pages.ada = (await createFanslyPage(app.db, { modelId: ada!.id, label: "ada-1" }))!.id;

  for (const [name, role] of [["boss", "owner"], ["lena", "team_lead"], ["anna", "chatter"], ["nina", "chatter"], ["vera", "chatter"], ["bob", "chatter"], ["guest", "chatter"]] as const) {
    await createUserAccount(app, { username: name, role, ...(role === "chatter" ? {} : { password: password(name) }) }, { source: "cli" });
    users[name] = await fixtureUserId(app, name);
    // Nina has not opened her invitation.
    if (role === "chatter" && name !== "nina") await setUserPassword(app, { userId: users[name], password: password(name) }, { source: "cli" });
  }
  // Names of both alphabets, and two people of one name: the order is the database's.
  for (const [code, displayName, role, state, login, working] of [
    ["boss", "Владелец", "owner", "working", "boss", []],
    ["lena", "Lena Lead", "team_lead", "working", "lena", ["mia", "mia2"]],
    ["anna", "Анна-Мария", "chatter", "working", "anna", ["mia"]],
    ["nina", "анна Новая", "chatter", "invited", "nina", ["mia2"]],
    ["vera", "Vera", "chatter", "working", "vera", ["ada"]],
    ["bob", "Vera", "chatter", "working", "bob", ["ada"]],
    ["gone", "Ушедший", "chatter", "left", null, ["mia"]],
    ["robot", "Robot", "agent", "working", null, []],
  ] as const) {
    const row = await insertPersonRow(app.db, {
      code, displayName, role, state, kind: code === "robot" ? "agent" : "human", leftOn: state === "left" ? "2026-11-02" : null,
      telegramUserId: code === "anna" ? 7_000_001 : null, telegramHandle: null, reportTag: null, onboarding: [], note: null, importNotes: [],
      origin: "owner", createdByUserId: null,
    });
    people[code] = row.id;
    if (login !== null) await insertPersonLogin(app.db, { personId: row.id, userId: users[login], linkedByUserId: null });
    await replacePersonWorkingPages(app.db, row.id, working.map((page) => pages[page]));
  }
  await grantTeamRole(app.db, { personId: people.lena, modelId: mia!.id, kind: "lead", grantedByUserId: users.boss });
  await grantTeamRole(app.db, { personId: people.vera, modelId: mia!.id, kind: "view", grantedByUserId: users.lena });
  await replacePersonRights(app.db, people.anna, ["submits_shift"], users.boss);

  const day = (shift: number) => moscowDayOfMs(Date.now() + shift * 24 * HOUR);
  const slot = (pageId: number | null, startMinute: number, validFrom: string | null) => insertPersonScheduleSlot(app.db, {
    personId: people.anna, pageId, startMinute, endMinute: startMinute + 480, weekdays: ["mon", "tue"], validFrom, createdByUserId: users.boss,
  });
  await slot(null, 600, null);
  await slot(null, 720, day(1));
  await slot(pages.mia, 900, day(-3));
  await writeScheduleLeave(app.db, people.anna, users.boss, { from: day(0), to: day(2) });

  await assignPageToUser(app, { userId: users.anna, pageLabel: "mia-1" }, { source: "cli" });
  await query("insert into account_links (user_id, kind, token_digest, key_prefix, expires_at, used_at) values ($1, 'invite', 'digest', 'prefix', now(), now() - interval '1 hour')", [users.anna]);
  await query(`insert into device_tokens (user_id, label, token_digest, key_prefix, expires_at, created_at, last_used_at)
    values ($1, 'Firefox', 'device', 'device', now() + interval '3 days', now() - interval '2 hours', now() - interval '40 minutes')`, [users.anna]);
  await query("insert into chatter_activity_minutes (user_id, page_id, minute, input) select $1, $2, date_trunc('minute', now()) - make_interval(mins => n), n < 30 from generate_series(28, 31) n", [users.anna, pages.mia]);
  await query("insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date) values ($1, 'closed', now() - interval '3 hours', now() - interval '1 hour', 90, 60, current_date)", [users.anna]);
}

describe("the rows of people", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await fixture();
    bench = new RowsBench(testDb.pool, WB_KINDS.filter((kind) => kind.kind === "person"));
    await bench.settle();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("learn of every change", async (context) => {
    if (!testDb) return context.skip();
    // Nina's and not Anna's yet: with it Anna's way would be over, and it no longer matters when she opened the invitation.
    await upsertPersonPayoutDetails(app.db, { personId: people.nina, details: PAYOUT, byUserId: users.boss });
    expect(await bench.touch("person")).toMatchObject({ missed: [], unseeded: [], unlisted: [], idle: [], broken: [] });
    expect(await bench.failed()).toEqual([]);
  }, TOUCH_TIMEOUT_MS);

  it("say what the old reads say, to each reader", async (context) => {
    if (!testDb) return context.skip();
    await upsertPersonPayoutDetails(app.db, { personId: people.anna, details: PAYOUT, byUserId: users.anna });
    await bench.settle();
    const boss = await reader("boss");
    for (const principal of [boss, await reader("lena"), await reader("anna"), await reader("vera"), await reader("bob"), await reader("guest"), await previewPrincipal(app, boss, users.anna)]) {
      const reports = await runRowsChecks(await rowsAskOf(app, principal, { days: 1, now: bench.now }), CHECKS);
      expect(reports.map(({ operation, unanswered, differs, errors }) => ({ operation, unanswered, differs: [...differs], errors })), principal.user.username)
        .toEqual(["accountStart", "teamPeople", "teamRoles"].map((operation) => ({ operation, unanswered: 0, differs: [], errors: [] })));
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("give each reader these fields and no others", async (context) => {
    if (!testDb) return context.skip();
    const team = [
      "code", "createdAt", "displayName", "kind", "leftOn", "logins[]", "logins[].role", "logins[].state", "logins[].userId", "logins[].username", "origin",
      ...["pageSchedules[]", "schedule"].flatMap((slot) => ["endMinute", "end", "id", "pageId", "pageLabel", "personId", "startMinute", "start", "validFrom", "validTo", "weekdays[]"].map((field) => `${slot}.${field}`)),
      "pageSchedules[]", "role", "schedule", "state", "updatedAt", "workingPages[]", ...["modelName", "modelSlug", "pageLabel", "platform"].map((field) => `workingPages[].${field}`),
    ];
    const start = [
      "current", "done", "extension", "extension.active", "extension.label", "extension.signedInAt", "firstActivity", "firstActivity.at", "firstActivity.pageLabel", "newcomer",
      "pages[]", "pages[].modelName", "pages[].pageLabel", "pages[].platform", "signedUp", "since", "steps[].done", "steps[].doneAt", "steps[].step", "stuck", "total",
    ];
    const firstWeek = ["newcomer.firstActiveAt", ...start.map((field) => `newcomer.start.${field}`)];
    const others = (rows: WireRow<"person">[]) => wirePaths(rows.filter((row) => row.x.own === undefined));
    expect(others(await rowsOf("boss"))).toEqual([...team, ...firstWeek, "logins[].seenAt"].sort());
    expect(others(await rowsOf("lena")).filter((path) => !team.includes(path))).toEqual([...firstWeek].sort());
    expect(others(await rowsOf("anna")).filter((path) => !team.includes(path))).toEqual([]);
    expect((await rowsOf("lena")).flatMap((row) => row.x.logins.map((login) => login.username)).sort()).toEqual(["anna", "lena", "nina"]);
    // A colleague's login is not told to a chatter, and `own` is in one row alone.
    for (const name of ["anna", "vera"] as const) {
      const rows = await rowsOf(name);
      expect(rows.flatMap((row) => row.x.logins.map((login) => login.username)).filter((username) => username !== "")).toEqual([name]);
      expect(rows.filter((row) => row.x.own !== undefined).map((row) => row.i)).toEqual([String(people[name])]);
    }
  });

  it("tell of a first week to whoever leads the person, and on their pages alone", async (context) => {
    if (!testDb) return context.skip();
    const weekOf = async (name: keyof typeof users, code: string) => (await rowsOf(name)).find((row) => row.x.code === code)?.x.newcomer;
    const minute = "insert into chatter_activity_minutes (user_id, page_id, minute, input) values ($1, $2, date_trunc('minute', now()) - $3::interval, true)";
    expect(await weekOf("lena", "nina")).toMatchObject({ firstActiveAt: null });
    expect([await weekOf("vera", "anna"), await weekOf("anna", "anna"), await weekOf("lena", "lena"), await weekOf("lena", "vera")]).toEqual([undefined, undefined, undefined, undefined]);

    // Nina begins on a page lena does not see: that she did is all lena is told.
    await query(minute, [users.nina, pages.ada, "2 days"]);
    await bench.settle();
    expect(await weekOf("lena", "nina")).toMatchObject({ firstActiveAt: null, elsewhere: true, start: { firstActivity: null } });
    expect(await weekOf("boss", "nina")).toMatchObject({ start: { firstActivity: { pageLabel: "ada-1" } } });
    expect((await weekOf("boss", "nina"))!.elsewhere).toBeUndefined();

    // Anna's week is over by the clock alone.
    const { now } = bench;
    bench.now = new Date(now.getTime() + 7 * 24 * HOUR);
    await bench.settle();
    expect([await weekOf("boss", "anna"), (await weekOf("boss", "nina"))?.firstActiveAt]).toEqual([undefined, expect.any(String)]);
    bench.now = now;
    await query("delete from chatter_activity_minutes where user_id = $1", [users.nina]);
    await bench.settle();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("hold no word of where a person is paid, and nothing of their contacts", async (context) => {
    if (!testDb) return context.skip();
    const { rows } = await query("select count(*)::int as n from wb_rows where kind = 'person' and concat(doc, owner_doc) ~ '55501|7000001'");
    expect(rows).toEqual([{ n: 0 }]);
    // The person's own session still reads the words, whatever the rows are at.
    await setConfigOverride(app.db, { key: "workboardRows", value: "serve", userId: null, groupId: randomUUID() });
    const server = await buildApiServer(app);
    try {
      const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "anna", password: password("anna") } });
      const cookie = String([login.headers["set-cookie"]].flat()[0]).split(";")[0]!;
      const start = await server.inject({ method: "GET", url: "/api/v1/account/start", headers: { cookie } });
      expect(start.json()).toMatchObject({ username: "anna", submitsShift: true, payoutDetails: { text: PAYOUT } });
      const team = await server.inject({ method: "GET", url: "/api/v1/team/people", headers: { cookie } });
      expect(team.json().people.map((person: { code: string }) => person.code)).toEqual(["lena", "anna", "nina"]);
    } finally {
      await server.close();
      await setConfigOverride(app.db, { key: "workboardRows", value: "off", userId: null, groupId: randomUUID() });
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("follow the pages a person works, not the ones their login was given", async (context) => {
    if (!testDb) return context.skip();
    expect(await codesOf("lena")).toEqual(["anna", "lena", "nina"]);
    expect(await codesOf("vera")).toEqual(["anna", "bob", "lena", "nina", "vera"]);
    await assignPageToUser(app, { userId: users.bob, pageLabel: "mia-1" }, { source: "cli" });
    await replacePersonWorkingPages(app.db, people.nina, [pages.ada]);
    await bench.settle();
    expect(await codesOf("lena")).toEqual(["anna", "lena"]);
    expect(await codesOf("bob")).toEqual(["bob", "nina", "vera"]);
    expect(await codesOf("boss")).toHaveLength(8);
  });

  it("know who leads by a password set by hand", async (context) => {
    if (!testDb) return context.skip();
    const leadOf = async () => (await rowsOf("anna")).find((row) => row.x.own)!.x.own!.teams.models.map((model) => model.leadName);
    const { rows: [before] } = await query("select password_hash from users where id = $1", [users.lena]);
    expect(await leadOf()).toEqual(["Lena Lead"]);
    await query("update users set password_hash = null where id = $1", [users.lena]);
    await bench.settle();
    expect(await leadOf()).toEqual([null]);
    await query("update users set password_hash = $2 where id = $1", [users.lena, (before as { password_hash: string }).password_hash]);
    await bench.settle();
    expect(await leadOf()).toEqual(["Lena Lead"]);
  });

  it("move with a login's use four times an hour, and with a minute of work once in a life", async (context) => {
    if (!testDb) return context.skip();
    const revOf = async () => (await rowsOf("boss")).find((row) => row.x.code === "anna")!;
    const before = await revOf();
    await query("update device_tokens set last_used_at = now() + interval '1 hour' where user_id = $1", [users.anna]);
    await query("insert into chatter_activity_minutes (user_id, page_id, minute, input) values ($1, $2, date_trunc('minute', now()) + interval '1 minute', true)", [users.anna, pages.mia]);
    await bench.settle();
    expect((await revOf()).r).toBe(before.r);

    bench.now = new Date((Math.floor(bench.now.getTime() / (HOUR / 4)) + 1) * (HOUR / 4));
    await bench.settle();
    const after = await revOf();
    expect(after.r).toBeGreaterThan(before.r);
    expect(Date.parse(after.x.logins[0]!.seenAt!) % (HOUR / 4)).toBe(0);

    // Nina opens her invitation and works her first minute.
    await query("update users set password_hash = 'x' where id = $1", [users.nina]);
    await query("insert into chatter_activity_minutes (user_id, page_id, minute, input) values ($1, $2, date_trunc('minute', now()), true)", [users.nina, pages.ada]);
    await bench.settle();
    const built = await inWbSnapshot(app.db, async (tx) => buildFromRows(tx, accountStartBuilder, {}, await viewerOf("nina"), bench.now));
    expect(built?.value?.start).toMatchObject({ signedUp: true, current: "install", firstActivity: { pageLabel: "ada-1" } });
  });
});
