import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { assignUserToPage, createFanslyPage, createModel, insertAgentKey, insertSaleDecision, recordAgentKeyUse } from "@agency_hub_core/db";
import { sha256Hex } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { introspectAgentKey, issueOwnerAgentKey, replaceAgentKey, updateAgentKeyCapabilities } from "../apps/runtime/src/services/agent-keys.ts";
import { AGENT_KEY_TOKEN_PREFIX, authenticateAgentKey, createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { setPersonPayTerm } from "../apps/runtime/src/services/people/index.ts";
import { validatePotDecisionTarget } from "../apps/runtime/src/services/pots.ts";
import { runSaleClaims } from "../apps/runtime/src/services/sale-claims.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { waitForRowLockWait } from "./helpers/lock-waits.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { draftAgainForTest, editingSession, handInAndConfirm, insertReviewerAgentKey } from "./helpers/shift-report-hand-in.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// The owner's agent door (payouts plan 2026-11-24, §1.8, H9), on a real database and the real server: its key reaches
// its own route and no other; a call is the owner's reason, then the table, then the audit, then the arguments; a read
// writes nothing but its audit row; a decision is the owner's, names the key and the owner it acts for, and the bot
// door cannot change it even with the owner's Telegram id; a person is read without money and changed by a narrow
// list; the key is issued by the server alone and is nobody's for another service. Synthetic people, pages and sums.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const AUDIT = { source: "cli" } as const;
const OWNER_TG = 700_000_901;
const SENDER_B = 700_000_902;
const WRITER = `${AGENT_KEY_TOKEN_PREFIX}owner-door-writer`;
const SERVICE = `${AGENT_KEY_TOKEN_PREFIX}owner-door-introspect`;
const TEST_OWNER_KEY = `${AGENT_KEY_TOKEN_PREFIX}owner-door-test-owner`;
const WHY = "сверяю спорную продажу";

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
const cookies: Record<string, string> = {};
let ownerKey = "";
let ownerKeyId = 0;
let boss = 0;
let anna = 0;
let bella = 0;
let pageOne = 0;
let shiftA = 0;
let shiftB = 0;
let shiftR = 0;

const call = (op: string, args: Record<string, unknown>, options: { why?: string | null; key?: string } = {}) => {
  const why = options.why === undefined ? WHY : options.why;
  return server!.inject({
    method: "POST",
    url: "/api/v1/owner-agent/call",
    headers: { authorization: `Bearer ${options.key ?? ownerKey}`, ...(why === null ? {} : { "x-hub-owner-reason": encodeURIComponent(why) }) },
    payload: { op, args },
  });
};
const rawSession = (who: string, method: "GET" | "POST" | "PUT", url: string, payload?: Record<string, unknown>) =>
  server!.inject({ method, url, headers: { cookie: cookies[who]! }, ...(payload ? { payload } : {}) });
const asSession = editingSession(rawSession);
const asWriter = (url: string, payload: Record<string, unknown>) =>
  server!.inject({ method: "POST", url, headers: { authorization: `Bearer ${WRITER}` }, payload });

const count = async (sql: string, params: unknown[] = []) => Number((await testDb!.pool.query<{ n: string }>(sql, params)).rows[0]!.n);
const calls = () => count("select count(*) as n from audit_events where event_type = 'owner_agent.call'");

async function insertShift(userId: number, startedAt: string, endedAt: string): Promise<number> {
  const result = await testDb!.pool.query(
    `insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages)
     values ($1, 'closed', $2::timestamptz, $3::timestamptz, 400, 300, $4::date, $5::jsonb) returning id`,
    [userId, startedAt, endedAt, startedAt.slice(0, 10), JSON.stringify([{ pageLabel: "mia-1", activeMinutes: 400, messages: 300, salesFrom: startedAt }])],
  );
  return Number(result.rows[0].id);
}

/** A sale of mia-1 an hour ago whose home by the rule is bella's shift (written by hand, as sale-claims tests do). */
async function bellasSale(ref: string, net: number): Promise<number> {
  const inserted = await testDb!.pool.query(
    `insert into transactions (platform_account_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
       gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, platform_fee_mills, occurred_at, source, currency)
     values ($1, $2, 'subscription', 'subscription', 'posted', 'ok', $3, $3, $4, $5, now() - interval '1 hour', 'fansly:rest', 'USD')
     returning id`,
    [pageOne, ref, net + 4_000, net, 4_000],
  );
  const id = Number(inserted.rows[0].id);
  await testDb!.pool.query(
    `insert into sale_homes (transaction_id, page_id, occurred_at, net_mills, home, reason, shares, rule_version, computed_at)
     select t.id, t.platform_account_id, t.occurred_at, t.creator_net_amount_mills, 'shift', 'holder',
            jsonb_build_array(jsonb_build_object('userId', $2::bigint, 'workRef', null, 'shiftId', $3::bigint, 'percent', 100, 'mills', t.creator_net_amount_mills)),
            'test', now()
     from transactions t where t.id = $1`,
    [id, bella, shiftB],
  );
  return id;
}

/** Everything a read must leave as it was: the reports, their versions, candidates, proposals, claims, history, matters. */
async function snapshot() {
  const rows = async (table: string) => (await testDb!.pool.query(`select to_jsonb(t) as row from ${table} t order by 1`)).rows.map((one) => JSON.stringify(one.row)).sort();
  return {
    handins: await rows("shift_handins"),
    versions: await rows("shift_handin_versions"),
    candidates: await rows("shift_handin_candidates"),
    proposals: await rows("shift_handin_proposals"),
    claims: await rows("sale_claims"),
    decisions: await rows("sale_owner_decisions"),
    events: await rows("object_events"),
    matters: await rows("matters"),
  };
}

describe("the owner's agent door", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "boss", role: "owner", password: "boss-password-for-tests" }, AUDIT);
    await createUserAccount(app, { username: "tboss", role: "owner", password: "tboss-password-for-tests" }, AUDIT);
    for (const name of ["anna", "bella", "vera"]) {
      await createUserAccount(app, { username: name, role: "chatter" }, AUDIT);
      await setUserPassword(app, { userId: await fixtureUserId(app, name), password: `${name}-password-for-tests` }, AUDIT);
    }
    boss = await fixtureUserId(app, "boss");
    anna = await fixtureUserId(app, "anna");
    bella = await fixtureUserId(app, "bella");
    // vera's login is a content manager's.
    await testDb.pool.query("update users set role = 'content_manager' where id = $1", [await fixtureUserId(app, "vera")]);
    const model = await createModel(app.db, { slug: "mia", name: "Mia" });
    pageOne = (await createFanslyPage(app.db, { modelId: model!.id, label: "mia-1" }))!.id;
    await createFanslyPage(app.db, { modelId: model!.id, label: "mia-2" });
    for (const name of ["anna", "bella"]) await assignUserToPage(app.db, await fixtureUserId(app, name), pageOne);

    server = await buildApiServer(app);
    await server.ready();
    for (const user of ["boss", "anna", "bella"]) {
      const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: user, password: `${user}-password-for-tests` } });
      expect(login.statusCode, login.body).toBe(200);
      const header = login.headers["set-cookie"];
      cookies[user] = String(Array.isArray(header) ? header[0] : header).split(";")[0]!;
    }
    const person = async (code: string, body: Record<string, unknown>) => {
      const created = await asSession("boss", "POST", "/api/v1/admin/people", { code, displayName: code, state: "working", ...body });
      expect(created.statusCode, created.body).toBe(200);
    };
    await person("boss", { role: "owner", telegram: { userId: OWNER_TG }, logins: { add: [boss] } });
    await person("anna", { role: "chatter", rights: ["submits_shift"], logins: { add: [anna] } });
    await person("bella", { role: "chatter", rights: ["submits_shift"], telegram: { userId: SENDER_B }, logins: { add: [bella] } });
    await person("vera", { role: "content_manager", logins: { add: [await fixtureUserId(app, "vera")] } });
    await testDb.pool.query("update person_rights set granted_at = '2026-11-01T00:00:00Z'");
    // The test team's owner: a login of the test realm (0414).
    const tPerson = (await testDb.pool.query<{ id: string }>(
      "insert into people (code, display_name, role, state, is_test) values ('t-boss', 'Тест', 'owner', 'working', true) returning id",
    )).rows[0]!.id;
    await testDb.pool.query("insert into person_logins (user_id, person_id) values ($1, $2)", [await fixtureUserId(app, "tboss"), tPerson]);
    await setPersonPayTerm(app, "anna", { modelSlug: "mia", validFrom: "2026-11-01", shareBasisPoints: 2_500, fixPerShiftMills: 7_000 }, AUDIT);

    // The claims pass only sees recent reports. The sale added by hand comes after this shift.
    const shiftStart = Date.now() - 2 * 86_400_000;
    shiftA = await insertShift(anna, new Date(shiftStart).toISOString(), new Date(shiftStart + 8 * 3_600_000).toISOString());
    shiftB = await insertShift(bella, "2026-11-10T07:00:00Z", "2026-11-10T15:00:00Z");
    shiftR = await insertShift(anna, "2026-11-11T15:00:00Z", "2026-11-11T23:00:00Z");

    const issued = await issueOwnerAgentKey(app, { name: "owner-desk-test", ownerLogin: "boss", expiresInDays: 30 }, { source: "cli", actorUserId: boss });
    ownerKey = issued.token;
    ownerKeyId = issued.key.id;
    for (const [token, name, capabilities, pages] of [
      [WRITER, "owner-door-writer", ["write:shift_reports"], [pageOne]],
      [SERVICE, "owner-door-introspect", ["introspect:agent_keys"], [pageOne]],
    ] as const) {
      await insertAgentKey(testDb.db, {
        name, keyPrefix: token.slice(0, AGENT_KEY_TOKEN_PREFIX.length + 6), keyDigest: sha256Hex(token),
        capabilities: [...capabilities], pageIds: [...pages], expiresAt: new Date(Date.now() + 30 * 86_400_000), createdBy: boss,
      });
    }
    // A key acting as the test team's owner, written past the issuer (which refuses it): the door refuses it too.
    await insertAgentKey(testDb.db, {
      name: "owner-door-test-owner", keyPrefix: TEST_OWNER_KEY.slice(0, AGENT_KEY_TOKEN_PREFIX.length + 6), keyDigest: sha256Hex(TEST_OWNER_KEY),
      capabilities: ["act:owner"], pageIds: [], expiresAt: new Date(Date.now() + 30 * 86_400_000), createdBy: boss,
      actsAsUserId: await fixtureUserId(app, "tboss"),
    });
  }, 180_000);

  afterAll(async () => {
    await server?.close();
    await testDb?.stop();
  });

  it("applies a split independently for each recipient through the owner's door", async (context) => {
    if (!testDb) return context.skip();
    const transactionId = await bellasSale("fixture-delivery-split", 1234);
    const decided = await call("sale.decide", { transactionId, kind: "split", shares: [
      { person: "anna", percent: 50 }, { person: "bella", percent: 50 },
    ], note: "split fixture" });
    expect(decided.statusCode, decided.body).toBe(200);
    const decisionId = decided.json().result.decision.id as number;
    const receipt = { decisionId, person: "anna", reportDate: "2026-11-24" };
    const bot = await asWriter("/api/v1/agent/sale-decisions/applied", receipt);
    expect([bot.statusCode, bot.json().reason]).toEqual([409, "owner_decision"]);
    await testDb.pool.query("alter table audit_events add constraint fixture_reject_receipt check (event_type <> 'sale.decision_applied') not valid");
    try {
      expect((await call("sale.applied", receipt)).statusCode).toBe(500);
    } finally {
      await testDb.pool.query("alter table audit_events drop constraint fixture_reject_receipt");
    }
    const first = await call("sale.applied", receipt);
    expect(first.statusCode, first.body).toBe(200);
    expect((await call("sale.applied", receipt)).statusCode).toBe(409);
    const audit = await testDb.pool.query(
      "select actor_user_id::int as owner, source, metadata from audit_events where event_type = 'sale.decision_applied' and metadata->>'decisionId' = $1",
      [String(decisionId)],
    );
    expect(audit.rows).toMatchObject([{ owner: boss, source: "owner_agent", metadata: {
      ...receipt, recipientUserId: anna, agentKeyId: ownerKeyId, onBehalfOfUserId: boss, reason: WHY,
    } }]);
    const state = await testDb.pool.query("select recipient_user_id::int as recipient, state from sale_decision_deliveries where decision_id = $1", [decisionId]);
    expect(state.rows).toEqual(expect.arrayContaining([{ recipient: anna, state: "applied" }, { recipient: bella, state: "pending" }]));
    const waiting = await rawSession("boss", "GET", "/api/v1/sale-nobody");
    expect(waiting.json().waitingDecisions.find((one: { decisionId: number }) => one.decisionId === decisionId).recipients)
      .toEqual([expect.objectContaining({ userId: bella })]);
    expect((await call("sale.applied", { ...receipt, person: "bella" })).statusCode).toBe(200);
    const closed = await testDb.pool.query("select applied_at from sale_owner_decisions where id = $1", [decisionId]);
    expect(closed.rows[0].applied_at).not.toBeNull();
  });

  it("is issued by the server alone, for a live owner, holding act:owner and nothing else", async (context) => {
    if (!testDb) return context.skip();
    const row = await testDb.pool.query("select capabilities, page_ids, acts_as_user_id from agent_keys where id = $1", [ownerKeyId]);
    expect(row.rows[0]).toMatchObject({ capabilities: ["act:owner"], page_ids: [] });
    expect(Number(row.rows[0].acts_as_user_id)).toBe(boss);
    await expect(issueOwnerAgentKey(app, { name: "t-desk", ownerLogin: "tboss", expiresInDays: 30 }, AUDIT)).rejects.toThrow(/test team/);
    await expect(issueOwnerAgentKey(app, { name: "a-desk", ownerLogin: "anna", expiresInDays: 30 }, AUDIT)).rejects.toThrow(/not an active owner/);
    // The table refuses an act:owner key with another capability, and any other key naming an owner.
    const refused = (capabilities: string[], actsAsUserId?: number) => insertAgentKey(testDb!.db, {
      name: `bad-${capabilities.join("-")}-${actsAsUserId ?? 0}`, keyPrefix: "agency_hub_agent_bad", keyDigest: sha256Hex(`bad-${capabilities.join()}-${actsAsUserId ?? 0}`),
      capabilities, pageIds: [], expiresAt: new Date(Date.now() + 86_400_000), createdBy: boss, ...(actsAsUserId === undefined ? {} : { actsAsUserId }),
    });
    await expect(refused(["act:owner", "read:team"], boss)).rejects.toThrow(/no other capability/);
    await expect(refused(["act:owner"])).rejects.toThrow(/names the owner/);
    await expect(refused(["read:team"], boss)).rejects.toThrow(/names the owner/);

    // The dashboard's paths refuse it: issued, granted, changed, replaced (409); another service never sees it active.
    const issuedHere = await server!.inject({
      method: "POST", url: "/api/v1/agent/keys", headers: { cookie: cookies.boss! },
      payload: { name: "owner-desk-2", capabilities: ["act:owner"], pageLabels: ["mia-1"] },
    });
    expect(issuedHere.statusCode, issuedHere.body).toBe(409);
    expect(issuedHere.json().reason).toBe("owner_agent_key");
    await expect(updateAgentKeyCapabilities(app, { id: ownerKeyId, capabilities: ["read:team"] }, AUDIT)).rejects.toMatchObject({ statusCode: 409 });
    await expect(replaceAgentKey(app, { id: ownerKeyId, name: "owner-desk-next", expiresInDays: 30 }, AUDIT)).rejects.toMatchObject({ statusCode: 409 });
    const replacedHere = await server!.inject({
      method: "POST", url: `/api/v1/agent/keys/${ownerKeyId}/replace`, headers: { cookie: cookies.boss! }, payload: { name: "owner-desk-next" },
    });
    expect(replacedHere.statusCode, replacedHere.body).toBe(409);
    expect((await introspectAgentKey(app, sha256Hex(ownerKey))).active).toBe(false);
    const introspected = await server!.inject({
      method: "POST", url: "/api/v1/agent/keys/introspect", headers: { authorization: `Bearer ${SERVICE}` }, payload: { keyDigest: sha256Hex(ownerKey) },
    });
    expect(introspected.statusCode, introspected.body).toBe(200);
    expect(introspected.json().active).toBe(false);
    // The owner's listing names it as it is.
    const listed = await server!.inject({ method: "GET", url: "/api/v1/agent/keys", headers: { cookie: cookies.boss! } });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json().find((key: { id: number }) => key.id === ownerKeyId)).toMatchObject({ capabilities: ["act:owner"], agent: null });
  });

  it("keeps the issued deadline and records only authenticated uses of an owner key", async (context) => {
    if (!testDb) return context.skip();
    const name = "fixture-owner";
    await createUserAccount(app, { username: name, role: "owner", password: "fixture-owner-password" }, AUDIT);
    const owner = await fixtureUserId(app, name);
    const { token, key } = await issueOwnerAgentKey(app, { name: "fixture-week", ownerLogin: name, expiresInDays: 7 }, AUDIT);
    const state = async () => (await testDb!.pool.query("select last_used_at, expires_at from agent_keys where id = $1", [key.id])).rows[0];
    const before = await state();
    expect(before.last_used_at).toBeNull();
    for (const [role, disabled] of [["owner", true], ["chatter", false]] as const) {
      await testDb.pool.query("update users set role = $2, disabled_at = case when $3 then now() end where id = $1", [owner, role, disabled]);
      expect(await authenticateAgentKey(app, token)).toBeNull();
      expect(await state()).toEqual(before);
    }
    await testDb.pool.query("update users set role = 'owner' where id = $1", [owner]);
    expect(await authenticateAgentKey(app, token)).toMatchObject({ kind: "owner_agent", agentKeyId: key.id });
    const used = await state();
    expect(used.last_used_at).toBeInstanceOf(Date);
    expect(used.expires_at).toEqual(before.expires_at);
    expect(await recordAgentKeyUse(app.db, { id: key.id, now: before.expires_at })).toBeNull();
    expect(await state()).toEqual(used);

    const request = { method: "POST" as const, url: "/api/v1/owner-agent/call", payload: { op: "people.show", args: { code: "boss" } } };
    const remaining = [];
    for (const authorization of [`Bearer ${token}`, `  bEaReR   ${token}  `]) {
      const response = await server!.inject({ ...request, headers: { authorization, "x-hub-owner-reason": "fixture" } });
      expect(response.statusCode, response.body).toBe(200);
      remaining.push(Number(response.headers["x-ratelimit-remaining"]));
    }
    expect(remaining[0]).toBeGreaterThan(0);
    expect(remaining[1]).toBe(remaining[0]! - 1);
    const last = await state();
    await testDb.pool.query("update users set disabled_at = now(), deleted_at = now(), password_hash = null where id = $1", [owner]);
    expect(await authenticateAgentKey(app, token)).toBeNull();
    expect(await state()).toEqual(last);
  });

  it("reaches its own route alone: every other route of the server refuses it", async (context) => {
    if (!testDb) return context.skip();
    const admitted: string[] = [];
    for (const row of server!.routePolicyTable) {
      if (row.auth === null || row.auth.kind === "public" || row.auth.kind === "hmac" || row.routeKey === "ownerAgentCall") continue;
      const url = row.url.replace(/:([A-Za-z]+)/g, (_, name: string) => (name === "pageLabel" ? "mia-1" : "1"));
      const answer = await server!.inject({
        method: row.method as "GET", url, headers: { authorization: `Bearer ${ownerKey}` },
        ...(row.method === "GET" || row.method === "DELETE" ? {} : { payload: {} }),
      });
      if (answer.statusCode !== 403) admitted.push(`${row.method} ${row.url} ${answer.statusCode}`);
    }
    expect(admitted).toEqual([]);
    // A public route that reads the principal itself: the static reports' guard takes a person alone.
    expect((await server!.inject({ method: "GET", url: "/api/v1/auth/static-reports", headers: { authorization: `Bearer ${ownerKey}` } })).statusCode).toBe(401);
    // …and its own route refuses a person, an agent key, nobody, and a key acting as the test team's owner.
    const own = { method: "POST" as const, url: "/api/v1/owner-agent/call", payload: { op: "people.show", args: { code: "anna" } } };
    const reason = { "x-hub-owner-reason": "x" };
    expect((await server!.inject({ ...own, headers: { cookie: cookies.boss!, ...reason } })).statusCode).toBe(403);
    expect((await server!.inject({ ...own, headers: { authorization: `Bearer ${WRITER}`, ...reason } })).statusCode).toBe(403);
    expect((await server!.inject({ ...own, headers: reason })).statusCode).toBe(401);
    expect((await call("people.show", { code: "anna" }, { key: TEST_OWNER_KEY })).statusCode).toBe(401);
    // Swagger is the owner's session's, never this key's.
    expect((await server!.inject({ method: "GET", url: "/documentation/json", headers: { authorization: `Bearer ${ownerKey}` } })).statusCode).toBe(403);
  });

  it("takes the reason first, then the table, then writes the audit, then reads the arguments", async (context) => {
    if (!testDb) return context.skip();
    const before = await calls();
    for (const why of [null, "", "   ", "я".repeat(501), "fixture\u0000reason", "fixture\u200breason"]) {
      const refused = await call("people.show", { code: "anna" }, { why });
      expect(refused.statusCode, `${String(why).slice(0, 10)}: ${refused.body}`).toBe(400);
      expect(refused.json().reason).toBe("owner_reason");
    }
    for (const op of ["people.delete", "agentKeyCreate", "adminPersonPayTermSet", "__proto__", "toString"]) {
      expect((await call(op, {})).statusCode, op).toBe(403);
    }
    expect(await calls()).toBe(before);

    // Arguments the operation does not name: the audit row is written (the call happened), nothing else runs.
    const extra = await call("people.edit", { code: "anna", displayName: "Анна", anything: 1 });
    expect(extra.statusCode, extra.body).toBe(400);
    expect(await calls()).toBe(before + 1);
    // What the door never takes (a right), anywhere in the arguments: 403 before the schema, the audit row alone (H10).
    const never = await call("people.edit", { code: "anna", displayName: "Анна", rights: ["submits_shift"] });
    expect(never.statusCode, never.body).toBe(403);
    expect(await calls()).toBe(before + 2);
    const person = await testDb.pool.query("select display_name from people where code = 'anna'");
    expect(person.rows[0].display_name).toBe("anna");

    const shown = await call("people.show", { code: "anna" });
    expect(shown.statusCode, shown.body).toBe(200);
    expect(shown.headers["cache-control"]).toBe("no-store");
    const audit = await testDb.pool.query(
      "select actor_user_id, source, metadata from audit_events where event_type = 'owner_agent.call' order by id desc limit 1",
    );
    expect(Number(audit.rows[0].actor_user_id)).toBe(boss);
    expect(audit.rows[0]).toMatchObject({ source: "owner_agent", metadata: { op: "people.show", keyName: "owner-desk-test", reason: WHY, actorAgentKeyId: ownerKeyId } });
  });

  it("reads a person without money, and changes only the fields of its list", async (context) => {
    if (!testDb) return context.skip();
    const shown = await call("people.show", { code: "anna" });
    expect(shown.statusCode, shown.body).toBe(200);
    const person = shown.json().result.person as Record<string, unknown>;
    expect(person).toMatchObject({ code: "anna", role: "chatter" });
    for (const field of ["payTerms", "payoutDetails", "agentKeys", "proposals"]) expect(person, field).not.toHaveProperty(field);
    expect(shown.body).not.toMatch(/shareBasisPoints|fixPerShiftMills|payoutDetails|payTerms/);
    expect((await call("people.show", { code: "t-boss" })).statusCode).toBe(404);

    const edited = await call("people.edit", { code: "anna", displayName: "Анна К.", note: "ведёт mia-1" });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(edited.json().result.person).toMatchObject({ displayName: "Анна К.", note: "ведёт mia-1" });
    const audit = await testDb.pool.query("select actor_user_id, metadata from audit_events where event_type = 'person.updated' order by id desc limit 1");
    expect(Number(audit.rows[0].actor_user_id)).toBe(boss);
    expect(audit.rows[0].metadata).toMatchObject({ code: "anna", actorAgentKeyId: ownerKeyId });

    // Never the door's (H10: 403 at any depth, before the schema); a field it does not name is the schema's 400.
    for (const args of [{ rights: ["submits_shift"] }, { payTerms: [] }, { role: "team_lead" }, { logins: { add: [boss] } }, { telegram: { userId: 5 } }]) {
      expect((await call("people.edit", { code: "anna", ...args })).statusCode, JSON.stringify(args)).toBe(403);
    }
    expect((await call("people.edit", { code: "anna", kind: "agent" })).statusCode).toBe(400);
    // A content manager's working pages open ContentOps: the owner's own word, never the door's.
    const pages = await call("people.edit", { code: "vera", workingPageLabels: ["mia-1"] });
    expect(pages.statusCode, pages.body).toBe(409);
    expect(pages.json().reason).toBe("content_manager_pages");
    expect((await testDb.pool.query("select count(*)::int as n from person_working_pages w join people p on p.id = w.person_id where p.code = 'vera'")).rows[0].n).toBe(0);
    expect((await call("people.edit", { code: "vera", displayName: "Вера" })).statusCode).toBe(200);
    const pagesOfAnna = await call("people.edit", { code: "anna", workingPageLabels: ["mia-1"] });
    expect(pagesOfAnna.statusCode, pagesOfAnna.body).toBe(200);
    // Clean up so mia-1 does not stay a solo working page of anna for later dispute tests using hand-written sale_homes.
    await testDb.pool.query("delete from person_working_pages where person_id = (select id from people where code = 'anna')");
  });

  it("protects access by registry and login role, including a change committed while the edit waits", async (context) => {
    if (!testDb) return context.skip();
    const issued = await issueOwnerAgentKey(app, { name: "fixture-people", ownerLogin: "boss", expiresInDays: 7 }, AUDIT);
    const edit = (code: string, fields: Record<string, unknown>) => call("people.edit", { code, ...fields }, { key: issued.token });
    await testDb.pool.query(`insert into people (code, display_name, role, state, left_on) values
      ('fixture-manager', 'Fixture manager', 'content_manager', 'left', current_date),
      ('fixture-owner', 'Fixture owner', 'owner', 'working', null),
      ('fixture-race', 'Fixture race', 'chatter', 'working', null)`);
    // These two records exercise a protected login on a registry record of a different role.
    await testDb.pool.query("update people set role = 'chatter' where code in ('boss', 'vera')");
    try {
      for (const code of ["fixture-owner", "boss"]) {
        expect((await edit(code, { note: "fixture" })).statusCode).toBe(409);
      }
      for (const code of ["fixture-manager", "vera"]) {
        for (const patch of [{ leftOn: null }, { state: "working" }, { workingPageLabels: [] }]) {
          expect((await edit(code, patch)).statusCode).toBe(409);
        }
        expect((await edit(code, { note: "fixture" })).statusCode).toBe(200);
      }
    } finally {
      await testDb.pool.query("update people set role = 'owner' where code = 'boss'");
      await testDb.pool.query("update people set role = 'content_manager' where code = 'vera'");
    }
    const writer = await testDb.pool.connect();
    try {
      await writer.query("begin");
      await writer.query("update people set role = 'content_manager' where code = 'fixture-race'");
      const waiting = edit("fixture-race", { state: "left" }).then((response) => response);
      await waitForRowLockWait(testDb.pool, ["%from people p%for update%"], { blocked: waiting });
      await writer.query("commit");
      expect((await waiting).statusCode).toBe(409);
    } finally {
      await writer.query("rollback");
      writer.release();
    }
    expect((await testDb.pool.query("select state from people where code = 'fixture-race'")).rows[0].state).toBe("working");
  });

  it("reads stored shift reports and writes nothing but its audit rows", async (context) => {
    if (!testDb) return context.skip();
    // anna's report counted once, then handed in again with Gengar expected: it waits in «Проверка» — what a board
    // read checks and moves on.
    await handInAndConfirm(asSession, "anna", shiftR);
    const reviewer = await insertReviewerAgentKey(testDb.db, { name: "owner-door-reviewer", token: `${AGENT_KEY_TOKEN_PREFIX}owner-door-reviewer`, pageIds: [pageOne], createdBy: boss });
    // (A counted report is closed in the product: the scaffolding takes it back for a second hand-in.)
    await draftAgainForTest(shiftR);
    const handed = await asSession("anna", "POST", `/api/v1/shift-reports/${shiftR}/submit`);
    expect(handed.statusCode, handed.body).toBe(200);
    // Gengar's ten minutes are up: a board read now moves the report to «Подтвердите». The door's reads must not.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 11 * 60_000));

    const before = await snapshot();
    const audits = await calls();
    const observations = await count("select count(*) as n from observations");

    const listed = await call("shiftReport.list", { person: "anna", from: "2026-11-11", to: "2026-11-11" });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json().result).toMatchObject({ person: { code: "anna" }, shifts: [{ shiftId: shiftR, state: "submitted", version: 1, phase: "checking" }] });
    const shown = await call("shiftReport.show", { shiftId: shiftR });
    expect(shown.statusCode, shown.body).toBe(200);
    expect(shown.json().result).toMatchObject({ state: "submitted", phase: "checking", view: { source: "version", version: 1 }, latest: { version: 1 } });
    expect((await call("shiftReport.show", { shiftId: shiftR, version: 1 })).statusCode).toBe(200);
    expect((await call("shiftReport.show", { shiftId: shiftR, version: 9 })).statusCode).toBe(404);
    const versions = await call("shiftReport.versions", { shiftId: shiftR });
    expect(versions.statusCode, versions.body).toBe(200);
    expect(versions.json().result.versions).toHaveLength(1);

    expect(await snapshot()).toEqual(before);
    expect(await calls()).toBe(audits + 5);
    expect(await count("select count(*) as n from observations")).toBe(observations + 5);
    // The same report read on the board does what is due: the phase moves.
    await asSession("anna", "GET", `/api/v1/shift-reports/${shiftR}`);
    expect((await testDb.pool.query("select phase from shift_handins where shift_id = $1", [shiftR])).rows[0].phase).toBe("confirm");
    vi.useRealTimers();
    // Gengar goes: the hand-ins below do not wait for a check.
    await testDb.pool.query("update agent_keys set revoked_at = now() where id = $1", [reviewer.agentKeyId]);
  });

  it("decides a sale as the owner, naming the key; the bot door cannot change that word, even with the owner's Telegram id", async (context) => {
    if (!testDb) return context.skip();
    // anna takes bella's sale in her handed-in report: her report holds it.
    const sale = await bellasSale("tx-owner-door-1", 12_000);
    const said = await asSession("anna", "PUT", `/api/v1/shift-reports/${shiftA}/lines/${sale}`, { statement: "mine", note: "чат вела я" });
    expect(said.statusCode, said.body).toBe(200);
    await handInAndConfirm(asSession, "anna", shiftA);
    await runSaleClaims(app);
    const held = await testDb.pool.query(
      `select line from shift_handins h join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version
         cross join lateral jsonb_array_elements(v.lines) line where h.shift_id = $1 and (line ->> 'transactionId')::bigint = $2`,
      [shiftA, sale],
    );
    expect(held.rows[0].line).toMatchObject({ amountMills: 12_000 });

    const shown = await call("sale.show", { transactionId: sale });
    expect(shown.statusCode, shown.body).toBe(200);
    // (The take moved the sale's home by the rule, which this file's world cannot compute: no shares to show.)
    expect(shown.json().result).toMatchObject({ sale: { transactionId: sale, netMills: 12_000 }, decisions: [], openDispute: false });
    expect(shown.json().result.claims).toEqual([expect.objectContaining({ kind: "claim", state: "agreed", claimant: "anna", side: "bella", statement: "mine" })]);

    const decided = await call("sale.decide", { transactionId: sale, kind: "owner", shares: [{ person: "bella", percent: 100 }], note: "чат вела bella" });
    expect(decided.statusCode, decided.body).toBe(200);
    const decision = decided.json().result.decision as { id: number; source: string };
    expect(decision.source).toBe("agent");
    expect(decided.json().result.versions).toEqual([expect.objectContaining({ shiftId: shiftA })]);

    const row = await testDb.pool.query("select source, decided_by_user_id, agent_key_id, said_by_telegram_id from sale_owner_decisions where id = $1", [decision.id]);
    expect(row.rows[0]).toMatchObject({ source: "agent", said_by_telegram_id: null });
    expect([Number(row.rows[0].decided_by_user_id), Number(row.rows[0].agent_key_id)]).toEqual([boss, ownerKeyId]);
    // The report's new version is the owner's own Workboard one; its history names the key and the owner it acts for.
    const version = await testDb.pool.query(
      `select v.door, v.actor_user_id, v.agent_key_id from shift_handins h join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version
        where h.shift_id = $1`, [shiftA],
    );
    expect(version.rows[0]).toMatchObject({ door: "workboard", agent_key_id: null });
    expect(Number(version.rows[0].actor_user_id)).toBe(boss);
    const event = await testDb.pool.query(
      "select actor_user_id, actor_agent_key_id, on_behalf_of_user_id, door from object_events where event = 'shift_report.settled' order by id desc limit 1",
    );
    expect(event.rows[0]).toMatchObject({ actor_user_id: null, door: "api" });
    expect([Number(event.rows[0].actor_agent_key_id), Number(event.rows[0].on_behalf_of_user_id)]).toEqual([ownerKeyId, boss]);

    // The bot door: neither a stranger's message nor the owner's own Telegram id changes a decision the owner made.
    for (const sender of [SENDER_B, OWNER_TG]) {
      const cancel = await asWriter("/api/v1/agent/sale-decisions/cancel", { decisionId: decision.id, note: "передумали", telegramUserId: sender, sourceRef: "https://t.me/c/1/90" });
      expect(cancel.statusCode, cancel.body).toBe(409);
      expect(cancel.json().reason).toBe("owner_decision");
      const replace = await asWriter("/api/v1/agent/sale-decisions", {
        transactionId: sale, kind: "owner", shares: [{ person: "anna", percent: 100 }], saidBy: "владелец", saidAt: "2026-11-24",
        supersedes: decision.id, telegramUserId: sender, sourceRef: "https://t.me/c/1/91",
      });
      expect(replace.statusCode, replace.body).toBe(409);
      expect(replace.json().reason).toBe("owner_decision");
    }

    // The door: a sale with an active decision names it; then it replaces it.
    const again = await call("sale.decide", { transactionId: sale, kind: "exclude", note: "никому" });
    expect(again.statusCode, again.body).toBe(409);
    expect(again.json().reason).toBe("decision_exists");
    const replaced = await call("sale.decide", { transactionId: sale, kind: "exclude", note: "никому", supersedes: decision.id });
    expect(replaced.statusCode, replaced.body).toBe(200);
    const cancelled = await call("sale.cancel", { decisionId: replaced.json().result.decision.id, note: "по правилу" });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(cancelled.json().result.decision.status).toBe("cancelled");
  });

  it("never cancels Gengar's verdict at the owner's door: the owner decides over it instead", async (context) => {
    if (!testDb) return context.skip();
    // A cancel would leave its dispute decided by nothing, the move it replaced gone and an appeal against it hanging.
    const sale = await bellasSale("tx-owner-door-verdict", 6_000);
    const verdict = (await insertSaleDecision(app.db, {
      transactionId: sale, pageId: pageOne, kind: "split", shares: [{ userId: anna, percent: 100 }], pot: null, outcome: "first", ruleHome: "shift", note: "вела Анна",
      decidedByUserId: null, decidedAt: new Date(), saidBy: "Генгар", source: "agent", ledgerDecisionId: null, ledgerRef: null, line: 2,
    }, new Date()))!;
    const cancel = await call("sale.cancel", { decisionId: verdict.id, note: "передумал" });
    expect(cancel.statusCode, cancel.body).toBe(409);
    expect(cancel.json().reason).toBe("verdict");
    expect((await testDb.pool.query("select line, state from sale_owner_decisions where id = $1", [verdict.id])).rows[0]).toEqual({ line: 2, state: "active" });
    const over = await call("sale.decide", { transactionId: sale, kind: "owner", shares: [{ person: "bella", percent: 100 }], note: "вела Белла", supersedes: verdict.id });
    expect(over.statusCode, over.body).toBe(200);
  });

  it("keeps the owner's word said in Telegram final at the bot door, and leaves an open dispute to Workboard", async (context) => {
    if (!testDb) return context.skip();
    // A decision recorded from the owner's own message is line 3 (the sale game): final at the bot door, his own message
    // included — he changes it in Workboard or through his own door.
    const said = await bellasSale("tx-owner-door-2", 8_000);
    const recorded = await asWriter("/api/v1/agent/sale-decisions", {
      transactionId: said, kind: "owner", shares: [{ person: "bella", percent: 100 }], saidBy: "владелец", saidAt: "2026-11-24",
      telegramUserId: OWNER_TG, sourceRef: "https://t.me/c/1/92",
    });
    expect(recorded.statusCode, recorded.body).toBe(200);
    const byStranger = await asWriter("/api/v1/agent/sale-decisions/cancel", { decisionId: recorded.json().decision.id, note: "x", telegramUserId: SENDER_B, sourceRef: "https://t.me/c/1/93" });
    expect(byStranger.statusCode).toBe(409);
    const byOwner = await asWriter("/api/v1/agent/sale-decisions/cancel", { decisionId: recorded.json().decision.id, note: "передумал", telegramUserId: OWNER_TG, sourceRef: "https://t.me/c/1/94" });
    expect(byOwner.statusCode, byOwner.body).toBe(409);
    expect(byOwner.json().reason).toBe("owner_decision");
    expect((await testDb.pool.query("select line, state from sale_owner_decisions where id = $1", [recorded.json().decision.id])).rows[0]).toEqual({ line: 3, state: "active" });

    // An open question of the sale: the door does not decide over it; it closes it once.
    const disputed = await bellasSale("tx-owner-door-3", 5_000);
    const asked = await asWriter("/api/v1/agent/sale-questions", {
      transactionId: disputed, askedOf: "owner", people: ["anna", "bella"], question: "Чья продажа?", askedAt: "2026-11-24",
      telegramUserId: SENDER_B, sourceRef: "https://t.me/c/1/95",
    });
    expect(asked.statusCode, asked.body).toBe(200);
    const questionId = asked.json().question.id as number;
    const refused = await call("sale.decide", { transactionId: disputed, kind: "owner", shares: [{ person: "anna", percent: 100 }], note: "моё слово" });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().reason).toBe("open_dispute");
    expect(await count("select count(*) as n from sale_owner_decisions where transaction_id = $1", [disputed])).toBe(0);
    expect((await call("sale.show", { transactionId: disputed })).json().result.openDispute).toBe(true);
    await testDb.pool.query("alter table audit_events add constraint fixture_close_audit check (event_type <> 'sale.question_closed') not valid");
    try {
      expect((await call("sale.close", { questionId, note: "fixture" })).statusCode).toBe(500);
      expect((await testDb.pool.query("select closed_at from sale_claims where id = $1", [questionId])).rows[0].closed_at).toBeNull();
    } finally {
      await testDb.pool.query("alter table audit_events drop constraint fixture_close_audit");
    }
    const closed = await call("sale.close", { questionId, note: "разобрались сами" });
    expect(closed.statusCode, closed.body).toBe(200);
    expect(closed.json().result.question.status).toBe("closed");
    const closeAudit = await testDb.pool.query("select metadata from audit_events where event_type = 'sale.question_closed'");
    expect(closeAudit.rows).toEqual([{ metadata: expect.objectContaining({ questionId, agentKeyId: ownerKeyId, onBehalfOfUserId: boss, reason: WHY }) }]);
    const twice = await call("sale.close", { questionId, note: "ещё раз" });
    expect(twice.statusCode).toBe(409);
    expect(twice.json().reason).toBe("question_closed");
    // A person the shares name must be a live person of the registry.
    const stranger = await call("sale.decide", { transactionId: disputed, kind: "owner", shares: [{ person: "t-boss", percent: 100 }], note: "x" });
    expect(stranger.statusCode, stranger.body).toBe(400);
  });

  it("manages live Workboard pots (list, create, show, update, preview, post, reverse, close) with pure reads, live isolation, and audit", async (context) => {
    if (!testDb) return context.skip();
    // Turn pots switch on and insert a pot sale on mia-1 + a test-realm pot that must stay invisible (404).
    await testDb.pool.query(
      "insert into pots_switch (id, pots_from, set_by, set_at) values (true, '2026-11-18', 'test', now()) on conflict (id) do update set pots_from = '2026-11-18'",
    );
    const tModel = Number((await testDb.pool.query("insert into models (slug, name, is_test) values ('sandbox-door-m', 'Sandbox Door', true) returning id")).rows[0].id);
    const tPage = (await createFanslyPage(app.db, { modelId: tModel, label: "test-door-1" }))!.id;
    await testDb.pool.query(
      `insert into pots (code, name, model_id, page_ids, intake_reasons, opens_on, participants_mode, participants, formula, auto_post, state)
       values ('test-door-pot', 'Test Door Pot', $1, array[$2]::bigint[], array[]::text[], '2026-11-18',
         'listed', '[]'::jsonb, '{"kind":"equal","params":{}}'::jsonb, false, 'open')`,
      [tModel, tPage],
    );

    const potSale = Number((await testDb.pool.query(
      `insert into transactions (platform_account_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
         gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, platform_fee_mills, occurred_at, source, currency)
       values ($1, 'tx-owner-door-pot-1', 'tip', 'tip', 'posted', 'ok', 60000, 60000, 60000, 0, '2026-11-20T12:00:00+03:00', 'fansly:rest', 'USD')
       returning id`,
      [pageOne],
    )).rows[0].id);
    await testDb.pool.query(
      `insert into sale_homes (transaction_id, page_id, occurred_at, net_mills, home, reason, pot, shares, rule_version, computed_at)
       values ($1, $2, '2026-11-20T12:00:00+03:00', 60000, 'pot', 'decision', 'door-event', '[]'::jsonb, 'test', now())`,
      [potSale, pageOne],
    );

    // 1. pot.create (live model + page label) + audit provenance
    const created = await call("pot.create", {
      code: "door-event",
      name: "Door Event",
      modelSlug: "mia",
      pageLabels: ["mia-1"],
      intakeReasons: [],
      opensOn: "2026-11-18",
      closesOn: null,
      participantsMode: "listed",
      participants: [
        { personCode: "anna", fromDay: "2026-11-18", toDay: null },
        { personCode: "bella", fromDay: "2026-11-18", toDay: null },
      ],
      formula: { kind: "equal", params: {} },
      autoPost: false,
    });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json().result.pot).toMatchObject({ code: "door-event", balanceMills: 60_000, state: "open" });

    const createAudit = await testDb.pool.query(
      "select actor_user_id, source, metadata from audit_events where event_type = 'pot.created' order by id desc limit 1",
    );
    expect(Number(createAudit.rows[0].actor_user_id)).toBe(boss);
    expect(createAudit.rows[0]).toMatchObject({ source: "owner_agent", metadata: { code: "door-event", actorAgentKeyId: ownerKeyId } });

    // 2. pot.update
    const updated = await call("pot.update", { code: "door-event", name: "Door Event Updated" });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json().result.pot.name).toBe("Door Event Updated");

    // 3. Pure reads (pot.list, pot.show, pot.preview) write NOTHING to pot_distributions or matters, and never see test pots!
    const distCountBefore = await count("select count(*) as n from pot_distributions");
    const mattersBefore = await count("select count(*) as n from matters");
    const listed = await call("pot.list", {});
    expect(listed.statusCode, listed.body).toBe(200);
    const listCodes = (listed.json().result.pots as Array<{ code: string }>).map((p) => p.code);
    expect(listCodes).toContain("door-event");
    expect(listCodes).not.toContain("test-door-pot");
    expect(listed.json().result).not.toHaveProperty("legacyArchive");

    const shown = await call("pot.show", { code: "door-event" });
    expect(shown.statusCode, shown.body).toBe(200);
    expect(shown.json().result.pot.balanceMills).toBe(60_000);
    expect((await call("pot.show", { code: "test-door-pot" })).statusCode).toBe(404);

    const previewed = await call("pot.preview", { code: "door-event", day: "2026-11-20" });
    expect(previewed.statusCode, previewed.body).toBe(200);
    expect(previewed.json().result).toMatchObject({
      baseMills: 60_000,
      error: null,
      lines: [
        { personCode: "anna", baseMills: 30_000 },
        { personCode: "bella", baseMills: 30_000 },
      ],
    });
    expect(await count("select count(*) as n from pot_distributions")).toBe(distCountBefore);
    expect(await count("select count(*) as n from matters")).toBe(mattersBefore);

    // 4. pot.post -> writes distribution + audit provenance
    await testDb.pool.query("alter table audit_events add constraint fixture_post_audit check (event_type <> 'pot.distribution_posted') not valid");
    try {
      const failed = await call("pot.post", { code: "door-event", day: "2026-11-20" });
      expect(failed.statusCode).toBe(500);
      expect(await count("select count(*) as n from pot_distributions")).toBe(distCountBefore);
    } finally {
      await testDb.pool.query("alter table audit_events drop constraint fixture_post_audit");
    }
    const postingKey = await issueOwnerAgentKey(app, { name: "fixture-post", ownerLogin: "boss", expiresInDays: 7 }, AUDIT);
    const posted = await call("pot.post", { code: "door-event", day: "2026-11-20" }, { key: postingKey.token });
    expect(posted.statusCode, posted.body).toBe(200);
    const distId = posted.json().result.distribution.id as number;
    expect(posted.json().result.distribution.baseMills).toBe(60_000);

    const attribution = await testDb.pool.query("select agent_key_id::int as key, posted_by_user_id::int as owner from pot_distributions where id = $1", [distId]);
    expect(attribution.rows).toEqual([{ key: postingKey.key.id, owner: boss }]);

    // 5. pot.reverse -> reverses distribution + audit provenance
    const reversed = await call("pot.reverse", { distributionId: distId, reason: "перерасчёт владельца" });
    expect(reversed.statusCode, reversed.body).toBe(200);
    expect(reversed.json().result.distribution.reversedReason).toBe("перерасчёт владельца");

    // 6. pot.close -> closes live pot; test pot returns 404
    expect((await call("pot.close", { code: "test-door-pot" })).statusCode).toBe(404);
    const closedPot = await call("pot.close", { code: "door-event" });
    expect(closedPot.statusCode, closedPot.body).toBe(200);
    expect(closedPot.json().result.pot.state).toBe("closed");

    // Verify all pot write audit events recorded owner + key provenance
    const potAuditTypes = (await testDb.pool.query(
      "select event_type, source, actor_user_id, metadata from audit_events where event_type like 'pot.%' order by id asc",
    )).rows;
    expect(potAuditTypes.map((r) => r.event_type)).toEqual([
      "pot.created", "pot.updated", "pot.distribution_posted", "pot.distribution_reversed", "pot.closed",
    ]);
    for (const row of potAuditTypes) {
      expect(row.source).toBe("owner_agent");
      expect(Number(row.actor_user_id)).toBe(boss);
      const keyId = row.event_type === "pot.distribution_posted" ? postingKey.key.id : ownerKeyId;
      expect(row.metadata).toMatchObject({ agentKeyId: keyId, actorAgentKeyId: keyId, onBehalfOfUserId: boss, reason: WHY });
    }
    await testDb.pool.query("delete from agent_keys where id = $1", [postingKey.key.id]);
    const detached = await testDb.pool.query("select agent_key_id, reversed_at from pot_distributions where id = $1", [distId]);
    expect(detached.rows).toEqual([{ agent_key_id: null, reversed_at: expect.any(Date) }]);
  });

  it("never adds a sale to a previously submitted report: the share waits for the person's next shift", async (context) => {
    if (!testDb) return context.skip();
    const shift = await insertShift(anna, "2026-11-15T07:00:00Z", "2026-11-15T15:00:00Z");
    const report = await handInAndConfirm(asSession, "anna", shift);
    const transactionId = await bellasSale("fixture-added-line", 400);
    await testDb.pool.query("update transactions set occurred_at = $1 where id = $2", [`${report.shift.reportDate}T12:00:00Z`, transactionId]);
    const versionsBefore = (await testDb.pool.query("select count(*)::int as n from shift_handin_versions v join shift_handins h on h.id = v.handin_id where h.shift_id = $1", [shift])).rows[0].n;
    const { token } = await issueOwnerAgentKey(app, { name: "fixture-delivery", ownerLogin: "boss", expiresInDays: 7 }, AUDIT);
    const result = await call("sale.decide", { transactionId, kind: "owner", shares: [{ person: "anna", percent: 100 }], note: "fixture" }, { key: token });
    expect(result.statusCode, result.body).toBe(200);
    // The closed report stays as it was (the sale game, rule 3): no version, no settled event; the delivery waits.
    const versionsAfter = (await testDb.pool.query("select count(*)::int as n from shift_handin_versions v join shift_handins h on h.id = v.handin_id where h.shift_id = $1", [shift])).rows[0].n;
    expect(versionsAfter).toBe(versionsBefore);
    const event = await testDb.pool.query(`select e.id from object_events e join shift_handins h on e.object_id = h.id::text
      where h.shift_id = $1 and e.event = 'shift_report.settled' and e.changes->>'transactionId' = $2`, [shift, String(transactionId)]);
    expect(event.rows).toEqual([]);
    const delivery = await testDb.pool.query(`select x.state, x.shift_id from sale_decision_deliveries x join sale_owner_decisions d on d.id = x.decision_id
      where d.transaction_id = $1 and d.state = 'active'`, [transactionId]);
    expect(delivery.rows).toEqual([{ state: "pending", shift_id: null }]);
  });

  it("decides an open dispute as Workboard's window does, in halves, naming the key; sale.decide points to it", async (context) => {
    if (!testDb) return context.skip();
    // anna's shift of the last hours: bella's sale is a line of her draft; she takes it, bella says «Не согласен».
    const shift = await insertShift(anna, new Date(Date.now() - 3 * 3_600_000).toISOString(), new Date(Date.now() - 30 * 60_000).toISOString());
    const sale = await bellasSale("tx-owner-door-dispute", 16_001);
    const said = await asSession("anna", "PUT", `/api/v1/shift-reports/${shift}/lines/${sale}`, { statement: "mine", note: "чат вела я" });
    expect(said.statusCode, said.body).toBe(200);
    await handInAndConfirm(asSession, "anna", shift);
    await runSaleClaims(app);
    const claimId = Number((await testDb.pool.query("select id from sale_claims where transaction_id = $1 and kind = 'claim'", [sale])).rows[0].id);
    const disagreed = await asSession("bella", "POST", `/api/v1/sale-claims/${claimId}/answer`, { answer: "disagree" });
    expect(disagreed.statusCode, disagreed.body).toBe(200);
    expect((await call("sale.show", { transactionId: sale })).json().result).toMatchObject({ openDispute: true, claims: [{ id: claimId, kind: "claim", state: "owner" }] });

    // sale.decide does not decide over it: it names the command that does.
    const refused = await call("sale.decide", { transactionId: sale, kind: "owner", shares: [{ person: "anna", percent: 100 }], note: "моё слово" });
    expect([refused.statusCode, refused.json().reason]).toEqual([409, "open_dispute"]);
    expect(refused.json().message).toContain("hub owner sale dispute");
    // The sides the agent read are not the dispute's: nothing written.
    const stale = await call("sale.dispute", { transactionId: sale, outcome: "split", shares: [{ person: "anna", percent: 50 }, { person: "bella", percent: 50 }], sides: ["anna", "vera"], note: "вели вдвоём" });
    expect([stale.statusCode, stale.json().reason]).toEqual([409, "sides_changed"]);
    expect(await count("select count(*) as n from sale_owner_decisions where transaction_id = $1", [sale])).toBe(0);

    const decided = await call("sale.dispute", {
      transactionId: sale, outcome: "split", shares: [{ person: "bella", percent: 50 }, { person: "anna", percent: 50 }], sides: ["bella", "anna"], note: "вели вдвоём",
    });
    expect(decided.statusCode, decided.body).toBe(200);
    expect(decided.json().result).toEqual({
      decided: true, decision: expect.objectContaining({ kind: "split", source: "dispute" }), versions: [{ shiftId: shift, version: expect.any(Number) }],
    });
    // The dispute's decision, as Workboard's, with the owner and the key.
    const decision = await testDb.pool.query(
      "select kind, outcome, source, note, shares, decided_by_user_id::int as owner, agent_key_id::int as key from sale_owner_decisions where transaction_id = $1", [sale],
    );
    expect(decision.rows).toEqual([expect.objectContaining({ kind: "split", outcome: "half", source: "dispute", note: "вели вдвоём", owner: boss, key: ownerKeyId })]);
    expect([...decision.rows[0].shares].sort((a: { userId: number }, b: { userId: number }) => a.userId - b.userId))
      .toEqual([anna, bella].sort((a, b) => a - b).map((userId) => expect.objectContaining({ userId, percent: 50 })));
    expect((await testDb.pool.query("select state from sale_claims where id = $1", [claimId])).rows[0].state).toBe("decided");
    // anna's report: her half, settled by the owner, the owner's own Workboard version; its history names the key.
    const version = await testDb.pool.query(
      `select v.door, v.actor_user_id::int as actor, v.agent_key_id, line from shift_handins h join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version
         cross join lateral jsonb_array_elements(v.lines) line where h.shift_id = $1 and (line ->> 'transactionId')::bigint = $2`, [shift, sale],
    );
    expect(version.rows[0]).toMatchObject({ door: "workboard", actor: boss, agent_key_id: null, line: { amountMills: anna < bella ? 8_001 : 8_000, disputed: false, settled: "owner" } });
    const event = await testDb.pool.query(`select e.door, e.actor_user_id, e.actor_agent_key_id::int as key, e.on_behalf_of_user_id::int as owner from object_events e
      join shift_handins h on e.object_id = h.id::text where h.shift_id = $1 and e.event = 'shift_report.settled' and e.changes->>'transactionId' = $2`, [shift, String(sale)]);
    expect(event.rows.at(-1)).toEqual({ door: "api", actor_user_id: null, key: ownerKeyId, owner: boss });
    // Decided: the window's own check refuses it again.
    const again = await call("sale.dispute", { transactionId: sale, outcome: "nobody", note: "передумал" });
    expect([again.statusCode, again.json().reason]).toEqual([409, "claim_closed"]);
  });

  it("decides a sale into a Workboard pot that covers its day, and refuses it on a day no pot covers", async (context) => {
    if (!testDb) return context.skip();
    await testDb.pool.query(
      "insert into pots_switch (id, pots_from, set_by, set_at) values (true, '2026-11-18', 'test', now()) on conflict (id) do update set pots_from = '2026-11-18'",
    );
    const created = await call("pot.create", {
      code: "door-pot-days", name: "Door Pot Days", modelSlug: "mia", pageLabels: ["mia-1"], intakeReasons: [], opensOn: "2026-11-25", closesOn: null,
      participantsMode: "listed", participants: [{ personCode: "anna", fromDay: "2026-11-25", toDay: null }], formula: { kind: "equal", params: {} }, autoPost: false,
    });
    expect(created.statusCode, created.body).toBe(200);
    // A sale of 2026-11-20: Workboard's pots rule it (pots_from is 2026-11-18), and the pot opens only on the 25th.
    const early = await bellasSale("tx-owner-door-pot-early", 7_000);
    for (const table of ["transactions", "sale_homes"]) {
      await testDb.pool.query(`update ${table} set occurred_at = '2026-11-20T12:00:00+03:00' where ${table === "transactions" ? "id" : "transaction_id"} = $1`, [early]);
    }
    const uncovered = await call("sale.decide", { transactionId: early, kind: "pot", pot: "door-pot-days", note: "в общак" });
    expect([uncovered.statusCode, uncovered.json().reason]).toEqual([409, "pot_not_covered"]);
    expect(await count("select count(*) as n from sale_owner_decisions where transaction_id = $1", [early])).toBe(0);
    // A pot's decision has no shares; only a pot's names a pot.
    expect((await call("sale.decide", { transactionId: early, kind: "pot", pot: "door-pot-days", shares: [{ person: "anna", percent: 100 }], note: "x" })).statusCode).toBe(400);
    expect((await call("sale.decide", { transactionId: early, kind: "exclude", pot: "door-pot-days", note: "x" })).statusCode).toBe(400);

    // A sale of today: the pot covers it.
    const covered = await bellasSale("tx-owner-door-pot-today", 9_000);
    const decided = await call("sale.decide", { transactionId: covered, kind: "pot", pot: "door-pot-days", note: "чаевые под постом" });
    expect(decided.statusCode, decided.body).toBe(200);
    expect(decided.json().result.decision).toMatchObject({ kind: "pot", pot: "door-pot-days", shares: [], source: "agent" });
    const row = await testDb.pool.query(
      "select kind, pot, shares, decided_by_user_id::int as owner, agent_key_id::int as key from sale_owner_decisions where id = $1", [decided.json().result.decision.id],
    );
    expect(row.rows).toEqual([{ kind: "pot", pot: "door-pot-days", shares: [], owner: boss, key: ownerKeyId }]);
  });

  // ── The door after its review (PR #1546 follow-up): what a slip of the agent could misroute ──

  /** A key of its own for each case below: the door counts a key's calls a minute. */
  const deskOf = async (name: string) => {
    const issued = await issueOwnerAgentKey(app, { name, ownerLogin: "boss", expiresInDays: 7 }, AUDIT);
    return { keyId: issued.key.id, call: (op: string, args: Record<string, unknown>) => call(op, args, { key: issued.token }) };
  };

  /** A question of the owner on a sale, written as the ledger's import writes one: `claimant` asked, `state` now. */
  const question = async (sale: number, claimant: number, state: "owner" | "decided") => Number((await testDb!.pool.query(
    "insert into sale_claims (transaction_id, page_id, kind, claimant_user_id, claimed_at, state) values ($1, $2, 'imported', $3, now(), $4) returning id",
    [sale, pageOne, claimant, state],
  )).rows[0].id);
  /** bella's «в общак» on a sale of her report (her mark, as the board writes it): an offer of the pot. */
  const potOffer = async (sale: number) => {
    const handin = await testDb!.pool.query(
      "insert into shift_handins (shift_id, user_id, report_date) values ($1, $2, '2026-11-10') on conflict (shift_id) do update set shift_id = excluded.shift_id returning id",
      [shiftB, bella],
    );
    await testDb!.pool.query("insert into shift_handin_marks (handin_id, transaction_id, statement, note, updated_by_user_id) values ($1, $2, 'pot', 'фан общий', $3)",
      [handin.rows[0].id, sale, bella]);
    return Number(handin.rows[0].id);
  };
  const decisionsOf = (sale: number) => testDb!.pool.query(
    "select id::int as id, kind, pot, shares, state, source, decided_by_user_id::int as owner, agent_key_id::int as key from sale_owner_decisions where transaction_id = $1 order by id",
    [sale],
  ).then((result) => result.rows);
  const claimState = async (id: number) => (await testDb!.pool.query("select state, decision_id::int as decision, close_note from sale_claims where id = $1", [id])).rows[0];

  it("puts a sale into a pot only by a real pot's code: never the rule's marker, and before pots_from the ledger's slug", async (context) => {
    if (!testDb) return context.skip();
    const desk = await deskOf("fixture-review-pots");
    const door = desk.call;
    // Workboard's pots rule from 2026-11-18: «obshak» named is refused, it never picks another pot of the page.
    const hubEra = await bellasSale("tx-door-marker-hub", 6_000);
    const marker = await door("sale.decide", { transactionId: hubEra, kind: "pot", pot: "obshak", note: "в общак" });
    expect([marker.statusCode, marker.json().reason]).toEqual([409, "pot_not_covered"]);
    expect(await decisionsOf(hubEra)).toEqual([]);

    // A day before pots_from: the pot is the ledger's; with no slug named, the sale's own marker is no pot.
    await testDb.pool.query("update pots_switch set pots_from = '2099-01-01'");
    try {
      const sale = await bellasSale("tx-door-marker-ledger", 6_500);
      await testDb.pool.query("update sale_homes set home = 'pot', reason = 'post_tip', pot = 'obshak', shares = '[]'::jsonb where transaction_id = $1", [sale]);
      const named = await door("sale.decide", { transactionId: sale, kind: "pot", pot: "obshak", note: "в общак" });
      expect([named.statusCode, named.json().reason], named.body).toEqual([409, "pot_not_covered"]);
      await question(sale, anna, "owner");
      for (const args of [
        { transactionId: sale, outcome: "pot", note: "остаётся в общаке" },
        { transactionId: sale, outcome: "pot", pot: "obshak", note: "остаётся в общаке" },
      ]) {
        const refused = await door("sale.dispute", args);
        expect([refused.statusCode, refused.json().reason], refused.body).toEqual([409, "pot_not_covered"]);
      }
      expect(await decisionsOf(sale)).toEqual([]);

      // The sale's own real pot is the ledger's to confirm, as a slug named is.
      const asked: string[] = [];
      const ledger = (found: boolean) => (async (url: URL | RequestInfo) => {
        asked.push(String(url));
        return found
          ? new Response(JSON.stringify({ pot: { slug: "dragon", name: "Dragon", model: "mia", pages: ["mia-1"], starts_at: "2026-11-01", ends_at: null,
            status: "open", sales: 0, net_micros: 0, participants: [] }, sales: [], totals: [] }), { status: 200 })
          : new Response("{}", { status: 404 });
      }) as typeof fetch;
      const connected = { ...app, config: { ...app.config, ledgerPayoutsKey: "fixture-ledger-key" } };
      const own = { pageId: pageOne, pageLabel: "mia-1", day: "2026-11-27", requestedPot: null, fallbackHomePot: "dragon", fallbackReason: "decision", isTest: false };
      await expect(validatePotDecisionTarget(connected, own, { fetchImpl: ledger(false) })).rejects.toMatchObject({ statusCode: 409, reason: "pot_not_covered" });
      await expect(validatePotDecisionTarget(connected, own, { fetchImpl: ledger(true) })).resolves.toEqual({ era: "ledger", potCode: "dragon" });
      expect(asked.map((url) => new URL(url).pathname)).toEqual(["/v1/pots/dragon", "/v1/pots/dragon"]);
      // No real code at all: refused before any ledger call; Workboard's own press alone keeps the marker for the ledger to ask about.
      const none = { ...own, fallbackHomePot: "obshak" };
      await expect(validatePotDecisionTarget(connected, none, { fetchImpl: ledger(true) })).rejects.toMatchObject({ reason: "pot_not_covered" });
      await expect(validatePotDecisionTarget(connected, none, { fetchImpl: ledger(true), ledgerMarker: true })).resolves.toEqual({ era: "ledger", potCode: "obshak" });
      expect(asked).toHaveLength(2);
    } finally {
      await testDb.pool.query("update pots_switch set pots_from = '2026-11-18'");
    }
  });

  it("decides by people, never by place: no first, second or half; a closed claim decides nothing; a standing decision is named", async (context) => {
    if (!testDb) return context.skip();
    const desk = await deskOf("fixture-review-people");
    const door = desk.call;
    const sale = await bellasSale("tx-door-by-people", 8_000);
    const closed = await question(sale, anna, "decided");
    const open = await question(sale, anna, "owner");
    for (const outcome of ["first", "second", "half"]) {
      const refused = await door("sale.dispute", { transactionId: sale, outcome, note: "x" });
      expect([refused.statusCode, refused.json().reason], outcome).toEqual([400, "owner_agent_args"]);
    }
    // The claim named is closed: nothing decided, the open one waits.
    const stale = await door("sale.dispute", { claimId: closed, outcome: "nobody", note: "никому" });
    expect([stale.statusCode, stale.json().reason]).toEqual([409, "claim_closed"]);
    expect(await decisionsOf(sale)).toEqual([]);
    expect((await claimState(open)).state).toBe("owner");

    // The window as the door reads it: sides by person, the answers it takes, what each gives.
    const shown = await door("sale.dispute.show", { transactionId: sale });
    expect(shown.statusCode, shown.body).toBe(200);
    const window = shown.json().result;
    expect([...window.sides].sort()).toEqual(["anna", "bella"]);
    expect(window.outcomes.map((one: { outcome: string; shares: Array<{ person: string }> }) => `${one.outcome}:${one.shares.map((share) => share.person).join("+")}`).sort())
      .toEqual(["dismiss:", "give:anna", "give:bella", "nobody:", "rule:", "split:anna+bella"]);
    expect(window).toMatchObject({ potOffer: null, decision: null, claims: expect.arrayContaining([expect.objectContaining({ id: open, state: "owner", claimant: "anna" })]) });

    // A person who is no side is refused with the way to do it; so are shares the window has no button for.
    const stranger = await door("sale.dispute", { transactionId: sale, outcome: "give", shares: [{ person: "vera", percent: 100 }], note: "x" });
    expect([stranger.statusCode, stranger.json().reason]).toEqual([409, "not_a_side"]);
    expect(stranger.json().message).toContain("--over-dispute");
    const uneven = await door("sale.dispute", { transactionId: sale, outcome: "split", shares: [{ person: "anna", percent: 70 }, { person: "bella", percent: 30 }], note: "x" });
    expect([uneven.statusCode, uneven.json().reason]).toEqual([400, "bad_decision"]);

    // The open claim named: decided; the answer names the decision.
    const given = await door("sale.dispute", { claimId: open, outcome: "give", shares: [{ person: "anna", percent: 100 }], sides: ["bella", "anna"], note: "чат вела anna" });
    expect(given.statusCode, given.body).toBe(200);
    const first = given.json().result.decision as { id: number };
    expect(given.json().result).toMatchObject({ decided: true, decision: { kind: "owner", shares: [{ person: "anna", percent: 100 }], source: "dispute" } });
    expect(await claimState(open)).toMatchObject({ state: "decided", decision: first.id });

    // A new question over the standing decision: an answer that writes one names it, else 409 and nothing replaced.
    const later = await question(sale, anna, "owner");
    const unnamed = await door("sale.dispute", { transactionId: sale, outcome: "nobody", note: "никому" });
    expect([unnamed.statusCode, unnamed.json().reason]).toEqual([409, "decision_exists"]);
    expect((await door("sale.dispute", { transactionId: sale, outcome: "nobody", supersedes: first.id + 1000, note: "никому" })).json().reason).toBe("decision_exists");
    expect((await door("sale.dispute.show", { transactionId: sale })).json().result.decision).toMatchObject({ id: first.id });
    const named = await door("sale.dispute", { transactionId: sale, outcome: "nobody", supersedes: first.id, note: "никому" });
    expect(named.statusCode, named.body).toBe(200);
    expect(named.json().result.decision).toMatchObject({ kind: "exclude" });
    expect((await decisionsOf(sale)).map((one) => [one.id, one.kind, one.state])).toEqual([[first.id, "split", "superseded"], [named.json().result.decision.id, "nobody", "active"]]);
    expect((await claimState(later)).state).toBe("decided");

    // rule and dismiss keep the owner's line on the question, never in the audit row.
    const asked = await bellasSale("tx-door-dismiss-note", 3_000);
    const dismissed = await question(asked, anna, "owner");
    const done = await door("sale.dispute", { transactionId: asked, outcome: "dismiss", note: "строка владельца про фана" });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().result).toMatchObject({ decided: false, decision: null });
    expect(await claimState(dismissed)).toMatchObject({ state: "decided", close_note: "строка владельца про фана" });
    const audit = await testDb.pool.query("select metadata from audit_events where event_type = 'sale.dispute_closed' and metadata->>'transactionId' = $1", [String(asked)]);
    expect(audit.rows).toEqual([{ metadata: expect.objectContaining({ claimIds: [dismissed], outcome: "dismiss", agentKeyId: desk.keyId, onBehalfOfUserId: boss }) }]);
    expect(JSON.stringify(audit.rows)).not.toContain("строка владельца");
  });

  it("decides over an open dispute in one step, with any live people and shares, as the owner through the key", async (context) => {
    if (!testDb) return context.skip();
    const desk = await deskOf("fixture-review-over");
    const door = desk.call;
    await createUserAccount(app, { username: "cora", role: "chatter" }, AUDIT);
    const cora = await fixtureUserId(app, "cora");
    const made = await asSession("boss", "POST", "/api/v1/admin/people", { code: "cora", displayName: "cora", state: "working", role: "chatter", logins: { add: [cora] } });
    expect(made.statusCode, made.body).toBe(200);
    const sale = await bellasSale("tx-door-over-dispute", 10_000);
    const one = await question(sale, anna, "owner");
    const two = await question(sale, bella, "owner");
    const split = { transactionId: sale, kind: "split", shares: [{ person: "anna", percent: 70 }, { person: "cora", percent: 30 }], note: "вели anna и cora" };
    const refused = await door("sale.decide", split);
    expect([refused.statusCode, refused.json().reason]).toEqual([409, "open_dispute"]);
    expect(refused.json().message).toContain("hub owner sale dispute");
    expect(refused.json().message).toContain("--over-dispute");

    const decided = await door("sale.decide", { ...split, overDispute: true });
    expect(decided.statusCode, decided.body).toBe(200);
    const decision = decided.json().result.decision as { id: number };
    expect(decided.json().result.decision).toMatchObject({ kind: "split", source: "agent", shares: [{ person: "anna", percent: 70 }, { person: "cora", percent: 30 }] });
    expect(await decisionsOf(sale)).toEqual([expect.objectContaining({ id: decision.id, kind: "split", state: "active", owner: boss, key: desk.keyId })]);
    for (const claim of [one, two]) expect(await claimState(claim)).toMatchObject({ state: "decided", decision: decision.id });
    // Decided: a second one over it names it, as any decision.
    expect((await door("sale.decide", { transactionId: sale, kind: "exclude", note: "никому", overDispute: true })).json().reason).toBe("decision_exists");
  });

  it("shows an offer of the pot and never decides around it: answered by the dispute, or over it, the holder's word following with the key", async (context) => {
    if (!testDb) return context.skip();
    const desk = await deskOf("fixture-review-offer");
    const door = desk.call;
    const sale = await bellasSale("tx-door-offer-return", 7_000);
    const handin = await potOffer(sale);
    const shown = (await door("sale.show", { transactionId: sale })).json().result;
    expect(shown).toMatchObject({ openDispute: true, claims: [], potOffer: { person: "bella", note: "фан общий" } });
    const around = await door("sale.decide", { transactionId: sale, kind: "owner", shares: [{ person: "anna", percent: 100 }], note: "anna" });
    expect([around.statusCode, around.json().reason]).toEqual([409, "pot_offer_open"]);
    expect(around.json().message).toContain("hub owner sale dispute");
    const window = (await door("sale.dispute.show", { transactionId: sale })).json().result;
    expect(window).toMatchObject({ sides: ["bella"], potOffer: { person: "bella" } });
    expect(window.outcomes.map((one: { outcome: string }) => one.outcome)).toEqual(["pot", "return", "nobody"]);

    const mark = async (id: number, transactionId: number) => (await testDb!.pool.query(
      "select statement, updated_by_user_id::int as owner, updated_by_agent_key_id::int as key from shift_handin_marks where handin_id = $1 and transaction_id = $2",
      [id, transactionId],
    )).rows[0];
    const back = await door("sale.dispute", { transactionId: sale, outcome: "return", sides: ["bella"], note: "её продажа" });
    expect(back.statusCode, back.body).toBe(200);
    expect(back.json().result.decision).toMatchObject({ kind: "owner", shares: [{ person: "bella", percent: 100 }], source: "dispute" });
    expect(await mark(handin, sale)).toEqual({ statement: null, owner: boss, key: desk.keyId });

    // Over the offer: the decision whole, the holder's word withdrawn (the decision gives the sale), the key named.
    const other = await bellasSale("tx-door-offer-over", 7_500);
    await potOffer(other);
    const over = await door("sale.decide", { transactionId: other, kind: "owner", shares: [{ person: "anna", percent: 100 }], note: "anna", overDispute: true });
    expect(over.statusCode, over.body).toBe(200);
    expect(await mark(handin, other)).toEqual({ statement: null, owner: boss, key: desk.keyId });
    expect((await door("sale.show", { transactionId: other })).json().result).toMatchObject({ potOffer: null, openDispute: false });
  });

  it("counts a person of two logins as one side: given once, never split between their own logins", async (context) => {
    if (!testDb) return context.skip();
    const desk = await deskOf("fixture-review-logins");
    const door = desk.call;
    await createUserAccount(app, { username: "anna-second", role: "chatter" }, AUDIT);
    const second = await fixtureUserId(app, "anna-second");
    await testDb.pool.query("insert into person_logins (user_id, person_id) select $1, id from people where code = 'anna'", [second]);
    // anna asked about a sale the rule gives her other login: the window's sides are her two logins.
    const sale = await bellasSale("tx-door-two-logins", 9_000);
    await testDb.pool.query(
      `update sale_homes set shares = jsonb_build_array(jsonb_build_object('userId', $2::bigint, 'workRef', null, 'shiftId', null, 'percent', 100, 'mills', net_mills))
        where transaction_id = $1`, [sale, second],
    );
    await question(sale, anna, "owner");
    const window = (await door("sale.dispute.show", { transactionId: sale })).json().result;
    expect(window.sides).toEqual(["anna"]);
    expect(window.parties.map((party: { person: string; userId: number }) => [party.person, party.userId]).sort()).toEqual([["anna", anna], ["anna", second]].sort());
    expect(window.outcomes.map((one: { outcome: string }) => one.outcome).filter((outcome: string) => outcome === "give" || outcome === "split")).toEqual(["give"]);
    const halves = await door("sale.dispute", { transactionId: sale, outcome: "split", shares: [{ person: "anna", percent: 50 }, { person: "anna", percent: 50 }], note: "x" });
    expect([halves.statusCode, halves.json().reason]).toEqual([400, "bad_decision"]);
    const given = await door("sale.dispute", { transactionId: sale, outcome: "give", shares: [{ person: "anna", percent: 100 }], sides: ["anna"], note: "её" });
    expect(given.statusCode, given.body).toBe(200);
    expect((await decisionsOf(sale))[0].shares).toEqual([{ userId: anna, percent: 100 }]);
  });
});
