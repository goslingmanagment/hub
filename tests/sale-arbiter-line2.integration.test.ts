import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { shiftReportResponseSchema, type AdminPersonCreateBody, type ShiftReportResponse } from "@agency_hub_core/contracts";
import {
  assignUserToPage, createFanslyPage, createModel, ensureHandin, insertHandinVersion, insertSaleClaim, listAppealedPersons, setConfigOverride,
  setHandinPhase, updateSaleClaim, type Database, type HandinVersionLine,
} from "@agency_hub_core/db";
import { moscowDayOfMs } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { AGENT_KEY_TOKEN_PREFIX, createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { createPerson } from "../apps/runtime/src/services/people/index.ts";
import { arbiterUntilFor, moscowClock } from "../apps/runtime/src/services/sale-arbiter.ts";
import { answerSaleClaim, runSaleClaims } from "../apps/runtime/src/services/sale-claims.ts";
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

/** The ledger's word on a day, by «person:day»: true — paid; anything else — not known. */
const ledger = vi.hoisted(() => ({ paid: new Set<string>() }));
vi.mock("../apps/runtime/src/services/shift-report-draft.ts", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  return {
    ...real,
    ledgerDayPaid: async (_app: unknown, input: { personCode: string | null; reportDate: string }) =>
      (ledger.paid.has(`${input.personCode}:${input.reportDate}`) ? true : null),
  };
});

const AUDIT = { source: "cli" } as const;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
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

describe("Gengar's line of a sale's dispute, his decision, its announcement and its appeal (PR-H3)", () => {
  beforeAll(async () => {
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
  }, 180_000);

  afterAll(async () => {
    await server?.close();
    await testDb?.stop();
  });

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

    // His time runs out: «Ждут вас» shows it to the decider at once, and a decision of Gengar's is 409 arbiter_expired.
    await q("update sale_claims set arbiter_until = now() - interval '1 minute' where id = $1", [claim.id]);
    const waiting = await call("boss", "GET", "/api/v1/matters/waiting");
    expect(waiting.statusCode, waiting.body).toBe(200);
    expect(await disputeMatterOpen(sale)).toBe(true);
    expect((await rowOf("anna", annaShift, sale))?.reasonWords).toBe("спор у владельца");
    const late = await gengar("POST", `/api/v1/agent/sale-disputes/${sale}/verdict`, { shares: [{ person: "anna", percent: 50 }, { person: "bella", percent: 50 }], why: "Оба вели фана" });
    expect(late.statusCode, late.body).toBe(409);
    expect(late.json()).toMatchObject({ reason: "arbiter_expired" });
    expect((await gengar("GET", "/api/v1/agent/sale-disputes")).json().disputes.some((one: { transactionId: number }) => one.transactionId === sale)).toBe(false);
  });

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
    } finally {
      await setMinutes(60);
    }
  });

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
  });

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
});
