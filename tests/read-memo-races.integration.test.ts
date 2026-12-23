import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "../packages/db/node_modules/drizzle-orm/index.js";

import type { TeamShiftReportsResponse, TeamShiftSalesResponse } from "@agency_hub_core/contracts";
import {
  assignUserToPage, createFanslyPage, createModel, ensureHandin, insertHandinVersion, insertPersonLogin, insertPersonRow, readErasureStamp,
  readLiveFingerprint, setConfigOverride, type Database, type HandinVersionLine,
} from "@agency_hub_core/db";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { moscowDayOf } from "../apps/runtime/src/services/chatter-shifts.ts";
import { loadEffectiveConfigField } from "../apps/runtime/src/services/effective-config.ts";
import { computeHomesNow, moscowDayStart } from "../apps/runtime/src/services/homes-now.ts";
import { ReadMemo, attachMemo, memoOf, remembered, type MemoKeep } from "../apps/runtime/src/services/read-memo.ts";
import { refreshSaleHomesForDay } from "../apps/runtime/src/services/sale-homes.ts";
import { readScreenHomes } from "../apps/runtime/src/services/sale-rule-screens.ts";
import { passed, runWorkboardCompare } from "../apps/runtime/src/services/workboard-compare/index.ts";
import { LIVE_TICK_MS, WorkboardLive, dropsBetween, type LiveViewer } from "../apps/runtime/src/services/workboard-live.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// The api's memory against a database that changes under it: a write while an answer is computed, an erasure opened by
// another process, a sale and a sender who came online. And the two short answers of the team's reads, whose memory is
// shared by every reader: the same numbers as the whole ones, and nothing of a team the reader is not in.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NAMES = ["olga", "lena", "anna", "boris", "cora"] as const;
type Name = (typeof NAMES)[number];

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
const cookies = {} as Record<Name, string>;
const ids = {} as Record<Name, number>;
const pages = { alfa: 0, bravo: 0 };
const started = Date.now();
let sends = 9_800_000_000;

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);

/** The memory as the api makes it (bootstrap.ts): the live switch and the erasures, read from this database. */
function apiMemory(db: Database): ReadMemo {
  const memo = new ReadMemo({
    readGuard: async () => {
      const [enabled, erasure] = await Promise.all([loadEffectiveConfigField(db, app.config, "workboardMemo"), readErasureStamp(db)]);
      return { enabled: enabled === true, ...erasure };
    },
  });
  attachMemo(db, memo);
  return memo;
}

/** Minutes at the keyboard and a message every four of them, to a fan who buys nothing: a shift. */
async function work(userId: number, pageId: number, from: number, to: number) {
  const span = [new Date(from), new Date(to)];
  await q(`insert into chatter_activity_minutes (user_id, page_id, minute, input)
    select $1, $2, minute, true from generate_series(date_trunc('minute', $3::timestamptz), date_trunc('minute', $4::timestamptz), interval '1 minute') minute`, [userId, pageId, ...span]);
  await q(`insert into client_send_attributions (platform, page_id, platform_message_id, conversation_ref, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
    select 'fansly', $1, ($2::bigint + n)::text, '8800000099', '7700000099', $3, 'fansly-extension', false, false, $4::timestamptz + interval '4 minutes' * n, 'hand'
    from generate_series(0, 200) n where $4::timestamptz + interval '4 minutes' * n < $5::timestamptz`, [pageId, sends += 1_000, userId, ...span]);
  await q(`insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain, media_metadata, message_type)
    select $1, 'fansly', '8800000099', platform_message_id, 'model', true, observed_at, 'hello there friend', '[]'::jsonb, 1
    from client_send_attributions where page_id = $1 and user_id = $2 and observed_at >= $3 and observed_at < $4 and not priced`, [pageId, userId, ...span]);
}

