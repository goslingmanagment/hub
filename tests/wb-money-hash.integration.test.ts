import { randomUUID } from "node:crypto";

import { hash } from "argon2";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { cancelSaleDecision, setConfigOverride } from "@agency_hub_core/db";
import { potDetailBuilder, reversalDeductionsQueueBuilder, shiftReportBuilder, type WbBuilder } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { principalOfLogin, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { postPotDistribution } from "../apps/runtime/src/services/pots.ts";
import { decideReversalsAs } from "../apps/runtime/src/services/reversal-deductions.ts";
import { refreshSaleHomes } from "../apps/runtime/src/services/sale-homes.ts";
import { moveShiftReportSale } from "../apps/runtime/src/services/sale-moves.ts";
import { confirmShiftReport, handInShiftReport, type SeenReport } from "../apps/runtime/src/services/shift-report-board.ts";
import { readShiftReport, type HandinPersonActor } from "../apps/runtime/src/services/shift-handins.ts";
import { rowsAskOf, runRowsChecks } from "../apps/runtime/src/services/workboard-compare/rows.ts";
import { potDetailCheck } from "../apps/runtime/src/services/workboard-compare/rows/potDetail.ts";
import { reversalDeductionsQueueCheck } from "../apps/runtime/src/services/workboard-compare/rows/reversalDeductionsQueue.ts";
import { shiftReportCheck } from "../apps/runtime/src/services/workboard-compare/rows/shiftReport.ts";
import { runReportDeadlines } from "../apps/runtime/src/workboard/deadlines.ts";
import { moneyTaskKind } from "../apps/runtime/src/workboard/kinds/moneyTask.ts";
import { potKind } from "../apps/runtime/src/workboard/kinds/pot.ts";
import { reportKind } from "../apps/runtime/src/workboard/kinds/report.ts";
import { buildFromRows, inWbSnapshot } from "../apps/runtime/src/workboard/rows-read.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { REPORTS_NOW, seedReports, type ReportsFixture } from "./helpers/reports-fixture.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { draftAgainForTest } from "./helpers/shift-report-hand-in.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { RowsBench } from "./helpers/workboard-rows.ts";

// A press on money says what its person saw, by the hash their row had (`expectedContentHash`, `expectedLineHash`): Hub
// makes the same of its tables under the locks, and writes nothing when it comes out another, though every sum be the
// same. A client that sends none is held by the checks there were. Money: required.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const PASSWORD = "a password of the tests";
type Login = keyof ReportsFixture["users"];

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let bench: RowsBench;
let made: ReportsFixture;
/** The sale of Anna's draft that costs what `waitsForReport` does. */
let twin = 0;

const q = async <Row extends Record<string, unknown>>(text: string, values: unknown[] = []) => (await testDb!.pool.query<Row>(text, values)).rows;
const count = async (from: string, values: unknown[] = []) => (await q<{ n: number }>(`select count(*)::int as n from ${from}`, values))[0]!.n;
const later = (minutes: number) => new Date(REPORTS_NOW.getTime() + minutes * 60_000);

const reader = async (login: Login): Promise<HumanAuthPrincipal> => ({ ...(await principalOfLogin(app, made.users[login]))!, authSessionId: 1 });
const actor = (login: "anna" | "bella"): HandinPersonActor =>
  ({ kind: "person", userId: made.users[login], role: "chatter", pageIds: login === "anna" ? [made.pages.main, made.pages.side] : [made.pages.main], door: "workboard" });

/** What the reader's rows say now, every change of the tables told to them. */
async function shown<Query, Answer>(login: Login, builder: WbBuilder<Query, Answer>, query: Query): Promise<Answer> {
  await bench.settle();
  const viewer = await wbViewerOf(app, await reader(login));
  const built = await inWbSnapshot(app.db, (tx) => buildFromRows(tx, builder, query, viewer, bench.now));
  return built!.value;
}
const report = async (login: Login, shiftId: number) => (await shown(login, shiftReportBuilder, { shiftId }))!;
const seenOf = (one: Awaited<ReturnType<typeof report>>) => ({ seenTotalMills: one.board!.totals.nowMills, seenCount: one.board!.totals.count });

const REFUSED = (reason: string) => ({ statusCode: 409, reason });

/** One more sale like `like`: its page, its fan, its price unless another is named. */
async function sale(like: number, ref: string, more: { at?: string; mills?: number } = {}): Promise<number> {
  const [row] = await q<{ id: string }>(`
    insert into transactions (platform_account_id, fan_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status, gross_amount_mills,
      source_destination_amount_mills, creator_net_amount_mills, platform_fee_mills, occurred_at, sender_id, source, currency)
    select platform_account_id, fan_id, $2, raw_type, canonical_type, transaction_state, raw_status, net * 5 / 4, net * 5 / 4, net, net / 4, coalesce($3::timestamptz, occurred_at), sender_id, source, currency
      from transactions, lateral (select coalesce($4::bigint, creator_net_amount_mills) as net) as price where id = $1 returning id`, [like, ref, more.at ?? null, more.mills ?? null]);
  return Number(row!.id);
}

describe("the hash of what a press on money signs", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    made = await seedReports(app, testDb.pool);
    await q("update users set password_hash = $1", [await hash(PASSWORD)]);
    twin = await sale(made.sales.waitsForReport, "twin", { at: "2026-12-19T10:00:00Z" });
    await refreshSaleHomes(app.db, { from: new Date("2026-12-19T00:00:00+03:00"), to: new Date("2026-12-20T00:00:00+03:00"), now: REPORTS_NOW });
    await q("insert into shift_handins (shift_id, user_id, person_id, report_date, comment) values ($1, $2, $3, '2026-12-19', '')", [made.shifts.annaDraft, made.users.annaSecond, made.people.anna]);
    bench = new RowsBench(testDb.pool, [reportKind, potKind, moneyTaskKind]);
    bench.now = REPORTS_NOW;
    await bench.settle();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("is in the rows what it is of the tables, for every report, pot and chargeback, and in one's own report alone", async (context) => {
    if (!testDb) return context.skip();
    expect(await bench.failed()).toEqual([]);
    for (const login of ["boss", "lena", "anna", "bella", "cora"] as const) {
      const checks = await runRowsChecks(await rowsAskOf(app, await reader(login), { days: 6, now: REPORTS_NOW }), [shiftReportCheck, potDetailCheck, reversalDeductionsQueueCheck]);
      expect(checks.map(({ differs, known, errors }) => ({ differs: [...differs], known: [...known], errors })), login).toEqual(checks.map(() => ({ differs: [], known: [], errors: [] })));
      expect(checks.map(({ asked }) => asked > 0), login).toEqual([true, login === "boss", login === "boss"]);
    }
    const [own, boss] = [await report("anna", made.shifts.annaGoing), await report("boss", made.shifts.annaGoing)];
    expect(own.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(own.lineHashes!)).toContain(String(made.sales.given));
    expect([boss.contentHash, boss.lineHashes]).toEqual([undefined, undefined]);
  }, 2 * INTEGRATION_TEST_TIMEOUT_MS);

  /** Anna's draft of the day of the two sales of one price. */
  const ofDraft = "shift_handins where shift_id = $1";
  const candidates = () => count(`shift_handin_candidates c join shift_handins h on h.id = c.handin_id where h.shift_id = $1`, [made.shifts.annaDraft]);
  const versions = (shiftId: number) => count("shift_handin_versions where shift_id = $1", [shiftId]);
  const phase = async () => (await q<{ phase: string }>(`select phase from ${ofDraft}`, [made.shifts.annaDraft]))[0]!.phase;
  const signature = async () => (await q<{ at: Date | null; hash: string | null }>(`
    select c.signed_at as at, c.signed_content_hash as hash from shift_handin_candidates c join shift_handins h on h.id = c.handin_id where h.shift_id = $1 order by c.number desc limit 1`, [made.shifts.annaDraft]))[0]!;
  const declined = () => count(`object_events e join shift_handins h on h.id::text = e.object_id
    where e.object_type = 'shift_report' and e.event = 'shift_report.signature_declined' and e.changes ->> 'why' = 'changed' and h.shift_id = $1`, [made.shifts.annaDraft]);
  /** «Не моё» on one of the two and on nothing else: the other counts. */
  const notMine = async (transactionId: number) => {
    await q(`delete from shift_handin_marks where handin_id = (select id from ${ofDraft})`, [made.shifts.annaDraft]);
    await q(`insert into shift_handin_marks (handin_id, transaction_id, statement, updated_by_user_id, updated_at) select id, $2, 'not_mine', $3, $4 from ${ofDraft}`,
      [made.shifts.annaDraft, transactionId, made.users.anna, REPORTS_NOW]);
  };
  const handIn = (seen: SeenReport, at: Date) => handInShiftReport(app, actor("anna"), { shiftId: made.shifts.annaDraft, ...seen }, at);
  /** The owner gives the sale Anna said is not hers to Bella: no sum of Anna's report moves. */
  const decided = async () => Number((await q<{ id: string }>(`
    insert into sale_owner_decisions (transaction_id, page_id, kind, outcome, decided_at, source, shares, decided_by_user_id, line)
    values ($1, $2, 'split', 'said', $3, 'agent', $4, $5, 3) returning id`, [twin, made.pages.main, REPORTS_NOW, JSON.stringify([{ userId: made.users.bella, percent: 100 }]), made.users.boss]))[0]!.id);

  it("«Сдать смену»: two sales of one price that changed places are another report, and a client that sends none is asked nothing new", async (context) => {
    if (!testDb) return context.skip();
    await notMine(made.sales.waitsForReport);
    const before = await report("anna", made.shifts.annaDraft);
    await notMine(twin);
    const swapped = await report("anna", made.shifts.annaDraft);
    expect(seenOf(swapped)).toEqual(seenOf(before));
    expect(seenOf(before).seenCount).toBe(1);
    expect(swapped.contentHash).not.toBe(before.contentHash);

    await expect(handIn({ ...seenOf(before), expectedContentHash: before.contentHash }, REPORTS_NOW)).rejects.toMatchObject(REFUSED("report_changed"));
    expect([await candidates(), await phase()]).toEqual([0, "draft"]);

    // Nothing checks this page: the total and the count they saw are the signature, as ever.
    await handIn(seenOf(before), REPORTS_NOW);
    expect([await candidates(), await phase(), await versions(made.shifts.annaDraft)]).toEqual([1, "counted", 1]);
    expect(await signature()).toEqual({ at: REPORTS_NOW, hash: null });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("the signature at «Сдать смену» keeps it: the same report is counted by it, another one waits for the person", async (context) => {
    if (!testDb) return context.skip();
    // From here on Gengar reads the page: a report waits for him, ten minutes at most.
    await q(`insert into person_rights (person_id, "right", granted_at) select id, 'reviews_shift_reports', '2026-12-01' from people where code = 'reviewer'`);
    const again = async (at: Date, hashed: boolean) => {
      await draftAgainForTest(made.shifts.annaDraft);
      const draft = await report("anna", made.shifts.annaDraft);
      await handIn({ ...seenOf(draft), ...(hashed ? { expectedContentHash: draft.contentHash } : {}) }, at);
      expect(await phase()).toBe("checking");
      expect(await signature()).toEqual({ at, hash: hashed ? draft.contentHash : null });
    };
    await again(later(20), true);
    expect(await runReportDeadlines(app, later(31), { shiftId: made.shifts.annaDraft })).toMatchObject({ moved: 1, signed: 1 });
    expect([await phase(), await versions(made.shifts.annaDraft), await declined()]).toEqual(["counted", 2, 0]);

    // A client that sent none: the amounts are what they signed, and the version is made.
    await again(later(40), false);
    const first = await decided();
    expect(await runReportDeadlines(app, later(51), { shiftId: made.shifts.annaDraft })).toMatchObject({ moved: 1, signed: 1 });
    expect([await phase(), await versions(made.shifts.annaDraft), await declined()]).toEqual(["counted", 3, 0]);
    await cancelSaleDecision(app.db, { id: first, note: "by mistake", at: later(52) });

    await again(later(60), true);
    await expect(q("update shift_handin_candidates set signed_content_hash = $1 where signed_content_hash is not null", ["0".repeat(64)])).rejects.toThrow("immutable");
    await decided();
    expect(await runReportDeadlines(app, later(71), { shiftId: made.shifts.annaDraft })).toMatchObject({ moved: 1, signed: 0 });
    expect([await phase(), await versions(made.shifts.annaDraft), await declined()]).toEqual(["confirm", 3, 1]);
    expect(await signature()).toEqual({ at: null, hash: null });
  }, 2 * INTEGRATION_TEST_TIMEOUT_MS);

  it("«Подтверждаю»: a report settled otherwise since is not counted, the one on the screen is", async (context) => {
    if (!testDb) return context.skip();
    const waiting = await report("anna", made.shifts.annaDraft);
    const press = { shiftId: made.shifts.annaDraft, candidateId: waiting.board!.candidate!.id, ...seenOf(waiting) };
    const [decision] = await q<{ id: string }>("select id from sale_owner_decisions where transaction_id = $1 and state = 'active'", [twin]);
    await cancelSaleDecision(app.db, { id: Number(decision!.id), note: "by mistake", at: later(72) });
    await expect(confirmShiftReport(app, actor("anna"), { ...press, expectedContentHash: waiting.contentHash }, { now: later(73) })).rejects.toMatchObject(REFUSED("report_changed"));
    expect([await phase(), await versions(made.shifts.annaDraft)]).toEqual(["confirm", 3]);

    const fresh = await report("anna", made.shifts.annaDraft);
    expect(await confirmShiftReport(app, actor("anna"), { ...press, expectedContentHash: fresh.contentHash }, { now: later(74) })).toMatchObject({ confirmed: true, refused: null });
    expect([await phase(), await versions(made.shifts.annaDraft)]).toEqual(["counted", 4]);

    // With Gengar's cards on it: they are of what is signed.
    const carded = await report("anna", made.shifts.annaConfirm);
    const signed = { shiftId: made.shifts.annaConfirm, candidateId: carded.board!.candidate!.id, expectedContentHash: carded.contentHash };
    await q("update shift_handin_proposals set state = 'declined', answered_at = $2 where handin_id = $1 and kind = 'owner_change'", [made.reports.annaConfirm, later(74)]);
    await expect(confirmShiftReport(app, actor("anna"), signed, { now: later(75) })).rejects.toMatchObject(REFUSED("report_changed"));
    expect(await versions(made.shifts.annaConfirm)).toBe(0);
    // One of an older ChatGoose, who saw the same and says nothing.
    expect(await confirmShiftReport(app, actor("anna"), { shiftId: signed.shiftId, candidateId: signed.candidateId }, { now: later(76) })).toMatchObject({ confirmed: true });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("«Отдать» and «Не моя»: the line is the one they saw, and a ledger that does not answer still refuses", async (context) => {
    if (!testDb) return context.skip();
    const { sales, shifts, reports, users } = made;
    const give = (expectedLineHash: string | undefined) => moveShiftReportSale(app, actor("anna"), { shiftId: shifts.annaGoing, body: {
      transactionId: sales.junction, expectedDecisionId: null, expectedLineHash, shares: [{ userId: users.anna, percent: 70 }, { userId: users.bella, percent: 30 }],
    } }, later(1));
    const moves = () => count("sale_owner_decisions where transaction_id = $1", [sales.junction]);
    const lineOf = async (login: Login, shiftId: number, transactionId: number) => (await report(login, shiftId)).lineHashes![String(transactionId)];
    const saw = await lineOf("anna", shifts.annaGoing, sales.junction);
    await q("insert into shift_handin_marks (handin_id, transaction_id, statement, updated_by_user_id, updated_at) values ($1, $2, 'not_mine', $3, $4)", [reports.annaGoing, sales.junction, users.anna, REPORTS_NOW]);
    await expect(give(saw)).rejects.toMatchObject(REFUSED("line_changed"));
    expect(await moves()).toBe(0);
    const now = await lineOf("anna", shifts.annaGoing, sales.junction);
    await give(now);
    // Pressed twice: the move that stands is the one they meant, though the line is another by it.
    await give(now);
    expect(await moves()).toBe(1);

    const word = (expectedLineHash: string | undefined) => moveShiftReportSale(app, actor("bella"), { shiftId: shifts.bellaCounted, body: {
      transactionId: sales.counted, expectedDecisionId: null, expectedLineHash, word: "not_mine",
    } }, later(2));
    const written = async () => [await versions(shifts.bellaCounted), await count("shift_handin_marks where handin_id = $1", [reports.bellaCounted])];
    const line = await lineOf("bella", shifts.bellaCounted, sales.counted);
    await q(`insert into shift_handin_versions (handin_id, shift_id, version, door, actor_user_id, submitted_at, total_mills, rule_version, pages, lines, report_date)
      select handin_id, shift_id, 3, door, actor_user_id, submitted_at + interval '1 hour', total_mills, rule_version, pages, jsonb_set(lines, '{0,statement}', '"mine"'), report_date
        from shift_handin_versions where handin_id = $1 and version = 2`, [reports.bellaCounted]);
    await q("update shift_handins set current_version = 3 where id = $1", [reports.bellaCounted]);
    await expect(word(line)).rejects.toMatchObject(REFUSED("line_changed"));
    expect(await written()).toEqual([3, 0]);

    const fresh = await lineOf("bella", shifts.bellaCounted, sales.counted);
    const config = { ledgerUrl: app.config.ledgerUrl, ledgerPayoutsKey: app.config.ledgerPayoutsKey };
    Object.assign(app.config, { ledgerUrl: "http://127.0.0.1:1", ledgerPayoutsKey: "test-hash-key" });
    try {
      await expect(word(fresh)).rejects.toMatchObject({ statusCode: 503, reason: "ledger_unavailable" });
    } finally {
      Object.assign(app.config, config);
    }
    expect(await written()).toEqual([3, 0]);
    await word(fresh);
    expect(await written()).toEqual([4, 1]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("a chargeback whose sale counts another amount now is not decided, and a decision made is not asked twice", async (context) => {
    if (!testDb) return context.skip();
    const boss = await reader("boss");
    const event = async () => (await shown("boss", reversalDeductionsQueueBuilder, { state: "all" })).events.find((one) => one.transactionId === made.sales.counted)!;
    const saw = await event();
    const decide = (expectedContentHash: string | undefined) => decideReversalsAs(app, boss, { decisions: [{ reversalId: saw.reversalId, mode: "agency", expectedContentHash }] },
      { actor: { door: "workboard", userId: boss.user.id }, now: later(5), pingLedger: false });
    const rows = () => q("select id, target, state, cancelled_reason from reversal_deductions order by id");
    const before = await rows();
    await q("update payment_reversals set net_mills = net_mills - 20000, gross_mills = gross_mills - 25000 where id = $1", [saw.reversalId]);
    await q("update transactions set creator_net_amount_mills = creator_net_amount_mills - 20000 where id = $1", [made.sales.counted]);
    const fresh = await event();
    expect(fresh.contentHash).not.toBe(saw.contentHash);
    await expect(decide(saw.contentHash)).rejects.toMatchObject(REFUSED("report_changed"));
    expect(await rows()).toEqual(before);
    expect(await decide(fresh.contentHash)).toMatchObject({ changed: true });
    expect(await decide(fresh.contentHash)).toMatchObject({ changed: false });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("a pot that got a sale since the preview posts nothing, and posts what the owner saw", async (context) => {
    if (!testDb) return context.skip();
    const boss = await reader("boss");
    const [pot] = await q<{ id: string }>("select id from pots");
    const potId = Number(pot!.id);
    const tip = async (ref: string) => q(`
      insert into sale_homes (transaction_id, page_id, occurred_at, net_mills, home, reason, pot, shares, rule_version, computed_at)
      select t.id, t.platform_account_id, t.occurred_at, t.creator_net_amount_mills, h.home, h.reason, h.pot, '[]', h.rule_version, h.computed_at from transactions t, sale_homes h where t.id = $1 and h.transaction_id = $2`,
    [await sale(made.sales.postTip, ref, { mills: 20_000 }), made.sales.postTip]);
    const post = (expectedContentHash: string | undefined) => postPotDistribution(app, boss, potId, { formula: { kind: "equal", params: {} }, expectedContentHash }, later(6));
    const given = () => q<{ base: number }>("select base_mills::int as base from pot_distributions order by id");
    await tip("pot-1");
    const saw = (await shown("boss", potDetailBuilder, { potId }))!;
    await tip("pot-2");
    await expect(post(saw.contentHash)).rejects.toMatchObject(REFUSED("report_changed"));
    expect(await given()).toEqual([{ base: 60_000 }]);
    await post((await shown("boss", potDetailBuilder, { potId }))!.contentHash);
    await tip("pot-3");
    await post(undefined);
    expect(await given()).toEqual([{ base: 60_000 }, { base: 40_000 }, { base: 20_000 }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("comes with an answer of the rows alone, and a refusal brings the fresh board", async (context) => {
    if (!testDb) return context.skip();
    await bench.settle();
    expect(await readShiftReport(app, actor("anna"), made.shifts.annaGoing)).not.toHaveProperty("contentHash");
    await setConfigOverride(app.db, { key: "workboardRows", value: "serve", userId: null, groupId: randomUUID() });
    const server = await buildApiServer(app);
    await server.ready();
    try {
      const signedIn = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "anna", password: PASSWORD } });
      const cookie = String([signedIn.headers["set-cookie"]].flat()[0]).split(";")[0]!;
      const url = `/api/v1/shift-reports/${made.shifts.annaGoing}`;
      const read = (await server.inject({ method: "GET", url, headers: { cookie } })).json() as { contentHash?: string; lineHashes?: Record<string, string> };
      expect(read.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(Object.keys(read.lineHashes!)).toContain(String(made.sales.given));
      const refused = await server.inject({ method: "POST", url: `${url}/submit`, headers: { cookie }, payload: { expectedContentHash: "0".repeat(64) } });
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toMatchObject({ reason: "report_changed", message: "Отчёт изменился, посмотрите ещё раз", report: { shift: { id: made.shifts.annaGoing }, board: { phase: "draft" } } });
      // The tab redraws the board of its own rows: it is told from which place on they have what changed.
      expect(refused.headers["x-wb-cursor"]).toEqual(expect.any(String));
    } finally {
      await server.close();
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
