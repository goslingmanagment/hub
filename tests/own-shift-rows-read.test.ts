import { describe, expect, it, vi } from "vitest";

import { ownShiftsWindow, type AccountReportsResponse } from "../packages/contracts/src/index.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import type { HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import type * as StatsModule from "../apps/runtime/src/services/chatter-stats.ts";
import type * as HandinsModule from "../apps/runtime/src/services/shift-handins.ts";

// The ledger is asked once for the report days of a window and of the one before it: the two share a day.

const NOW = new Date("2026-12-16T09:00:00Z");

const ledger = vi.hoisted(() => ({ asked: [] as Array<{ from: string; to: string }>, down: false, reports: [] as unknown[] }));
vi.mock("../apps/runtime/src/services/ledger-reports.ts", () => ({
  readAccountReports: async (_app: unknown, _principal: unknown, query: { from: string; to: string }) => {
    ledger.asked.push(query);
    if (ledger.down) throw new Error("the ledger is away");
    return { ...query, postsRead: true, reports: (ledger.reports as Array<{ reportDate: string }>).filter((one) => one.reportDate >= query.from && one.reportDate <= query.to) };
  },
}));
vi.mock("../apps/runtime/src/services/chatter-stats.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof StatsModule>()),
  readAccountChatterStats: async () => ({ shifts: [] }),
}));
vi.mock("../apps/runtime/src/services/shift-handins.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof HandinsModule>()),
  handinActorOf: () => ({}),
  listShiftReports: async () => ({ enabled: false, reports: [] }),
}));

const { joinedReportDays, readAccountShifts, reportsOfDays } = await import("../apps/runtime/src/services/own-shift-rows.ts");

const principal = { authMethod: "session", authSessionId: 1, user: { id: 7, username: "mira", role: "chatter" } } as unknown as HumanAuthPrincipal;
const windowsOf = (days: number, until?: string) => {
  const window = ownShiftsWindow({ days, until, now: NOW.getTime() });
  return { current: { from: window.reportsFrom, to: window.reportsTo }, previous: { from: window.previous.reportsFrom, to: window.previous.reportsTo } };
};
const post = (reportDate: string, totalMills: number) => ({
  id: null, reportDate, windowFrom: null, windowTo: null, version: null, versions: null, status: "posted", totalMills, draftTotalMills: null,
  savedAt: null, postedAt: `${reportDate}T18:00:00.000Z`, pages: [], lines: [],
});

describe("the ledger's report days of two windows", () => {
  it("are one stretch when they share a day or touch, and each its own apart, empty, or longer than one read", () => {
    const { current, previous } = windowsOf(7);
    expect(previous.to >= current.from).toBe(true);
    expect(joinedReportDays(current, previous)).toEqual({ from: previous.from, to: current.to });
    expect(joinedReportDays({ from: "2026-12-10", to: "2026-12-12" }, { from: "2026-12-07", to: "2026-12-09" })).toEqual({ from: "2026-12-07", to: "2026-12-12" });
    expect(joinedReportDays({ from: "2026-12-10", to: "2026-12-12" }, { from: "2026-12-05", to: "2026-12-08" })).toBeNull();
    expect(joinedReportDays({ from: "2026-12-10", to: "2026-12-09" }, { from: "2026-12-05", to: "2026-12-10" })).toBeNull();
    // 62 days are one read of the ledger, 63 are not.
    expect(joinedReportDays({ from: "2026-11-15", to: "2026-12-16" }, { from: "2026-10-16", to: "2026-11-15" })).toEqual({ from: "2026-10-16", to: "2026-12-16" });
    expect(joinedReportDays({ from: "2026-11-15", to: "2026-12-16" }, { from: "2026-10-15", to: "2026-11-15" })).toBeNull();
  });

  it("read once are cut back to each window, the shared day in both", () => {
    const read = { from: "2026-12-01", to: "2026-12-16", postsRead: true, reports: [post("2026-12-16", 3), post("2026-12-09", 2), post("2026-12-02", 1)] } as unknown as AccountReportsResponse;
    const days = (from: string, to: string) => reportsOfDays(read, { from, to }).reports.map((one) => one.reportDate);
    expect(days("2026-12-09", "2026-12-16")).toEqual(["2026-12-16", "2026-12-09"]);
    expect(days("2026-12-01", "2026-12-09")).toEqual(["2026-12-09", "2026-12-02"]);
  });

  it("are asked of the ledger once, and the answer is that of two reads", async () => {
    const { current, previous } = windowsOf(7);
    ledger.reports = [post("2026-12-15", 90_000), post("2026-12-07", 40_000), post("2026-12-05", 20_000)];
    ledger.asked = [];
    const answer = await readAccountShifts({} as AppContext, principal, { days: 7 }, NOW);
    expect(ledger.asked).toEqual([{ from: previous.from, to: current.to }]);
    expect(answer.reportsRead).toBe(true);
    // The reports of the days before the window are the comparison's alone.
    expect(answer.rows.map((row) => row.report?.reportDate)).toEqual(["2026-12-15"]);
    expect(answer.previous.reportedMills).toBe(60_000);
  });

  it("leave the shifts alone when the ledger is away", async () => {
    ledger.down = true;
    const answer = await readAccountShifts({} as AppContext, principal, { days: 7 }, NOW);
    expect(answer.reportsRead).toBe(false);
    expect(answer.previous.reportedMills).toBeNull();
    ledger.down = false;
  });
});
