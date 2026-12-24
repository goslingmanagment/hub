import { randomUUID } from "node:crypto";

import { hash } from "argon2";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { setConfigOverride } from "@agency_hub_core/db";
import { teamShiftSalesBuilder, WB_MONEY_RULE_KEY, workKeyOf, type WbKindName, type WireRow } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { principalOfLogin, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { refreshSaleHomes } from "../apps/runtime/src/services/sale-homes.ts";
import { rowsAskOf, runRowsChecks } from "../apps/runtime/src/services/workboard-compare/rows.ts";
import { teamShiftReportsCheck } from "../apps/runtime/src/services/workboard-compare/rows/teamShiftReports.ts";
import { teamShiftSalesCheck } from "../apps/runtime/src/services/workboard-compare/rows/teamShiftSales.ts";
import { previewPrincipal } from "../apps/runtime/src/services/workboard-preview.ts";
import { WbAuditor } from "../apps/runtime/src/workboard/audit.ts";
import { wbContentHash } from "../apps/runtime/src/workboard/content-hash.ts";
import type { WbKind } from "../apps/runtime/src/workboard/kind.ts";
import { dayPageKind } from "../apps/runtime/src/workboard/kinds/dayPage.ts";
import { guideKind } from "../apps/runtime/src/workboard/kinds/guide.ts";
import { pageKind } from "../apps/runtime/src/workboard/kinds/page.ts";
import { personKind } from "../apps/runtime/src/workboard/kinds/person.ts";
import { reportKind } from "../apps/runtime/src/workboard/kinds/report.ts";
import { saleKind } from "../apps/runtime/src/workboard/kinds/sale.ts";
import { shiftKind } from "../apps/runtime/src/workboard/kinds/shift.ts";
import { shiftQualityKind } from "../apps/runtime/src/workboard/kinds/shiftQuality.ts";
import { workKind } from "../apps/runtime/src/workboard/kinds/work.ts";
import { withProjectorRead } from "../apps/runtime/src/workboard/read.ts";
import { buildFromRows, inWbSnapshot } from "../apps/runtime/src/workboard/rows-read.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { REPORTS_NOW, seedReports, type ReportsFixture } from "./helpers/reports-fixture.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { RowsBench, wirePaths } from "./helpers/workboard-rows.ts";

// The shifts' money out of the rows: whose a sale is counted as, what is left outside every shift and what a report hands
// in are the old reads' to the mill, for the owner, a lead of some of the pages and a chatter, who has nobody else's work
// and no sum of a page. The day's own count of its sales tells of one the rows lost.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

/** Every tracked column of every table the fixture has a row in, one by one. */
const TOUCH_TIMEOUT_MS = 420_000;
const PASSWORD = "a password of the tests";
const MINUTE = 60_000;
const DAY = "2026-12-18";

type Login = keyof ReportsFixture["users"];
const LOGINS: readonly Login[] = ["boss", "lena", "anna", "annaSecond", "bella", "cora", "vera", "dora"];

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let made: ReportsFixture;

const reader = async (login: Login): Promise<HumanAuthPrincipal> => ({ ...(await principalOfLogin(app, made.users[login]))!, authSessionId: 1 });
const q = async <Row extends Record<string, unknown>>(text: string, values: unknown[] = []) => (await testDb!.pool.query<Row>(text, values)).rows;
const benchOf = (kinds: readonly WbKind[]) => {
  const bench = new RowsBench(testDb!.pool, kinds);
  bench.now = REPORTS_NOW;
  return bench;
};
const ofKind = async <K extends WbKindName>(bench: RowsBench, login: Login, kind: K) => await bench.rows(await wbViewerOf(app, await reader(login)), kind) as WireRow<K>[];

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
  if (!testDb) return;
  app = createTestAppContext(testDb);
  made = await seedReports(app, testDb.pool);
  await q("update users set password_hash = $1", [await hash(PASSWORD)]);
  // Long enough ago for the month and the one before it to be counted by the rule.
  await q("update sale_rule_switch set screens_from = '2026-10-15'");
  // The fixture leaves one sale without its home: a day's own pass writes it within seconds.
  await refreshSaleHomes(app.db, { from: new Date("2026-12-16T00:00:00+03:00"), to: REPORTS_NOW, now: REPORTS_NOW });
}, INTEGRATION_TEST_TIMEOUT_MS);

