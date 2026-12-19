import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { shiftReportResponseSchema, type AdminPersonCreateBody } from "@agency_hub_core/contracts";
import {
  assignUserToPage, createFanslyPage, createModel, ensureHandin, insertAgentKey, insertHandinVersion, insertSaleClaim, listHandinSalesByIds, openMatter,
  setHandinPhase, syncShiftRows, type Database, type HandinVersionLine,
} from "@agency_hub_core/db";
import { moscowDayOfMs, sha256Hex } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { AGENT_KEY_TOKEN_PREFIX, createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { createPerson } from "../apps/runtime/src/services/people/index.ts";
import { answerSaleClaim, applySaleDecision, runSaleClaims } from "../apps/runtime/src/services/sale-claims.ts";
import { readSaleDecisionsFeed } from "../apps/runtime/src/services/sale-decisions-feed.ts";
import { landPendingDeliveries, landingPagesOf } from "../apps/runtime/src/services/sale-landing.ts";
import { settleGoneShifts, syncCheckMatters } from "../apps/runtime/src/services/shift-handin-check.ts";
import { SALE_RULE } from "../apps/runtime/src/services/sale-rule.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// The sale game's foundation (PR-H1): a share that comes lands in the person's going or next shift of the sale's model,
// never into a closed report whose line holds nothing; a person is credited once however many reports hold the sale;
// every delivery move reaches the ledger's feed ('changed', `pendingDeliveries`, `appliedDeliveries[].shiftId`,
// `appealedPersons`); a hand-in, a shift's merge or cancel, and the shift rows' sync keep deliveries where they belong;
// a share that cannot land is the owner's (`sale.delivery_stuck`, «Зачесть в последний отчёт»). Synthetic people,
// pages, fans and amounts only: models «mia» (mia-1, mia-2) and «zoe» (zoe-1).

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const AUDIT = { source: "cli" } as const;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const AGENT_KEY = `${AGENT_KEY_TOKEN_PREFIX}sale-game-foundation-key`;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
const cookies: Record<string, string> = {};
const users: Record<string, number> = {};
const pages: Record<string, number> = {};
let fan = 0;
let agentKeyId = 0;
let refSeq = 0;

const q = (text: string, params: unknown[] = []) => testDb!.pool.query(text, params);
const session = (who: string, method: "GET" | "POST", url: string, payload?: Record<string, unknown>) =>
  server!.inject({ method, url, headers: { cookie: cookies[who]! }, ...(payload ? { payload } : {}) });

async function insertSale(pageLabel: string, netMills: number, occurredAt: Date, home: "nobody" | "waiting" = "nobody"): Promise<number> {
  refSeq += 1;
  const tx = await q(
    `insert into transactions (platform_account_id, fan_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
       gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, platform_fee_mills, occurred_at, source, currency)
     values ($1, $2, $3, 'tip', 'tip', 'posted', 'ok', $4, $4, $4, 0, $5::timestamptz, 'fansly:rest', 'USD') returning id`,
    [pages[pageLabel], fan, `sale-game-${refSeq}`, netMills, occurredAt.toISOString()],
  );
  const id = Number(tx.rows[0].id);
  await q(`insert into sale_homes (transaction_id, page_id, occurred_at, net_mills, home, reason, shares, rule_version, computed_at, waits_until)
    values ($1, $2, $3, $4, $5, $6, '[]'::jsonb, '2026-11-12.1', now(), $7::timestamptz)`,
  [id, pages[pageLabel], occurredAt.toISOString(), netMills, home, home === "waiting" ? "ppv_sender_waiting" : "no_holder",
    home === "waiting" ? new Date(occurredAt.getTime() + 7 * DAY_MS).toISOString() : null]);
  return id;
}

async function insertShift(userId: number, labels: string[], startedAt: Date, endedAt: Date, state: "going" | "closed"): Promise<number> {
  const row = await q(
    `insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages)
     values ($1, $2, $3::timestamptz, $4::timestamptz, 120, 30, $5::date, $6::jsonb) returning id`,
    [userId, state, startedAt.toISOString(), endedAt.toISOString(), moscowDayOfMs(startedAt.getTime()),
      JSON.stringify(labels.map((pageLabel) => ({ pageLabel, activeMinutes: 120, messages: 30, salesFrom: startedAt.toISOString() })))],
  );
  return Number(row.rows[0].id);
}

const line = (transactionId: number, pageLabel: string, netMills: number, over: Partial<HandinVersionLine>): HandinVersionLine => ({
  transactionId, offPlatformId: null, group: "near", pageLabel, kind: "tip", occurredAt: new Date().toISOString(), netMills,
  rule: { home: "nobody", reason: "no_holder", shareMills: 0, toUserId: null, senderUserId: null },
  alreadyIn: null, statement: null, shareWithUserId: null, note: null, amountMills: 0, added: false, disputed: false, ...over,
});

/** A counted report of a closed shift with the lines given, written as the person's own version. */
async function countedReport(userId: number, shiftId: number, lines: HandinVersionLine[]): Promise<number> {
  const db = app.db as unknown as Database;
  const reportDate = String((await q("select to_char(report_date, 'YYYY-MM-DD') as d from shifts where id = $1", [shiftId])).rows[0].d);
  const handin = await ensureHandin(db, { shiftId, userId, personId: null, reportDate });
  const labels = [...new Set(lines.map((one) => one.pageLabel!))];
  const total = lines.reduce((sum, one) => sum + one.amountMills, 0);
  await insertHandinVersion(db, {
    handin, door: "workboard", actorUserId: userId, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null, totalMills: total,
    pages: labels.map((pageLabel) => ({ pageLabel, amountMills: lines.filter((one) => one.pageLabel === pageLabel).reduce((sum, one) => sum + one.amountMills, 0) })),
    lines, offPlatform: [], comment: "", modelComments: {}, dayPaid: null, ruleVersion: SALE_RULE.version, reportDate, at: new Date(),
  });
  await setHandinPhase(db, { handinId: handin.id, phase: "counted", at: new Date() });
  return handin.id;
}

async function newestLine(shiftId: number, transactionId: number): Promise<{ version: number; line: HandinVersionLine | undefined }> {
  const row = (await q(`select v.version, v.lines from shift_handins h join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version
    where h.shift_id = $1`, [shiftId])).rows[0] as { version: number; lines: HandinVersionLine[] } | undefined;
  return { version: row?.version ?? 0, line: row?.lines.find((one) => one.transactionId === transactionId) };
}

const deliveriesOf = async (transactionId: number) => (await q(
  `select x.recipient_user_id::int as recipient, x.state, x.shift_id::int as shift, x.owner_since is not null as owner
   from sale_decision_deliveries x join sale_owner_decisions d on d.id = x.decision_id
   where d.transaction_id = $1 and d.state = 'active' order by x.recipient_user_id`, [transactionId])).rows;
const changesOf = async (decisionId: number) => Number((await q(
  "select count(*)::int as n from sale_decision_changes where decision_id = $1 and change = 'changed'", [decisionId])).rows[0].n);
const activeDecisionOf = async (transactionId: number) =>
  Number((await q("select id from sale_owner_decisions where transaction_id = $1 and state = 'active'", [transactionId])).rows[0].id);

async function decide(transactionId: number, shares: Array<{ userId: number; percent: number }>) {
  const sale = (await listHandinSalesByIds(app.db, [transactionId]))[0];
  return applySaleDecision(app, {
    transactionId,
    insert: { kind: "split", shares, pot: null, outcome: "said", note: null, decidedByUserId: users.boss!, decidedAt: new Date(), saidBy: null, source: "dispute", ledgerDecisionId: null, ledgerRef: null },
    madeFor: (decisionId) => ({ kind: "decision", decisionId: decisionId ?? 0, transactionId, outcome: "said" }),
    by: { door: "workboard", actorUserId: users.boss!, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null },
  }, sale, new Date());
}

async function feedOf(decisionId: number) {
  const feed = await readSaleDecisionsFeed(app, { pageIds: Object.values(pages), limit: 1000 });
  return feed.changes.filter((one) => one.decision.id === decisionId).at(-1)?.decision;
}

describe("the sale game's foundation: landing, closed reports, deliveries and the feed", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "boss", role: "owner", password: "boss-password-for-tests" }, AUDIT);
    for (const name of ["anna", "anna2", "bella", "cora"]) await createUserAccount(app, { username: name, role: "chatter" }, AUDIT);
    for (const name of ["boss", "anna", "anna2", "bella", "cora"]) {
      users[name] = await fixtureUserId(app, name);
      if (name !== "boss") await setUserPassword(app, { userId: users[name]!, password: `${name}-password-for-tests` }, AUDIT);
    }
    const mia = await createModel(app.db, { slug: "mia", name: "Mia" });
    const zoe = await createModel(app.db, { slug: "zoe", name: "Zoe" });
    pages["mia-1"] = (await createFanslyPage(app.db, { modelId: mia!.id, label: "mia-1" }))!.id;
    pages["mia-2"] = (await createFanslyPage(app.db, { modelId: mia!.id, label: "mia-2" }))!.id;
    pages["zoe-1"] = (await createFanslyPage(app.db, { modelId: zoe!.id, label: "zoe-1" }))!.id;
    for (const name of ["anna", "anna2", "bella", "cora"]) for (const pageId of Object.values(pages)) await assignUserToPage(app.db, users[name]!, pageId);
    fan = Number((await q(`insert into fans (platform, platform_user_id, username, display_name) values ('fansly', '880001', 'fan_game', 'Game Fan') returning id`)).rows[0].id);
    const register = (body: AdminPersonCreateBody) => createPerson(app, body, { source: "cli" }, new Date("2026-01-01T09:00:00Z"));
    await register({ code: "anna", displayName: "Anna", role: "chatter", state: "working", rights: ["submits_shift"], logins: { add: [users.anna!, users.anna2!] }, workingPageLabels: ["mia-1", "mia-2"] });
    await register({ code: "bella", displayName: "Bella", role: "chatter", state: "working", rights: ["submits_shift"], logins: { add: [users.bella!] }, workingPageLabels: ["mia-1", "zoe-1"] });
    await register({ code: "cora", displayName: "Cora", role: "chatter", state: "working", rights: ["submits_shift"], logins: { add: [users.cora!] }, workingPageLabels: ["mia-1"] });
    await q("update person_rights set granted_at = '2026-11-01T00:00:00Z' where \"right\" = 'submits_shift'");
    agentKeyId = (await insertAgentKey(testDb.db, {
      name: "sale-game-agent", keyPrefix: AGENT_KEY.slice(0, AGENT_KEY_TOKEN_PREFIX.length + 6), keyDigest: sha256Hex(AGENT_KEY),
      capabilities: ["write:shift_reports"] as never, pageIds: Object.values(pages), expiresAt: new Date(Date.now() + 30 * DAY_MS), createdBy: users.boss!,
    })).id;
    server = await buildApiServer(app);
    await server.ready();
    for (const name of ["boss", "anna", "bella"]) {
      const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: name, password: `${name}-password-for-tests` } });
      expect(login.statusCode, name).toBe(200);
      cookies[name] = String(login.headers["set-cookie"]).split(";")[0]!;
    }
  }, 180_000);

  afterAll(async () => {
    await server?.close();
    await testDb?.stop();
  });

  it("never raises a closed report's «не моё» line: the share lands in the going shift of the model, whole, and the feed says where", async (context) => {
    if (!testDb) return context.skip();
    const now = Date.now();
    const sale = await insertSale("mia-1", 40_000, new Date(now - 3 * DAY_MS));
    const closed = await insertShift(users.anna!, ["mia-1"], new Date(now - 3 * DAY_MS - HOUR_MS), new Date(now - 3 * DAY_MS + 4 * HOUR_MS), "closed");
    await countedReport(users.anna!, closed, [line(sale, "mia-1", 40_000, { group: "mine", statement: "not_mine" })]);
    const otherModel = await insertShift(users.anna!, ["zoe-1"], new Date(now - 2 * HOUR_MS), new Date(now - HOUR_MS), "going");
    const going = await insertShift(users.anna!, ["mia-2"], new Date(now - HOUR_MS), new Date(now), "going");

    const give = await session("boss", "POST", "/api/v1/sale-nobody/give", { transactionId: sale, userId: users.anna! });
    expect(give.statusCode, give.body).toBe(200);
    expect(give.json()).toMatchObject({ status: "draft", versions: [] });
    expect(await newestLine(closed, sale)).toMatchObject({ version: 1, line: { amountMills: 0, statement: "not_mine" } });
    expect(await deliveriesOf(sale)).toEqual([{ recipient: users.anna, state: "pending", shift: going, owner: false }]);
    const decisionId = give.json().decisionId as number;
    expect(await changesOf(decisionId)).toBeGreaterThan(0);

    // Her draft of the going shift of the model counts it whole: her «не моё» elsewhere never zeroes it (`alreadyIn`).
    const draft = shiftReportResponseSchema.parse((await session("anna", "GET", `/api/v1/shift-reports/${going}`)).json());
    expect(draft.view?.lines.find((one) => one.transactionId === sale)).toMatchObject({ amountMills: 40_000, alreadyIn: null });
    const other = shiftReportResponseSchema.parse((await session("anna", "GET", `/api/v1/shift-reports/${otherModel}`)).json());
    expect(other.view?.lines.some((one) => one.transactionId === sale)).toBe(false);

    const fed = await feedOf(decisionId);
    const reportDate = String((await q("select to_char(report_date, 'YYYY-MM-DD') as d from shifts where id = $1", [going])).rows[0].d);
    expect(fed?.pendingDeliveries).toEqual([{ person: "anna", userId: users.anna, since: expect.any(String), reportDate, landsWith: "next_shift" }]);
    expect(fed?.appealedPersons).toEqual([]);
    // `sale_homes` dates the share by its delivery: the going shift's report date, the shift named (never «unresolved»).
    expect((await q("select shares from sale_homes where transaction_id = $1", [sale])).rows[0].shares)
      .toEqual([expect.objectContaining({ userId: users.anna, shiftId: going, reportDate, daySource: "shift" })]);
    await q("update shifts set state = 'closed' where id = any($1::bigint[])", [[going, otherModel]]);
  });

  it("credits a person once when two reports of their two logins count the sale; the other's share lands in their shift", async (context) => {
    if (!testDb) return context.skip();
    const now = Date.now();
    const sale = await insertSale("mia-1", 10_001, new Date(now - 4 * DAY_MS));
    const first = await insertShift(users.anna!, ["mia-1"], new Date(now - 4 * DAY_MS - HOUR_MS), new Date(now - 4 * DAY_MS + HOUR_MS), "closed");
    const second = await insertShift(users.anna2!, ["mia-1"], new Date(now - 4 * DAY_MS - 30 * 60_000), new Date(now - 4 * DAY_MS + 2 * HOUR_MS), "closed");
    await countedReport(users.anna!, first, [line(sale, "mia-1", 10_001, { group: "mine", amountMills: 10_001 })]);
    await countedReport(users.anna2!, second, [line(sale, "mia-1", 10_001, { group: "mine", amountMills: 10_001 })]);
    const bellaGoing = await insertShift(users.bella!, ["mia-1", "zoe-1"], new Date(now - 30 * 60_000), new Date(now), "going");

    await decide(sale, [{ userId: users.bella!, percent: 50 }, { userId: users.anna!, percent: 50 }]);
    const a = (await newestLine(first, sale)).line!.amountMills;
    const b = (await newestLine(second, sale)).line!.amountMills;
    // Hamilton: 10_001 × 50% — the odd mill to the lower login (anna was made first).
    expect([a, b].sort((x, y) => x - y)).toEqual([0, 5_001]);
    expect(await deliveriesOf(sale)).toEqual([
      { recipient: users.anna, state: "applied", shift: a !== 0 ? first : second, owner: false },
      { recipient: users.bella, state: "pending", shift: bellaGoing, owner: false },
    ]);
    // The shares are kept in one order, by login.
    expect((await q("select shares from sale_owner_decisions where transaction_id = $1 and state = 'active'", [sale])).rows[0].shares)
      .toEqual([{ userId: users.anna, percent: 50 }, { userId: users.bella, percent: 50 }]);
    const fed = await feedOf(await activeDecisionOf(sale));
    expect(fed?.appliedDeliveries).toEqual([{ person: "anna", userId: users.anna, reportDate: expect.any(String), shiftId: a !== 0 ? first : second }]);
    await q("update shifts set state = 'closed' where id = $1", [bellaGoing]);
  });

  it("writes an agreement's share once a person, however many of their logins' reports hold the sale: a half never twice", async (context) => {
    if (!testDb) return context.skip();
    const holder = { home: "shift", reason: "holder", shareMills: 100_000, toUserId: null, senderUserId: null };
    // Anna's report counts the sale whole; her other login's report of the same hours holds it at $0, «Рядом» (or
    // counts it too). Bella's report asks «пополам» of Anna; Anna agrees.
    for (const [days, other] of [[11, line(0, "mia-1", 100_000, {})], [12, line(0, "mia-1", 100_000, { group: "mine", amountMills: 100_000, rule: holder })]] as const) {
      const at = new Date(Date.now() - days * DAY_MS);
      const sale = await insertSale("mia-1", 100_000, at);
      const counting = await insertShift(users.anna!, ["mia-1"], new Date(at.getTime() - HOUR_MS), new Date(at.getTime() + HOUR_MS), "closed");
      const nearby = await insertShift(users.anna2!, ["mia-1"], new Date(at.getTime() - 30 * 60_000), new Date(at.getTime() + 2 * HOUR_MS), "closed");
      await countedReport(users.anna!, counting, [line(sale, "mia-1", 100_000, { group: "mine", amountMills: 100_000, rule: holder })]);
      await countedReport(users.anna2!, nearby, [{ ...other, transactionId: sale }]);
      const bellaShift = await insertShift(users.bella!, ["mia-1"], new Date(at.getTime() - 2 * HOUR_MS), new Date(at.getTime() + 30 * 60_000), "closed");
      const bellaHandin = await countedReport(users.bella!, bellaShift, [line(sale, "mia-1", 100_000, { statement: "share", shareWithUserId: users.anna!, disputed: true, claimedMills: 50_000 })]);
      const claim = (await insertSaleClaim(app.db, {
        transactionId: sale, pageId: pages["mia-1"]!, kind: "claim", claimantUserId: users.bella!, claimantHandinId: bellaHandin, claimantVersion: 1,
        statement: "share", shareWithUserId: users.anna!, claimantNote: "вели вдвоём", claimedAt: new Date(), sideUserId: users.anna!, sideShiftId: counting, state: "asked",
      }, new Date()))!;
      await answerSaleClaim(app, { kind: "person", userId: users.anna!, role: "chatter", pageIds: Object.values(pages), door: "workboard" }, { claimId: claim.id, answer: "agree", note: null });
      // $100 counted as $100: Anna's half in one report of hers (where she counted it), nothing in the other, Bella's half in hers.
      const [first, second, bellas] = await Promise.all([counting, nearby, bellaShift].map(async (shift) => (await newestLine(shift, sale)).line?.amountMills ?? 0));
      expect(days === 11 ? [first, second] : [first, second].sort((x, y) => x! - y!), `${days} days ago`).toEqual(days === 11 ? [50_000, 0] : [0, 50_000]);
      expect(bellas).toBe(50_000);
    }
  });

  it("refuses shares that are not whole percents of 100 or name one person twice", async (context) => {
    if (!testDb) return context.skip();
    const sale = await insertSale("mia-1", 1_000, new Date(Date.now() - 5 * DAY_MS));
    await expect(decide(sale, [{ userId: users.anna!, percent: 50 }, { userId: users.anna2!, percent: 50 }])).rejects.toMatchObject({ statusCode: 400, reason: "shares_duplicate_person" });
    await expect(decide(sale, [{ userId: users.anna!, percent: 60 }, { userId: users.bella!, percent: 30 }])).rejects.toMatchObject({ statusCode: 400, reason: "shares_sum" });
    expect((await q("select count(*)::int as n from sale_owner_decisions where transaction_id = $1", [sale])).rows[0].n).toBe(0);
  });

  it("unbinds at the hand-in what the version did not take, follows a merge and a cancel, and tells the feed each time", async (context) => {
    if (!testDb) return context.skip();
    const now = Date.now();
    const db = app.db as unknown as Database;
    // A delivery bound to a going shift whose version is made without it: unbound by the hand-in.
    const sale = await insertSale("mia-1", 7_000, new Date(now - 6 * DAY_MS));
    const going = await insertShift(users.cora!, ["mia-1"], new Date(now - HOUR_MS), new Date(now), "going");
    await decide(sale, [{ userId: users.cora!, percent: 100 }]);
    const decisionId = await activeDecisionOf(sale);
    expect(await deliveriesOf(sale)).toEqual([{ recipient: users.cora, state: "pending", shift: going, owner: false }]);
    const before = await changesOf(decisionId);
    const handin = await ensureHandin(db, { shiftId: going, userId: users.cora!, personId: null, reportDate: moscowDayOfMs(now - HOUR_MS) });
    await insertHandinVersion(db, {
      handin, door: "workboard", actorUserId: users.cora!, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null, totalMills: 0,
      pages: [{ pageLabel: "mia-1", amountMills: 0 }], lines: [], offPlatform: [], comment: "", modelComments: {}, dayPaid: null,
      ruleVersion: SALE_RULE.version, reportDate: handin.reportDate, at: new Date(),
    });
    expect(await deliveriesOf(sale)).toEqual([{ recipient: users.cora, state: "pending", shift: null, owner: false }]);
    expect(await changesOf(decisionId)).toBeGreaterThan(before);

    // Counted in a report, then the shift merged into one with no report: the delivery follows it.
    const sale2 = await insertSale("mia-1", 8_000, new Date(now - 6 * DAY_MS));
    const from = await insertShift(users.cora!, ["mia-1"], new Date(now - 6 * DAY_MS - HOUR_MS), new Date(now - 6 * DAY_MS + HOUR_MS), "closed");
    const into = await insertShift(users.cora!, ["mia-1"], new Date(now - 6 * DAY_MS - 2 * HOUR_MS), new Date(now - 6 * DAY_MS + 2 * HOUR_MS), "closed");
    await countedReport(users.cora!, from, [line(sale2, "mia-1", 8_000, { group: "mine", amountMills: 8_000 })]);
    await decide(sale2, [{ userId: users.cora!, percent: 100 }]);
    expect(await deliveriesOf(sale2)).toEqual([{ recipient: users.cora, state: "applied", shift: from, owner: false }]);
    await q("update shifts set state = 'merged', merged_into = $2 where id = $1", [from, into]);
    await settleGoneShifts(app, new Date());
    expect(await deliveriesOf(sale2)).toEqual([{ recipient: users.cora, state: "applied", shift: into, owner: false }]);

    // The shift then cancelled: its counted report stays as it is and waits for the owner (nothing moves by itself)...
    const decision2 = await activeDecisionOf(sale2);
    const beforeCancel = await changesOf(decision2);
    await q("update shifts set state = 'dropped' where id = $1", [into]);
    await settleGoneShifts(app, new Date());
    expect(await deliveriesOf(sale2)).toEqual([{ recipient: users.cora, state: "applied", shift: into, owner: false }]);
    // ...until «Отменить отчёт»: it counts nothing, the share waits again (and the feed hears of it).
    const version = Number((await q("select current_version from shift_handins where shift_id = $1", [into])).rows[0].current_version);
    const cancelled = await session("boss", "POST", `/api/v1/team/shift-reports/${into}/gone-decision`, { decision: "cancel", version });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(await deliveriesOf(sale2)).toEqual([{ recipient: users.cora, state: "pending", shift: null, owner: false }]);
    expect(await changesOf(decision2)).toBeGreaterThan(beforeCancel);
  });

  it("binds a waiting share when the shift rows open a shift of its model, unbinds it when the shift's pages leave the model, and queues waiting PPV days", async (context) => {
    if (!testDb) return context.skip();
    const now = new Date();
    const sale = await insertSale("mia-1", 9_000, new Date(now.getTime() - 6 * DAY_MS));
    await decide(sale, [{ userId: users.bella!, percent: 100 }]);
    expect(await deliveriesOf(sale)).toEqual([{ recipient: users.bella, state: "pending", shift: null, owner: false }]);
    const waitingPpv = await insertSale("mia-2", 3_000, new Date(now.getTime() - 2 * DAY_MS), "waiting");
    await q("delete from sale_home_refresh_due");
    const landing = async (tx: Database, changed: { shiftIds: number[]; userIds: number[] }) => {
      await landPendingDeliveries(tx, { userIds: changed.userIds, ...(await landingPagesOf(tx)), onlyShiftIds: changed.shiftIds });
    };
    const startedAt = new Date(now.getTime() + 60_000);
    const facts = {
      userId: users.bella!, state: "going" as const, startedAt, endedAt: new Date(startedAt.getTime() + HOUR_MS), workedMinutes: 60, messages: 10,
      reportDate: moscowDayOfMs(startedAt.getTime()), pages: [{ pageLabel: "mia-1", activeMinutes: 60, messages: 10, salesFrom: startedAt.toISOString() }], pauses: [],
    };
    await syncShiftRows(app.db, { endedAfter: now, now, plan: () => ({ open: [facts], update: [], merge: [], drop: [] }), landing });
    const opened = Number((await q("select id from shifts where user_id = $1 and started_at = $2", [users.bella, startedAt.toISOString()])).rows[0].id);
    expect(await deliveriesOf(sale)).toEqual([{ recipient: users.bella, state: "pending", shift: opened, owner: false }]);
    const waitingDay = moscowDayOfMs(now.getTime() - 2 * DAY_MS);
    expect((await q("select to_char(day, 'YYYY-MM-DD') as day from sale_home_refresh_due order by day")).rows.map((row) => row.day)).toContain(waitingDay);
    expect(waitingPpv).toBeGreaterThan(0);

    // Its pages change to another model's: the share no longer lands there.
    const rows = (await q("select * from shifts where id = $1", [opened])).rows[0];
    const before = {
      id: opened, userId: users.bella!, state: "going" as const, startedAt, endedAt: new Date(rows.ended_at), workedMinutes: 60, messages: 10,
      reportDate: facts.reportDate, pages: facts.pages, pauses: [], mergedInto: null,
    };
    const after = { ...facts, pages: [{ pageLabel: "zoe-1", activeMinutes: 60, messages: 10, salesFrom: startedAt.toISOString() }] };
    await syncShiftRows(app.db, { endedAfter: now, now, plan: () => ({ open: [], update: [{ id: opened, change: "moved", before, after }], merge: [], drop: [] }), landing });
    expect(await deliveriesOf(sale)).toEqual([{ recipient: users.bella, state: "pending", shift: null, owner: false }]);
    await q("update shifts set state = 'closed' where id = $1", [opened]);
  });

  it("lands a share waiting in a shift the rows merge or drop in the person's shift that stays, in the same sync", async (context) => {
    if (!testDb) return context.skip();
    const now = new Date();
    const sale = await insertSale("mia-1", 9_500, new Date(now.getTime() - 5 * DAY_MS));
    const landing = async (tx: Database, changed: { shiftIds: number[]; userIds: number[] }) => {
      await landPendingDeliveries(tx, { userIds: changed.userIds, ...(await landingPagesOf(tx)), onlyShiftIds: changed.shiftIds });
    };
    const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000);
    const rowOf = (id: number, startedAt: Date, endedAt: Date) => ({
      id, userId: users.bella!, state: "going" as const, startedAt, endedAt, workedMinutes: 120, messages: 30, reportDate: moscowDayOfMs(now.getTime()),
      pages: [{ pageLabel: "mia-1", activeMinutes: 120, messages: 30, salesFrom: startedAt.toISOString() }], pauses: [], mergedInto: null,
    });
    const first = await insertShift(users.bella!, ["mia-1"], at(30), at(20), "going");
    const second = await insertShift(users.bella!, ["mia-1"], at(15), at(10), "going");
    await q("update shifts set report_date = $2::date where id = any($1::bigint[])", [[first, second], moscowDayOfMs(now.getTime())]);
    await decide(sale, [{ userId: users.bella!, percent: 100 }]);
    expect(await deliveriesOf(sale)).toEqual([{ recipient: users.bella, state: "pending", shift: first, owner: false }]);

    // The first merges into the second, which only grows (nothing a share lands by changes there): the share follows.
    const kept = rowOf(second, at(15), at(10));
    await syncShiftRows(app.db, {
      endedAfter: at(24 * 60), now,
      plan: () => ({ open: [], update: [{ id: second, change: null, before: kept, after: { ...kept, startedAt: at(30) } }], merge: [{ id: first, into: second, before: rowOf(first, at(30), at(20)) }], drop: [] }),
      landing,
    });
    expect(await deliveriesOf(sale)).toEqual([{ recipient: users.bella, state: "pending", shift: second, owner: false }]);

    // The second is dropped: the share lands in the person's next shift of the model.
    const third = await insertShift(users.bella!, ["mia-1"], at(5), now, "going");
    await syncShiftRows(app.db, { endedAfter: at(24 * 60), now, plan: () => ({ open: [], update: [], merge: [], drop: [{ id: second, before: { ...kept, startedAt: at(30) } }] }), landing });
    expect(await deliveriesOf(sale)).toEqual([{ recipient: users.bella, state: "pending", shift: third, owner: false }]);
    await q("update shifts set state = 'closed' where id = $1", [third]);
  });

  it("hands a share that waited over a week to the owner, who lands it in the person's last report of the model", async (context) => {
    if (!testDb) return context.skip();
    const now = Date.now();
    const sale = await insertSale("mia-2", 12_000, new Date(now - 10 * DAY_MS));
    const counted = await insertShift(users.bella!, ["mia-1"], new Date(now - 9 * DAY_MS), new Date(now - 9 * DAY_MS + 4 * HOUR_MS), "closed");
    const filler = await insertSale("mia-1", 1_000, new Date(now - 9 * DAY_MS + HOUR_MS));
    await countedReport(users.bella!, counted, [line(filler, "mia-1", 1_000, { group: "mine", amountMills: 1_000 })]);
    await decide(sale, [{ userId: users.bella!, percent: 100 }]);
    const decisionId = await activeDecisionOf(sale);
    await q("update sale_owner_decisions set decided_at = now() - interval '8 days' where id = $1", [decisionId]);
    await runSaleClaims(app, new Date());
    expect(await deliveriesOf(sale)).toEqual([{ recipient: users.bella, state: "pending", shift: null, owner: true }]);
    expect((await q("select state, owner_role from matters where reason_key = $1", [`sale.delivery_stuck:${decisionId}:${users.bella}`])).rows)
      .toEqual([{ state: "open", owner_role: "owner" }]);
    expect((await feedOf(decisionId))?.pendingDeliveries).toEqual([expect.objectContaining({ person: "bella", landsWith: "owner", reportDate: null })]);

    // Only the owner, only into a real report of the model.
    expect((await session("bella", "POST", `/api/v1/sale-decisions/${decisionId}/deliveries/${users.bella}/land`, {})).statusCode).toBe(403);
    const landed = await session("boss", "POST", `/api/v1/sale-decisions/${decisionId}/deliveries/${users.bella}/land`, {});
    expect(landed.statusCode, landed.body).toBe(200);
    expect(landed.json()).toMatchObject({ landed: true, shiftId: counted, version: 2 });
    expect((await newestLine(counted, sale)).line).toMatchObject({ amountMills: 12_000, settled: "owner", added: true });
    expect(await deliveriesOf(sale)).toEqual([{ recipient: users.bella, state: "applied", shift: counted, owner: true }]);
    await runSaleClaims(app, new Date());
    expect((await q("select state from matters where reason_key = $1", [`sale.delivery_stuck:${decisionId}:${users.bella}`])).rows).toEqual([{ state: "closed" }]);
    // A person with no report of the model: never a report made up.
    const lone = await insertSale("zoe-1", 5_000, new Date(now - 10 * DAY_MS));
    await decide(lone, [{ userId: users.cora!, percent: 100 }]);
    const loneDecision = await activeDecisionOf(lone);
    const refused = await session("boss", "POST", `/api/v1/sale-decisions/${loneDecision}/deliveries/${users.cora}/land`, {});
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({ reason: "no_report" });
  });

  it("lands by hand a share still bound to a draft the person never handed in: into the report chosen, the draft keeps none", async (context) => {
    if (!testDb) return context.skip();
    const now = Date.now();
    const sale = await insertSale("mia-2", 7_000, new Date(now - 13 * DAY_MS));
    const counted = await insertShift(users.bella!, ["mia-1"], new Date(now - 12 * DAY_MS), new Date(now - 12 * DAY_MS + 4 * HOUR_MS), "closed");
    const filler = await insertSale("mia-1", 1_000, new Date(now - 12 * DAY_MS + HOUR_MS));
    await countedReport(users.bella!, counted, [line(filler, "mia-1", 1_000, { group: "mine", amountMills: 1_000 })]);
    // Her later shift of the model, never handed in: the share waits bound to its draft for over a week.
    const abandoned = await insertShift(users.bella!, ["mia-1"], new Date(now - 11 * DAY_MS), new Date(now - 11 * DAY_MS + 4 * HOUR_MS), "closed");
    await decide(sale, [{ userId: users.bella!, percent: 100 }]);
    const decisionId = await activeDecisionOf(sale);
    await q("update sale_decision_deliveries set shift_id = $2 where decision_id = $1", [decisionId, abandoned]);
    await q("update sale_owner_decisions set decided_at = now() - interval '8 days' where id = $1", [decisionId]);
    expect(await deliveriesOf(sale)).toEqual([expect.objectContaining({ recipient: users.bella, state: "pending", shift: abandoned })]);

    const landed = await session("boss", "POST", `/api/v1/sale-decisions/${decisionId}/deliveries/${users.bella}/land`, { shiftId: counted });
    expect(landed.statusCode, landed.body).toBe(200);
    expect(landed.json()).toMatchObject({ landed: true, shiftId: counted, version: 2 });
    expect((await newestLine(counted, sale)).line).toMatchObject({ amountMills: 7_000, settled: "owner", added: true });
    expect(await deliveriesOf(sale)).toEqual([expect.objectContaining({ recipient: users.bella, state: "applied", shift: counted })]);
    const draft = shiftReportResponseSchema.parse((await session("bella", "GET", `/api/v1/shift-reports/${abandoned}`)).json());
    expect(draft.view?.lines.find((one) => one.transactionId === sale)?.amountMills ?? 0).toBe(0);
  });

  it("tells the feed of a dispute entering the decider on a decided sale, with every person of it", async (context) => {
    if (!testDb) return context.skip();
    const sale = await insertSale("mia-1", 6_000, new Date(Date.now() - 5 * DAY_MS));
    await decide(sale, [{ userId: users.anna!, percent: 100 }]);
    const decisionId = await activeDecisionOf(sale);
    const before = await changesOf(decisionId);
    const shift = await insertShift(users.bella!, ["mia-1"], new Date(Date.now() - 5 * DAY_MS), new Date(Date.now() - 5 * DAY_MS + HOUR_MS), "closed");
    const handinId = await countedReport(users.bella!, shift, [line(sale, "mia-1", 6_000, { statement: "mine", disputed: true, claimedMills: 6_000 })]);
    await q(`insert into sale_claims (transaction_id, page_id, kind, claimant_user_id, claimant_handin_id, claimant_version, statement, claimed_at,
      side_user_id, state, escalated_at, escalated_why) values ($1, $2, 'claim', $3, $4, 1, 'mine', now(), $5, 'owner', now(), 'disagree')`,
    [sale, pages["mia-1"], users.bella, handinId, users.anna]);
    expect(await changesOf(decisionId)).toBe(before + 1);
    expect((await feedOf(decisionId))?.appealedPersons).toEqual(["anna", "bella"]);
  });

  it("lets an agent's decision make its system version with no incoming message, and nothing else of the Telegram door", async (context) => {
    if (!testDb) return context.skip();
    const shift = await insertShift(users.cora!, ["mia-1"], new Date(Date.now() - 7 * DAY_MS), new Date(Date.now() - 7 * DAY_MS + HOUR_MS), "closed");
    const handinId = await countedReport(users.cora!, shift, []);
    const version = (madeFor: unknown, n: number) => q(`insert into shift_handin_versions (handin_id, version, submitted_at, door, actor_user_id, agent_key_id,
      telegram_message_ref, telegram_sender_id, total_mills, pages, lines, off_platform, comment, day_paid, rule_version, made_for, report_date, shift_id)
      values ($1, $2, now(), 'telegram', null, $3, null, null, 0, '[]', '[]', '[]', '', null, 'fixture', $4::jsonb, current_date, $5)`,
    [handinId, n, agentKeyId, madeFor === null ? null : JSON.stringify(madeFor), shift]);
    await expect(version({ kind: "decision", decisionId: 1, transactionId: 1, outcome: "said" }, 2)).resolves.toBeDefined();
    await expect(version(null, 3)).rejects.toThrow(/shift_handin_versions_agent_check/);
    await expect(version({ kind: "claim", claimId: 1, transactionId: 1, outcome: "agreed" }, 3)).rejects.toThrow(/shift_handin_versions_agent_check/);
  });

  it("closes a «Пост изменился» still open on a board report and opens none", async (context) => {
    if (!testDb) return context.skip();
    const shift = await insertShift(users.anna!, ["mia-1"], new Date(Date.now() - 8 * DAY_MS), new Date(Date.now() - 8 * DAY_MS + HOUR_MS), "closed");
    const handinId = await countedReport(users.anna!, shift, []);
    await q("update shift_handins set post_copied_version = 1, post_copied_at = now() where id = $1", [handinId]);
    await countedReport(users.anna!, shift, [line(await insertSale("mia-1", 2_000, new Date(Date.now() - 8 * DAY_MS)), "mia-1", 2_000, { group: "mine", amountMills: 2_000 })]);
    await openMatter(app.db, {
      key: `shift.report.post_changed:${handinId}`, kind: "shift.report.post_changed", source: "server", title: "Пост изменился",
      object: { type: "shift", id: String(shift) }, pageIds: [], owner: { userId: users.anna! }, money: false, evidence: {}, link: null,
    }, { door: "system" }, new Date());
    await syncCheckMatters(app, new Date());
    expect((await q("select state from matters where kind = 'shift.report.post_changed'")).rows).toEqual([{ state: "closed" }]);
  });

  it("tells «уже ждёт вашей смены» in «Найти продажу» by the board's own rule, each own row with the person's part, never the whole sale", async (context) => {
    if (!testDb) return context.skip();
    const now = Date.now();
    // Her report of three days ago counted half of a sale.
    const counted = await insertShift(users.bella!, ["mia-1"], new Date(now - 3 * DAY_MS), new Date(now - 3 * DAY_MS + 4 * HOUR_MS), "closed");
    const halfCounted = await insertSale("mia-1", 40_000, new Date(now - 3 * DAY_MS + HOUR_MS));
    await countedReport(users.bella!, counted, [line(halfCounted, "mia-1", 40_000, { group: "mine", amountMills: 20_000 })]);
    // Of sales older than the list of the last days: half of one given to her and Cora waits for her next shift; a whole
    // one already sits in the report she opens; another was handed to the owner.
    const half = await insertSale("mia-1", 30_000, new Date(now - 9 * DAY_MS));
    await decide(half, [{ userId: users.bella!, percent: 50 }, { userId: users.cora!, percent: 50 }]);
    const here = await insertSale("mia-1", 20_000, new Date(now - 9 * DAY_MS));
    await decide(here, [{ userId: users.bella!, percent: 100 }]);
    const owners = await insertSale("mia-1", 10_000, new Date(now - 9 * DAY_MS));
    await decide(owners, [{ userId: users.bella!, percent: 100 }]);
    const current = await insertShift(users.bella!, ["mia-1"], new Date(now - HOUR_MS), new Date(now), "going");
    await q(`update sale_decision_deliveries x set shift_id = $2 from sale_owner_decisions d
             where d.id = x.decision_id and d.state = 'active' and d.transaction_id = $1`, [here, current]);
    await q(`update sale_decision_deliveries x set owner_since = now() from sale_owner_decisions d
             where d.id = x.decision_id and d.state = 'active' and d.transaction_id = $1`, [owners]);

    const read = await session("bella", "GET", `/api/v1/shift-reports/${current}/claimable`);
    expect(read.statusCode, read.body).toBe(200);
    const own = (read.json().own as Array<{ transactionId: number; where: string; netMills: number }>)
      .filter((one) => [halfCounted, half, here, owners].includes(one.transactionId))
      .map((one) => ({ transactionId: one.transactionId, where: one.where, netMills: one.netMills }))
      .sort((a, b) => a.transactionId - b.transactionId);
    expect(own).toEqual([{ transactionId: halfCounted, where: "report", netMills: 20_000 }, { transactionId: half, where: "arriving", netMills: 15_000 }]);
    await q("update shifts set state = 'closed' where id = $1", [current]);
  });
  it("keeps a missing half open until both shares land, including on another login (8612026)", async (context) => {
    if (!testDb) return context.skip();
    const at = Date.now() - 12 * DAY_MS;
    const sale = await insertSale("mia-1", 40_000, new Date(at));
    const shift = (userId: number, days: number) => insertShift(userId, ["mia-1"], new Date(at + days * DAY_MS), new Date(at + days * DAY_MS + HOUR_MS), "closed");
    const first = await shift(users.anna!, 0);
    const origin = await countedReport(users.anna!, first, []);
    const half = line(sale, "mia-1", 40_000, { group: "mine", amountMills: 20_000 });
    await countedReport(users.anna2!, await shift(users.anna2!, 1), [half]);
    await q("update sale_homes set home = 'shift', reason = 'agreed', shares = $2::jsonb where transaction_id = $1", [sale, JSON.stringify([
      { userId: users.anna, shiftId: first, mills: 20_000, percent: 50 },
      { userId: users.bella, shiftId: null, mills: 20_000, percent: 50 },
    ])]);
    const state = async () => {
      await runSaleClaims(app, new Date());
      return (await q("select state from matters where reason_key = $1", [`sale.delivery_stuck:late:${origin}`])).rows;
    };
    expect(await state()).toEqual([{ state: "open" }]);
    await countedReport(users.bella!, await shift(users.bella!, 2), [half]);
    expect(await state()).toEqual([{ state: "closed" }]);
  });
});
