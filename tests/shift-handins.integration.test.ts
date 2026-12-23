import { createServer } from "node:http";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { agentShiftReportChecksResponseSchema, agentShiftReportsFeedResponseSchema, saleDisputeResponseSchema, shiftReportConfirmResponseSchema, shiftReportResponseSchema } from "@agency_hub_core/contracts";
import {
  assignUserToPage, createFanslyPage, createModel, ensureHandin, findTestOwnerLogin, insertAgentKey, insertHandinCandidate, insertHandinVersion, insertOffPlatform,
  openMatter, setHandinPhase, syncShiftRows, type Database, type HandinVersionLine, type HandinVersionOffPlatform,
} from "@agency_hub_core/db";
import { sha256Hex } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { AGENT_KEY_TOKEN_PREFIX, createUserAccount, setUserPassword, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { moveShiftReportSale } from "../apps/runtime/src/services/sale-moves.ts";
import { SALE_RULE } from "../apps/runtime/src/services/sale-rule.ts";
import { seedSandbox } from "../apps/runtime/src/services/sandbox/seed.ts";
import { decideGoneReport, settleGoneShifts, syncGoneMatters } from "../apps/runtime/src/services/shift-handin-check.ts";
import { runShiftReportMatters } from "../apps/runtime/src/services/shift-handin-matters.ts";
import { readHandinVersionPosts } from "../apps/runtime/src/services/shift-handins.ts";
import { confirmShiftReport } from "../apps/runtime/src/services/shift-report-board.ts";
import { syncShiftRowsSince } from "../apps/runtime/src/services/shift-rows.ts";
import type { HandinPersonActor } from "../apps/runtime/src/services/shift-report-draft.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { issueDeviceTokenForUserId } from "./helpers/device-credentials.ts";
import { listenOnLoopback } from "./helpers/network.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";
import { draftAgainForTest, editingSession, insertReviewerAgentKey } from "./helpers/shift-report-hand-in.ts";

// Отчёт смены (ecosystem package F): who reads and who writes a shift's report.
// The person hands in their own shift, only with their switch on, by their
// session or their extension's narrow token; a colleague on the page and a team
// lead read the handed-in version and change nothing; a chatter of another page
// is refused; an agent key writes only with write:shift_reports, hands in only
// with the message and a sender who is the person. Money-adjacent: required.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const SENDER = 700_000_111;
const KEYS = {
  none: `${AGENT_KEY_TOKEN_PREFIX}shift-no-capability`,
  writer: `${AGENT_KEY_TOKEN_PREFIX}shift-writer-key`,
  // Issued in the last test only: a key that reviews makes every later hand-in wait for its check.
  reviewer: `${AGENT_KEY_TOKEN_PREFIX}shift-reviewer-key`,
  ledger: `${AGENT_KEY_TOKEN_PREFIX}shift-ledger-key`,
} as const;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
const cookies: Record<string, string> = {};
let extensionToken = "";
let shiftA = 0;
let shiftOff = 0;

const rawSession = (who: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: Record<string, unknown>) =>
  server!.inject({ method, url, headers: { cookie: cookies[who]! }, ...(payload ? { payload } : {}) });
const asSession = editingSession(rawSession);
const asKey = (key: keyof typeof KEYS, method: "GET" | "POST", url: string, payload?: Record<string, unknown>) =>
  server!.inject({ method, url, headers: { authorization: `Bearer ${KEYS[key]}` }, ...(payload ? { payload } : {}) });

async function insertShift(userId: number, page: string, startedAt: string, endedAt: string): Promise<number> {
  const result = await testDb!.pool.query(
    `insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages)
     values ($1, 'closed', $2::timestamptz, $3::timestamptz, 400, 300, $4::date, $5::jsonb) returning id`,
    [userId, startedAt, endedAt, startedAt.slice(0, 10), JSON.stringify([{ pageLabel: page, activeMinutes: 400, messages: 300, salesFrom: startedAt }])],
  );
  return Number(result.rows[0].id);
}

// ── A counted report whose shift is gone (PR-H1): never cancelled by the server, the owner's word ────────────────

let goneDay = 0;
/** A closed shift (anna's unless named) on mia-1, a day of its own from 15.11 on. */
async function goneShift(userId?: number): Promise<number> {
  const day = new Date(Date.UTC(2026, 10, 15 + goneDay++)).toISOString().slice(0, 10);
  return insertShift(userId ?? await fixtureUserId(app, "anna"), "mia-1", `${day}T15:00:00Z`, `${day}T23:00:00Z`);
}
async function goneSale(ref: string, netMills: number, pageLabel = "mia-1"): Promise<number> {
  const page = (await testDb!.pool.query("select id from pages where label = $1", [pageLabel])).rows[0].id;
  return Number((await testDb!.pool.query(
    `insert into transactions (platform_account_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
       gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, platform_fee_mills, occurred_at, source, currency)
     values ($1, $2, 'tip', 'tip', 'posted', 'ok', $3::bigint + 2000, $3::bigint + 2000, $3, 2000, '2026-11-15T19:00:00Z', 'fansly:rest', 'USD') returning id`,
    [page, ref, netMills],
  )).rows[0].id);
}
const goneLine = (transactionId: number, amountMills: number, pageLabel = "mia-1"): HandinVersionLine => ({
  transactionId, offPlatformId: null, group: "mine", pageLabel, kind: "tip", occurredAt: "2026-11-15T19:00:00.000Z", netMills: amountMills,
  rule: { home: "shift", reason: "holder", shareMills: amountMills, toUserId: null, senderUserId: null }, alreadyIn: null, statement: null,
  shareWithUserId: null, note: null, amountMills, added: false, disputed: false,
});
/** Whose report: anna's login with no person stored, unless named. */
type GoneWho = { userId: number; personId: number | null };
async function goneHandin(shiftId: number, who?: GoneWho) {
  const reportDate = String((await testDb!.pool.query("select to_char(report_date, 'YYYY-MM-DD') as d from shifts where id = $1", [shiftId])).rows[0].d);
  const { userId, personId } = who ?? { userId: await fixtureUserId(app, "anna"), personId: null };
  return { handin: await ensureHandin(app.db as unknown as Database, { shiftId, userId, personId, reportDate }), reportDate };
}
/**
 * A report counted at a version of these lines (made in the test database, as the board would): its version number. Its
 * pages' sums from the lines and the confirmed «мимо площадки»; `totalMills` on a page of its own when no line names one.
 */
async function goneCounted(
  shiftId: number,
  lines: HandinVersionLine[],
  dayPaid: boolean | null = null,
  options: { who?: GoneWho; offPlatform?: HandinVersionOffPlatform[]; page?: { pageLabel: string; amountMills: number } } = {},
): Promise<number> {
  const db = app.db as unknown as Database;
  const { handin, reportDate } = await goneHandin(shiftId, options.who);
  const offPlatform = options.offPlatform ?? [];
  const sums = new Map<string, number>();
  for (const one of [...lines, ...offPlatform.filter((line) => line.state === "confirmed")]) {
    sums.set(one.pageLabel ?? "mia-1", (sums.get(one.pageLabel ?? "mia-1") ?? 0) + one.amountMills);
  }
  if (options.page !== undefined) sums.set(options.page.pageLabel, (sums.get(options.page.pageLabel) ?? 0) + options.page.amountMills);
  if (sums.size === 0) sums.set("mia-1", 0);
  const pages = [...sums].map(([pageLabel, amountMills]) => ({ pageLabel, amountMills }));
  const made = await insertHandinVersion(db, {
    handin, door: "workboard", actorUserId: handin.userId, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null,
    totalMills: pages.reduce((sum, one) => sum + one.amountMills, 0), pages, lines, offPlatform, comment: "", modelComments: {}, dayPaid,
    ruleVersion: SALE_RULE.version, reportDate, at: new Date(),
  });
  await setHandinPhase(db, { handinId: handin.id, phase: "counted", at: new Date() });
  return made.version;
}
/** A hand-in still checked: a candidate made `agoMs` ago (of these lines, if any), the report in «Проверка». Its id. */
async function goneCandidate(shiftId: number, agoMs = 0, lines: HandinVersionLine[] = []): Promise<number> {
  const db = app.db as unknown as Database;
  const handin = (await goneHandin(shiftId)).handin;
  const at = new Date(Date.now() - agoMs);
  const sums = new Map<string, number>();
  for (const one of lines) sums.set(one.pageLabel!, (sums.get(one.pageLabel!) ?? 0) + one.amountMills);
  const candidate = await insertHandinCandidate(db, {
    handinId: handin.id, door: "workboard", actorUserId: handin.userId, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null, cutoffAt: at,
    totalMills: lines.reduce((sum, one) => sum + one.amountMills, 0), pages: [...sums].map(([pageLabel, amountMills]) => ({ pageLabel, amountMills })),
    lines, offPlatform: [], comment: "", modelComments: {}, ruleVersion: SALE_RULE.version, hubCheck: [], expectedReviewerPersonId: null, at,
  });
  await setHandinPhase(db, { handinId: handin.id, phase: "checking", at });
  return candidate.id;
}
const goneDrop = (...shiftIds: number[]) => testDb!.pool.query("update shifts set state = 'dropped' where id = any($1::bigint[])", [shiftIds]);
const goneMerge = (from: number[], into: number) =>
  testDb!.pool.query("update shifts set state = 'merged', merged_into = $2 where id = any($1::bigint[])", [from, into]);
const openCandidates = async (shiftId: number) => Number((await testDb!.pool.query(
  "select count(*)::int as n from shift_handin_candidates c join shift_handins h on h.id = c.handin_id where h.shift_id = $1 and c.superseded_at is null and c.confirmed_at is null",
  [shiftId],
)).rows[0].n);
/** The owner's full cookie session as the service reads it (the route's `owner-session`). */
const ownerPrincipal = async () => ({
  authMethod: "session", user: { id: await fixtureUserId(app, "boss"), role: "owner", username: "boss" }, assignedPageIds: [],
}) as unknown as HumanAuthPrincipal;
const goneRow = async (shiftId: number) => (await testDb!.pool.query(
  "select current_version, phase, fixing_from, gone_kept_version from shift_handins where shift_id = $1", [shiftId],
)).rows[0] as { current_version: number | null; phase: string; fixing_from: string | null; gone_kept_version: number | null } | undefined;
const goneMatter = async (kind: "gone_counted" | "shift_cancelled" | "missing", shiftId: number) => (await testDb!.pool.query(
  "select state, closed_how, owner_role, owner_user_id::int as owner_user_id, money, evidence, title from matters where reason_key = $1", [`shift.report.${kind}:${shiftId}`],
)).rows[0] as {
  state: string; closed_how: string | null; owner_role: string | null; owner_user_id: number | null; money: boolean; evidence: Record<string, unknown>; title: string;
} | undefined;
/** The person a login is linked to now. */
const personOfLogin = async (userId: number) => Number((await testDb!.pool.query("select person_id from person_logins where user_id = $1", [userId])).rows[0].person_id);
/** A shift's report day, as the ledger is asked of it. */
const reportDayOf = async (shiftId: number) => String((await testDb!.pool.query("select to_char(report_date, 'YYYY-MM-DD') as d from shift_handins where shift_id = $1", [shiftId])).rows[0].d);
/**
 * The agency ledger's payouts answered by a fake on the loopback for the length of `run` (`paid` — the people's days,
 * each paid in full; `meanwhile` — what happens while it answers): how many times it was asked. Null — no loopback here.
 */
async function withFakeLedger(
  input: { paid?: Array<{ slug: string; day: string; mills: number }>; meanwhile?: () => Promise<unknown> },
  run: () => Promise<void>,
): Promise<number | null> {
  let asked = 0;
  const ledger = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://ledger.test");
    if (url.pathname !== "/v1/payouts") {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "not found" }));
      return;
    }
    asked += 1;
    const day = url.searchParams.get("from") ?? "";
    // Answered whatever `meanwhile` does: a fake that never answers would hang the test, never fail it.
    void Promise.resolve().then(() => input.meanwhile?.()).catch(() => undefined).then(() => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        from: day, to: url.searchParams.get("to") ?? day, accrualFrom: "2026-11-02", generatedAt: new Date().toISOString(),
        people: (input.paid ?? []).map((one) => ({
          slug: one.slug, name: one.slug, aliases: [], status: "active", days: [{ date: one.day, model: "mia", amountMicros: one.mills * 1_000, worked: true, source: "hub" }],
          accruedMicros: one.mills * 1_000, paidMicros: one.mills * 1_000, balanceMicros: 0, toPayMicros: 0, oldestUnpaidDate: null, unpaidDays: [],
        })),
        checks: { stale: false, lastSheetsCollectAt: null, lastRebuildAt: null },
      }));
    });
  });
  const address = await listenOnLoopback(ledger, "the fake agency ledger");
  if (!address) return null;
  const config = { ledgerUrl: app.config.ledgerUrl, ledgerPayoutsKey: app.config.ledgerPayoutsKey };
  Object.assign(app.config, { ledgerUrl: `http://${address.host}:${address.port}`, ledgerPayoutsKey: "test-fake-ledger-key" });
  try {
    await run();
  } finally {
    Object.assign(app.config, config);
    await new Promise<void>((resolve) => ledger.close(() => resolve()));
  }
  return asked;
}
const decideAs = (who: string, shiftId: number, decision: "keep" | "cancel", version: number) =>
  rawSession(who, "POST", `/api/v1/team/shift-reports/${shiftId}/gone-decision`, { decision, version });
