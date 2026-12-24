import { randomUUID } from "node:crypto";

import { hash } from "argon2";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { setConfigOverride, setSaleRuleSwitch } from "@agency_hub_core/db";
import { accountCurrentShiftBuilder, accountShiftJournalBuilder, workKeyOf, type WbBuilder } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { principalOfLogin, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { refreshSaleHomes } from "../apps/runtime/src/services/sale-homes.ts";
import { rowsAskOf, runRowsChecks } from "../apps/runtime/src/services/workboard-compare/rows.ts";
import { accountCurrentShiftCheck } from "../apps/runtime/src/services/workboard-compare/rows/accountCurrentShift.ts";
import { accountShiftJournalCheck } from "../apps/runtime/src/services/workboard-compare/rows/accountShiftJournal.ts";
import { PREVIEW_HEADER, previewPrincipal } from "../apps/runtime/src/services/workboard-preview.ts";
import { WB_KINDS } from "../apps/runtime/src/workboard/registry.ts";
import { buildFromRows, inWbSnapshot } from "../apps/runtime/src/workboard/rows-read.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { FakeAgencyLedger, mirrorLedger } from "./helpers/fake-agency-ledger.ts";
import { REPORTS_NOW, seedReports, type ReportsFixture } from "./helpers/reports-fixture.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { RowsBench } from "./helpers/workboard-rows.ts";

// «Мои смены» and the shift going on, put together of the rows a tab holds: the work, the sales' homes, what was written,
// the reports of Hub and of the agency ledger, the estimate of the week. As the old reads put them together, to the mill.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const PASSWORD = "a password of the tests";
const KINDS = ["page", "person", "work", "sale", "report", "shift", "dayPage", "guide", "ledgerPay", "ledgerReport"];
const CHECKS = [accountShiftJournalCheck, accountCurrentShiftCheck];
const RULE = { screensFrom: "2026-11-09", setBy: "tests", at: REPORTS_NOW };
const MONDAY = "2026-12-14";

type Login = keyof ReportsFixture["users"];

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let bench: RowsBench;
let made: ReportsFixture;
let door: Awaited<ReturnType<FakeAgencyLedger["listen"]>> = null;
const ledger = new FakeAgencyLedger();

const query = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);
const reader = async (login: Login): Promise<HumanAuthPrincipal> => ({ ...(await principalOfLogin(app, made.users[login]))!, authSessionId: 1 });
async function built<Query, Answer>(builder: WbBuilder<Query, Answer>, principal: HumanAuthPrincipal, question: Query): Promise<Answer | null> {
  const viewer = await wbViewerOf(app, principal);
  return inWbSnapshot(app.db, async (tx) => (await buildFromRows(tx, builder, question, viewer, bench.now))?.value ?? null);
}
const journalOf = async (login: Login, days = 7) => (await built(accountShiftJournalBuilder, await reader(login), { days }))!;

/** A week's estimate of the simplest kind, told from another's by its target. */
const guideOf = (targetMills: number, from = MONDAY) => ({
  from, to: "2026-12-20", mode: "target", flexible: false, baseMills: targetMills - 1_000, targetMills, range: null, bestWeekMills: null, slots: [], comparison: null,
});

