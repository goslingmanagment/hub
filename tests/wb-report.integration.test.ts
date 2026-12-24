import { randomUUID } from "node:crypto";

import { hash } from "argon2";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { setConfigOverride } from "@agency_hub_core/db";
import { shiftReportBuilder, type WireRow } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { principalOfLogin, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { rowsAskOf, runRowsChecks } from "../apps/runtime/src/services/workboard-compare/rows.ts";
import { reportOfTables } from "../apps/runtime/src/services/workboard-compare/rows/reports.ts";
import { shiftReportCheck } from "../apps/runtime/src/services/workboard-compare/rows/shiftReport.ts";
import { shiftReportCurrentCheck } from "../apps/runtime/src/services/workboard-compare/rows/shiftReportCurrent.ts";
import { shiftReportsListCheck } from "../apps/runtime/src/services/workboard-compare/rows/shiftReportsList.ts";
import { previewPrincipal } from "../apps/runtime/src/services/workboard-preview.ts";
import { wbContentHash } from "../apps/runtime/src/workboard/content-hash.ts";
import { reportKind } from "../apps/runtime/src/workboard/kinds/report.ts";
import { withProjectorRead } from "../apps/runtime/src/workboard/read.ts";
import { buildFromRows, inWbSnapshot } from "../apps/runtime/src/workboard/rows-read.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { REPORTS_NOW, seedReports, type ReportsFixture } from "./helpers/reports-fixture.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { RowsBench, wirePaths, type TouchReport } from "./helpers/workboard-rows.ts";

// The rows of reports: a shift's report as Hub's own read makes it, for the person, a colleague of its page, whoever leads
// them and the owner; made anew by every change and at every moment that changes it, and by nothing else.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

/** Every tracked column of half a hundred tables is changed, one at a time: minutes, not seconds. */
const TOUCH_TIMEOUT_MS = 420_000;
const PASSWORD = "a password of the tests";
const DAY_MS = 86_400_000;

type Login = keyof ReportsFixture["users"];
const LOGINS: readonly Login[] = ["boss", "lena", "anna", "annaSecond", "bella", "cora", "vera", "dora"];

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let bench: RowsBench;
let made: ReportsFixture;

async function benchOf({ pool }: StartedTestDatabase): Promise<RowsBench> {
  const one = new RowsBench(pool, [reportKind]);
  one.now = REPORTS_NOW;
  await one.settle();
  return one;
}
const reader = async (login: Login): Promise<HumanAuthPrincipal> => ({ ...(await principalOfLogin(app, made.users[login]))!, authSessionId: 1 });
const rowsOf = async (login: Login) => await bench.rows(await wbViewerOf(app, await reader(login)), "report") as WireRow<"report">[];

/** The report as the reader's rows give it; null — they do not. */
async function reportFor(principal: HumanAuthPrincipal, shiftId: number) {
  const viewer = await wbViewerOf(app, principal);
  return (await inWbSnapshot(app.db, (tx) => buildFromRows(tx, shiftReportBuilder, { shiftId }, viewer, bench.now)))?.value ?? null;
}
const reportOf = async (login: Login, shiftId: number) => reportFor(await reader(login), shiftId);
const boardRows = (report: Awaited<ReturnType<typeof reportOf>>) => (report?.board?.columns ?? []).flatMap((column) => [...column.rows, ...column.before.rows]);

const joined = (reports: readonly TouchReport[]) => {
  const all = (list: keyof TouchReport) => reports.flatMap((one) => one[list]).sort();
  return { missed: all("missed"), unseeded: all("unseeded"), unlisted: all("unlisted"), idle: all("idle"), broken: all("broken") };
};

/** What a reader has of the reports, by the names of its parts: what lies in them is the old answer's, and compared with it. */
const partsOf = async (login: Login) => [...new Set(wirePaths(await rowsOf(login)).map((path) => path.split(".").slice(0, 2).join(".").replaceAll("[]", "")))].sort();

describe("the rows of reports", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    made = await seedReports(app, testDb.pool);
    await testDb.pool.query("update users set password_hash = $1", [await hash(PASSWORD)]);
    bench = await benchOf(testDb);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("say what the old reads say, to each reader", async (context) => {
    if (!testDb) return context.skip();
    expect(await bench.failed()).toEqual([]);
    const boss = await reader("boss");
    const readers = await Promise.all(LOGINS.map(reader));
    for (const one of [...readers, await previewPrincipal(app, boss, made.users.anna)]) {
      const reports = await runRowsChecks(await rowsAskOf(app, one, { days: 6, now: REPORTS_NOW }), [shiftReportCheck, shiftReportCurrentCheck, shiftReportsListCheck]);
      const name = `${one.user.username} ${one.previewOwnerId ?? ""}`;
      expect(reports.map(({ operation, differs, known, errors }) => ({ operation, differs: [...differs], known: [...known], errors })), name).toEqual(
        ["shiftReport", "shiftReportCurrent", "shiftReportsList"].map((operation) => ({ operation, differs: [], known: [], errors: [] })));
      expect(reports.map(({ asked }) => asked > 0), name).toEqual([true, true, one.user.username !== "dora"]);
      expect(reports.slice(1).map(({ unanswered }) => unanswered), name).toEqual([0, 0]);
      // What the rows do not answer is what this reader may not open, and nothing else.
      const [opened, answered] = await Promise.all([(shiftId: number) => reportOfTables(app, one, shiftId, REPORTS_NOW), (shiftId: number) => reportFor(one, shiftId)]
        .map(async (read) => (await Promise.all(Object.values(made.shifts).map(async (shiftId) => (await read(shiftId))?.access ?? null)))));
      expect(answered, name).toEqual(opened);
    }
  }, 4 * INTEGRATION_TEST_TIMEOUT_MS);

  it("give each reader these parts and no others", async (context) => {
    if (!testDb) return context.skip();
    const known = ["is", "userIds", "enabledSince"];
    const beside = ["postDay", "silentAt", "takeable", "ownBefore"];
    const item = ["draftTotalMills", "endedAt", "ongoing", "pages", "phase", "postCopied", "posts", "reportDate", "shiftId", "startedAt", "state", "submittedAt", "totalMills", "userId", "version"].map((name) => `item.${name}`);
    const report = [
      "access", "afterSubmission", "board", "boardShift", "canEdit", "claims", "colleagues", "enabled", "gone", "latest", "posts", "provisional", "serverNow", "shift", "state", "versions", "view",
    ].map((name) => `report.${name}`);
    // The word left to whoever works its pages after them: to a login that was given one, of another's shift.
    const word = ["handover.pages", "handover.text"];
    const own = ["own.arriving", "own.contentHash", "own.lineHashes", "own.shift"];
    const card = [
      "board", "check", "comments", "counted", "draftTotalMills", "endedAt", "handed", "ongoing", "own", "pages", "pauses", "personName", "phase", "postCopied", "reportDate",
      "shiftId", "startedAt", "userId", "userIds", "workedMinutes",
    ].map((name) => `card.${name}`);
    const parts = (...lists: string[][]) => [...new Set(lists.flat())].sort();
    // A gone shift is in nobody's list; a merged one says only which it is in now. «own» is null but in one's own.
    expect(await partsOf("boss")).toEqual(parts(known, beside, item, card, report, ["item", "card", "own", "to"]));
    expect(await partsOf("lena")).toEqual(parts(known, beside, item, card, report, word, ["own"]));
    expect(await partsOf("anna")).toEqual(parts(known, beside, item, card, report, word, own, ["own"]));
    expect(await partsOf("bella")).toEqual(parts(known, beside, item, card, report, word, own, ["own", "ownBefore.key", "ownBefore.shiftId"]));
    expect(await partsOf("cora")).toEqual(parts(known, beside, item, card, report, own, ["item", "card", "to"]));
    expect(await partsOf("vera")).toEqual(parts(known, beside, item, card, report, word, ["own"]));
    expect(await rowsOf("dora")).toEqual([]);

    // A colleague of the page before the report is handed in: that there is a shift, and not a line, a word or a sum of it.
    const [going] = await rowsOf("vera");
    expect(going!.x).toMatchObject({ is: "report", own: null, takeable: [], ownBefore: [], item: { draftTotalMills: null, totalMills: null }, report: { view: null, claims: [], colleagues: [], provisional: null } });
    expect(going!.x.is === "report" && going!.x.report.board).toMatchObject({ candidate: null, totals: { count: 0, nowMills: 0 }, columns: [{ pageLabel: "mia-2", rows: [], sumMills: 0 }] });
  });

  it("a shift merged into another answers as that one, a person's other login as they do", async (context) => {
    if (!testDb) return context.skip();
    const { shifts } = made;
    expect((await reportOf("cora", shifts.coraJoined))?.shift.id).toBe(shifts.coraOld);
    expect((await reportOf("annaSecond", shifts.annaGoing))?.access).toBe("own");
    expect((await reportOf("anna", shifts.annaDraft))?.access).toBe("own");
    // Begun before the right to hand in was theirs: a board to look at, and nothing on it waits for them.
    expect(await reportOf("cora", shifts.coraOld)).toMatchObject({ boardShift: false, board: { preview: true, canConfirm: false, needsMe: false } });
  });

  it("name whoever Gengar's card gives the sale to, though nothing else of the report is theirs", async (context) => {
    if (!testDb) return context.skip();
    for (const login of ["anna", "lena", "boss"] as const) {
      const [row] = boardRows(await reportOf(login, made.shifts.annaConfirm));
      expect(row!.proposal!.to, login).toMatchObject({ userId: made.users.bella, name: "Белла" });
    }
  });

  it("change by time alone at the moments they said, and between them never", async (context) => {
    if (!testDb) return context.skip();
    const at = async (key: string, now: Date) => withProjectorRead(testDb!.pool, async (db) => {
      const [row] = await reportKind.compute(db, [key], now);
      return { hash: wbContentHash(row!).toString("hex"), dueAt: row!.dueAt };
    }, { readOnly: true });
    for (const shiftId of Object.values(made.shifts)) {
      let now = REPORTS_NOW;
      for (let turn = 0; turn < 5; turn += 1) {
        const { hash: kept, dueAt } = await at(String(shiftId), now);
        const until = dueAt?.getTime() ?? now.getTime() + 2 * DAY_MS;
        for (const share of [0.5, 1]) {
          const between = new Date(now.getTime() + Math.floor((until - now.getTime()) * share) - 1);
          expect((await at(String(shiftId), between)).hash, `${shiftId} at ${between.toISOString()}, due at ${dueAt?.toISOString()}`).toBe(kept);
        }
        if (dueAt === null) break;
        now = dueAt;
      }
    }
  }, 4 * INTEGRATION_TEST_TIMEOUT_MS);

  it("learn of every change", async (context) => {
    if (!testDb) return context.skip();
    // A report asks a hundred questions a change: the tables are shared out among three databases of the same fixture.
    const twins = (await Promise.all([1, 2].map(() => startIntegrationTestDatabase()))).filter((one) => one !== null);
    try {
      const benches = [bench, ...await Promise.all(twins.map(async (twin) => {
        await seedReports(createTestAppContext(twin), twin.pool);
        return benchOf(twin);
      }))];
      const parts = await Promise.all(benches.map((one, at) => one.touch("report", { part: { at, of: benches.length } })));
      expect(joined(parts)).toMatchObject({
        missed: [], unseeded: [], unlisted: [],
        idle: [
          // Read with a reversal's other facts; nothing of an order is in a report.
          "custom_order_payments", "custom_orders",
          // The database lets none of them be changed or taken out; the last example adds to them.
          "pot_distribution_parts", "pot_distributions", "reversal_deductions", "shift_handin_versions",
        ],
        // The archive's list of media is a list, always.
        broken: ["message_archive.media_metadata"],
      });
    } finally {
      await Promise.all(twins.map((twin) => twin.stop()));
    }
    expect(await bench.failed()).toEqual([]);
  }, TOUCH_TIMEOUT_MS);

  it("answer the old addresses, and leave to them what is not this reader's", async (context) => {
    if (!testDb) return context.skip();
    await setConfigOverride(app.db, { key: "workboardRows", value: "serve", userId: null, groupId: randomUUID() });
    const server = await buildApiServer(app);
    await server.ready();
    try {
      const signedIn = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "anna", password: PASSWORD } });
      const cookie = String([signedIn.headers["set-cookie"]].flat()[0]).split(";")[0]!;
      const get = (path: string) => server.inject({ method: "GET", url: `/api/v1/shift-reports${path}`, headers: { cookie } });
      // The row says otherwise than the table: whoever answers, it is the row.
      await testDb.pool.query("update wb_rows set doc = jsonb_set(doc, '{row,facts,handin,comment}', '\"From the row\"') where kind = 'report' and key = $1", [String(made.shifts.annaGoing)]);
      const own = await get(`/${made.shifts.annaGoing}`);
      expect([own.statusCode, own.json().view.comment], own.body).toEqual([200, "From the row"]);
      expect((await get("/current")).statusCode).toBe(200);
      expect((await get("?from=2026-12-16&to=2026-12-20")).json().shifts.map((shift: { shiftId: number }) => shift.shiftId)).toEqual([made.shifts.annaConfirm, made.shifts.annaDraft, made.shifts.annaGoing]);
      expect((await get(`/${made.shifts.coraOld}`)).statusCode).toBe(403);
      expect((await get("/999999")).statusCode).toBe(404);
      expect((await get("?from=2026-01-01&to=2026-12-20")).statusCode).toBe(400);
    } finally {
      await server.close();
      await testDb.pool.query("update wb_kinds set rule_hash = 'another'");
      await bench.settle();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  // The last one: it changes what the others read.
  it("learn of a new version, of a deduction taken back and of a distribution reversed", async (context) => {
    if (!testDb) return context.skip();
    const { reports, shifts, sales, users } = made;
    const refund = async () => boardRows(await reportOf("boss", shifts.annaGoing)).find((row) => row.key === `t${sales.postTip}`)?.reversal?.status;
    const chargeback = async () => boardRows(await reportOf("bella", shifts.bellaCounted)).find((row) => row.key === `t${sales.counted}`)?.reversal?.status;
    expect([await refund(), await chargeback()]).toEqual(["agency", "deducted"]);
    await testDb.pool.query("update reversal_deductions set state = 'cancelled', cancelled_at = '2026-12-20T14:00:00Z', cancelled_reason = 'redecided', updated_rev = updated_rev + 1 where target = 'person'");
    await testDb.pool.query("update pot_distributions set reversed_at = '2026-12-20T14:00:00Z', reversed_by_user_id = $1, reversed_reason = 'By mistake'", [users.boss]);
    await bench.settle();
    expect(await bench.stale("report")).toEqual([]);
    expect([await refund(), await chargeback()]).toEqual(["pending", "pending"]);

    await testDb.pool.query(`
      insert into shift_handin_versions (handin_id, shift_id, version, door, actor_user_id, submitted_at, total_mills, rule_version, pages, lines, report_date)
      select handin_id, shift_id, 3, door, actor_user_id, submitted_at + interval '1 hour', 0, rule_version, '[]', '[]', report_date from shift_handin_versions where handin_id = $1 and version = 2`, [reports.bellaCounted]);
    await testDb.pool.query("update shift_handins set current_version = 3 where id = $1", [reports.bellaCounted]);
    await bench.settle();
    expect(await bench.stale("report")).toEqual([]);
    expect((await reportOf("boss", shifts.bellaCounted))?.latest).toMatchObject({ version: 3, totalMills: 0 });
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
