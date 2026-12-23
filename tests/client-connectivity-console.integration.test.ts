import { createHash, randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  adminConnectivityReportResponseSchema,
  adminConnectivityReportsResponseSchema,
  adminDiagTicketsResponseSchema,
  clientBootstrapResponseSchema,
  diagVpnProbeResponseSchema,
  type ConnectivityReportV1,
} from "@agency_hub_core/contracts";
import { createLogger, type AppConfig } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { issueDiagTicket } from "../apps/runtime/src/services/client-connectivity.ts";
import { issueVpnProbe, VPN_PROBES_PER_DAY, vpnProbeEpoch } from "../apps/runtime/src/services/connectivity-vpn-probe.ts";
import { connectivityReport } from "./helpers/connectivity-report.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// Connection diagnostics (0482), the three doors beside ChatGoose Doctor's own reports: the VPN probe's hourly keys, the
// chat extension's reports and tickets, and the owner's console over all of it.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const AUDIT = { source: "cli" } as const;
const VPN_EGRESS = "198.51.100.10";
const KEY = Buffer.alloc(32, 7).toString("base64");
const HEADER_KEY = Buffer.alloc(32, 9).toString("base64");
const mode = (name: string, port: number) => ({ mode: name, endpoint: VPN_EGRESS, port, serverPublicKey: KEY, seed: KEY, mtu: 1_380 });
const CONFIG = {
  chatExtensionEnabled: true,
  chatExtensionConnectivityEnabled: true,
  connectionDoctorEnabled: true,
  connectionDoctorVpnProbeEnabled: true,
  connectivityVpnProbe: {
    nodes: [
      { node: "vpn-test", egressIps: [VPN_EGRESS], modes: [{ ...mode("awg31", 40_000), responderHpk: HEADER_KEY, awgParams: { Jc: 4 } }, mode("wg", 40_001)] },
      { node: "vpn-other", egressIps: [], modes: [mode("wg", 40_002)] },
    ],
  },
} satisfies Partial<AppConfig>;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>>;
let address = 0;
let firstId = 0;
let ownerCookie = "";
let narrow = "";
let full = "";
let testNarrow = "";
const log: string[] = [];

const rows = <Row extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  testDb!.pool.query<Row>(text, values).then((result) => result.rows);
const freshAddress = () => `192.0.2.${++address % 250}`;
const PASSWORD = "a-strong-secret-1";

