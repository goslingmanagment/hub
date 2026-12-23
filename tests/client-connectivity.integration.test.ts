import { createHash, randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clientBootstrapResponseSchema,
  diagReportSubmitResponseSchema,
  diagSessionResponseSchema,
  type ConnectivityReportV1,
  type DiagPreset,
} from "@agency_hub_core/contracts";
import {
  createModel,
  createOnlyFansPage,
  deleteExpiredConnectivity,
  getConnectivityReport,
  listConnectivityReports,
  listDiagTickets,
  revokeDiagTicket,
} from "@agency_hub_core/db";
import { createLogger, type AppConfig } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { assignPageToUser, createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { DIAG_REPORTS_PER_DAY, issueDiagTicket } from "../apps/runtime/src/services/client-connectivity.ts";
import { connectivityReport } from "./helpers/connectivity-report.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// Connection diagnostics (0482) on real rows: ChatGoose Doctor's door, one report per phase, what the database itself
// refuses, the nightly retention; and the bootstrap's offer of the OnlyFans poll, which is the ChatSpace tab's alone.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const AUDIT = { source: "cli" } as const;
const VPN_EGRESS = "198.51.100.10";
const CONNECTIVITY = {
  connectionDoctorEnabled: true,
  connectionDoctorVpnProbeEnabled: true,
  connectivityEdgeIpv4: "203.0.113.5",
  connectivityVpnProbe: { configVersion: "1", nodes: [{ node: "vpn-test", egressIps: [VPN_EGRESS], modes: [] }] },
} satisfies Partial<AppConfig>;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>>;
let firstId = 0;
let address = 0;
const log: string[] = [];

const rows = <Row extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  testDb!.pool.query<Row>(text, values).then((result) => result.rows);

/** Each caller has an address of its own: the door takes 30 requests a minute from one. */
const freshAddress = () => `192.0.2.${++address % 250}`;

type Headers = Record<string, string>;
function post(path: string, payload: unknown, code: string | null, headers: Headers = {}) {
  return server.inject({
    method: "POST",
    url: `/api/v1/diag/${path}`,
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": freshAddress(),
      ...(code === null ? {} : { authorization: `DiagTicket ${code}` }),
      ...headers,
    },
    payload: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
}
const session = (code: string | null, headers?: Headers, path = "session") => post(path, {}, code, headers);
const submit = (code: string, report: unknown, headers?: Headers) => post("reports", report, code, headers);

const issue = (over: { login?: string; guest?: string; preset?: DiagPreset; vpnNodes?: string[]; maxReports?: number } = {}) =>
  issueDiagTicket(app, {
    ...(over.guest === undefined ? { login: over.login ?? "first" } : { guest: over.guest }),
    preset: over.preset ?? "outage",
    vpnNodes: over.vpnNodes,
    maxReports: over.maxReports,
    origin: "cli",
    createdByUserId: null,
  });
const usedCount = async (id: number) => (await rows<{ used_count: number }>("select used_count from client_diag_tickets where id = $1", [id]))[0]!.used_count;
const kept = async () => (await rows<{ n: number }>("select count(*)::int as n from client_connectivity_reports"))[0]!.n;

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
  if (!testDb) return;
  app = createTestAppContext(testDb, {
    trustProxy: true,
    logger: createLogger("info", { write: (line: string) => void log.push(line) }),
  });
  for (const username of ["first", "gone", "chatspace-server"]) {
    await createUserAccount(app, { username, role: "chatter" }, AUDIT);
    await setUserPassword(app, { userId: await fixtureUserId(app, username), password: `${username}-secret` }, AUDIT);
  }
  firstId = await fixtureUserId(app, "first");
  for (const [code, login] of [["first", "first"], ["gone", "gone"]] as const) {
    await rows(
      `with one as (insert into people (code, display_name, role, state) values ($1, $2, 'chatter', 'working') returning id)
       insert into person_logins (user_id, person_id) select $3, id from one`,
      [code, `Person ${code}`, await fixtureUserId(app, login)],
    );
  }
  server = await buildApiServer(app);
  await server.ready();
});

beforeEach(async () => {
  if (!testDb) return;
  Object.assign(app.config, { isProduction: false, ...CONNECTIVITY });
  await rows("truncate client_diag_tickets, client_connectivity_reports, client_diag_vpn_slot_claims restart identity");
  await rows("delete from config_settings");
});

afterAll(async () => {
  await server?.close();
  await testDb?.stop();
});

