import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import { connectivityReportV1Schema, type ConnectivityReportV1 } from "@agency_hub_core/contracts";
import { getDescriptor, loadConfig, parseConnectivityEnv, type AppConfig } from "@agency_hub_core/shared";

import {
  agencyVpnNodeOf,
  CONNECTIVITY_SWITCH_KEYS,
  connectivityHeadline,
  newDiagTicketCode,
} from "../apps/runtime/src/services/client-connectivity.ts";
import { applyEffectiveOverrides, readFailClosedSwitches } from "../apps/runtime/src/services/effective-config.ts";
import { connectivityReport } from "./helpers/connectivity-report.ts";

// Connection diagnostics without a database: the switches that fail closed, the env values that never leak, what a
// report may hold. The door and the storage: client-connectivity.integration.test.ts.

const ENV = {
  DATABASE_URL: "postgres://localhost/hub",
  APP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
};
const load = (env: Record<string, string>) => loadConfig({ ...ENV, ...env }, { loadDotEnv: false });

describe("the owner's switches of connection diagnostics", () => {
  const allOn = load({
    CONNECTION_DOCTOR_ENABLED: "true", CONNECTION_DOCTOR_VPN_PROBE_ENABLED: "true", CHAT_EXTENSION_CONNECTIVITY_ENABLED: "true",
  });
  const read = (config: AppConfig, stored: Record<string, unknown> = {}) => {
    const overrides = new Map(Object.entries(stored).map(([key, value]) => [key, { value, version: 1 }])) as never;
    return readFailClosedSwitches(CONNECTIVITY_SWITCH_KEYS, applyEffectiveOverrides(config, overrides), overrides);
  };

  it.each(CONNECTIVITY_SWITCH_KEYS)("%s rests off, follows its row, and a broken row is off under an env that says on", (key) => {
    expect(getDescriptor(key)).toMatchObject({ kind: "boolean", default: "false", editability: "editable", runtimeApply: "live" });
    expect(read(load({})).switches[key]).toBe(false);
    expect(read(load({}), { [key]: true }).switches[key]).toBe(true);
    expect(read(allOn).switches[key]).toBe(true);
    expect(read(allOn, { [key]: false }).switches[key]).toBe(false);
    for (const broken of ["true", 1, null, { on: true }]) {
      const { switches, problems } = read(allOn, { [key]: broken });
      expect(switches).toEqual({ ...Object.fromEntries(CONNECTIVITY_SWITCH_KEYS.map((one) => [one, true])), [key]: false });
      expect(problems.map((problem) => problem.key)).toEqual([key]);
    }
  });
});

describe("the connection diagnostics' env values", () => {
  const key = () => randomBytes(32).toString("base64");
  const probe = {
    configVersion: "2026-12-22",
    nodes: [{
      node: "vpn-test",
      egressIps: ["198.51.100.10", "2001:db8::10"],
      modes: [{ mode: "awg31", endpoint: "198.51.100.10", port: 40_000, serverPublicKey: key(), seed: key(), responderHpk: key(), awgParams: { Jc: 4 }, mtu: 1_380 }],
    }],
  };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");

  it("reads both, and names the agency's node an address belongs to", () => {
    const config = load({ CONNECTIVITY_EDGE_IPV4: "203.0.113.5", CONNECTIVITY_VPN_PROBE: encode(probe) });
    expect(config).toMatchObject({ connectivityEdgeIpv4: "203.0.113.5", connectivityVpnProbe: probe, connectivityEnvProblems: [] });
    for (const address of ["198.51.100.10", "::ffff:198.51.100.10", "2001:0db8:0:0::10"]) {
      expect(agencyVpnNodeOf(config, address)).toBe("vpn-test");
    }
    expect(agencyVpnNodeOf(config, "198.51.100.11")).toBeNull();
    expect(agencyVpnNodeOf(config, "not an address")).toBeNull();
    expect(agencyVpnNodeOf(load({}), "198.51.100.10")).toBeNull();
  });

  it("boots with a broken value read as absent, and says where without repeating it", () => {
    const secret = "TOPSECRETVALUE";
    const [node] = probe.nodes;
    for (const raw of [
      secret,
      Buffer.from(`{"seed": "${secret}`).toString("base64"),
      encode({ ...probe, [secret]: secret }),
      encode({ ...probe, nodes: [{ ...node, egressIps: [secret] }] }),
      encode({ ...probe, nodes: [{ ...node, modes: [{ ...node!.modes[0], awgParams: { [`${secret}-${secret}`]: secret } }] }] }),
    ]) {
      const config = load({ CONNECTIVITY_EDGE_IPV4: secret, CONNECTIVITY_VPN_PROBE: raw });
      expect(config).toMatchObject({ connectivityEdgeIpv4: null, connectivityVpnProbe: null });
      expect(config.connectivityEnvProblems).toHaveLength(2);
      expect(config.connectivityEnvProblems!.join(" ")).not.toContain(secret);
      expect(config.connectivityEnvProblems!.join(" ")).not.toContain(raw);
    }
    expect(parseConnectivityEnv({ vpnProbe: encode({ ...probe, nodes: [{ ...node, egressIps: ["x"] }] }) }).problems)
      .toEqual([expect.stringMatching(/^CONNECTIVITY_VPN_PROBE is refused at nodes\.0\.egressIps\.0 /)]);
    expect(getDescriptor("connectivityVpnProbe")).toBeUndefined();
    expect(getDescriptor("connectivityEdgeIpv4")).toBeUndefined();
  });
});

