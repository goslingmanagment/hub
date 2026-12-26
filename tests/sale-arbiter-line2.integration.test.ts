import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { shiftReportResponseSchema, type AdminPersonCreateBody, type ShiftReportResponse } from "@agency_hub_core/contracts";
import {
  assignUserToPage, createFanslyPage, createModel, ensureHandin, insertHandinVersion, insertSaleClaim, listAppealedPersons, listHandinSalesByIds, lockSaleSettlements,
  setConfigOverride, setHandinPhase, updateSaleClaim, type Database, type HandinVersionLine,
} from "@agency_hub_core/db";
import { moscowDayOfMs } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { issueOwnerAgentKey } from "../apps/runtime/src/services/agent-keys.ts";
import { AGENT_KEY_TOKEN_PREFIX, createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { createPerson } from "../apps/runtime/src/services/people/index.ts";
import { arbiterUntilFor, moscowClock } from "../apps/runtime/src/services/sale-arbiter.ts";
import { answerSaleClaim, applySaleDecision, runSaleClaims, settleTakeWithin, surfaceDueSaleDisputes } from "../apps/runtime/src/services/sale-claims.ts";
import { refreshSaleHomesForDay } from "../apps/runtime/src/services/sale-homes.ts";
import { SALE_RULE } from "../apps/runtime/src/services/sale-rule.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { insertReviewerAgentKey } from "./helpers/shift-report-hand-in.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// Gengar's line of a sale's dispute (PR-H3): with `saleArbiterMinutes` on, a dispute of two board chatters on an unpaid
// day waits for Gengar's decision before its decider sees it, both sides told until when; Gengar decides it among its
// sides only, with why, once; announces it once; either side appeals it to the decider, the payouts of both held until
// his word; a card of Gengar's check never comes over a sale already decided or disputed. Synthetic people (Аня, Боря,
// Вера, the owner), pages mia-1 and mia-2, one fan, made-up amounts.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

/**
 * The ledger's word on a day, by «person:day»: true — paid; anything else — not known. `down` — the ledger does not
 * answer: a strict ask refuses (503), any other is «не известно», as `ledgerDayPaid` does. `onAsk` — what happens while
 * the next ask waits for the ledger (once): the moment between a door's read and its turn.
 */
const ledger = vi.hoisted(() => ({ paid: new Set<string>(), down: false, onAsk: null as (() => Promise<void>) | null }));
vi.mock("../apps/runtime/src/services/shift-report-draft.ts", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const { ServiceUnavailableError } = await import("../apps/runtime/src/services/errors.ts");
  return {
    ...real,
    ledgerDayPaid: async (_app: unknown, input: { personCode: string | null; reportDate: string }, options: { strict?: boolean } = {}) => {
      const onAsk = ledger.onAsk;
      ledger.onAsk = null;
      if (onAsk !== null) await onAsk();
      if (ledger.down && options.strict === true) throw new ServiceUnavailableError("The ledger did not answer", { reason: "ledger_unavailable" });
      return ledger.paid.has(`${input.personCode}:${input.reportDate}`) ? true : null;
    },
  };
});

const AUDIT = { source: "cli" } as const;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
/** A test that opens a report waits until the rows take in every day the tests before it wrote. */
const ROWS_TIMEOUT_MS = 120_000;
const GENGAR = `${AGENT_KEY_TOKEN_PREFIX}sale-arbiter-gengar`;
const TG = { boss: 7_100_001, anna: 7_100_002, bella: 7_100_003, cora: 7_100_004 } as const;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
const cookies: Record<string, string> = {};
const users: Record<string, number> = {};
const pages: Record<string, number> = {};
let fan = 0;
let gengarKeyId = 0;
let refSeq = 0;
let bellaGoing = 0;

const q = (text: string, params: unknown[] = []) => testDb!.pool.query(text, params);
const call = (who: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: Record<string, unknown>) =>
  server!.inject({ method, url, headers: { cookie: cookies[who]! }, ...(payload ? { payload } : {}) });
const gengar = (method: "GET" | "POST", url: string, payload?: Record<string, unknown>) =>
  server!.inject({ method, url, headers: { authorization: `Bearer ${GENGAR}` }, ...(payload ? { payload } : {}) });

const setMinutes = (minutes: number) =>
  setConfigOverride(app.db, { key: "saleArbiterMinutes", value: minutes, userId: null, groupId: randomUUID() });

async function insertShift(userId: number, labels: string[], startedAt: Date, endedAt: Date, state: "going" | "closed"): Promise<number> {
  const row = await q(
    `insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages)
     values ($1, $2, $3::timestamptz, $4::timestamptz, 120, 30, $5::date, $6::jsonb) returning id`,
    [userId, state, startedAt.toISOString(), endedAt.toISOString(), moscowDayOfMs(startedAt.getTime()),
      JSON.stringify(labels.map((pageLabel) => ({ pageLabel, activeMinutes: 120, messages: 30, salesFrom: startedAt.toISOString() })))],
  );
  return Number(row.rows[0].id);
}

const mineLine = (transactionId: number, pageLabel: string, netMills: number, over: Partial<HandinVersionLine> = {}): HandinVersionLine => ({
  transactionId, offPlatformId: null, group: "mine", pageLabel, kind: "tip", occurredAt: new Date().toISOString(), netMills,
  rule: { home: "shift", reason: "holder", shareMills: netMills, toUserId: null, senderUserId: null },
  alreadyIn: null, statement: null, shareWithUserId: null, note: null, amountMills: netMills, added: false, disputed: false, ...over,
});

async function countedReport(userId: number, shiftId: number, lines: HandinVersionLine[], dayPaid: boolean | null = null): Promise<number> {
  const db = app.db as unknown as Database;
  const reportDate = await reportDateOf(shiftId);
  const handin = await ensureHandin(db, { shiftId, userId, personId: null, reportDate });
  const labels = [...new Set(lines.map((one) => one.pageLabel!))];
  await insertHandinVersion(db, {
    handin, door: "workboard", actorUserId: userId, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null,
    totalMills: lines.reduce((sum, one) => sum + one.amountMills, 0),
    pages: labels.map((pageLabel) => ({ pageLabel, amountMills: lines.filter((one) => one.pageLabel === pageLabel).reduce((sum, one) => sum + one.amountMills, 0) })),
    lines, offPlatform: [], comment: "", modelComments: {}, dayPaid, ruleVersion: SALE_RULE.version, reportDate, at: new Date(),
  });
  await setHandinPhase(db, { handinId: handin.id, phase: "counted", at: new Date() });
  return handin.id;
}

const reportDateOf = async (shiftId: number) => String((await q("select to_char(report_date, 'YYYY-MM-DD') as d from shifts where id = $1", [shiftId])).rows[0].d);
const homesOf = async (occurredAt: Date) => refreshSaleHomesForDay(app.db, moscowDayOfMs(occurredAt.getTime()), () => new Date());
const activeOf = async (transactionId: number) => (await q(
  `select id::int, line, shares, replaces_decision_id::int as replaces, decided_by_user_id::int as decided_by, agent_key_id::int as agent_key, announced_at, note
   from sale_owner_decisions where transaction_id = $1 and state = 'active'`, [transactionId])).rows[0] as
  { id: number; line: number | null; shares: Array<{ userId: number; percent: number }>; replaces: number | null; decided_by: number | null; agent_key: number | null; announced_at: Date | null; note: string | null } | undefined;
const decisionsCount = async (transactionId: number) => Number((await q("select count(*)::int as n from sale_owner_decisions where transaction_id = $1", [transactionId])).rows[0].n);
const openClaimOf = async (transactionId: number) => (await q(
  `select id::int, state, origin, escalated_why, arbiter_until, claimant_handin_id from sale_claims where transaction_id = $1 and state in ('asked', 'owner')`,
  [transactionId])).rows[0] as { id: number; state: string; origin: string; escalated_why: string | null; arbiter_until: Date | null; claimant_handin_id: number | null } | undefined;
/** The line of the sale in the shift's current version. */
const countedLineOf = async (shiftId: number, transactionId: number) => ((await q(
  `select v.lines from shift_handins h join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version where h.shift_id = $1`,
  [shiftId])).rows[0]?.lines as HandinVersionLine[] | undefined)?.find((one) => one.transactionId === transactionId);
const annaActor = () => ({ kind: "person" as const, userId: users.anna!, role: "chatter" as const, pageIds: Object.values(pages), door: "workboard" as const });
const disputeMatterOpen = async (transactionId: number) =>
  Number((await q("select count(*)::int as n from matters where kind = 'sale.dispute' and reason_key = $1 and state = 'open'", [`sale.dispute:${transactionId}`])).rows[0].n) > 0;

/** A board row of the sale as its reader sees it. */
async function rowOf(who: string, shiftId: number, transactionId: number) {
  const read = await call(who, "GET", `/api/v1/shift-reports/${shiftId}`);
  expect(read.statusCode, read.body).toBe(200);
  const board = (shiftReportResponseSchema.parse(read.json()) as ShiftReportResponse).board!;
  return board.columns.flatMap((column) => column.rows).find((one) => one.transactionId === transactionId);
}

/** Аня's closed shift on mia-1 holds a tip by the rule; her counted report counts it whole (unless `counted: false`). */
async function annaSale(netMills: number, hoursAgo: number, options: { dayPaid?: boolean | null; counted?: boolean } = {}): Promise<{ sale: number; annaShift: number; at: Date }> {
  const at = new Date(Date.now() - hoursAgo * HOUR_MS);
  const from = new Date(at.getTime() - 90 * MINUTE_MS);
  const to = new Date(at.getTime() + 90 * MINUTE_MS);
  await q(
    `insert into chatter_activity_minutes (user_id, page_id, minute, input)
     select $1, $2, minute, true from generate_series(date_trunc('minute', $3::timestamptz), date_trunc('minute', $4::timestamptz), interval '1 minute') minute
     on conflict do nothing`,
    [users.anna, pages["mia-1"], from.toISOString(), to.toISOString()],
  );
  refSeq += 1;
  await q(
    `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
     select 'fansly', $1, ($3::bigint * 1000 + n)::text, '7700000098', $2, 'fansly-extension', false, false, $4::timestamptz + interval '2 minutes' * n, 'hand'
     from generate_series(0, 89) n`,
    [pages["mia-1"], users.anna, 8_800_000 + refSeq, from.toISOString()],
  );
  const annaShift = await insertShift(users.anna!, ["mia-1"], from, to, "closed");
  const tx = await q(
    `insert into transactions (platform_account_id, fan_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
       gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, platform_fee_mills, occurred_at, source, currency)
     values ($1, $2, $3, 'tip', 'tip', 'posted', 'ok', $4, $4, $4, 0, $5::timestamptz, 'fansly:rest', 'USD') returning id`,
    [pages["mia-1"], fan, `sale-arbiter-${refSeq}`, netMills, at.toISOString()],
  );
  const sale = Number(tx.rows[0].id);
  await homesOf(at);
  if (options.counted !== false) {
    await countedReport(users.anna!, annaShift, [mineLine(sale, "mia-1", netMills)], options.dayPaid ?? null);
    await homesOf(at);
  }
  return { sale, annaShift, at };
}

