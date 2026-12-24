
import { hash } from "argon2";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  guideKeyOf, shiftReportNotesBuilder, teamPeopleSummaryBuilder, teamPersonShiftsBuilder, teamShiftSalesBuilder, WB_MONEY_RULE_KEY, type WbBuilder, type WireRow,
} from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { principalOfLogin, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { refreshSaleHomes } from "../apps/runtime/src/services/sale-homes.ts";
import { PREVIEW_HEADER, previewPrincipal } from "../apps/runtime/src/services/workboard-preview.ts";
import type { WbKind } from "../apps/runtime/src/workboard/kind.ts";
import { dayPageKind } from "../apps/runtime/src/workboard/kinds/dayPage.ts";
import { guideKind } from "../apps/runtime/src/workboard/kinds/guide.ts";
import { ledgerPayKind } from "../apps/runtime/src/workboard/kinds/ledgerPay.ts";
import { ledgerReportKind } from "../apps/runtime/src/workboard/kinds/ledgerReport.ts";
import { pageKind } from "../apps/runtime/src/workboard/kinds/page.ts";
import { personKind } from "../apps/runtime/src/workboard/kinds/person.ts";
import { saleKind } from "../apps/runtime/src/workboard/kinds/sale.ts";
import { shiftKind } from "../apps/runtime/src/workboard/kinds/shift.ts";
import { shiftQualityKind } from "../apps/runtime/src/workboard/kinds/shiftQuality.ts";
import { workKind } from "../apps/runtime/src/workboard/kinds/work.ts";
import { buildFromRows, inWbSnapshot } from "../apps/runtime/src/workboard/rows-read.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { FakeAgencyLedger, mirrorLedger } from "./helpers/fake-agency-ledger.ts";
import { REPORTS_NOW, seedReports, type ReportsFixture } from "./helpers/reports-fixture.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { RowsBench, wirePaths } from "./helpers/workboard-rows.ts";
import { samePeopleSummary, samePersonShifts, sameShiftSales } from "./helpers/workboard-roads.ts";

// What the team reads of a week beside its shifts: how it goes against each chatter's estimate, the people of a period in a
// line each, and what stands between a day's shifts and the report it is paid by. The first has rows of its own, the rest
// are put together from the shifts' money and the mirror of the agency ledger.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const TOUCH_TIMEOUT_MS = 180_000;
const PASSWORD = "a password of the tests";
const MINUTE = 60_000;
const MONDAY = "2026-12-14";
const KINDS = [pageKind, personKind, workKind, saleKind, shiftKind, shiftQualityKind, dayPageKind, guideKind, ledgerPayKind, ledgerReportKind];

type Login = keyof ReportsFixture["users"];
const LOGINS: readonly Login[] = ["boss", "lena", "anna", "annaSecond", "bella", "cora", "vera", "dora"];

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let made: ReportsFixture;
let bench: RowsBench;
let door: Awaited<ReturnType<FakeAgencyLedger["listen"]>> = null;
const ledger = new FakeAgencyLedger();

const reader = async (login: Login): Promise<HumanAuthPrincipal> => ({ ...(await principalOfLogin(app, made.users[login]))!, authSessionId: 1 });
const readers = async () => [...await Promise.all(LOGINS.map(reader)), await previewPrincipal(app, await reader("boss"), made.users.anna)];
const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);
const benchOf = (kinds: readonly WbKind[]) => {
  const one = new RowsBench(testDb!.pool, kinds);
  one.now = REPORTS_NOW;
  return one;
};
const guidesOf = async (login: Login) => await bench.rows(await wbViewerOf(app, await reader(login)), "guide") as WireRow<"guide">[];
const built = async <Query, Answer>(builder: WbBuilder<Query, Answer>, login: Login, question: Query): Promise<Answer> => {
  const viewer = await wbViewerOf(app, await reader(login));
  return (await inWbSnapshot(app.db, (tx) => buildFromRows(tx, builder, question, viewer, bench.now)))!.value;
};

// ── The estimates of a week ──────────────────────────────────────────────────