describe("ChatGoose Doctor's door", () => {
  it("is shut until the owner opens it, and a broken stored switch shuts it under an env that says on", async () => {
    const { code } = await issue();
    expect((await session(code)).statusCode).toBe(200);
    await rows("insert into config_settings (key, value) values ('connectionDoctorEnabled', '\"true\"')");
    const refused = await session(code);
    expect(refused.statusCode).toBe(503);
    expect(refused.headers["cache-control"]).toBe("no-store");
    expect((await submit(code, connectivityReport())).statusCode).toBe(503);
    await rows("update config_settings set value = 'true'");
    expect((await session(code)).statusCode).toBe(200);
  });

  it("is a program's: no cookie, no origin, no query", async () => {
    const { code } = await issue();
    expect((await session(code, { cookie: "a=b" })).statusCode).toBe(403);
    expect((await session(code, { origin: "https://diag.gosling-agency.com" })).statusCode).toBe(403);
    log.length = 0;
    expect((await session(code, {}, `session?${code}`)).statusCode).toBe(404);
    expect(log.join("")).toContain("/api/v1/diag/session");
    expect(log.join("")).not.toContain(code);
  });

  it("answers in production on its own names alone, by the raw Host and never the forwarded one", async () => {
    const { code } = await issue();
    app.config.isProduction = true;
    for (const host of ["gosling-agency.ru", "diag.gosling-agency.com", "diag.gosling.agency"]) {
      expect((await session(code, { host })).statusCode, host).toBe(200);
    }
    for (const host of ["hub.gosling-agency.ru", "contentops.gosling-agency.ru", "203.0.113.9"]) {
      expect((await session(code, { host, "x-forwarded-host": "diag.gosling-agency.com" })).statusCode, host).toBe(404);
      expect((await submit(code, connectivityReport(), { host, "x-forwarded-host": "diag.gosling-agency.com" })).statusCode, host).toBe(404);
    }
  });

  it("gives every ticket that does not open one and the same 401", async () => {
    const bodies = new Set<string>();
    const refused = async (code: string | null, why: string, headers?: Headers) => {
      const response = await session(code, headers);
      expect(response.statusCode, why).toBe(401);
      bodies.add(response.body);
    };
    await refused(null, "none");
    await refused("CGD-0000-0000-0000", "unknown");
    await refused(null, "another scheme", { authorization: `Bearer ${(await issue()).code}` });

    const expired = await issue();
    await rows("update client_diag_tickets set created_at = now() - interval '8 days', expires_at = now() - interval '1 second' where id = $1", [expired.id]);
    await refused(expired.code, "expired");
    const revoked = await issue();
    expect(await revokeDiagTicket(app.db, revoked.id)).toBe(true);
    expect(await revokeDiagTicket(app.db, revoked.id)).toBe(false);
    await refused(revoked.code, "revoked");

    const { code } = await issue({ login: "gone" });
    expect((await session(code)).statusCode).toBe(200);
    await rows("update users set disabled_at = now() where username = 'gone'");
    await refused(code, "a disabled login");
    await rows("update users set disabled_at = null where username = 'gone'");
    await rows("update people set state = 'left' where code = 'gone'");
    await refused(code, "a person that left");
    await expect(issue({ login: "gone" })).rejects.toThrow("not on the team");
    await rows("update people set state = 'working' where code = 'gone'");
    expect((await session(code)).statusCode).toBe(200);
    expect(bodies.size).toBe(1);
  });

  it("tells the program whose the ticket is and what to check; the VPN by name only, and only when it is offered", async () => {
    const { code } = await issue({ preset: "vpn", vpnNodes: ["vpn-test"] });
    await rows(
      `insert into device_tokens (user_id, token_digest, key_prefix, expires_at, client_profile, last_client_version, last_used_at)
       values ($1, 'digest', 'prefix', now() + interval '1 day', 'chat-extension', 'chat-extension/3.33.9', '2026-12-22T09:00:00Z')`,
      [firstId],
    );
    const read = async (headers?: Headers) => diagSessionResponseSchema.strict().parse((await session(code, headers)).json());
    expect(await read({ "x-forwarded-for": VPN_EGRESS })).toMatchObject({
      subject: { kind: "user", name: "Person first" }, preset: "vpn", suites: ["ab_vpn", "vpnprobe"], edgeIPv4: "203.0.113.5",
      chatgooseSeen: { version: "chat-extension/3.33.9", lastSeenAt: "2026-12-22T09:00:00.000Z" },
      vpnNodes: ["vpn-test"], vpnAgencyEgress: "vpn-test", reportsLeft: 200,
    });
    app.config.connectionDoctorVpnProbeEnabled = false;
    expect(await read()).toMatchObject({ suites: ["ab_vpn"], vpnNodes: [], vpnAgencyEgress: null });

    const guest = await issue({ guest: "Кандидат", preset: "onboarding" });
    expect((await session(guest.code)).json()).toMatchObject({ subject: { kind: "guest", name: "Кандидат" }, chatgooseSeen: null, vpnNodes: [] });
    await expect(issue({ guest: "Гость", vpnNodes: ["vpn-test"] })).rejects.toThrow("guest");
    await expect(issue({ vpnNodes: ["vpn-other"] })).rejects.toThrow("vpn-other");
  });
});