/** Аня gives Боре 30% (a move), Боря disputes it on his board: the dispute of two board chatters. */
async function disputedMove(netMills: number, hoursAgo: number) {
  const setting = await annaSale(netMills, hoursAgo);
  const moved = await call("anna", "POST", `/api/v1/shift-reports/${setting.annaShift}/moves`, {
    transactionId: setting.sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 70 }, { userId: users.bella, percent: 30 }],
  });
  expect(moved.statusCode, moved.body).toBe(200);
  const move = (await activeOf(setting.sale))!;
  const disputed = await call("bella", "POST", `/api/v1/shift-reports/${bellaGoing}/disputes`, { transactionId: setting.sale, note: "фан писал мне" });
  expect(disputed.statusCode, disputed.body).toBe(200);
  return { ...setting, move };
}

/** Everything of the file, on a database of its own. */
async function begin(): Promise<void> {
  testDb = await startIntegrationTestDatabase();
  if (!testDb) return;
  app = createTestAppContext(testDb);
  await createUserAccount(app, { username: "boss", role: "owner", password: "boss-password-for-tests" }, AUDIT);
  for (const name of ["anna", "bella", "cora"]) await createUserAccount(app, { username: name, role: "chatter" }, AUDIT);
  for (const name of ["boss", "anna", "bella", "cora"]) {
    users[name] = await fixtureUserId(app, name);
    if (name !== "boss") await setUserPassword(app, { userId: users[name]!, password: `${name}-password-for-tests` }, AUDIT);
  }
  const mia = await createModel(app.db, { slug: "mia", name: "Mia" });
  pages["mia-1"] = (await createFanslyPage(app.db, { modelId: mia!.id, label: "mia-1" }))!.id;
  pages["mia-2"] = (await createFanslyPage(app.db, { modelId: mia!.id, label: "mia-2" }))!.id;
  for (const name of ["anna", "bella", "cora"]) for (const pageId of Object.values(pages)) await assignUserToPage(app.db, users[name]!, pageId);
  fan = Number((await q(`insert into fans (platform, platform_user_id, username, display_name) values ('fansly', '880102', 'fan_arbiter', 'Arbiter Fan') returning id`)).rows[0].id);
  const register = (body: AdminPersonCreateBody) => createPerson(app, body, { source: "cli" }, new Date("2026-01-01T09:00:00Z"));
  await register({ code: "boss", displayName: "Владелец", role: "owner", state: "working", rights: [], logins: { add: [users.boss!] }, workingPageLabels: [] });
  await register({ code: "anna", displayName: "Аня", role: "chatter", state: "working", rights: ["submits_shift"], logins: { add: [users.anna!] }, workingPageLabels: ["mia-1", "mia-2"] });
  await register({ code: "bella", displayName: "Боря", role: "chatter", state: "working", rights: ["submits_shift"], logins: { add: [users.bella!] }, workingPageLabels: ["mia-1", "mia-2"] });
  await register({ code: "cora", displayName: "Вера", role: "chatter", state: "working", rights: ["submits_shift"], logins: { add: [users.cora!] }, workingPageLabels: ["mia-1", "mia-2"] });
  await q("update person_rights set granted_at = '2026-11-01T00:00:00Z' where \"right\" = 'submits_shift'");
  for (const [code, id] of Object.entries(TG)) await q("update people set telegram_user_id = $1 where code = $2", [id, code]);
  // Gengar: an agent person reviewing reports, his one key covering both pages.
  gengarKeyId = (await insertReviewerAgentKey(testDb.db, {
    name: "sale-arbiter-gengar", token: GENGAR, pageIds: Object.values(pages), createdBy: users.boss!, agentCode: "gengar",
    capabilities: ["review:shift_reports", "write:shift_reports"],
  })).agentKeyId;
  server = await buildApiServer(app);
  await server.ready();
  for (const name of ["boss", "anna", "bella", "cora"]) {
    const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: name, password: `${name}-password-for-tests` } });
    expect(login.statusCode, name).toBe(200);
    cookies[name] = String(login.headers["set-cookie"]).split(";")[0]!;
  }
  const now = Date.now();
  bellaGoing = await insertShift(users.bella!, ["mia-1", "mia-2"], new Date(now - 30 * MINUTE_MS), new Date(now), "going");
}

async function end(): Promise<void> {
  await server?.close();
  await testDb?.stop();
}