const slot = (day: string, from: string, to: string, mills: number) => ({
  start: `${day}T${from}:00.000Z`, end: `${day}T${to}:00.000Z`, pages: ["mia-1"], expectedMinutes: 420, sample: 4, weeks: 4, coveragePercent: 80,
  rateMills: 30_000, growthRateMills: 40_000, estimateMills: mills,
});
const period = (from: string, to: string) => ({ from, to, shifts: 4, ppv: 9, ppvPerHourMills: 12_000 });
const estimate = { from: MONDAY, to: "2026-12-20", mode: "target", flexible: false, baseMills: 700_000, targetMills: 900_000, range: null, bestWeekMills: 950_000, slots: [], comparison: null };

async function guides(): Promise<void> {
  const { users, people } = made;
  const roster = (...slots: { start: string; end: string; floating?: true }[]) =>
    JSON.stringify({ version: 2, slots: slots.map((one) => ({ ...one, start: Date.parse(one.start), end: Date.parse(one.end) })) });
  const evenings = ["2026-12-18", "2026-12-19", "2026-12-20"].map((day) => ({ start: `${day}T14:00:00Z`, end: `${day}T22:00:00Z`, floating: true as const }));
  for (const [personId, monday, windows, guide] of [
    // The slot of the bench's day goes on until 16:00.
    [people.anna, MONDAY, roster(), {
      ...estimate, slots: ["2026-12-18", "2026-12-19", "2026-12-20"].map((day) => slot(day, "06:00", "16:00", 300_000)), range: { lowMills: 600_000, highMills: 1_000_000 },
      stretch: { targetMills: 1_200_000, repeatedRateMills: 40_000, rateMills: 50_000 }, leaves: [{ from: "2026-12-16", to: "2026-12-16" }],
      swaps: [{ kind: "cover", start: "2026-12-15T06:00:00.000Z", end: "2026-12-15T16:00:00.000Z", pages: ["mia-2"] }],
      comparison: {
        pages: ["mia-1"], recent: period("2026-11-30", "2026-12-13"), previous: period("2026-11-16", "2026-11-29"),
        highlight: { userId: users.anna, startedAt: "2026-12-08T07:00:00.000Z", fromMinute: 60, toMinute: 120, purchases: 3, netMills: 90_000 },
      },
    }],
    // Two evenings of three, nobody knows which.
    [people.bella, MONDAY, roster(...evenings, { start: "2026-12-17T14:00:00Z", end: "2026-12-17T22:00:00Z" }), {
      ...estimate, flexible: true,
      forecast: { shifts: 2, weeklyCounts: [2, 3, 2], availableDays: 3, minutes: 480, expectedMinutes: 420, pages: ["mia-1"], perShiftMills: 450_000, sample: 6, rateMills: 60_000, growthRateMills: null },
    }],
    // Of a shape nobody reads any more.
    [people.cora, MONDAY, "{}", { from: MONDAY }],
    [people.anna, "2026-12-07", roster(), { ...estimate, from: "2026-12-07", to: "2026-12-13", mode: "learning", targetMills: null }],
  ] as const) {
    await q("insert into workboard_weekly_guides (person_id, week_start, roster, guide) values ($1, $2, $3, $4)", [personId, monday, windows, JSON.stringify(guide)]);
  }
}

// ── The agency ledger's report days ──────────────────────────────────────────

const reportDay = (person: string, date: string, mills: number, by: "hub" | "post" = "hub") => ({
  person, report_date: date, page: "mia-1", model: "mia", draft_micros: null, diff_micros: null, report_id: null, basis: by, accrue_micros: mills * 1_000,
  posted_micros: by === "post" ? mills * 1_000 : null, posted_at: by === "post" ? `${date}T22:00:00Z` : null, post_id: by === "post" ? 700 : null,
  hub_micros: by === "hub" ? mills * 1_000 : null, hub_state: by === "hub" ? "hub_only" : null, state: by === "hub" ? "hub_only" : "posted_only",
});

const breakdown = (person: string, day: string) => ({
  id: 31, person, hub_username: person, hub_user_id: null, chatter: person, report_date: day, window_from: `${day}T14:00:00Z`, window_to: `${day}T22:00:00Z`, cut_at: `${day}T22:05:00Z`,
  version: 1, versions: 1, status: "ready", total_micros: 20_000_000, created_at: `${day}T22:06:00Z`, posted_at: null,
  pages: [{ page: "mia-1", model: "mia", amount_micros: 20_000_000, posted_micros: null, post_state: "" }],
  lines: [{
    n: 1, transaction_ref: "sale-ref-77", page: "mia-1", fan_ref: "501", fan_name: "Fan", kind: "tip", occurred_at: `${day}T18:00:00Z`, net_micros: 20_000_000,
    counted: true, added: false, what: "", flags: null, notes: null, ppv_author: "", ppv_sent_at: "",
  }],
});

