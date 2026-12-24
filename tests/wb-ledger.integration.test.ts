
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { insertPersonLogin, insertPersonRow, replacePersonRights, type WbLedgerFeed } from "@agency_hub_core/db";
import {
  accountPayBuilder, createLogger, teamLedgerPayoutsBuilder, teamLedgerQuestionsBuilder, teamLedgerReportsBuilder, type WbBuilder, type WbViewer, type WireRow,
} from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount, principalOfLogin, setUserPassword, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { readLedgerPayouts } from "../apps/runtime/src/services/ledger-payouts.ts";
import { readAccountPay } from "../apps/runtime/src/services/ledger-person-pay.ts";
import { readTeamLedgerQuestions } from "../apps/runtime/src/services/ledger-questions.ts";
import { readTeamLedgerReports } from "../apps/runtime/src/services/ledger-team-reports.ts";
import { PREVIEW_HEADER, previewPrincipal } from "../apps/runtime/src/services/workboard-preview.ts";
import { WB_KINDS } from "../apps/runtime/src/workboard/registry.ts";
import { buildFromRows, inWbSnapshot } from "../apps/runtime/src/workboard/rows-read.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { FakeAgencyLedger, LEDGER_SECRETS, mirrorLedger } from "./helpers/fake-agency-ledger.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";
import { sameByBoth } from "./helpers/workboard-roads.ts";
import { RowsBench, wirePaths } from "./helpers/workboard-rows.ts";

// The rows of the agency ledger's pay, shift reports and questions. The ledger here is a journal in memory that answers for
// any window as the real one does: what the rows put together from the mirror's months and days has to be what it answers
// when it is asked for the same period at once. A person's money is in nobody else's rows, and a lead sees none.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const TOUCH_TIMEOUT_MS = 180_000;
const NOW = new Date("2026-12-10T12:00:00.000Z");
const HOUR = 3_600_000;
const KINDS = ["ledgerPay", "ledgerReport", "ledgerQuestion"] as const;
const password = (name: string) => `${name}-password-for-tests`;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let bench: RowsBench;
let door: Awaited<ReturnType<FakeAgencyLedger["listen"]>> = null;
const ledger = new FakeAgencyLedger();
const users = {} as Record<"boss" | "lena" | "annushka" | "vera" | "bob" | "guest", number>;
const people = {} as Record<"boss" | "lena" | "anna" | "vera" | "bob" | "gone", number>;

const query = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);
const reader = async (name: keyof typeof users): Promise<HumanAuthPrincipal> => ({ ...(await principalOfLogin(app, users[name]))!, authSessionId: 1 });
const viewerOf = async (name: keyof typeof users): Promise<WbViewer> => wbViewerOf(app, await reader(name));
const rowsOf = async (name: keyof typeof users, ...kinds: (typeof KINDS)[number][]) => bench.rows(await viewerOf(name), ...(kinds.length === 0 ? KINDS : kinds));
const built = async <Query, Answer>(builder: WbBuilder<Query, Answer>, name: keyof typeof users, question: Query): Promise<Answer | null> => {
  const viewer = await viewerOf(name);
  return await inWbSnapshot(app.db, async (tx) => (await buildFromRows(tx, builder, question, viewer, bench.now))?.value ?? null);
};
const idsOf = async (name: keyof typeof users, kind: (typeof KINDS)[number]) => (await rowsOf(name, kind)).map((row) => row.i).sort();
const keysOf = async (kind: (typeof KINDS)[number]) =>
  (await query("select key from wb_rows where kind = $1 and not deleted order by key", [kind])).rows.map((row: { key: string }) => row.key);

/** What the ledger holds now, in the mirror and in the rows. */
async function read(now = bench.now): Promise<void> {
  ledger.now = now;
  bench.now = now;
  await mirrorLedger(app.db, ledger);
  await bench.settle();
}

