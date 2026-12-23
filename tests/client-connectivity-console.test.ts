import { describe, expect, it } from "vitest";

import { lastedWord, suiteWord } from "../apps/dashboard/src/pages/system/dev/connectivityWords.ts";
import { connectivityCorrelation } from "../apps/runtime/src/services/client-connectivity-console.ts";

// The owner's console of connection diagnostics without a database: what two reports of one moment say together. A wrong
// «only in the browser» sends the owner to mend the wrong thing. The pairs themselves are found in SQL:
// client-connectivity-console.integration.test.ts.

type Report = Parameters<typeof connectivityCorrelation>[0];
type Status = "ok" | "warn" | "fail" | "unknown";

const CODES: Record<string, Record<Status, string>> = {
  ext_outage: { ok: "network_ok", warn: "hub_unreachable", fail: "hub_unreachable", unknown: "unknown" },
  ext_previews: { ok: "preview_ok", warn: "preview_cut", fail: "preview_cut", unknown: "unknown" },
};
const report = (source: Report["source"], suite: string, status: string, over: Partial<Report> & { counterpartId?: string } = {}) => ({
  source, suite, status, platform: "windows", clockStatus: "ok", counterpartId: "pair",
  verdictCode: CODES[suite]?.[status as Status] ?? (suite === "previews" ? "preview_cut" : "name_ru"), ...over,
});
/** Read from both sides: the list shows the pair beside either report. */
const pair = (extension: ReturnType<typeof report>, doctor: ReturnType<typeof report>) => {
  const seen = connectivityCorrelation(extension, [doctor]);
  expect(connectivityCorrelation(doctor, [extension])).toEqual(seen);
  return seen?.state ?? null;
};

describe("an extension's report beside Doctor's", () => {
  const STATUSES: Status[] = ["ok", "warn", "fail", "unknown"];
  const SAME_SERVICE = [["ext_outage", "network"], ["ext_outage", "session"], ["ext_previews", "previews"]] as const;

  it.each(SAME_SERVICE.flatMap(([ext, doc]) => STATUSES.flatMap((e) => STATUSES.map((d) => [ext, e, doc, d] as const))))(
    "%s %s beside %s %s", (ext, extStatus, doc, docStatus) => {
      const expected = extStatus === "ok" ? (docStatus === "ok" ? null : "possible")
        : extStatus === "unknown" || docStatus === "unknown" ? "possible"
        : docStatus === "ok" ? "browser_only" : "both";
      expect(pair(report("chatgoose", ext, extStatus), report("doctor", doc, docStatus))).toBe(expected);
    });

  it.each([
    ["ext_previews", "contentops"], ["ext_previews", "network"], ["ext_previews", "session"], ["ext_previews", "ecosystem"], ["ext_previews", "vpnprobe"],
    ["ext_outage", "previews"], ["ext_outage", "contentops"], ["ext_outage", "stream"], ["ext_outage", "firefox"], ["ext_outage", "onboarding"],
    ["ext_later", "network"],
  ])("%s proves nothing beside %s, whatever it found", (ext, doc) => {
    for (const status of STATUSES) expect(pair(report("chatgoose", ext, "fail"), report("doctor", doc, status))).toBe("possible");
  });

  it("reads a comparison of the VPN and the fault button by what they found", () => {
    const beside = (ext: string, doc: string, status: Status, verdictCode: string) =>
      pair(report("chatgoose", ext, "fail"), report("doctor", doc, status, { verdictCode }));
    expect(beside("ext_outage", "ab_vpn", "ok", "vpn_ok")).toBe("browser_only");
    expect(beside("ext_previews", "ab_vpn", "ok", "vpn_ok")).toBe("browser_only");
    expect(beside("ext_outage", "ab_vpn", "fail", "vpn_breaks_hub")).toBe("both");
    expect(beside("ext_previews", "ab_vpn", "fail", "vpn_breaks_hub")).toBe("possible");
    expect(beside("ext_previews", "ab_vpn", "warn", "vpn_fixes_previews")).toBe("both");
    expect(beside("ext_outage", "ab_vpn", "warn", "vpn_not_seen")).toBe("possible");
    expect(beside("ext_previews", "session", "fail", "preview_cut")).toBe("both");
    expect(beside("ext_outage", "session", "fail", "preview_cut")).toBe("possible");
  });

  it("takes the person's own check for what it found", () => {
    const check = (verdictCode: string) => report("chatgoose", "ext_check", "fail", { verdictCode });
    expect(pair(check("hub_blocked"), report("doctor", "network", "fail"))).toBe("both");
    expect(pair(check("preview_cut"), report("doctor", "network", "ok"))).toBe("possible");
    expect(pair(check("preview_cut"), report("doctor", "previews", "ok"))).toBe("browser_only");
  });

  it("is sure of nothing with a wrong clock or on another computer", () => {
    const outage = report("chatgoose", "ext_outage", "fail");
    for (const over of [{ clockStatus: "gap" }, { clockStatus: "skew" }, { clockStatus: "unknown" }, { platform: "macos" }]) {
      expect(pair(outage, report("doctor", "network", "ok", over))).toBe("possible");
      expect(pair({ ...outage, ...over }, report("doctor", "network", "fail"))).toBe("possible");
    }
  });

  it("takes the strongest word of several reports, and links only those that say it", () => {
    const beside = (...doctors: Array<[suite: string, status: Status]>) => connectivityCorrelation(report("chatgoose", "ext_outage", "fail"),
      doctors.map(([suite, status], index) => report("doctor", suite, status, { counterpartId: `d${index}` })));
    expect(beside(["contentops", "ok"], ["network", "ok"])).toEqual({ state: "browser_only", receiptIds: ["d1"] });
    expect(beside(["network", "ok"], ["session", "fail"], ["contentops", "fail"])).toEqual({ state: "both", receiptIds: ["d1"] });
    expect(beside()).toEqual({ state: "no_doctor_data", receiptIds: [] });
    expect(connectivityCorrelation(report("chatgoose", "ext_check", "ok"), [])).toBeNull();
    expect(connectivityCorrelation(report("doctor", "network", "fail"), [])).toBeNull();
  });
});

describe("the list of reports", () => {
  it("does not call an outage of a closed window «still going»", () => {
    const now = Date.parse("2026-12-23T12:00:00.000Z");
    const lasted = (startedAt: string, over: Partial<Parameters<typeof lastedWord>[0]> = {}) =>
      lastedWord({ phase: "open", durationSec: null, startedAt, ...over }, now);
    expect(lasted("2026-12-23T11:05:00.000Z")).toBe("ещё идёт");
    expect(lasted("2026-12-23T10:59:00.000Z")).toBe("конец неизвестен");
    expect(lasted("2026-12-20T10:00:00.000Z", { phase: "closed", durationSec: 95 })).not.toMatch(/ид[её]т|неизвестен/);
    expect(lasted("2026-12-20T10:00:00.000Z", { phase: "manual" })).toBe("—");
  });

  it("has a name for every suite of the two programs", () => {
    for (const suite of ["network", "previews", "session", "stream", "ecosystem", "contentops", "ab_vpn", "vpnprobe", "firefox", "onboarding", "ext_outage", "ext_previews", "ext_check"]) {
      expect(suiteWord(suite)).not.toBe(suite);
    }
  });
});
