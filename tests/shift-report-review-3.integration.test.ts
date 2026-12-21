import { createServer } from "node:http";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { shiftReportResponseSchema } from "@agency_hub_core/contracts";
import { assignUserToPage, createFanslyPage, createModel, insertAgentKey, insertPersonLogin, insertPersonScheduleSlot, insertSaleClaim } from "@agency_hub_core/db";
import { sha256Hex } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { AGENT_KEY_TOKEN_PREFIX, createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { refreshSaleHomes } from "../apps/runtime/src/services/sale-homes.ts";
import { readHandinVersionPosts, readShiftReportsFeed, type HandinPersonActor } from "../apps/runtime/src/services/shift-handins.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { listenOnLoopback } from "./helpers/network.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";
import { handInAndConfirm, handInAndConfirmDirect, editingSession } from "./helpers/shift-report-hand-in.ts";

// The second round of the final review of «чья продажа» and the shift report. (1) The agent's door changes nothing
// outside the key's pages and nothing about another sale: what a decision replaces and what it answers are checked in
// the transaction that writes it, and an object of another page answers as one that does not exist. (2) A hand-in
// whose wait for the ledger a decision, an agreement or a cancel fell into writes what rules after it, never the sums
// it read before; a decision «со слов» in flight does not replace the owner's newer one unnamed. (3) A cancelled
// decision takes its shares back out of the reports it settled: each gets a new version with what rules now, a day
// already paid raises the owner's matter, the claims it decided wait again — a colleague's sale said «моё» is a take
// again, counted for the one who said it at once (owner, 2026-11-21). (8) Every line's page is one of its
// version's pages. (9) The owner's own decision is the owner's to change. (11) A handed-in report has one day for every
// reader. (12) A decision stays open for the person it gives the sale to; a share is its person's by any login.
// Money: required.
//
// bella really works mia-1 in the hours before now (minutes and messages), so the rule itself gives her the page's
// sales of those hours, before a decision and after its cancel.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const HOUR_MS = 3_600_000;
const KEYS = { one: `${AGENT_KEY_TOKEN_PREFIX}review3-page-one-key`, two: `${AGENT_KEY_TOKEN_PREFIX}review3-page-two-key` } as const;
const WORDS = { saidBy: "владелец", saidAt: "2026-11-12", telegramUserId: 700_000_701, sourceRef: "https://t.me/c/1/30" };

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
const cookies: Record<string, string> = {};
let pageOne = 0;
let pageTwo = 0;
let anna = 0;
let bella = 0;
let refs = 0;

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);
const rawSession = (who: string, method: "GET" | "POST" | "PUT", url: string, payload?: Record<string, unknown>) =>
  server!.inject({ method, url, headers: { cookie: cookies[who]! }, ...(payload ? { payload } : {}) });
const asSession = editingSession(rawSession);
const asKey = (key: keyof typeof KEYS, method: "GET" | "POST", url: string, payload?: Record<string, unknown>) =>
  server!.inject({ method, url, headers: { authorization: `Bearer ${KEYS[key]}` }, ...(payload ? { payload } : {}) });

/** A shift row of a person on mia-1 that began `hoursAgo` and ran five hours: the object a report is of. */
async function shiftRow(userId: number, hoursAgo: number): Promise<number> {
  const startedAt = new Date(Date.now() - hoursAgo * HOUR_MS);
  const endedAt = new Date(startedAt.getTime() + 5 * HOUR_MS - 60_000);
  const result = await q(
    `insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages)
     values ($1, 'closed', $2::timestamptz, $3::timestamptz, 290, 98, $4::date, $5::jsonb) returning id`,
    [userId, startedAt.toISOString(), endedAt.toISOString(), new Date(startedAt.getTime() + 3 * HOUR_MS).toISOString().slice(0, 10),
      JSON.stringify([{ pageLabel: "mia-1", activeMinutes: 290, messages: 98, salesFrom: startedAt.toISOString() }])],
  );
  return Number(result.rows[0].id);
}

/** A tip of a page `minutesAgo` before now; its home is what the rule gives it from the facts. */
async function sale(pageId: number, net: number, minutesAgo: number): Promise<number> {
  refs += 1;
  const inserted = await q(
    `insert into transactions (platform_account_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
       gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, platform_fee_mills, occurred_at, source, currency)
     values ($1, $2, 'tip', 'tip', 'posted', 'ok', $3, $3, $4, $5, now() - make_interval(mins => $6), 'fansly:rest', 'USD') returning id`,
    [pageId, `tx-review3-${refs}`, net + 4_000, net, 4_000, minutesAgo],
  );
  const now = new Date();
  await refreshSaleHomes(app.db, { from: new Date(now.getTime() - 24 * HOUR_MS), to: now, now });
  return Number(inserted.rows[0].id);
}

async function homeOf(transactionId: number) {
  const row = (await q("select home, reason, shares from sale_homes where transaction_id = $1", [transactionId])).rows[0] as
    { home: string; reason: string; shares: Array<{ userId: number }> } | undefined;
  return row === undefined ? null : { home: row.home, reason: row.reason, users: row.shares.map((share) => Number(share.userId)) };
}

/** A person (anna, unless named) says «моё» of a sale in their shift's report. */
async function say(shiftId: number, transactionId: number, note: string, who = "anna") {
  const said = await asSession(who, "PUT", `/api/v1/shift-reports/${shiftId}/lines/${transactionId}`, { statement: "mine", note });
  expect(said.statusCode, said.body).toBe(200);
}

async function submit(shiftId: number, who = "anna") {
  await handInAndConfirm(asSession, who, shiftId);
}

/** A decision «со слов» through the door: its number. */
async function decide(key: keyof typeof KEYS, body: Record<string, unknown>): Promise<{ id: number; versions: Array<{ shiftId: number; version: number }> }> {
  const said = await asKey(key, "POST", "/api/v1/agent/sale-decisions", { ...WORDS, ...body });
  expect(said.statusCode, said.body).toBe(200);
  // Recorded as the owner's words before the lines (0452): his own message still replaces and cancels them at this door,
  // the rules these tests are about (a line-3 word of today is final there: sale-moves-and-arbitration.integration).
  await testDb!.pool.query("update sale_owner_decisions set line = null where id = $1", [said.json().decision.id]);
  return { id: said.json().decision.id as number, versions: said.json().versions };
}

async function ask(key: keyof typeof KEYS, body: Record<string, unknown>): Promise<number> {
  const asked = await asKey(key, "POST", "/api/v1/agent/sale-questions", {
    askedOf: "owner", people: ["anna", "bella"], question: "чья продажа?", askedAt: "2026-11-12",
    telegramUserId: WORDS.telegramUserId, sourceRef: WORDS.sourceRef, ...body,
  });
  expect(asked.statusCode, asked.body).toBe(200);
  return asked.json().question.id as number;
}

/** The newest version of a shift's report, and its line of a sale. */
async function newest(shiftId: number, transactionId: number) {
  const row = (await q(
    `select v.id, v.version, v.total_mills, v.made_for, v.day_paid, v.lines
     from shift_handins h join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version where h.shift_id = $1`,
    [shiftId],
  )).rows[0] as { id: string; version: number; total_mills: string; made_for: Record<string, unknown> | null; day_paid: boolean | null; lines: Array<Record<string, unknown>> };
  return { ...row, line: row.lines.find((one) => one.transactionId === transactionId) };
}