// Each half of the tests begins on an empty stand: a decision or a claim computes anew the reports of its people, and a
// test adds one to them, so the last tests of one stand cost several times the first.
describe("Gengar's line of a sale's dispute, his decision, its announcement and its appeal (PR-H3)", () => {
  beforeAll(begin, 180_000);
  afterAll(end);

  it("a board dispute waits for Gengar: hidden from the decider, both sides told until when; past it, «Ждут вас» surfaces it and Gengar is too late", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(60);
    const { sale, annaShift } = await disputedMove(20_000, 30);
    const claim = (await openClaimOf(sale))!;
    expect(claim).toMatchObject({ state: "owner", origin: "move", escalated_why: "disagree" });
    expect(claim.arbiter_until).not.toBeNull();
    expect(Math.abs(claim.arbiter_until!.getTime() - (Date.now() + 60 * MINUTE_MS))).toBeLessThan(2 * MINUTE_MS);
    await runSaleClaims(app);
    expect(await disputeMatterOpen(sale)).toBe(false);
    // Both sides: «спор у Генгара, ответит до ЧЧ:ММ», Moscow time.
    const words = `спор у Генгара, ответит до ${moscowClock(claim.arbiter_until!)}`;
    expect((await rowOf("anna", annaShift, sale))?.reasonWords).toBe(words);
    expect((await rowOf("bella", bellaGoing, sale))?.reasonWords).toBe(words);
    // Gengar's list: due now, the sides by code.
    const listed = await gengar("GET", "/api/v1/agent/sale-disputes");
    expect(listed.statusCode, listed.body).toBe(200);
    const dispute = (listed.json() as { arbiterMinutes: number; disputes: Array<{ transactionId: number; due: boolean; claimant: { personCode: string } }> });
    expect(dispute.arbiterMinutes).toBe(60);
    expect(dispute.disputes.find((one) => one.transactionId === sale)).toMatchObject({ due: true, claimant: { personCode: "bella" } });

    // His time runs out: the worker's minutely pass gives it to the decider («Ждут вас» itself writes nothing), and a
    // decision of Gengar's is 409 arbiter_expired.
    await q("update sale_claims set arbiter_until = now() - interval '1 minute' where id = $1", [claim.id]);
    const waiting = await call("boss", "GET", "/api/v1/matters/waiting");
    expect(waiting.statusCode, waiting.body).toBe(200);
    expect((await call("boss", "GET", "/api/v1/matters")).statusCode).toBe(200);
    expect(await disputeMatterOpen(sale)).toBe(false);
    expect((await openClaimOf(sale))!.arbiter_until).not.toBeNull();
    await surfaceDueSaleDisputes(app);
    expect(await disputeMatterOpen(sale)).toBe(true);
    expect((await rowOf("anna", annaShift, sale))?.reasonWords).toBe("спор у владельца");
    const late = await gengar("POST", `/api/v1/agent/sale-disputes/${sale}/verdict`, { shares: [{ person: "anna", percent: 50 }, { person: "bella", percent: 50 }], why: "Оба вели фана" });
    expect(late.statusCode, late.body).toBe(409);
    expect(late.json()).toMatchObject({ reason: "arbiter_expired" });
    expect((await gengar("GET", "/api/v1/agent/sale-disputes")).json().disputes.some((one: { transactionId: number }) => one.transactionId === sale)).toBe(false);
    // Surfaced is the decider's for good: no deadline kept.
    expect((await openClaimOf(sale))!.arbiter_until).toBeNull();
  }, ROWS_TIMEOUT_MS);

  it("the setting at 0 shows the decider every dispute at once, the ones already waiting for Gengar too", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(60);
    const { sale, annaShift } = await disputedMove(9_000, 34);
    expect((await openClaimOf(sale))!.arbiter_until).not.toBeNull();
    await runSaleClaims(app);
    expect(await disputeMatterOpen(sale)).toBe(false);
    await setMinutes(0);
    try {
      await runSaleClaims(app);
      expect(await disputeMatterOpen(sale)).toBe(true);
      expect((await rowOf("anna", annaShift, sale))?.reasonWords).toBe("спор у владельца");
      // A new dispute goes straight to the decider.
      const fresh = await disputedMove(7_000, 35);
      expect((await openClaimOf(fresh.sale))!.arbiter_until).toBeNull();
      expect(await disputeMatterOpen(fresh.sale)).toBe(true);
      expect((await openClaimOf(sale))!.arbiter_until).toBeNull();
    } finally {
      await setMinutes(60);
    }
    // Turned on again: what the decider has stays his.
    await runSaleClaims(app);
    expect(await disputeMatterOpen(sale)).toBe(true);
    expect((await rowOf("anna", annaShift, sale))?.reasonWords).toBe("спор у владельца");
  }, ROWS_TIMEOUT_MS);

  it("Gengar decides among the dispute's sides only, with why: a long dash 400, a dry run writes nothing, his decision counts at once", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(60);
    const { sale, move } = await disputedMove(10_000, 38);
    const dash = await gengar("POST", `/api/v1/agent/sale-disputes/${sale}/verdict`, { shares: [{ person: "anna", percent: 50 }, { person: "bella", percent: 50 }], why: "Оба вели — поровну" });
    expect(dash.statusCode).toBe(400);
    expect(dash.json()).toMatchObject({ reason: "long_dash" });
    const stranger = await gengar("POST", `/api/v1/agent/sale-disputes/${sale}/verdict`, { shares: [{ person: "anna", percent: 50 }, { person: "cora", percent: 50 }], why: "Оба вели фана" });
    expect(stranger.statusCode).toBe(400);
    expect(stranger.json()).toMatchObject({ reason: "not_a_side" });
    const dry = await gengar("POST", `/api/v1/agent/sale-disputes/${sale}/verdict`, { shares: [{ person: "anna", percent: 40 }, { person: "bella", percent: 60 }], why: "Видео отправил Боря", dryRun: true });
    expect(dry.statusCode, dry.body).toBe(200);
    expect(dry.json()).toMatchObject({ written: false, decisionId: null, shares: expect.arrayContaining([expect.objectContaining({ personCode: "bella", percent: 60, mills: 6_000 })]) });
    expect(await decisionsCount(sale)).toBe(1);

    const done = await gengar("POST", `/api/v1/agent/sale-disputes/${sale}/verdict`, {
      shares: [{ person: "anna", percent: 40 }, { person: "bella", percent: 60 }], why: "Видео отправил Боря", ref: "https://t.me/c/1/77",
    });
    expect(done.statusCode, done.body).toBe(200);
    const verdict = (await activeOf(sale))!;
    expect(verdict).toMatchObject({ line: 2, replaces: move.id, decided_by: null, agent_key: gengarKeyId, announced_at: null, note: "Видео отправил Боря" });
    expect(done.json()).toMatchObject({ written: true, decisionId: verdict.id });
    expect(await openClaimOf(sale)).toBeUndefined();
    // Once: another decision of his on the sale is refused.
    const again = await gengar("POST", `/api/v1/agent/sale-disputes/${sale}/verdict`, { shares: [{ person: "anna", percent: 50 }, { person: "bella", percent: 50 }], why: "Иначе" });
    expect(again.statusCode).toBe(409);

    // The one announcement: listed with names and amounts, reserved once.
    const unannounced = await gengar("GET", "/api/v1/agent/sale-disputes/unannounced");
    expect(unannounced.statusCode, unannounced.body).toBe(200);
    expect(unannounced.json().verdicts.find((one: { decisionId: number }) => one.decisionId === verdict.id)).toMatchObject({
      transactionId: sale, why: "Видео отправил Боря",
      shares: expect.arrayContaining([expect.objectContaining({ personCode: "anna", name: "Аня", telegramUserId: TG.anna, percent: 40, mills: 4_000 })]),
    });
    const announced = await gengar("POST", `/api/v1/agent/sale-disputes/${verdict.id}/announce`);
    expect(announced.statusCode, announced.body).toBe(200);
    const twice = await gengar("POST", `/api/v1/agent/sale-disputes/${verdict.id}/announce`);
    expect(twice.statusCode).toBe(409);
    expect(twice.json()).toMatchObject({ reason: "already_announced" });
    expect(unannounced.json().verdicts.length).toBeGreaterThan(0);
    expect((await gengar("GET", "/api/v1/agent/sale-disputes/unannounced")).json().verdicts.some((one: { decisionId: number }) => one.decisionId === verdict.id)).toBe(false);
  });

  it("an appeal of 100/0: the side it gave nothing appeals, it survives the claims' pass and holds both; the decider confirms Gengar's shares", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(60);
    const { sale, annaShift } = await disputedMove(12_000, 42);
    expect((await gengar("POST", `/api/v1/agent/sale-disputes/${sale}/verdict`, { shares: [{ person: "bella", percent: 100 }], why: "Фан писал Боре" })).statusCode).toBe(200);
    const verdict = (await activeOf(sale))!;
    // Аня, at 0%, sees the press on her own counted row.
    const before = await rowOf("anna", annaShift, sale);
    expect(before?.game?.actions).toContain("appeal");
    expect(before?.game?.actions).not.toContain("dispute");
    const appealed = await call("anna", "POST", `/api/v1/shift-reports/${annaShift}/appeals`, { transactionId: sale, expectedDecisionId: verdict.id, note: "Генгар видел не весь чат" });
    expect(appealed.statusCode, appealed.body).toBe(200);
    const claim = (await openClaimOf(sale))!;
    expect(claim).toMatchObject({ state: "owner", origin: "move", escalated_why: "appeal", arbiter_until: null, claimant_handin_id: null });
    expect((await rowOf("anna", annaShift, sale))?.reasonWords).toBe("апелляция у владельца");
    expect((await rowOf("bella", bellaGoing, sale))?.reasonWords).toBe("апелляция у владельца");
    // Боря's appeal too is the same one; the claims' pass keeps it; both are held.
    const second = await call("bella", "POST", `/api/v1/shift-reports/${bellaGoing}/appeals`, { transactionId: sale, note: null });
    expect(second.statusCode, second.body).toBe(200);
    await runSaleClaims(app);
    expect((await openClaimOf(sale))?.id).toBe(claim.id);
    expect(await disputeMatterOpen(sale)).toBe(true);
    expect((await listAppealedPersons(app.db, [sale])).get(sale)).toEqual(["anna", "bella"]);
    // A stale appeal (another decision shown) is refused.
    expect((await call("anna", "POST", `/api/v1/shift-reports/${annaShift}/appeals`, { transactionId: sale, expectedDecisionId: verdict.id + 999, note: null })).json()).toMatchObject({ reason: "stale" });

    // The decider: «Как решил Генгар» (his shares, written as the decider's own word) closes the appeal.
    const window = await call("boss", "GET", `/api/v1/sale-disputes/${sale}`);
    expect(window.statusCode, window.body).toBe(200);
    expect(window.json().decision).toMatchObject({ decisionId: verdict.id, line: 2, shares: [{ userId: users.bella, percent: 100 }] });
    const confirmed = await call("boss", "POST", "/api/v1/sale-disputes/decide", {
      transactionId: sale, outcome: "give", note: null, shares: [{ userId: users.bella, percent: 100 }], seenSides: window.json().parties.map((one: { userId: number }) => one.userId),
    });
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(await activeOf(sale)).toMatchObject({ line: 3, shares: [{ userId: users.bella, percent: 100 }] });
    expect(await openClaimOf(sale)).toBeUndefined();
    expect((await listAppealedPersons(app.db, [sale])).get(sale)).toBeUndefined();
  }, ROWS_TIMEOUT_MS);

  it("a paid day: Gengar decides nothing and nobody appeals (409 day_paid); a take disputed there is the owner's at once", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(60);
    const { sale, annaShift } = await disputedMove(5_000, 46);
    const day = await reportDateOf(annaShift);
    ledger.paid.add(`anna:${day}`);
    try {
      const refused = await gengar("POST", `/api/v1/agent/sale-disputes/${sale}/verdict`, { shares: [{ person: "anna", percent: 100 }], why: "Фан писал Ане" });
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toMatchObject({ reason: "day_paid" });
    } finally {
      ledger.paid.delete(`anna:${day}`);
    }
    expect((await gengar("POST", `/api/v1/agent/sale-disputes/${sale}/verdict`, { shares: [{ person: "anna", percent: 100 }], why: "Фан писал Ане" })).statusCode).toBe(200);
    ledger.paid.add(`anna:${day}`);
    try {
      const appeal = await call("bella", "POST", `/api/v1/shift-reports/${bellaGoing}/appeals`, { transactionId: sale, note: null });
      expect(appeal.statusCode, appeal.body).toBe(409);
      expect(appeal.json()).toMatchObject({ reason: "day_paid" });
    } finally {
      ledger.paid.delete(`anna:${day}`);
    }

    // A take: Боря wrote Аня's sale to himself; her «Не согласен» on an unpaid day waits for Gengar, on a paid one goes
    // to the owner at once.
    for (const paid of [false, true]) {
      const taken = await annaSale(4_000, paid ? 60 : 55);
      const now = Date.now();
      const hours = paid ? 59 : 54;
      const bellaShift = await insertShift(users.bella!, ["mia-1"], new Date(now - hours * HOUR_MS), new Date(now - (hours - 2) * HOUR_MS), "closed");
      const bellaHandin = await countedReport(users.bella!, bellaShift, [mineLine(taken.sale, "mia-1", 4_000, { statement: "mine", settled: "agreed" })]);
      const take = (await insertSaleClaim(app.db, {
        transactionId: taken.sale, pageId: pages["mia-1"]!, kind: "claim", claimantUserId: users.bella!, claimantHandinId: bellaHandin, claimantVersion: 1,
        statement: "mine", shareWithUserId: null, claimantNote: "мой фан", claimedAt: new Date(), sideUserId: users.anna!, sideShiftId: taken.annaShift, state: "agreed",
      }, new Date()))!;
      await updateSaleClaim(app.db, take.id, { silenceAt: new Date(), closedAt: new Date() }, new Date());
      const bellaDay = await reportDateOf(bellaShift);
      if (paid) ledger.paid.add(`bella:${bellaDay}`);
      try {
        await answerSaleClaim(app, { kind: "person", userId: users.anna!, role: "chatter", pageIds: Object.values(pages), door: "workboard" }, { claimId: take.id, answer: "disagree", note: "мой фан" });
      } finally {
        ledger.paid.delete(`bella:${bellaDay}`);
      }
      const row = (await q("select state, escalated_why, arbiter_until from sale_claims where id = $1", [take.id])).rows[0] as { state: string; escalated_why: string; arbiter_until: Date | null };
      expect(row).toMatchObject({ state: "owner", escalated_why: paid ? "paid" : "disagree" });
      expect(row.arbiter_until === null).toBe(paid);
    }
  });

  it("Gengar never judges his own card: a «Не согласен» to his card is the decider's at once, a move's dispute is his", async (context) => {
    if (!testDb) return context.skip();
    const { sale } = await annaSale(3_000, 64);
    const dispute = { transactionId: sale, kind: "claim" as const, escalatedWhy: "disagree" as const, answer: null, claimantUserId: users.anna!, sideUserId: users.bella! };
    const now = new Date();
    expect(await arbiterUntilFor(app.db, { minutes: 30, claim: { ...dispute, origin: "move" }, dayPaid: false, now })).toEqual(new Date(now.getTime() + 30 * MINUTE_MS));
    expect(await arbiterUntilFor(app.db, { minutes: 30, claim: { ...dispute, origin: "draft" }, dayPaid: false, now })).toBeNull();
    expect(await arbiterUntilFor(app.db, { minutes: 30, claim: { ...dispute, origin: "move" }, dayPaid: true, now })).toBeNull();
    expect(await arbiterUntilFor(app.db, { minutes: 0, claim: { ...dispute, origin: "move" }, dayPaid: false, now })).toBeNull();
    // A third person of no board (the owner) is no side Gengar judges.
    expect(await arbiterUntilFor(app.db, { minutes: 30, claim: { ...dispute, origin: "move", sideUserId: users.boss! }, dayPaid: false, now })).toBeNull();
  });

  it("a card of whose a sale is never comes over a sale with an open dispute or a decision (409 sale_already_settled), nothing written", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(2_500, 68, { counted: false });
    await insertSaleClaim(app.db as unknown as Database, {
      transactionId: sale, pageId: pages["mia-1"]!, kind: "claim", claimantUserId: users.bella!, claimantHandinId: null, claimantVersion: null,
      statement: null, shareWithUserId: null, claimantNote: "мой фан", claimedAt: new Date(), sideUserId: users.anna!, sideShiftId: null,
      state: "owner", escalatedAt: new Date(), escalatedWhy: "disagree", origin: "move",
    }, new Date());
    const handed = await call("anna", "POST", `/api/v1/shift-reports/${annaShift}/submit`);
    expect(handed.statusCode, handed.body).toBe(200);
    const candidateId = shiftReportResponseSchema.parse(handed.json()).board!.candidate!.id;
    const card = await gengar("POST", `/api/v1/agent/shift-reports/checks/${candidateId}`, {
      proposals: [{ transactionId: sale, kind: "owner_change", to: { word: "give", userId: users.cora }, why: "Фан писал Вере." }],
    });
    expect(card.statusCode, card.body).toBe(409);
    expect(card.json()).toMatchObject({ reason: "sale_already_settled" });
    expect(Number((await q("select count(*)::int as n from shift_handin_proposals where candidate_id = $1", [candidateId])).rows[0].n)).toBe(0);
  });
  it("a third holder keeps a dispute off Gengar's line: «Спор» from «Рядом» on 70/30, and on 50/40/10; one that appears later is 409 third_holder", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(60);
    // 70/30 of Аня and Боря: Вера, whose report holds the sale at $0 («Рядом»), disputes it — Боря's 30% is never Gengar's to take.
    const first = await annaSale(8_000, 72);
    const moved = await call("anna", "POST", `/api/v1/shift-reports/${first.annaShift}/moves`, {
      transactionId: first.sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 70 }, { userId: users.bella, percent: 30 }],
    });
    expect(moved.statusCode, moved.body).toBe(200);
    const now = Date.now();
    const coraShift = await insertShift(users.cora!, ["mia-1"], new Date(now - 71 * HOUR_MS), new Date(now - 70 * HOUR_MS), "closed");
    await countedReport(users.cora!, coraShift, [mineLine(first.sale, "mia-1", 8_000, { group: "near", amountMills: 0 })]);
    const near = await call("cora", "POST", `/api/v1/shift-reports/${coraShift}/disputes`, { transactionId: first.sale, note: "фан писал мне" });
    expect(near.statusCode, near.body).toBe(200);
    expect(await openClaimOf(first.sale)).toMatchObject({ state: "owner", arbiter_until: null });
    await runSaleClaims(app);
    expect(await disputeMatterOpen(first.sale)).toBe(true);

    // 50/40/10 after two moves of Аня's: Боря disputes the move to Вера — Аня's 50% stays out of Gengar's reach.
    const second = await annaSale(10_000, 76);
    const one = await call("anna", "POST", `/api/v1/shift-reports/${second.annaShift}/moves`, {
      transactionId: second.sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 60 }, { userId: users.bella, percent: 40 }],
    });
    expect(one.statusCode, one.body).toBe(200);
    const two = await call("anna", "POST", `/api/v1/shift-reports/${second.annaShift}/moves`, {
      transactionId: second.sale, expectedDecisionId: (await activeOf(second.sale))!.id,
      shares: [{ userId: users.anna, percent: 50 }, { userId: users.bella, percent: 40 }, { userId: users.cora, percent: 10 }],
    });
    expect(two.statusCode, two.body).toBe(200);
    const three = await call("bella", "POST", `/api/v1/shift-reports/${bellaGoing}/disputes`, { transactionId: second.sale, note: "мой фан" });
    expect(three.statusCode, three.body).toBe(200);
    expect(await openClaimOf(second.sale)).toMatchObject({ state: "owner", arbiter_until: null });

    // Routed to Gengar, then Вера's report counts the sale too: his decision would take her share — 409, nothing written.
    const routed = await disputedMove(6_000, 80);
    expect((await openClaimOf(routed.sale))!.arbiter_until).not.toBeNull();
    const veraShift = await insertShift(users.cora!, ["mia-1"], new Date(Date.now() - 79 * HOUR_MS), new Date(Date.now() - 78 * HOUR_MS), "closed");
    await countedReport(users.cora!, veraShift, [mineLine(routed.sale, "mia-1", 6_000, { statement: "mine" })]);
    const refused = await gengar("POST", `/api/v1/agent/sale-disputes/${routed.sale}/verdict`, { shares: [{ person: "anna", percent: 50 }, { person: "bella", percent: 50 }], why: "Оба вели фана" });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({ reason: "third_holder" });
    expect((await activeOf(routed.sale))?.line).toBe(1);
  });

  it("the door's move: one share of 100 is all of it to one person, named as Hub knows the sender; the owner's message is never a move", async (context) => {
    if (!testDb) return context.skip();
    const { sale } = await annaSale(3_500, 84);
    const body = { transactionId: sale, kind: "owner", shares: [{ person: "bella", percent: 100 }], move: true, saidBy: "Анечка", saidAt: new Date().toISOString(), sourceRef: "https://t.me/c/1/90" };
    const owner = await gengar("POST", "/api/v1/agent/sale-decisions", { ...body, telegramUserId: TG.boss });
    expect(owner.statusCode, owner.body).toBe(409);
    expect(owner.json()).toMatchObject({ reason: "owner_sender" });
    expect(await activeOf(sale)).toBeUndefined();
    const moved = await gengar("POST", "/api/v1/agent/sale-decisions", { ...body, telegramUserId: TG.anna });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(await activeOf(sale)).toMatchObject({ line: 1, shares: [{ userId: users.bella, percent: 100 }] });
    expect((await q("select said_by from sale_owner_decisions where transaction_id = $1 and state = 'active'", [sale])).rows[0]).toEqual({ said_by: "Аня" });
  });

  it("an appeal: a stranger gets one 404 whatever stands, another open question never swallows it, the announcement names the side at 0 until it", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(60);
    const { sale, annaShift } = await disputedMove(11_000, 88);
    const coraGoing = await insertShift(users.cora!, ["mia-2"], new Date(Date.now() - 20 * MINUTE_MS), new Date(), "going");
    const early = await call("cora", "POST", `/api/v1/shift-reports/${coraGoing}/appeals`, { transactionId: sale, note: null });
    expect(early.statusCode, early.body).toBe(404);
    expect((await gengar("POST", `/api/v1/agent/sale-disputes/${sale}/verdict`, { shares: [{ person: "bella", percent: 100 }], why: "Фан писал Боре" })).statusCode).toBe(200);
    const verdict = (await activeOf(sale))!;
    for (const expectedDecisionId of [verdict.id, verdict.id + 999]) {
      const stranger = await call("cora", "POST", `/api/v1/shift-reports/${coraGoing}/appeals`, { transactionId: sale, expectedDecisionId, note: null });
      expect(stranger.statusCode, stranger.body).toBe(404);
    }
    // The one message names Аня too, at 0.
    const listed = (await gengar("GET", "/api/v1/agent/sale-disputes/unannounced")).json().verdicts.find((one: { decisionId: number }) => one.decisionId === verdict.id);
    expect(listed.shares).toEqual(expect.arrayContaining([
      expect.objectContaining({ personCode: "bella", percent: 100, mills: 11_000 }),
      expect.objectContaining({ personCode: "anna", name: "Аня", telegramUserId: TG.anna, percent: 0, mills: 0 }),
    ]));
    // An agent's question to the chatters stands open: the appeal is written all the same, the decider's.
    await insertSaleClaim(app.db, {
      transactionId: sale, pageId: pages["mia-1"]!, kind: "question", claimantUserId: null, claimantHandinId: null, claimantVersion: null, statement: null,
      shareWithUserId: null, claimantNote: null, claimedAt: new Date(), sideUserId: null, sideShiftId: null, state: "asked", askedOf: "chatters", question: "Чья продажа?",
    }, new Date());
    // The open question hides neither the press nor the announcement: only an appeal does.
    expect((await rowOf("anna", annaShift, sale))?.game?.actions).toContain("appeal");
    expect((await gengar("GET", "/api/v1/agent/sale-disputes/unannounced")).json().verdicts.some((one: { decisionId: number }) => one.decisionId === verdict.id)).toBe(true);
    const appealed = await call("anna", "POST", `/api/v1/shift-reports/${annaShift}/appeals`, { transactionId: sale, expectedDecisionId: verdict.id, note: "Генгар видел не весь чат" });
    expect(appealed.statusCode, appealed.body).toBe(200);
    expect((await q("select state from sale_claims where transaction_id = $1 and escalated_why = 'appeal'", [sale])).rows).toEqual([{ state: "owner" }]);
    await runSaleClaims(app);
    expect(await disputeMatterOpen(sale)).toBe(true);
    // Appealed: no announcement of Gengar's decision any more, the decider's word comes instead (409 appealed).
    expect((await gengar("GET", "/api/v1/agent/sale-disputes/unannounced")).json().verdicts.some((one: { decisionId: number }) => one.decisionId === verdict.id)).toBe(false);
    const announce = await gengar("POST", `/api/v1/agent/sale-disputes/${verdict.id}/announce`);
    expect(announce.statusCode, announce.body).toBe(409);
    expect(announce.json()).toMatchObject({ reason: "appealed" });
    expect((await activeOf(sale))?.announced_at).toBeNull();
  }, ROWS_TIMEOUT_MS);

  it("a question still asked of the chatters keeps «Спор» off Gengar's line: the decider's at once", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(60);
    const { sale, annaShift } = await annaSale(9_000, 116);
    const moved = await call("anna", "POST", `/api/v1/shift-reports/${annaShift}/moves`, {
      transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 70 }, { userId: users.bella, percent: 30 }],
    });
    expect(moved.statusCode, moved.body).toBe(200);
    await insertSaleClaim(app.db, {
      transactionId: sale, pageId: pages["mia-1"]!, kind: "question", claimantUserId: null, claimantHandinId: null, claimantVersion: null, statement: null,
      shareWithUserId: null, claimantNote: null, claimedAt: new Date(), sideUserId: null, sideShiftId: null, state: "asked", askedOf: "chatters", question: "Чья продажа?",
    }, new Date());
    const disputed = await call("bella", "POST", `/api/v1/shift-reports/${bellaGoing}/disputes`, { transactionId: sale, note: "фан писал мне" });
    expect(disputed.statusCode, disputed.body).toBe(200);
    expect((await q("select state, arbiter_until from sale_claims where transaction_id = $1 and origin = 'move'", [sale])).rows).toEqual([{ state: "owner", arbiter_until: null }]);
    expect((await rowOf("bella", bellaGoing, sale))?.dispute).toMatchObject({ at: "decider" });
  }, ROWS_TIMEOUT_MS);

  it("a move over Gengar's decision taken back writes it again with its people: the side at 0 still appeals it", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(60);
    const { sale, annaShift } = await disputedMove(13_000, 92);
    expect((await gengar("POST", `/api/v1/agent/sale-disputes/${sale}/verdict`, { shares: [{ person: "bella", percent: 100 }], why: "Фан писал Боре" })).statusCode).toBe(200);
    const verdict = (await activeOf(sale))!;
    const give = await call("bella", "POST", `/api/v1/shift-reports/${bellaGoing}/moves`, {
      transactionId: sale, expectedDecisionId: verdict.id, shares: [{ userId: users.anna, percent: 1 }, { userId: users.bella, percent: 99 }],
    });
    expect(give.statusCode, give.body).toBe(200);
    const move = (await activeOf(sale))!;
    expect(move).toMatchObject({ line: 1, replaces: verdict.id });
    const back = await call("bella", "DELETE", `/api/v1/shift-reports/${bellaGoing}/moves/${sale}?expectedDecisionId=${move.id}`);
    expect(back.statusCode, back.body).toBe(200);
    const again = (await activeOf(sale))!;
    expect(again).toMatchObject({ line: 2, shares: [{ userId: users.bella, percent: 100 }], note: "Фан писал Боре" });
    expect(again.id).not.toBe(verdict.id);
    // The dispute it closed is the copy's: Аня, at 0, is still its side.
    expect((await q("select distinct decision_id::int as id from sale_claims where transaction_id = $1 and state = 'decided'", [sale])).rows).toEqual([{ id: again.id }]);
    expect((await rowOf("anna", annaShift, sale))?.game?.actions).toContain("appeal");
    const appealed = await call("anna", "POST", `/api/v1/shift-reports/${annaShift}/appeals`, { transactionId: sale, expectedDecisionId: again.id, note: null });
    expect(appealed.statusCode, appealed.body).toBe(200);
  }, ROWS_TIMEOUT_MS);

  it("an agent's «Спор» keeps the message and the key; a paid day of the sender's own «Рядом» is the owner's", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(60);
    const { sale } = await annaSale(4_500, 100);
    const now = Date.now();
    const coraShift = await insertShift(users.cora!, ["mia-1"], new Date(now - 99 * HOUR_MS), new Date(now - 98 * HOUR_MS), "closed");
    await countedReport(users.cora!, coraShift, [mineLine(sale, "mia-1", 4_500, { group: "near", amountMills: 0 })]);
    const day = await reportDateOf(coraShift);
    ledger.paid.add(`cora:${day}`);
    try {
      const opened = await gengar("POST", "/api/v1/agent/sale-disputes", { transactionId: sale, note: "фан писал мне", telegramUserId: TG.cora, sourceRef: "https://t.me/c/1/91" });
      expect(opened.statusCode, opened.body).toBe(200);
      expect(opened.json()).toMatchObject({ arbiterUntil: null });
    } finally {
      ledger.paid.delete(`cora:${day}`);
    }
    expect((await q("select escalated_why, source_link, asked_by_agent_key_id::int as key from sale_claims where transaction_id = $1 and state = 'owner'", [sale])).rows)
      .toEqual([{ escalated_why: "paid", source_link: "https://t.me/c/1/91", key: gengarKeyId }]);
  });

  it("a card of whose a sale is over an active decision: 409 sale_already_settled naming the sale, before any other refusal of the card", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(2_200, 104, { counted: false });
    const handed = await call("anna", "POST", `/api/v1/shift-reports/${annaShift}/submit`);
    expect(handed.statusCode, handed.body).toBe(200);
    const candidateId = shiftReportResponseSchema.parse(handed.json()).board!.candidate!.id;
    // The owner decides the sale while Gengar reads the report.
    const decided = await gengar("POST", "/api/v1/agent/sale-decisions", {
      transactionId: sale, kind: "split", shares: [{ person: "anna", percent: 50 }, { person: "bella", percent: 50 }], saidBy: "владелец",
      saidAt: new Date().toISOString(), telegramUserId: TG.boss, sourceRef: "https://t.me/c/1/92",
    });
    expect(decided.statusCode, decided.body).toBe(200);
    // «Отдал» to someone of no page of the shift would be 400 colleague_unknown: the settled sale is said first.
    const card = await gengar("POST", `/api/v1/agent/shift-reports/checks/${candidateId}`, {
      proposals: [{ transactionId: sale, kind: "owner_change", to: { word: "give", userId: users.boss }, why: "Фан писал владельцу." }],
    });
    expect(card.statusCode, card.body).toBe(409);
    expect(card.json()).toMatchObject({ reason: "sale_already_settled" });
    expect(card.body).toContain(String(sale));
    expect(Number((await q("select count(*)::int as n from shift_handin_proposals where candidate_id = $1", [candidateId])).rows[0].n)).toBe(0);
  });

  it("«Зачесть» by the owner's agent door: a fresh share of a working person is 409 not_waiting; after a week it lands", async (context) => {
    if (!testDb) return context.skip();
    const issued = await issueOwnerAgentKey(app, { name: "sale-arbiter-owner-desk", ownerLogin: "boss", expiresInDays: 30 }, { source: "cli", actorUserId: users.boss! });
    const land = (args: Record<string, unknown>) => server!.inject({
      method: "POST", url: "/api/v1/owner-agent/call",
      headers: { authorization: `Bearer ${issued.token}`, "x-hub-owner-reason": encodeURIComponent("разбираю доли") },
      payload: { op: "sale.land", args },
    });
    const now = Date.now();
    // Вера's counted report of the model, and a sale the owner gives her whole.
    const veraShift = await insertShift(users.cora!, ["mia-1"], new Date(now - 109 * HOUR_MS), new Date(now - 108 * HOUR_MS), "closed");
    const filler = await annaSale(1_000, 110);
    await countedReport(users.cora!, veraShift, [mineLine(filler.sale, "mia-1", 1_000, { group: "near", amountMills: 0 })]);
    const { sale } = await annaSale(5_000, 112, { counted: false });
    const decided = await gengar("POST", "/api/v1/agent/sale-decisions", {
      transactionId: sale, kind: "owner", shares: [{ person: "cora", percent: 100 }], saidBy: "владелец",
      saidAt: new Date().toISOString(), telegramUserId: TG.boss, sourceRef: "https://t.me/c/1/93",
    });
    expect(decided.statusCode, decided.body).toBe(200);
    const decisionId = (await activeOf(sale))!.id;
    const fresh = await land({ decisionId, person: "cora" });
    expect(fresh.statusCode, fresh.body).toBe(409);
    expect(fresh.json()).toMatchObject({ reason: "not_waiting" });
    // A week on, and no going shift of hers holds it (bound to one, it lands there by itself): the owner lands it.
    await q("update sale_owner_decisions set decided_at = now() - interval '8 days' where id = $1", [decisionId]);
    await q("update sale_decision_deliveries set shift_id = null where decision_id = $1", [decisionId]);
    const landed = await land({ decisionId, person: "cora", shiftId: veraShift });
    expect(landed.statusCode, landed.body).toBe(200);
  });

  it("«Спор» on a sale no decision stands on holds the payout: the counting line is disputed until «По правилу» or a decision; «По правилу» is final", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(0);
    const veraFrom = (hoursAgo: number) => insertShift(users.cora!, ["mia-1"], new Date(Date.now() - hoursAgo * HOUR_MS), new Date(Date.now() - (hoursAgo - 1) * HOUR_MS), "closed");
    // Вера's report holds Аня's sale at $0 («Рядом»); her «Спор» names no decision: Аня's counted line says it is disputed.
    const ruled = await annaSale(7_000, 150);
    const coraShift = await veraFrom(149);
    await countedReport(users.cora!, coraShift, [mineLine(ruled.sale, "mia-1", 7_000, { group: "near", amountMills: 0 })]);
    const disputed = await call("cora", "POST", `/api/v1/shift-reports/${coraShift}/disputes`, { transactionId: ruled.sale, note: "фан писал мне" });
    expect(disputed.statusCode, disputed.body).toBe(200);
    expect(await countedLineOf(ruled.annaShift, ruled.sale)).toMatchObject({ amountMills: 7_000, disputed: true });
    // «По правилу» takes the hold off; the decider's word is final: no new «Спор» of the sale.
    const rule = await call("boss", "POST", "/api/v1/sale-disputes/decide", { transactionId: ruled.sale, outcome: "rule", note: null });
    expect(rule.statusCode, rule.body).toBe(200);
    expect(await countedLineOf(ruled.annaShift, ruled.sale)).toMatchObject({ amountMills: 7_000, disputed: false });
    const again = await call("cora", "POST", `/api/v1/shift-reports/${coraShift}/disputes`, { transactionId: ruled.sale, note: "всё же мой" });
    expect(again.statusCode, again.body).toBe(409);
    expect(again.json()).toMatchObject({ reason: "owner_decision" });

    // A decision settles the held line too.
    const decided = await annaSale(3_000, 154);
    const otherShift = await veraFrom(153);
    await countedReport(users.cora!, otherShift, [mineLine(decided.sale, "mia-1", 3_000, { group: "near", amountMills: 0 })]);
    expect((await call("cora", "POST", `/api/v1/shift-reports/${otherShift}/disputes`, { transactionId: decided.sale, note: "мой фан" })).statusCode).toBe(200);
    expect(await countedLineOf(decided.annaShift, decided.sale)).toMatchObject({ disputed: true });
    const window = await call("boss", "GET", `/api/v1/sale-disputes/${decided.sale}`);
    expect(window.statusCode, window.body).toBe(200);
    const given = await call("boss", "POST", "/api/v1/sale-disputes/decide", {
      transactionId: decided.sale, outcome: "give", note: null, shares: [{ userId: users.cora, percent: 100 }], seenSides: window.json().parties.map((one: { userId: number }) => one.userId),
    });
    expect(given.statusCode, given.body).toBe(200);
    expect(await countedLineOf(decided.annaShift, decided.sale)).toMatchObject({ amountMills: 0, disputed: false, settled: "owner" });
  });
});