async function sell(pageId: number, at: number, mills = 5_000, ppv?: { offer: string }): Promise<number> {
  const fan = Number((await q("insert into fans (platform, platform_user_id, username) values ('fansly', $1, $1) returning id", [String(sends += 1)])).rows[0].id);
  return Number((await q(`insert into transactions (platform_account_id, fan_id, transaction_id, correlation_id, raw_type, canonical_type, transaction_state, raw_status,
      gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, occurred_at, source)
    values ($1, $2, $3, $4, $5::text, $5::text::transaction_type, 'posted', 'posted', $6, $6, $6, $7, 'fansly:rest') returning id`,
  [pageId, fan, randomUUID(), ppv?.offer ?? null, ppv === undefined ? "tip" : "message_purchase", mills, new Date(at)])).rows[0].id);
}

const line = (transactionId: number, pageLabel: string, amountMills: number, at: Date): HandinVersionLine => ({
  transactionId, offPlatformId: null, group: "mine", pageLabel, kind: "message_purchase", occurredAt: at.toISOString(), netMills: amountMills,
  rule: { home: "shift", reason: "ppv_sender", shareMills: amountMills, toUserId: null, senderUserId: null },
  alreadyIn: null, statement: null, shareWithUserId: null, note: null, amountMills, added: false, disputed: false,
});

async function get<T>(who: Name, url: string): Promise<T> {
  const response = await server!.inject({ method: "GET", url, headers: { cookie: cookies[who] } });
  expect(response.statusCode, `${who} ${url}: ${response.body}`).toBe(200);
  return response.json<T>();
}

/** Workboard's ticker over the real fingerprint, by a clock of the test's own. */
function ticker(memo: ReadMemo) {
  const clock = { at: Date.now() };
  const live = new WorkboardLive({ read: () => readLiveFingerprint(app.db as Database), memo, build: "test", now: () => clock.at });
  // The test ticks; a stored answer starts no timer.
  memo.onStore = undefined;
  const viewer: LiveViewer = { test: false, userId: 0, owner: true, pages: null, customsPages: null, reportUsers: new Set(), ledPages: new Set() };
  return {
    tick: async () => {
      clock.at += LIVE_TICK_MS;
      await live.ask({ viewer, session: "test", since: undefined, waitMs: 0 });
    },
    stop: () => live.drain(),
  };
}

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
  if (!testDb) return;
  app = createTestAppContext(testDb);
  const db = app.db as Database;
  for (const name of NAMES) {
    const role = name === "olga" ? "owner" : name === "lena" ? "team_lead" : "chatter";
    const password = `${name}-password-for-tests`;
    await createUserAccount(app, { username: name, role, ...(role === "chatter" ? {} : { password }) }, { source: "cli" });
    ids[name] = await fixtureUserId(app, name);
    if (role === "chatter") await setUserPassword(app, { userId: ids[name], password }, { source: "cli" });
  }
  const alfa = await createModel(db, { slug: "alfa", name: "Alfa" });
  const bravo = await createModel(db, { slug: "bravo", name: "Bravo" });
  pages.alfa = (await createFanslyPage(db, { modelId: alfa.id, label: "alfa-1" })).id;
  pages.bravo = (await createFanslyPage(db, { modelId: bravo.id, label: "bravo-1" })).id;
  for (const [name, own] of [["lena", []], ["anna", [pages.alfa]], ["boris", [pages.bravo]], ["cora", [pages.alfa, pages.bravo]]] as const) {
    const person = await insertPersonRow(db, {
      code: name, displayName: name, kind: "human", role: "chatter", state: "working", leftOn: null, telegramUserId: null,
      telegramHandle: null, reportTag: null, onboarding: [], note: null, importNotes: [], origin: "owner", createdByUserId: null,
    });
    await insertPersonLogin(db, { personId: person.id, userId: ids[name], linkedByUserId: null });
    for (const [position, page] of own.entries()) {
      await assignUserToPage(db, ids[name], page);
      await db.execute(sql`insert into person_working_pages (person_id, page_id, position) values (${person.id}, ${page}, ${position})`);
    }
    if (name === "lena") await db.execute(sql`insert into team_roles (person_id, model_id, kind) values (${person.id}, ${alfa.id}, 'lead')`);
  }

  // Three days ago: a shift of each team, and one of Cora's that held a page of each, handed in: $40 and $60.
  const day = moscowDayStart(moscowDayOf(started - 3 * DAY));
  await work(ids.anna, pages.alfa, day + 6 * HOUR, day + 10 * HOUR);
  await work(ids.boris, pages.bravo, day + 6 * HOUR, day + 10 * HOUR);
  await work(ids.cora, pages.alfa, day + 12 * HOUR, day + 15 * HOUR);
  await work(ids.cora, pages.bravo, day + 15 * HOUR, day + 18 * HOUR);
  await sell(pages.alfa, day + 8 * HOUR, 40_000);
  await sell(pages.bravo, day + 8 * HOUR, 60_000);
  const [from, to] = [new Date(day + 12 * HOUR), new Date(day + 18 * HOUR)];
  const reportDate = moscowDayOf(day);
  const shift = Number((await q(`insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages, pauses)
    values ($1, 'closed', $2, $3, 360, 90, $4::date, $5::jsonb, '[]'::jsonb) returning id`, [ids.cora, from, to, reportDate,
    JSON.stringify(["alfa-1", "bravo-1"].map((pageLabel) => ({ pageLabel, activeMinutes: 180, messages: 45, salesFrom: from.toISOString() })))])).rows[0].id);
  await insertHandinVersion(db, {
    handin: await ensureHandin(db, { shiftId: shift, userId: ids.cora, personId: null, reportDate }),
    door: "workboard", actorUserId: ids.cora, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null, totalMills: 100_000,
    pages: [{ pageLabel: "alfa-1", amountMills: 40_000 }, { pageLabel: "bravo-1", amountMills: 60_000 }],
    lines: [line(9001, "alfa-1", 40_000, from), line(9002, "bravo-1", 60_000, from)],
    offPlatform: [], comment: "", modelComments: {}, dayPaid: null, ruleVersion: "test", reportDate, at: new Date(to.getTime() + 10 * MINUTE),
  });
  await setConfigOverride(db, { key: "workboardMemo", value: true, userId: null, note: "test", groupId: randomUUID() });

  app = { ...app, memo: apiMemory(db) };
  server = await buildApiServer(app);
  await server.ready();
  for (const name of NAMES) {
    const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: name, password: `${name}-password-for-tests` } });
    expect(login.statusCode, login.body).toBe(200);
    cookies[name] = String([login.headers["set-cookie"]].flat()[0]).split(";")[0]!;
  }
}, 300_000);