describe("a connection report", () => {
  const problemsOf = (report: unknown) => {
    const parsed = connectivityReportV1Schema.safeParse(report);
    return parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  };
  const withSummary = (summary: string): ConnectivityReportV1 => {
    const report = connectivityReport();
    return { ...report, checks: [{ ...report.checks[0]!, summary }] };
  };

  it("takes a check nobody has invented yet, and nothing outside its shape", () => {
    const report = connectivityReport();
    expect(problemsOf(report)).toEqual([]);
    expect(problemsOf({ ...report, checks: [{ ...report.checks[0], type: "test.future" }] })).toEqual([]);
    expect(problemsOf({ ...report, note: "x" })).not.toEqual([]);
    expect(problemsOf({ ...report, verdicts: [] })).not.toEqual([]);
    expect(problemsOf({ ...report, schemaVersion: 2 })).not.toEqual([]);
    expect(problemsOf({ ...report, checks: Array.from({ length: 161 }, () => report.checks[0]) })).not.toEqual([]);
    expect(problemsOf({ ...report, clock: { ...report.clock, offsetMs: 1e13 } })).not.toEqual([]);
  });

  it("holds an episode whose times Postgres can keep", () => {
    const report = connectivityReport();
    const run = (over: Partial<ConnectivityReportV1["run"]>) => problemsOf({ ...report, run: { ...report.run, ...over } });
    expect(run({ phase: "open", endedAt: null })).toEqual([]);
    expect(run({ phase: "closed", endedAt: null })).not.toEqual([]);
    expect(run({ endedAt: "2026-12-22T09:59:59Z" })).not.toEqual([]);
    expect(run({ startedAt: "0000-01-01T00:00:00Z" })).not.toEqual([]);
  });

  it("is refused with a key, a ticket, a signed or media address, or a character that hides text", () => {
    for (const text of [
      `ключ ${randomBytes(32).toString("base64")}`,
      "CGD-7K2M-QX4T-9ZRB",
      "cgd-7k2m-qx4t-9zrb",
      "Authorization: DiagTicket x",
      "https://pw365.ompcdn.com/files/a1/thumb.jpg",
      "pw365.ompcdn.com/files/a1?sig=x",
      "https://pw365.ompcdn.com/cdn-cgi/image/width=80/files/a1",
      "https://cdn.example.com/a?w=1&Signature=x",
      "a\u0000b", "a\u001bb", "a\nb", "a\u202eb", "a\u2066b", "a\ud83d",
    ]) {
      expect(problemsOf(withSummary(text)), JSON.stringify(text)).toEqual([expect.stringMatching(/^checks\.0\.summary: the text holds /)]);
    }
  });

  it("is taken with any address, the extension's codes and the edge's own service files", () => {
    for (const text of [
      "Внешний адрес 198.51.100.10, шлюз 192.168.1.1, 2001:db8::1 🙂",
      "CG-GATE-CHAT-LOADING, CG-HOST-CHAT-UNKNOWN",
      "pw365.ompcdn.com: 16384 из 53380 байт",
      "https://pw365.ompcdn.com/cdn-cgi/styles/cf.errors.css",
      "https://pw365.ompcdn.com/cdn-cgi/trace",
      "sha256 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    ]) {
      expect(problemsOf(withSummary(text)), text).toEqual([]);
    }
  });

  it("is listed by its worst verdict", () => {
    const verdict = (code: string, status: "ok" | "warn" | "fail" | "unknown") => ({ code, status, title: code });
    expect(connectivityHeadline({ verdicts: [verdict("fine", "ok"), verdict("slow", "warn"), verdict("cut", "fail"), verdict("dead", "fail")] }))
      .toEqual({ status: "fail", verdictCode: "cut" });
    expect(connectivityHeadline({ verdicts: [verdict("fine", "ok"), verdict("unsure", "unknown")] }))
      .toEqual({ status: "unknown", verdictCode: "unsure" });
  });
});

it("a ticket's code is twelve letters a person does not mix up", () => {
  const codes = Array.from({ length: 200 }, newDiagTicketCode);
  for (const code of codes) expect(code).toMatch(/^CGD(?:-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
  expect(new Set(codes).size).toBe(codes.length);
});