describe("the same line: a silent ledger, takes and paid days, and what changes while a door waits (PR-H3)", () => {
  beforeAll(begin, 180_000);
  afterAll(end);

  it("a ledger that cannot say refuses «Спор» (503) instead of sending a paid day's dispute on; nothing is written", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(60);
    const { sale } = await annaSale(6_000, 158);
    const coraShift = await insertShift(users.cora!, ["mia-1"], new Date(Date.now() - 157 * HOUR_MS), new Date(Date.now() - 156 * HOUR_MS), "closed");
    await countedReport(users.cora!, coraShift, [mineLine(sale, "mia-1", 6_000, { group: "near", amountMills: 0 })]);
    ledger.down = true;
    try {
      const refused = await call("cora", "POST", `/api/v1/shift-reports/${coraShift}/disputes`, { transactionId: sale, note: "фан писал мне" });
      expect(refused.statusCode, refused.body).toBe(503);
      expect(refused.json()).toMatchObject({ reason: "ledger_unavailable" });
    } finally {
      ledger.down = false;
    }
    expect(await openClaimOf(sale)).toBeUndefined();
  });

  it("a ledger that cannot say refuses a take (503) as it refuses «Спор», and its «Отменить» too; nothing is written", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(0);
    // Аня's counted report counts her sale; Боря's closed shift has it «Рядом»: his «моё» is a take of it.
    const { sale, annaShift, at } = await annaSale(4_000, 194);
    const bellaShift = await insertShift(users.bella!, ["mia-1"], new Date(at.getTime() - 30 * MINUTE_MS), new Date(at.getTime() + 30 * MINUTE_MS), "closed");
    const take = () => call("bella", "POST", `/api/v1/shift-reports/${bellaShift}/asks`, { transactionId: sale, statement: "mine", note: "мой фан" });
    ledger.down = true;
    try {
      const refused = await take();
      expect(refused.statusCode, refused.body).toBe(503);
      expect(refused.json()).toMatchObject({ reason: "ledger_unavailable" });
    } finally {
      ledger.down = false;
    }
    expect(await openClaimOf(sale)).toBeUndefined();
    expect(await countedLineOf(annaShift, sale)).toMatchObject({ amountMills: 4_000 });
    // The ledger answers: the take settles at once. Taken back while the ledger cannot say: refused the same way.
    const taken = await take();
    expect(taken.statusCode, taken.body).toBe(200);
    expect(await countedLineOf(annaShift, sale)).toMatchObject({ amountMills: 0 });
    ledger.down = true;
    try {
      const back = await call("bella", "DELETE", `/api/v1/shift-reports/${bellaShift}/asks/${sale}`);
      expect(back.statusCode, back.body).toBe(503);
      expect(back.json()).toMatchObject({ reason: "ledger_unavailable" });
    } finally {
      ledger.down = false;
    }
    expect(await countedLineOf(annaShift, sale)).toMatchObject({ amountMills: 0 });
  });

  it("the claims' pass leaves a take asked while the ledger cannot say whether the days are paid, and settles it once it can", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(3_000, 198);
    const now = Date.now();
    const bellaShift = await insertShift(users.bella!, ["mia-1"], new Date(now - 199 * HOUR_MS), new Date(now - 198 * HOUR_MS), "closed");
    const bellaHandin = await countedReport(users.bella!, bellaShift, [mineLine(sale, "mia-1", 3_000, { group: "near", statement: "mine", amountMills: 0, disputed: true, claimedMills: 3_000 })]);
    const asked = (await insertSaleClaim(app.db, {
      transactionId: sale, pageId: pages["mia-1"]!, kind: "claim", claimantUserId: users.bella!, claimantHandinId: bellaHandin, claimantVersion: 1,
      statement: "mine", shareWithUserId: null, claimantNote: "мой фан", claimedAt: new Date(), sideUserId: users.anna!, sideShiftId: annaShift, state: "asked",
    }, new Date()))!;
    const stateOf = async () => String((await q("select state from sale_claims where id = $1", [asked.id])).rows[0].state);
    ledger.down = true;
    try {
      await runSaleClaims(app);
    } finally {
      ledger.down = false;
    }
    expect(await stateOf()).toBe("asked");
    expect(await countedLineOf(annaShift, sale)).toMatchObject({ amountMills: 3_000 });
    await runSaleClaims(app);
    expect(await stateOf()).toBe("agreed");
    expect(await countedLineOf(annaShift, sale)).toMatchObject({ amountMills: 0 });
    expect(await countedLineOf(bellaShift, sale)).toMatchObject({ amountMills: 3_000 });
  });

  it("the decider waits for Gengar's deadline (409 arbiter); Gengar's verdict said again hears 409 verdict, not «no dispute»", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(60);
    const { sale } = await disputedMove(6_500, 162);
    expect((await openClaimOf(sale))!.arbiter_until).not.toBeNull();
    const early = await call("boss", "POST", "/api/v1/sale-disputes/decide", { transactionId: sale, outcome: "rule", note: null });
    expect(early.statusCode, early.body).toBe(409);
    expect(early.json()).toMatchObject({ reason: "arbiter" });
    const verdict = { shares: [{ person: "bella", percent: 100 }], why: "Фан писал Боре" };
    expect((await gengar("POST", `/api/v1/agent/sale-disputes/${sale}/verdict`, verdict)).statusCode).toBe(200);
    const repeated = await gengar("POST", `/api/v1/agent/sale-disputes/${sale}/verdict`, verdict);
    expect(repeated.statusCode, repeated.body).toBe(409);
    expect(repeated.json()).toMatchObject({ reason: "verdict" });
  });

  it("«Не согласен» while another question of the sale is still asked is the decider's at once, never Gengar's", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(60);
    const { sale, annaShift } = await annaSale(5_500, 166);
    const bellaShift = await insertShift(users.bella!, ["mia-1"], new Date(Date.now() - 165 * HOUR_MS), new Date(Date.now() - 164 * HOUR_MS), "closed");
    const bellaHandin = await countedReport(users.bella!, bellaShift, [mineLine(sale, "mia-1", 5_500, { group: "near", statement: "mine", amountMills: 0, disputed: true, claimedMills: 5_500 })]);
    const asked = (await insertSaleClaim(app.db, {
      transactionId: sale, pageId: pages["mia-1"]!, kind: "claim", claimantUserId: users.bella!, claimantHandinId: bellaHandin, claimantVersion: 1,
      statement: "mine", shareWithUserId: null, claimantNote: "мой фан", claimedAt: new Date(), sideUserId: users.anna!, sideShiftId: annaShift, state: "asked",
    }, new Date()))!;
    await insertSaleClaim(app.db, {
      transactionId: sale, pageId: pages["mia-1"]!, kind: "question", claimantUserId: null, claimantHandinId: null, claimantVersion: null, statement: null,
      shareWithUserId: null, claimantNote: null, claimedAt: new Date(), sideUserId: null, sideShiftId: null, state: "asked", askedOf: "chatters", question: "Чья продажа?",
    }, new Date());
    await answerSaleClaim(app, annaActor(), { claimId: asked.id, answer: "disagree", note: "мой фан" });
    expect((await q("select state, arbiter_until from sale_claims where id = $1", [asked.id])).rows[0]).toEqual({ state: "owner", arbiter_until: null });
  });

  it("an appeal of Gengar's verdict on the losing side's paid day is refused: its $0 line is what undoing the verdict rewrites", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(60);
    const { sale, annaShift } = await disputedMove(4_500, 170);
    expect((await gengar("POST", `/api/v1/agent/sale-disputes/${sale}/verdict`, { shares: [{ person: "bella", percent: 100 }], why: "Фан писал Боре" })).statusCode).toBe(200);
    expect(await countedLineOf(annaShift, sale)).toMatchObject({ amountMills: 0, settled: "owner" });
    const day = await reportDateOf(annaShift);
    ledger.paid.add(`anna:${day}`);
    try {
      const appeal = await call("bella", "POST", `/api/v1/shift-reports/${bellaGoing}/appeals`, { transactionId: sale, note: null });
      expect(appeal.statusCode, appeal.body).toBe(409);
      expect(appeal.json()).toMatchObject({ reason: "day_paid" });
    } finally {
      ledger.paid.delete(`anna:${day}`);
    }
  });

  it("a 70/30 give from the draft of a closed shift not handed in keeps the giver's 70 in that draft", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(0);
    const { sale, annaShift } = await annaSale(10_000, 174, { counted: false });
    expect((await rowOf("anna", annaShift, sale))?.amountMills).toBe(10_000);
    const moved = await call("anna", "POST", `/api/v1/shift-reports/${annaShift}/moves`, {
      transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 70 }, { userId: users.bella, percent: 30 }],
    });
    expect(moved.statusCode, moved.body).toBe(200);
    expect((await rowOf("anna", annaShift, sale))?.amountMills).toBe(7_000);
    expect((await q(`select x.shift_id::int as shift from sale_decision_deliveries x join sale_owner_decisions d on d.id = x.decision_id
      where d.transaction_id = $1 and d.state = 'active' and x.recipient_user_id = $2`, [sale, users.anna])).rows[0]).toEqual({ shift: annaShift });
  }, ROWS_TIMEOUT_MS);

  it("a take's half never lands by a word in the side's report of a paid day, though its line counted nothing: the owner decides", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(6_000, 186, { counted: false });
    // Аня's report of a paid day holds her sale at $0: she said «не моё».
    await countedReport(users.anna!, annaShift, [mineLine(sale, "mia-1", 6_000, { statement: "not_mine", amountMills: 0 })], true);
    const now = Date.now();
    const bellaShift = await insertShift(users.bella!, ["mia-1"], new Date(now - 187 * HOUR_MS), new Date(now - 186 * HOUR_MS), "closed");
    const bellaHandin = await countedReport(users.bella!, bellaShift, [mineLine(sale, "mia-1", 6_000, {
      group: "near", amountMills: 0, statement: "share", shareWithUserId: users.anna!, disputed: true, claimedMills: 3_000,
      rule: { home: "shift", reason: "holder", shareMills: 0, toUserId: users.anna!, senderUserId: null },
    })]);
    const asked = (await insertSaleClaim(app.db, {
      transactionId: sale, pageId: pages["mia-1"]!, kind: "claim", claimantUserId: users.bella!, claimantHandinId: bellaHandin, claimantVersion: 1,
      statement: "share", shareWithUserId: users.anna!, claimantNote: "вели вдвоём", claimedAt: new Date(), sideUserId: users.anna!, sideShiftId: annaShift, state: "asked",
    }, new Date()))!;
    const settled = await app.db.transaction(async (tx) => {
      const txDb = tx as unknown as Database;
      await lockSaleSettlements(txDb);
      return settleTakeWithin(txDb, {
        claimId: asked.id, paid: new Map([[annaShift, true], [bellaShift, null]]), now: new Date(),
        by: { door: "workboard", actorUserId: users.bella!, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null },
      });
    });
    expect(settled?.outcome).toBe("decider");
    expect((await q("select state, escalated_why from sale_claims where id = $1", [asked.id])).rows[0]).toEqual({ state: "owner", escalated_why: "paid" });
    expect((await countedLineOf(annaShift, sale))?.amountMills).toBe(0);
  });

  // Review 2026-12 (8): «Спор» while another claim of the sale waits for the decider (written before the holds) is
  // written too and holds the line that counts the sale; a «моё» that waits at $0 is no hold and stays as it is.
  it("«Спор» while another claim of the sale waits for the decider holds the counting line too; a «моё» waiting at $0 stays as it is", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(0);
    const { sale, annaShift, at } = await annaSale(5_500, 202);
    const bellaShift = await insertShift(users.bella!, ["mia-1"], new Date(at.getTime() - 30 * MINUTE_MS), new Date(at.getTime() + 30 * MINUTE_MS), "closed");
    const bellaHandin = await countedReport(users.bella!, bellaShift, [mineLine(sale, "mia-1", 5_500, { group: "near", statement: "mine", amountMills: 0, disputed: true, claimedMills: 5_500 })]);
    await insertSaleClaim(app.db, {
      transactionId: sale, pageId: pages["mia-1"]!, kind: "claim", claimantUserId: users.bella!, claimantHandinId: bellaHandin, claimantVersion: 1,
      statement: "mine", shareWithUserId: null, claimantNote: "мой фан", claimedAt: new Date(), sideUserId: users.anna!, sideShiftId: annaShift,
      state: "owner", escalatedAt: new Date(), escalatedWhy: "disagree",
    }, new Date());
    expect(await countedLineOf(annaShift, sale)).toMatchObject({ amountMills: 5_500, disputed: false });
    // Вера's report holds the sale «Рядом»: her «Спор» is written, and Аня's line says it is disputed.
    const veraShift = await insertShift(users.cora!, ["mia-1"], new Date(at.getTime() - 20 * MINUTE_MS), new Date(at.getTime() + 20 * MINUTE_MS), "closed");
    await countedReport(users.cora!, veraShift, [mineLine(sale, "mia-1", 5_500, { group: "near", amountMills: 0 })]);
    const disputed = await call("cora", "POST", `/api/v1/shift-reports/${veraShift}/disputes`, { transactionId: sale, note: "фан писал мне" });
    expect(disputed.statusCode, disputed.body).toBe(200);
    expect(await countedLineOf(annaShift, sale)).toMatchObject({ amountMills: 5_500, disputed: true });
    expect(await countedLineOf(bellaShift, sale)).toMatchObject({ amountMills: 0, disputed: true, claimedMills: 5_500 });
    expect((await q("select origin from sale_claims where transaction_id = $1 and state = 'owner' order by id", [sale])).rows.map((row) => row.origin)).toEqual(["version", "move"]);
  });

  // Review 2026-12 (b): a take its side disputes goes back to the rule, and the report that counts the sale then holds it
  // until the decider's word.
  it("a take disputed by its side goes back to the rule and holds the counting line until the decider's word", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(0);
    const { sale, annaShift, at } = await annaSale(4_200, 206);
    const bellaShift = await insertShift(users.bella!, ["mia-1"], new Date(at.getTime() - 30 * MINUTE_MS), new Date(at.getTime() + 30 * MINUTE_MS), "closed");
    const taken = await call("bella", "POST", `/api/v1/shift-reports/${bellaShift}/asks`, { transactionId: sale, statement: "mine", note: "мой фан" });
    expect(taken.statusCode, taken.body).toBe(200);
    expect(await countedLineOf(annaShift, sale)).toMatchObject({ amountMills: 0 });
    const take = Number((await q("select id from sale_claims where transaction_id = $1 and state = 'agreed'", [sale])).rows[0].id);
    const disagreed = await call("anna", "POST", `/api/v1/sale-claims/${take}/answer`, { answer: "disagree", note: "мой фан" });
    expect(disagreed.statusCode, disagreed.body).toBe(200);
    expect(await countedLineOf(annaShift, sale)).toMatchObject({ amountMills: 4_200, disputed: true });
    const rule = await call("boss", "POST", "/api/v1/sale-disputes/decide", { transactionId: sale, outcome: "rule", note: null });
    expect(rule.statusCode, rule.body).toBe(200);
    expect(await countedLineOf(annaShift, sale)).toMatchObject({ amountMills: 4_200, disputed: false });
  });

  // Review 2026-12 (R03, d): a word never moves money of a paid day. «Согласен» and «Не согласен» there are the owner's
  // (`paid`), the reports as they are; a take written into a report of a paid day is not taken back; a ledger that
  // cannot say takes no answer of a claim that names a sale.
  it("a paid day takes no word: «Согласен» and «Не согласен» go to the owner, a take written there is not taken back, a silent ledger takes no answer", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(60);
    for (const [answer, hoursAgo] of [["agree", 210], ["disagree", 214]] as const) {
      const { sale, annaShift, at } = await annaSale(3_300, hoursAgo);
      const bellaShift = await insertShift(users.bella!, ["mia-1"], new Date(at.getTime() - 30 * MINUTE_MS), new Date(at.getTime() + 30 * MINUTE_MS), "closed");
      const bellaHandin = await countedReport(users.bella!, bellaShift, [mineLine(sale, "mia-1", 3_300, { group: "near", statement: "mine", amountMills: 0, disputed: true, claimedMills: 3_300 })]);
      const asked = (await insertSaleClaim(app.db, {
        transactionId: sale, pageId: pages["mia-1"]!, kind: "claim", claimantUserId: users.bella!, claimantHandinId: bellaHandin, claimantVersion: 1,
        statement: "mine", shareWithUserId: null, claimantNote: "мой фан", claimedAt: new Date(), sideUserId: users.anna!, sideShiftId: annaShift, state: "asked",
      }, new Date()))!;
      ledger.down = true;
      try {
        const refused = await call("anna", "POST", `/api/v1/sale-claims/${asked.id}/answer`, { answer, note: "мой фан" });
        expect(refused.statusCode, `${answer}: ${refused.body}`).toBe(503);
      } finally {
        ledger.down = false;
      }
      expect((await q("select state from sale_claims where id = $1", [asked.id])).rows[0].state).toBe("asked");
      const day = await reportDateOf(annaShift);
      ledger.paid.add(`anna:${day}`);
      try {
        const answered = await call("anna", "POST", `/api/v1/sale-claims/${asked.id}/answer`, { answer, note: "мой фан" });
        expect(answered.statusCode, `${answer}: ${answered.body}`).toBe(200);
      } finally {
        ledger.paid.delete(`anna:${day}`);
      }
      expect((await q("select state, escalated_why, arbiter_until from sale_claims where id = $1", [asked.id])).rows[0], answer)
        .toEqual({ state: "owner", escalated_why: "paid", arbiter_until: null });
      expect(await countedLineOf(annaShift, sale), answer).toMatchObject({ amountMills: 3_300, disputed: false });
      expect(await countedLineOf(bellaShift, sale), answer).toMatchObject({ amountMills: 0, claimedMills: 3_300 });
    }
    // Боря's take written into Аня's report; her day paid since: his «Отменить» is refused, nothing goes back.
    const { sale, annaShift, at } = await annaSale(2_800, 218);
    const bellaShift = await insertShift(users.bella!, ["mia-1"], new Date(at.getTime() - 30 * MINUTE_MS), new Date(at.getTime() + 30 * MINUTE_MS), "closed");
    const taken = await call("bella", "POST", `/api/v1/shift-reports/${bellaShift}/asks`, { transactionId: sale, statement: "mine", note: "мой фан" });
    expect(taken.statusCode, taken.body).toBe(200);
    expect(await countedLineOf(annaShift, sale)).toMatchObject({ amountMills: 0, settled: "agreed" });
    const day = await reportDateOf(annaShift);
    ledger.paid.add(`anna:${day}`);
    try {
      const back = await call("bella", "DELETE", `/api/v1/shift-reports/${bellaShift}/asks/${sale}`);
      expect(back.statusCode, back.body).toBe(409);
      expect(back.json()).toMatchObject({ reason: "day_paid" });
    } finally {
      ledger.paid.delete(`anna:${day}`);
    }
    expect(await countedLineOf(annaShift, sale)).toMatchObject({ amountMills: 0 });
    expect((await q("select state from sale_claims where transaction_id = $1", [sale])).rows.map((row) => row.state)).toEqual(["agreed"]);
  });

  // Review 2026-12 (d): the side of a take saying «моё» back is their «Не согласен» to it; on a day the take was paid by,
  // both go to the owner (`paid`) and nothing goes back by a word.
  it("a counter take of a take written into a paid day is the owner's: both claims `paid`, the reports as they are", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(0);
    const { sale, annaShift, at } = await annaSale(5_100, 222, { counted: false });
    // Боря's take of Аня's sale, settled: her report of a paid day holds it at $0 by it, his counts it whole.
    await countedReport(users.anna!, annaShift, [mineLine(sale, "mia-1", 5_100, { amountMills: 0, settled: "agreed" })], true);
    const bellaShift = await insertShift(users.bella!, ["mia-1"], new Date(at.getTime() - 30 * MINUTE_MS), new Date(at.getTime() + 30 * MINUTE_MS), "closed");
    const bellaHandin = await countedReport(users.bella!, bellaShift, [mineLine(sale, "mia-1", 5_100, { group: "near", statement: "mine", settled: "agreed" })]);
    const take = (await insertSaleClaim(app.db, {
      transactionId: sale, pageId: pages["mia-1"]!, kind: "claim", claimantUserId: users.bella!, claimantHandinId: bellaHandin, claimantVersion: 1,
      statement: "mine", shareWithUserId: null, claimantNote: "мой фан", claimedAt: new Date(), sideUserId: users.anna!, sideShiftId: annaShift, state: "agreed",
    }, new Date()))!;
    await updateSaleClaim(app.db, take.id, { silenceAt: new Date(), closedAt: new Date() }, new Date());
    // Аня's «моё» back from another shift of hers.
    const annaOther = await insertShift(users.anna!, ["mia-1"], new Date(at.getTime() - 40 * MINUTE_MS), new Date(at.getTime() + 40 * MINUTE_MS), "closed");
    const annaHandin = await ensureHandin(app.db as unknown as Database, { shiftId: annaOther, userId: users.anna!, personId: null, reportDate: await reportDateOf(annaOther) });
    const counter = (await insertSaleClaim(app.db, {
      transactionId: sale, pageId: pages["mia-1"]!, kind: "claim", claimantUserId: users.anna!, claimantHandinId: annaHandin.id, claimantVersion: null,
      statement: "mine", shareWithUserId: null, claimantNote: "моя продажа", claimedAt: new Date(), sideUserId: users.bella!, sideShiftId: bellaShift, state: "asked",
    }, new Date()))!;
    const settled = await app.db.transaction(async (tx) => {
      const txDb = tx as unknown as Database;
      await lockSaleSettlements(txDb);
      return settleTakeWithin(txDb, {
        claimId: counter.id, paid: new Map([[annaShift, true], [bellaShift, null]]), now: new Date(),
        by: { door: "workboard", actorUserId: users.anna!, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null },
      });
    });
    expect(settled?.outcome).toBe("decider");
    expect((await q("select id::int, state, escalated_why from sale_claims where id = any($1::bigint[]) order by id", [[take.id, counter.id]])).rows)
      .toEqual([{ id: take.id, state: "owner", escalated_why: "paid" }, { id: counter.id, state: "owner", escalated_why: "paid" }]);
    expect(await countedLineOf(annaShift, sale)).toMatchObject({ amountMills: 0, settled: "agreed" });
    expect(await countedLineOf(bellaShift, sale)).toMatchObject({ amountMills: 5_100 });
  });

  it.each(["both", "paid", "third"] as const)("settles matching halves only for the unpaid holders (%s)", async (mode) => {
    if (!testDb) return;
    const { sale, annaShift, at } = await annaSale(8_000, mode === "both" ? 114 : mode === "paid" ? 118 : 122);
    const sides = [users.bella!, mode === "third" ? users.cora! : users.anna!];
    const now = new Date();
    const paid = new Map<number, boolean | null>([[annaShift, mode === "paid"]]);
    let first = 0;
    for (const [i, userId] of sides.entries()) {
      const shiftId = userId === users.anna ? annaShift : await insertShift(userId, ["mia-1"], new Date(at.getTime() - 30 * MINUTE_MS), new Date(at.getTime() + 30 * MINUTE_MS), "closed");
      if (userId !== users.anna) paid.set(shiftId, false);
      const handin = await ensureHandin(app.db, { shiftId, userId, personId: null, reportDate: await reportDateOf(shiftId) });
      const side = sides[1 - i]!;
      const row = (await insertSaleClaim(app.db, {
        transactionId: sale, pageId: pages["mia-1"]!, kind: "claim", claimantUserId: userId, claimantHandinId: handin.id, claimantVersion: null,
        statement: "share", shareWithUserId: side, claimantNote: "пополам", claimedAt: now, sideUserId: side, sideShiftId: null, state: "asked", origin: "draft",
      }, now))!;
      if (i === 0) first = row.id;
    }
    const result = await app.db.transaction(async (tx) => {
      const db = tx as unknown as Database;
      await lockSaleSettlements(db);
      return settleTakeWithin(db, { claimId: first, paid, now,
        by: { door: "workboard", actorUserId: users.bella!, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null },
      });
    });
    expect(result?.outcome).toBe(mode === "both" ? "settled" : "decider");
    expect((await countedLineOf(annaShift, sale))?.amountMills).toBe(mode === "both" ? 4_000 : 8_000);
    if (mode === "both") expect((await q("select state from sale_claims where transaction_id = $1", [sale])).rows).toEqual([{ state: "agreed" }, { state: "agreed" }]);
  });

  // Review 2026-12 (R08, e): «По правилу» of any claim of whose the sale is (a double count too) blocks a new «Спор»,
  // Gengar's line and another person's take; the one the rule left the sale to still gives a share.
  it("«По правилу» of a double count is final for a new «Спор» and another's take; the one the rule left it to still gives a share", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(0);
    const { sale, annaShift, at } = await annaSale(7_400, 226);
    const veraShift = await insertShift(users.cora!, ["mia-1"], new Date(at.getTime() - 20 * MINUTE_MS), new Date(at.getTime() + 20 * MINUTE_MS), "closed");
    const veraHandin = await countedReport(users.cora!, veraShift, [mineLine(sale, "mia-1", 7_400)]);
    await insertSaleClaim(app.db, {
      transactionId: sale, pageId: pages["mia-1"]!, kind: "double", claimantUserId: users.cora!, claimantHandinId: veraHandin, claimantVersion: 1,
      statement: null, shareWithUserId: null, claimantNote: null, claimedAt: new Date(), sideUserId: users.anna!, sideShiftId: annaShift,
      state: "owner", escalatedAt: new Date(), escalatedWhy: "double",
    }, new Date());
    const rule = await call("boss", "POST", "/api/v1/sale-disputes/decide", { transactionId: sale, outcome: "rule", note: null });
    expect(rule.statusCode, rule.body).toBe(200);
    const again = await call("cora", "POST", `/api/v1/shift-reports/${veraShift}/disputes`, { transactionId: sale, note: "всё же моя" });
    expect(again.statusCode, again.body).toBe(409);
    expect(again.json()).toMatchObject({ reason: "owner_decision" });
    const bellaShift = await insertShift(users.bella!, ["mia-1"], new Date(at.getTime() - 30 * MINUTE_MS), new Date(at.getTime() + 30 * MINUTE_MS), "closed");
    const take = await call("bella", "POST", `/api/v1/shift-reports/${bellaShift}/asks`, { transactionId: sale, statement: "mine", note: "мой фан" });
    expect(take.statusCode, take.body).toBe(409);
    expect(take.json()).toMatchObject({ reason: "owner_decision" });
    const word = await call("bella", "PUT", `/api/v1/shift-reports/${bellaShift}/lines/${sale}`, { statement: "mine", note: "всё же моя" });
    expect(word.statusCode, word.body).toBe(409);
    expect(word.json()).toMatchObject({ reason: "owner_decision" });
    const row = (await rowOf("anna", annaShift, sale))!;
    expect(row.game?.actions).toContain("give");
    expect(row.game?.actions).not.toContain("dispute");
    const moved = await call("anna", "POST", `/api/v1/shift-reports/${annaShift}/moves`, {
      transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 70 }, { userId: users.bella, percent: 30 }],
    });
    expect(moved.statusCode, moved.body).toBe(200);
  }, ROWS_TIMEOUT_MS);

  // Review 2026-12 (P1-9): a net, a page or a moment corrected while the ledger was asked is 409 `stale` in the turn —
  // the reports and the deliveries would count the old sale.
  it("a decision refuses a sale whose net, page or moment changed while the ledger was asked: 409 stale, nothing written", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(6_600, 230);
    const read = (await listHandinSalesByIds(app.db, [sale]))[0]!;
    const changes: Array<[string, string]> = [
      ["update transactions set creator_net_amount_mills = 6700 where id = $1", "update transactions set creator_net_amount_mills = 6600 where id = $1"],
      [`update transactions set platform_account_id = ${pages["mia-2"]} where id = $1`, `update transactions set platform_account_id = ${pages["mia-1"]} where id = $1`],
      ["update transactions set occurred_at = occurred_at - interval '1 minute' where id = $1", "update transactions set occurred_at = occurred_at + interval '1 minute' where id = $1"],
    ];
    for (const [change, back] of changes) {
      ledger.onAsk = async () => {
        await q(change, [sale]);
      };
      try {
        await expect(applySaleDecision(app, {
          transactionId: sale,
          insert: {
            kind: "split", shares: [{ userId: users.anna!, percent: 50 }, { userId: users.bella!, percent: 50 }], pot: null, outcome: "said", note: "Оба вели фана",
            decidedByUserId: null, decidedAt: new Date(), saidBy: "Генгар", source: "agent", ledgerDecisionId: null, ledgerRef: null, agentKeyId: gengarKeyId, line: 2,
          },
          madeFor: (decisionId) => ({ kind: "decision", decisionId: decisionId ?? 0, transactionId: sale, outcome: "said" }),
          by: { door: "workboard", actorUserId: users.boss!, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null },
        }, read, new Date()), change).rejects.toMatchObject({ statusCode: 409, reason: "stale" });
      } finally {
        ledger.onAsk = null;
        await q(back, [sale]);
      }
    }
    expect(await activeOf(sale)).toBeUndefined();
    expect(await countedLineOf(annaShift, sale)).toMatchObject({ amountMills: 6_600 });
  });

  // Review 2026-12 (R05): a report of the sale handed in while a take waited for the ledger: its day was never asked, so
  // the take settles nothing — 409 `stale`, nothing written.
  it("a take refuses a report of the sale that appeared while the ledger was asked: 409 stale, nothing written", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(0);
    const { sale, annaShift, at } = await annaSale(3_900, 234, { counted: false });
    // Вера's counted report holds the sale «Рядом»: the take asks the ledger of her day.
    const veraShift = await insertShift(users.cora!, ["mia-1"], new Date(at.getTime() - 20 * MINUTE_MS), new Date(at.getTime() + 20 * MINUTE_MS), "closed");
    await countedReport(users.cora!, veraShift, [mineLine(sale, "mia-1", 3_900, { group: "near", amountMills: 0 })]);
    const bellaShift = await insertShift(users.bella!, ["mia-1"], new Date(at.getTime() - 30 * MINUTE_MS), new Date(at.getTime() + 30 * MINUTE_MS), "closed");
    ledger.onAsk = async () => {
      await countedReport(users.anna!, annaShift, [mineLine(sale, "mia-1", 3_900)]);
    };
    try {
      const taken = await call("bella", "POST", `/api/v1/shift-reports/${bellaShift}/asks`, { transactionId: sale, statement: "mine", note: "мой фан" });
      expect(taken.statusCode, taken.body).toBe(409);
      expect(taken.json()).toMatchObject({ reason: "stale" });
    } finally {
      ledger.onAsk = null;
    }
    expect(Number((await q("select count(*)::int as n from sale_claims where transaction_id = $1", [sale])).rows[0].n)).toBe(0);
    expect(await countedLineOf(annaShift, sale)).toMatchObject({ amountMills: 3_900 });
  });

  // Review 2026-12 (R09): a give reads the report's phase again in its turn, under the settlements' lock.
  it("a give checks the report's phase again in its turn: a report gone to its check meanwhile takes none (409 phase)", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(0);
    const { sale, annaShift } = await annaSale(8_800, 238);
    const handinId = Number((await q("select id from shift_handins where shift_id = $1", [annaShift])).rows[0].id);
    ledger.onAsk = async () => {
      await setHandinPhase(app.db as unknown as Database, { handinId, phase: "checking", at: new Date() });
    };
    try {
      const moved = await call("anna", "POST", `/api/v1/shift-reports/${annaShift}/moves`, {
        transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 70 }, { userId: users.bella, percent: 30 }],
      });
      expect(moved.statusCode, moved.body).toBe(409);
      expect(moved.json()).toMatchObject({ reason: "phase" });
    } finally {
      ledger.onAsk = null;
      await setHandinPhase(app.db as unknown as Database, { handinId, phase: "counted", at: new Date() });
    }
    expect(await activeOf(sale)).toBeUndefined();
    expect(await countedLineOf(annaShift, sale)).toMatchObject({ amountMills: 8_800 });
  });

  it("a dispute and Gengar's verdict are for the sale's people: a third chatter's «Рядом» row at $0 says neither, only whose the sale is", async (context) => {
    if (!testDb) return context.skip();
    await setMinutes(60);
    const { sale, annaShift, at } = await disputedMove(9_500, 180);
    // Вера's counted report holds the sale at $0: «Рядом», Аня's by the rule, nothing said on it.
    const veraShift = await insertShift(users.cora!, ["mia-1"], new Date(at.getTime() - 30 * MINUTE_MS), new Date(at.getTime() + 30 * MINUTE_MS), "closed");
    await countedReport(users.cora!, veraShift, [mineLine(sale, "mia-1", 9_500, {
      group: "near", amountMills: 0, rule: { home: "shift", reason: "holder", shareMills: 0, toUserId: users.anna!, senderUserId: null },
    })]);
    // On Gengar's line: its sides read it, Вера nothing of it — not that it is disputed, nor the move's decision.
    expect((await rowOf("anna", annaShift, sale))?.dispute).toMatchObject({ at: "gengar" });
    const open = (await rowOf("cora", veraShift, sale))!;
    expect(open.dispute).toBeNull();
    expect(open.reasonWords).not.toMatch(/спор|Генгар/);
    expect(open.game).toMatchObject({ disputed: false, line: null, decisionId: null, why: null });
    // Gengar's verdict: «решил Генгар» for the side it gave nothing; Вера's row says whose the sale is now, never who decided.
    expect((await gengar("POST", `/api/v1/agent/sale-disputes/${sale}/verdict`, { shares: [{ person: "bella", percent: 100 }], why: "Фан писал Боре" })).statusCode).toBe(200);
    expect((await rowOf("anna", annaShift, sale))?.reasonWords).toBe("решил Генгар");
    const decided = (await rowOf("cora", veraShift, sale))!;
    expect(decided.reasonWords).not.toMatch(/Генгар/);
    expect(decided.owner).toMatchObject({ kind: "user", userId: users.bella });
    expect(decided.game).toMatchObject({ disputed: false, line: null, decisionId: null, why: null });
  }, ROWS_TIMEOUT_MS);
});