type Headers = Record<string, string>;
function call(method: "GET" | "POST", url: string, headers: Headers, payload?: unknown) {
  return server.inject({
    method,
    url: `/api/v1/${url}`,
    headers: { "x-forwarded-for": freshAddress(), ...(payload === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(payload === undefined ? {} : { payload: typeof payload === "string" ? payload : JSON.stringify(payload) }),
  });
}
const asOwner = (url: string) => call("GET", url, { cookie: ownerCookie });
const asOwnerPost = (url: string, payload: unknown = {}) => call("POST", url, { cookie: ownerCookie }, payload);
const bearer = (token: string): Headers => ({ authorization: `Bearer ${token}`, "x-client-version": "chat-extension/3.40.0" });
const sendReport = (report: unknown, token = narrow, headers: Headers = {}) =>
  call("POST", "client/connectivity-reports", { ...bearer(token), ...headers }, report);
const takeTicket = (token = narrow, headers: Headers = {}) => call("POST", "client/connectivity-ticket", { ...bearer(token), ...headers }, {});
const probe = (code: string, payload: unknown, headers: Headers = {}) =>
  call("POST", "diag/vpn-probe", { authorization: `DiagTicket ${code}`, ...headers }, payload);
const doctor = (code: string, report: unknown, headers: Headers = {}) =>
  call("POST", "diag/reports", { authorization: `DiagTicket ${code}`, ...headers }, report);

const vpnTicket = () => issueDiagTicket(app, { login: "first", preset: "vpn", vpnNodes: ["vpn-test"], origin: "cli", createdByUserId: null });
const list = async (query = "") => adminConnectivityReportsResponseSchema.parse((await asOwner(`admin/connectivity-reports${query}`)).json());

/** An outage as the extension reports it, at a second of one day. */
const outage = (from: string, to: string | null, over: Partial<ConnectivityReportV1> = {}) => connectivityReport({
  suite: "ext_outage",
  preset: null,
  app: { name: "ChatGoose", version: "3.40.0", ui: "extension", platform: "windows", os: "Windows 11", arch: "x86-64" },
  verdicts: [{ code: "hub_unreachable", status: "fail", title: "Hub не отвечал" }],
  run: { episodeId: randomUUID(), phase: to === null ? "open" : "closed", startedAt: `2026-12-22T10:${from}Z`, endedAt: to === null ? null : `2026-12-22T10:${to}Z` },
  ...over,
});
const healthy = (from: string, to: string, over: Partial<ConnectivityReportV1> = {}) => connectivityReport({
  suite: "network",
  verdicts: [{ code: "all_ok", status: "ok", title: "Сеть в порядке" }],
  run: { episodeId: randomUUID(), phase: "manual", startedAt: `2026-12-22T10:${from}Z`, endedAt: `2026-12-22T10:${to}Z` },
  ...over,
});

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
  if (!testDb) return;
  app = createTestAppContext(testDb, {
    trustProxy: true,
    logger: createLogger("info", { write: (line: string) => void log.push(line) }),
  });
  for (const [username, role] of [["boss", "owner"], ["first", "chatter"], ["second", "chatter"], ["t-chat", "chatter"]] as const) {
    await createUserAccount(app, { username, role, ...(role === "owner" ? { password: PASSWORD } : {}) }, AUDIT);
    if (role !== "owner") await setUserPassword(app, { userId: await fixtureUserId(app, username), password: PASSWORD }, AUDIT);
  }
  firstId = await fixtureUserId(app, "first");
  for (const [login, test] of [["first", false], ["second", false], ["t-chat", true]] as const) {
    await rows(
      `with one as (insert into people (code, display_name, role, state, is_test) values ($1, $2, 'chatter', 'working', $3) returning id)
       insert into person_logins (user_id, person_id) select $4, id from one`,
      [login, `Person ${login}`, test, await fixtureUserId(app, login)],
    );
  }
  server = await buildApiServer(app);
  await server.ready();
  const signedIn = await call("POST", "auth/login", {}, { username: "boss", password: PASSWORD });
  ownerCookie = String([signedIn.headers["set-cookie"]].flat()[0]).split(";")[0]!;
  const device = async (username: string, client?: string) => {
    const response = await call("POST", "auth/device-tokens/password", {}, {
      username, password: PASSWORD, label: "Firefox", mode: "active", ...(client === undefined ? {} : { client }),
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ token: string }>().token;
  };
  narrow = await device("first", "chat-extension");
  full = await device("first");
  testNarrow = await device("t-chat", "chat-extension");
});

beforeEach(async () => {
  if (!testDb) return;
  Object.assign(app.config, { isProduction: false, ...CONFIG });
  await rows("truncate client_diag_tickets, client_connectivity_reports, client_diag_vpn_slot_claims restart identity");
  await rows("delete from config_settings");
});

afterAll(async () => {
  await server?.close();
  await testDb?.stop();
});

describe("the VPN probe's hourly key", () => {
  it("is lent for a node the ticket names, whole, uncached and never logged", async () => {
    const { code } = await vpnTicket();
    log.length = 0;
    const response = await probe(code, { node: "vpn-test" });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const lent = diagVpnProbeResponseSchema.strict().parse(response.json());
    expect(lent).toMatchObject({
      node: "vpn-test", mode: "awg31", endpoint: VPN_EGRESS, port: 40_000, serverPublicKey: KEY, mtu: 1_380,
      awgParams: { Jc: 4, headerProtectionKey: HEADER_KEY },
    });
    const life = Date.parse(lent.expiresAt) - Date.now();
    expect(life).toBeGreaterThan(9 * 60_000);
    expect(life).toBeLessThanOrEqual(70 * 60_000);
    for (const secret of [lent.clientPrivateKey, lent.presharedKey, HEADER_KEY, code]) expect(log.join("")).not.toContain(secret);

    const plain = (await probe(code, { node: "vpn-test", mode: "wg" })).json<Record<string, unknown>>();
    expect(plain).toMatchObject({ mode: "wg", port: 40_001 });
    expect(plain).not.toHaveProperty("awgParams");
    expect(plain.configVersion).not.toBe(lent.configVersion);
    // The program learns the modes by name from the session.
    const session = await call("POST", "diag/session", { authorization: `DiagTicket ${code}` }, {});
    expect(session.json()).toMatchObject({ vpnProbes: [{ node: "vpn-test", modes: ["awg31", "wg"] }] });
  });

  it("is refused to a guest, for a node off the ticket, a mode nobody has, and while either switch is off", async () => {
    const { code } = await vpnTicket();
    const guest = await issueDiagTicket(app, { guest: "Гость", preset: "onboarding", origin: "cli", createdByUserId: null });
    expect((await probe(guest.code, { node: "vpn-test" })).statusCode).toBe(403);
    expect((await probe(code, { node: "vpn-other" })).statusCode).toBe(403);
    expect((await probe(code, { node: "vpn-test", mode: "nope" })).statusCode).toBe(404);
    expect((await probe(code, { node: "vpn-test" }, { origin: "https://diag.gosling-agency.com" })).statusCode).toBe(403);
    expect((await probe("CGD-0000-0000-0000", { node: "vpn-test" })).statusCode).toBe(401);
    app.config.isProduction = true;
    expect((await probe(code, { node: "vpn-test" }, { host: "hub.gosling-agency.ru", "x-forwarded-host": "gosling-agency.ru" })).statusCode).toBe(404);
    app.config.isProduction = false;
    // A broken stored switch is off under an env that says on.
    await rows("insert into config_settings (key, value) values ('connectionDoctorVpnProbeEnabled', '\"true\"')");
    expect((await probe(code, { node: "vpn-test" })).statusCode).toBe(503);
    expect(await rows("select 1 from client_diag_vpn_slot_claims")).toEqual([]);
  });

  it("is given out once: a hundred an hour, each its own, and the hundred and first waits for the next hour", async () => {
    const door = { switches: { connectionDoctorEnabled: true, connectionDoctorVpnProbeEnabled: true, chatExtensionConnectivityEnabled: true } };
    const now = new Date();
    const taken: string[] = [];
    // 100 slots of one node and mode by nine tickets at once: each takes at most a dozen a day.
    const tickets = await Promise.all(Array.from({ length: 9 }, () => vpnTicket()));
    const hashes = tickets.map(({ code }) => createHash("sha256").update(code).digest());
    const lend = (index: number, at = now) =>
      issueVpnProbe(app, { ...door, codeHash: hashes[index % hashes.length]! }, { node: "vpn-test", mode: "wg" }, at);
    for (let from = 0; from < 100; from += 9) {
      const batch = Array.from({ length: Math.min(9, 100 - from) }, (_, index) => lend(from + index));
      taken.push(...(await Promise.all(batch)).map((one) => one.clientPrivateKey));
    }
    expect(new Set(taken).size).toBe(100);
    await expect(lend(8)).rejects.toMatchObject({ statusCode: 429, code: "diag_vpn_slots_spent" });
    expect(await rows("select count(distinct slot)::int as n, min(slot) as low, max(slot) as high from client_diag_vpn_slot_claims"))
      .toEqual([{ n: 100, low: 0, high: 99 }]);
    expect((await lend(8, new Date(now.getTime() + 3_600_000))).clientPrivateKey).not.toBe("");
  });

  it("is lent to one ticket a dozen times a day", async () => {
    const { id, code } = await vpnTicket();
    await rows(
      `insert into client_diag_vpn_slot_claims (node, mode, epoch, slot, ticket_id, expires_at)
       select 'vpn-test', 'wg', $1 - n, 0, $2, now() from generate_series(1, $3) n`,
      [vpnProbeEpoch(new Date()), id, VPN_PROBES_PER_DAY],
    );
    expect((await probe(code, { node: "vpn-test" })).json()).toMatchObject({ statusCode: 429, error: "diag_ticket_probe_limit" });
    await rows("update client_diag_vpn_slot_claims set epoch = epoch - 24");
    expect((await probe(code, { node: "vpn-test" })).statusCode).toBe(200);
  });
});

describe("the chat extension's door", () => {
  it("takes its own narrow token alone, on its own name alone, and only while the owner lets it", async () => {
    const report = outage("00:00", "01:00");
    expect((await sendReport(report, full)).statusCode).toBe(403);
    expect((await takeTicket(full)).statusCode).toBe(403);
    expect((await call("POST", "client/connectivity-reports", { cookie: ownerCookie }, report)).statusCode).toBe(403);

    app.config.isProduction = true;
    for (const host of ["diag.gosling-agency.com", "hub.gosling-agency.ru"]) {
      expect((await sendReport(report, narrow, { host, "x-forwarded-host": "gosling-agency.ru" })).statusCode, host).toBe(404);
      expect((await takeTicket(narrow, { host })).statusCode, host).toBe(404);
    }
    expect((await sendReport(report, narrow, { host: "gosling-agency.ru" })).statusCode).toBe(201);
    app.config.isProduction = false;

    const listed = async () => clientBootstrapResponseSchema
      .parse((await call("GET", "client/bootstrap", bearer(narrow))).json()).capabilities.includes("connectivity-reports-v1");
    expect(await listed()).toBe(true);
    await rows("insert into config_settings (key, value) values ('chatExtensionConnectivityEnabled', '\"true\"')");
    expect(await listed()).toBe(false);
    expect((await sendReport(report)).statusCode).toBe(503);
    expect((await takeTicket()).statusCode).toBe(503);
  });

  it("keeps a report once under its person's name, with no address, and refuses a large one in words", async () => {
    const text = JSON.stringify(outage("00:00", "01:00"), null, 1);
    const first = await sendReport(text);
    expect(first.statusCode, first.body).toBe(201);
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(first.json()).toMatchObject({ duplicate: false, reportSha256: createHash("sha256").update(text).digest("hex") });
    const again = await sendReport(text);
    expect([again.statusCode, again.json()]).toEqual([200, { ...first.json<object>(), duplicate: true }]);
    expect((await sendReport(JSON.stringify(JSON.parse(text)))).statusCode).toBe(409);
    expect(await rows("select subject_key, source, host(client_ip) as ip, ticket_id from client_connectivity_reports"))
      .toEqual([{ subject_key: `u:${firstId}`, source: "chatgoose", ip: null, ticket_id: null }]);
    expect((await sendReport({ pad: "x".repeat(32 * 1024) })).statusCode).toBe(413);
  });

  it("lends its person a ticket for a day, with no VPN node, ten in 24 hours and none to a test login", async () => {
    const taken = await takeTicket();
    expect(taken.statusCode, taken.body).toBe(201);
    const { link, expiresAt } = taken.json<{ link: string; expiresAt: string }>();
    expect(link).toMatch(/^https:\/\/diag\.gosling-agency\.com\/d\/#CGD-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}&suite=chatter$/);
    expect(Math.abs(Date.parse(expiresAt) - Date.now() - 86_400_000)).toBeLessThan(60_000);
    expect(await rows("select distinct user_id::int, preset, vpn_nodes, origin from client_diag_tickets"))
      .toEqual([{ user_id: firstId, preset: "chatter", vpn_nodes: [], origin: "chatgoose" }]);
    // With eight taken today, two of three requests at once pass and the eleventh ticket does not exist.
    await rows(
      `insert into client_diag_tickets (code_hash, code_prefix, user_id, preset, origin, expires_at)
       select sha256(n::text::bytea), 'CGD-AAAA', $1, 'chatter', 'chatgoose', now() + interval '1 day' from generate_series(1, 7) n`,
      [firstId],
    );
    const answers = await Promise.all([takeTicket(), takeTicket(), takeTicket()]);
    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([201, 201, 429]);
    expect(answers.find((answer) => answer.statusCode === 429)!.json()).toMatchObject({ error: "diag_ticket_daily_limit" });
    expect(await rows("select count(*)::int as n from client_diag_tickets")).toEqual([{ n: 10 }]);
    expect((await takeTicket(testNarrow)).statusCode).toBe(403);
  });
});

describe("the owner's console", () => {
  it("is the live owner's session alone and is never cached", async () => {
    for (const url of ["admin/connectivity-reports", `admin/connectivity-reports/${randomUUID()}`, "admin/diag-tickets"]) {
      expect((await call("GET", url, bearer(narrow))).statusCode, url).toBe(403);
      expect((await call("GET", url, bearer(full))).statusCode, url).toBe(403);
      expect((await call("GET", url, {})).statusCode, url).toBe(401);
      expect((await asOwner(url)).headers["cache-control"], url).toBe("no-store");
    }
    expect((await asOwner(`admin/connectivity-reports/${randomUUID()}`)).statusCode).toBe(404);
  });

  it("shows an episode once by its last word, filters, marks the agency's VPN and hides test logins", async () => {
    const { code } = await vpnTicket();
    const guest = await issueDiagTicket(app, { guest: "Гость", preset: "onboarding", origin: "cli", createdByUserId: null });
    const open = outage("00:00", null);
    const closed = { ...open, run: { ...open.run, phase: "closed", endedAt: "2026-12-22T10:02:00Z" } };
    // The end came first: the episode is still told by it.
    expect((await sendReport(closed)).statusCode).toBe(201);
    expect((await sendReport(open)).statusCode).toBe(201);
    expect((await doctor(code, connectivityReport(), { "x-forwarded-for": VPN_EGRESS })).statusCode).toBe(201);
    expect((await doctor(guest.code, healthy("30:00", "31:00"))).statusCode).toBe(201);
    expect((await sendReport(outage("00:00", "01:00"), testNarrow)).statusCode).toBe(201);

    const all = await list();
    expect(all.total).toBe(3);
    expect(all.items.map((item) => [item.source, item.phase, item.status, item.verdictTitle, item.vpnAgencyEgress])).toEqual([
      ["doctor", "manual", "ok", "Сеть в порядке", null],
      ["doctor", "closed", "fail", "Соединение рвётся после 16 КиБ", "vpn-test"],
      ["chatgoose", "closed", "fail", "Hub не отвечал", null],
    ]);
    expect(all.items[2]!.subject).toEqual({ key: `u:${firstId}`, kind: "user", name: "Person first", username: "first", role: "chatter" });
    expect(all.facets).toEqual({
      subjects: [{ key: `g:${guest.id}`, kind: "guest", name: "Гость" }, { key: `u:${firstId}`, kind: "user", name: "Person first" }],
      suites: ["ext_outage", "network", "session"],
      verdicts: ["all_ok", "hub_unreachable", "volume_cut"],
    });
    const found = async (query: string) => (await list(query)).items.map((item) => item.suite);
    expect(await found("?role=guest")).toEqual(["network"]);
    expect(await found("?role=chatter&source=chatgoose")).toEqual(["ext_outage"]);
    expect(await found("?problemsOnly=true")).toEqual(["session", "ext_outage"]);
    expect(await found(`?subject=u:${firstId}&verdict=volume_cut&platform=windows&suite=session`)).toEqual(["session"]);
    expect(await found("?platform=macos")).toEqual([]);
    expect(await found("?from=2026-12-01&to=2026-12-02")).toEqual([]);
    expect((await asOwner("admin/connectivity-reports?from=2026-12-03&to=2026-12-02")).statusCode).toBe(400);
    // Past its 30 days it is nowhere, whether or not the nightly job has been by.
    await rows("update client_connectivity_reports set expires_at = now() - interval '1 second'");
    expect((await list()).total).toBe(0);
    expect((await asOwner(`admin/connectivity-reports/${all.items[0]!.receiptId}`)).statusCode).toBe(404);
  });

  it("says «only in the browser» beside a healthy Doctor of the same moment alone", async () => {
    const { code } = await vpnTicket();
    const stateAt = async (from: string, to: string, over: Partial<ConnectivityReportV1> = {}) => {
      const sent = await sendReport(outage(from, to, over));
      expect(sent.statusCode, sent.body).toBe(201);
      const { receiptId } = sent.json<{ receiptId: string }>();
      return (await list()).items.find((item) => item.receiptId === receiptId)!.correlation;
    };
    const checked = (await doctor(code, healthy("10:00", "10:40"))).json<{ receiptId: string }>().receiptId;
    await doctor(code, healthy("20:00", "20:40", { verdicts: [{ code: "volume_cut", status: "fail", title: "Обрыв" }] }));
    await doctor(code, healthy("40:00", "40:40", { clock: { status: "gap", offsetMs: null, utcOffsetMin: null } }));

    expect(await stateAt("11:10", "11:20")).toEqual({ state: "browser_only", receiptIds: [checked] });
    expect(await stateAt("11:11", "11:20")).toEqual({ state: "no_doctor_data", receiptIds: [] });
    expect(await stateAt("20:10", "20:20")).toMatchObject({ state: "both" });
    expect(await stateAt("40:10", "40:20")).toMatchObject({ state: "possible" });
    expect(await stateAt("10:10", "10:20", { clock: { status: "skew", offsetMs: 90_000, utcOffsetMin: 180 } })).toMatchObject({ state: "possible" });
    // Another person's Doctor says nothing about this one, and a Doctor report with no pair says nothing at all.
    await rows("update client_connectivity_reports set user_id = $1::bigint, subject_key = 'u:' || $1::bigint where source = 'doctor'", [await fixtureUserId(app, "second")]);
    expect(await stateAt("10:15", "10:20")).toMatchObject({ state: "no_doctor_data" });
    expect((await list("?source=doctor")).items.map((item) => item.correlation)).toEqual([null, null, null]);
  });

  it("opens a report whole; a probe of the VPN stands beside the nearest one of the same settings that worked", async () => {
    const { code } = await vpnTicket();
    const probed = (at: string, status: "ok" | "fail", version: string): ConnectivityReportV1 => healthy(`${at}:00`, `${at}:30`, {
      suite: "vpnprobe",
      verdicts: [{ code: status === "ok" ? "tunnel_ok" : "no_handshake", status, title: status }],
      checks: [{
        type: "vpn.probe", v: 1, group: "vpn", title: "Проба", status,
        fields: [{ key: "config_version", label: "Настройки", value: version, kind: "text", tone: "neutral" }],
      }],
    });
    const receipts: Record<string, string> = {};
    for (const [name, report] of Object.entries({
      far: probed("05", "ok", "aaaaaaaa"), near: probed("20", "ok", "aaaaaaaa"), failed: probed("21", "fail", "aaaaaaaa"), other: probed("22", "ok", "bbbbbbbb"),
    })) receipts[name] = (await doctor(code, report)).json<{ receiptId: string }>().receiptId;

    const text = JSON.stringify(probed("23", "fail", "aaaaaaaa"));
    const { receiptId } = (await doctor(code, text, { "x-forwarded-for": VPN_EGRESS })).json<{ receiptId: string }>();
    const open = async (id: string) => adminConnectivityReportResponseSchema.strict().parse((await asOwner(`admin/connectivity-reports/${id}`)).json());
    expect(await open(receiptId)).toMatchObject({
      report: JSON.parse(text), reportSha256: createHash("sha256").update(text).digest("hex"), clientIp: VPN_EGRESS, vpnAgencyEgress: "vpn-test",
      verdictTitle: "fail", phases: [{ receiptId, phase: "manual" }],
      nearestVpnProbes: [{ configVersion: "aaaaaaaa", success: { receiptId: receipts.near, subjectName: "Person first", platform: "windows" } }],
    });
    expect((await open(receipts.other!)).nearestVpnProbes).toEqual([{ configVersion: "bbbbbbbb", success: null }]);
    const sent = (await sendReport(outage("50:00", "51:00"))).json<{ receiptId: string }>();
    expect(await open(sent.receiptId)).toMatchObject({ clientIp: null, nearestVpnProbes: [] });
  });

  it("issues a ticket whose code is in the answer alone, and ends it", async () => {
    log.length = 0;
    const issued = await asOwnerPost("admin/diag-tickets", { login: "first", preset: "vpn", vpnNodes: ["vpn-test"], days: 3 });
    expect(issued.statusCode, issued.body).toBe(201);
    const { id, code, link } = issued.json<{ id: number; code: string; link: string }>();
    expect(link).toBe(`https://diag.gosling-agency.com/d/#${code}&suite=vpn`);
    expect((await call("POST", "diag/session", { authorization: `DiagTicket ${code}` }, {})).statusCode).toBe(200);

    const tickets = await asOwner("admin/diag-tickets");
    expect(adminDiagTicketsResponseSchema.parse(tickets.json())).toMatchObject({
      doctorEnabled: true, vpnProbeEnabled: true, vpnNodes: ["vpn-test", "vpn-other"],
      tickets: [{ id, codePrefix: code.slice(0, 8), subject: { kind: "user", name: "Person first", username: "first" }, origin: "console", usedCount: 0 }],
    });
    const audited = await rows("select event_type, metadata from audit_events where event_type like 'diag_ticket.%'");
    expect(audited).toMatchObject([{ event_type: "diag_ticket.issued", metadata: { ticketId: id, login: "first" } }]);
    for (const place of [tickets.body, log.join(""), JSON.stringify(audited)]) expect(place).not.toContain(code);

    for (const [body, status] of [
      [{ guest: "Гость", preset: "onboarding", vpnNodes: ["vpn-test"] }, 400],
      [{ guest: "Гость", login: "first", preset: "outage" }, 400],
      [{ preset: "outage" }, 400],
      [{ login: "first", preset: "vpn", vpnNodes: ["vpn-none"] }, 400],
      [{ login: "t-chat", preset: "outage" }, 404],
    ] as const) expect((await asOwnerPost("admin/diag-tickets", body)).statusCode, JSON.stringify(body)).toBe(status);
    expect((await asOwnerPost("admin/diag-tickets", { guest: "Гость", preset: "onboarding" })).statusCode).toBe(201);

    expect((await asOwnerPost(`admin/diag-tickets/${id}/revoke`)).json()).toEqual({ revoked: true });
    expect((await asOwnerPost(`admin/diag-tickets/${id}/revoke`)).statusCode).toBe(404);
    expect((await call("POST", "diag/session", { authorization: `DiagTicket ${code}` }, {})).statusCode).toBe(401);
    expect((await asOwner("admin/diag-tickets")).json<{ tickets: unknown[] }>().tickets).toHaveLength(1);
    expect((await asOwner("admin/diag-tickets?all=true")).json<{ tickets: unknown[] }>().tickets).toHaveLength(2);
  });
});