type Period = { from: string; to: string };
/** The mirror's months and days put together are what the ledger says when it is asked itself, but for the moment it says it at. */
async function sameAsAsked(principal: HumanAuthPrincipal, periods: readonly Period[], now: Date): Promise<void> {
  await sameByBoth(app, {
    builder: accountPayBuilder, count: (inApp, one, asked: Period, at) => readAccountPay(inApp, one, asked, { now: at }),
    weighed: ({ pay, ...answer }) => ({ ...answer, pay: pay && { ...pay, generatedAt: null } }),
  }, principal, periods, now);
  if (principal.user.role !== "owner" || principal.previewOwnerId !== undefined) return;
  await sameByBoth(app, {
    builder: teamLedgerPayoutsBuilder, count: (inApp, _one, asked: Period, at) => readLedgerPayouts(inApp, asked, { now: at }), weighed: (answer) => ({ ...answer, generatedAt: null }),
  }, principal, periods, now);
  await sameByBoth(app, { builder: teamLedgerReportsBuilder, count: (inApp, _one, asked: Period, at) => readTeamLedgerReports(inApp, asked, { now: at }) }, principal, periods, now);
  await sameByBoth(app, { builder: teamLedgerQuestionsBuilder, count: (inApp, _one, _asked: Record<never, never>, at) => readTeamLedgerQuestions(inApp, { now: at }) }, principal, [{}], now);
}

/** The bench tries the first rows of a table: the bodies of these feeds are written first. */
async function placed(...feeds: WbLedgerFeed[]): Promise<void> {
  await query("truncate wb_ledger_raw");
  for (const feed of feeds.reverse()) await mirrorLedger(app.db, ledger, { first: (body) => body.feed === feed });
  await bench.settle();
}