function journal(): void {
  const { users } = made;
  const line = (page: string) => ({
    n: 1, transaction_ref: "sale-ref-77", page, fan_ref: "7001", fan_name: "Fan", kind: "tip", occurred_at: "2026-12-18T09:00:00Z", net_micros: 36_000_000,
    counted: true, added: false, what: "", flags: null, notes: [], ppv_author: "", ppv_sent_at: "",
  });
  const draft = (id: number, person: string, login: number, from: string, until: string, micros: number, status = "draft") => ({
    id, person, hub_username: person, hub_user_id: login, chatter: person, report_date: from.slice(0, 10), window_from: from, window_to: until, cut_at: until, version: 1, versions: 1, status, total_micros: micros,
    created_at: until, posted_at: null, pages: [{ page: "mia-1", model: "mia", amount_micros: micros, posted_micros: null, post_state: "" }], lines: [line("mia-1")],
  });
  const posted = (person: string, date: string, page: string, micros: number, report: number | null, drafted: number | null) => ({
    person, report_date: date, page, model: page.slice(0, 3), posted_micros: micros, draft_micros: drafted, diff_micros: null, state: micros === drafted ? "posted_equal" : "posted_changed",
    posted_at: `${date}T22:00:00Z`, report_id: report, post_id: 700, accrue_micros: micros,
  });
  ledger.accrualFrom = "2026-10-01";
  ledger.reportsFrom = "2026-11-09";
  ledger.rebuiltAt = REPORTS_NOW.toISOString();
  ledger.people = Object.fromEntries(["anna", "bella", "cora"].map((code) => [code, { name: code, aliases: [], status: "working", balanceMicros: 0, toPayMicros: 0, oldestUnpaidDate: null, unpaidDays: [] }]));
  ledger.drafts = [
    // Posted with another sum; not posted; one whose shift Hub never saw.
    draft(31, "anna", users.anna, "2026-12-18T07:00:00Z", "2026-12-18T14:00:00Z", 36_000_000, "posted"),
    draft(32, "anna", users.anna, "2026-12-14T07:00:00Z", "2026-12-14T14:00:00Z", 12_000_000),
    draft(33, "anna", users.anna, "2026-12-15T07:00:00Z", "2026-12-15T14:00:00Z", 9_005_000, "posted"),
    // A night, dated by the day it began.
    draft(34, "bella", users.bella, "2026-12-18T14:30:00Z", "2026-12-18T22:00:00Z", 148_000_000, "posted"),
  ];
  ledger.reportDays = [
    posted("anna", "2026-12-18", "mia-1", 35_000_000, 31, 36_000_000), posted("anna", "2026-12-15", "mia-1", 9_005_000, 33, 9_005_000),
    posted("bella", "2026-12-18", "mia-1", 148_000_000, 34, 148_000_000),
    // Written by hand: one of the shift under Anna's other login, two in the week before.
    posted("cora", "2026-12-16", "ada-1", 44_000_000, null, null), posted("anna", "2026-12-19", "mia-1", 12_000_000, null, null), posted("anna", "2026-12-10", "mia-1", 20_000_000, null, null), posted("bella", "2026-12-09", "mia-1", 7_000_000, null, null),
  ];
}

