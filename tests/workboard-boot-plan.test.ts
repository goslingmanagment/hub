import { existsSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { FAN_PULSE_QUEUES } from "../packages/contracts/src/fan-pulse.ts";
import { createKernelClient } from "../packages/contracts/src/sdk-runtime.ts";
import { kernelOperations } from "../packages/sdk/src/index.ts";
import {
  workboardBootAddress, workboardBootChunks, workboardBootFirst, workboardBootPlan, workboardBootViewer, type WorkboardBootViewer,
} from "../packages/shared/src/workboard-boot.ts";
import { moscowToday } from "../packages/ui/src/moscow.ts";
import { parsePeriod, resolvePeriod } from "../packages/ui/src/period.ts";
import { shiftParams, shiftsWindow } from "../apps/workboard/src/shared/shiftsWindow.ts";
import { MAX_DAYS, readWindow } from "../apps/workboard/src/screens/sales/window.ts";

// What Workboard's page comes with (packages/shared workboard-boot.ts) is taken by the client only when the address is the
// very one the screen asks: the plan is held here to the screens' own windows and to the SDK's addresses.

const NOW = Date.parse("2026-12-23T09:00:00.000Z");
const NAV = "/api/v1/workboard/nav";
const viewerOf = (role: string, more: object = {}) => workboardBootViewer({ user: { role }, ...more });
const OWNER = viewerOf("owner");
const LEAD = viewerOf("team_lead", { teams: { lead: [1] } });
const CHATTER = viewerOf("chatter", { teams: { lead: [] } });
const LEADING_CHATTER = viewerOf("chatter", { teams: { lead: [1] } });
const NARROW_OWNER = viewerOf("owner", { narrow: true });

const readsOf = (path: string, viewer: WorkboardBootViewer) => workboardBootPlan(workboardBootAddress(`/workboard${path}`)!, viewer, NOW).reads;

/** The addresses the SDK asks for these calls. */
async function asked(calls: (kernel: ReturnType<typeof createKernelClient>) => Array<Promise<unknown>>) {
  const urls: string[] = [];
  const kernel = createKernelClient(kernelOperations, {
    baseUrl: "",
    fetch: (input) => {
      urls.push(String(input));
      return Promise.reject(new Error("not sent"));
    },
  });
  await Promise.allSettled(calls(kernel));
  return urls;
}

const PERIODS = [
  "", "?week=2026-12-14", "?week=2026-12-16", "?week=2027-02-01", "?week=nonsense", "?days=14", "?days=30", "?days=7", "?from=2026-12-01&to=2026-12-05",
  "?from=2026-12-20&to=2027-01-20", "?from=2026-06-01&to=2026-12-10", "?from=2024-01-01&to=2026-12-23", "?from=2026-12-24&to=2026-12-30",
  "?from=2026-12-09&to=2026-12-01", "?days=30&page=mia-1", "?week=2026-12-14&page=all", "?from=2026-10-01&to=2026-10-02",
];

describe("the addresses of the first reads", () => {
  it.each(PERIODS)("are the shift and sales screens' own for the period %s", async (search) => {
    const today = moscowToday(new Date(NOW));
    const params = new URLSearchParams(search);
    const period = resolvePeriod(parsePeriod(params, today), today);
    const window = shiftsWindow(period);
    const page = params.get("page") === "all" ? null : params.get("page");
    const team = await asked((kernel) => [kernel.teamShiftSales({ query: { ...shiftParams(window, page), with: "numbers" } })]);
    const own = await asked((kernel) => [kernel.accountShiftJournal({ query: shiftParams(window) })]);
    expect(readsOf(`/shifts${search}`, OWNER)).toEqual([NAV, ...team]);
    expect(readsOf(`/shifts/team${search}`, CHATTER)).toEqual([NAV, ...team]);
    expect(readsOf(`/shifts/mine${search}`, LEAD)).toEqual([NAV, ...team]);
    for (const path of ["/shifts", "/shifts/mine"]) expect(readsOf(path + search, CHATTER)).toEqual([NAV, ...own]);

    // «Отчёты» (`useTeamShiftReports`): the same window and page, whoever opens them, and one person when the address names one.
    const reports = await asked((kernel) => [
      kernel.teamShiftReports({ query: shiftParams(window, page) }), kernel.teamShiftReports({ query: { ...shiftParams(window, page), userId: 7 } }),
    ]);
    for (const viewer of [OWNER, LEAD, CHATTER, NARROW_OWNER]) expect(readsOf(`/shifts/reports${search}`, viewer)).toEqual([NAV, reports[0]]);
    const and = search === "" ? "?" : "&";
    expect(readsOf(`/shifts/reports${search}${and}person=7`, OWNER)).toEqual([NAV, reports[1]]);
    expect(readsOf(`/shifts/reports${search}${and}person=kate`, OWNER)).toEqual([NAV, reports[0]]);

    const { from, to, beyond } = readWindow(period, today, MAX_DAYS.sales);
    const ppv = await asked((kernel) => (beyond ? [] : [kernel.teamSalesPpv({ query: { from, to } })]));
    expect(readsOf(`/sales/price${search}`, CHATTER)).toEqual([NAV, ...ppv]);
    const replies = await asked((kernel) => (beyond ? [] : [kernel.teamSalesReplies({ query: { from, to } })]));
    expect(readsOf(`/sales/speed${search}`, CHATTER)).toEqual([NAV, ...replies]);
    const summary = await asked((kernel) => period.days > MAX_DAYS.sales ? [] : [kernel.teamPeopleSummary({
      query: { from: window.from, to: window.to, ...(page ? { pageLabel: page } : {}) },
    })]);
    expect(readsOf(`/team${search}`, LEADING_CHATTER)).toEqual([NAV, ...summary]);
    expect(readsOf(`/team${search}`, NARROW_OWNER)).toEqual([NAV]);
  });

  it("are the home's of who opened it", async () => {
    const own = [NAV, ...await asked((kernel) => [
      kernel.workboardToday(), kernel.accountShiftJournal({ query: { days: 7 } }), kernel.accountHomePreferences(), kernel.accountShiftLive(),
    ])];
    const team = [NAV, ...await asked((kernel) => [
      kernel.workboardToday(), kernel.teamShiftSales({ query: { days: 7, until: "2026-12-23", with: "numbers" } }),
      kernel.mattersList({ query: { state: "open", limit: 500 } }), kernel.teamShiftReports({ query: { days: 7, until: "2026-12-23", only: "totals" } }),
    ])];
    for (const path of ["", "/", "/today", "/beta/today"]) {
      expect(readsOf(path, CHATTER)).toEqual(own);
      expect(readsOf(path, OWNER)).toEqual(team);
    }
    expect(readsOf("/", LEAD)).toEqual(team);
    expect(readsOf("/?home=mine", LEAD)).toEqual(own);
    expect(readsOf("/?home=mine", OWNER)).toEqual(team);
    expect(readsOf("/", LEADING_CHATTER)).toEqual(own);
    expect(readsOf("/?home=team", LEADING_CHATTER)).toEqual(team);
    // Opened from the extension, the owner is a chatter here.
    expect(readsOf("/?home=team", NARROW_OWNER)).toEqual(own);
  });

  it("are the other screens' own", async () => {
    const list = { state: "open", limit: 500 } as const;
    expect(readsOf("/waiting", OWNER)).toEqual([NAV, ...await asked((kernel) => [kernel.mattersList({ query: list }), kernel.mattersWaiting({ query: {} }), kernel.pages()])]);
    expect(readsOf("/waiting", CHATTER)).toEqual([NAV, ...await asked((kernel) => [kernel.mattersList({ query: { ...list, view: "inbox" } })])]);
    expect(readsOf("/customs/K-12", CHATTER)).toEqual([NAV, ...await asked((kernel) => [kernel.customOrdersBoard({ query: {} })])]);
    expect(readsOf("/reactivation", CHATTER)).toEqual([NAV, ...await asked((kernel) => [kernel.fanPulsePages({ query: {} })])]);
    expect(readsOf("/reactivation", NARROW_OWNER)).toEqual([NAV]);
    expect(readsOf("/reactivation", viewerOf("owner", { test: true }))).toEqual([NAV]);
    expect(readsOf("/report", CHATTER)).toEqual(await asked((kernel) => [kernel.shiftReportCurrent()]));
    expect(readsOf("/report/812?sale=9", CHATTER)).toEqual(await asked((kernel) => [kernel.shiftReport({ params: { shiftId: 812 } })]));
    // A shift's key in the address: a Moscow minute, or an instant (`shiftKey`, shared/links.tsx).
    for (const [key, at] of [["2026-12-22T10:05", "2026-12-22T07:05:00.000Z"], ["2026-12-22T07%3A05%3A09.123Z", "2026-12-22T07:05:09.123Z"]] as const) {
      expect(readsOf(`/shifts/7/${key}?chat=x`, OWNER))
        .toEqual([NAV, ...await asked((kernel) => [kernel.teamShiftReviewSummary({ query: { userId: 7, at } })])]);
    }
    expect(readsOf("/shifts/7/%E0%A4%A", OWNER)).toEqual([NAV]);
    expect(readsOf("/fans", CHATTER)).toEqual([NAV, ...await asked((kernel) => [kernel.fanPages()])]);
    expect(readsOf("/shifts/schedule", CHATTER)).toEqual([NAV, ...await asked((kernel) => [kernel.workboardToday()])]);
    expect(readsOf("/learn", CHATTER)).toEqual([NAV]);
    // A content manager has no screen here.
    expect(readsOf("/shifts", viewerOf("content_manager", { teams: { lead: [] } }))).toEqual([]);
  });

  it("are the first part of the queue the address of «Реактивация» names", async () => {
    const reads = async (pageLabel: string, queue: (typeof FAN_PULSE_QUEUES)[number]) =>
      [NAV, ...await asked((kernel) => [kernel.fanPulsePages({ query: { counts: "0" } }), kernel.fanPulseList({ params: { pageLabel }, query: { queue, limit: 50 } })])];
    expect(readsOf("/reactivation?pulsePage=mia-1", CHATTER)).toEqual(await reads("mia-1", "shift"));
    expect(readsOf("/reactivation?pulsePage=mia%201%2F%26", OWNER)).toEqual(await reads("mia 1/&", "shift"));
    for (const queue of FAN_PULSE_QUEUES) expect(readsOf(`/reactivation?pulsePage=mia-1&queue=${queue}`, OWNER)).toEqual(await reads("mia-1", queue));
    // The browser's own lists are looked for among the shift's people first; an unknown queue is none.
    for (const queue of ["later", "seen", "nonsense", ""]) expect(readsOf(`/reactivation?pulsePage=mia-1&queue=${queue}`, OWNER)).toEqual(await reads("mia-1", "shift"));
    // No page picked: directory with counts.
    const directory = [NAV, ...await asked((kernel) => [kernel.fanPulsePages({ query: {} })])];
    expect(readsOf("/reactivation?queue=risk", CHATTER)).toEqual(directory);
    // One page opened (even empty) or «Источники»: list alone, no background counts.
    const listOnly = [NAV, ...await asked((kernel) => [kernel.fanPulsePages({ query: { counts: "0" } })])];
    for (const search of ["?pulsePage=", "?mode=sources", "?source=4", "?pulsePage=mia-1&mode=sources", "?pulsePage=mia-1&source=4"]) {
      expect(readsOf(`/reactivation${search}`, CHATTER), search).toEqual(listOnly);
    }
    expect(readsOf("/reactivation?pulsePage=mia-1", NARROW_OWNER)).toEqual([NAV]);
  });

  it("begin with the live cursor only where Workboard's frame takes it", () => {
    const first = (path: string) => workboardBootFirst(workboardBootAddress(`/workboard${path}`)!);
    for (const path of ["/", "/shifts", "/shifts/reports", "/reports"]) expect(first(path), path).toEqual(["/api/v1/workboard/live?wait=0", "/api/v1/auth/me"]);
    for (const path of ["/report", "/report/", "/report/812?sale=9", "/beta/report"]) expect(first(path), path).toEqual(["/api/v1/auth/me"]);
  });

  it("never reach the ledger's pay", () => {
    const paths = ["/", "/?home=team", "/shifts", "/shifts/mine", "/shifts/team", "/shifts/reports", "/shifts/7/2026-12-22T10:05", "/sales", "/waiting", "/report", "/report/5", "/customs",
      "/reactivation", "/money", "/money/debts", "/money/mine", "/money/pots", "/payouts", "/account", "/team/kate"];
    for (const viewer of [OWNER, LEAD, CHATTER, LEADING_CHATTER, NARROW_OWNER]) {
      for (const url of paths.flatMap((path) => readsOf(path, viewer))) {
        expect(url).not.toMatch(/\/account\/(pay|pots|reports)|\/team\/ledger|\/payouts|\/pots/);
      }
    }
  });
});

it("leaves the plain page to frames, the classic board, previews, specimens and assets", () => {
  for (const url of ["/workboard/frame/report", "/workboard/frame/other?x=1", "/workboard/classic", "/workboard/classic/shifts", "/workboard/preview/1", "/workboard/preview",
    "/workboard/Preview/1/today", "/workboard/beta/preview/1", "/workboard/__specimen", "/workboard/assets/x.js", "/workboardx", "/shifts"]) {
    expect(workboardBootAddress(url), url).toBeNull();
  }
  expect(workboardBootAddress("/workboard/previews")?.path).toBe("/previews");
});

it("names chunks by files that are there", () => {
  const paths = [
    "/", "/shifts", "/shifts/team", "/shifts/7/2026-12-22T10:05", "/shifts/schedule", "/shifts/reports", "/sales", "/sales/list",
    "/sales/greetings", "/sales/speed", "/sales/mass", "/waiting", "/customs", "/reactivation", "/report", "/team", "/team/7",
    "/team/newcomers", "/fans", "/fans/followers", "/fans/fansly/7", "/money", "/money/debts", "/money/pots", "/learn", "/start", "/account",
  ];
  const names = new Set(paths.flatMap((path) => {
    const address = workboardBootAddress(`/workboard${path}`)!;
    return [...workboardBootChunks(address), ...[OWNER, CHATTER].flatMap((viewer) => workboardBootPlan(address, viewer, NOW).chunks)];
  }));
  expect(names.size).toBeGreaterThan(12);
  for (const name of names) expect(existsSync(`apps/workboard/${name}`), name).toBe(true);
});