function journal(): void {
  ledger.rebuiltAt = new Date(NOW.getTime() - HOUR / 2).toISOString();
  ledger.collectedAt = new Date(NOW.getTime() - HOUR).toISOString();
  ledger.termsHubFrom = "2026-11-16";
  ledger.people = {
    anna: {
      name: "Anna", aliases: ["Annushka"], status: "working", balanceMicros: 61_234_999, openDeductionsMicros: 5_000_000, toPayMicros: 56_230_000, oldestUnpaidDate: "2026-11-30",
      unpaidDays: [{ date: "2026-11-30", kind: "day", model: "mia", unpaidMicros: 7_004_999 }, { date: "2026-12-02", kind: "adjustment", unpaidMicros: 5_000_000 }],
      unentered: { days: 1, shareMicros: 3_335_000, unknown: 0 },
      pendingChanges: [{ id: 9, date: "2026-11-12", model: "mia", postedMicros: 12_000_000, newMicros: 13_005_001, reasonText: "a sale moved" }],
    },
    bob: { name: "Боб", aliases: [], status: "working", hubUserId: users.bob, balanceMicros: -2_000_000, toPayMicros: null, oldestUnpaidDate: null, unpaidDays: null },
    gone: { name: "Gone", aliases: [], status: "left", balanceMicros: 0, toPayMicros: 0, oldestUnpaidDate: null, unpaidDays: [] },
    // Hub's registry has never heard of this one.
    old: { name: "Old", aliases: ["Older"], status: "left", balanceMicros: 1_004_999, toPayMicros: 1_000_000, oldestUnpaidDate: "2026-10-02", unpaidDays: [] },
  };
  // Shares of a cent on every day, two models on one date, a night that began on the last day of a month.
  ledger.days = [
    { person: "anna", date: "2026-10-12", model: "mia", amount: 9_004_999, paid: 9_004_999, source: "sheet" },
    { person: "anna", date: "2026-10-31", model: "mia", amount: 3_333_333, paid: 3_333_333, source: "sheet" },
    { person: "anna", date: "2026-11-12", model: "ada", amount: 1_005_001, paid: 1_005_001 },
    { person: "anna", date: "2026-11-12", model: "mia", amount: 12_000_000, paid: 12_000_000 },
    { person: "anna", date: "2026-11-30", model: "mia", amount: 7_004_999, pots: [{ code: "night", distributions: 2, amount: 1_002_500 }] },
    { person: "anna", date: "2026-12-01", model: "ada", amount: 5_005_001 },
    { person: "anna", date: "2026-12-01", model: "mia", amount: 10_004_999, pots: [{ code: "night", distributions: 1, amount: 2_002_501 }, { code: "day", distributions: 1, amount: 4_999 }] },
    { person: "anna", date: "2026-12-09", model: "mia", amount: 0 },
    { person: "bob", date: "2026-11-05", model: "ada", amount: 4_444_444, paid: 4_444_444 },
    { person: "bob", date: "2026-12-08", model: "ada", amount: 8_888_888 },
  ];
  ledger.payouts = [
    { person: "anna", date: "2026-10-20", document: 401, amount: 9_000_001 }, { person: "anna", date: "2026-11-20", document: 412, amount: 16_343_334 },
    { person: "bob", date: "2026-11-20", document: 413, amount: 4_444_444 }, { person: "anna", date: "2026-12-05", document: 420, amount: 1_004_999 },
  ];
  // One of October is still open; two of one report's day; a return not paid out yet.
  ledger.deductions = [
    { person: "anna", eventId: 1, entry: 11, kind: "deduct", date: "2026-10-14", reportDate: "2026-10-12", amount: -5_000_000, unpaid: -5_000_000, waived: 1_000_000, fanName: "" },
    { person: "anna", eventId: 2, entry: 12, kind: "deduct", date: "2026-11-15", reportDate: "2026-11-12", amount: -2_004_999, unpaid: 0, fanName: "Fan Two" },
    { person: "anna", eventId: 3, entry: 13, kind: "deduct", date: "2026-11-16", reportDate: "2026-11-12", amount: -1_000_000, unpaid: -400_000, fanName: "Fan Three" },
    { person: "anna", eventId: 2, entry: 14, kind: "restore", date: "2026-12-03", reportDate: "2026-11-12", amount: 2_004_999, unpaid: 2_004_999, fanName: "Fan Two" },
  ];
  const line = {
    n: 1, transaction_ref: "sale-ref-77", page: "mia-1", fan_ref: "501", fan_name: "Fan", kind: "tip", occurred_at: "2026-12-09T18:00:00Z", net_micros: 20_005_000,
    counted: true, added: false, what: "", flags: null, notes: ["a note"], ppv_author: "", ppv_sent_at: "",
  };
  const draft = (id: number, person: string | null, username: string, login: number | null, day: string, version = 1) => ({
    id, person, hub_username: username, hub_user_id: login, chatter: username, report_date: day, window_from: `${day}T09:00:00Z`, window_to: `${day}T17:00:00Z`, cut_at: `${day}T17:05:00Z`,
    version, versions: 2, status: "ready", total_micros: 20_005_000, created_at: `${day}T17:06:00Z`, posted_at: null,
    pages: [{ page: "mia-1", model: "mia", amount_micros: 20_005_000, posted_micros: null, post_state: "" }], lines: [line],
  });
  // Anna's login is named on one day alone; on the others the ledger knows her by its own code.
  ledger.drafts = [
    draft(31, "anna", "annushka", users.annushka, "2026-12-09"), draft(32, "anna", "annushka", users.annushka, "2026-12-09", 2), draft(33, "bob", "bob", null, "2026-12-08"),
    draft(34, null, "stranger", null, "2026-12-07"), draft(35, "anna", "annushka", users.annushka, "2026-10-12"),
  ];
  const day = (person: string, date: string, page: string, posted: number | null, drafted: number | null, report: number | null, extra: Record<string, unknown> = {}) => ({
    person, report_date: date, page, model: page.slice(0, 3), posted_micros: posted, draft_micros: drafted, diff_micros: null, state: posted === null ? "draft_only" : "posted_changed",
    posted_at: posted === null ? null : `${date}T18:00:00Z`, report_id: report, post_id: posted === null ? null : 700, accrue_micros: posted, ...extra,
  });
  ledger.reportDays = [
    day("anna", "2026-12-09", "mia-1", 21_000_000, 20_005_000, 31, { hub_micros: 21_000_000, hub_state: "equal", basis: "hub" }), day("anna", "2026-12-09", "ada-1", 1_000_000, null, null),
    day("anna", "2026-11-20", "mia-1", 5_550_000, null, null), day("bob", "2026-12-08", "ada-1", null, 20_005_000, 33), day("gone", "2026-11-03", "ada-1", 900_000, null, null),
    day("old", "2026-11-03", "mia-1", 800_000, null, null),
  ];
  const post = (id: number, person: string | null, date: string | null, posted: string, flags: string[], extra: Record<string, unknown> = {}) => ({
    id, peer: "-1001234567", topic: 5, msg_id: id, posted_at: posted, sender: "Sender", tag: "#mia", person, model: "mia", report_date: date, total_micros: 5_550_000, pages_micros: 5_000_000, flags,
    pages: [{ name: "mia", page_label: null, page: "mia-1", in_shift: true, amount_micros: 5_000_000 }], ...extra,
  });
  ledger.posts = [
    post(701, "anna", "2026-11-20", "2026-11-20T18:00:00Z", ["sum_mismatch"], { accrues: true }), post(702, null, null, "2026-12-06T08:00:00Z", ["unknown_author"]),
    post(703, "anna", "2026-12-04", "2026-12-04T18:00:00Z", ["unknown_page"]), post(704, "bob", "2026-12-08", "2026-12-08T18:00:00Z", ["no_date"], { current: false }),
  ];
  ledger.questions = [
    { id: 5, page_label: "mia-1", fan_ref: 501, fan_name: "Fan", net_micros: 7_005_000, occurred_at: "2026-12-08T10:00:00Z", question: " whose? ", asked_of: "owner", who: "Anna", asked_at: "2026-12-09T10:00:00Z", source_link: "https://t.me/c/1/2" },
    { id: "4", question: "between them", askedOf: "chatters", createdAt: "2026-12-08T10:00:00Z", source_link: "javascript:1" },
  ];
}