/** What the ledger holds now, in the mirror and in the rows. */
async function mirrored(): Promise<void> {
  ledger.now = bench.now;
  ledger.rebuiltAt = ledger.collectedAt = new Date(bench.now.getTime() - 10 * MINUTE).toISOString();
  await mirrorLedger(app.db, ledger);
  await bench.settle();
}

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
  if (!testDb) return;
  app = createTestAppContext(testDb);
  door = await ledger.listen("ledger-key");
  Object.assign(app.config, { ledgerUrl: door?.url, ledgerPayoutsKey: "ledger-key" });
  made = await seedReports(app, testDb.pool);
  await q("update users set password_hash = $1", [await hash(PASSWORD)]);
  await q("update sale_rule_switch set screens_from = '2026-10-15'");
  await refreshSaleHomes(app.db, { from: new Date("2026-12-16T00:00:00+03:00"), to: REPORTS_NOW, now: REPORTS_NOW });
  // The ledger's code of a person is a login's name for most, and not for all.
  await q("update people set code = 'kora' where id = $1", [made.people.cora]);
  await guides();
}, INTEGRATION_TEST_TIMEOUT_MS);

afterAll(async () => {
  await door?.close();
  await testDb?.stop();
});

/** Everything the answers below are made of. */
async function settled(): Promise<void> {
  bench = benchOf(KINDS);
  ledger.people = Object.fromEntries(["anna", "bella", "kora"].map((code) => [code, { name: code, aliases: [], status: "working", balanceMicros: 0, toPayMicros: 0, oldestUnpaidDate: null, unpaidDays: [] }]));
  await mirrored();
  const counted = (await built(teamShiftSalesBuilder, "boss", { days: 1, until: "2026-12-18" }))!.shifts.filter((shift) => shift.userId === made.users.bella);
  ledger.reportDays = [
    reportDay("anna", "2026-12-18", 333_000),
    // The shifts' own sum: there is nothing to say.
    reportDay("bella", "2026-12-18", counted.reduce((sum, shift) => sum + shift.salesNetMills, 0)),
    // Worked under her other login.
    reportDay("anna", "2026-12-19", 222_000), reportDay("bella", "2026-12-19", 444_000, "post"),
    // Her shift still goes on.
    reportDay("anna", "2026-12-20", 111_000),
    reportDay("kora", "2026-12-16", 555_000),
    // No shift of hers to stand under.
    reportDay("dora", "2026-12-19", 666_000),
  ];
  await mirrored();
}

describe("the rows of a person's week", () => {
  it("learn of every change", async (context) => {
    if (!testDb) return context.skip();
    // Alone: whatever else the bench has is computed after every change.
    bench = benchOf([guideKind]);
    expect(await bench.touch("guide")).toMatchObject({ missed: [], unseeded: [], unlisted: [], idle: [], broken: [] });
    expect(await bench.failed()).toEqual([]);
  }, TOUCH_TIMEOUT_MS);

  it("are a person's own and the owner's, who alone is told of the evenings left to choose from", async (context) => {
    if (!testDb) return context.skip();
    const { people } = made;
    const [thisWeek, lastWeek] = [guideKeyOf(MONDAY, people.anna), guideKeyOf("2026-12-07", people.anna)];
    const keys = async (login: Login) => (await guidesOf(login)).map((row) => row.i).sort();
    expect(await keys("boss")).toEqual([lastWeek, thisWeek, guideKeyOf(MONDAY, people.bella)].sort());
    for (const login of ["anna", "annaSecond"] as const) expect(await keys(login)).toEqual([lastWeek, thisWeek].sort());
    expect(await keys("bella")).toEqual([guideKeyOf(MONDAY, people.bella)]);
    // One that cannot be read is no row, not an empty one.
    for (const login of ["lena", "cora", "vera", "dora"] as const) expect(await keys(login), login).toEqual([]);

    const under = (path: string, fields: string) => fields.split(" ").map((field) => `${path}${field}`);
    const own = [
      ...under("", "baseMills bestWeekMills flexible from mode range targetMills to slots[] comparison"), ...under("leaves[].", "from to"), ...under("range.", "highMills lowMills"),
      ...under("slots[].", "coveragePercent end estimateMills expectedMinutes growthRateMills pages[] rateMills sample start weeks"), ...under("stretch.", "rateMills repeatedRateMills targetMills"),
      ...under("swaps[].", "end kind pages[] start"), "comparison.pages[]", ...["recent", "previous"].flatMap((of) => under(`comparison.${of}.`, "from ppv ppvPerHourMills shifts to")),
      ...under("comparison.highlight.", "fromMinute netMills purchases startedAt toMinute userId"),
    ];
    const forecast = under("forecast.", "availableDays expectedMinutes growthRateMills minutes pages[] perShiftMills rateMills sample shifts weeklyCounts[]");
    expect(wirePaths(await guidesOf("anna"))).toEqual([...own].sort());
    expect(wirePaths(await guidesOf("boss"))).toEqual([...own, ...forecast, "floating[]", "floating[].end", "floating[].start"].sort());
    expect(wirePaths(await guidesOf("bella")).filter((path) => path.startsWith("floating"))).toEqual([]);
  });
});