describe("a connection report", () => {
  it("is kept once: the same bytes again spend nothing, other bytes are a conflict, the next phase is new", async () => {
    const { id, code } = await issue();
    const open = connectivityReport({ run: { episodeId: randomUUID(), phase: "open", startedAt: "2026-12-22T10:00:00Z", endedAt: null } });
    // The receipt is of the bytes as they came: spaces and all.
    const text = JSON.stringify(open, null, 2);
    const first = await submit(code, text, { "x-forwarded-for": "::ffff:192.0.2.251" });
    expect(first.statusCode, first.body).toBe(201);
    const receipt = diagReportSubmitResponseSchema.strict().parse(first.json());
    expect(receipt).toMatchObject({
      duplicate: false, reportSha256: createHash("sha256").update(text).digest("hex"), vpnAgencyEgress: null, reportsLeft: 199,
    });

    const again = await submit(code, text);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ ...receipt, duplicate: true });
    expect((await submit(code, JSON.stringify(open))).statusCode).toBe(409);
    expect(await usedCount(id)).toBe(1);

    const closed = { ...open, run: { ...open.run, phase: "closed", endedAt: "2026-12-22T10:01:30Z" } };
    expect((await submit(code, closed)).statusCode).toBe(201);
    expect(await usedCount(id)).toBe(2);

    const stored = await getConnectivityReport(app.db, receipt.receiptId);
    expect(stored).toMatchObject({
      source: "doctor", username: "first", personCode: "first", platform: "windows", clientVersion: "0.1.0", suite: "session",
      phase: "open", status: "fail", verdictCode: "volume_cut", durationSec: null, clockStatus: "ok", clientIp: "192.0.2.251", report: open,
    });
    expect((await listConnectivityReports(app.db, { limit: 10, userId: firstId })).map((report) => [report.phase, report.durationSec]))
      .toEqual([["closed", 90], ["open", null]]);
  });

  it("keeps one of two identical reports sent at once, and spends one", async () => {
    const { id, code } = await issue();
    const report = connectivityReport();
    const answers = await Promise.all([submit(code, report), submit(code, report), submit(code, report)]);
    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([200, 200, 201]);
    expect(new Set(answers.map((answer) => answer.json<{ receiptId: string }>().receiptId)).size).toBe(1);
    expect(await usedCount(id)).toBe(1);
  });

  it("is one person's across their tickets, and a guest's within the guest's own", async () => {
    const report = connectivityReport();
    const [one, two] = [await issue(), await issue()];
    expect((await submit(one.code, report)).statusCode).toBe(201);
    expect((await submit(two.code, report)).statusCode).toBe(200);
    expect(await usedCount(two.id)).toBe(0);

    const [guestA, guestB] = [await issue({ guest: "Гость" }), await issue({ guest: "Другой гость" })];
    expect((await submit(guestA.code, report)).statusCode).toBe(201);
    expect((await submit(guestA.code, report)).statusCode).toBe(200);
    expect((await submit(guestB.code, report)).statusCode).toBe(201);
    expect((await rows<{ subject_key: string }>("select subject_key from client_connectivity_reports order by id")).map((row) => row.subject_key))
      .toEqual([`u:${firstId}`, `g:${guestA.id}`, `g:${guestB.id}`]);
  });

  it("comes through the agency's own VPN like any other, and is marked so", async () => {
    const { code } = await issue();
    const response = await submit(code, connectivityReport(), { "x-forwarded-for": VPN_EGRESS });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json()).toMatchObject({ vpnAgencyEgress: "vpn-test" });
  });

  it("is refused in words, never a 500, when it holds a secret, is not JSON or is too large", async () => {
    const { id, code } = await issue();
    const report = connectivityReport();
    const secret = await submit(code, { ...report, checks: [{ ...report.checks[0]!, summary: code }] });
    expect(secret.statusCode).toBe(400);
    expect(secret.body).not.toContain(code);
    expect((await submit(code, "{\"schemaVersion\": 1,")).statusCode).toBe(400);
    expect((await submit(code, "{\"__proto__\": {}}")).statusCode).toBe(400);
    expect((await submit(code, { ...report, events: "x".repeat(256 * 1024) })).statusCode).toBe(413);
    expect((await post("session", { pad: "x".repeat(1024) }, code)).statusCode).toBe(413);

    // Within the wire's limit, but Postgres spells each of these numbers out in 300 digits.
    const field = { key: "n", label: "n", value: 1e-300, kind: "number", tone: "neutral" as const };
    const swollen: ConnectivityReportV1 = {
      ...report,
      checks: Array.from({ length: 100 }, () => ({ ...report.checks[0]!, summary: null, fields: Array.from({ length: 20 }, () => field) })),
    };
    expect(JSON.stringify(swollen).length).toBeLessThan(256 * 1024);
    const large = await submit(code, swollen);
    expect(large.statusCode, large.body).toBe(413);
    expect(await usedCount(id)).toBe(0);
    expect(await kept()).toBe(0);
  });

  it("stops at the ticket's own count and at fifty new phases a day, while a repeat still gets its receipt", async () => {
    const small = await issue({ maxReports: 1 });
    const report = connectivityReport();
    expect((await submit(small.code, report)).statusCode).toBe(201);
    const spent = await submit(small.code, connectivityReport());
    expect(spent.statusCode).toBe(429);
    expect(spent.json()).toMatchObject({ error: "diag_ticket_spent" });
    expect((await submit(small.code, report)).statusCode).toBe(200);

    const daily = await issue({ guest: "Гость" });
    expect((await submit(daily.code, report)).statusCode).toBe(201);
    await rows(
      `insert into client_connectivity_reports (subject_key, guest_label, ticket_id, source, platform, client_version, schema_version,
         suite, episode_id, phase, status, verdict_code, started_at, clock_status, report_sha256, report)
       select subject_key, guest_label, ticket_id, source, platform, client_version, schema_version, suite, gen_random_uuid(), phase,
         status, verdict_code, started_at, clock_status, report_sha256, report
         from client_connectivity_reports, generate_series(2, $1) where ticket_id = $2`,
      [DIAG_REPORTS_PER_DAY, daily.id],
    );
    const late = connectivityReport();
    expect((await submit(daily.code, late)).json()).toMatchObject({ statusCode: 429, error: "diag_ticket_daily_limit" });
    await rows("update client_connectivity_reports set received_at = now() - interval '25 hours' where ticket_id = $1", [daily.id]);
    expect((await submit(daily.code, late)).statusCode).toBe(201);
  });
});