async function fixture(): Promise<void> {
  for (const [name, role] of [["boss", "owner"], ["lena", "team_lead"], ["annushka", "chatter"], ["vera", "chatter"], ["bob", "chatter"], ["guest", "chatter"]] as const) {
    await createUserAccount(app, { username: name, role, ...(role === "chatter" ? {} : { password: password(name) }) }, { source: "cli" });
    users[name] = await fixtureUserId(app, name);
    if (role === "chatter") await setUserPassword(app, { userId: users[name], password: password(name) }, { source: "cli" });
  }
  // Vera is let to see her pay, and the ledger has no payout tab of hers; Bob is not let.
  for (const [code, login, role, rights] of [
    ["gone", null, "chatter", []], ["anna", "annushka", "chatter", ["sees_own_pay"]], ["vera", "vera", "chatter", ["sees_own_pay"]], ["bob", "bob", "chatter", []], ["lena", "lena", "team_lead", []], ["boss", "boss", "owner", []],
  ] as const) {
    const row = await insertPersonRow(app.db, {
      code, displayName: code, role, state: login === null ? "left" : "working", kind: "human", leftOn: login === null ? "2026-11-04" : null, telegramUserId: null, telegramHandle: null, reportTag: null, onboarding: [], note: null, importNotes: [],
      origin: "owner", createdByUserId: null,
    });
    people[code] = row.id;
    if (login === null) continue;
    await insertPersonLogin(app.db, { personId: row.id, userId: users[login], linkedByUserId: null });
    await replacePersonRights(app.db, row.id, [...rights], users.boss);
  }
  journal();
}