describe("the journal of the rows", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    made = await seedReports(app, testDb.pool);
    await query(
      "insert into sale_owner_decisions (transaction_id, page_id, kind, outcome, decided_at, source, shares, decided_by_user_id) values ($1, $2, 'split', 'said', $3, 'agent', $4, $5)",
      [made.sales.nobodys, made.pages.main, "2026-12-20T14:00:00Z", JSON.stringify([{ userId: made.users.dora, percent: 100 }]), made.users.boss],
    );
    // The fixture leaves one sale without a home for the pots; here the screens count by the homes, and each has one.
    await refreshSaleHomes(app.db, { from: new Date("2026-12-16T00:00:00+03:00"), to: REPORTS_NOW, now: REPORTS_NOW });
    await setSaleRuleSwitch(app.db, RULE);
    await query("update users set password_hash = $1", [await hash(PASSWORD)]);
    await query(
      "insert into workboard_weekly_guides (week_start, person_id, roster, guide) values ($1, $2, 'one', $3), ($1, $4, 'one', $5), ('2026-12-07', $2, 'one', $6), ($1, $7, 'one', $5)",
      [MONDAY, made.people.anna, guideOf(90_000), made.people.bella, guideOf(70_000), guideOf(50_000, "2026-12-07"), made.people.boss],
    );
    door = await ledger.listen("ledger-key");
    Object.assign(app.config, { ledgerUrl: door?.url, ledgerPayoutsKey: "ledger-key" });
    journal();
    ledger.now = REPORTS_NOW;
    await mirrorLedger(app.db, ledger);
    bench = new RowsBench(testDb.pool, WB_KINDS.filter((kind) => KINDS.includes(kind.kind)));
    bench.now = REPORTS_NOW;
    await bench.settle();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await door?.close();
    await testDb?.stop();
  });

  it("says what the old reads say, to each reader", async (context) => {
    if (!testDb || !door) return context.skip();
    expect(await bench.failed()).toEqual([]);
    const boss = await reader("boss");
    // Not asked: Anna's other login, for the old read keeps the drafts of the login that asks, and with another's beside them no
    // post; and Dora, who wrote two messages and was never at work: what is written outside every piece of work is in no row.
    const readers = [boss, ...await Promise.all((["lena", "anna", "bella", "cora", "vera"] as const).map(reader)), await previewPrincipal(app, boss, made.users.anna)];
    for (const one of readers) {
      const reports = await runRowsChecks(await rowsAskOf(app, one, { days: 15, now: REPORTS_NOW }), CHECKS);
      // Vera's login is of no person: whether the ledger knows her by its name only the ledger can say. The month before the
      // last one begins earlier than the first report kept.
      expect(reports.map(({ operation, asked, unanswered, differs, errors }) => ({ operation, asked: asked > 0, unanswered, differs: [...differs], errors })), `${one.user.username} ${one.previewOwnerId ?? ""}`)
        .toEqual(["accountShiftJournal", "accountCurrentShift"].map((operation, at) => ({ operation, asked: at === 1 || one.user.username !== "vera", unanswered: at === 0 && one.user.username !== "vera" ? 1 : 0, differs: [], errors: [] })));
    }
  }, 4 * INTEGRATION_TEST_TIMEOUT_MS);

  it("pairs every report with its shift, under any login of the person", async (context) => {
    if (!testDb) return context.skip();
    const { users, shifts } = made;
    const anna = await journalOf("anna");
    expect(anna.rows.map((row) => [row.shift?.userId ?? null, row.shift?.startedAt ?? null, row.report?.id ?? null, row.hub?.shiftId ?? null, row.state])).toEqual([
      [users.anna, "2026-12-20T07:00:00.000Z", null, shifts.annaGoing, "ongoing"],
      [users.annaSecond, "2026-12-19T07:00:00.000Z", null, shifts.annaDraft, "due"],
      [users.anna, "2026-12-18T07:00:00.000Z", 31, shifts.annaConfirm, "due"],
      // Hub saw no work of these days: the reports stand alone.
      [null, null, 33, null, "posted"],
      [null, null, 32, null, "draft"],
    ]);
    expect(anna).toMatchObject({ reportsRead: true, postsRead: true, previous: { reportedMills: 20_000 } });
    expect(anna.rows[1]!.report).toMatchObject({ source: "post", totalMills: 12_000 });
    // The same shifts and reports under her other login; the pages given to that one alone name their fans.
    const paired = ({ rows }: typeof anna) => rows.map((row) => [row.key, row.report, row.hub, row.totalMills]);
    expect(paired(await journalOf("annaSecond"))).toEqual(paired(anna));

    const { shift } = (await built(accountCurrentShiftBuilder, await reader("anna"), {}))!;
    expect(shift).toMatchObject({ startedAt: "2026-12-20T07:00:00.000Z", ongoing: true });
    expect(anna.rows[0]!.shift).toEqual(shift);
    // Dora has not worked at all: a sale given to her is hers, and of no shift.
    const dora = await journalOf("dora");
    expect([dora.rows, dora.stats.totals.salesNetMills, dora.stats.totals.withoutShiftNetMills]).toEqual([[], 8_000, 8_000]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("does not know the days before the rule, and what the ledger's mirror does not hold", async (context) => {
    if (!testDb) return context.skip();
    await setSaleRuleSwitch(app.db, { ...RULE, screensFrom: "2026-12-17" });
    await bench.settle();
    const cora = await reader("cora");
    // Her only shift is of the day before.
    expect(await built(accountShiftJournalBuilder, cora, { days: 7 })).toBeNull();
    expect((await journalOf("bella")).rows).not.toEqual([]);
    await setSaleRuleSwitch(app.db, { ...RULE, screensFrom: null });
    await bench.settle();
    for (const principal of [cora, await reader("anna")]) expect(await built(accountCurrentShiftBuilder, principal, {})).toBeNull();
    await setSaleRuleSwitch(app.db, RULE);
    await bench.settle();
    expect(await built(accountShiftJournalBuilder, cora, { days: 7 })).not.toBeNull();
    // Longer ago than anything was kept of.
    expect(await built(accountShiftJournalBuilder, cora, { days: 7, until: "2026-10-20" })).toBeNull();
  });

  it("names no fan of a page taken away", async (context) => {
    if (!testDb) return context.skip();
    const { users, pages } = made;
    const taken = [users.anna, pages.side];
    await query("delete from user_page_assignments where user_id = $1 and platform_account_id = $2", taken);
    await bench.settle();
    const principal = await reader("anna");
    const answer = (await built(accountShiftJournalBuilder, principal, { days: 7 }))!;
    const named = (label: string) => answer.stats.shifts.flatMap((shift) => shift.sales).filter((sale) => sale.pageLabel === label);
    expect(named("mia-2").map((sale) => sale.fanName)).toEqual(named("mia-2").map(() => null));
    expect(named("mia-2").length).toBeGreaterThan(0);
    expect(named("mia-1").some((sale) => sale.fanName !== null)).toBe(true);
    const reports = await runRowsChecks(await rowsAskOf(app, principal, { days: 7, now: REPORTS_NOW }), CHECKS);
    expect(reports.map(({ differs, errors, unanswered }) => [[...differs], errors, unanswered])).toEqual([[[], [], 1], [[], [], 0]]);
    await query("insert into user_page_assignments (user_id, platform_account_id) values ($1, $2)", taken);
    await bench.settle();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("tells the person's own week beside the last seven days alone", async (context) => {
    if (!testDb) return context.skip();
    expect(await journalOf("anna")).toMatchObject({ weeklyGuide: { targetMills: 90_000 } });
    expect(await journalOf("bella")).toMatchObject({ weeklyGuide: { targetMills: 70_000 } });
    expect(await journalOf("cora")).not.toHaveProperty("weeklyGuide");
    expect(await journalOf("anna", 1)).not.toHaveProperty("weeklyGuide");
  });

  // A row says otherwise than the tables, so whoever answers is seen.
  it("answers the old addresses while the mirror follows the ledger", async (context) => {
    if (!testDb || !door) return context.skip();
    const { users, pages } = made;
    const going = workKeyOf(users.anna, Date.parse("2026-12-20T07:00:00Z"));
    const { rows: [kept] } = await query("select doc from wb_rows where kind = 'shift' and key = $1", [going]) as { rows: { doc: unknown }[] };
    await query("update wb_rows set doc = jsonb_set(doc, $2, '7777') where kind = 'shift' and key = $1", [going, ["pages", String(pages.main), "messages"]]);
    await setConfigOverride(app.db, { key: "workboardRows", value: "serve", userId: null, groupId: randomUUID() });
    const server = await buildApiServer(app);
    await server.ready();
    // The shift goes on at the moment of the fixture, and the addresses take the time of the clock.
    vi.useFakeTimers({ toFake: ["Date"], now: REPORTS_NOW });
    try {
      const cookies = new Map<string, string>();
      for (const name of ["anna", "boss", "vera"]) {
        const signedIn = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: name, password: PASSWORD } });
        cookies.set(name, String([signedIn.headers["set-cookie"]].flat()[0]).split(";")[0]!);
      }
      const get = async (name: string, path: string, headers: Record<string, string> = {}) => {
        ledger.asked = [];
        const answer = await server.inject({ method: "GET", url: `/api/v1/account/${path}`, headers: { cookie: cookies.get(name)!, ...headers } });
        expect(answer.statusCode, answer.body).toBe(200);
        return { body: answer.json(), asked: ledger.asked.length > 0 };
      };
      const messages = (body: { rows: { shift: { messages: number } | null }[] }) => body.rows[0]!.shift!.messages;
      for (const [name, headers] of [["anna", {}], ["boss", { [PREVIEW_HEADER]: String(users.anna) }]] as const) {
        const journal = await get(name, "shift-journal?days=7", headers);
        expect([messages(journal.body) > 7_777, journal.asked, journal.body.weeklyGuide.targetMills], name).toEqual([true, false, 90_000]);
        expect((await get(name, "current-shift", headers)).body.shift.messages, name).toBeGreaterThan(7_777);
      }
      // A login of nobody: the old read, which asks the ledger.
      expect((await get("vera", "shift-journal?days=7")).asked).toBe(true);
      expect((await get("vera", "current-shift")).body.shift).toBeNull();

      // The mirror has stood for ten minutes: the ledger is asked. The shift going on has nothing of the ledger's.
      await query("update wb_ledger_state set as_of = as_of - interval '10 minutes'");
      const old = await get("anna", "shift-journal?days=7");
      expect([messages(old.body) < 7_777, old.asked]).toEqual([true, true]);
      expect((await get("anna", "current-shift")).body.shift.messages).toBeGreaterThan(7_777);
    } finally {
      vi.useRealTimers();
      await server.close();
      await query("update wb_rows set doc = $2 where kind = 'shift' and key = $1", [going, JSON.stringify(kept!.doc)]);
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  // The clock does not go back: after the others.
  it("says of a whole month what the old reads say", async (context) => {
    if (!testDb || !door) return context.skip();
    const later = new Date("2027-01-12T09:00:00Z");
    Object.assign(ledger, { now: later, rebuiltAt: later.toISOString() });
    await mirrorLedger(app.db, ledger);
    bench.now = later;
    await bench.settle();
    for (const login of ["anna", "bella", "cora"] as const) {
      const principal = await reader(login);
      const [report] = await runRowsChecks(await rowsAskOf(app, principal, { days: 15, now: later }), [accountShiftJournalCheck]);
      expect([[...report!.differs], report!.errors, report!.unanswered], login).toEqual([[], [], 0]);
      expect((await journalOf(login, 31)).rows.length, login).toBe({ anna: 5, bella: 2, cora: 1 }[login]);
    }
  }, 2 * INTEGRATION_TEST_TIMEOUT_MS);
});