describe("what the database refuses by itself", () => {
  const ticket = (over: Record<string, string>) => {
    const values = {
      code_hash: "sha256(gen_random_uuid()::text::bytea)", code_prefix: "'CGD-7K2M'", user_id: String(firstId), guest_label: "null",
      preset: "'vpn'", vpn_nodes: "'{}'", origin: "'cli'", expires_at: "now() + interval '7 days'", ...over,
    };
    return rows(`insert into client_diag_tickets (${Object.keys(values).join(", ")}) values (${Object.values(values).join(", ")})`);
  };

  it("offers the agency's VPN neither to a guest nor by the extension's own ticket", async () => {
    await ticket({ vpn_nodes: "'{vpn-test}'" });
    await expect(ticket({ vpn_nodes: "'{vpn-test}'", user_id: "null", guest_label: "'Гость'" })).rejects.toThrow("client_diag_tickets_vpn_check");
    await expect(ticket({ vpn_nodes: "'{vpn-test}'", origin: "'chatgoose'" })).rejects.toThrow("client_diag_tickets_vpn_check");
    await expect(ticket({ guest_label: "'Гость'" })).rejects.toThrow("client_diag_tickets_subject_check");
    await expect(ticket({ user_id: "null" })).rejects.toThrow("client_diag_tickets_subject_check");
    await expect(ticket({ expires_at: "now() + interval '31 days'" })).rejects.toThrow("client_diag_tickets_term_check");
  });

  it("gives a probe slot out once an hour", async () => {
    const claim = "insert into client_diag_vpn_slot_claims (node, mode, epoch, slot, expires_at) values ('vpn-test', 'awg31', 1, 0, now())";
    await rows(claim);
    await expect(rows(claim)).rejects.toThrow("client_diag_vpn_slot_claims_pkey");
  });
});