const readAs = async (who: string, shiftId: number) => shiftReportResponseSchema.parse((await rawSession(who, "GET", `/api/v1/shift-reports/${shiftId}`)).json());

describe("the shift report: who reads, who writes", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "boss", role: "owner", password: "boss-password-for-tests" }, { source: "cli" });
    await createUserAccount(app, { username: "lead", role: "team_lead", password: "lead-password-for-tests" }, { source: "cli" });
    for (const name of ["anna", "bella", "cora", "dina"]) {
      await createUserAccount(app, { username: name, role: "chatter" }, { source: "cli" });
      await setUserPassword(app, { userId: await fixtureUserId(app, name), password: `${name}-password-for-tests` }, { source: "cli" });
    }
    const model = await createModel(app.db, { slug: "mia", name: "Mia" });
    const one = (await createFanslyPage(app.db, { modelId: model!.id, label: "mia-1" }))!.id;
    const two = (await createFanslyPage(app.db, { modelId: model!.id, label: "mia-2" }))!.id;
    for (const [name, page] of [["anna", one], ["bella", one], ["cora", two], ["dina", one], ["lead", one]] as const) {
      await assignUserToPage(app.db, await fixtureUserId(app, name), page);
    }
    const owner = await fixtureUserId(app, "boss");
    const grants: Record<"none" | "writer" | "ledger", string[]> = { none: ["read:team"], writer: ["write:shift_reports"], ledger: ["read:team", "read:money"] };
    for (const [name, token] of Object.entries(KEYS).filter(([key]) => key !== "reviewer") as ["none" | "writer" | "ledger", string][]) {
      await insertAgentKey(testDb.db, {
        name: `shift-${name}`,
        keyPrefix: token.slice(0, AGENT_KEY_TOKEN_PREFIX.length + 6),
        keyDigest: sha256Hex(token),
        capabilities: grants[name] as never,
        pageIds: [one, two],
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        createdBy: owner,
      });
    }
    server = await buildApiServer(app);
    await server.ready();
    for (const user of ["boss", "lead", "anna", "bella", "cora", "dina"]) {
      const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: user, password: `${user}-password-for-tests` } });
      expect(login.statusCode, login.body).toBe(200);
      const header = login.headers["set-cookie"];
      cookies[user] = String(Array.isArray(header) ? header[0] : header).split(";")[0]!;
    }
    // The people: anna and bella hand their shifts in in Hub, dina does not (her switch is off).
    const person = async (code: string, rights: string[], telegram?: number) => {
      const created = await asSession("boss", "POST", "/api/v1/admin/people", {
        code, displayName: code, role: "chatter", state: "working", rights,
        ...(telegram === undefined ? {} : { telegram: { userId: telegram } }),
        logins: { add: [await fixtureUserId(app, code)] },
      });
      expect(created.statusCode, created.body).toBe(200);
    };
    await person("anna", ["submits_shift"], SENDER);
    await person("bella", ["submits_shift"]);
    await person("cora", ["submits_shift"]);
    await person("dina", []);
    await testDb.pool.query("insert into person_working_pages (person_id, page_id, position) select id, $1, 0 from people where code in ('anna','bella','dina')", [one]);
    // The switch was turned on before the shifts.
    await testDb.pool.query("update person_rights set granted_at = '2026-11-01T00:00:00Z'");
    shiftA = await insertShift(await fixtureUserId(app, "anna"), "mia-1", "2026-11-10T15:00:00Z", "2026-11-10T23:00:00Z");
    shiftOff = await insertShift(await fixtureUserId(app, "dina"), "mia-1", "2026-11-09T15:00:00Z", "2026-11-09T23:00:00Z");
    extensionToken = (await issueDeviceTokenForUserId(app, { userId: await fixtureUserId(app, "anna"), label: "ext", clientProfile: "chat-extension" })).token;
  }, 180_000);

  afterAll(async () => {
    await server?.close();
    await testDb?.stop();
  });

  it("lets the person hand in a candidate and confirm it into a version, each confirmation a new version", async (context) => {
    if (!testDb) return context.skip();
    const own = shiftReportResponseSchema.parse((await asSession("anna", "GET", `/api/v1/shift-reports/${shiftA}`)).json());
    expect(own).toMatchObject({ access: "own", enabled: true, canEdit: true, state: "open", latest: null });
    expect(own.board).toMatchObject({ phase: "draft", chip: "Черновик", candidate: null, canConfirm: false });
    expect((await asSession("anna", "PUT", `/api/v1/shift-reports/${shiftA}/comment`, { comment: "фан ждёт ответа" })).statusCode).toBe(200);
    const off = await asSession("anna", "POST", `/api/v1/shift-reports/${shiftA}/off-platform`, { amountMills: 50_000, fromWhom: "фан", whatFor: "кастом" });
    expect(off.statusCode, off.body).toBe(200);
    // «Сдать смену» records a candidate and makes no version; nothing checks this shift, so it waits for «Подтверждаю».
    const handed = shiftReportResponseSchema.parse((await asSession("anna", "POST", `/api/v1/shift-reports/${shiftA}/submit`)).json());
    expect(handed).toMatchObject({ state: "open", latest: null });
    expect(handed.board).toMatchObject({ phase: "confirm", canConfirm: true, candidate: { number: 1, door: "workboard", superseded: false } });
    expect((await testDb.pool.query("select count(*)::int as n from shift_handin_versions")).rows[0].n).toBe(0);
    // A candidate is never changed, and never deleted.
    await expect(testDb.pool.query("update shift_handin_candidates set total_mills = 1")).rejects.toThrow(/immutable/);
    await expect(testDb.pool.query("delete from shift_handin_candidates")).rejects.toThrow(/never deleted/);
    const first = shiftReportConfirmResponseSchema.parse((await asSession("anna", "POST", `/api/v1/shift-reports/${shiftA}/confirm`, { candidateId: handed.board!.candidate!.id })).json());
    expect(first).toMatchObject({ confirmed: true, refused: null });
    expect(first.report.state).toBe("submitted");
    expect(first.report.latest).toMatchObject({ version: 1, door: "workboard" });
    expect(first.report.board?.phase).toBe("counted");
    // «Мимо площадки» is shown, never summed.
    expect(first.report.view?.offPlatform).toEqual([expect.objectContaining({ amountMills: 50_000, state: "pending" })]);
    expect(first.report.view?.totalMills).toBe(0);
    // The extension's narrow token is the same person through the other door: «Исправить», «Сдать заново», «Подтверждаю».
    const ext = (method: "POST", url: string, payload?: Record<string, unknown>) =>
      server!.inject({ method, url, headers: { authorization: `Bearer ${extensionToken}` }, ...(payload ? { payload } : {}) });
    await draftAgainForTest(shiftA);
    const again = shiftReportResponseSchema.parse((await ext("POST", `/api/v1/shift-reports/${shiftA}/submit`)).json());
    expect(again.board?.candidate?.number).toBe(2);
    // The first candidate is superseded: signing it is refused with the fresh board, and nothing is made.
    const stale = shiftReportConfirmResponseSchema.parse((await ext("POST", `/api/v1/shift-reports/${shiftA}/confirm`, { candidateId: handed.board!.candidate!.id })).json());
    expect(stale).toMatchObject({ confirmed: false, refused: "superseded" });
    expect(stale.report.board?.candidate?.number).toBe(2);
    const second = shiftReportConfirmResponseSchema.parse((await ext("POST", `/api/v1/shift-reports/${shiftA}/confirm`, { candidateId: again.board!.candidate!.id })).json());
    expect(second.report.latest).toMatchObject({ version: 2, door: "extension" });
    const versions = await testDb.pool.query("select version from shift_handin_versions order by version");
    expect(versions.rows.map((row: { version: number }) => Number(row.version))).toEqual([1, 2]);
    // A version is never changed, and never deleted.
    await expect(testDb.pool.query("update shift_handin_versions set total_mills = 1")).rejects.toThrow(/immutable/);
    await expect(testDb.pool.query("delete from shift_handin_versions")).rejects.toThrow(/immutable/);
  });

  it("lets a colleague of the page and a team lead read the version handed in, and change nothing", async (context) => {
    if (!testDb) return context.skip();
    for (const who of ["bella", "lead"]) {
      const read = await asSession(who, "GET", `/api/v1/shift-reports/${shiftA}`);
      expect(read.statusCode, read.body).toBe(200);
      const report = shiftReportResponseSchema.parse(read.json());
      expect(report).toMatchObject({ access: "read", canEdit: false, posts: [], colleagues: [] });
      expect(report.view?.source).toBe("version");
      // What the person says came past the platform is the person's and the owner's, not a colleague's.
      expect(report.view?.offPlatform).toEqual([]);
      expect((await asSession(who, "PUT", `/api/v1/shift-reports/${shiftA}/comment`, { comment: "x" })).statusCode).toBe(403);
      expect((await asSession(who, "POST", `/api/v1/shift-reports/${shiftA}/submit`)).statusCode).toBe(403);
      expect((await asSession(who, "POST", `/api/v1/shift-reports/${shiftA}/off-platform`, { amountMills: 1_000, fromWhom: "x", whatFor: "y" })).statusCode).toBe(403);
      // Nor confirm it, reopen it or answer a card on it: only the person.
      expect((await asSession(who, "POST", `/api/v1/shift-reports/${shiftA}/confirm`, { candidateId: 1 })).statusCode).toBe(403);
      expect((await asSession(who, "POST", `/api/v1/shift-reports/${shiftA}/reopen`)).statusCode).toBe(403);
      expect(report.board?.canConfirm ?? false).toBe(false);
    }
    const owner = shiftReportResponseSchema.parse((await asSession("boss", "GET", `/api/v1/shift-reports/${shiftA}`)).json());
    expect(owner.access).toBe("read");
    expect(owner.view?.offPlatform).toHaveLength(1);
    expect((await asSession("boss", "POST", `/api/v1/shift-reports/${shiftA}/submit`)).statusCode).toBe(403);
  });

  it("refuses a chatter of another page", async (context) => {
    if (!testDb) return context.skip();
    expect((await asSession("cora", "GET", `/api/v1/shift-reports/${shiftA}`)).statusCode).toBe(403);
    const list = await asSession("cora", "GET", `/api/v1/shift-reports?from=2026-11-09&to=2026-11-11&userId=${await fixtureUserId(app, "anna")}`);
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().shifts).toEqual([]);
  });

  it("changes nothing for a person whose switch is off", async (context) => {
    if (!testDb) return context.skip();
    expect((await asSession("dina", "PUT", `/api/v1/shift-reports/${shiftOff}/comment`, { comment: "x" })).statusCode).toBe(403);
    expect((await asSession("dina", "POST", `/api/v1/shift-reports/${shiftOff}/submit`)).statusCode).toBe(403);
    const list = await asSession("dina", "GET", "/api/v1/shift-reports?from=2026-11-08&to=2026-11-11");
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json()).toMatchObject({ enabled: false, enabledSince: null, shifts: [] });
  });

  it("lets an agent key write only with write:shift_reports, and hand in only with the message and the person as its sender", async (context) => {
    if (!testDb) return context.skip();
    const draft = `/api/v1/agent/shift-reports/draft?shiftId=${shiftA}`;
    expect((await asKey("none", "GET", draft)).statusCode).toBe(403);
    expect((await asKey("none", "POST", "/api/v1/agent/shift-reports/submit", { shiftId: shiftA, telegramUserId: SENDER, sourceRef: "chat:1" })).statusCode).toBe(403);
    const read = await asKey("writer", "GET", `/api/v1/agent/shift-reports/draft?telegramUserId=${SENDER}`);
    expect(read.statusCode, read.body).toBe(200);
    expect(shiftReportResponseSchema.parse(read.json()).shift.id).toBe(shiftA);
    // No message: refused.
    expect((await asKey("writer", "POST", "/api/v1/agent/shift-reports/submit", { shiftId: shiftA, telegramUserId: SENDER })).statusCode).toBe(400);
    // A sender who is not the person: refused, and nothing written.
    const stranger = await asKey("writer", "POST", "/api/v1/agent/shift-reports/submit", { shiftId: shiftA, telegramUserId: SENDER + 1, sourceRef: "chat:2" });
    expect(stranger.statusCode).toBe(409);
    expect(stranger.json().reason).toBe("sender_not_person");
    expect((await asKey("writer", "POST", "/api/v1/agent/shift-reports/comment", { shiftId: shiftA, comment: "x", telegramUserId: SENDER + 1 })).statusCode).toBe(409);
    // Counted: the agent cannot hand it in again until the person reopens it («Исправить» is the person's).
    expect((await asKey("writer", "POST", "/api/v1/agent/shift-reports/submit", { shiftId: shiftA, telegramUserId: SENDER, sourceRef: "chat:3" })).statusCode).toBe(409);
    await draftAgainForTest(shiftA);
    const versionsBefore = (await testDb.pool.query("select count(*)::int as n from shift_handin_versions")).rows[0].n as number;
    const done = await asKey("writer", "POST", "/api/v1/agent/shift-reports/submit", { shiftId: shiftA, telegramUserId: SENDER, sourceRef: "chat:3" });
    expect(done.statusCode, done.body).toBe(200);
    // «Со слов» records a candidate: no version, the person still confirms on the board.
    expect(shiftReportResponseSchema.parse(done.json()).board).toMatchObject({ phase: "confirm", candidate: { door: "telegram" } });
    expect((await testDb.pool.query("select count(*)::int as n from shift_handin_versions")).rows[0].n).toBe(versionsBefore);
    const stored = await testDb.pool.query("select id, door, telegram_message_ref, telegram_sender_id from shift_handin_candidates order by id desc limit 1");
    expect(stored.rows[0]).toMatchObject({ door: "telegram", telegram_message_ref: "chat:3" });
    expect(Number(stored.rows[0].telegram_sender_id)).toBe(SENDER);
    // No agent door confirms.
    expect((await asKey("writer", "POST", "/api/v1/agent/shift-reports/confirm", { shiftId: shiftA, candidateId: Number(stored.rows[0].id) })).statusCode).toBe(404);
    const confirmed = await asSession("anna", "POST", `/api/v1/shift-reports/${shiftA}/confirm`, { candidateId: Number(stored.rows[0].id) });
    expect(shiftReportConfirmResponseSchema.parse(confirmed.json()).confirmed).toBe(true);
    // The ledger's feed needs read:team and read:money.
    expect((await asKey("writer", "GET", "/api/v1/agent/shift-reports")).statusCode).toBe(403);
  });

  it("offers and takes a sale by hand only on a page the person may open", async (context) => {
    if (!testDb) return context.skip();
    const bellaId = await fixtureUserId(app, "bella");
    const sale = async (page: string, ref: string, withHome = true) => {
      const pageId = (await testDb!.pool.query("select id from pages where label = $1", [page])).rows[0].id;
      const inserted = await testDb!.pool.query(
        `insert into transactions (platform_account_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
           gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, platform_fee_mills, occurred_at, source, currency)
         values ($1, $2, 'subscription', 'subscription', 'posted', 'ok', 20000, 20000, 16000, 4000, now() - interval '1 hour', 'fansly:rest', 'USD')
         returning id, occurred_at`,
        [pageId, ref],
      );
      const txId = Number(inserted.rows[0].id);
      if (withHome) {
        await testDb!.pool.query(
          `insert into sale_homes (transaction_id, page_id, occurred_at, net_mills, home, reason, shares, rule_version, computed_at)
           values ($1, $2, $3, 16000, 'shift', 'one_shift', $4::jsonb, '2026-11-12.1', now())`,
          [txId, pageId, inserted.rows[0].occurred_at, JSON.stringify([{ userId: bellaId, workRef: "shift:bella", shiftId: null, mills: 16_000 }])],
        );
      }
      return txId;
    };
    const open = await sale("mia-1", "tx-claim-open");
    const uncomputed = await sale("mia-1", "tx-claim-uncomputed", false);
    const closed = await sale("mia-2", "tx-claim-closed");
    const offered = await asSession("anna", "GET", `/api/v1/shift-reports/${shiftA}/claimable`);
    expect(offered.statusCode, offered.body).toBe(200);
    const ids = offered.json().sales.map((one: { transactionId: number }) => one.transactionId);
    expect(ids).toContain(open);
    expect(ids).not.toContain(uncomputed);
    expect(ids).not.toContain(closed);
    // A page the person may not open: never taken, by the session or «со слов».
    const refused = await asSession("anna", "PUT", `/api/v1/shift-reports/${shiftA}/lines/${closed}`, { statement: "mine", note: "моя договорённость" });
    expect(refused.statusCode).toBe(404);
    expect((await asKey("writer", "POST", "/api/v1/agent/shift-reports/line", {
      shiftId: shiftA, transactionId: closed, statement: "mine", note: "со слов", telegramUserId: SENDER,
    })).statusCode).toBe(404);
    // «Моё» needs a line of why.
    expect((await asSession("anna", "PUT", `/api/v1/shift-reports/${shiftA}/lines/${open}`, { statement: "mine" })).statusCode).toBe(400);
    const taken = await asSession("anna", "PUT", `/api/v1/shift-reports/${shiftA}/lines/${open}`, { statement: "mine", note: "фан мой, договорились вчера" });
    expect(taken.statusCode, taken.body).toBe(200);
    const report = shiftReportResponseSchema.parse((await asSession("anna", "GET", `/api/v1/shift-reports/${shiftA}`)).json());
    // Its home is not computed yet: the «моё» is disputed — it claims the net and counts nothing until settled (review R2b-2).
    expect(report.view?.lines.find((line) => line.transactionId === open)).toMatchObject({ group: "mine", added: true, statement: "mine", amountMills: 0, claimedMills: 16_000, disputed: true });
    expect(report.view?.lines.some((line) => line.transactionId === closed)).toBe(false);
    // A colleague of the page cannot take it for the person, nor list it.
    expect((await asSession("bella", "GET", `/api/v1/shift-reports/${shiftA}/claimable`)).statusCode).toBe(403);
  });

  it("lets Gengar check a candidate and propose, never confirm; the ledger's feed never sees a candidate or a card", async (context) => {
    if (!testDb) return context.skip();
    const [one] = (await testDb.pool.query("select id from pages where label = 'mia-1'")).rows.map((row: { id: string }) => Number(row.id));
    await insertReviewerAgentKey(testDb.db, {
      name: "shift-reviewer", token: KEYS.reviewer, pageIds: [one!], createdBy: await fixtureUserId(app, "boss"),
    });
    const feed = async () => agentShiftReportsFeedResponseSchema.parse((await asKey("ledger", "GET", "/api/v1/agent/shift-reports")).json());
    const fedBefore = (await feed()).reports.filter((report) => report.shiftId === shiftA);
    // The test before took a sale by hand: the report is already in «Правка» (its words change only there).
    const phase = shiftReportResponseSchema.parse((await asSession("anna", "GET", `/api/v1/shift-reports/${shiftA}`)).json()).board?.phase;
    if (phase === "counted" || phase === "confirm") await draftAgainForTest(shiftA);
    expect(shiftReportResponseSchema.parse((await asSession("anna", "GET", `/api/v1/shift-reports/${shiftA}`)).json()).board?.phase).toBe("fixing");
    const handed = shiftReportResponseSchema.parse((await asSession("anna", "POST", `/api/v1/shift-reports/${shiftA}/submit`)).json());
    // A key reviews the shift's page: the report waits for its check.
    expect(handed.board).toMatchObject({ phase: "checking", chip: "Проверка", canConfirm: false, candidate: { gengar: { state: "reading" } } });
    const candidateId = handed.board!.candidate!.id;
    expect(shiftReportConfirmResponseSchema.parse((await asSession("anna", "POST", `/api/v1/shift-reports/${shiftA}/confirm`, { candidateId })).json()))
      .toMatchObject({ confirmed: false, refused: "not_ready" });
    // The reviewer reads the candidates waiting for it; the writer key does not.
    expect((await asKey("writer", "GET", "/api/v1/agent/shift-reports/checks")).statusCode).toBe(403);
    const checks = agentShiftReportChecksResponseSchema.parse((await asKey("reviewer", "GET", "/api/v1/agent/shift-reports/checks")).json());
    const check = checks.checks.find((one) => one.candidateId === candidateId);
    expect(check).toBeDefined();
    // A proposal names a sale of the candidate and a legal word.
    const outside = await asKey("reviewer", "POST", `/api/v1/agent/shift-reports/checks/${candidateId}`, {
      proposals: [{ transactionId: 987_654_321, kind: "note", note: "x", why: "y" }],
    });
    expect(outside.statusCode).toBe(400);
    expect(outside.json().reason).toBe("not_in_candidate");
    const sale = check!.lines[0]?.transactionId;
    const answer = await asKey("reviewer", "POST", `/api/v1/agent/shift-reports/checks/${candidateId}`, {
      proposals: sale === undefined ? [] : [{ transactionId: sale, kind: "note", note: "голосовое", why: "Фан просил голосовое в 19:10." }],
    });
    expect(answer.statusCode, answer.body).toBe(200);
    // Both checks are in: the person confirms now. The reviewer has no confirm.
    const board = shiftReportResponseSchema.parse((await asSession("anna", "GET", `/api/v1/shift-reports/${shiftA}`)).json()).board!;
    expect(board).toMatchObject({ phase: "confirm", canConfirm: true });
    expect((await asKey("reviewer", "POST", "/api/v1/agent/shift-reports/confirm", { shiftId: shiftA, candidateId })).statusCode).toBe(404);
    // Neither the candidate nor the card reached the ledger's feed.
    const fedChecked = (await feed()).reports.filter((report) => report.shiftId === shiftA);
    expect(fedChecked.map((report) => report.id)).toEqual(fedBefore.map((report) => report.id));
    expect(JSON.stringify(await feed())).not.toContain("Фан просил голосовое");
    const confirmed = shiftReportConfirmResponseSchema.parse((await asSession("anna", "POST", `/api/v1/shift-reports/${shiftA}/confirm`, { candidateId })).json());
    expect(confirmed.confirmed).toBe(true);
    // The version reached it, and only the version: one more report, a version's id.
    const fedAfter = (await feed()).reports.filter((report) => report.shiftId === shiftA);
    expect(fedAfter).toHaveLength(fedBefore.length + 1);
    const versionIds = (await testDb.pool.query("select v.id from shift_handin_versions v join shift_handins h on h.id = v.handin_id where h.shift_id = $1", [shiftA]))
      .rows.map((row: { id: string }) => Number(row.id));
    expect(fedAfter.map((report) => report.id).sort()).toEqual(versionIds.sort());
  });

  it("keeps what the site showed and Hub does not hold, journaled first; matches it when the sale arrives; the decider hears after 48 hours", async (context) => {
    if (!testDb) return context.skip();
    const ext = (payload: Record<string, unknown>) =>
      server!.inject({ method: "POST", url: "/api/v1/client/sale-sightings", headers: { authorization: `Bearer ${extensionToken}` }, payload });
    const row = { platformRef: "981336977431290668", kind: "tip", occurredAt: "2026-11-10T18:30:00.000Z", grossMills: null, netMills: 12_000, fanRef: "778899", fanName: "wren" };
    // A cookie session is not the extension.
    expect((await asSession("anna", "POST", "/api/v1/client/sale-sightings", { pageLabel: "mia-1", rows: [row] })).statusCode).toBe(403);
    const first = await ext({ pageLabel: "mia-1", rows: [row] });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({ kept: 1, known: 0 });
    // Again: one sighting, one journal row.
    expect((await ext({ pageLabel: "mia-1", rows: [row] })).json()).toMatchObject({ kept: 1 });
    expect((await testDb.pool.query("select count(*)::int as n from sale_sightings where platform_ref = $1", [row.platformRef])).rows[0].n).toBe(1);
    expect((await testDb.pool.query("select count(*)::int as n from observations where kind = 'client.sale_sightings.v1'")).rows[0].n).toBe(1);
    // A page the token may not work is refused.
    expect((await ext({ pageLabel: "mia-2", rows: [row] })).statusCode).toBe(404);

    // Unmatched for 48 hours: the decider's matter.
    await testDb.pool.query("update sale_sightings set first_seen_at = now() - interval '49 hours' where platform_ref = $1", [row.platformRef]);
    const { runShiftReportBoardPass } = await import("../apps/runtime/src/services/shift-report-board.ts");
    await runShiftReportBoardPass(app);
    const opened = await testDb.pool.query("select state from matters where kind = 'shift.report.sighting_unmatched'");
    expect(opened.rows).toEqual([{ state: "open" }]);

    // The sale arrives in Hub: the sighting is matched and the matter closes.
    const pageId = (await testDb.pool.query("select id from pages where label = 'mia-1'")).rows[0].id;
    await testDb.pool.query(
      `insert into transactions (platform_account_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
         gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, platform_fee_mills, occurred_at, source, currency)
       values ($1, $2, 'tip', 'tip', 'posted', 'ok', 15000, 15000, 12000, 3000, '2026-11-10T18:30:00Z', 'fansly:rest', 'USD')`,
      [pageId, row.platformRef],
    );
    await runShiftReportBoardPass(app);
    const sighting = await testDb.pool.query("select matched_transaction_id is not null as matched from sale_sightings where platform_ref = $1", [row.platformRef]);
    expect(sighting.rows[0].matched).toBe(true);
    expect((await testDb.pool.query("select state from matters where kind = 'shift.report.sighting_unmatched'")).rows).toEqual([{ state: "closed" }]);
    // Hub holds it now: the site showing it again keeps nothing.
    expect((await ext({ pageLabel: "mia-1", rows: [row] })).json()).toMatchObject({ kept: 0, known: 1 });
  });

  it("writes the cards the person kept as their own words: «в общак» reaches the owner, who answers it; «отдать» a colleague without the board goes to the decider", async (context) => {
    if (!testDb) return context.skip();
    const sale = Number((await testDb.pool.query("select id from transactions where transaction_id = 'tx-claim-open'")).rows[0].id);
    const { runShiftReportBoardPass } = await import("../apps/runtime/src/services/shift-report-board.ts");
    // A proposed loss needs a share to give. The prior fixture only claimed the sale at zero.
    const giveAnna = async (id: number, mills: number) => {
      await testDb!.pool.query("update sale_homes set shares = $2::jsonb where transaction_id = $1", [
        id, JSON.stringify([{ userId: await fixtureUserId(app, "anna"), workRef: "shift:anna", shiftId: shiftA, mills, percent: 100 }]),
      ]);
    };
    await giveAnna(sale, 16_000);
    const keepCard = async (on: number, to: Record<string, unknown>) => {
      const phase = shiftReportResponseSchema.parse((await asSession("anna", "GET", `/api/v1/shift-reports/${shiftA}`)).json()).board?.phase;
      if (phase === "counted" || phase === "confirm") await draftAgainForTest(shiftA);
      const handed = shiftReportResponseSchema.parse((await asSession("anna", "POST", `/api/v1/shift-reports/${shiftA}/submit`)).json());
      const candidateId = handed.board!.candidate!.id;
      const card = await asKey("reviewer", "POST", `/api/v1/agent/shift-reports/checks/${candidateId}`, {
        proposals: [{ transactionId: on, kind: "owner_change", to, why: "Фан сам написал, что это за пост." }],
      });
      expect(card.statusCode, card.body).toBe(200);
      const proposal = Number((await testDb!.pool.query("select id from shift_handin_proposals where candidate_id = $1", [candidateId])).rows[0].id);
      const accepted = await asSession("anna", "POST", `/api/v1/shift-reports/${shiftA}/proposals/${proposal}/answer`, { answer: "accept" });
      expect(accepted.statusCode, accepted.body).toBe(200);
      const confirmed = shiftReportConfirmResponseSchema.parse((await asSession("anna", "POST", `/api/v1/shift-reports/${shiftA}/confirm`, { candidateId })).json());
      expect(confirmed.confirmed, JSON.stringify(confirmed.refused)).toBe(true);
      return proposal;
    };
    const markOf = async (on: number) => (await testDb!.pool.query(
      `select m.statement, m.to_user_id::int as to_user_id, m.by_proposal_id::int as by_proposal_id from shift_handin_marks m
       join shift_handins h on h.id = m.handin_id where h.shift_id = $1 and m.transaction_id = $2`, [shiftA, on])).rows[0];

    // «В общак»: the person's word now (the mark, «по правке Генгара»), the owner's matter opens, the ledger reads «не моё».
    const pot = await keepCard(sale, { word: "pot" });
    expect(await markOf(sale)).toMatchObject({ statement: "pot", by_proposal_id: pot });
    // The owner's matter opens with «Подтверждаю», not at the next minute pass.
    expect((await testDb.pool.query("select state, owner_role from matters where kind = 'sale.pot_offer'")).rows).toEqual([{ state: "open", owner_role: "owner" }]);
    const feed = agentShiftReportsFeedResponseSchema.parse((await asKey("ledger", "GET", "/api/v1/agent/shift-reports")).json());
    const fed = feed.reports.filter((one) => one.shiftId === shiftA).sort((a, b) => b.version - a.version)[0]!;
    expect(fed.lines.find((line) => line.transactionId === sale)?.statement).toBe("not_mine");

    // A colleague's «Найти продажу» says it waits for the owner, never «ничья → Это моё».
    const bellaShift = await insertShift(await fixtureUserId(app, "bella"), "mia-1", new Date(Date.now() - 3 * 3_600_000).toISOString(), new Date(Date.now() - 600_000).toISOString());
    const offered = await asSession("bella", "GET", `/api/v1/shift-reports/${bellaShift}/claimable`);
    expect(offered.statusCode, offered.body).toBe(200);
    expect(offered.json().sales.find((one: { transactionId: number }) => one.transactionId === sale)).toMatchObject({ home: "pot", words: "общак, решает владелец" });
    const taken = await asSession("bella", "PUT", `/api/v1/shift-reports/${bellaShift}/lines/${sale}`, { statement: "mine", note: "мой фан" });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().reason).toBe("pot_offer_open");

    // The owner's window: the three answers of an offer; only the owner reads it.
    expect((await asSession("lead", "GET", `/api/v1/sale-disputes/${sale}`)).statusCode).toBe(403);
    const window = saleDisputeResponseSchema.parse((await asSession("boss", "GET", `/api/v1/sale-disputes/${sale}`)).json());
    expect(window.potOffer).toMatchObject({ userId: await fixtureUserId(app, "anna") });
    expect(window.outcomes.map((one) => one.outcome)).toEqual(["pot", "return", "nobody"]);
    // «Вернуть»: the sale is the person's again — the word withdrawn, the matter closes. Her counted report's line held
    // nothing (in the pot, $0): a closed report is never raised (the sale game, rule 3); her share waits for her next shift.
    const back = await asSession("boss", "POST", "/api/v1/sale-disputes/decide", { transactionId: sale, outcome: "return", note: "это её фан" });
    expect(back.statusCode, back.body).toBe(200);
    expect(back.json().versions).toEqual([]);
    expect(await markOf(sale)).toMatchObject({ statement: null });
    expect((await testDb.pool.query(`select x.state from sale_decision_deliveries x join sale_owner_decisions d on d.id = x.decision_id
      where d.transaction_id = $1 and d.state = 'active'`, [sale])).rows).toEqual([{ state: "pending" }]);
    expect((await testDb.pool.query("select kind, source, state from sale_owner_decisions where transaction_id = $1", [sale])).rows)
      .toEqual([{ kind: "split", source: "dispute", state: "active" }]);
    // Answered: the matter leaves at once (no pass), and the window re-read shows what was decided, not a 404.
    expect((await testDb.pool.query("select state from matters where kind = 'sale.pot_offer'")).rows).toEqual([{ state: "closed" }]);
    const decided = await asSession("boss", "GET", `/api/v1/sale-disputes/${sale}`);
    expect(decided.statusCode, decided.body).toBe(200);
    const after = saleDisputeResponseSchema.parse(decided.json());
    expect(after.outcomes).toEqual([]);
    expect(after.decision).toMatchObject({ outcome: "вернуть anna", note: "это её фан" });
    expect(after.potOffer).toMatchObject({ userId: await fixtureUserId(app, "anna") });
    await runShiftReportBoardPass(app);
    expect((await testDb.pool.query("select state from matters where kind = 'sale.pot_offer'")).rows).toEqual([{ state: "closed" }]);

    // «Отдать» dina, who hands shifts in the old way: the person's «не моё» and a question to the decider, never a gift settled.
    const pageId = (await testDb.pool.query("select id from pages where label = 'mia-1'")).rows[0].id;
    const giftRow = (await testDb.pool.query(
      `insert into transactions (platform_account_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
         gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, platform_fee_mills, occurred_at, source, currency)
       values ($1, 'tx-claim-give', 'tip', 'tip', 'posted', 'ok', 10000, 10000, 8000, 2000, now() - interval '2 hours', 'fansly:rest', 'USD') returning id, occurred_at`,
      [pageId],
    )).rows[0];
    const gift = Number(giftRow.id);
    await testDb.pool.query(
      `insert into sale_homes (transaction_id, page_id, occurred_at, net_mills, home, reason, shares, rule_version, computed_at)
       values ($1, $2, $3, 8000, 'shift', 'one_shift', $4::jsonb, '2026-11-12.1', now())`,
      [gift, pageId, giftRow.occurred_at, JSON.stringify([{ userId: await fixtureUserId(app, "bella"), workRef: "shift:bella", shiftId: null, mills: 8_000 }])],
    );
    expect((await asSession("anna", "PUT", `/api/v1/shift-reports/${shiftA}/lines/${gift}`, { statement: "mine", note: "мой фан" })).statusCode).toBe(200);
    const dina = await fixtureUserId(app, "dina");
    await giveAnna(gift, 8_000);
    const give = await keepCard(gift, { word: "give", userId: dina });
    expect(await markOf(gift)).toMatchObject({ statement: "not_mine", to_user_id: null, by_proposal_id: give });
    const claims = await testDb.pool.query("select state, escalated_why, origin from sale_claims where transaction_id = $1 and side_user_id = $2", [gift, dina]);
    expect(claims.rows).toEqual([{ state: "owner", escalated_why: "no_side", origin: "draft" }]);
  });

  it("lists the reports standing in «Подтвердите» for Gengar's reminder, with when they got there; not a counted one, not across the realm wall", async (context) => {
    if (!testDb) return context.skip();
    const checks = async () => agentShiftReportChecksResponseSchema.parse((await asKey("reviewer", "GET", "/api/v1/agent/shift-reports/checks")).json());
    const phase = shiftReportResponseSchema.parse((await asSession("anna", "GET", `/api/v1/shift-reports/${shiftA}`)).json()).board?.phase;
    if (phase === "counted" || phase === "confirm") await draftAgainForTest(shiftA);
    const handed = shiftReportResponseSchema.parse((await asSession("anna", "POST", `/api/v1/shift-reports/${shiftA}/submit`)).json());
    const candidateId = handed.board!.candidate!.id;
    // Still checked: not yet waiting for the person.
    expect((await checks()).awaitingConfirm.map((one) => one.shiftId)).not.toContain(shiftA);
    expect((await asKey("reviewer", "POST", `/api/v1/agent/shift-reports/checks/${candidateId}`, { proposals: [] })).statusCode).toBe(200);
    const since = (await testDb.pool.query("select phase, phase_at from shift_handins where shift_id = $1", [shiftA])).rows[0];
    expect(since.phase).toBe("confirm");
    const waiting = (await checks()).awaitingConfirm.find((one) => one.shiftId === shiftA);
    expect(waiting).toMatchObject({ candidateId, person: "anna", pages: ["mia-1"], confirmSince: new Date(since.phase_at).toISOString() });
    // The test realm's checker never sees a live report.
    const { readShiftReportChecks } = await import("../apps/runtime/src/services/shift-report-board.ts");
    const reviewerKeyId = Number((await testDb.pool.query("select id from agent_keys where name = 'shift-reviewer'")).rows[0].id);
    const pageIds = (await testDb.pool.query("select id from pages")).rows.map((row: { id: string }) => Number(row.id));
    expect((await readShiftReportChecks(app, { agentKeyId: reviewerKeyId, pageIds, limit: 50, realm: "test" })).awaitingConfirm).toEqual([]);
    // Counted: no longer waiting.
    expect(shiftReportConfirmResponseSchema.parse((await asSession("anna", "POST", `/api/v1/shift-reports/${shiftA}/confirm`, { candidateId })).json()).confirmed).toBe(true);
    expect((await checks()).awaitingConfirm.map((one) => one.shiftId)).not.toContain(shiftA);
  });

  it("reads a narrow token of the owner or a lead as anyone's: the owner's reads no other person's report or shifts, the lead's no draft", async (context) => {
    if (!testDb) return context.skip();
    const narrow = async (name: string) => (await issueDeviceTokenForUserId(app, { userId: await fixtureUserId(app, name), label: "ext", clientProfile: "chat-extension" })).token;
    const asToken = (token: string, url: string) => server!.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } });
    // The owner's extension token: a person of no page, never the owner.
    const owner = await narrow("boss");
    expect((await asToken(owner, `/api/v1/shift-reports/${shiftA}`)).statusCode).toBe(403);
    const list = await asToken(owner, `/api/v1/shift-reports?from=2026-11-09&to=2026-11-11&userId=${await fixtureUserId(app, "anna")}`);
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().shifts).toEqual([]);
    // A draft not handed in: the lead's own session previews it, the lead's extension token reads no draft.
    const draft = await insertShift(await fixtureUserId(app, "anna"), "mia-1", "2026-11-13T15:00:00Z", "2026-11-13T23:00:00Z");
    expect(shiftReportResponseSchema.parse((await asSession("lead", "GET", `/api/v1/shift-reports/${draft}`)).json()).view?.source).toBe("draft");
    const read = await asToken(await narrow("lead"), `/api/v1/shift-reports/${draft}`);
    expect(read.statusCode, read.body).toBe(200);
    expect(shiftReportResponseSchema.parse(read.json()).view).toBeNull();
  });
  it("keeps a counted report of a cancelled shift as it is and asks the owner: read-only to the person, kept in force once, never cancelled after", async (context) => {
    if (!testDb) return context.skip();
    const shift = await goneShift();
    const version = await goneCounted(shift, [goneLine(await goneSale("tx-gone-keep", 8_000), 8_000)]);
    await testDb.pool.query("update shifts set state = 'dropped' where id = $1", [shift]);
    await settleGoneShifts(app, new Date());
    // Nothing written: the same version counts, the report stays «Учтён»; the owner's matter and the person's are open.
    expect(await goneRow(shift)).toEqual({ current_version: version, phase: "counted", fixing_from: null, gone_kept_version: null });
    expect(await goneMatter("gone_counted", shift)).toMatchObject({ state: "open", owner_role: "owner", money: true, evidence: { version, overlapSales: 0 } });
    expect(await goneMatter("shift_cancelled", shift)).toMatchObject({ state: "open" });
    // A second pass changes nothing and does not ask the person again.
    await settleGoneShifts(app, new Date());
    expect((await goneRow(shift))?.current_version).toBe(version);

    // The person reads it read-only, told that it waits; every write is refused (the shift is not found to write to).
    const own = await readAs("anna", shift);
    expect(own).toMatchObject({ access: "own", canEdit: false, posts: [], view: { source: "version" } });
    expect(own.gone).toEqual({ state: "dropped", version, counts: true, kept: false, canDecide: false, overlapSales: 0, dayPaid: null });
    // Its board offers no press: no move of a sale, no post to copy.
    expect(own.board?.post ?? null).toBeNull();
    expect(own.board!.columns.flatMap((column) => column.rows).flatMap((row) => row.game?.actions ?? [])).toEqual([]);
    expect((await rawSession("anna", "PUT", `/api/v1/shift-reports/${shift}/comment`, { comment: "после отмены" })).statusCode).toBe(404);
    expect((await rawSession("anna", "POST", `/api/v1/shift-reports/${shift}/submit`)).statusCode).toBe(404);
    // A lead reads that it waits; only the owner decides (no ledger here: the day is «не известно»).
    expect((await readAs("lead", shift)).gone).toMatchObject({ canDecide: false, overlapSales: 0, dayPaid: null });
    expect((await readAs("boss", shift)).gone).toMatchObject({ canDecide: true, overlapSales: 0, dayPaid: null });
    expect((await decideAs("lead", shift, "keep", version)).statusCode).toBe(403);
    expect((await decideAs("anna", shift, "keep", version)).statusCode).toBe(403);
    // Bound to the version the board showed.
    const stale = await decideAs("boss", shift, "keep", version + 1);
    expect([stale.statusCode, stale.json().reason]).toEqual([409, "report_changed"]);

    const kept = await decideAs("boss", shift, "keep", version);
    expect(kept.statusCode, kept.body).toBe(200);
    expect(shiftReportResponseSchema.parse(kept.json()).gone).toMatchObject({ kept: true, counts: true, version });
    expect((await goneRow(shift))?.gone_kept_version).toBe(version);
    expect(await goneMatter("gone_counted", shift)).toMatchObject({ state: "closed", closed_how: "resolved" });
    expect(await goneMatter("shift_cancelled", shift)).toMatchObject({ state: "closed", closed_how: "resolved" });
    expect((await testDb.pool.query("select event from object_events where object_type = 'shift_report' and event like 'shift_report.gone_%' and object_id = (select id::text from shift_handins where shift_id = $1)", [shift])).rows)
      .toEqual([{ event: "shift_report.gone_kept" }]);
    // Kept: the pass leaves it alone, and «Отменить» after «Оставить» is refused.
    await settleGoneShifts(app, new Date());
    expect(await goneMatter("gone_counted", shift)).toMatchObject({ state: "closed" });
    const cancel = await decideAs("boss", shift, "cancel", version);
    expect([cancel.statusCode, cancel.json().reason]).toEqual([409, "already_decided"]);
    expect((await goneRow(shift))?.current_version).toBe(version);
  });

  it("never keeps a merged report whose sales the remaining shift's report counts too; cancels it on the owner's word", async (context) => {
    if (!testDb) return context.skip();
    const target = await goneShift();
    const from = await goneShift();
    const sale = await goneSale("tx-gone-overlap", 9_000);
    await goneCounted(target, [goneLine(sale, 9_000)]);
    const version = await goneCounted(from, [goneLine(sale, 9_000), goneLine(await goneSale("tx-gone-own", 3_000), 3_000)]);
    await testDb.pool.query("update shifts set state = 'merged', merged_into = $2 where id = $1", [from, target]);
    await settleGoneShifts(app, new Date());
    // The shift that remains has its own report: this one stays where it is, counted, and asks the owner.
    expect((await testDb.pool.query("select shift_id::int as shift_id from shift_handins where shift_id in ($1, $2) order by shift_id", [from, target])).rows)
      .toEqual([{ shift_id: target }, { shift_id: from }].sort((a, b) => a.shift_id - b.shift_id));
    expect(await goneMatter("gone_counted", from)).toMatchObject({ state: "open", evidence: { state: "merged", overlapSales: 1 } });
    const read = await readAs("boss", from);
    expect(read.shift.id).toBe(from);
    expect(read.gone).toMatchObject({ state: "merged", canDecide: true, overlapSales: 1, counts: true });
    // The person's write on the gone shift never reaches the shift it joined: 409 before.
    const write = await rawSession("anna", "PUT", `/api/v1/shift-reports/${from}/comment`, { comment: "куда это" });
    expect([write.statusCode, write.json().reason]).toEqual([409, "shift_gone"]);

    const keep = await decideAs("boss", from, "keep", version);
    expect([keep.statusCode, keep.json().reason]).toEqual([409, "overlap"]);
    const cancel = await decideAs("boss", from, "cancel", version);
    expect(cancel.statusCode, cancel.body).toBe(200);
    const after = shiftReportResponseSchema.parse(cancel.json());
    expect(after.latest).toMatchObject({ version: version + 1, totalMills: 0 });
    expect(after.gone).toMatchObject({ counts: false, kept: false });
    expect(await goneMatter("gone_counted", from)).toMatchObject({ state: "closed", closed_how: "resolved" });
    expect((await goneMatter("shift_cancelled", from))?.state).toBe("open");
    // Counts nothing now: the pass leaves it alone.
    await settleGoneShifts(app, new Date());
    expect((await goneRow(from))?.current_version).toBe(version + 1);
  });

  it("sends a first hand-in without a version back to its draft, cancelled or merged; a $0 version stays counted, asking nobody", async (context) => {
    if (!testDb) return context.skip();
    const dropped = await goneShift();
    await goneCandidate(dropped);
    const target = await goneShift();
    await goneCounted(target, [goneLine(await goneSale("tx-gone-target", 4_000), 4_000)]);
    const merged = await goneShift();
    await goneCandidate(merged);
    const zero = await goneShift();
    const zeroVersion = await goneCounted(zero, []);
    await testDb.pool.query("update shift_handins set phase = 'fixing', fixing_from = 'counted' where shift_id = $1", [zero]);
    await testDb.pool.query("update shifts set state = 'dropped' where id = any($1::bigint[])", [[dropped, zero]]);
    await testDb.pool.query("update shifts set state = 'merged', merged_into = $2 where id = $1", [merged, target]);
    await settleGoneShifts(app, new Date());
    for (const shift of [dropped, merged]) {
      expect(await goneRow(shift)).toMatchObject({ current_version: null, phase: "draft" });
      expect((await testDb.pool.query("select count(*)::int as n from shift_handin_candidates c join shift_handins h on h.id = c.handin_id where h.shift_id = $1 and c.superseded_at is null", [shift])).rows[0].n).toBe(0);
      expect((await goneMatter("shift_cancelled", shift))?.state).toBe("open");
      expect(await goneMatter("gone_counted", shift)).toBeUndefined();
    }
    expect(await goneRow(zero)).toEqual({ current_version: zeroVersion, phase: "counted", fixing_from: null, gone_kept_version: null });
    expect(await goneMatter("gone_counted", zero)).toBeUndefined();
    expect(await goneMatter("shift_cancelled", zero)).toBeUndefined();
  });

  it("never cancels a report of a paid day, and refuses when the ledger cannot say; «не известно» lets it", async (context) => {
    if (!testDb) return context.skip();
    const paid = await goneShift();
    const paidVersion = await goneCounted(paid, [goneLine(await goneSale("tx-gone-paid", 5_000), 5_000)], true);
    const unknown = await goneShift();
    // Stored with anna's person: the ledger is asked of her day.
    const anna = await fixtureUserId(app, "anna");
    const unknownVersion = await goneCounted(unknown, [goneLine(await goneSale("tx-gone-unknown", 6_000), 6_000)], null, { who: { userId: anna, personId: await personOfLogin(anna) } });
    await testDb.pool.query("update shifts set state = 'dropped' where id = any($1::bigint[])", [[paid, unknown]]);
    await settleGoneShifts(app, new Date());
    expect((await readAs("boss", paid)).gone).toMatchObject({ dayPaid: true });
    const refused = await decideAs("boss", paid, "cancel", paidVersion);
    expect([refused.statusCode, refused.json().reason]).toEqual([409, "day_paid"]);
    // A ledger that does not answer: 503, nothing written.
    const boss = await fixtureUserId(app, "boss");
    const owner = { authMethod: "session", user: { id: boss, role: "owner", username: "boss" }, assignedPageIds: [] } as unknown as HumanAuthPrincipal;
    const away = { ...app, config: { ...app.config, ledgerPayoutsKey: "ledger-key-for-tests", ledgerUrl: "http://127.0.0.1:9" } };
    await expect(decideGoneReport(away, owner, { shiftId: unknown, decision: "cancel", version: unknownVersion })).rejects.toMatchObject({ statusCode: 503 });
    expect((await goneRow(unknown))?.current_version).toBe(unknownVersion);
    // No ledger here: the day is «не известно», the cancel goes through.
    expect((await decideAs("boss", unknown, "cancel", unknownVersion)).statusCode).toBe(200);
    expect((await goneRow(unknown))?.current_version).toBe(unknownVersion + 1);
  });

  it("forgets the owner's word when the shift comes back, and closes the gone shift's matters; a shift back is not decided", async (context) => {
    if (!testDb) return context.skip();
    const kept = await goneShift();
    const keptVersion = await goneCounted(kept, [goneLine(await goneSale("tx-gone-back-1", 7_000), 7_000)]);
    const waiting = await goneShift();
    const waitingVersion = await goneCounted(waiting, [goneLine(await goneSale("tx-gone-back-2", 7_500), 7_500)]);
    await testDb.pool.query("update shifts set state = 'dropped' where id = any($1::bigint[])", [[kept, waiting]]);
    await settleGoneShifts(app, new Date());
    expect((await decideAs("boss", kept, "keep", keptVersion)).statusCode).toBe(200);
    // Both come back through the rows' sync: the kept mark is gone with the cause.
    await syncShiftRows(app.db, {
      endedAfter: new Date("2026-11-01T00:00:00Z"), now: new Date(),
      plan: (existing) => ({
        open: [], merge: [], drop: [],
        update: existing.filter((row) => row.id === kept || row.id === waiting).map((before) => ({
          id: before.id, change: "restored" as const, before,
          after: {
            userId: before.userId, state: "closed" as const, startedAt: before.startedAt, endedAt: before.endedAt, workedMinutes: before.workedMinutes,
            messages: before.messages, reportDate: before.reportDate, pages: before.pages, pauses: before.pauses,
          },
        })),
      }),
    });
    expect((await goneRow(kept))?.gone_kept_version).toBeNull();
    await syncGoneMatters(app, new Date());
    expect(await goneMatter("gone_counted", waiting)).toMatchObject({ state: "closed", closed_how: "cause_gone" });
    expect(await goneMatter("shift_cancelled", waiting)).toMatchObject({ state: "closed", closed_how: "cause_gone" });
    const back = await decideAs("boss", waiting, "cancel", waitingVersion);
    expect([back.statusCode, back.json().reason]).toEqual([409, "shift_restored"]);
    expect((await readAs("anna", waiting)).gone ?? null).toBeNull();
  });

  it("reads a gone shift's report as stored, nothing due on it; an old link of a merged shift still leads to the shift that remains", async (context) => {
    if (!testDb) return context.skip();
    // Counted, then a hand-in from «Правка» checked for 20 minutes: a living shift's read would move it to «Подтвердите».
    const gone = await goneShift();
    const version = await goneCounted(gone, [goneLine(await goneSale("tx-gone-stored", 6_500), 6_500)]);
    await goneCandidate(gone, 20 * 60_000);
    await testDb.pool.query("update shifts set state = 'dropped' where id = $1", [gone]);
    const read = await readAs("anna", gone);
    expect(read).toMatchObject({ canEdit: false, latest: { version }, gone: { state: "dropped", version } });
    expect((await goneRow(gone))?.phase).toBe("checking");
    // A merged shift whose report moved to the one that remains: its link reads that shift's report.
    const into = await goneShift();
    const moved = await goneShift();
    await goneCounted(moved, [goneLine(await goneSale("tx-gone-moved", 2_500), 2_500)]);
    await testDb.pool.query("update shifts set state = 'merged', merged_into = $2 where id = $1", [moved, into]);
    await settleGoneShifts(app, new Date());
    const followed = await readAs("anna", moved);
    expect(followed.shift.id).toBe(into);
    expect(followed.gone ?? null).toBeNull();
    expect(await goneMatter("gone_counted", moved)).toBeUndefined();
  });

  it("leaves a merged report to its move while the shift that remains has none: nobody's word, then the pass moves it", async (context) => {
    if (!testDb) return context.skip();
    const into = await goneShift();
    const from = await goneShift();
    const version = await goneCounted(from, [goneLine(await goneSale("tx-gone-pending", 3_300), 3_300)]);
    await goneMerge([from], into);
    // Before the minute pass: it reads as moving, the owner's word is refused both ways, nothing written.
    expect((await readAs("boss", from)).gone).toMatchObject({ state: "merged", canDecide: false, moving: true, overlapSales: 0, dayPaid: null });
    for (const decision of ["keep", "cancel"] as const) {
      const refused = await decideAs("boss", from, decision, version);
      expect([refused.statusCode, refused.json().reason]).toEqual([409, "merge_pending"]);
    }
    expect(await goneRow(from)).toMatchObject({ current_version: version, gone_kept_version: null });
    await settleGoneShifts(app, new Date());
    // Moved: the shift that remains holds it, its lines counted there again; nothing waits for the owner.
    expect(await goneRow(from)).toBeUndefined();
    expect(await goneRow(into)).toMatchObject({ current_version: version + 2, gone_kept_version: null });
    expect(await goneMatter("gone_counted", from)).toBeUndefined();
    expect((await readAs("boss", from)).gone ?? null).toBeNull();
  });

  it("finds a sale counted twice anywhere in the merge group: two shifts merged into one, and a chain", async (context) => {
    if (!testDb) return context.skip();
    // Two into one: A and C merged into B, B counting a sale of its own; A and C count the same one.
    const b = await goneShift();
    const a = await goneShift();
    const c = await goneShift();
    const shared = await goneSale("tx-gone-3way", 4_400);
    await goneCounted(b, [goneLine(await goneSale("tx-gone-3way-b", 1_100), 1_100)]);
    const aVersion = await goneCounted(a, [goneLine(shared, 4_400)]);
    const cVersion = await goneCounted(c, [goneLine(shared, 4_400)]);
    await goneMerge([a, c], b);
    await settleGoneShifts(app, new Date());
    for (const [shift, version] of [[a, aVersion], [c, cVersion]] as const) {
      expect((await readAs("boss", shift)).gone).toMatchObject({ state: "merged", canDecide: true, overlapSales: 1 });
      expect(await goneMatter("gone_counted", shift)).toMatchObject({ state: "open", evidence: { overlapSales: 1 } });
      const keep = await decideAs("boss", shift, "keep", version);
      expect([keep.statusCode, keep.json().reason]).toEqual([409, "overlap"]);
    }
    // A chain: X merged into Y, Y into Z; Z counts a sale of its own, X and Y the same one.
    const z = await goneShift();
    const y = await goneShift();
    const x = await goneShift();
    const chained = await goneSale("tx-gone-chain", 5_500);
    await goneCounted(z, [goneLine(await goneSale("tx-gone-chain-z", 1_200), 1_200)]);
    await goneCounted(y, [goneLine(chained, 5_500)]);
    const xVersion = await goneCounted(x, [goneLine(chained, 5_500)]);
    await goneMerge([x], y);
    await goneMerge([y], z);
    await settleGoneShifts(app, new Date());
    expect((await readAs("boss", x)).gone).toMatchObject({ state: "merged", overlapSales: 1 });
    const keep = await decideAs("boss", x, "keep", xVersion);
    expect([keep.statusCode, keep.json().reason]).toEqual([409, "overlap"]);
    expect((await goneRow(x))?.gone_kept_version).toBeNull();
  });

  it("asks the ledger of the person stored on the report: a login unlinked or linked to another since never lets a paid day be cancelled", async (context) => {
    if (!testDb) return context.skip();
    await createUserAccount(app, { username: "erin", role: "chatter" }, { source: "cli" });
    const erin = await fixtureUserId(app, "erin");
    const created = await asSession("boss", "POST", "/api/v1/admin/people", {
      code: "erin", displayName: "erin", role: "chatter", state: "working", rights: [], logins: { add: [erin] },
    });
    expect(created.statusCode, created.body).toBe(200);
    const personId = Number((await testDb.pool.query("select person_id from person_logins where user_id = $1", [erin])).rows[0].person_id);
    const shift = await goneShift(erin);
    const version = await goneCounted(shift, [goneLine(await goneSale("tx-gone-person", 8_800), 8_800)], null, { who: { userId: erin, personId } });
    const day = String((await testDb.pool.query("select to_char(report_date, 'YYYY-MM-DD') as d from shift_handins where shift_id = $1", [shift])).rows[0].d);
    await goneDrop(shift);
    await settleGoneShifts(app, new Date());
    // The ledger paid erin's day in full.
    const ledger = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://ledger.test");
      const paid = url.pathname === "/v1/payouts" ? {
        from: day, to: day, accrualFrom: "2026-11-02", generatedAt: new Date().toISOString(),
        people: [{
          slug: "erin", name: "erin", aliases: [], status: "active", days: [{ date: day, model: "mia", amountMicros: 8_800_000, worked: true, source: "hub" }],
          accruedMicros: 8_800_000, paidMicros: 8_800_000, balanceMicros: 0, toPayMicros: 0, oldestUnpaidDate: null, unpaidDays: [],
        }],
        checks: { stale: false, lastSheetsCollectAt: null, lastRebuildAt: null },
      } : null;
      response.writeHead(paid === null ? 404 : 200, { "content-type": "application/json" });
      response.end(JSON.stringify(paid ?? { error: "not found" }));
    });
    const address = await listenOnLoopback(ledger, "the fake agency ledger");
    if (!address) return context.skip();
    const config = { ledgerUrl: app.config.ledgerUrl, ledgerPayoutsKey: app.config.ledgerPayoutsKey };
    Object.assign(app.config, { ledgerUrl: `http://${address.host}:${address.port}`, ledgerPayoutsKey: "test-gone-person-key" });
    try {
      expect((await readAs("boss", shift)).gone).toMatchObject({ dayPaid: true });
      // Unlinked from the person since: still that person's paid day.
      await testDb.pool.query("delete from person_logins where user_id = $1", [erin]);
      expect((await readAs("boss", shift)).gone).toMatchObject({ dayPaid: true });
      const unlinked = await decideAs("boss", shift, "cancel", version);
      expect([unlinked.statusCode, unlinked.json().reason]).toEqual([409, "day_paid"]);
      // Linked to another person since (one the ledger does not know): still that person's paid day.
      await testDb.pool.query("insert into person_logins (user_id, person_id) select $1, person_id from person_logins where user_id = $2", [erin, await fixtureUserId(app, "bella")]);
      const relinked = await decideAs("boss", shift, "cancel", version);
      expect([relinked.statusCode, relinked.json().reason]).toEqual([409, "day_paid"]);
    } finally {
      Object.assign(app.config, config);
      await new Promise<void>((resolve) => ledger.close(() => resolve()));
      await testDb.pool.query("delete from person_logins where user_id = $1", [erin]);
    }
    expect((await goneRow(shift))?.current_version).toBe(version);
  });

  it("never counts a confirmation into a shift dropped while the ledger was asked", async (context) => {
    if (!testDb) return context.skip();
    const shift = await goneShift();
    const candidateId = await goneCandidate(shift);
    const { handin } = await goneHandin(shift);
    await setHandinPhase(app.db as unknown as Database, { handinId: handin.id, phase: "confirm", at: new Date() });
    const pageOne = Number((await testDb.pool.query("select id from pages where label = 'mia-1'")).rows[0].id);
    const actor: HandinPersonActor = { kind: "person", userId: await fixtureUserId(app, "anna"), role: "chatter", pageIds: [pageOne], door: "workboard" };
    await expect(confirmShiftReport(app, actor, { shiftId: shift, candidateId }, {
      // The shift row is cancelled while the ledger answers.
      dayPaid: async () => {
        await goneDrop(shift);
        return null;
      },
    })).rejects.toMatchObject({ statusCode: 404 });
    expect(await goneRow(shift)).toMatchObject({ current_version: null, phase: "confirm" });
    expect(await openCandidates(shift)).toBe(1);
  });

  it("never lands «Не моя» in a counted report whose shift was dropped while the ledger was asked: refused, the version as it was", async (context) => {
    if (!testDb) return context.skip();
    const anna = await fixtureUserId(app, "anna");
    const shift = await goneShift();
    const sale = await goneSale("tx-gone-word", 3_000);
    // Stored with anna's person: the word asks the ledger of her day first (strictly).
    const version = await goneCounted(shift, [goneLine(sale, 3_000)], null, { who: { userId: anna, personId: await personOfLogin(anna) } });
    const pageOne = Number((await testDb.pool.query("select id from pages where label = 'mia-1'")).rows[0].id);
    const actor: HandinPersonActor = { kind: "person", userId: anna, role: "chatter", pageIds: [pageOne], door: "workboard" };
    let refused: unknown = null;
    // The day is unpaid, and the shift row is cancelled while the ledger answers.
    const asked = await withFakeLedger({ meanwhile: () => goneDrop(shift) }, async () => {
      refused = await moveShiftReportSale(app, actor, { shiftId: shift, body: { transactionId: sale, word: "not_mine", expectedDecisionId: null } })
        .then(() => null, (error: unknown) => error);
    });
    if (asked === null) return context.skip();
    expect(asked).toBe(1);
    expect(refused).toMatchObject({ statusCode: 404 });
    expect(await goneRow(shift)).toMatchObject({ current_version: version, phase: "counted" });
    const marks = await testDb.pool.query("select count(*)::int as n from shift_handin_marks m join shift_handins h on h.id = m.handin_id where h.shift_id = $1", [shift]);
    expect(marks.rows[0].n).toBe(0);
  });

  it("asks the ledger of nobody for a report stored with no person, whoever holds its login since", async (context) => {
    if (!testDb) return context.skip();
    await createUserAccount(app, { username: "gus", role: "chatter" }, { source: "cli" });
    const gus = await fixtureUserId(app, "gus");
    const shift = await goneShift(gus);
    // Handed in before the login had a person: the report stores none, and the ledger's feed names nobody for it.
    const version = await goneCounted(shift, [goneLine(await goneSale("tx-gone-nobody", 4_400), 4_400)], null, { who: { userId: gus, personId: null } });
    const day = await reportDayOf(shift);
    await goneDrop(shift);
    await settleGoneShifts(app, new Date());
    // Linked since to a person whose day the ledger paid in full.
    const created = await asSession("boss", "POST", "/api/v1/admin/people", {
      code: "gus", displayName: "gus", role: "chatter", state: "working", rights: [], logins: { add: [gus] },
    });
    expect(created.statusCode, created.body).toBe(200);
    const asked = await withFakeLedger({ paid: [{ slug: "gus", day, mills: 4_400 }] }, async () => {
      expect((await readAs("boss", shift)).gone).toMatchObject({ canDecide: true, counts: true, dayPaid: null });
      const cancel = await decideAs("boss", shift, "cancel", version);
      expect(cancel.statusCode, cancel.body).toBe(200);
    });
    if (asked === null) return context.skip();
    expect(asked).toBe(0);
    expect((await goneRow(shift))?.current_version).toBe(version + 1);
  });

  it("shows a reader cut to one page nothing of the other page on a gone shift's board, its candidate's sums neither", async (context) => {
    if (!testDb) return context.skip();
    const shift = await goneShift();
    await testDb.pool.query("update shifts set pages = pages || $2::jsonb where id = $1", [
      shift, JSON.stringify([{ pageLabel: "mia-2", activeMinutes: 100, messages: 60, salesFrom: "2026-11-15T15:00:00Z" }]),
    ]);
    // Whole cents: a version's page sums are (`reportSums`).
    const hidden = await goneSale("tx-gone-cut-b", 98_760, "mia-2");
    const lines = [goneLine(await goneSale("tx-gone-cut-a", 4_320), 4_320), goneLine(hidden, 98_760, "mia-2")];
    // Of a day paid when it was counted.
    await goneCounted(shift, lines, true);
    // A hand-in of both pages still in its check when the shift went (the minute pass has not run).
    await goneCandidate(shift, 0, lines);
    await goneDrop(shift);
    // The owner reads the whole report: its stored sums, its pages, its paid day.
    const whole = await readAs("boss", shift);
    expect(whole.board).toMatchObject({ totals: { nowMills: 103_080 }, dayPaid: true });
    expect(whole.shift.pages).toEqual(["mia-1", "mia-2"]);
    const read = await readAs("lead", shift);
    expect(read).toMatchObject({ access: "read", gone: { state: "dropped", canDecide: false, dayPaid: null } });
    expect(read.board).toMatchObject({ phase: "counted", candidate: null, needsMe: false, totals: { nowMills: 4_320 }, dayPaid: false });
    // Every sum is the projection to the reader's page.
    expect([read.latest?.totalMills, read.view?.totalMills, read.versions.map((one) => one.totalMills)]).toEqual([4_320, 4_320, [4_320]]);
    expect(read.view?.pages.map((page) => [page.pageLabel, page.amountMills])).toEqual([["mia-1", 4_320]]);
    expect(read.board?.columns.map((column) => [column.pageLabel, column.sumMills])).toEqual([["mia-1", 4_320]]);
    expect(read.shift.pages).toEqual(["mia-1"]);
    // Nothing of the other page anywhere in the answer: its sale, its sums, its name.
    const text = JSON.stringify(read);
    for (const leak of ["98760", "103080", "mia-2", "tx-gone-cut-b"]) expect(text).not.toContain(leak);
    expect(text).not.toMatch(new RegExp(`"transactionId":${hidden}[,}]`));
  });

  it("reads a gone report's board by the sums its version stored, a page's sum with no line too, and no sale before the shift", async (context) => {
    if (!testDb) return context.skip();
    const shift = await goneShift();
    const day = String((await testDb.pool.query("select to_char(started_at, 'YYYY-MM-DD') as d from shifts where id = $1", [shift])).rows[0].d);
    // bella's sale on the page that morning: a live board folds it «до смены».
    const early = await goneSale("tx-gone-early", 1_500);
    await testDb.pool.query("update transactions set occurred_at = $2::timestamptz where id = $1", [early, `${day}T10:00:00Z`]);
    await testDb.pool.query(
      `insert into sale_homes (transaction_id, page_id, occurred_at, net_mills, home, reason, shares, rule_version, computed_at)
       select id, platform_account_id, occurred_at, 1500, 'shift', 'holder', $2::jsonb, 'test', now() from transactions where id = $1`,
      [early, JSON.stringify([{ userId: await fixtureUserId(app, "bella"), workRef: null, shiftId: null, percent: 100, mills: 1_500 }])],
    );
    // A version that sums the page with no line under it.
    const version = await goneCounted(shift, [], null, { page: { pageLabel: "mia-1", amountMills: 5_000 } });
    const live = await readAs("boss", shift);
    expect(live.board?.columns.find((column) => column.pageLabel === "mia-1")?.before.rows.map((row) => row.transactionId)).toContain(early);
    await goneDrop(shift);
    await settleGoneShifts(app, new Date());
    const read = await readAs("boss", shift);
    expect(read.gone).toMatchObject({ state: "dropped", version, counts: true });
    expect(read.board?.totals.nowMills).toBe(5_000);
    expect(read.board?.columns.map((column) => [column.pageLabel, column.sumMills, column.before.count, column.before.rows.length])).toEqual([["mia-1", 5_000, 0, 0]]);
    expect([read.view?.totalMills, read.view?.pages.map((page) => page.amountMills), read.latest?.totalMills]).toEqual([5_000, [5_000], 5_000]);
    // A reader cut to the page reads it as the version's history does (its projection): one number on the board and in it.
    const lead = await readAs("lead", shift);
    expect(lead.board?.totals.nowMills).toBe(lead.latest?.totalMills);
  });

  it("reads a cancelled gone report's board as its version: «мимо площадки» counted before, nothing after, on the answer and on a read", async (context) => {
    if (!testDb) return context.skip();
    const shift = await goneShift();
    const { handin } = await goneHandin(shift);
    const off = await insertOffPlatform(app.db as unknown as Database, {
      handinId: handin.id, userId: handin.userId, amountMills: 7_700, fromWhom: "фан", whatFor: "кастом", byUserId: handin.userId, byAgentKeyId: null, at: new Date(),
    });
    await testDb.pool.query("update off_platform_sales set state = 'confirmed', page_id = (select id from pages where label = 'mia-1'), decided_at = now() where id = $1", [off.id]);
    const version = await goneCounted(shift, [goneLine(await goneSale("tx-gone-off", 2_200), 2_200)], null, {
      offPlatform: [{ id: off.id, amountMills: 7_700, fromWhom: "фан", whatFor: "кастом", state: "confirmed", pageLabel: "mia-1" }],
    });
    await goneDrop(shift);
    await settleGoneShifts(app, new Date());
    expect((await readAs("boss", shift)).board?.totals.nowMills).toBe(9_900);
    const cancel = await decideAs("boss", shift, "cancel", version);
    expect(cancel.statusCode, cancel.body).toBe(200);
    expect(shiftReportResponseSchema.parse(cancel.json()).board?.totals.nowMills).toBe(0);
    expect((await readAs("boss", shift)).board?.totals.nowMills).toBe(0);
  });

  it("makes the report «Учтён» at the owner's word before the pass: its open candidate voided, no «Правка»", async (context) => {
    if (!testDb) return context.skip();
    const shift = await goneShift();
    const version = await goneCounted(shift, [goneLine(await goneSale("tx-gone-fixing", 3_900), 3_900)]);
    // A correction handed in from «Правка», still checked, when the shift went.
    await goneCandidate(shift);
    await testDb.pool.query("update shift_handins set fixing_from = 'counted' where shift_id = $1", [shift]);
    await goneDrop(shift);
    const kept = await decideAs("boss", shift, "keep", version);
    expect(kept.statusCode, kept.body).toBe(200);
    expect(await goneRow(shift)).toEqual({ current_version: version, phase: "counted", fixing_from: null, gone_kept_version: version });
    expect(await openCandidates(shift)).toBe(0);
  });

  it("opens a gone shift's board to the owner when the person hands in no board («Сдаёт смену» off)", async (context) => {
    if (!testDb) return context.skip();
    const dina = await fixtureUserId(app, "dina");
    const shift = await goneShift(dina);
    const version = await goneCounted(shift, [goneLine(await goneSale("tx-gone-dina", 2_700), 2_700)], null, { who: { userId: dina, personId: null } });
    await goneDrop(shift);
    await settleGoneShifts(app, new Date());
    const read = await readAs("boss", shift);
    expect(read.board).not.toBeNull();
    expect(read.gone).toMatchObject({ state: "dropped", canDecide: true, version });
  });

  it("closes a missing report's matter of a shift older than the check's window as cause_gone, never a newer one", async (context) => {
    if (!testDb) return context.skip();
    // A person of their own who must hand in (the right since before the shifts, pay terms): the check asks them.
    await createUserAccount(app, { username: "fay", role: "chatter" }, { source: "cli" });
    const fay = await fixtureUserId(app, "fay");
    const created = await asSession("boss", "POST", "/api/v1/admin/people", {
      code: "fay", displayName: "fay", role: "chatter", state: "working", rights: ["submits_shift"], logins: { add: [fay] },
    });
    expect(created.statusCode, created.body).toBe(200);
    const personId = Number((await testDb.pool.query("select person_id from person_logins where user_id = $1", [fay])).rows[0].person_id);
    await testDb.pool.query("update person_rights set granted_at = '2026-11-01T00:00:00Z' where person_id = $1", [personId]);
    await testDb.pool.query(
      "insert into person_pay_terms (person_id, model_id, valid_from, share_basis_points, fix_per_shift_mills) select $1, id, '2026-11-01', 1000, 0 from models where slug = 'mia'",
      [personId],
    );
    const now = new Date();
    const ago = (hours: number) => new Date(now.getTime() - hours * 3_600_000).toISOString();
    const old = await insertShift(fay, "mia-1", ago(20 * 24 + 8), ago(20 * 24));
    const recent = await insertShift(fay, "mia-1", ago(11), ago(3));
    // The old shift's matter was opened while the shift was in the window.
    await openMatter(app.db as unknown as Database, {
      key: `shift.report.missing:${old}`, kind: "shift.report.missing", source: "server", title: "Сдайте отчёт смены",
      object: { type: "shift", id: String(old) }, pageIds: [], owner: { userId: fay }, money: false, evidence: { shiftId: old, endedAt: ago(20 * 24) },
      link: null,
    }, { door: "system" }, new Date(now.getTime() - 19 * 24 * 3_600_000));
    await runShiftReportMatters(app, now);
    expect(await goneMatter("missing", old)).toMatchObject({ state: "closed", closed_how: "cause_gone" });
    expect(await goneMatter("missing", recent)).toMatchObject({ state: "open" });
  });

  it("keeps the person's «смена отменена» while the owner's matter waits, and a week from its last words at a cancel, then closes it", async (context) => {
    if (!testDb) return context.skip();
    const shift = await goneShift();
    const version = await goneCounted(shift, [goneLine(await goneSale("tx-gone-week", 6_600), 6_600)]);
    await goneDrop(shift);
    const start = Date.now();
    const at = (days: number) => new Date(start + days * 86_400_000);
    await settleGoneShifts(app, at(0));
    // Eight days on, the owner has not decided: the person's matter stays.
    await syncGoneMatters(app, at(8));
    expect(await goneMatter("shift_cancelled", shift)).toMatchObject({ state: "open", title: "Смена отменена: её отчёт ждёт решения владельца" });
    await decideGoneReport(app, await ownerPrincipal(), { shiftId: shift, decision: "cancel", version }, at(9));
    expect(await goneMatter("gone_counted", shift)).toMatchObject({ state: "closed", closed_how: "resolved" });
    expect(await goneMatter("shift_cancelled", shift)).toMatchObject({ state: "open", title: "Смена отменена: её отчёт больше не считается" });
    // Fifteen days after it opened, six after its words changed: it stays.
    await syncGoneMatters(app, at(15));
    expect(await goneMatter("shift_cancelled", shift)).toMatchObject({ state: "open" });
    await syncGoneMatters(app, at(16.01));
    expect(await goneMatter("shift_cancelled", shift)).toMatchObject({ state: "closed", closed_how: "resolved" });
  });

  it("never gives the post of the shift a merged one joined for the merged shift's own report", async (context) => {
    if (!testDb) return context.skip();
    const target = await goneShift();
    const from = await goneShift();
    const targetVersion = await goneCounted(target, [goneLine(await goneSale("tx-gone-post-t", 1_300), 1_300)]);
    const version = await goneCounted(from, [goneLine(await goneSale("tx-gone-post-f", 1_400), 1_400)]);
    await goneMerge([from], target);
    expect(await readHandinVersionPosts(app, { shiftId: from, version })).toBeNull();
    expect(await readHandinVersionPosts(app, { shiftId: target, version: targetVersion })).not.toBeNull();
  });

  it("keeps a short hand-in through its check and restores an outstanding report once, respecting an explicit cancellation", async (context) => {
    if (!testDb) return context.skip();
    // Isolate this sync from the other fixtures: only this shift starts after the look-back boundary.
    const from = new Date("2090-02-01T00:00:00Z");
    const start = "2090-02-01T18:06:00Z";
    const now = new Date("2090-02-01T20:10:00Z");
    const anna = await fixtureUserId(app, "anna");
    const page = (await testDb.pool.query("select id from pages where label = 'mia-1'")).rows[0].id;
    await testDb.pool.query(
      `insert into chatter_activity_minutes (user_id, page_id, minute, input)
       select $1, $2, $3::timestamptz + n * interval '1 minute', true from generate_series(0, 56) n`, [anna, page, start]);
    await testDb.pool.query(
      `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, conversation_ref, user_id, source, priced, with_media, observed_at)
       select 'fansly', $2, (910000 + n)::text, '97001', '97001', $1, 'fansly-extension', false, false,
         $3::timestamptz + n * interval '2 minutes' from generate_series(0, 24) n`, [anna, page, start]);
    const sync = () => syncShiftRowsSince(app.db, { from, now });
    await syncShiftRowsSince(app.db, { from, now: new Date("2090-02-01T19:50:00Z") });
    const shift = Number((await testDb.pool.query("select id from shifts where user_id = $1 and started_at = $2", [anna, start])).rows[0].id);
    const row = async () => (await testDb!.pool.query("select state, worked_minutes, messages from shifts where id = $1", [shift])).rows[0];
    await goneCandidate(shift);
    await sync();
    expect(await row()).toMatchObject({ state: "closed", worked_minutes: 57, messages: 25 });
    expect(await openCandidates(shift)).toBe(1);

    // The old worker had already dropped this counted shift. A sync restores the same id and report.
    const version = await goneCounted(shift, [goneLine(await goneSale("short-shift", 60_000), 60_000)]);
    await goneDrop(shift);
    await settleGoneShifts(app, now);
    expect(await goneMatter("gone_counted", shift)).toMatchObject({ state: "open" });
    expect(await sync()).toMatchObject({ opened: 0, updated: 1, dropped: 0 });
    expect(await sync()).toMatchObject({ opened: 0, updated: 0, dropped: 0 });
    await syncGoneMatters(app, now);
    expect(await row()).toMatchObject({ state: "closed" });
    expect(await goneRow(shift)).toMatchObject({ current_version: version, phase: "counted" });
    expect(await goneMatter("gone_counted", shift)).toMatchObject({ state: "closed", closed_how: "cause_gone" });
    expect(await goneMatter("shift_cancelled", shift)).toMatchObject({ state: "closed", closed_how: "cause_gone" });

    await goneDrop(shift);
    await decideGoneReport(app, await ownerPrincipal(), { shiftId: shift, decision: "cancel", version }, now);
    await sync();
    expect(await row()).toMatchObject({ state: "dropped" });
    expect(await goneRow(shift)).toMatchObject({ current_version: version + 1 });
  });

  // Last: it seeds the test team, which the tests above never see.
  it("keeps a test shift's gone report with the test owner when its page was renamed: never the live owner's", async (context) => {
    if (!testDb) return context.skip();
    await seedSandbox(app, { scenarios: [], env: {}, now: new Date() });
    const chatter = Number((await testDb.pool.query(
      "select pl.user_id from person_logins pl join people pe on pe.id = pl.person_id where pe.is_test and pe.role = 'chatter' order by pl.user_id limit 1",
    )).rows[0].user_id);
    const testOwner = await findTestOwnerLogin(app.db as unknown as Database);
    expect(testOwner).not.toBeNull();
    // The shift names a page by a label no page has any more: its matter has no page to tell the realm by.
    const shift = await goneShift(chatter);
    await testDb.pool.query("update shifts set pages = $2::jsonb where id = $1", [
      shift, JSON.stringify([{ pageLabel: "t-renamed-page", activeMinutes: 400, messages: 300, salesFrom: "2026-11-15T15:00:00Z" }]),
    ]);
    await goneCounted(shift, [], null, { who: { userId: chatter, personId: null }, page: { pageLabel: "t-renamed-page", amountMills: 5_000 } });
    await goneDrop(shift);
    await settleGoneShifts(app, new Date());
    expect(await goneMatter("gone_counted", shift)).toMatchObject({ state: "open", owner_role: null, owner_user_id: testOwner!.userId });
  });
});