afterAll(async () => {
  await server?.close();
  await testDb?.stop();
});

describe("the team's short answers, with the memory on", () => {
  it("`only=totals` has the whole answer's totals, each reader's own", async (context) => {
    if (!server) return context.skip();
    const URL = "/api/v1/team/shift-reports?days=7";
    const reported = {} as Record<Name, number>;
    // Twice: the second time every answer may come from the memory the others filled.
    for (const round of [1, 2]) {
      for (const who of NAMES) {
        const whole = await get<TeamShiftReportsResponse>(who, URL);
        const short = await get<TeamShiftReportsResponse>(who, `${URL}&only=totals`);
        expect(short.reports, `${who}, ${round}`).toEqual([]);
        expect(short.totals, `${who}, ${round}`).toEqual(whole.totals);
        expect(short.people, `${who}, ${round}`).toEqual(whole.people);
        expect(whole.reports.length, `${who}, ${round}`).toBeGreaterThan(0);
        reported[who] = short.totals.reportedMills;
      }
    }
    expect(reported).toEqual({ olga: 100_000, lena: 40_000, anna: 40_000, boris: 60_000, cora: 100_000 });
  });

  it("`with=numbers` gives a team its own shifts' numbers and nothing of another team", async (context) => {
    if (!server) return context.skip();
    const URL = "/api/v1/team/shift-sales?days=7";
    for (const round of [1, 2]) {
      for (const [who, foreign, colleague] of [["olga", null, null], ["anna", "bravo-1", ids.boris], ["lena", "bravo-1", ids.boris], ["boris", "alfa-1", ids.anna]] as const) {
        const answer = await get<TeamShiftSalesResponse>(who, `${URL}&with=numbers`);
        expect(answer.shifts.length, `${who}, ${round}`).toBeGreaterThan(0);
        expect(answer.shifts.every((shift) => shift.quality !== undefined), `${who}, ${round}`).toBe(true);
        // Cora's shift held a page of each team: a team reads its own page's messages of it.
        expect(answer.shifts.find((shift) => shift.userId === ids.cora)?.quality, `${who}, ${round}`)
          .toMatchObject({ status: "live", value: { messages: who === "olga" ? 90 : 45 } });
        if (foreign !== null) {
          expect(JSON.stringify(answer), `${who}, ${round}`).not.toContain(foreign);
          expect(answer.shifts.some((shift) => shift.userId === colleague), `${who}, ${round}`).toBe(false);
        }
        // The money and the shifts are the plain answer's.
        const plain = await get<TeamShiftSalesResponse>(who, URL);
        expect(plain.shifts.map((shift) => [shift.userId, shift.startedAt, shift.salesNetMills])).toEqual(answer.shifts.map((shift) => [shift.userId, shift.startedAt, shift.salesNetMills]));
        expect(plain.shifts.every((shift) => shift.quality === undefined)).toBe(true);
      }
    }
    const refused = await server.inject({ method: "GET", url: `${URL}&with=numbers&pageLabel=bravo-1`, headers: { cookie: cookies.anna } });
    expect(refused.statusCode, refused.body).toBe(403);
  });

  it("the comparison finds the homes by days and the shared Pulse the same as computed whole", async (context) => {
    if (!testDb) return context.skip();
    const day = moscowDayOf(started - 3 * DAY);
    await refreshSaleHomesForDay(app.db as Database, day);
    // Three fans who paid, wrote, and were answered three days ago: «Пульс» has whom to list on both pages.
    for (const n of [1, 2, 3]) {
      const ref = `2740${n}`;
      const fan = (await q("insert into fans (platform, platform_user_id, username) values ('fansly', $1, $1) returning id", [ref])).rows[0].id as string;
      for (const page of [pages.alfa, pages.bravo]) {
        const chat = `37${page}${ref}`;
        await q("insert into page_fans (fan_id, platform_account_id, account_probe_at, account_probe_resolved) values ($1, $2, now(), true)", [fan, page]);
        await q(`insert into fan_spend_lifetime (platform_account_id, fan_id, gross_amount_mills, creator_net_amount_mills, last_transaction_at)
          values ($1, $2, $3, $3, now())`, [page, fan, 300_000 * n]);
        await q(`insert into page_dm_threads (platform_account_id, fan_id, platform_conversation_id, partner_platform_user_id, last_message_at, is_visible, history_state)
          values ($1, $2, $3, $4, now() - interval '3 days', true, 'complete')`, [page, fan, chat, ref]);
        await q(`insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain)
          values ($1, 'fansly', $2, $3, 'fan', false, now() - interval '4 days', 'hello there'), ($1, 'fansly', $2, $4, 'model', true, now() - interval '3 days', 'How was your day?')`,
        [page, chat, `48${page}${ref}`, `49${page}${ref}`]);
      }
    }
    const reports = await runWorkboardCompare(app.db as Database, { days: 5, now: new Date(), config: app.config });
    const mine = reports.filter((report) => report.name === "homes" || report.name === "pulse");
    expect(mine.map((report) => report.name).sort()).toEqual(["homes", "pulse"]);
    for (const report of mine) {
      expect(passed(report), JSON.stringify(report)).toBe(true);
      expect(report.rows, report.name).toBeGreaterThan(0);
    }
  });
});