/** A given version of a shift's report, and its line of a sale. */
async function versionOf(shiftId: number, version: number, transactionId: number) {
  const row = (await q(
    `select v.id, v.version, v.total_mills, v.made_for, v.lines
     from shift_handins h join shift_handin_versions v on v.handin_id = h.id and v.version = $2 where h.shift_id = $1`,
    [shiftId, version],
  )).rows[0] as { id: string; version: number; total_mills: string; made_for: Record<string, unknown> | null; lines: Array<Record<string, unknown>> };
  return { ...row, line: row.lines.find((one) => one.transactionId === transactionId) };
}

/** The claims of a sale, oldest first: state, the decision that closed it, when it closed. */
const claimOf = async (transactionId: number) => (await q(
  "select id::int as id, state, decision_id::int as decision_id, closed_at from sale_claims where transaction_id = $1 order by id", [transactionId],
)).rows as Array<{ id: number; state: string; decision_id: number | null; closed_at: Date | null }>;

/** A question by its number: state and the decision that answered it. */
const questionOf = async (id: number) => (await q(
  "select state, decision_id::int as decision_id, closed_at from sale_claims where id = $1", [id],
)).rows[0] as { state: string; decision_id: number | null; closed_at: Date | null };

const decisionState = async (id: number) => (await q("select state from sale_owner_decisions where id = $1", [id])).rows[0]?.state as string | undefined;

const annaAtWorkboard = (): HandinPersonActor => ({ kind: "person", userId: anna, role: "chatter", pageIds: [pageOne], door: "workboard" });

/** A ledger that runs `onCall` each time it is asked and then answers `body` (null: it is down). */
async function fakeLedger(onCall: (call: number) => Promise<void>, body: (url: URL) => unknown = () => null) {
  let calls = 0;
  const ledger = createServer((request, response) => {
    void (async () => {
      calls += 1;
      await onCall(calls);
      const answer = body(new URL(request.url ?? "/", "http://ledger.test"));
      response.writeHead(answer === null ? 503 : 200, { "content-type": "application/json" });
      response.end(JSON.stringify(answer ?? { error: "down" }));
    })();
  });
  const address = await listenOnLoopback(ledger, "the fake agency ledger");
  if (!address) return null;
  const config = { ledgerUrl: app.config.ledgerUrl, ledgerPayoutsKey: app.config.ledgerPayoutsKey };
  Object.assign(app.config, { ledgerUrl: `http://${address.host}:${address.port}`, ledgerPayoutsKey: "test-review3-key" });
  return {
    calls: () => calls,
    close: async () => {
      Object.assign(app.config, config);
      await new Promise<void>((resolve) => ledger.close(() => resolve()));
    },
  };
}

/** A ledger's answer that knows nothing of these people: every day «не известно», never a failure. */
const knowsNobody = (url: URL) => (url.pathname !== "/v1/payouts" ? null : {
  from: url.searchParams.get("from"), to: url.searchParams.get("to"), accrualFrom: "2026-11-02", generatedAt: new Date().toISOString(),
  people: [], checks: { stale: false, lastSheetsCollectAt: null, lastRebuildAt: null },
});