afterAll(async () => {
  await testDb?.stop();
});

describe("the rows of what a person wrote in a shift and of the days' money", () => {
  it("learn of every change", async (context) => {
    if (!testDb) return context.skip();
    const bench = benchOf([workKind, shiftKind, dayPageKind]);
    const clean = { unseeded: [], unlisted: [], broken: [] };
    // A page nobody worked on yet says nothing, and one with minutes is never deleted.
    expect(await bench.touch("dayPage")).toMatchObject({ ...clean, missed: [], idle: ["pages"] });
    expect(await bench.touch("shift")).toMatchObject({
      ...clean,
      // A fan is the same one of the site for ever, a page is of one site; a price that comes late waits for the row's next look (below).
      missed: ["fans.platform", "fans (delete)", "fans (insert)", "fans.platform_user_id", "message_archive.price_mills", "pages.platform"],
      idle: expect.not.arrayContaining(["chatter_activity_minutes", "client_send_attributions"]),
    });
    expect(await bench.failed()).toEqual([]);
  }, TOUCH_TIMEOUT_MS);

  it("learn of a purchase by whoever was written to, and of a price that comes later than the message at the next look", async (context) => {
    if (!testDb) return context.skip();
    const bench = benchOf([workKind, shiftKind, dayPageKind]);
    const { users, pages, sales } = made;
    const key = workKeyOf(users.bella, Date.parse("2026-12-19T14:30:00Z"));
    const at = async (now = REPORTS_NOW) => {
      bench.now = now;
      await bench.settle();
      const [row] = await q<{ page: { priced: number; written: string[]; paid: string[] }; due: Date }>("select doc->'pages'->$2 as page, due_at as due from wb_rows where kind = 'shift' and key = $1", [key, String(pages.main)]);
      return { priced: row!.page.priced, written: row!.page.written.length, paid: row!.page.paid.length, due: row!.due };
    };
    const { due, ...before } = await at();
    expect(before).toEqual({ priced: 0, written: 1, paid: 1 });
    await q("update transactions set is_active = false where id = $1", [sales.checked]);
    expect(await at()).toMatchObject({ paid: 0 });
    await q("update transactions set is_active = true where id = $1", [sales.checked]);
    expect(await at()).toMatchObject({ paid: 1 });

    await q(`insert into message_archive (account_id, platform, conversation_ref, message_ref, fan_native_id, sender_role, is_sent_by_me, occurred_at, text_plain, price_mills)
      select page_id, platform, conversation_ref, platform_message_id, fan_ref, 'model', true, observed_at, 'a video', 25000 from client_send_attributions
       where user_id = $1 and observed_at = '2026-12-19T14:30:00Z'`, [users.bella]);
    expect(await at()).toMatchObject({ priced: 0, due });
    expect(await at(due)).toMatchObject({ priced: 1 });
    // Back to the fixture's moment, for the examples below.
    await q("delete from message_archive where text_plain = 'a video' and account_id = $1 and occurred_at = '2026-12-19T14:30:00Z'", [pages.main]);
    await q("update wb_kinds set rule_hash = 'another'");
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("change by no clock: what waits for its moment is a price that comes late", async (context) => {
    if (!testDb) return context.skip();
    const at = async (now: number) => withProjectorRead(testDb!.pool, async (db) => {
      const rows = await shiftKind.compute(db, await shiftKind.allKeys(db, new Date(now)), new Date(now));
      return rows.map((row) => `${row.key} ${wbContentHash(row).toString("hex")}`).sort();
    }, { readOnly: true });
    const kept = await at(REPORTS_NOW.getTime());
    expect(kept.length).toBeGreaterThan(5);
    for (const minutes of [1, 30, 24 * 60]) expect(await at(REPORTS_NOW.getTime() + minutes * MINUTE)).toEqual(kept);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});

describe("the shifts' money out of the rows", () => {
  let bench: RowsBench;
  const KINDS = [pageKind, personKind, workKind, saleKind, shiftKind, shiftQualityKind, dayPageKind, reportKind, guideKind];

  beforeAll(async () => {
    if (!testDb) return;
    bench = benchOf(KINDS);
    await bench.settle();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("is what the old reads count, to each reader", async (context) => {
    if (!testDb) return context.skip();
    expect(await bench.failed()).toEqual([]);
    const boss = await reader("boss");
    for (const one of [...await Promise.all(LOGINS.map(reader)), await previewPrincipal(app, boss, made.users.anna)]) {
      const reports = await runRowsChecks(await rowsAskOf(app, one, { days: 9, now: REPORTS_NOW }), [teamShiftSalesCheck, teamShiftReportsCheck]);
      expect(reports.map(({ operation, asked, differs, unanswered, errors }) => ({ operation, asked: asked > 10, differs: [...differs], unanswered, errors })), `${one.user.username} ${one.previewOwnerId ?? ""}`)
        .toEqual(["teamShiftSales", "teamShiftReports"].map((operation) => ({ operation, asked: true, differs: [], unanswered: 0, errors: [] })));
    }
  }, 4 * INTEGRATION_TEST_TIMEOUT_MS);

  it("gives a chatter their own writing, nobody's else, and no sum of a page", async (context) => {
    if (!testDb) return context.skip();
    const fields = [
      "pages.*.messages", "pages.*.paid[]", "pages.*.platform", "pages.*.priced", "pages.*.written[]",
      ...["fix", "greet", "hand", "other", "reply"].map((by) => `sent.*.*.${by}`),
    ];
    const { users } = made;
    for (const login of LOGINS) {
      const rows = await ofKind(bench, login, "shift");
      const own = login === "anna" || login === "annaSecond" ? [users.anna, users.annaSecond] : [users[login]];
      expect(rows.every((row) => own.includes(row.u!)), login).toBe(true);
    }
    expect([...new Set(wirePaths(await ofKind(bench, "anna", "shift")).map((path) => path.replace(/\d{4}-\d\d-\d\d/, "*")))]).toEqual(fields);

    const rule = ["is", "knownSince", "logins[].displayName", "logins[].firstAt", "logins[].personCode", "logins[].personId", "logins[].userId", "logins[].username", "ruleFrom"];
    expect(wirePaths(await ofKind(bench, "boss", "dayPage"))).toEqual([...rule, "netMills", "sales"].sort());
    for (const login of LOGINS.filter((one) => one !== "boss")) {
      const rows = await ofKind(bench, login, "dayPage");
      expect(rows.map((row) => row.i), login).toEqual([WB_MONEY_RULE_KEY]);
      expect(wirePaths(rows), login).toEqual(rule);
    }
    // Nobody of another team, and a person under each login of theirs.
    const named = async (login: Login) => (await ofKind(bench, login, "dayPage")).flatMap((row) => (row.x.is === "rule" ? row.x.logins.map((one) => one.userId) : [])).sort((a, b) => a - b);
    expect(await named("cora")).toEqual([users.cora]);
    expect(await named("lena")).not.toContain(users.cora);
    expect(await named("bella")).toEqual(expect.arrayContaining([users.anna, users.annaSecond, users.bella]));
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("counts outside the shifts what is on the reader's pages, and what is nobody's for the owner alone", async (context) => {
    if (!testDb) return context.skip();
    const outside = async (login: Login) => {
      const viewer = await wbViewerOf(app, await reader(login));
      const built = await inWbSnapshot(app.db, (tx) => buildFromRows(tx, teamShiftSalesBuilder, { days: 9 }, viewer, REPORTS_NOW));
      const { shifts, outside: { visitsNetMills, nobodyNetMills, personNetMills, potNetMills, waitingNetMills } } = built!.value!;
      return { cora: shifts.some((shift) => shift.userId === made.users.cora), visitsNetMills, nobodyNetMills, personNetMills, potNetMills, waitingNetMills };
    };
    const { sales } = made;
    const net = async (...ids: number[]) => Number((await q<{ net: string }>("select sum(creator_net_amount_mills) as net from transactions where id = any($1)", [ids]))[0]!.net);
    const lena = await outside("lena");
    expect(lena).toMatchObject({ cora: false, nobodyNetMills: 0, visitsNetMills: await net(sales.lookedIn), potNetMills: await net(sales.postTip, sales.absorbed), waitingNetMills: await net(sales.waits, sales.unlocked) });
    // The page of another team: its shift, and the sale given to somebody with no shift since.
    expect(await outside("boss")).toEqual({ ...lena, cora: true, nobodyNetMills: expect.any(Number), personNetMills: lena.personNetMills! + await net(sales.old) });
    expect((await outside("cora")).personNetMills).toBe(await net(sales.old));
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("is told by the day's own count when a sale is lost, whatever the rows' rules say of it", async (context) => {
    if (!testDb) return context.skip();
    // A rule that forgot a sale: it names it no more, and nothing that looks at the rows one by one would.
    const lost = String(made.sales.counted);
    const forgetful: WbKind = { ...saleKind as WbKind, allKeys: async (db, now) => (await saleKind.allKeys(db, now)).filter((key) => key !== lost) };
    let now = REPORTS_NOW;
    const auditor = new WbAuditor({
      app: { db: app.db, config: app.config, logger: { info: () => undefined, warn: () => undefined, error: () => undefined } as never }, pool: testDb.pool,
      kinds: KINDS.map((kind) => (kind === saleKind ? forgetful : kind as WbKind)), ruleHashOf: () => "bench", now: () => now, wake: () => undefined, onFatal: (error) => { throw error; },
    }, async () => true);
    const minute = async () => {
      now = new Date(now.getTime() + MINUTE);
      await q("update wb_state set beat_at = $1", [now]);
      await auditor.minute("shadow");
      return q("select kind, key, paths from wb_audit where what = 'mismatch' and resolved_at is null");
    };
    const verified = async () => (await q<{ verified: boolean }>("select verified from wb_kinds where kind = 'sale'"))[0]!.verified;
    await q("update wb_kinds set verified = true where kind = 'sale'");
    expect([await minute(), await minute()]).toEqual([[], []]);

    const [kept] = await q("select * from wb_rows where kind = 'sale' and key = $1", [lost]);
    await q("delete from wb_rows where kind = 'sale' and key = $1", [lost]);
    // It may be on its way.
    expect([await minute(), await verified()]).toEqual([[], true]);
    const wrong = [{ kind: "sale", key: `${DAY}:${made.pages.main}`, paths: ["doc.netMills"] }];
    expect([await minute(), await verified()]).toEqual([wrong, false]);
    // Said once, and not sure again while it does not add up.
    await q("update wb_kinds set verified = true where kind = 'sale'");
    expect([await minute(), await verified()]).toEqual([wrong, false]);
    expect(kept).toMatchObject({ day: expect.anything() });
    await q("update wb_kinds set rule_hash = 'another' where kind = 'sale'");
    await q("update wb_audit set resolved_at = now() where resolved_at is null");
    await bench.settle();
    expect([await minute(), await minute()]).toEqual([[], []]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("answers the old addresses, and leaves to them what the rows do not know", async (context) => {
    if (!testDb) return context.skip();
    await setConfigOverride(app.db, { key: "workboardRows", value: "serve", userId: null, groupId: randomUUID() });
    const server = await buildApiServer(app);
    await server.ready();
    try {
      const signedIn = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "boss", password: PASSWORD } });
      const cookie = String([signedIn.headers["set-cookie"]].flat()[0]).split(";")[0]!;
      const get = (path: string) => server.inject({ method: "GET", url: `/api/v1/team${path}`, headers: { cookie } });
      // The rows say otherwise than the tables: whoever answers, it is the rows.
      await q("update wb_rows set doc = jsonb_set(doc, '{ruleFrom}', '\"2026-11-10\"') where kind = 'dayPage' and key = $1", [WB_MONEY_RULE_KEY]);
      expect((await get("/shift-sales?days=1&until=2026-12-18")).json().ruleFrom).toBe("2026-11-10");
      // The day before that one is not counted by the rule: the old read's.
      expect((await get("/shift-sales?days=1&until=2026-11-10")).json().ruleFrom).toBe("2026-10-15");
      expect((await get("/shift-reports?days=9&until=2026-12-20")).statusCode).toBe(200);
      expect((await get("/shift-reports?days=9&until=2026-12-20&only=totals")).json()).toMatchObject({ reports: [], totals: { shifts: expect.any(Number) } });
      expect((await get("/shift-reports?pageLabel=none-1")).statusCode).toBe(404);
    } finally {
      await server.close();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