describe("the memory while the database changes", () => {
  const KEEP: MemoKeep = { drops: ["sales"], freshMs: 60_000, serveMs: 60_000 };
  // A moment of the Moscow day «now» is in: the day's sales are made there, the open window begins at its midnight.
  const recent = () => Date.now() - MINUTE;
  const today = () => moscowDayStart(moscowDayOf(recent()));
  const homesOf = (db: Database, sales: Array<{ transactionId: number; occurredAt: Date }>) => readScreenHomes(db, { sales, openFrom: today(), now: new Date(), live: false });
  let db: Database;
  let memo: ReadMemo;

  beforeEach(() => {
    if (!testDb) return;
    db = app.db as Database;
    // The server above keeps its own; the reads below find this one.
    memo = apiMemory(db);
  });

  it("never keeps an answer an own write overtook, and is not there inside a transaction", async (context) => {
    if (!testDb || !server) return context.skip();
    // The server's memory: its own write drops it before the write's answer leaves.
    memo = app.memo!;
    attachMemo(db, memo);
    const at = recent();
    await sell(pages.alfa, at);
    const window = { from: new Date(today()), to: new Date(at + 1) };
    const compute = async () => (await computeHomesNow(db, { ...window, now: new Date() })).homes.size;
    let overtaken = 0;
    const stale = await remembered({ db, memo }, "race|homes", KEEP, async () => {
      const read = await compute();
      // Read already, and not answered yet: somebody writes through the api.
      await sell(pages.alfa, at);
      const write = await server!.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "anna", password: "anna-password-for-tests" } });
      expect(write.statusCode, write.body).toBe(200);
      overtaken += 1;
      return read;
    });
    expect(overtaken).toBe(1);
    const next = await remembered({ db, memo }, "race|homes", KEEP, compute);
    expect(next).toBe(stale + 1);
    // Kept now, and given.
    expect(await remembered({ db, memo }, "race|homes", KEEP, () => Promise.reject(new Error("computed")))).toBe(next);

    // A transaction sees its own sale, is given nothing kept and keeps nothing.
    const kept = memo.size;
    await db.transaction(async (raw) => {
      const tx = raw as unknown as Database;
      attachMemo(tx, memo);
      expect(memoOf({ db: tx })).toBeUndefined();
      expect(await remembered({ db: tx, memo }, "race|homes", KEEP, async () => -1)).toBe(-1);
      const own = await tx.execute<{ id: string }>(sql`insert into transactions (platform_account_id, transaction_id, raw_type, canonical_type,
          transaction_state, raw_status, gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, occurred_at, source)
        values (${pages.alfa}, ${randomUUID()}, 'tip', 'tip'::transaction_type, 'posted', 'posted', 5000, 5000, 4000, ${new Date(at).toISOString()}::timestamptz, 'fansly:rest') returning id`);
      const id = Number(own.rows[0]!.id);
      expect((await homesOf(tx, [{ transactionId: id, occurredAt: new Date(at) }])).has(id)).toBe(true);
    });
    expect(memo.size).toBe(kept);
  });

  it("is closed while an erasure is open, whoever opened it, and empty once it is resolved", async (context) => {
    if (!testDb) return context.skip();
    const at = recent();
    const sale = { transactionId: await sell(pages.alfa, at), occurredAt: new Date(at) };
    let computed = 0;
    const read = () => remembered({ db, memo }, "erased|x", KEEP, async () => (computed += 1));
    expect([await read(), await read()]).toEqual([1, 1]);
    expect((await homesOf(db, [sale])).size).toBe(1);
    expect(memo.size).toBe(2);
    // Another process (the CLI) opens an erasure: no tick, no write of the api.
    const erasure = Number((await q(`insert into erasure_log (scope_type, scope_ref, initiated_by, dry_run, plan, started_at)
      values ('page', 'page:x', $1, false, '{}'::jsonb, now()) returning id`, [ids.olga])).rows[0].id);
    expect([await read(), await read()]).toEqual([2, 3]);
    expect((await homesOf(db, [sale])).size).toBe(1);
    expect(memo.size).toBe(0);
    await q("update erasure_log set completed_at = now(), resolution_kind = 'completed', resolved_at = now() where id = $1", [erasure]);
    // What was computed before or during it is never given again.
    expect([await read(), await read()]).toEqual([4, 4]);
    // One opened while an answer is computed: the answer is not kept.
    memo.clearAll();
    await remembered({ db, memo }, "erased|y", KEEP, async () => {
      await q(`insert into erasure_log (scope_type, scope_ref, initiated_by, dry_run, plan, started_at, completed_at, resolution_kind, resolved_at)
        values ('page', 'page:y', $1, false, '{}'::jsonb, now(), now(), 'completed', now())`, [ids.olga]);
      return 1;
    });
    expect(memo.size).toBe(0);
    // A rehearsal erases nothing and closes nothing.
    await read();
    await q("insert into erasure_log (scope_type, scope_ref, initiated_by, dry_run, plan, started_at) values ('page', 'page:z', $1, true, '{}'::jsonb, now())", [ids.olga]);
    expect((await memo.guard()).open).toBe(0);
  });

  it("drops the homes when a sale comes, and a waiting PPV's when its sender comes online", async (context) => {
    if (!testDb) return context.skip();
    const live = ticker(memo);
    // Yesterday Boris's PPV sold: he was not at work then, and has not been since. The PPV waits for his next shift.
    const at = started - 30 * HOUR;
    const ppv = { transactionId: await sell(pages.bravo, at, 20_000, { offer: "race-offer" }), occurredAt: new Date(at) };
    const sent = new Date(at - 10 * MINUTE);
    const fan = (await q("select f.platform_user_id as ref from transactions t join fans f on f.id = t.fan_id where t.id = $1", [ppv.transactionId])).rows[0].ref as string;
    await q(`insert into message_media_offers (page_id, platform, message_ref, offer_ordinal, media_offer_ref, fan_platform_user_id, message_created_at,
        first_observed_at, last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq)
      values ($1, 'fansly', '777199', 0, 'race-offer', $2, $3, now(), now(), $4, 1, 1, 1)`, [pages.bravo, fan, sent, "a".repeat(64)]);
    await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at)
      values ('fansly', $1, '777199', $2, $3, 'fansly-extension', true, true, $4)`, [pages.bravo, fan, ids.boris, sent]);
    await q(`insert into sale_homes (transaction_id, page_id, occurred_at, net_mills, home, reason, waits_until, shares, rule_version, computed_at)
      values ($1, $2, $3, 20000, 'waiting', 'ppv_sender_waiting', $4, '[]'::jsonb, 'test', now())`, [ppv.transactionId, pages.bravo, new Date(at), new Date(at + 7 * DAY)]);
    const tip = recent();
    const first = { transactionId: await sell(pages.alfa, tip), occurredAt: new Date(tip) };
    const kept = vi.spyOn(memo, "set");
    /** How many computations of today's homes one read of them took (each is kept). */
    const computedForToday = async () => {
      const count = () => kept.mock.calls.filter(([key]) => key === `homes|${moscowDayOf(tip)}|open`).length;
      const before = count();
      expect((await homesOf(db, [first])).has(first.transactionId)).toBe(true);
      return count() - before;
    };
    const homeOfPpv = async () => (await homesOf(db, [ppv])).get(ppv.transactionId);

    await live.tick();
    expect(await homeOfPpv()).toMatchObject({ kind: "waiting" });
    expect([await computedForToday(), await computedForToday()]).toEqual([1, 0]);

    // A sale of the worker's: today's kept day does not know it until the tick, and is made anew after it.
    await sell(pages.alfa, tip);
    expect(await computedForToday()).toBe(0);
    await live.tick();
    expect(await computedForToday()).toBe(1);
    expect(await homeOfPpv()).toMatchObject({ kind: "waiting" });

    // Boris comes to work: no sale, no report, nobody's card changed. His shift takes the PPV long before its week ends.
    const before = await readLiveFingerprint(db);
    await work(ids.boris, pages.bravo, Date.now() - 3 * HOUR, Date.now());
    const { drops } = dropsBetween(before, await readLiveFingerprint(db));
    expect(drops.has("arrivals")).toBe(true);
    for (const drop of ["sales", "report", "people"] as const) expect(drops.has(drop), drop).toBe(false);
    expect(await homeOfPpv()).toMatchObject({ kind: "waiting" });
    await live.tick();
    const home = await homeOfPpv();
    expect(home).toMatchObject({ kind: "shift", shares: [expect.objectContaining({ userId: ids.boris, mills: 20_000 })] });
    live.stop();
  });
});