describe("the rows of the agency ledger", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    door = await ledger.listen("ledger-key");
    Object.assign(app.config, { ledgerUrl: door?.url, ledgerPayoutsKey: "ledger-key" });
    await fixture();
    bench = new RowsBench(testDb.pool, WB_KINDS.filter((kind) => (KINDS as readonly string[]).includes(kind.kind)));
    await read(NOW);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await door?.close();
    await testDb?.stop();
  });

  const right = { missed: [], unseeded: [], unlisted: [], idle: [], broken: [] };
  it.each([
    // A person's page put under «payouts» is no month, and the mirror never writes one; a person's code never changes.
    { kind: "ledgerPay", feeds: ["payouts", "person"], but: { broken: ["wb_ledger_raw.feed"], idle: ["people"] } },
    // The bench writes an «x» after the scope, and that is no day; a report moved to another day is a scenario below.
    { kind: "ledgerReport", feeds: ["reports", "report_days", "report_posts"], but: { missed: ["wb_ledger_raw.scope"] } },
    { kind: "ledgerQuestion", feeds: ["questions"], but: {} },
  ] as const)("$kind learns of every change", async ({ kind, feeds, but }) => {
    if (!testDb) return;
    await placed(...feeds);
    expect(await bench.touch(kind)).toMatchObject({ ...right, ...but });
    expect(await bench.failed()).toEqual([]);
  }, TOUCH_TIMEOUT_MS);

  it("say what the ledger says when it is asked, to each reader", async (context) => {
    if (!testDb || !door) return context.skip();
    await read(NOW);
    const boss = await reader("boss");
    const readers = [boss, await reader("lena"), await reader("annushka"), await reader("vera"), await reader("bob"), await reader("guest"), await previewPrincipal(app, boss, users.annushka)];
    for (const principal of readers) {
      await sameAsAsked(principal, [
        { from: "2026-12-10", to: "2026-12-10" }, { from: "2026-12-09", to: "2026-12-09" }, { from: "2026-12-04", to: "2026-12-10" }, { from: "2026-11-27", to: "2026-12-03" },
        { from: "2026-10-12", to: "2026-12-10" },
      ], NOW);
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("give each reader these fields and no others", async (context) => {
    if (!testDb) return context.skip();
    await read(NOW);
    const under = (path: string, fields: string) => fields.split(" ").map((field) => `${path}.${field}`);
    const paths = async (name: keyof typeof users, kind: (typeof KINDS)[number]) => wirePaths(await rowsOf(name, kind));
    const mirrored = ["mirrored.from", "mirrored.to"];
    const line = "added counted fanName fanRef flags[] kind n netMills notes[] occurredAt pageLabel ppvAuthor ppvSentAt what";

    // Whoever leads a team is told of no accrual and of no report of the ledger's.
    expect(await paths("lena", "ledgerPay")).toEqual(mirrored);
    expect(await rowsOf("lena", "ledgerReport", "ledgerQuestion")).toEqual([]);
    for (const name of ["annushka", "vera", "bob", "guest"] as const) expect(await rowsOf(name, "ledgerQuestion")).toEqual([]);

    // A person reads their own rows alone, and pay only when they are let to.
    expect(await idsOf("annushka", "ledgerPay")).toEqual([...["2026-10", "2026-11", "2026-12"].map((month) => `${people.anna}/${month}`), "mirrored"]);
    expect(await idsOf("vera", "ledgerPay")).toEqual([...["2026-10", "2026-11", "2026-12"].map((month) => `${people.vera}/${month}`), "mirrored"]);
    for (const name of ["bob", "guest"] as const) expect(await idsOf(name, "ledgerPay")).toEqual(["mirrored"]);
    expect(await idsOf("annushka", "ledgerReport")).toEqual(["2026-10-12", "2026-11-20", "2026-12-09"].map((day) => `${day}:${people.anna}`));
    expect(await idsOf("bob", "ledgerReport")).toEqual([`2026-12-08:${people.bob}`]);
    expect(await idsOf("vera", "ledgerReport")).toEqual([]);

    expect(await paths("annushka", "ledgerPay")).toEqual([
      ...mirrored, "own.now", ...under("own.days[]", "amountMicros date paidMicros unpaidMicros"), ...under("own.payouts[]", "amountMicros date"),
      "own.potPay[]", ...under("own.potPay[]", "amountMicros code date distributions"), ...under("own.now", "balanceMicros debtsRebuiltAt oldestUnpaidDate reportsFrom"),
      ...under("own.now.lastPayout", "amountMicros date"), ...under("own.now.deductions[]", "amountMicros date eventId fanName kind open reportDate state waivedMicros"),
    ].sort());
    expect(await paths("vera", "ledgerPay")).toEqual([...mirrored, "own"]);
    expect(await paths("annushka", "ledgerReport")).toEqual([
      "payBaseMills", ...under("own[]", "cutAt draftTotalMills id lines[] postedAt reportDate savedAt source status totalMills version versions windowFrom windowTo"),
      ...under("own[].lines[]", line), ...under("own[].pages[]", "amountMills draftMills pageLabel postState postedMills"),
    ].sort());

    expect(await paths("boss", "ledgerPay")).toEqual([
      ...mirrored, "everyone.now", ...under("everyone.people[]", "payouts[] slug"), ...under("everyone.people[].days[]", "amountMicros date model source worked"),
      ...under("everyone.people[].payouts[]", "amountMicros date"),
      ...under("everyone.now", "accrualFrom basisHubFrom debtsRebuiltAt factsFrom reportsFrom sheetsCollectedAt termsHubFrom"),
      ...under("everyone.now.people[]", "aliases[] balanceMills hubUser name oldestUnpaidDate openDeductionsMills pendingChanges[] slug status toPayMills unpaidDays[]"),
      ...under("everyone.now.people[].hubUser", "userId username"), ...under("everyone.now.people[].pendingChanges[]", "day id model newMills postedMills reason"),
      ...under("everyone.now.people[].unentered", "days shareMills unknown"), ...under("everyone.now.people[].unpaidDays[]", "date kind model unpaidMills"),
    ].sort());
    // Only a day whose own draft names the login says who it was: the reader puts the days together.
    expect(await paths("boss", "ledgerReport")).toEqual([
      "everyone.logins[]", ...under("everyone.logins[]", "slug"), ...under("everyone.logins[].hubUser", "userId username"), "everyone.posts[]", "everyone.reports[]",
      ...under("everyone.reports[]", "draft draftMills hubMills key named pages[] postIds[] postedAt postedMills reportDate"),
      ...under("everyone.reports[].person", "hubUser name slug"), ...under("everyone.reports[].person.hubUser", "userId username"),
      ...under("everyone.reports[].pages[]", "basis diffMills draftMills hubMills hubState model pageLabel postedAt postedMills state"),
      ...under("everyone.reports[].draft", "cutAt id reportDate savedAt status totalMills version versions windowFrom windowTo"),
      ...under("everyone.reports[].draft.lines[]", line), ...under("everyone.reports[].draft.pages[]", "amountMills pageLabel"),
      ...under("everyone.posts[].person", "hubUser name slug"), ...under("everyone.posts[]", "accrues blocking flags[] id link model pagesMills postedAt reportDate sender tag totalMills"),
      ...under("everyone.posts[].pages[]", "amountMills inShift name pageLabel"),
    ].sort());
    expect(await paths("boss", "ledgerQuestion")).toEqual(["owner", "chatters"].flatMap((of) =>
      under(`questions.${of}[]`, "askedAt fanName fanRef id netMills note occurredAt pageLabel question sourceLink transactionRef who")).sort());
  });

  it("hold no terms of pay, no memo and no name of a sale", async (context) => {
    if (!testDb) return context.skip();
    const marks = [String(LEDGER_SECRETS.rate), String(LEDGER_SECRETS.shiftFixMicros), String(LEDGER_SECRETS.revenueMicros), "memo of the owner", "sale-ref-77", "settledBy", "paidBy"];
    const { rows } = await query("select key from wb_rows where kind like 'ledger%' and concat(doc, owner_doc) ~ $1", [marks.join("|")]);
    expect(rows).toEqual([]);
    const { rows: raw } = await query("select count(*)::int as n from wb_ledger_raw where body::text ~ $1", [marks.join("|")]);
    expect((raw as { n: number }[])[0]!.n).toBeGreaterThan(0);
  });

  it("follow a payout, a report and a right the moment they move", async (context) => {
    if (!testDb) return context.skip();
    await read(NOW);
    const revs = async () => new Map((await rowsOf("boss", "ledgerPay")).map((row) => [row.i, row.r]));
    const before = await revs();
    // The debts were rebuilt and nothing else: the past months are not written again.
    ledger.rebuiltAt = new Date(NOW.getTime() - HOUR / 4).toISOString();
    await read();
    const rebuilt = await revs();
    expect([...rebuilt].filter(([key, rev]) => before.get(key) !== rev).map(([key]) => key)).toEqual(["2026-12"]);

    const paidOf = async (from: string, to: string) => {
      const [everyone, own] = [await built(teamLedgerPayoutsBuilder, "boss", { from, to }), await built(accountPayBuilder, "annushka", { from, to })];
      return [everyone!.people.find((one) => one.slug === "anna")!.paidMills, own!.pay!.paidMills];
    };
    expect(await paidOf("2026-11-01", "2026-11-30")).toEqual([16_340, 16_340]);
    const moved = ledger.payouts.find((one) => one.document === 412)!;
    moved.date = "2026-12-01";
    await read();
    expect(await paidOf("2026-11-01", "2026-11-30")).toEqual([0, 0]);
    // Two payouts of a period are added up before the cent for the owner, and each to its cent for the person, as their rows show them.
    expect(await paidOf("2026-12-01", "2026-12-31")).toEqual([17_350, 17_340]);
    moved.date = "2026-11-20";

    const report = ledger.drafts.find((one) => one.id === 33)!;
    const [day, other] = [report.report_date, "2026-12-02"];
    const of = ledger.reportDays.find((one) => one.report_id === 33)!;
    report.report_date = other;
    of.report_date = other;
    await read();
    expect(await idsOf("bob", "ledgerReport")).toEqual([`${other}:${people.bob}`]);
    report.report_date = day;
    of.report_date = day;

    await replacePersonRights(app.db, people.anna, [], users.boss);
    await read();
    expect(await idsOf("annushka", "ledgerPay")).toEqual(["mirrored"]);
    expect(await built(accountPayBuilder, "annushka", { from: "2026-12-01", to: "2026-12-10" })).toMatchObject({ enabled: false, pay: null });
    await replacePersonRights(app.db, people.anna, ["sees_own_pay"], users.boss);
    await read();
    expect(await idsOf("annushka", "ledgerPay")).toHaveLength(4);
    expect(await bench.stale("ledgerPay")).toEqual([]);
    expect(await bench.stale("ledgerReport")).toEqual([]);
  });

  it("turn a month: nothing is answered by the old one, and what is true now moves to the new one", async (context) => {
    if (!testDb || !door) return context.skip();
    await read(NOW);
    const ask = { from: "2026-12-20", to: "2027-01-03" };
    const january = new Date("2027-01-01T05:00:00.000Z");
    // The mirror has not been read since: the first days of the year are in no row.
    bench.now = january;
    await bench.settle();
    expect(await built(teamLedgerPayoutsBuilder, "boss", ask)).toBeNull();
    expect(await built(accountPayBuilder, "annushka", ask)).toBeNull();
    await read(january);
    const now = (await rowsOf("boss", "ledgerPay") as WireRow<"ledgerPay">[]).flatMap((row) => (row.x.everyone?.now ? [row.i] : []));
    expect(now).toEqual(["2027-01"]);
    expect(await keysOf("ledgerPay")).toContain(`${people.anna}/2027-01`);
    for (const name of ["boss", "annushka"] as const) {
      await sameAsAsked(await reader(name), [{ from: "2027-01-01", to: "2027-01-01" }, { from: "2026-12-26", to: "2027-01-01" }, { from: "2026-11-24", to: "2027-01-01" }], january);
    }
    await read(NOW);
    expect(await bench.stale("ledgerPay")).toEqual([]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("say nothing in place of what Hub cannot read or add up", async (context) => {
    if (!testDb || !door) return context.skip();
    await read(NOW);
    const spoil = (feed: WbLedgerFeed, scope: string, path: string, value: string) =>
      query("update wb_ledger_raw set body = jsonb_set(body, $3::text[], $4::jsonb), body_hash = '\\x00' where feed = $1 and scope = $2", [feed, scope, path, value]);
    // A sum that became a text, and a day that no longer adds up to the month's sum.
    await spoil("payouts", "2026-12", "{people,0,balanceMicros}", '"43210987"');
    await spoil("payouts", "2026-11", "{people,0,accruedMicros}", "43210987");
    await spoil("person", "anna/2026-10", "{payouts,0,amountMicros}", '"43210987"');
    await spoil("reports", "2026-12-09", "{reports,0,total_micros}", '"43210987"');
    await spoil("questions", "", "{questions,0,net_micros}", '"43210987"');
    await bench.settle();
    expect(await bench.failed()).toEqual([]);
    const silent = async (name: "boss" | "annushka") => (await rowsOf(name)).flatMap((row) => (JSON.stringify(row.x) === "{}" ? [row.i] : [])).sort();
    expect(await silent("boss")).toEqual(["2026-10", "2026-11", "2026-12", "2026-12-09", "open"]);
    expect(await silent("annushka")).toEqual([`${people.anna}/2026-10`, `${people.anna}/2026-12`, `2026-12-09:${people.anna}`].sort());
    expect(await built(accountPayBuilder, "annushka", { from: "2026-12-01", to: "2026-12-10" })).toBeNull();
    await placed("payouts");
  });

  it("answer the addresses while the mirror follows the ledger, and leave them to the ledger otherwise", async (context) => {
    if (!testDb || !door) return context.skip();
    const lines: string[] = [];
    app.logger = createLogger("trace", { write: (line: string) => void lines.push(line) });
    // The addresses take the time of the clock: the last days are of today.
    const today = new Date();
    const back = (days: number) => new Date(today.getTime() - days * 24 * HOUR).toISOString().slice(0, 10);
    ledger.accrualFrom = `${back(62).slice(0, 7)}-01`;
    ledger.rebuiltAt = today.toISOString();
    ledger.days.push({ person: "anna", date: back(1), model: "mia", amount: 7_004_999 }, { person: "anna", date: back(9), model: "ada", amount: 3_004_999, paid: 3_004_999 }, { person: "bob", date: back(3), model: "mia", amount: 1_000_000 });
    ledger.payouts.push({ person: "anna", date: back(5), document: 430, amount: 3_004_999 });
    await read(today);
    const server = await buildApiServer(app);
    try {
      const cookies = new Map<string, string>();
      for (const name of ["boss", "annushka"]) {
        const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: name, password: password(name) } });
        cookies.set(name, String([login.headers["set-cookie"]].flat()[0]).split(";")[0]!);
      }
      const get = async (name: string, path: string, headers: Record<string, string> = {}) => {
        ledger.asked = [];
        const answer = await server.inject({ method: "GET", url: `/api/v1/${path}`, headers: { cookie: cookies.get(name)!, ...headers } });
        return { status: answer.statusCode, body: answer.body, asked: ledger.asked };
      };
      /** The moments of the answers are of the answers. */
      const said = (body: string) => JSON.parse(body.replace(/"(serverNow|generatedAt)":"[^"]*"/g, '"$1":""')) as unknown;
      const week = `from=${back(6)}&to=${back(0)}`;
      const eyes = { [PREVIEW_HEADER]: String(users.annushka) };
      const asks: [string, string, Record<string, string>][] = [
        ["boss", `team/ledger-payouts?${week}`, {}], ["boss", `team/ledger-reports?from=${back(61)}&to=${back(0)}`, {}], ["boss", "team/ledger-questions", {}],
        ["annushka", `account/pay?${week}`, {}], ["boss", `account/pay?${week}`, eyes],
      ];
      const everyone = async () => {
        const answers = [];
        for (const ask of asks) answers.push(await get(...ask));
        return answers;
      };
      await read(new Date());
      const rows = await everyone();
      expect(rows.map((one) => [one.status, one.asked])).toEqual(asks.map(() => [200, []]));
      expect(JSON.parse(rows[3]!.body)).toMatchObject({ enabled: true, pay: { days: [{ amountMills: 7_000 }], paidMills: 3_000 } });

      // An earlier day than the mirror's, or a wrong period: as before.
      const early = await get("boss", `team/ledger-payouts?from=1999-01-01&to=1999-01-07`);
      expect([early.status, early.asked]).toEqual([200, ["/v1/payouts"]]);
      expect((await get("boss", `team/ledger-payouts?from=${back(0)}&to=${back(6)}`)).status).toBe(400);

      // The mirror has stood for two minutes: the ledger is asked, and answers the same.
      await query("update wb_ledger_state set as_of = now() - interval '2 minutes'");
      const late = await everyone();
      expect(late.map((one) => [one.status, one.asked.length > 0])).toEqual(asks.map(() => [200, true]));
      expect(late.map((one) => said(one.body))).toEqual(rows.map((one) => said(one.body)));

      // And it is silent, or answers what Hub does not know: a 503, and the sum in it goes no further.
      ledger.down = true;
      expect((await everyone()).map((one) => [one.status, one.body.includes("43210")])).toEqual(asks.map(() => [503, false]));
      ledger.down = false;
      Object.assign(ledger.people.anna!, { balanceMicros: "43210987" });
      await read(new Date());
      for (const ask of [asks[0]!, asks[3]!, asks[4]!]) {
        const answer = await get(...ask);
        expect([answer.status, answer.asked.length, answer.body.includes("43210")]).toEqual([503, 1, false]);
      }
      expect(lines.filter((line) => line.includes("unexpected answer"))).toHaveLength(3);
      expect(lines.filter((line) => line.includes("43210"))).toEqual([]);
    } finally {
      ledger.down = false;
      await server.close();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