describe("«чья продажа» and the shift report, the final review's second round", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "boss", role: "owner", password: "boss-password-for-tests" }, { source: "cli" });
    for (const name of ["anna", "bella"]) {
      await createUserAccount(app, { username: name, role: "chatter" }, { source: "cli" });
      await setUserPassword(app, { userId: await fixtureUserId(app, name), password: `${name}-password-for-tests` }, { source: "cli" });
    }
    // The decisions «со слов» are the owner's words (only his message records any kind of decision at the bot door since the
    // sale game): his Telegram id in the people registry.
    await testDb.pool.query("insert into people (code, display_name, role, state, telegram_user_id) values ('words-owner', 'Владелец', 'owner', 'working', $1)", [WORDS.telegramUserId]);
    const model = await createModel(app.db, { slug: "mia", name: "Mia" });
    pageOne = (await createFanslyPage(app.db, { modelId: model!.id, label: "mia-1" }))!.id;
    pageTwo = (await createFanslyPage(app.db, { modelId: model!.id, label: "mia-2" }))!.id;
    for (const name of ["anna", "bella"]) await assignUserToPage(app.db, await fixtureUserId(app, name), pageOne);
    const owner = await fixtureUserId(app, "boss");
    for (const [name, pages] of [["one", [pageOne]], ["two", [pageTwo]]] as const) {
      await insertAgentKey(testDb.db, {
        name: `review3-${name}`, keyPrefix: KEYS[name].slice(0, AGENT_KEY_TOKEN_PREFIX.length + 6), keyDigest: sha256Hex(KEYS[name]),
        capabilities: ["write:shift_reports", "read:team", "read:money"] as never, pageIds: [...pages],
        expiresAt: new Date(Date.now() + 30 * 86_400_000), createdBy: owner,
      });
    }
    server = await buildApiServer(app);
    await server.ready();
    for (const user of ["boss", "anna", "bella"]) {
      const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: user, password: `${user}-password-for-tests` } });
      expect(login.statusCode, login.body).toBe(200);
      const header = login.headers["set-cookie"];
      cookies[user] = String(Array.isArray(header) ? header[0] : header).split(";")[0]!;
    }
    for (const code of ["anna", "bella"]) {
      const created = await asSession("boss", "POST", "/api/v1/admin/people", {
        code, displayName: code, role: "chatter", state: "working", rights: ["submits_shift"], logins: { add: [await fixtureUserId(app, code)] },
      });
      expect(created.statusCode, created.body).toBe(200);
    }
    await q("update person_rights set granted_at = '2026-11-01T00:00:00Z'");
    anna = await fixtureUserId(app, "anna");
    bella = await fixtureUserId(app, "bella");
    // bella's work on mia-1: every minute of the five hours before now, a message every three minutes.
    await q(
      `insert into chatter_activity_minutes (user_id, page_id, minute, input)
       select $1, $2, minute, true
       from generate_series(date_trunc('minute', now() - interval '5 hours'), date_trunc('minute', now() - interval '5 minutes'), interval '1 minute') minute`,
      [bella, pageOne],
    );
    await q(
      `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
       select 'fansly', $1, (9800000000 + n)::text, '7700000099', $2, 'fansly-extension', false, false, now() - interval '5 hours' + interval '3 minutes' * n, 'hand'
       from generate_series(0, 97) n`,
      [pageOne, bella],
    );
    // Her shift's row over those hours: the rule's share names it, and a claim against her opens her report at the sale.
    await shiftRow(bella, 5);
  }, 180_000);

  afterAll(async () => {
    await server?.close();
    await testDb?.stop();
  });

  it("gives bella's hours on mia-1 to bella by the rule itself", async (context) => {
    if (!testDb) return context.skip();
    expect(await homeOf(await sale(pageOne, 3_000, 90))).toEqual({ home: "shift", reason: "holder", users: [bella] });
    expect(await homeOf(await sale(pageOne, 3_000, 9 * 60))).toMatchObject({ home: "nobody" });
  });

  it("refuses a decision that replaces or answers what is of another page or about another sale (1)", async (context) => {
    if (!testDb) return context.skip();
    // mia-1: a decision of one sale, a question about another.
    const decided = await sale(pageOne, 9_000, 9 * 60);
    const first = (await decide("one", { transactionId: decided, kind: "owner", shares: [{ person: "anna", percent: 100 }] })).id;
    const about = await sale(pageOne, 8_000, 9 * 60 + 5);
    const question = await ask("one", { transactionId: about });
    const state = async () => ({
      decision: await decisionState(first),
      question: await questionOf(question),
      onPageTwo: (await q("select count(*)::int as n from sale_owner_decisions where page_id = $1", [pageTwo])).rows[0].n,
      ofOther: (await q("select count(*)::int as n from sale_owner_decisions where transaction_id not in ($1, $2)", [decided, about])).rows[0].n,
    });
    const untouched = { decision: "active", question: { state: "owner", decision_id: null, closed_at: null }, onPageTwo: 0, ofOther: 0 };
    expect(await state()).toEqual(untouched);

    // A key of mia-2 alone decides on its own page and names them: the answers of numbers that do not exist.
    const own = { pageLabel: "mia-2", fanRef: "fan-of-two", occurredAt: "2026-11-11T19:00:00Z", kind: "owner", shares: [{ person: "anna", percent: 100 }], ...WORDS };
    const refusals: Array<[number, string, string]> = [];
    for (const naming of [{ supersedes: first }, { supersedes: 999_999 }, { answers: question }, { answers: 999_999 }]) {
      const refused = await asKey("two", "POST", "/api/v1/agent/sale-decisions", { ...own, ...naming });
      refusals.push([refused.statusCode, refused.json().reason, refused.json().message]);
    }
    expect(refusals.map(([status, reason]) => [status, reason])).toEqual([[409, "not_active"], [409, "not_active"], [409, "question_closed"], [409, "question_closed"]]);
    expect(refusals[0]).toEqual(refusals[1]);
    expect(refusals[2]).toEqual(refusals[3]);
    expect(await state()).toEqual(untouched);

    // The key of mia-1 itself: a decision on another sale replaces and answers neither.
    const other = await sale(pageOne, 7_000, 9 * 60 + 10);
    for (const naming of [{ supersedes: first }, { answers: question }]) {
      const refused = await asKey("one", "POST", "/api/v1/agent/sale-decisions", { transactionId: other, kind: "exclude", ...WORDS, ...naming });
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json().reason).toBe("other_sale");
    }
    expect(await state()).toEqual(untouched);

    // A promise, even with a price, must not create a decision or a share waiting for a report.
    const agreement = { ...own, pageLabel: "mia-1", fanRef: "fan-seven", netMills: 18_000 };
    for (const occurredAt of [undefined, new Date(Date.now() + 86_400_000).toISOString()]) {
      const refused = await asKey("one", "POST", "/api/v1/agent/sale-decisions", { ...agreement, occurredAt });
      expect([refused.statusCode, refused.json().reason]).toEqual([409, "sale_unknown"]);
    }
    expect((await q("select id from sale_owner_decisions where ledger_ref->>'fanRef' = 'fan-seven'")).rows).toEqual([]);
    // Payment reported but not yet synced: the words of the same page and fan are replaced, another fan's are not.
    const words = (await decide("one", agreement)).id;
    const otherFan = await asKey("one", "POST", "/api/v1/agent/sale-decisions", { pageLabel: "mia-1", fanRef: "fan-eight", kind: "exclude", supersedes: words, ...WORDS });
    expect([otherFan.statusCode, otherFan.json().reason]).toEqual([409, "other_sale"]);
    expect(await decisionState(words)).toBe("active");
    await decide("one", { pageLabel: "mia-1", fanRef: "fan-seven", kind: "exclude", supersedes: words });
    expect(await decisionState(words)).toBe("superseded");

    // Its own sale's decision is replaced and its question answered as before.
    await decide("one", { transactionId: decided, kind: "exclude", supersedes: first });
    expect(await decisionState(first)).toBe("superseded");
    const answer = (await decide("one", { transactionId: about, kind: "owner", shares: [{ person: "bella", percent: 100 }], answers: question })).id;
    expect(await questionOf(question)).toMatchObject({ state: "decided", decision_id: answer });
  });

  it("lets no key cancel, mark, answer or close what names no page (1)", async (context) => {
    if (!testDb) return context.skip();
    // Carried over from the ledger with a page Hub does not know: nobody's to change through a key.
    const decision = Number((await q(
      `insert into sale_owner_decisions (transaction_id, page_id, kind, shares, outcome, decided_at, said_by, source, ledger_decision_id, ledger_ref, needs_link)
       values (null, null, 'split', $1::jsonb, 'imported', now(), 'владелец', 'ledger', 9001, '{"pageLabel":"gone-1","fanRef":"fan-x"}'::jsonb, true) returning id`,
      [JSON.stringify([{ userId: anna, percent: 100 }])],
    )).rows[0].id);
    const question = (await insertSaleClaim(app.db, {
      transactionId: null, pageId: null, kind: "imported", claimantUserId: null, claimantHandinId: null, claimantVersion: null, statement: null,
      shareWithUserId: null, claimantNote: null, claimedAt: new Date(), sideUserId: null, sideShiftId: null, state: "owner",
      escalatedAt: new Date(), escalatedWhy: "imported", ledgerQuestionId: 9002, question: "чья продажа?", ledgerRef: { pageLabel: "gone-1" },
    }, new Date()))!.id;
    const said = { telegramUserId: WORDS.telegramUserId, sourceRef: WORDS.sourceRef };
    for (const key of ["one", "two"] as const) {
      const statuses = [
        await asKey(key, "POST", "/api/v1/agent/sale-decisions/cancel", { decisionId: decision, note: "ошибка", ...said }),
        await asKey(key, "POST", "/api/v1/agent/sale-decisions/applied", { decisionId: decision, person: "anna", reportDate: "2026-11-12" }),
        await asKey(key, "POST", "/api/v1/agent/sale-questions/answer", { questionId: question, answer: "её", ...said }),
        await asKey(key, "POST", "/api/v1/agent/sale-questions/close", { questionId: question, note: "не нужно", ...said }),
      ].map((answer) => answer.statusCode);
      expect(statuses, key).toEqual([404, 404, 404, 404]);
    }
    expect((await q("select state, applied_at from sale_owner_decisions where id = $1", [decision])).rows[0]).toEqual({ state: "active", applied_at: null });
    expect((await q("select state, answer_text, close_note from sale_claims where id = $1", [question])).rows[0]).toEqual({ state: "owner", answer_text: null, close_note: null });
  });

  it("hands in what was decided while the hand-in waited for the ledger, not what it read before (2)", async (context) => {
    if (!testDb) return context.skip();
    // A report handed in with «моё» on bella's sale (a take: counted for anna at once); anna hands in again, and while
    // that waits the owner decides «пополам».
    const shift = await shiftRow(anna, 30);
    const disputed = await sale(pageOne, 16_001, 60);
    await say(shift, disputed, "мой фан");
    await submit(shift);
    expect((await newest(shift, disputed)).line).toMatchObject({ amountMills: 16_001, disputed: false, settled: "agreed" });
    await handInAndConfirmDirect(app, annaAtWorkboard(), { shiftId: shift }, {
      dayPaid: async () => {
        const decided = await asSession("boss", "POST", "/api/v1/sale-disputes/decide", { transactionId: disputed, outcome: "half" });
        expect(decided.statusCode, decided.body).toBe(200);
        return null;
      },
    });
    const half = Math.min(anna, bella) === anna ? 8_001 : 8_000;
    const after = await newest(shift, disputed);
    // v1 handed in, v2 the take, v3 the decision, v4 the hand-in that waited.
    expect(after.version).toBe(4);
    expect(after.line).toMatchObject({ amountMills: half, disputed: false, settled: "owner" });
    expect(after.line).not.toHaveProperty("claimedMills");
    const fed = (await readShiftReportsFeed(app, { pageIds: [pageOne], limit: 500 })).reports.filter((one) => one.shiftId === shift).at(-1)!;
    expect(fed).toMatchObject({ version: 4, totalMills: 8_000 });
    expect((await claimOf(disputed)).map((claim) => claim.state)).toEqual(["decided"]);

    // A first hand-in: the draft read a disputed «моё», and while it waited the sale was decided «со слов».
    const fresh = await shiftRow(anna, 54);
    const said = await sale(pageOne, 12_000, 65);
    await say(fresh, said, "мой");
    await handInAndConfirmDirect(app, annaAtWorkboard(), { shiftId: fresh }, {
      dayPaid: async () => {
        await decide("one", { transactionId: said, kind: "owner", shares: [{ person: "bella", percent: 100 }] });
        return null;
      },
    });
    const first = await newest(fresh, said);
    expect(first.version).toBe(1);
    expect(first.line).toMatchObject({ amountMills: 0, disputed: false, settled: "owner" });
    // A decided sale is not contested again by a hand-in.
    expect(await claimOf(said)).toEqual([]);

    // A decision cancelled while the hand-in waited: what it gave is not handed in — anna's word rules again, a take
    // (counted for her at once by her word, not by the decision).
    const third = await shiftRow(anna, 78);
    const given = await sale(pageOne, 14_000, 70);
    await say(third, given, "мой");
    await submit(third);
    const decision = (await decide("one", { transactionId: given, kind: "owner", shares: [{ person: "anna", percent: 100 }] })).id;
    expect((await newest(third, given)).line).toMatchObject({ amountMills: 14_000, settled: "owner" });
    await handInAndConfirmDirect(app, annaAtWorkboard(), { shiftId: third }, {
      dayPaid: async () => {
        const cancelled = await asKey("one", "POST", "/api/v1/agent/sale-decisions/cancel", { decisionId: decision, note: "ошибка", telegramUserId: WORDS.telegramUserId, sourceRef: WORDS.sourceRef });
        expect(cancelled.statusCode, cancelled.body).toBe(200);
        return null;
      },
    });
    const back = await newest(third, given);
    expect(back.line).toMatchObject({ amountMills: 14_000, disputed: false, settled: "agreed" });
    expect((await claimOf(given)).map((claim) => claim.state)).toEqual(["agreed"]);
  });

  it("refuses a decision «со слов» on a sale decided while it waited for the ledger: it replaces nothing it did not name (1, 2)", async (context) => {
    if (!testDb) return context.skip();
    const shift = await shiftRow(anna, 102);
    const disputed = await sale(pageOne, 10_000, 75);
    await say(shift, disputed, "мой");
    await submit(shift);
    // The ledger answers slowly: while the door's decision waits for it, another decision of the sale is recorded. It
    // answers (a decision asks it strictly: review 2026-12, 7), knowing nothing of the day.
    let between: number | null = null;
    const ledger = await fakeLedger(async (call) => {
      if (call === 1) between = (await decide("one", { transactionId: disputed, kind: "owner", shares: [{ person: "anna", percent: 100 }] })).id;
    }, knowsNobody);
    if (!ledger) return context.skip();
    let said: Awaited<ReturnType<typeof asKey>>;
    try {
      said = await asKey("one", "POST", "/api/v1/agent/sale-decisions", { transactionId: disputed, kind: "owner", shares: [{ person: "bella", percent: 100 }], ...WORDS });
    } finally {
      await ledger.close();
    }
    expect(ledger.calls()).toBeGreaterThan(0);
    expect(between).not.toBeNull();
    expect([said.statusCode, said.json().reason], said.body).toEqual([409, "decision_exists"]);
    // The decision made in between stands, and anna's report with it.
    expect((await q("select id::int as id, state from sale_owner_decisions where transaction_id = $1 order by id", [disputed])).rows).toEqual([{ id: between, state: "active" }]);
    expect((await newest(shift, disputed)).line).toMatchObject({ amountMills: 10_000, disputed: false, settled: "owner" });
  });

  it("never changes the owner's word through this door, his own message included; a chatter's move only by its author (9)", async (context) => {
    if (!testDb) return context.skip();
    // WORDS is a stranger's message here: not the owner's for this test (given back to the owner at its end, whatever).
    await q("update people set role = 'chatter' where code = 'words-owner'");
    try {
      await ownerWordAtTheDoor();
    } finally {
      await q("update people set role = 'owner' where code = 'words-owner'");
    }
  });

  /** The body of (9), run with WORDS a stranger's message. */
  async function ownerWordAtTheDoor() {
    const OWNER_SENDER = 700_000_900;
    const CHATTER_SENDER = 700_000_902;
    /** anna's «моё» on a sale of bella's, handed in: v1 handed in, v2 the take. */
    const handedIn = async (hoursAgo: number, minutesAgo: number, net: number) => {
      const shift = await shiftRow(anna, hoursAgo);
      const disputed = await sale(pageOne, net, minutesAgo);
      await say(shift, disputed, "мой");
      await submit(shift);
      return { shift, disputed };
    };
    /** ... and the owner's «первому» in Workboard: his own decision, anna's whole (v3). */
    const ownersDecision = async (hoursAgo: number, minutesAgo: number, net: number) => {
      const { shift, disputed } = await handedIn(hoursAgo, minutesAgo, net);
      const decided = await asSession("boss", "POST", "/api/v1/sale-disputes/decide", { transactionId: disputed, outcome: "first" });
      expect(decided.statusCode, decided.body).toBe(200);
      const id = Number((await q("select id from sale_owner_decisions where transaction_id = $1 and state = 'active'", [disputed])).rows[0].id);
      return { shift, disputed, id };
    };
    const from = (sender: number) => ({ telegramUserId: sender, sourceRef: "https://t.me/c/1/31" });
    /** The three ways through the door: cancel it, replace it naming it, decide the sale again without naming it. */
    const tries = async (target: { disputed: number; id: number }, sender: number) => [
      await asKey("one", "POST", "/api/v1/agent/sale-decisions/cancel", { decisionId: target.id, note: "передумал", ...from(sender) }),
      await asKey("one", "POST", "/api/v1/agent/sale-decisions", { transactionId: target.disputed, kind: "owner", shares: [{ person: "bella", percent: 100 }], supersedes: target.id, saidBy: "владелец", saidAt: "2026-11-12", ...from(sender) }),
      await asKey("one", "POST", "/api/v1/agent/sale-decisions", { transactionId: target.disputed, kind: "owner", shares: [{ person: "bella", percent: 100 }], saidBy: "владелец", saidAt: "2026-11-12", ...from(sender) }),
    ];
    const refusedAll = async (target: { disputed: number; id: number }, sender: number, why: string) => {
      for (const refused of await tries(target, sender)) {
        expect([refused.statusCode, refused.json().reason], `${why}: ${refused.body}`).toEqual([409, "owner_decision"]);
        expect(refused.json().message, why).toContain("меняет только он сам");
      }
    };
    /** Only the decision stands on the sale, and the report keeps v3: anna's whole, settled by it. */
    const untouched = async (target: { shift: number; disputed: number; id: number }, source: string, net: number) => {
      expect((await q("select id::int as id, state, source from sale_owner_decisions where transaction_id = $1 order by id", [target.disputed])).rows)
        .toEqual([{ id: target.id, state: "active", source }]);
      expect(await newest(target.shift, target.disputed)).toMatchObject({ version: 3, line: expect.objectContaining({ amountMills: net, settled: "owner" }) });
    };

    // The registry names its owner with no Telegram id: nobody's message is the owner's — never an open door.
    const first = await ownersDecision(198, 105, 13_000);
    const person = await asSession("boss", "POST", "/api/v1/admin/people", {
      code: "boss", displayName: "boss", role: "owner", state: "working", logins: { add: [await fixtureUserId(app, "boss")] },
    });
    expect(person.statusCode, person.body).toBe(200);
    await q("update people set telegram_user_id = $1 where code = 'anna'", [CHATTER_SENDER]);
    await refusedAll(first, OWNER_SENDER, "no Telegram id of the owner in the registry");
    await untouched(first, "dispute", 13_000);

    // The registry knows the owner's Telegram id. A message of anyone else — a chatter, a stranger — still changes nothing.
    await q("update people set telegram_user_id = $1 where code = 'boss'", [OWNER_SENDER]);
    await refusedAll(first, CHATTER_SENDER, "a chatter's message");
    await refusedAll(first, WORDS.telegramUserId, "a stranger's message");
    await untouched(first, "dispute", 13_000);

    // Nor does the owner's own message: a decision he made himself (decided_by_user_id) is changed only by his own
    // principal — Workboard, or the owner's agent door — never through the bot door (payouts plan §11).
    await refusedAll(first, OWNER_SENDER, "the owner's own message on his Workboard decision");
    await untouched(first, "dispute", 13_000);

    // His words recorded from his own message are his word: anyone else's message changes nothing, his own cancels them.
    const words = await handedIn(246, 118, 11_000);
    const recorded = await asKey("one", "POST", "/api/v1/agent/sale-decisions", {
      transactionId: words.disputed, kind: "owner", shares: [{ person: "anna", percent: 100 }], saidBy: "владелец", saidAt: "2026-11-12", ...from(OWNER_SENDER),
    });
    expect(recorded.statusCode, recorded.body).toBe(200);
    expect(recorded.json().versions).toEqual([{ shiftId: words.shift, version: 3 }]);
    const said = { ...words, id: recorded.json().decision.id as number };
    await refusedAll(said, CHATTER_SENDER, "a chatter's message on his words");
    await refusedAll(said, WORDS.telegramUserId, "a stranger's message on his words");
    await untouched(said, "agent", 11_000);
    // His own message changes them no more either: his word of today is line 3 (the sale game), final at this door; he
    // changes it in Workboard or through his own agent door.
    await refusedAll(said, OWNER_SENDER, "the owner's own message on his words");
    await untouched(said, "agent", 11_000);

    // A chatter's move (line 1) recorded from the giver's own message: bella gives her own sale to anna; only her own
    // message takes it back.
    const BELLA_SENDER = 700_000_903;
    await q("update people set telegram_user_id = $1 where code = 'bella'", [BELLA_SENDER]);
    const moved = await sale(pageOne, 9_000, 133);
    const theirs = await asKey("one", "POST", "/api/v1/agent/sale-decisions", {
      transactionId: moved, kind: "owner", shares: [{ person: "anna", percent: 100 }], saidBy: "Боря", saidAt: "2026-11-12", ...from(BELLA_SENDER),
    });
    expect(theirs.statusCode, theirs.body).toBe(200);
    const theirsId = theirs.json().decision.id as number;
    expect((await q("select line, moved_by_user_id::int as mover from sale_owner_decisions where id = $1", [theirsId])).rows[0]).toEqual({ line: 1, mover: bella });
    const anyone = await asKey("one", "POST", "/api/v1/agent/sale-decisions/cancel", { decisionId: theirsId, note: "ошибка", ...from(CHATTER_SENDER) });
    expect([anyone.statusCode, anyone.json().reason]).toEqual([409, "not_author"]);
    const author = await asKey("one", "POST", "/api/v1/agent/sale-decisions/cancel", { decisionId: theirsId, note: "передумала", ...from(BELLA_SENDER) });
    expect(author.statusCode, author.body).toBe(200);
    expect(await decisionState(theirsId)).toBe("cancelled");
  }

  it("answers or closes a question once: the second answer or close is 409 and changes nothing", async (context) => {
    if (!testDb) return context.skip();
    const said = { telegramUserId: WORDS.telegramUserId, sourceRef: WORDS.sourceRef };
    const answer = (questionId: number, words: string) => asKey("one", "POST", "/api/v1/agent/sale-questions/answer", { questionId, answer: words, ...said });
    const close = (questionId: number, note: string) => asKey("one", "POST", "/api/v1/agent/sale-questions/close", { questionId, note, ...said });
    const row = async (id: number) => (await q("select state, answer_text, close_note, decision_id from sale_claims where id = $1", [id])).rows[0];

    // One after the other: the first closes it, the second of either kind is refused.
    const asked = await ask("one", { transactionId: await sale(pageOne, 6_500, 9 * 60 + 20) });
    expect((await answer(asked, "её")).statusCode).toBe(200);
    expect(await row(asked)).toEqual({ state: "decided", answer_text: "её", close_note: null, decision_id: null });
    for (const refused of [await answer(asked, "нет, его"), await close(asked, "не нужно")]) {
      expect([refused.statusCode, refused.json().reason], refused.body).toEqual([409, "question_closed"]);
    }
    expect(await row(asked)).toEqual({ state: "decided", answer_text: "её", close_note: null, decision_id: null });

    // At once: an answer and a close race, one of them closes it and the other writes nothing.
    const racing = await ask("one", { transactionId: await sale(pageOne, 6_600, 9 * 60 + 25) });
    const both = await Promise.all([answer(racing, "её"), close(racing, "не нужно")]);
    expect(both.map((one) => one.statusCode).sort(), both.map((one) => one.body).join(" | ")).toEqual([200, 409]);
    expect(both.find((one) => one.statusCode === 409)!.json().reason).toBe("question_closed");
    const won = await row(racing);
    expect(won.state).toBe("decided");
    // The winner's words alone: the answer's, or the close's.
    expect([won.answer_text, won.close_note]).toEqual(both[0]!.statusCode === 200 ? ["её", null] : [null, "не нужно"]);
    // Closed, it is closed for a decision that would answer it too.
    const closedSale = Number((await q("select transaction_id from sale_claims where id = $1", [racing])).rows[0].transaction_id);
    const answering = await asKey("one", "POST", "/api/v1/agent/sale-decisions", {
      transactionId: closedSale, kind: "owner", shares: [{ person: "anna", percent: 100 }], answers: racing, ...WORDS,
    });
    expect([answering.statusCode, answering.json().reason], answering.body).toEqual([409, "question_closed"]);
    expect(await row(racing)).toEqual(won);
  });

  it("keeps a decision open for the person it gives the sale to while only someone else's report holds the line (12)", async (context) => {
    if (!testDb) return context.skip();
    // anna's report holds the sale (her «моё»); the decision gives it whole to bella, whose reports do not hold it.
    const shift = await shiftRow(anna, 222);
    const disputed = await sale(pageOne, 9_500, 110);
    await say(shift, disputed, "мой");
    await submit(shift);
    const whole = await decide("one", { transactionId: disputed, kind: "owner", shares: [{ person: "bella", percent: 100 }] });
    const listed = async () => ((await asKey("one", "GET", "/api/v1/agent/sale-decisions?open=true")).json().decisions as Array<{ id: number; status: string; statusWords: string }>)
      .find((one) => one.id === whole.id);
    expect(await listed()).toMatchObject({ status: "open" });
    expect((await listed())!.statusWords).toContain("ждёт отчёта: bella");
    // bella hands shifts in by the board: her share comes to a report of hers, never ticked off by an agent (the sale game).
    await q("update sale_owner_decisions set said_by_telegram_id = null where id = $1", [whole.id]);
    const applied = await asKey("one", "POST", "/api/v1/agent/sale-decisions/applied", { decisionId: whole.id, person: "bella", reportDate: "2026-11-12" });
    expect([applied.statusCode, applied.json().reason], applied.body).toEqual([409, "board_person"]);
    expect(await listed()).toMatchObject({ status: "open" });
    // A decision whose every share is in a report handed in Hub is held, as before.
    const other = await sale(pageOne, 9_600, 115);
    await say(shift, other, "мой");
    await submit(shift);
    const own = await asKey("one", "POST", "/api/v1/agent/sale-decisions", { transactionId: other, kind: "owner", shares: [{ person: "anna", percent: 100 }], ...WORDS });
    expect(own.json().decision).toMatchObject({ status: "held" });
  });

  it("brings the reports a cancelled decision settled back to what rules now, and its claim back as it stood: a take (3)", async (context) => {
    if (!testDb) return context.skip();
    const shift = await shiftRow(anna, 126);
    const disputed = await sale(pageOne, 16_000, 80);
    await say(shift, disputed, "мой фан");
    await submit(shift);
    const [claim] = await claimOf(disputed);
    // A take of bella's sale: counted for anna at once (her report's v2), bella told.
    expect(claim).toMatchObject({ state: "agreed" });
    const matter = async () => (await q("select state from matters where reason_key = $1", [`sale.claim:${claim!.id}`])).rows[0]?.state as string | undefined;
    expect(await matter()).toBe("open");

    // Decided «со слов»: anna's whole. Her report follows (the decider's line now), the claim is decided, the home is the decision's.
    const decision = await decide("one", { transactionId: disputed, kind: "owner", shares: [{ person: "anna", percent: 100 }] });
    expect(decision.versions).toEqual([{ shiftId: shift, version: 3 }]);
    expect((await newest(shift, disputed)).line).toMatchObject({ amountMills: 16_000, disputed: false, settled: "owner" });
    expect(await claimOf(disputed)).toEqual([expect.objectContaining({ state: "decided", decision_id: decision.id })]);
    expect(await matter()).toBe("closed");
    expect(await homeOf(disputed)).toMatchObject({ reason: "owner_split", users: [anna] });

    // Cancelled: the report gets a version with what rules without it — bella's sale by the rule, anna's «моё» claiming it.
    const cancelled = await asKey("one", "POST", "/api/v1/agent/sale-decisions/cancel", { decisionId: decision.id, note: "ошибка", telegramUserId: WORDS.telegramUserId, sourceRef: WORDS.sourceRef });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(cancelled.json().decision).toMatchObject({ id: decision.id, status: "cancelled" });
    expect(cancelled.json().versions).toEqual([{ shiftId: shift, version: 4 }]);
    const undone = await versionOf(shift, 4, disputed);
    expect(undone).toMatchObject({ made_for: { kind: "decision", decisionId: decision.id, transactionId: disputed, outcome: "cancelled" } });
    expect(undone.line).toMatchObject({ amountMills: 0, disputed: true, claimedMills: 16_000 });
    expect(undone.line).not.toHaveProperty("settled");
    expect(Number(undone.total_mills)).toBe(0);
    // The decision gone, the claim stands again as it stood: a take — anna's at once, bella told again, and the home
    // follows the take as it follows an agreement.
    expect(await homeOf(disputed)).toEqual({ home: "shift", reason: "agreed", users: [anna] });
    expect(await claimOf(disputed)).toEqual([expect.objectContaining({ id: claim!.id, state: "agreed", decision_id: null })]);
    expect(await matter()).toBe("open");
    const back = await newest(shift, disputed);
    expect(back).toMatchObject({ version: 5, made_for: { kind: "claim", claimId: claim!.id, transactionId: disputed, outcome: "taken" } });
    expect(back.line).toMatchObject({ amountMills: 16_000, disputed: false, settled: "agreed" });
    // It is what a hand-in now would write: her draft says the same of the sale.
    const draft = shiftReportResponseSchema.parse((await asSession("anna", "GET", `/api/v1/shift-reports/${shift}`)).json());
    expect(draft.view!.lines.find((line) => line.transactionId === disputed)).toMatchObject({ amountMills: 16_000, disputed: false });
    expect(draft.latest).toMatchObject({ version: 5 });
    // The ledger's feed serves it as the report's newest version.
    const fed = (await readShiftReportsFeed(app, { pageIds: [pageOne], limit: 500 })).reports.filter((one) => one.shiftId === shift).at(-1)!;
    expect(fed).toMatchObject({ version: 5, totalMills: 16_000, madeFor: { kind: "claim", outcome: "taken" } });

    // The owner decides the dispute anew: bella's.
    const again = await asSession("boss", "POST", "/api/v1/sale-disputes/decide", { transactionId: disputed, outcome: "second" });
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().versions).toEqual([{ shiftId: shift, version: 6 }]);
    expect((await newest(shift, disputed)).line).toMatchObject({ amountMills: 0, disputed: false, settled: "owner" });

    // A question the cancelled decision answered is open again.
    const about = await sale(pageOne, 5_000, 85);
    const question = await ask("one", { transactionId: about });
    const answer = (await decide("one", { transactionId: about, kind: "exclude", answers: question })).id;
    expect(await questionOf(question)).toMatchObject({ state: "decided", decision_id: answer });
    expect((await asKey("one", "POST", "/api/v1/agent/sale-decisions/cancel", { decisionId: answer, note: "ошибка", telegramUserId: WORDS.telegramUserId, sourceRef: WORDS.sourceRef })).statusCode).toBe(200);
    expect(await questionOf(question)).toEqual({ state: "owner", decision_id: null, closed_at: null });
  });

  it("keeps a new decision's shares when it replaces another: the reports follow the one that rules (3)", async (context) => {
    if (!testDb) return context.skip();
    const shift = await shiftRow(anna, 150);
    const disputed = await sale(pageOne, 20_000, 95);
    await say(shift, disputed, "мой");
    await submit(shift);
    const first = await decide("one", { transactionId: disputed, kind: "owner", shares: [{ person: "anna", percent: 100 }] });
    expect((await newest(shift, disputed)).line).toMatchObject({ amountMills: 20_000, settled: "owner" });
    // v1 handed in, v2 the take, v3 the first decision.
    const second = await decide("one", { transactionId: disputed, kind: "split", shares: [{ person: "anna", percent: 50 }, { person: "bella", percent: 50 }], supersedes: first.id });
    expect(second.versions).toEqual([{ shiftId: shift, version: 4 }]);
    expect((await newest(shift, disputed)).line).toMatchObject({ amountMills: 10_000, settled: "owner" });
    // The replacement cancelled: nothing rules but the rule — the first decision does not come back.
    const cancelled = await asKey("one", "POST", "/api/v1/agent/sale-decisions/cancel", { decisionId: second.id, note: "ошибка", telegramUserId: WORDS.telegramUserId, sourceRef: WORDS.sourceRef });
    expect(cancelled.json().versions).toEqual([{ shiftId: shift, version: 5 }]);
    expect(await decisionState(first.id)).toBe("superseded");
    expect((await versionOf(shift, 5, disputed)).line).toMatchObject({ amountMills: 0, disputed: true, claimedMills: 20_000 });
    // The claim the first decision closed stands again as well: nothing decides the sale now, anna's word is a take again.
    expect((await claimOf(disputed)).map((claim) => [claim.state, claim.decision_id])).toEqual([["agreed", null]]);
    expect((await newest(shift, disputed)).line).toMatchObject({ amountMills: 20_000, disputed: false, settled: "agreed" });
  });

  it("follows a decision tied to its sale as one made on it: the claim decided, the report given what it gives (3)", async (context) => {
    if (!testDb) return context.skip();
    const shift = await shiftRow(anna, 294);
    const disputed = await sale(pageOne, 17_000, 125);
    await say(shift, disputed, "мой");
    await submit(shift);
    // A take of bella's sale: counted for anna at once.
    expect((await newest(shift, disputed)).line).toMatchObject({ amountMills: 17_000, disputed: false, settled: "agreed" });
    // Carried over from the ledger with words that found no sale: anna's whole. The owner ties it to the sale.
    const carried = Number((await q(
      `insert into sale_owner_decisions (transaction_id, page_id, kind, shares, outcome, decided_at, said_by, source, ledger_decision_id, ledger_ref, needs_link)
       values (null, $1, 'split', $2::jsonb, 'imported', now(), 'владелец', 'ledger', 9101, '{"pageLabel":"mia-1","fanRef":"fan-y"}'::jsonb, true) returning id`,
      [pageOne, JSON.stringify([{ userId: anna, percent: 100 }])],
    )).rows[0].id);
    const tied = await asSession("boss", "POST", `/api/v1/sale-decisions/${carried}/link`, { transactionId: disputed });
    expect(tied.statusCode, tied.body).toBe(200);
    expect(tied.json().linked).toBe(true);
    const after = await newest(shift, disputed);
    expect(after).toMatchObject({ version: 3, made_for: { kind: "decision", decisionId: carried, transactionId: disputed, outcome: "said" } });
    expect(after.line).toMatchObject({ amountMills: 17_000, disputed: false, settled: "owner" });
    expect(await claimOf(disputed)).toEqual([expect.objectContaining({ state: "decided", decision_id: carried })]);
  });

  it("raises the owner's matter when a cancel changes a report of a day the ledger paid (3)", async (context) => {
    if (!testDb) return context.skip();
    const shift = await shiftRow(anna, 174);
    const disputed = await sale(pageOne, 11_000, 100);
    await say(shift, disputed, "мой");
    await submit(shift);
    const decision = await decide("one", { transactionId: disputed, kind: "owner", shares: [{ person: "anna", percent: 100 }] });
    const day = (await q("select to_char(report_date, 'YYYY-MM-DD') as day from shift_handins where shift_id = $1", [shift])).rows[0].day as string;
    // The ledger paid anna's day in full.
    const ledger = await fakeLedger(async () => undefined, (url) => (url.pathname !== "/v1/payouts" ? null : {
      from: day, to: day, accrualFrom: "2026-11-02", generatedAt: new Date().toISOString(),
      people: [{
        slug: "anna", name: "anna", aliases: [], status: "active", days: [{ date: day, model: "mia", amountMicros: 11_000_000, worked: true, source: "hub" }],
        accruedMicros: 11_000_000, paidMicros: 11_000_000, balanceMicros: 0, toPayMicros: 0, oldestUnpaidDate: null, unpaidDays: [],
      }],
      checks: { stale: false, lastSheetsCollectAt: null, lastRebuildAt: null },
    }));
    if (!ledger) return context.skip();
    try {
      const cancelled = await asKey("one", "POST", "/api/v1/agent/sale-decisions/cancel", { decisionId: decision.id, note: "ошибка", telegramUserId: WORDS.telegramUserId, sourceRef: WORDS.sourceRef });
      expect(cancelled.statusCode, cancelled.body).toBe(200);
      // v1 handed in, v2 the take, v3 the decision, v4 the cancel; then anna's word is a take again (v5), of the same day.
      expect(cancelled.json().versions).toEqual([{ shiftId: shift, version: 4 }]);
    } finally {
      await ledger.close();
    }
    expect(await versionOf(shift, 4, disputed)).toMatchObject({ version: 4 });
    expect((await q("select day_paid from shift_handin_versions v join shift_handins h on h.id = v.handin_id where h.shift_id = $1 and v.version = 4", [shift])).rows[0].day_paid).toBe(true);
    const back = await newest(shift, disputed);
    expect(back).toMatchObject({ version: 5, day_paid: true });
    expect((await q("select state, owner_role, money from matters where reason_key = $1", [`shift.report.after_paid:${back.id}`])).rows).toEqual([
      { state: "open", owner_role: "owner", money: true },
    ]);
  });

  it("gives a decided share to its person whichever login their report is under (12)", async (context) => {
    if (!testDb) return context.skip();
    // bella has a second login, and her report under it holds her sale; the claim names the login she works under.
    await createUserAccount(app, { username: "bella-two", role: "chatter" }, { source: "cli" });
    const two = await fixtureUserId(app, "bella-two");
    await setUserPassword(app, { userId: two, password: "bella-two-password-for-tests" }, { source: "cli" });
    await insertPersonLogin(app.db, { personId: Number((await q("select person_id from person_logins where user_id = $1", [bella])).rows[0].person_id), userId: two, linkedByUserId: null });
    await assignUserToPage(app.db, two, pageOne);
    const login = await server!.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "bella-two", password: "bella-two-password-for-tests" } });
    const header = login.headers["set-cookie"];
    cookies["bella-two"] = String(Array.isArray(header) ? header[0] : header).split(";")[0]!;
    const hers = await shiftRow(two, 246);
    const sold = await sale(pageOne, 15_000, 120);
    await say(hers, sold, "мой фан", "bella-two");
    await submit(hers, "bella-two");
    expect((await newest(hers, sold)).line).toMatchObject({ amountMills: 15_000, disputed: false });
    // anna claims it; bella, under her working login, does not agree: the owner's dispute is anna against that login.
    const shift = await shiftRow(anna, 270);
    await say(shift, sold, "мой");
    await submit(shift);
    // One take against one person: her word against each of bella's logins settles together, none is the decider's.
    const taken = (await q("select state, silence_at is not null as by_word from sale_claims where transaction_id = $1", [sold])).rows;
    expect(taken.length).toBeGreaterThan(0);
    expect(taken.every((row: { state: string; by_word: boolean }) => row.state === "agreed" && row.by_word)).toBe(true);
    const claim = Number((await q("select id from sale_claims where transaction_id = $1 and side_user_id = $2", [sold, bella])).rows[0].id);
    const disagreed = await asSession("bella", "POST", `/api/v1/sale-claims/${claim}/answer`, { answer: "disagree", note: "фан мой" });
    expect(disagreed.statusCode, disagreed.body).toBe(200);
    // The owner: bella's. Her report keeps the sale under whichever login it was handed in; anna's counts nothing.
    const decided = await asSession("boss", "POST", "/api/v1/sale-disputes/decide", { transactionId: sold, outcome: "second" });
    expect(decided.statusCode, decided.body).toBe(200);
    expect((await q("select shares from sale_owner_decisions where transaction_id = $1 and state = 'active'", [sold])).rows[0].shares).toEqual([{ userId: bella, percent: 100 }]);
    expect((await newest(hers, sold)).line).toMatchObject({ amountMills: 15_000, disputed: false });
    expect((await newest(shift, sold)).line).toMatchObject({ amountMills: 0, disputed: false, settled: "owner" });
  });

  it("reads a handed-in report on one day everywhere, whatever the shift's day became after (11)", async (context) => {
    if (!testDb) return context.skip();
    // A shift that began at 23:00 and was handed in at 00:50, its day then the 8th; it went on to 01:10 and its day became the 9th.
    const shift = Number((await q(
      `insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages)
       values ($1, 'closed', '2026-11-08T23:00:00+03:00', '2026-11-09T00:50:00+03:00', 110, 40, '2026-11-08', $2::jsonb) returning id`,
      [anna, JSON.stringify([{ pageLabel: "mia-1", activeMinutes: 110, messages: 40, salesFrom: "2026-11-08T20:00:00.000Z" }])],
    )).rows[0].id);
    const added = await asSession("anna", "POST", `/api/v1/shift-reports/${shift}/off-platform`, { amountMills: 20_000, fromWhom: "фан", whatFor: "кастом" });
    expect(added.statusCode, added.body).toBe(200);
    await submit(shift);
    await q("update shifts set ended_at = '2026-11-09T01:10:00+03:00', report_date = '2026-11-09' where id = $1", [shift]);
    const fed = async () => (await readShiftReportsFeed(app, { pageIds: [pageOne], limit: 500 })).reports.filter((one) => one.shiftId === shift).at(-1)!;
    expect((await fed()).reportDate).toBe("2026-11-08");
    // The post and the copy to «Отчётность» name the day the feed names.
    const report = shiftReportResponseSchema.parse((await asSession("anna", "GET", `/api/v1/shift-reports/${shift}`)).json());
    expect(report.posts[0]!.text).toContain("Дата: 08.11.2026");
    expect(report.shift.reportDate).toBe("2026-11-08");
    expect((await readHandinVersionPosts(app, { shiftId: shift, version: 1 }))?.reportDate).toBe("2026-11-08");
    // The owner confirms «мимо площадки»: the ledger is asked about the report's day, and the system's version stays on it.
    const asked: string[] = [];
    const ledger = await fakeLedger(async () => undefined, (url) => {
      asked.push(`${url.searchParams.get("from")}..${url.searchParams.get("to")}`);
      return null;
    });
    if (!ledger) return context.skip();
    try {
      const confirmed = await asSession("boss", "POST", `/api/v1/off-platform/${added.json().line.id}/decide`, { decision: "confirm", pageLabel: "mia-1" });
      expect(confirmed.statusCode, confirmed.body).toBe(200);
      expect(asked).toEqual(["2026-11-08..2026-11-08"]);
      expect(await fed()).toMatchObject({ version: 2, reportDate: "2026-11-08" });
      // anna hands in again: the ledger is asked about the day the report is on; the new version takes the shift's day now.
      asked.length = 0;
      await submit(shift);
      expect(asked).toEqual(["2026-11-08..2026-11-08"]);
    } finally {
      await ledger.close();
    }
    expect(await fed()).toMatchObject({ version: 3, reportDate: "2026-11-09" });
    expect((await readHandinVersionPosts(app, { shiftId: shift, version: 3 }))?.reportDate).toBe("2026-11-09");
    expect((await readHandinVersionPosts(app, { shiftId: shift, version: 1 }))?.reportDate).toBe("2026-11-08");
  });

  it("names the page of a «Рядом» line the shift did not hold among the version's pages, not among the post's accounts (8)", async (context) => {
    if (!testDb) return context.skip();
    // anna's schedule puts her on mia-2 as well for the hours of a shift that held mia-1 alone; mia-2 had a sale then.
    const startedAt = Date.now() - 60 * HOUR_MS;
    const minute = Math.floor(((startedAt + 3 * HOUR_MS) % (24 * HOUR_MS)) / 60_000);
    const from = (minute - 60 + 1440) % 1440;
    await insertPersonScheduleSlot(app.db, {
      personId: Number((await q("select person_id from person_logins where user_id = $1", [anna])).rows[0].person_id),
      pageId: pageTwo, startMinute: from, endMinute: (from + 480) % 1440, weekdays: null, validFrom: null, createdByUserId: null,
    });
    const shift = await shiftRow(anna, 60);
    const near = await sale(pageTwo, 4_000, 58 * 60);
    // Give `near` a visible non-nobody home (pot) so H8 shows it in «Рядом» on mia-2 while nobody's sales stay hidden.
    await q(
      `insert into sale_owner_decisions (transaction_id, page_id, kind, shares, pot, outcome, source, state, decided_at)
       values ($1, $2, 'pot', '[]'::jsonb, 'fixture-pot', 'first', 'dispute', 'active', now())`,
      [near, pageTwo],
    );
    await submit(shift);
    expect((await newest(shift, near)).line).toMatchObject({ group: "near", pageLabel: "mia-2", amountMills: 0 });
    // Every line's page is one of the version's pages, with nothing where nothing is counted: the ledger's own check.
    const fed = (await readShiftReportsFeed(app, { pageIds: [pageOne, pageTwo], limit: 500 })).reports.filter((one) => one.shiftId === shift).at(-1)!;
    expect(fed.lines.map((line) => line.pageLabel)).toEqual(["mia-2"]);
    expect(fed.pages).toEqual([{ pageLabel: "mia-1", amountMills: 0 }, { pageLabel: "mia-2", amountMills: 0 }]);
    expect(fed.totalMills).toBe(0);
    // The post lists the person's accounts as before.
    const report = shiftReportResponseSchema.parse((await asSession("anna", "GET", `/api/v1/shift-reports/${shift}`)).json());
    expect(report.posts[0]!.text).toContain("mia-1 - $0.00");
    expect(report.posts[0]!.text).not.toContain("mia-2");
  });
});
