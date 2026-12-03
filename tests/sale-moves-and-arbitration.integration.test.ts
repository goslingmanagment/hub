import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { shiftReportResponseSchema, type AdminPersonCreateBody } from "@agency_hub_core/contracts";
import {
  assignUserToPage, createFanslyPage, createModel, ensureHandin, insertAgentKey, insertHandinCandidate, insertHandinProposal, insertHandinVersion, insertSaleClaim,
  insertSaleDecision, listHandinSalesByIds, setHandinMark, setHandinPhase, updateSaleClaim, type Database, type HandinVersionLine,
} from "@agency_hub_core/db";
import { moscowDayOfMs, sha256Hex } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { AGENT_KEY_TOKEN_PREFIX, createUserAccount, setUserPassword, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { createPerson } from "../apps/runtime/src/services/people/index.ts";
import { answerSaleClaim, applySaleDecision, decideSaleDispute, readSaleDispute, runSaleClaims } from "../apps/runtime/src/services/sale-claims.ts";
import { cancelSaleDecisionSaid, markSaleDecisionTaken, recordSaleDecision } from "../apps/runtime/src/services/sale-decisions-door.ts";
import { readSaleDecisionsFeed } from "../apps/runtime/src/services/sale-decisions-feed.ts";
import { refreshSaleHomesForDay } from "../apps/runtime/src/services/sale-homes.ts";
import { SALE_RULE } from "../apps/runtime/src/services/sale-rule.ts";
import { closeLegacyFixing } from "../apps/runtime/src/services/shift-report-board.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// The sale game's line 1 and the board without «Правка» (PR-H2): a move of one's own share takes effect at once and
// never touches anyone else's share or a paid day; its undo — the author's «Отменить», the colleague's «Не моя» —
// restores what it replaced (Gengar's verdict stays his, a chain goes back one step) or the rule; «Спор» on the board
// stands through the claims' pass and holds both sides' payouts; the decider splits any whole percents and «по правилу»
// ends a move or a verdict; the agent's door no longer bypasses any of it; a counted report is closed; «Найти продажу»
// says where the person's own sale is and nothing else. Synthetic people (Аня, Боря, Вера, the owner), pages mia-1 and
// mia-2, one fan, made-up amounts.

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
const DAY_MS = 86_400_000;
const AGENT_KEY = `${AGENT_KEY_TOKEN_PREFIX}sale-moves-key`;
const TG = { boss: 7_000_001, anna: 7_000_002, bella: 7_000_003, cora: 7_000_004 } as const;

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
const call = (who: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: Record<string, unknown>) =>
  server!.inject({ method, url, headers: { cookie: cookies[who]! }, ...(payload ? { payload } : {}) });

/** A tip on a page, `minutesAgo` before now; its home is computed by the rule (`refreshSaleHomesForDay`). */
async function insertSale(pageLabel: string, netMills: number, occurredAt: Date): Promise<number> {
  refSeq += 1;
  const tx = await q(
    `insert into transactions (platform_account_id, fan_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
       gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, platform_fee_mills, occurred_at, source, currency)
     values ($1, $2, $3, 'tip', 'tip', 'posted', 'ok', $4, $4, $4, 0, $5::timestamptz, 'fansly:rest', 'USD') returning id`,
    [pages[pageLabel], fan, `sale-moves-${refSeq}`, netMills, occurredAt.toISOString()],
  );
  return Number(tx.rows[0].id);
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

const mineLine = (transactionId: number, pageLabel: string, netMills: number, over: Partial<HandinVersionLine> = {}): HandinVersionLine => ({
  transactionId, offPlatformId: null, group: "mine", pageLabel, kind: "tip", occurredAt: new Date().toISOString(), netMills,
  rule: { home: "shift", reason: "holder", shareMills: netMills, toUserId: null, senderUserId: null },
  alreadyIn: null, statement: null, shareWithUserId: null, note: null, amountMills: netMills, added: false, disputed: false, ...over,
});

/** A counted report of a closed shift with the lines given, written as the person's own version. */
async function countedReport(userId: number, shiftId: number, lines: HandinVersionLine[], dayPaid: boolean | null = null): Promise<number> {
  const db = app.db as unknown as Database;
  const reportDate = String((await q("select to_char(report_date, 'YYYY-MM-DD') as d from shifts where id = $1", [shiftId])).rows[0].d);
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

async function newestLine(shiftId: number, transactionId: number): Promise<{ version: number; line: HandinVersionLine | undefined }> {
  const row = (await q(`select v.version, v.lines from shift_handins h join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version
    where h.shift_id = $1`, [shiftId])).rows[0] as { version: number; lines: HandinVersionLine[] } | undefined;
  return { version: row?.version ?? 0, line: row?.lines.find((one) => one.transactionId === transactionId) };
}

const activeOf = async (transactionId: number) => (await q(
  `select id::int, line, shares, moved_by_user_id::int as moved_by, replaces_decision_id::int as replaces, ledger_ref, decided_by_user_id::int as decided_by
   from sale_owner_decisions where transaction_id = $1 and state = 'active'`, [transactionId])).rows[0] as
  { id: number; line: number | null; shares: Array<{ userId: number; percent: number }>; moved_by: number | null; replaces: number | null; ledger_ref: Record<string, unknown> | null; decided_by: number | null } | undefined;
const decisionsCount = async (transactionId: number) => Number((await q("select count(*)::int as n from sale_owner_decisions where transaction_id = $1", [transactionId])).rows[0].n);
const deliveriesOf = async (transactionId: number) => (await q(
  `select x.recipient_user_id::int as recipient, x.state from sale_decision_deliveries x join sale_owner_decisions d on d.id = x.decision_id
   where d.transaction_id = $1 and d.state = 'active' order by x.recipient_user_id`, [transactionId])).rows;
const reportDateOf = async (shiftId: number) => String((await q("select to_char(report_date, 'YYYY-MM-DD') as d from shifts where id = $1", [shiftId])).rows[0].d);

/** The rule's home of the sale's day computed now (the 5-minute pass in production). */
const homesOf = async (occurredAt: Date) => refreshSaleHomesForDay(app.db, moscowDayOfMs(occurredAt.getTime()), () => new Date());

const move = (who: string, shiftId: number, body: Record<string, unknown>) => call(who, "POST", `/api/v1/shift-reports/${shiftId}/moves`, body);

const ownerPrincipal = (): HumanAuthPrincipal => ({
  user: { id: users.boss!, username: "boss", role: "owner" }, assignedPageIds: Object.values(pages), authMethod: "session",
} as unknown as HumanAuthPrincipal);

/**
 * A setting of one sale: Аня's closed shift on mia-1 holds it (the rule's home: hers), her counted report counts it
 * whole; Боря and Вера each have a going shift on mia-1 the shares land in.
 */
async function annaSale(netMills: number, hoursAgo: number, dayPaid: boolean | null = null): Promise<{ sale: number; annaShift: number; at: Date }> {
  const now = Date.now();
  const at = new Date(now - hoursAgo * HOUR_MS);
  // Her shift's work on mia-1 around the sale (every minute for three hours, a message every two): the rule's holder.
  const from = new Date(at.getTime() - 90 * 60_000);
  const to = new Date(at.getTime() + 90 * 60_000);
  await q(
    `insert into chatter_activity_minutes (user_id, page_id, minute, input)
     select $1, $2, minute, true from generate_series(date_trunc('minute', $3::timestamptz), date_trunc('minute', $4::timestamptz), interval '1 minute') minute
     on conflict do nothing`,
    [users.anna, pages["mia-1"], from.toISOString(), to.toISOString()],
  );
  refSeq += 1;
  await q(
    `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
     select 'fansly', $1, ($3::bigint * 1000 + n)::text, '7700000099', $2, 'fansly-extension', false, false, $4::timestamptz + interval '2 minutes' * n, 'hand'
     from generate_series(0, 89) n`,
    [pages["mia-1"], users.anna, 9_900_000 + refSeq, from.toISOString()],
  );
  const annaShift = await insertShift(users.anna!, ["mia-1"], from, to, "closed");
  const sale = await insertSale("mia-1", netMills, at);
  await homesOf(at);
  expect((await q("select home, shares from sale_homes where transaction_id = $1", [sale])).rows[0]).toMatchObject({ home: "shift", shares: [expect.objectContaining({ userId: users.anna, mills: netMills })] });
  await countedReport(users.anna!, annaShift, [mineLine(sale, "mia-1", netMills)], dayPaid);
  await homesOf(at);
  return { sale, annaShift, at };
}

describe("the sale game, line 1: moves, undo, disputes; the board without «Правка»; H8", () => {
  let bellaGoing = 0;
  let coraGoing = 0;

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
    fan = Number((await q(`insert into fans (platform, platform_user_id, username, display_name) values ('fansly', '880101', 'fan_moves', 'Moves Fan') returning id`)).rows[0].id);
    const register = (body: AdminPersonCreateBody) => createPerson(app, body, { source: "cli" }, new Date("2026-01-01T09:00:00Z"));
    await register({ code: "boss", displayName: "Владелец", role: "owner", state: "working", rights: [], logins: { add: [users.boss!] }, workingPageLabels: [] });
    await register({ code: "anna", displayName: "Аня", role: "chatter", state: "working", rights: ["submits_shift"], logins: { add: [users.anna!] }, workingPageLabels: ["mia-1", "mia-2"] });
    await register({ code: "bella", displayName: "Боря", role: "chatter", state: "working", rights: ["submits_shift"], logins: { add: [users.bella!] }, workingPageLabels: ["mia-1", "mia-2"] });
    await register({ code: "cora", displayName: "Вера", role: "chatter", state: "working", rights: ["submits_shift"], logins: { add: [users.cora!] }, workingPageLabels: ["mia-1", "mia-2"] });
    await q("update person_rights set granted_at = '2026-11-01T00:00:00Z' where \"right\" = 'submits_shift'");
    for (const [code, id] of Object.entries(TG)) await q("update people set telegram_user_id = $1 where code = $2", [id, code]);
    agentKeyId = (await insertAgentKey(testDb.db, {
      name: "sale-moves-agent", keyPrefix: AGENT_KEY.slice(0, AGENT_KEY_TOKEN_PREFIX.length + 6), keyDigest: sha256Hex(AGENT_KEY),
      capabilities: ["write:shift_reports"] as never, pageIds: Object.values(pages), expiresAt: new Date(Date.now() + 30 * DAY_MS), createdBy: users.boss!,
    })).id;
    server = await buildApiServer(app);
    await server.ready();
    for (const name of ["boss", "anna", "bella", "cora"]) {
      const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: name, password: `${name}-password-for-tests` } });
      expect(login.statusCode, name).toBe(200);
      cookies[name] = String(login.headers["set-cookie"]).split(";")[0]!;
    }
    const now = Date.now();
    bellaGoing = await insertShift(users.bella!, ["mia-1", "mia-2"], new Date(now - 30 * 60_000), new Date(now), "going");
    coraGoing = await insertShift(users.cora!, ["mia-1", "mia-2"], new Date(now - 30 * 60_000), new Date(now), "going");
  }, 180_000);

  afterAll(async () => {
    await server?.close();
    await testDb?.stop();
  });

  it("a move of one's own share takes effect at once: a quiet version of the giver's report, the colleague's share in their open shift", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(20_000, 30);
    const moved = await move("anna", annaShift, { transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 70 }, { userId: users.bella, percent: 30 }] });
    expect(moved.statusCode, moved.body).toBe(200);
    const decision = await activeOf(sale);
    expect(decision).toMatchObject({ line: 1, moved_by: users.anna, replaces: null, decided_by: null, ledger_ref: { move: { fromUserId: users.anna, toUserId: users.bella, percent: 30 } } });
    expect(await newestLine(annaShift, sale)).toMatchObject({ version: 2, line: { amountMills: 14_000, settled: "owner" } });
    expect(await deliveriesOf(sale)).toEqual([{ recipient: users.anna, state: "applied" }, { recipient: users.bella, state: "pending" }]);
    // The board says so, and the next move is bound to this decision.
    const board = shiftReportResponseSchema.parse(moved.json()).board!;
    const row = board.columns.flatMap((column) => column.rows).find((one) => one.transactionId === sale)!;
    expect(row.game).toMatchObject({ decisionId: decision!.id, line: 1, actions: expect.arrayContaining(["give", "dispute", "withdraw"]) });
    expect(row.reasonWords).toBe("делите с Борей 70/30");
    expect(row.reasonWords).not.toContain("—");

    // The same press again is the same move: nothing new is written.
    const again = await move("anna", annaShift, { transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 70 }, { userId: users.bella, percent: 30 }] });
    expect(again.statusCode, again.body).toBe(200);
    expect(await decisionsCount(sale)).toBe(1);
    // Another move against the decision she no longer sees: 409 stale.
    const stale = await move("anna", annaShift, { transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 60 }, { userId: users.bella, percent: 40 }] });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ reason: "stale" });
  });

  it("never moves a colleague's share: in a 60/40 the giver keeps their own 60 and may not hand the colleague's 40 to a third", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(10_000, 40);
    expect((await move("anna", annaShift, { transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 60 }, { userId: users.bella, percent: 40 }] })).statusCode).toBe(200);
    const sixty = (await activeOf(sale))!.id;
    const theft = await move("anna", annaShift, { transactionId: sale, expectedDecisionId: sixty, shares: [{ userId: users.anna, percent: 60 }, { userId: users.cora, percent: 40 }] });
    expect(theft.statusCode).toBe(409);
    expect(theft.json()).toMatchObject({ reason: "not_giver" });
    const along = await move("anna", annaShift, { transactionId: sale, expectedDecisionId: sixty, shares: [{ userId: users.anna, percent: 50 }, { userId: users.bella, percent: 30 }, { userId: users.cora, percent: 20 }] });
    expect(along.statusCode).toBe(409);
    expect(along.json()).toMatchObject({ reason: "not_own_share" });
    expect((await activeOf(sale))!.id).toBe(sixty);

    // Боря gives his own 40 on to Вера (a chain A → B → C); his «Отменить» restores Аня's move, hers then the rule.
    const chained = await move("bella", bellaGoing, { transactionId: sale, expectedDecisionId: sixty, shares: [{ userId: users.anna, percent: 60 }, { userId: users.cora, percent: 40 }] });
    expect(chained.statusCode, chained.body).toBe(200);
    expect(await activeOf(sale)).toMatchObject({ line: 1, moved_by: users.bella, replaces: sixty });
    const back = await call("bella", "DELETE", `/api/v1/shift-reports/${bellaGoing}/moves/${sale}`);
    expect(back.statusCode, back.body).toBe(200);
    const restored = (await activeOf(sale))!;
    expect(restored).toMatchObject({ line: 1, moved_by: users.anna, replaces: null, shares: [{ userId: users.anna, percent: 60 }, { userId: users.bella, percent: 40 }] });
    const rule = await call("anna", "DELETE", `/api/v1/shift-reports/${annaShift}/moves/${sale}`);
    expect(rule.statusCode, rule.body).toBe(200);
    expect(await activeOf(sale)).toBeUndefined();
    expect((await newestLine(annaShift, sale)).line).toMatchObject({ amountMills: 10_000 });
  });

  it("an undo over Gengar's verdict restores the verdict (line 2), never the rule; the colleague's «Не моя» undoes it the same way", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(30_000, 50);
    const sold = (await listHandinSalesByIds(app.db, [sale]))[0];
    await applySaleDecision(app, {
      transactionId: sale,
      insert: {
        kind: "split", shares: [{ userId: users.anna!, percent: 50 }, { userId: users.bella!, percent: 50 }], pot: null, outcome: "said", note: "Факты: оба вели фана",
        decidedByUserId: null, decidedAt: new Date(), saidBy: "Генгар", source: "agent", ledgerDecisionId: null, ledgerRef: null, agentKeyId, line: 2,
      },
      madeFor: (decisionId) => ({ kind: "decision", decisionId: decisionId ?? 0, transactionId: sale, outcome: "said" }),
      by: { door: "workboard", actorUserId: users.boss!, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null },
    }, sold, new Date());
    const verdict = (await activeOf(sale))!;
    expect(verdict.line).toBe(2);
    // 1% of her own half to Боря, over the verdict; then «Отменить»: the verdict, not the rule.
    expect((await move("anna", annaShift, { transactionId: sale, expectedDecisionId: verdict.id, shares: [{ userId: users.anna, percent: 49 }, { userId: users.bella, percent: 51 }] })).statusCode).toBe(200);
    expect(await activeOf(sale)).toMatchObject({ line: 1, replaces: verdict.id });
    expect((await call("anna", "DELETE", `/api/v1/shift-reports/${annaShift}/moves/${sale}`)).statusCode).toBe(200);
    expect(await activeOf(sale)).toMatchObject({ line: 2, shares: [{ userId: users.anna, percent: 50 }, { userId: users.bella, percent: 50 }] });

    // Again, and Боря's «Не моя» on what came to him: the verdict again, no «declined», no owner's matter.
    const restoredVerdict = (await activeOf(sale))!.id;
    expect((await move("anna", annaShift, { transactionId: sale, expectedDecisionId: restoredVerdict, shares: [{ userId: users.anna, percent: 40 }, { userId: users.bella, percent: 60 }] })).statusCode).toBe(200);
    const declined = await call("bella", "PUT", `/api/v1/shift-reports/${bellaGoing}/lines/${sale}`, { statement: "not_mine", expectedDecisionId: (await activeOf(sale))!.id });
    expect(declined.statusCode, declined.body).toBe(200);
    expect(await activeOf(sale)).toMatchObject({ line: 2, shares: [{ userId: users.anna, percent: 50 }, { userId: users.bella, percent: 50 }] });
    expect((await q("select count(*)::int as n from sale_decision_deliveries x join sale_owner_decisions d on d.id = x.decision_id where d.transaction_id = $1 and x.state = 'declined'", [sale])).rows[0].n).toBe(0);
    expect((await q("select count(*)::int as n from matters where kind = 'sale.delivery_declined' and state = 'open'")).rows[0].n).toBe(0);
  });

  it("the colleague's «Не моя» on a move over the rule gives the sale back to the rule, with nobody else troubled", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(12_000, 60);
    expect((await move("anna", annaShift, { transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.cora, percent: 100 }] })).statusCode).toBe(200);
    expect((await newestLine(annaShift, sale)).line).toMatchObject({ amountMills: 0 });
    const declined = await call("cora", "PUT", `/api/v1/shift-reports/${coraGoing}/lines/${sale}`, { statement: "not_mine", expectedDecisionId: (await activeOf(sale))!.id });
    expect(declined.statusCode, declined.body).toBe(200);
    expect(await activeOf(sale)).toBeUndefined();
    expect((await newestLine(annaShift, sale)).line).toMatchObject({ amountMills: 12_000 });
    expect((await q("select count(*)::int as n from matters where kind = 'sale.delivery_declined' and state = 'open'")).rows[0].n).toBe(0);
  });

  it("never touches a paid day: a move, its «Отменить» and the colleague's «Не моя» are refused (409 day_paid)", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(8_000, 70);
    expect((await move("anna", annaShift, { transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 50 }, { userId: users.bella, percent: 50 }] })).statusCode).toBe(200);
    const decision = (await activeOf(sale))!.id;
    const day = await reportDateOf(annaShift);
    ledger.paid.add(`anna:${day}`);
    try {
      const again = await move("anna", annaShift, { transactionId: sale, expectedDecisionId: decision, shares: [{ userId: users.anna, percent: 20 }, { userId: users.bella, percent: 80 }] });
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ reason: "day_paid" });
      expect((await call("anna", "DELETE", `/api/v1/shift-reports/${annaShift}/moves/${sale}`)).json()).toMatchObject({ reason: "day_paid" });
      expect((await call("bella", "PUT", `/api/v1/shift-reports/${bellaGoing}/lines/${sale}`, { statement: "not_mine", expectedDecisionId: decision })).json()).toMatchObject({ reason: "day_paid" });
      expect((await activeOf(sale))!.id).toBe(decision);
    } finally {
      ledger.paid.delete(`anna:${day}`);
    }
    // A report whose day Hub recorded as paid with its newest version offers only «Оспорить у владельца».
    const paid = await annaSale(8_000, 75, true);
    const board = shiftReportResponseSchema.parse((await call("anna", "GET", `/api/v1/shift-reports/${paid.annaShift}`)).json()).board!;
    expect(board.dayPaid).toBe(true);
    expect(board.columns.flatMap((column) => column.rows).find((one) => one.transactionId === paid.sale)?.game?.actions).toEqual(["dispute"]);
  });

  it("«Спор» stands through the claims' pass, holds both sides in the ledger's feed, and the decider splits it 70/30 (line 3)", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(10_000, 80);
    expect((await move("anna", annaShift, { transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.bella, percent: 100 }] })).statusCode).toBe(200);
    const disputed = await call("bella", "POST", `/api/v1/shift-reports/${bellaGoing}/disputes`, { transactionId: sale, note: "договаривались пополам" });
    expect(disputed.statusCode, disputed.body).toBe(200);
    const claimRow = async () => (await q("select id::int, origin, state, claimant_handin_id, statement, escalated_why, side_user_id::int as side from sale_claims where transaction_id = $1", [sale])).rows;
    expect(await claimRow()).toEqual([{ id: expect.any(Number), origin: "move", state: "owner", claimant_handin_id: null, statement: null, escalated_why: "disagree", side: users.anna }]);
    // A second press is the same dispute.
    expect((await call("bella", "POST", `/api/v1/shift-reports/${bellaGoing}/disputes`, { transactionId: sale })).statusCode).toBe(200);
    expect(await claimRow()).toHaveLength(1);
    await runSaleClaims(app);
    await runSaleClaims(app);
    expect((await claimRow())[0]).toMatchObject({ state: "owner" });
    const feed = await readSaleDecisionsFeed(app, { pageIds: Object.values(pages), limit: 1000 });
    expect(feed.changes.filter((one) => one.decision.transactionId === sale).at(-1)?.decision.appealedPersons).toEqual(["anna", "bella"]);
    // The board of either side says it waits; nobody may move it meanwhile.
    const row = shiftReportResponseSchema.parse((await call("anna", "GET", `/api/v1/shift-reports/${annaShift}`)).json()).board!.columns.flatMap((column) => column.rows).find((one) => one.transactionId === sale)!;
    expect(row.game?.disputed).toBe(true);
    expect(row.reasonWords).toBe("спор у владельца");
    expect((await move("anna", annaShift, { transactionId: sale, expectedDecisionId: (await activeOf(sale))!.id, shares: [{ userId: users.cora, percent: 100 }] })).json()).toMatchObject({ reason: "disputed" });

    const decided = await decideSaleDispute(app, ownerPrincipal(), {
      transactionId: sale, outcome: "split", note: null, shares: [{ userId: users.bella!, percent: 70 }, { userId: users.anna!, percent: 30 }],
    });
    expect(decided.decided).toBe(true);
    expect(await activeOf(sale)).toMatchObject({ line: 3, decided_by: users.boss, shares: [{ userId: users.anna, percent: 30 }, { userId: users.bella, percent: 70 }] });
    // Her closed report's line held nothing (the move had taken it all): her 30% comes to her next shift, never into it.
    expect((await newestLine(annaShift, sale)).line).toMatchObject({ amountMills: 0 });
    expect(await deliveriesOf(sale)).toEqual([{ recipient: users.anna, state: "pending" }, { recipient: users.bella, state: "pending" }]);
    expect((await claimRow())[0]).toMatchObject({ state: "decided" });
    // Line 3 is final: no move over it.
    const over = await move("anna", annaShift, { transactionId: sale, expectedDecisionId: (await activeOf(sale))!.id, shares: [{ userId: users.bella, percent: 100 }] });
    expect(over.json()).toMatchObject({ reason: "owner_decision" });
  });

  it("«по правилу» over a move or a verdict ends it in the same turn: no decision stays active", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(9_000, 90);
    expect((await move("anna", annaShift, { transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 50 }, { userId: users.bella, percent: 50 }] })).statusCode).toBe(200);
    expect((await call("anna", "POST", `/api/v1/shift-reports/${annaShift}/disputes`, { transactionId: sale })).statusCode).toBe(200);
    await decideSaleDispute(app, ownerPrincipal(), { transactionId: sale, outcome: "rule", note: "по правилу" });
    expect(await activeOf(sale)).toBeUndefined();
    expect((await q("select state, cancel_note from sale_owner_decisions where transaction_id = $1", [sale])).rows).toEqual([{ state: "cancelled", cancel_note: "По правилу" }]);
    expect((await newestLine(annaShift, sale)).line).toMatchObject({ amountMills: 9_000 });
  });

  it("a paid day's take disputed is the owner's at once, and the paid report stays as it is", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(6_000, 100);
    // Боря took Аня's sale (a take that stands): his counted report holds it, settled by the take.
    const now = Date.now();
    const bellaShift = await insertShift(users.bella!, ["mia-1"], new Date(now - 99 * HOUR_MS), new Date(now - 97 * HOUR_MS), "closed");
    const bellaHandin = await countedReport(users.bella!, bellaShift, [mineLine(sale, "mia-1", 6_000, { statement: "mine", settled: "agreed" })]);
    const claim = (await insertSaleClaim(app.db, {
      transactionId: sale, pageId: pages["mia-1"]!, kind: "claim", claimantUserId: users.bella!, claimantHandinId: bellaHandin, claimantVersion: 1,
      statement: "mine", shareWithUserId: null, claimantNote: "мой фан", claimedAt: new Date(), sideUserId: users.anna!, sideShiftId: annaShift, state: "agreed",
    }, new Date()))!;
    await updateSaleClaim(app.db, claim.id, { silenceAt: new Date(), closedAt: new Date() }, new Date());
    const versionBefore = (await newestLine(bellaShift, sale)).version;
    const day = await reportDateOf(bellaShift);
    ledger.paid.add(`bella:${day}`);
    try {
      await answerSaleClaim(app, { kind: "person", userId: users.anna!, role: "chatter", pageIds: Object.values(pages), door: "workboard" }, { claimId: claim.id, answer: "disagree", note: null });
    } finally {
      ledger.paid.delete(`bella:${day}`);
    }
    expect((await q("select state, escalated_why from sale_claims where id = $1", [claim.id])).rows[0]).toEqual({ state: "owner", escalated_why: "paid" });
    expect((await newestLine(bellaShift, sale)).version).toBe(versionBefore);
  });

  it("the agent's door: never the owner's word, never a verdict, never a board person's share, never someone else's share", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(5_000, 110);
    const said = (telegramUserId: number) => ({ agentKeyId, pageIds: Object.values(pages), telegramUserId, sourceRef: "chat:1" });
    // A chatter's message: only their own share, only to a colleague, never the pot.
    await expect(recordSaleDecision(app, said(TG.anna), { transactionId: sale, kind: "pot", shares: [], pot: "obshak", saidBy: "Аня", saidAt: new Date().toISOString() }))
      .rejects.toMatchObject({ statusCode: 409, reason: "owner_only" });
    await expect(recordSaleDecision(app, said(TG.bella), { transactionId: sale, kind: "owner", shares: [{ person: "bella", percent: 100 }], saidBy: "Боря", saidAt: new Date().toISOString() }))
      .rejects.toMatchObject({ statusCode: 409, reason: "sender_not_giver" });
    const moved = await recordSaleDecision(app, said(TG.anna), { transactionId: sale, kind: "split", shares: [{ person: "anna", percent: 80 }, { person: "bella", percent: 20 }], saidBy: "Аня", saidAt: new Date().toISOString() });
    expect(await activeOf(sale)).toMatchObject({ id: moved.decision.id, line: 1, moved_by: users.anna });
    // Its cancel: only its author's message.
    await expect(cancelSaleDecisionSaid(app, said(TG.bella), { decisionId: moved.decision.id, note: "не так" })).rejects.toMatchObject({ statusCode: 409, reason: "not_author" });
    // A board person's share is never ticked off by an agent: it lands in their report.
    await expect(markSaleDecisionTaken(app, said(TG.anna), { decisionId: moved.decision.id, person: "bella", reportDate: await reportDateOf(annaShift) }))
      .rejects.toMatchObject({ statusCode: 409, reason: "board_person" });
    await cancelSaleDecisionSaid(app, said(TG.anna), { decisionId: moved.decision.id, note: "передумала" });
    expect(await activeOf(sale)).toBeUndefined();

    // The owner's message writes line 3; a Workboard decision (`decided_by`) is never changed through this door, even by him.
    const owners = await recordSaleDecision(app, said(TG.boss), { transactionId: sale, kind: "owner", shares: [{ person: "bella", percent: 100 }], saidBy: "Владелец", saidAt: new Date().toISOString() });
    expect(await activeOf(sale)).toMatchObject({ id: owners.decision.id, line: 3 });
    await expect(cancelSaleDecisionSaid(app, said(TG.boss), { decisionId: owners.decision.id, note: "отмена" })).rejects.toMatchObject({ statusCode: 409, reason: "owner_decision" });
    await q("update sale_owner_decisions set line = 2 where id = $1", [owners.decision.id]);
    await expect(cancelSaleDecisionSaid(app, said(TG.boss), { decisionId: owners.decision.id, note: "отмена" })).rejects.toMatchObject({ statusCode: 409, reason: "verdict" });
    await q("update sale_owner_decisions set line = null, decided_by_user_id = $2 where id = $1", [owners.decision.id, users.boss]);
    await expect(recordSaleDecision(app, said(TG.boss), {
      transactionId: sale, kind: "owner", shares: [{ person: "anna", percent: 100 }], saidBy: "Владелец", saidAt: new Date().toISOString(), supersedes: owners.decision.id,
    })).rejects.toMatchObject({ statusCode: 409, reason: "owner_decision" });
  });

  it("a counted report is closed: «Вернуть в черновик» only from «Подтвердите», «Досдать» and «Отмена» are gone, «Правка» left over is closed", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(4_000, 120);
    expect((await call("anna", "POST", `/api/v1/shift-reports/${annaShift}/reopen`)).json()).toMatchObject({ reason: "counted_closed" });
    expect((await call("anna", "POST", `/api/v1/shift-reports/${annaShift}/resend`, { transactionIds: [sale] })).json()).toMatchObject({ reason: "gone" });
    expect((await call("anna", "POST", `/api/v1/shift-reports/${annaShift}/reopen/cancel`)).json()).toMatchObject({ reason: "gone" });

    // A report waiting for «Подтверждаю»: back to its draft, its candidate void.
    const db = app.db as unknown as Database;
    const now = Date.now();
    const draftShift = await insertShift(users.anna!, ["mia-2"], new Date(now - 200 * HOUR_MS), new Date(now - 198 * HOUR_MS), "closed");
    const handin = await ensureHandin(db, { shiftId: draftShift, userId: users.anna!, personId: null, reportDate: await reportDateOf(draftShift) });
    const candidate = await insertHandinCandidate(db, {
      handinId: handin.id, door: "workboard", actorUserId: users.anna!, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null, cutoffAt: new Date(),
      totalMills: 0, pages: [], lines: [], offPlatform: [], comment: "", modelComments: {}, ruleVersion: SALE_RULE.version, hubCheck: [], expectedReviewerPersonId: null, at: new Date(),
    });
    await setHandinPhase(db, { handinId: handin.id, phase: "confirm", at: new Date() });
    const reopened = await call("anna", "POST", `/api/v1/shift-reports/${draftShift}/reopen`);
    expect(reopened.statusCode, reopened.body).toBe(200);
    expect((await q("select phase from shift_handins where id = $1", [handin.id])).rows[0].phase).toBe("draft");
    expect((await q("select superseded_at is not null as void from shift_handin_candidates where id = $1", [candidate.id])).rows[0].void).toBe(true);

    // «Правка» left over: a counted one back to counted (its words as its version says them), a never-counted one to its draft.
    const fixedCounted = (await q("select id from shift_handins where shift_id = $1", [annaShift])).rows[0].id as number;
    await setHandinMark(db, { handinId: Number(fixedCounted), transactionId: sale, statement: "not_mine", shareWithUserId: null, note: null, byUserId: users.anna!, byAgentKeyId: null, at: new Date() });
    await q("update shift_handins set phase = 'fixing', fixing_from = 'counted' where id = $1", [fixedCounted]);
    await q("update shift_handins set phase = 'fixing', fixing_from = 'confirm' where id = $1", [handin.id]);
    expect(await closeLegacyFixing(app, new Date())).toBe(2);
    expect((await q("select phase, fixing_from from shift_handins where id = $1", [fixedCounted])).rows[0]).toEqual({ phase: "counted", fixing_from: null });
    expect((await q("select statement from shift_handin_marks where handin_id = $1 and transaction_id = $2", [fixedCounted, sale])).rows[0].statement).toBeNull();
    expect((await q("select phase from shift_handins where id = $1", [handin.id])).rows[0].phase).toBe("draft");
    expect(Number((await q("select count(*)::int as n from object_events where object_type = 'shift_report' and event = 'shift_report.fix_closed'")).rows[0].n)).toBe(2);
  });

  it("«Найти продажу» says where the person's own sale is (their counted line; a share coming to them) and nothing else", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(7_000, 130);
    // The platform's own id of the sale: Hub's is never matched (owner, 2026-12).
    const ref = String((await q("select transaction_id from transactions where id = $1", [sale])).rows[0].transaction_id);
    const annaGoing = await insertShift(users.anna!, ["mia-1", "mia-2"], new Date(Date.now() - 20 * 60_000), new Date(), "going");
    const find = (who: string, shiftId: number, words: string) => call(who, "POST", `/api/v1/shift-reports/${shiftId}/report-sale`, { transactionRef: words, note: "моя" });
    const here = await find("anna", annaGoing, ref);
    expect(here.statusCode).toBe(409);
    expect(here.json()).toMatchObject({ reason: "already_in_report", shiftId: annaShift, reportDate: await reportDateOf(annaShift) });
    expect(here.json().message).toMatch(/^Эта продажа уже в вашем отчёте смены /u);
    // Hub's own id of it names nothing.
    expect((await find("anna", annaGoing, String(sale))).json()).toMatchObject({ reason: "sale_not_matched" });
    // From the counted report itself: it takes no new line, so nothing is looked for (409 `phase`, the board).
    expect((await find("anna", annaShift, ref)).json()).toMatchObject({ reason: "phase" });
    // A share given to Боря that waits for his next shift.
    expect((await move("anna", annaShift, { transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.bella, percent: 100 }] })).statusCode).toBe(200);
    const coming = await find("bella", bellaGoing, ref);
    expect(coming.statusCode).toBe(409);
    expect(coming.json()).toMatchObject({ reason: "arriving", message: "Эта продажа уже ждёт вашей смены" });
    // Someone else's line, and a sale that does not exist: byte for byte the same 404.
    const theirs = await find("cora", coraGoing, ref);
    const none = await find("cora", coraGoing, "999999999");
    expect(theirs.statusCode).toBe(404);
    expect(theirs.body).toBe(none.body);
  });

  it("offers no door the server refuses: Gengar's verdict on a paid day has none; a paid day's dispute names the owner", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(9_000, 140);
    const day = await reportDateOf(annaShift);
    ledger.paid.add(`anna:${day}`);
    try {
      // The verdict lands on the paid day (the owner's matter follows), the version says the day is paid.
      const sold = (await listHandinSalesByIds(app.db, [sale]))[0];
      await applySaleDecision(app, {
        transactionId: sale,
        insert: {
          kind: "split", shares: [{ userId: users.anna!, percent: 60 }, { userId: users.bella!, percent: 40 }], pot: null, outcome: "said", note: "Фан писал обоим",
          decidedByUserId: null, decidedAt: new Date(), saidBy: "Генгар", source: "agent", ledgerDecisionId: null, ledgerRef: null, agentKeyId, line: 2,
        },
        madeFor: (decisionId) => ({ kind: "decision", decisionId: decisionId ?? 0, transactionId: sale, outcome: "said" }),
        by: { door: "workboard", actorUserId: users.boss!, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null },
      }, sold, new Date());
      const board = shiftReportResponseSchema.parse((await call("anna", "GET", `/api/v1/shift-reports/${annaShift}`)).json()).board!;
      const row = board.columns.flatMap((column) => column.rows).find((one) => one.transactionId === sale)!;
      expect(board.dayPaid).toBe(true);
      expect(row.game).toMatchObject({ line: 2, dayPaid: true, actions: [] });
      // The door it would have shown is the one the server refuses.
      expect((await call("anna", "POST", `/api/v1/shift-reports/${annaShift}/disputes`, { transactionId: sale, note: null })).json()).toMatchObject({ reason: "verdict" });
    } finally {
      ledger.paid.delete(`anna:${day}`);
    }

    // A paid report's own sale disputed: the owner decides (whatever the page's lead), and the row says so.
    const paid = await annaSale(9_000, 145, true);
    ledger.paid.add(`anna:${await reportDateOf(paid.annaShift)}`);
    try {
      const disputed = await call("anna", "POST", `/api/v1/shift-reports/${paid.annaShift}/disputes`, { transactionId: paid.sale, note: "это моя продажа" });
      expect(disputed.statusCode, disputed.body).toBe(200);
      const row = shiftReportResponseSchema.parse(disputed.json()).board!.columns.flatMap((column) => column.rows).find((one) => one.transactionId === paid.sale)!;
      expect(row.reasonWords).toBe("спор у владельца");
      expect(row.decider).toMatchObject({ kind: "owner" });
    } finally {
      ledger.paid.delete(`anna:${await reportDateOf(paid.annaShift)}`);
    }
  });

  it("«Вернуть в черновик» takes the settlements' lock before the report's: the order every writer of whose a sale keeps", async (context) => {
    if (!testDb) return context.skip();
    const db = app.db as unknown as Database;
    const now = Date.now();
    const shift = await insertShift(users.anna!, ["mia-2"], new Date(now - 210 * HOUR_MS), new Date(now - 208 * HOUR_MS), "closed");
    const handin = await ensureHandin(db, { shiftId: shift, userId: users.anna!, personId: null, reportDate: await reportDateOf(shift) });
    await insertHandinCandidate(db, {
      handinId: handin.id, door: "workboard", actorUserId: users.anna!, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null, cutoffAt: new Date(),
      totalMills: 0, pages: [], lines: [], offPlatform: [], comment: "", modelComments: {}, ruleVersion: SALE_RULE.version, hubCheck: [], expectedReviewerPersonId: null, at: new Date(),
    });
    await setHandinPhase(db, { handinId: handin.id, phase: "confirm", at: new Date() });
    // A decision's turn holds the settlements: «Вернуть в черновик» waits for it without holding the report meanwhile.
    const holder = await testDb.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hashtextextended('sale_settlements', 0))");
      const reopened = call("anna", "POST", `/api/v1/shift-reports/${shift}/reopen`);
      let waiting = 0;
      for (let tries = 0; tries < 100 && waiting === 0; tries += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        waiting = Number((await q(
          "select count(*)::int as n from pg_locks l join pg_stat_activity a on a.pid = l.pid where a.datname = current_database() and l.locktype = 'advisory' and not l.granted",
        )).rows[0].n);
      }
      expect(waiting).toBe(1);
      // The report is not held by the waiting press: the decision's turn may still take it (no deadlock).
      await holder.query("select id from shift_handins where id = $1 for update nowait", [handin.id]);
      await holder.query("commit");
      const answer = await reopened;
      expect(answer.statusCode, answer.body).toBe(200);
      expect((await q("select phase from shift_handins where id = $1", [handin.id])).rows[0].phase).toBe("draft");
    } finally {
      holder.release();
    }
  });

  it("a late card of Gengar accepted is its move and its «принято» in one turn: a second press moves nothing", async (context) => {
    if (!testDb) return context.skip();
    const db = app.db as unknown as Database;
    const { sale, annaShift } = await annaSale(6_000, 150);
    const handinId = Number((await q("select id from shift_handins where shift_id = $1", [annaShift])).rows[0].id);
    const candidate = await insertHandinCandidate(db, {
      handinId, door: "workboard", actorUserId: users.anna!, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null, cutoffAt: new Date(),
      totalMills: 6_000, pages: [], lines: [], offPlatform: [], comment: "", modelComments: {}, ruleVersion: SALE_RULE.version, hubCheck: [], expectedReviewerPersonId: null, at: new Date(),
    });
    const card = await insertHandinProposal(db, {
      candidateId: candidate.id, handinId, transactionId: sale, kind: "owner_change", fromWord: "mine", fromUserId: null, toWord: "give", toUserId: users.bella!,
      note: null, deltaMills: -6_000, why: "Фан писал Боре", messageRefs: [], state: "late", afterCounted: true, agentKeyId,
    }, new Date());
    const accept = () => call("anna", "POST", `/api/v1/shift-reports/${annaShift}/proposals/${card.id}/answer`, { answer: "accept" });
    const first = await accept();
    expect(first.statusCode, first.body).toBe(200);
    expect(await activeOf(sale)).toMatchObject({ line: 1, moved_by: users.anna, shares: [{ userId: users.bella, percent: 100 }] });
    expect((await q("select state from shift_handin_proposals where id = $1", [card.id])).rows[0].state).toBe("accepted");
    const again = await accept();
    expect(again.statusCode).toBe(409);
    expect(await decisionsCount(sale)).toBe(1);
  });

  it("opens no dispute of a sale the person has nothing to do with on their board: the same 404 as none, nothing written", async (context) => {
    if (!testDb) return context.skip();
    const { sale } = await annaSale(5_000, 160);
    // Вера works mia-1 (her going shift) but neither her report holds Аня's sale nor has she a share of it.
    const foreign = await call("cora", "POST", `/api/v1/shift-reports/${coraGoing}/disputes`, { transactionId: sale, note: null });
    const none = await call("cora", "POST", `/api/v1/shift-reports/${coraGoing}/disputes`, { transactionId: 999_999_999, note: null });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.body).toBe(none.body);
    expect((await q("select count(*)::int as n from sale_claims where transaction_id = $1", [sale])).rows[0].n).toBe(0);
    // Nor a move or its undo tells her anything of it.
    const moved = await move("cora", coraGoing, { transactionId: sale, expectedDecisionId: 12345, shares: [{ userId: users.cora, percent: 100 }] });
    expect(moved.statusCode).toBe(404);
    expect((await call("cora", "DELETE", `/api/v1/shift-reports/${coraGoing}/moves/${sale}`)).statusCode).toBe(404);
  });

  it("«Оставить по правилу» over a move shows the rule's own money, and ends the move to it", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(9_000, 170);
    expect((await move("anna", annaShift, { transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 50 }, { userId: users.bella, percent: 50 }] })).statusCode).toBe(200);
    expect((await call("bella", "POST", `/api/v1/shift-reports/${bellaGoing}/disputes`, { transactionId: sale, note: "не договаривались" })).statusCode).toBe(200);
    const window = await readSaleDispute(app, ownerPrincipal(), sale);
    // The home the answer gives: Аня's $9.00 by the rule, never the move's $4.50 / $4.50.
    expect(window.home?.shares).toEqual([expect.objectContaining({ userId: users.anna, mills: 9_000 })]);
    expect(window.home?.words).not.toBe("раздел владельца");
    const rule = window.outcomes.find((one) => one.outcome === "rule")!;
    expect(rule.gives).toEqual(expect.arrayContaining([{ userId: users.anna, mills: 9_000 }, { userId: users.bella, mills: 0 }]));
    await decideSaleDispute(app, ownerPrincipal(), { transactionId: sale, outcome: "rule", note: null, seenSides: window.parties.map((one) => one.userId) });
    expect(await activeOf(sale)).toBeUndefined();
    expect((await newestLine(annaShift, sale)).line).toMatchObject({ amountMills: 9_000 });
  });

  it("asks the ledger only of the reports a move writes: someone's paid day holding the sale at $0 is no refusal", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift, at } = await annaSale(6_000, 180);
    // Вера's paid report holds the sale as an empty «Рядом» at $0.
    const coraShift = await insertShift(users.cora!, ["mia-1"], new Date(at.getTime() - 60 * 60_000), new Date(at.getTime() + 60 * 60_000), "closed");
    await countedReport(users.cora!, coraShift, [mineLine(sale, "mia-1", 6_000, { group: "near", amountMills: 0 })]);
    const coraDay = await reportDateOf(coraShift);
    ledger.paid.add(`cora:${coraDay}`);
    try {
      const moved = await move("anna", annaShift, { transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 70 }, { userId: users.bella, percent: 30 }] });
      expect(moved.statusCode, moved.body).toBe(200);
    } finally {
      ledger.paid.delete(`cora:${coraDay}`);
    }
  });

  it("«Отменить» undoes the move the board showed, never one made since (409 stale, the newer move stays)", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(10_000, 190);
    expect((await move("anna", annaShift, { transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 70 }, { userId: users.bella, percent: 30 }] })).statusCode).toBe(200);
    const first = (await activeOf(sale))!.id;
    expect((await move("anna", annaShift, { transactionId: sale, expectedDecisionId: first, shares: [{ userId: users.anna, percent: 50 }, { userId: users.bella, percent: 50 }] })).statusCode).toBe(200);
    const second = (await activeOf(sale))!.id;
    const stale = await call("anna", "DELETE", `/api/v1/shift-reports/${annaShift}/moves/${sale}?expectedDecisionId=${first}`);
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ reason: "stale" });
    expect((await activeOf(sale))!.id).toBe(second);
    expect((await call("anna", "DELETE", `/api/v1/shift-reports/${annaShift}/moves/${sale}?expectedDecisionId=${second}`)).statusCode).toBe(200);
    expect(await activeOf(sale)).toMatchObject({ id: expect.any(Number), shares: [{ userId: users.anna, percent: 70 }, { userId: users.bella, percent: 30 }] });
  });

  it("an undo over Gengar's verdict restores it never announced again; its shares come anew (a fresh moment: no delivery stuck at once)", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(8_000, 200);
    const sold = (await listHandinSalesByIds(app.db, [sale]))[0];
    const decidedAt = new Date(Date.now() - 3 * DAY_MS);
    await applySaleDecision(app, {
      transactionId: sale,
      insert: {
        kind: "split", shares: [{ userId: users.anna!, percent: 50 }, { userId: users.bella!, percent: 50 }], pot: null, outcome: "said", note: "Оба вели фана",
        decidedByUserId: null, decidedAt, saidBy: "Генгар", source: "agent", ledgerDecisionId: null, ledgerRef: null, agentKeyId, line: 2,
      },
      madeFor: (decisionId) => ({ kind: "decision", decisionId: decisionId ?? 0, transactionId: sale, outcome: "said" }),
      by: { door: "workboard", actorUserId: users.boss!, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null },
    }, sold, new Date());
    const verdict = (await activeOf(sale))!.id;
    const announced = new Date(Date.now() - 2 * DAY_MS);
    await q("update sale_owner_decisions set announced_at = $1 where id = $2", [announced.toISOString(), verdict]);
    expect((await move("anna", annaShift, { transactionId: sale, expectedDecisionId: verdict, shares: [{ userId: users.anna, percent: 40 }, { userId: users.bella, percent: 60 }] })).statusCode).toBe(200);
    expect((await call("anna", "DELETE", `/api/v1/shift-reports/${annaShift}/moves/${sale}`)).statusCode).toBe(200);
    const restored = (await q("select line, decided_at, announced_at from sale_owner_decisions where transaction_id = $1 and state = 'active'", [sale])).rows[0];
    expect(restored.line).toBe(2);
    expect(new Date(restored.decided_at).getTime()).toBeGreaterThan(decidedAt.getTime() + DAY_MS);
    expect(new Date(restored.announced_at).getTime()).toBe(announced.getTime());
  });

  it("a draft takes no word over a decision that stands (409 decided); the recipient's «Не моя» still sends the share back", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(7_000, 210);
    expect((await move("anna", annaShift, { transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 60 }, { userId: users.bella, percent: 40 }] })).statusCode).toBe(200);
    const word = await call("bella", "PUT", `/api/v1/shift-reports/${bellaGoing}/lines/${sale}`, { statement: "give", toUserId: users.cora });
    expect(word.statusCode).toBe(409);
    expect(word.json()).toMatchObject({ reason: "decided" });
    // Her board: no draft words on the row, the card's «Не моя» instead.
    const board = shiftReportResponseSchema.parse((await call("bella", "GET", `/api/v1/shift-reports/${bellaGoing}`)).json()).board!;
    const row = board.columns.flatMap((column) => column.rows).find((one) => one.transactionId === sale);
    expect(row).toBeDefined();
    expect(row!.editable).toBe(false);
    expect(row!.choices ?? []).toEqual([]);
    expect(row!.game?.actions).toContain("not_mine");
    expect((await call("bella", "PUT", `/api/v1/shift-reports/${bellaGoing}/lines/${sale}`, { statement: "not_mine", expectedDecisionId: row!.game!.decisionId })).statusCode).toBe(200);
    expect(await activeOf(sale)).toBeUndefined();
  });

  it("a split of a sale before the rule's first day is kept for the record only: no share delivered, no report changed", async (context) => {
    if (!testDb) return context.skip();
    const old = new Date(SALE_RULE.since - 5 * DAY_MS);
    const sale = await insertSale("mia-2", 11_000, old);
    await insertSaleClaim(app.db as unknown as Database, {
      transactionId: sale, pageId: pages["mia-2"]!, kind: "claim", claimantUserId: users.anna!, claimantHandinId: null, claimantVersion: null,
      statement: null, shareWithUserId: null, claimantNote: "моя продажа", claimedAt: new Date(), sideUserId: users.bella!, sideShiftId: null,
      state: "owner", escalatedAt: new Date(), escalatedWhy: "disagree", origin: "move",
    }, new Date());
    const window = await readSaleDispute(app, ownerPrincipal(), sale);
    expect(window.home?.kind).toBe("before_rule");
    const decided = await decideSaleDispute(app, ownerPrincipal(), {
      transactionId: sale, outcome: "split", note: null, seenSides: window.parties.map((one) => one.userId),
      shares: [{ userId: users.anna!, percent: 70 }, { userId: users.bella!, percent: 30 }],
    });
    expect(decided).toMatchObject({ decided: true, versions: [] });
    expect((await q("select count(*)::int as n from sale_decision_deliveries x join sale_owner_decisions d on d.id = x.decision_id where d.transaction_id = $1", [sale])).rows[0].n).toBe(0);
    expect((await q("select state from sale_claims where transaction_id = $1", [sale])).rows.map((row) => row.state)).toEqual(["decided"]);
  });

  it("a going shift already handed in takes no sale: «Взять в открытую смену» never leads to it", async (context) => {
    if (!testDb) return context.skip();
    const { annaShift } = await annaSale(4_000, 220);
    const db = app.db as unknown as Database;
    const going = await insertShift(users.anna!, ["mia-1", "mia-2"], new Date(Date.now() - 10 * 60_000), new Date(), "going");
    const handin = await ensureHandin(db, { shiftId: going, userId: users.anna!, personId: null, reportDate: await reportDateOf(going) });
    await setHandinPhase(db, { handinId: handin.id, phase: "confirm", at: new Date() });
    const board = shiftReportResponseSchema.parse((await call("anna", "GET", `/api/v1/shift-reports/${annaShift}`)).json()).board!;
    expect(board.openShiftId ?? null).not.toBe(going);
  });

  it("a sale whose stored home says «before the rule» (a night shift's first minutes) is decided for the record only too", async (context) => {
    if (!testDb) return context.skip();
    const sale = await insertSale("mia-2", 9_000, new Date(SALE_RULE.since + 20 * 60_000));
    await q("delete from sale_homes where transaction_id = $1", [sale]);
    await q(`insert into sale_homes (transaction_id, page_id, occurred_at, net_mills, home, reason, shares, rule_version, computed_at)
      select $1, $2, occurred_at, $3, 'before_rule', 'work_before_rule', '[]'::jsonb, '2026-11-12.1', now() from transactions where id = $1`, [sale, pages["mia-2"], 9_000]);
    await insertSaleClaim(app.db as unknown as Database, {
      transactionId: sale, pageId: pages["mia-2"]!, kind: "claim", claimantUserId: users.anna!, claimantHandinId: null, claimantVersion: null,
      statement: null, shareWithUserId: null, claimantNote: "моя продажа", claimedAt: new Date(), sideUserId: users.bella!, sideShiftId: null,
      state: "owner", escalatedAt: new Date(), escalatedWhy: "disagree", origin: "move",
    }, new Date());
    const window = await readSaleDispute(app, ownerPrincipal(), sale);
    expect(window.home?.kind).toBe("before_rule");
    expect(await decideSaleDispute(app, ownerPrincipal(), {
      transactionId: sale, outcome: "split", note: null, seenSides: window.parties.map((one) => one.userId),
      shares: [{ userId: users.anna!, percent: 60 }, { userId: users.bella!, percent: 40 }],
    })).toMatchObject({ decided: true, versions: [] });
    expect((await q("select count(*)::int as n from sale_decision_deliveries x join sale_owner_decisions d on d.id = x.decision_id where d.transaction_id = $1", [sale])).rows[0].n).toBe(0);
  });

  it("a decision on a corrected sale counts the report and the delivery by the sale's net now, never the report's old one", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift, at } = await annaSale(40_000, 230);
    // The platform corrected the sale to $20 after Аня's report counted $40.
    await q("update transactions set creator_net_amount_mills = 20000, gross_amount_mills = 20000, source_destination_amount_mills = 20000 where id = $1", [sale]);
    await homesOf(at);
    const moved = await move("anna", annaShift, { transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 70 }, { userId: users.bella, percent: 30 }] });
    expect(moved.statusCode, moved.body).toBe(200);
    // 70% of $20, as the delivery's 30% is of $20: the two never add up to more than the sale.
    expect((await newestLine(annaShift, sale)).line).toMatchObject({ amountMills: 14_000 });
  });

  it("shows the decider's why to the side a decided dispute left with nothing, never to a bystander", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(10_000, 240);
    expect((await move("anna", annaShift, { transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 50 }, { userId: users.bella, percent: 50 }] })).statusCode).toBe(200);
    expect((await call("bella", "POST", `/api/v1/shift-reports/${bellaGoing}/disputes`, { transactionId: sale, note: "договаривались иначе" })).statusCode).toBe(200);
    const window = await readSaleDispute(app, ownerPrincipal(), sale);
    await decideSaleDispute(app, ownerPrincipal(), {
      transactionId: sale, outcome: "give", note: "Фан купил после сообщения Бори", seenSides: window.parties.map((one) => one.userId),
      shares: [{ userId: users.bella!, percent: 100 }],
    });
    const board = shiftReportResponseSchema.parse((await call("anna", "GET", `/api/v1/shift-reports/${annaShift}`)).json()).board!;
    const row = board.columns.flatMap((column) => column.rows).find((one) => one.transactionId === sale);
    expect(row?.game).toMatchObject({ line: 3, why: "Фан купил после сообщения Бори" });
    expect(row?.game?.shares.filter((one) => one.mine).reduce((sum, one) => sum + one.percent, 0)).toBe(0);
  });

  it("asks nothing over a decision that stands: the owner's word is final (409 owner_decision)", async (context) => {
    if (!testDb) return context.skip();
    const { sale, at } = await annaSale(6_000, 250);
    const sold = (await listHandinSalesByIds(app.db, [sale]))[0];
    await applySaleDecision(app, {
      transactionId: sale,
      insert: {
        kind: "split", shares: [{ userId: users.anna!, percent: 100 }], pot: null, outcome: "said", note: "Решено",
        decidedByUserId: users.boss!, decidedAt: new Date(), saidBy: null, source: "dispute", ledgerDecisionId: null, ledgerRef: null, line: 3,
      },
      madeFor: (decisionId) => ({ kind: "decision", decisionId: decisionId ?? 0, transactionId: sale, outcome: "said" }),
      by: { door: "workboard", actorUserId: users.boss!, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null },
    }, sold, new Date());
    // Вера's draft of a shift that held mia-1 at the sale's time: the sale is «Рядом» there, Аня's.
    const veraShift = await insertShift(users.cora!, ["mia-1"], new Date(at.getTime() - 30 * 60_000), new Date(at.getTime() + 30 * 60_000), "closed");
    const asked = await call("cora", "POST", `/api/v1/shift-reports/${veraShift}/asks`, { transactionId: sale, statement: "mine", note: "мой фан" });
    expect(asked.statusCode, asked.body).toBe(409);
    expect(asked.json()).toMatchObject({ reason: "owner_decision" });
    expect((await q("select count(*)::int as n from sale_claims where transaction_id = $1 and claimant_user_id = $2", [sale, users.cora])).rows[0].n).toBe(0);
  });

  it("a decision carried over from the ledger is the owner's final word: no move over it (409 owner_decision)", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(6_000, 230);
    const sold = (await listHandinSalesByIds(app.db, [sale]))[0]!;
    await insertSaleDecision(app.db as unknown as Database, {
      transactionId: sale, pageId: sold.pageId, kind: "split", shares: [{ userId: users.anna!, percent: 100 }], pot: null, outcome: "imported", ruleHome: null,
      note: null, decidedByUserId: null, decidedAt: new Date(), saidBy: "ledger", source: "ledger", ledgerDecisionId: 990_001, ledgerRef: {},
    }, new Date());
    const decision = (await activeOf(sale))!;
    const moved = await move("anna", annaShift, { transactionId: sale, expectedDecisionId: decision.id, shares: [{ userId: users.anna, percent: 50 }, { userId: users.bella, percent: 50 }] });
    expect(moved.statusCode, moved.body).toBe(409);
    expect(moved.json()).toMatchObject({ reason: "owner_decision" });
  });

  it("an undo of a 100% give over an earlier decision gives the giver's share back to their report, never into their paid day", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(8_000, 234);
    const sold = (await listHandinSalesByIds(app.db, [sale]))[0];
    await applySaleDecision(app, {
      transactionId: sale,
      insert: {
        kind: "split", shares: [{ userId: users.anna!, percent: 50 }, { userId: users.bella!, percent: 50 }], pot: null, outcome: "said", note: "Оба вели фана",
        decidedByUserId: null, decidedAt: new Date(), saidBy: "Генгар", source: "agent", ledgerDecisionId: null, ledgerRef: null, agentKeyId, line: 2,
      },
      madeFor: (decisionId) => ({ kind: "decision", decisionId: decisionId ?? 0, transactionId: sale, outcome: "said" }),
      by: { door: "workboard", actorUserId: users.boss!, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null },
    }, sold, new Date());
    expect((await newestLine(annaShift, sale)).line).toMatchObject({ amountMills: 4_000, settled: "owner" });
    const verdict = (await activeOf(sale))!.id;
    expect((await move("anna", annaShift, { transactionId: sale, expectedDecisionId: verdict, shares: [{ userId: users.bella, percent: 100 }] })).statusCode).toBe(200);
    expect((await newestLine(annaShift, sale)).line).toMatchObject({ amountMills: 0, settled: "owner" });
    // Her day paid: the undo would write her line back — refused.
    const day = await reportDateOf(annaShift);
    ledger.paid.add(`anna:${day}`);
    try {
      const refused = await call("anna", "DELETE", `/api/v1/shift-reports/${annaShift}/moves/${sale}`);
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toMatchObject({ reason: "day_paid" });
    } finally {
      ledger.paid.delete(`anna:${day}`);
    }
    const undone = await call("anna", "DELETE", `/api/v1/shift-reports/${annaShift}/moves/${sale}`);
    expect(undone.statusCode, undone.body).toBe(200);
    expect(await activeOf(sale)).toMatchObject({ line: 2, shares: [{ userId: users.anna, percent: 50 }, { userId: users.bella, percent: 50 }] });
    expect((await newestLine(annaShift, sale)).line).toMatchObject({ amountMills: 4_000, settled: "owner" });
  });

  it("«Не моя» of a share a move gave is a word of the draft: only while it is edited, and only of the move the board showed", async (context) => {
    if (!testDb) return context.skip();
    const { sale, annaShift } = await annaSale(6_000, 260);
    expect((await move("anna", annaShift, { transactionId: sale, expectedDecisionId: null, shares: [{ userId: users.cora, percent: 100 }] })).statusCode).toBe(200);
    const moved = (await activeOf(sale))!;
    const db = app.db as unknown as Database;
    const handin = await ensureHandin(db, { shiftId: coraGoing, userId: users.cora!, personId: null, reportDate: await reportDateOf(coraGoing) });
    // Her line says «не моё» already (the word unchanged), and «Сдать смену» closed the draft since: the move stays.
    await setHandinMark(db, { handinId: handin.id, transactionId: sale, statement: "not_mine", shareWithUserId: null, note: null, byUserId: users.cora!, byAgentKeyId: null, at: new Date() });
    await q("update shift_handins set phase = 'checking' where id = $1", [handin.id]);
    try {
      const closed = await call("cora", "PUT", `/api/v1/shift-reports/${coraGoing}/lines/${sale}`, { statement: "not_mine", expectedDecisionId: moved.id });
      expect([closed.statusCode, closed.json().reason]).toEqual([409, "phase"]);
      expect((await activeOf(sale))?.id).toBe(moved.id);
    } finally {
      await q("update shift_handins set phase = 'draft' where id = $1", [handin.id]);
    }
    // In the draft: not naming the move the board showed is 409 `stale`; naming it, the share goes back.
    const blind = await call("cora", "PUT", `/api/v1/shift-reports/${coraGoing}/lines/${sale}`, { statement: "not_mine" });
    expect([blind.statusCode, blind.json().reason]).toEqual([409, "stale"]);
    expect((await activeOf(sale))?.id).toBe(moved.id);
    const back = await call("cora", "PUT", `/api/v1/shift-reports/${coraGoing}/lines/${sale}`, { statement: "not_mine", expectedDecisionId: moved.id });
    expect(back.statusCode, back.body).toBe(200);
    expect(await activeOf(sale)).toBeUndefined();
  });
});