describe("the week's pace and the people of a period out of the rows", () => {
  beforeAll(async () => {
    if (testDb) await settled();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("are what is counted on the spot, to each reader", async (context) => {
    if (!testDb) return context.skip();
    expect(await bench.failed()).toEqual([]);
    for (const one of await readers()) await samePeopleSummary(app, one, REPORTS_NOW);
  }, 4 * INTEGRATION_TEST_TIMEOUT_MS);

  it("make a card of each login as it is counted on the spot, for whoever leads, and leave to Hub whom the reader may not see", async (context) => {
    if (!testDb) return context.skip();
    const { users, people } = made;
    // Vera never worked and is in no team, Nora left.
    expect(await samePersonShifts(app, await reader("boss"), REPORTS_NOW, [users.anna, users.annaSecond, users.bella, users.cora, users.vera, users.nora])).toBeGreaterThan(0);
    expect(await samePersonShifts(app, await reader("lena"), REPORTS_NOW, [users.anna, users.bella, users.lena])).toBeGreaterThan(0);
    // Dora leads nobody and is given «видит команду».
    await q("insert into team_roles (person_id, model_id, kind) select $1, id, 'view' from models where slug = 'mia'", [people.dora]);
    await bench.settle();
    expect(await samePersonShifts(app, await reader("dora"), REPORTS_NOW, [users.anna, users.bella, users.dora])).toBeGreaterThan(0);
    await q("delete from team_roles where person_id = $1", [people.dora]);
    await bench.settle();
    const week = { from: MONDAY, to: "2026-12-20" };
    for (const [login, userId] of [["lena", users.cora], ["lena", users.vera], ["anna", users.bella], ["dora", users.anna], ["boss", 999_999]] as const) {
      expect(await built(teamPersonShiftsBuilder, login, { ...week, userId }), `${login} ${userId}`).toBeNull();
    }
    const card = (await built(teamPersonShiftsBuilder, "lena", { ...week, userId: users.anna }))!;
    expect(card.person).toEqual({ userId: users.anna, username: "anna", role: "chatter", state: "active", disabledAt: null, pages: ["mia-1", "mia-2"] });
    // A shift going on has its numbers up to now, and is not in the period's average.
    expect(card.shifts.map((shift) => [shift.ongoing, shift.quality.status])).toEqual(card.shifts.map((shift) => [shift.ongoing, shift.ongoing ? "live" : "stored"]));
    expect(card.shifts.some((shift) => shift.ongoing)).toBe(true);
    expect(card.quality).toMatchObject({ status: "stored", value: { shifts: card.shifts.filter((shift) => !shift.ongoing).length } });
  }, 4 * INTEGRATION_TEST_TIMEOUT_MS);

  it("say of every working chatter how the week goes, to the owner alone and of the week alone", async (context) => {
    if (!testDb) return context.skip();
    const { users } = made;
    const pace = (await built(teamShiftSalesBuilder, "boss", { days: 7 }))!.weeklyPace!;
    expect(pace).toMatchObject({ from: MONDAY, to: "2026-12-20" });
    expect(Object.fromEntries(pace.rows.map((row) => [row.code, [row.state, row.currentUntil, row.userIds]]))).toEqual({
      anna: ["behind", "2026-12-20T16:00:00.000Z", [users.anna, users.annaSecond]],
      bella: ["missed", null, [users.bella]],
      // One guide cannot be read, the other was never made.
      kora: ["pending", null, [users.cora]], dora: ["pending", null, [users.dora]],
    });
    for (const [login, query] of [["lena", { days: 7 }], ["anna", { days: 7 }], ["boss", { days: 1 }], ["boss", { days: 7, until: "2026-12-19" }], ["boss", { days: 7, pageLabel: "mia-1" }]] as const) {
      expect(await built(teamShiftSalesBuilder, login, query), `${login} ${JSON.stringify(query)}`).not.toHaveProperty("weeklyPace");
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("go on with the clock while no row changes: before a slot's end, at it, after it, and next week", async (context) => {
    if (!testDb) return context.skip();
    try {
      for (const minutes of [59, 60, 61, 14 * 60]) {
        bench.now = new Date(REPORTS_NOW.getTime() + minutes * MINUTE);
        await bench.settle();
        await sameShiftSales(app, await reader("boss"), bench.now, [{ days: 7 }]);
      }
    } finally {
      // Back to the bench's moment, for the examples below.
      bench.now = REPORTS_NOW;
      await q("update wb_kinds set rule_hash = 'another'");
      await bench.settle();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("tell a person's line once for all their logins", async (context) => {
    if (!testDb) return context.skip();
    const { users, people } = made;
    const week = { from: MONDAY, to: "2026-12-20" };
    const boss = (await built(teamPeopleSummaryBuilder, "boss", week))!;
    const anna = boss.people.find((one) => one.personId === people.anna)!;
    expect(anna).toMatchObject({ personCode: "anna", userIds: [users.anna, users.annaSecond], now: { onShiftUserId: users.anna } });
    // She did not work.
    expect(boss.people.some((one) => one.userIds.includes(users.vera))).toBe(false);
    const lena = (await built(teamPeopleSummaryBuilder, "lena", week))!;
    expect(lena.people.some((one) => one.userIds.includes(users.cora))).toBe(false);
    // A period of another page's, or one that has not begun, is not the rows' to answer.
    expect(await built(teamPeopleSummaryBuilder, "lena", { ...week, pageLabel: "ada-1" })).toBeNull();
    expect(await built(teamPeopleSummaryBuilder, "boss", { from: "2026-12-21", to: "2026-12-22" })).toBeNull();
  }, INTEGRATION_TEST_TIMEOUT_MS);
});

describe("what stands between a day's shifts and its report, out of the rows", () => {
  const said = async (login: Login, query: { days: number; until?: string; pageLabel?: string } = { days: 7 }) =>
    (await built(shiftReportNotesBuilder, login, query))?.notes.map(({ userIds, reportDate, sumOnlyMills }) => [userIds, reportDate, sumOnlyMills]) ?? null;

  it("names each report with another sum than the shifts', one's own as the owner reads it", async (context) => {
    if (!testDb || !door) return context.skip();
    const { users } = made;
    const [anna, bella, kora] = [[users.anna, users.annaSecond], [users.bella], [users.cora]];
    expect(await said("boss")).toEqual([[anna, "2026-12-19", 222_000], [bella, "2026-12-19", 444_000], [anna, "2026-12-18", 333_000], [kora, "2026-12-16", 555_000]]);
    expect(await said("boss", { days: 1, until: "2026-12-18" })).toEqual([[anna, "2026-12-18", 333_000]]);
    // Nothing of these reports is of that page.
    expect(await said("boss", { days: 7, pageLabel: "ada-1" })).toEqual([]);
    for (const login of ["anna", "annaSecond"] as const) expect(await said(login)).toEqual([[anna, "2026-12-19", 222_000], [anna, "2026-12-18", 333_000]]);
    expect(await said("bella")).toEqual([[bella, "2026-12-19", 444_000]]);
    // The ledger knows her by another word than her login's name.
    expect(await said("cora")).toEqual([[kora, "2026-12-16", 555_000]]);
    // A lead reads their own days too, and there are none; a login of nobody is the ledger's to know by its name.
    for (const login of ["lena", "dora"] as const) expect(await said(login), login).toEqual([]);
    expect(await said("vera")).toBeNull();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("leaves to the ledger a day with a breakdown, and answers the rest", async (context) => {
    if (!testDb || !door) return context.skip();
    ledger.drafts = [breakdown("bella", "2026-12-19")];
    await mirrored();
    try {
      expect([await said("boss"), await said("bella"), await said("boss", { days: 1, until: "2026-12-19" })]).toEqual([null, null, null]);
      expect(await said("boss", { days: 1, until: "2026-12-18" })).toHaveLength(1);
      expect(await said("anna")).toHaveLength(2);
    } finally {
      ledger.drafts = [];
      await mirrored();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);
});

describe("the addresses", () => {
  it("answer from the rows, and by the ledger and the plain count what the rows do not know", async (context) => {
    if (!testDb || !door) return context.skip();
    // The addresses take the clock's time, and the mirror has to follow the ledger by it.
    bench.now = new Date();
    await mirrored();
    // The rows say otherwise than the tables: whoever answers, it is the rows.
    await q("update wb_rows set doc = jsonb_set(doc, '{ruleFrom}', '\"2026-11-10\"') where kind = 'dayPage' and key = $1", [WB_MONEY_RULE_KEY]);
    const server = await buildApiServer(app);
    await server.ready();
    try {
      const cookies = new Map<string, string>();
      for (const login of ["boss", "anna"]) {
        const signedIn = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: login, password: PASSWORD } });
        cookies.set(login, String([signedIn.headers["set-cookie"]].flat()[0]).split(";")[0]!);
      }
      const get = async (login: string, path: string, headers: Record<string, string> = {}) => {
        ledger.asked = [];
        const answer = await server.inject({ method: "GET", url: `/api/v1/${path}`, headers: { cookie: cookies.get(login)!, ...headers } });
        return { status: answer.statusCode, body: answer.json(), asked: ledger.asked.length > 0 };
      };
      const notes = "shift-report-notes?days=2&until=2026-12-19";
      expect(await get("boss", notes)).toMatchObject({ status: 200, asked: false, body: { ruleFrom: "2026-11-10", notes: [{ reportDate: "2026-12-19" }, { reportDate: "2026-12-19" }, { reportDate: "2026-12-18" }] } });
      const own = await get("anna", notes);
      expect(own).toMatchObject({ status: 200, asked: false, body: { notes: [{ sumOnlyMills: 222_000 }, { sumOnlyMills: 333_000 }] } });
      expect((await get("boss", notes, { [PREVIEW_HEADER]: String(made.users.anna) })).body.notes).toEqual(own.body.notes);
      expect((await get("boss", "shift-report-notes?days=3&pageLabel=none-1")).status).toBe(404);
      // The mirror stands still: its numbers are of an hour ago, and the ledger is asked.
      await q("update wb_ledger_state set as_of = now() - interval '1 hour'");
      expect(await get("boss", notes)).toMatchObject({ status: 200, asked: true, body: { ruleFrom: "2026-10-15" } });

      const people = "team/people-summary?from=2026-12-14&to=2026-12-20";
      expect(await get("boss", people)).toMatchObject({ status: 200, body: { meta: { ruleFrom: "2026-11-10" }, people: expect.arrayContaining([expect.objectContaining({ personCode: "anna" })]) } });
      // The days before that one are not counted by the rule: the plain count's.
      expect(await get("boss", "team/people-summary?from=2026-11-10&to=2026-11-12")).toMatchObject({ status: 200, body: { meta: { ruleFrom: "2026-10-15" } } });
      expect((await get("boss", "team/people-summary?from=2026-12-14&to=2026-12-20&pageLabel=none-1")).status).toBe(404);

      const card = `team/person-shifts?userId=${made.users.anna}&to=2026-12-20&from=`;
      // The AI spend is in no row, and the owner's alone.
      expect(await get("boss", `${card}2026-12-14`)).toMatchObject({ status: 200, body: { meta: { ruleFrom: "2026-11-10" }, person: { username: "anna" }, ai: { status: "ready", microUsd: null } } });
      expect(await get("boss", "team/person-shifts?userId=999999&from=2026-12-14&to=2026-12-20")).toMatchObject({ status: 404 });
      const hers = await get("anna", `${card}2026-12-14`);
      expect(hers).toMatchObject({ status: 200, body: { person: { username: "anna" } } });
      expect(hers.body).not.toHaveProperty("ai");
    } finally {
      await server.close();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
