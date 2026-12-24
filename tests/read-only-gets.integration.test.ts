import type { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { customOrderCode, shiftReportCurrentResponseSchema, shiftReportResponseSchema } from "@agency_hub_core/contracts";
import type * as DbModule from "@agency_hub_core/db";
import {
  applyTrafficBindingsChange,
  assignUserToPage,
  createDb,
  createFanslyPage,
  createModel,
  createOnlyFansPage,
  createPool,
  insertSaleClaim,
  storeSourceAnalyses,
  type Database,
} from "@agency_hub_core/db";
import { moscowDayOfMs } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { AGENT_KEY_TOKEN_PREFIX, createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { recordCustomOrder } from "../apps/runtime/src/services/custom-orders/index.ts";
import { refreshSaleHomes } from "../apps/runtime/src/services/sale-homes.ts";
import { readShiftReport, type HandinPersonActor } from "../apps/runtime/src/services/shift-handins.ts";
import { handInShiftReport } from "../apps/runtime/src/services/shift-report-board.ts";
import { startReportDeadlines } from "../apps/runtime/src/workboard/deadlines.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { listenOnLoopback } from "./helpers/network.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { insertReviewerAgentKey } from "./helpers/shift-report-hand-in.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";
import { RowsBench, settledByHand } from "./helpers/workboard-rows.ts";

// A read of Workboard writes nothing: every GET the screens are drawn from answers on connections that refuse a write
// (`default_transaction_read_only`), a report in «Проверка» with Gengar's 10 minutes long up and the person's signature
// on it among them. Only the "last seen" mark of the session and of the device token goes over an ordinary connection,
// as it is the sign-in's and not the read's. What is due on the report is the deadlines' loop's, and it needs no read.
//
// anna works mia-1 from 30 to 25 hours ago, bella from 20 to 18, cora from 16 to 11 (a sale of those hours is hers).

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

/** Where the two "last seen" marks are written whatever the caller's connection; null — over the caller's own. */
const marks = vi.hoisted((): { db: Database | null } => ({ db: null }));
vi.mock("@agency_hub_core/db", async (importOriginal) => {
  const original = await importOriginal<typeof DbModule>();
  return {
    ...original,
    touchAuthSession: (...[db, id, input]: Parameters<typeof original.touchAuthSession>) => original.touchAuthSession(marks.db ?? db, id, input),
    updateDeviceTokenUse: (...[db, id, input]: Parameters<typeof original.updateDeviceTokenUse>) => original.updateDeviceTokenUse(marks.db ?? db, id, input),
  };
});

const HOUR_MS = 3_600_000;
const NET = 100_000;
const WEEK = { from: moscowDayOfMs(Date.now() - 6 * 24 * HOUR_MS), to: moscowDayOfMs(Date.now()) };

type Reader = "boss" | "anna" | "extension";
interface Read {
  /** The operation: its address comes from the server's own table, so a renamed or dropped one fails here. */
  op: string;
  as: readonly Reader[];
  params?: () => Record<string, string | number>;
  query?: Record<string, string>;
}

const EVERYONE = ["anna", "boss"] as const;
const OWNER = ["boss"] as const;
const WITH_EXTENSION = ["anna", "boss", "extension"] as const;
const made = { shift: 0, handin: 0, take: 0, order: "", pot: 0, binding: 0 };

/** What Workboard's screens are drawn from, by screen. */
const READS: readonly Read[] = [
  // The frame.
  { op: "me", as: WITH_EXTENSION },
  { op: "workboardNav", as: EVERYONE },
  { op: "accountStart", as: EVERYONE },
  { op: "pages", as: WITH_EXTENSION },
  { op: "teamPeople", as: EVERYONE },
  { op: "teamRoles", as: EVERYONE },
  { op: "teamNewcomers", as: OWNER },
  // «Сегодня» and «Мои смены».
  { op: "workboardToday", as: EVERYONE },
  { op: "accountShiftJournal", as: EVERYONE },
  { op: "accountShiftNumbers", as: EVERYONE },
  { op: "accountShiftLive", as: EVERYONE },
  { op: "accountCurrentShift", as: EVERYONE },
  { op: "accountPots", as: EVERYONE, query: WEEK },
  { op: "shiftReportNotes", as: EVERYONE },
  // Shifts and the team.
  { op: "teamShiftSales", as: EVERYONE },
  { op: "teamChatterNumbers", as: EVERYONE },
  { op: "teamShiftReports", as: EVERYONE },
  { op: "teamSwaps", as: EVERYONE },
  { op: "teamShifts", as: EVERYONE },
  { op: "teamPeopleSummary", as: EVERYONE, query: WEEK },
  // The report.
  { op: "shiftReport", as: WITH_EXTENSION, params: () => ({ shiftId: made.shift }) },
  { op: "shiftReportCurrent", as: WITH_EXTENSION },
  { op: "shiftReportsList", as: WITH_EXTENSION, query: WEEK },
  // «Ждут вас».
  { op: "mattersList", as: EVERYONE },
  { op: "mattersWaiting", as: EVERYONE },
  { op: "teamQuestions", as: EVERYONE },
  { op: "reversalDeductionsQueue", as: OWNER },
  { op: "clientSendCustodyList", as: OWNER },
  { op: "offPlatformPending", as: OWNER },
  { op: "saleNobody", as: OWNER },
  { op: "saleDecisionsUnlinked", as: OWNER },
  { op: "teamLedgerQuestions", as: OWNER },
  // Customs and pots.
  { op: "customOrdersBoard", as: EVERYONE },
  { op: "customOrder", as: EVERYONE, params: () => ({ code: made.order }) },
  { op: "customOrdersDone", as: EVERYONE },
  { op: "customFindingsList", as: EVERYONE },
  { op: "potsList", as: OWNER },
  { op: "potDetail", as: OWNER, params: () => ({ potId: made.pot }) },
  // «Реактивации».
  { op: "fanPulsePages", as: EVERYONE },
  { op: "fanPulseList", as: OWNER, params: () => ({ pageLabel: "mia-1" }) },
  { op: "fanPulsePreviews", as: OWNER, params: () => ({ pageLabel: "mia-1" }), query: { members: "1" } },
  { op: "fanSources", as: EVERYONE },
  { op: "fanSourceList", as: OWNER, params: () => ({ binding: made.binding }) },
  // The ledger's money.
  { op: "teamLedgerPayouts", as: OWNER, query: WEEK },
  { op: "teamLedgerReports", as: OWNER, query: WEEK },
  { op: "accountPay", as: EVERYONE, query: WEEK },
];

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
/** The same api over connections that refuse a write, with a ledger that knows of nothing. */
let readOnlyPool: ReturnType<typeof createPool> | null = null;
let readOnlyServer: Awaited<ReturnType<typeof buildApiServer>> | null = null;
let ledger: Server | null = null;
const sessions: Record<Reader, Record<string, string>> = { boss: {}, anna: {}, extension: {} };
const users: Record<string, number> = {};
let page = 0;
let refs = 0;
/** The writes Postgres refused, whoever swallowed the error: the address that tried and the refusal. */
const refused: string[] = [];
let asking = "";

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);
const actorOf = (who: string): HandinPersonActor => ({ kind: "person", userId: users[who]!, role: "chatter", pageIds: [page], door: "workboard" });

/** A tip to mia-1 of $100.000 net, `hoursAgo` before now. */
async function sale(hoursAgo: number): Promise<number> {
  refs += 1;
  const inserted = await q(
    `insert into transactions (platform_account_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
       gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, platform_fee_mills, occurred_at, source, currency)
     values ($1, $2, 'tip', 'tip', 'posted', 'ok', $3, $3, $4, 4000, $5::timestamptz, 'fansly:rest', 'USD') returning id`,
    [page, `tx-read-only-${refs}`, NET + 4_000, NET, new Date(Date.now() - hoursAgo * HOUR_MS).toISOString()],
  );
  const now = new Date();
  await refreshSaleHomes(app.db, { from: new Date(now.getTime() - 48 * HOUR_MS), to: now, now });
  return Number(inserted.rows[0].id);
}

/** A half-hour shift with one sale, handed in and signed 11 minutes ago: Gengar said nothing, and nobody has looked since. */
async function overdueReport(who: string, hoursAgo: number): Promise<{ shiftId: number; handinId: number; totalMills: number }> {
  await sale(hoursAgo - 0.2);
  const startedAt = new Date(Date.now() - hoursAgo * HOUR_MS);
  const shiftId = Number((await q(
    `insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages)
     values ($1, 'closed', $2::timestamptz, $3::timestamptz, 30, 10, $4::date, $5::jsonb) returning id`,
    [users[who], startedAt.toISOString(), new Date(startedAt.getTime() + HOUR_MS / 2).toISOString(), moscowDayOfMs(startedAt.getTime()),
      JSON.stringify([{ pageLabel: "mia-1", activeMinutes: 30, messages: 10, salesFrom: startedAt.toISOString() }])],
  )).rows[0].id);
  const { totals } = (await readShiftReport(app, actorOf(who), shiftId)).board!;
  expect(totals.count).toBeGreaterThan(0);
  const handed = await handInShiftReport(app, actorOf(who), { shiftId, seenTotalMills: totals.nowMills, seenCount: totals.count }, new Date(Date.now() - 11 * 60_000));
  expect(handed.board).toMatchObject({ phase: "checking", candidate: { signed: true } });
  return { shiftId, handinId: Number((await q("select id from shift_handins where shift_id = $1", [shiftId])).rows[0].id), totalMills: totals.nowMills };
}

/** The report's phase, its newest candidate and its versions, as they stand. */
async function stored(handinId: number) {
  const { phase } = (await q("select phase from shift_handins where id = $1", [handinId])).rows[0] as { phase: string };
  const candidate = (await q("select signed_at, confirmed_version from shift_handin_candidates where handin_id = $1 order by number desc limit 1", [handinId])).rows[0] as
    { signed_at: Date | null; confirmed_version: number | null };
  const versions = (await q("select version, total_mills from shift_handin_versions where handin_id = $1 order by version", [handinId])).rows as Array<{ version: number; total_mills: string }>;
  return { phase, signed: candidate.signed_at !== null, confirmedVersion: candidate.confirmed_version, versions: versions.map((one) => Number(one.total_mills)) };
}

const takeState = async () => String((await q("select state from sale_claims where id = $1", [made.take])).rows[0].state);

/** The ledger with nobody and nothing in it. */
function ledgerAnswer(url: URL): unknown {
  const window = { from: url.searchParams.get("from") ?? "", to: url.searchParams.get("to") ?? "" };
  switch (url.pathname) {
    case "/v1/payouts": return { ...window, accrualFrom: "2026-09-01", generatedAt: new Date().toISOString(), people: null, checks: { stale: false, lastSheetsCollectAt: null, lastRebuildAt: null } };
    case "/v1/payouts/person": return {
      person: url.searchParams.get("person"), name: "", ...window, accrualFrom: "2026-09-01", factsFrom: "", reportsFrom: "", generatedAt: new Date().toISOString(),
      accruedMicros: 0, paidMicros: 0, balanceMicros: 0, oldestUnpaidDate: null, lastPayout: null, days: null, adjustments: null, payouts: null,
      checks: { stale: false, lastRebuildAt: null },
    };
    case "/v1/reports": return { ...window, reports: null };
    case "/v1/report-days": return { ...window, days: null };
    case "/v1/report-posts": return { ...window, posts: null };
    case "/v1/questions": return { questions: null };
    default: return undefined;
  }
}

/** A reviewed OnlyFans link with one fan on it: a source of «Реактивации». */
async function reviewedSource(modelId: number): Promise<number> {
  const label = "mia-of";
  const pageId = (await createOnlyFansPage(app.db, { modelId, label }))!.id;
  await applyTrafficBindingsChange(app.db, {
    contractors: [{ key: "contractor-a", title: "A" }], channels: [{ key: "mia.channel-a", title: "A" }], terms: [],
    bindings: [{ pageLabel: label, linkKind: "trial", linkId: "11670001", channelKey: "mia.channel-a", validFromBasis: "confirmed", validFrom: new Date(Date.now() - 24 * HOUR_MS), validTo: null }],
  }, { write: true, actor: "test", command: "import" });
  const { member, binding } = (await q(
    `with fan as (insert into fans (platform, platform_user_id) values ('onlyfans', $2) returning id),
       pf as (insert into page_fans (fan_id, platform_account_id) select id, $1 from fan returning fan_id),
       walk as (insert into page_link_fan_walks (platform_account_id, link_kind, platform_link_id, list_kind,
         request_seq, started_at, finished_at, last_offset, last_page_items, evidential, first_raw_payload_id, last_raw_payload_id)
         values ($1, 'trial', $2, 'subscribers', 1, now(), now(), 0, 1, true, 1, 1) returning id),
       member as (insert into page_link_fans (platform_account_id, link_kind, platform_link_id, fan_id,
         in_subscriber_list, first_seen_at, last_seen_at, last_seen_walk_id, last_seen_active, first_raw_payload_id, last_raw_payload_id)
         select $1, 'trial', $2, pf.fan_id, true, now(), now(), walk.id, true, 1, 1 from pf, walk returning id)
     select m.id::int as member, b.id::int as binding from member m, traffic_link_bindings b where b.platform_link_id = $2`,
    [pageId, "11670001"],
  )).rows[0] as { member: number; binding: number };
  await storeSourceAnalyses(app.db, binding, new Date().toISOString(), [{ id: member, number: 1, version: "historical", analysis: {} }]);
  return binding;
}

describe("Workboard's reads on connections that refuse a write", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "boss", role: "owner", password: "boss-password-for-tests" }, { source: "cli" });
    users.boss = await fixtureUserId(app, "boss");
    const model = (await createModel(app.db, { slug: "mia", name: "Mia" }))!;
    page = (await createFanslyPage(app.db, { modelId: model.id, label: "mia-1" }))!.id;
    for (const name of ["anna", "bella", "cora"]) {
      await createUserAccount(app, { username: name, role: "chatter" }, { source: "cli" });
      users[name] = await fixtureUserId(app, name);
      await setUserPassword(app, { userId: users[name]!, password: `${name}-password-for-tests` }, { source: "cli" });
      await assignUserToPage(app.db, users[name]!, page);
    }
    server = await buildApiServer(app);
    await server.ready();
    for (const user of ["boss", "anna"] as const) {
      const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: user, password: `${user}-password-for-tests` } });
      expect(login.statusCode, login.body).toBe(200);
      const header = login.headers["set-cookie"];
      sessions[user] = { cookie: String(Array.isArray(header) ? header[0] : header).split(";")[0]! };
    }
    const issued = await server.inject({
      method: "POST", url: "/api/v1/auth/device-tokens/password", headers: { "x-client-version": "chat-extension/3.31.0" },
      payload: { username: "anna", password: "anna-password-for-tests", label: "Firefox · macOS · ChatGoose", client: "chat-extension", mode: "active" },
    });
    expect(issued.statusCode, issued.body).toBe(200);
    sessions.extension = { authorization: `Bearer ${(issued.json() as { token: string }).token}`, "x-client-version": "chat-extension/3.31.0" };
    for (const [code, rights] of [["anna", ["submits_shift", "sees_own_pay"]], ["bella", ["submits_shift"]], ["cora", ["submits_shift"]]] as const) {
      const created = await server.inject({
        method: "POST", url: "/api/v1/admin/people", headers: sessions.boss,
        payload: { code, displayName: code, role: "chatter", state: "working", rights, logins: { add: [users[code]] } },
      });
      expect(created.statusCode, created.body).toBe(200);
    }
    await q("update person_rights set granted_at = now() - interval '30 days'");
    // The work: every minute of the hours, a message every three minutes.
    let base = 9_800_000_000;
    for (const [who, from, to] of [["anna", 30, 25], ["bella", 20, 18], ["cora", 16, 11]] as const) {
      await q(
        `insert into chatter_activity_minutes (user_id, page_id, minute, input)
         select $1, $2, minute, true
         from generate_series(date_trunc('minute', now() - make_interval(hours => $3::int)), date_trunc('minute', now() - make_interval(hours => $4::int)), interval '1 minute') minute`,
        [users[who], page, from, to],
      );
      await q(
        `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
         select 'fansly', $1, ($4::bigint + n)::text, '7700000433', $2, 'fansly-extension', false, false, now() - make_interval(hours => $3::int) + interval '3 minutes' * n, 'hand'
         from generate_series(0, ($3::int - $5::int) * 20 - 1) n`,
        [page, users[who], from, base, to],
      );
      base += 1_000;
    }
    // Gengar reviews mia-1 and never answers.
    await insertReviewerAgentKey(testDb.db, { name: "silent-gengar", token: `${AGENT_KEY_TOKEN_PREFIX}read-only-gengar-key`, pageIds: [page], createdBy: users.boss! });
    const report = await overdueReport("anna", 30);
    made.shift = report.shiftId;
    made.handin = report.handinId;
    // A take of bella's sale said in anna's report and still asked (the ledger was away): reads used to settle it.
    made.take = (await insertSaleClaim(app.db, {
      transactionId: await sale(19), pageId: page, kind: "claim", claimantUserId: users.anna!, claimantHandinId: report.handinId, claimantVersion: null, statement: "mine",
      shareWithUserId: null, claimantNote: null, claimedAt: new Date(), sideUserId: users.bella!, sideShiftId: null, state: "asked", origin: "draft",
    }, new Date()))!.id;
    made.order = customOrderCode(await recordCustomOrder(app, {
      pageId: page, fanId: null, buyer: "buyer_b", conversationRef: null, card: { task: "Ролик" }, deadlineOn: null, acceptedByUserId: users.anna!, origin: "workboard", actor: { door: "system" },
    }));
    const pot = await server.inject({
      method: "POST", url: "/api/v1/pots", headers: sessions.boss,
      payload: {
        code: "event-alpha", name: "Event Alpha", modelId: model.id, pageIds: [page], intakeReasons: [], opensOn: WEEK.to, closesOn: WEEK.to, participantsMode: "listed",
        participants: [{ personCode: "anna", fromDay: WEEK.to, toDay: null }], formula: { kind: "equal", params: {} }, autoPost: false,
      },
    });
    expect(pot.statusCode, pot.body).toBe(200);
    made.pot = (pot.json() as { pot: { id: number } }).pot.id;
    made.binding = await reviewedSource(model.id);

    ledger = createServer((request, response) => {
      const answer = ledgerAnswer(new URL(request.url ?? "/", "http://ledger.test"));
      response.writeHead(answer === undefined ? 404 : 200, { "content-type": "application/json" });
      response.end(JSON.stringify(answer ?? { error: "not found" }));
    });
    const address = await listenOnLoopback(ledger, "the fake agency ledger");
    if (!address) {
      ledger = null;
      return;
    }
    readOnlyPool = createPool(testDb.connectionString, { readOnly: true });
    readOnlyPool.on("connect", (client) => {
      // What the server itself says, under any catch above it (`connection` is pg's own, not in its types).
      (client as unknown as { connection: EventEmitter }).connection.on("errorMessage", (error: { code?: string; message?: string }) => {
        if (error.code === "25006") refused.push(`${asking}: ${error.message ?? ""}`);
      });
    });
    settledByHand.add(readOnlyPool);
    await new RowsBench(testDb.pool).settle();
    const readOnlyDb = createDb(readOnlyPool);
    const readOnlyApp = { ...createTestAppContext(testDb), pool: readOnlyPool, db: readOnlyDb, analyticsDb: readOnlyDb };
    Object.assign(readOnlyApp.config, { ledgerUrl: `http://${address.host}:${address.port}`, ledgerPayoutsKey: "test-payouts-key" });
    readOnlyServer = await buildApiServer(readOnlyApp);
    await readOnlyServer.ready();
  }, 180_000);

  afterAll(async () => {
    await readOnlyServer?.close();
    await server?.close();
    await new Promise<void>((resolve) => (ledger ? ledger.close(() => resolve()) : resolve()));
    await readOnlyPool?.end();
    await testDb?.stop();
  });

  it("answers every read of the screens, and no read tries to write", async (context) => {
    if (!testDb || !readOnlyServer) return context.skip();
    // The connections do refuse a write, and the refusal is heard here.
    asking = "a write";
    await expect(readOnlyPool!.query("update shift_handins set phase = phase")).rejects.toMatchObject({ code: "25006" });
    expect(refused.splice(0)).toHaveLength(1);

    await q("update auth_sessions set last_seen_at = '2000-01-01'");
    await q("update device_tokens set last_used_at = null");
    marks.db = app.db;
    const failed: string[] = [];
    const bodies = new Map<string, unknown>();
    try {
      for (const { op, as, params, query } of READS) {
        const route = readOnlyServer.routePolicyTable.find((row) => row.method === "GET" && row.routeKey === op);
        expect(route, `no GET ${op}`).toBeDefined();
        const values = params?.() ?? {};
        const path = route!.url.replace(/:([A-Za-z]+)/g, (_, name: string) => encodeURIComponent(String(values[name])));
        for (const reader of as) {
          asking = `${op} as ${reader}`;
          const answer = await readOnlyServer.inject({ method: "GET", url: query === undefined ? path : `${path}?${new URLSearchParams(query).toString()}`, headers: sessions[reader] });
          if (answer.statusCode === 200) bodies.set(`${op} as ${reader}`, answer.json());
          else failed.push(`${asking}: ${answer.statusCode} ${answer.body.slice(0, 300)}`);
        }
      }
    } finally {
      marks.db = null;
    }
    expect(failed).toEqual([]);
    expect(refused).toEqual([]);

    // The overdue report is shown as it stands, to its person and to the owner, and it stands where it stood.
    for (const reader of WITH_EXTENSION) {
      expect(shiftReportResponseSchema.parse(bodies.get(`shiftReport as ${reader}`)).board).toMatchObject({ phase: "checking", candidate: { signed: true } });
    }
    for (const reader of ["anna", "extension"]) {
      const current = shiftReportCurrentResponseSchema.parse(bodies.get(`shiftReportCurrent as ${reader}`));
      expect({ shiftId: current.report?.shift.id, phase: current.phase }).toEqual({ shiftId: made.shift, phase: "checking" });
    }
    expect(await stored(made.handin)).toEqual({ phase: "checking", signed: true, confirmedVersion: null, versions: [] });
    expect(await takeState()).toBe("asked");
    // The marks were written all the same.
    expect((await q("select 1 from auth_sessions where last_seen_at < '2001-01-01'")).rows).toEqual([]);
    expect((await q("select 1 from device_tokens where last_used_at is null")).rows).toEqual([]);
  }, 120_000);

  it("the deadlines' loop moves an overdue report on, settles a take still asked and counts the signature once, with nobody reading", async (context) => {
    if (!testDb) return context.skip();
    const report = await overdueReport("cora", 16);
    const deadlines = startReportDeadlines(app);
    try {
      await vi.waitFor(async () => expect((await stored(report.handinId)).phase).toBe("counted"), { timeout: 25_000, interval: 100 });
    } finally {
      await deadlines.stop();
    }
    expect(await stored(report.handinId)).toEqual({ phase: "counted", signed: true, confirmedVersion: 1, versions: [report.totalMills] });
    const submitted = (await q("select changes from object_events where object_type = 'shift_report' and object_id = $1 and event = 'shift_report.submitted'", [report.handinId])).rows as
      Array<{ changes: Record<string, unknown> }>;
    expect(submitted.map((one) => one.changes.signedAtHandIn)).toEqual([true]);
    expect(await takeState()).toBe("agreed");
  }, 60_000);
});