describe("the nightly retention", () => {
  it("takes a report on its 31st day, a ticket on the 8th after its end, a slot after its hour, and nothing sooner", async () => {
    const now = new Date();
    const live = await issue();
    const guest = await issue({ guest: "Гость" });
    const revoked = await issue();
    const report = connectivityReport();
    await submit(live.code, report);
    await submit(guest.code, report);
    await revokeDiagTicket(app.db, revoked.id);
    await rows("insert into client_diag_vpn_slot_claims values ('vpn-test', 'awg31', 1, 0, null, $1), ('vpn-test', 'awg31', 2, 0, null, $2)",
      [new Date(now.getTime() - 1_000), new Date(now.getTime() + 60_000)]);
    const day = (days: number) => new Date(now.getTime() + days * 86_400_000);

    expect(await deleteExpiredConnectivity(app.db, now)).toEqual({ reports: 0, tickets: 0, vpnSlotClaims: 1 });
    expect(await deleteExpiredConnectivity(app.db, day(6.9))).toEqual({ reports: 0, tickets: 0, vpnSlotClaims: 1 });
    // The revoked one, a week on; the other two end in a week and stay for one more.
    expect(await deleteExpiredConnectivity(app.db, day(7.1))).toEqual({ reports: 0, tickets: 1, vpnSlotClaims: 0 });
    expect((await listDiagTickets(app.db, { all: true, limit: 10 })).map((ticket) => ticket.id).sort()).toEqual([live.id, guest.id]);
    // A guest's report outlives the ticket it came by, and stays the guest's.
    expect(await deleteExpiredConnectivity(app.db, day(14.1))).toEqual({ reports: 0, tickets: 2, vpnSlotClaims: 0 });
    expect(await rows("select subject_key, ticket_id from client_connectivity_reports order by id"))
      .toEqual([{ subject_key: `u:${firstId}`, ticket_id: null }, { subject_key: `g:${guest.id}`, ticket_id: null }]);
    expect(await deleteExpiredConnectivity(app.db, day(29.9))).toMatchObject({ reports: 0 });
    expect(await deleteExpiredConnectivity(app.db, day(30.1))).toMatchObject({ reports: 2 });
  });

  it("is not waited for: a report past its days is not read, and its phase may be kept anew", async () => {
    const { code } = await issue();
    const report = connectivityReport();
    const { receiptId } = (await submit(code, report)).json<{ receiptId: string }>();
    await rows("update client_connectivity_reports set expires_at = now() - interval '1 second'");
    expect(await getConnectivityReport(app.db, receiptId)).toBeNull();
    expect(await listConnectivityReports(app.db, { limit: 10 })).toEqual([]);
    const renewed = await submit(code, report);
    expect(renewed.statusCode, renewed.body).toBe(201);
    expect(renewed.json<{ receiptId: string }>().receiptId).not.toBe(receiptId);
    expect(await kept()).toBe(1);
  });
});

describe("the bootstrap's offer of the OnlyFans poll", () => {
  it("is the always-on ChatSpace tab's alone", async () => {
    const lora = await createModel(app.db, { slug: "lora", name: "Lora" });
    const page = await createOnlyFansPage(app.db, { modelId: lora!.id, label: "lora-of" });
    await rows("update pages set external_page_id = '433999001' where id = $1", [page!.id]);
    Object.assign(app.config, { chatExtensionEnabled: true, chatExtensionFeatures: JSON.stringify({ "*": { ofFeed: true, ofPoll: true } }) });
    const bootstrapOf = async (username: string) => {
      await assignPageToUser(app, { userId: await fixtureUserId(app, username), pageLabel: "lora-of" }, AUDIT);
      const signIn = await server.inject({
        method: "POST",
        url: "/api/v1/auth/device-tokens/password",
        headers: { "x-forwarded-for": freshAddress() },
        payload: { username, password: `${username}-secret`, label: "Firefox", mode: "active", client: "chat-extension" },
      });
      expect(signIn.statusCode, signIn.body).toBe(200);
      const { token } = signIn.json<{ token: string }>();
      const response = await server.inject({ method: "GET", url: "/api/v1/client/bootstrap", headers: { authorization: `Bearer ${token}` } });
      const { capabilities, pages } = clientBootstrapResponseSchema.parse(response.json());
      return { listed: capabilities.includes("onlyfans-poll-v1"), ofFeed: pages[0]!.features.ofFeed, ofPoll: pages[0]!.features.ofPoll };
    };
    expect(await bootstrapOf("first")).toMatchObject({ listed: false, ofFeed: { available: true }, ofPoll: { available: false, reason: "hub_not_ready" } });
    expect(await bootstrapOf("chatspace-server")).toMatchObject({ listed: true, ofFeed: { available: true }, ofPoll: { available: true } });
  });
});
