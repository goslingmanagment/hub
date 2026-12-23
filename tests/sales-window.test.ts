import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import type { AuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { BadRequestError } from "../apps/runtime/src/services/errors.ts";
import { readTeamEmptyHours, readTeamGreetings } from "../apps/runtime/src/services/team-coverage.ts";
import { readTeamSalesPpv, readTeamSalesReplies, salesWindow } from "../apps/runtime/src/services/team-sales.ts";
import { readTeamWinBackResults } from "../apps/runtime/src/services/win-back.ts";

// The period of «Продажи»: days back from today, as ever, or the Moscow days from–to, cut at now.

const read = vi.hoisted(() => ({ ppv: vi.fn(), replies: vi.fn(), empty: vi.fn(), greetings: vi.fn(), broadcasts: vi.fn(), win: vi.fn() }));
vi.mock("@agency_hub_core/db", async (original) => ({
  ...await original<object>(), listPpvFacts: read.ppv, listEmptyHours: read.empty, listGreetings: read.greetings, listBroadcasts: read.broadcasts, listWinBackResults: read.win,
}));
vi.mock("../apps/runtime/src/services/automated-texts.ts", async (original) => ({ ...await original<object>(), readReplyDelayCounts: read.replies }));

const now = new Date("2026-12-22T22:30:00Z"); // 01:30 of the 23rd in Moscow.
const window = (period: Parameters<typeof salesWindow>[0], max = 31) => {
  const { from, to } = salesWindow(period, now, max);
  return [from.toISOString(), to.toISOString()];
};

describe("salesWindow", () => {
  it("counts days back from today's Moscow midnight, to now", () => {
    expect(window({ days: 1 })).toEqual(["2026-12-22T21:00:00.000Z", now.toISOString()]);
    expect(window({ days: 7 })).toEqual(["2026-12-16T21:00:00.000Z", now.toISOString()]);
  });

  it("takes the pair from the first midnight to the one after the last day", () => {
    expect(window({ from: "2026-12-01", to: "2026-12-07" })).toEqual(["2026-11-30T21:00:00.000Z", "2026-12-07T21:00:00.000Z"]);
    expect(window({ from: "2026-12-22", to: "2026-12-22" })).toEqual(["2026-12-21T21:00:00.000Z", "2026-12-22T21:00:00.000Z"]);
    // Next to each other: no moment in both, none in neither.
    expect(window({ from: "2026-12-01", to: "2026-12-07" })[1]).toBe(window({ from: "2026-12-08", to: "2026-12-10" })[0]);
  });

  it("ends today, and a day still to come, at now", () => {
    expect(window({ from: "2026-12-17", to: "2026-12-23" })).toEqual(window({ days: 7 }));
    expect(window({ from: "2026-12-23", to: "2026-12-25" })).toEqual(["2026-12-22T21:00:00.000Z", now.toISOString()]);
  });

  it("takes the pair's own length beside it and refuses any other", () => {
    expect(window({ days: 7, from: "2026-12-01", to: "2026-12-07" })).toEqual(window({ from: "2026-12-01", to: "2026-12-07" }));
    expect(() => window({ days: 30, from: "2026-12-01", to: "2026-12-07" })).toThrow("not both");
  });

  it.each([
    [{}], [{ from: "2026-12-01" }], [{ to: "2026-12-01" }], [{ days: 7, to: "2026-12-01" }], [{ from: "2026-12-02", to: "2026-12-01" }],
    [{ from: "2026-11-31", to: "2026-12-01" }], [{ from: "2026-12-1", to: "2026-12-02" }], [{ from: "2026-12-24", to: "2026-12-25" }],
  ])("refuses %j", (period) => {
    expect(() => window(period)).toThrow(BadRequestError);
  });

  it("takes the widest period and refuses a day more", () => {
    expect(window({ from: "2026-11-01", to: "2026-12-01" })).toHaveLength(2);
    expect(() => window({ from: "2026-11-01", to: "2026-12-02" })).toThrow("At most 31 days");
    expect(window({ from: "2026-09-03", to: "2026-12-01" }, 90)).toHaveLength(2);
  });
});

describe("the five reads of «Продажи»", () => {
  const app = { db: {} } as AppContext;
  const principal = { authMethod: "session", user: { id: 1, role: "owner" }, assignedPageIds: [] } as unknown as AuthPrincipal;
  const reads = { ppv: readTeamSalesPpv, replies: readTeamSalesReplies, empty: readTeamEmptyHours, greetings: readTeamGreetings, win: readTeamWinBackResults } as const;
  const run = (name: keyof typeof reads, query: Parameters<typeof salesWindow>[0]) => reads[name](app, principal, { query, pageScope: undefined });

  beforeEach(() => {
    vi.useFakeTimers({ now });
    for (const one of Object.values(read)) one.mockReset().mockResolvedValue([]);
    return () => { vi.useRealTimers(); };
  });

  it.each(Object.keys(reads) as Array<keyof typeof reads>)("%s reads and names the period asked for", async (name) => {
    const past = { from: new Date("2026-11-30T21:00:00Z"), to: new Date("2026-12-07T21:00:00Z") };
    const answer = await run(name, { from: "2026-12-01", to: "2026-12-07" });
    expect(read[name].mock.calls[0]![1]).toMatchObject(past);
    expect(answer).toMatchObject({ from: past.from.toISOString(), to: past.to.toISOString(), serverNow: now.toISOString() });
    await run(name, { days: 7 });
    const sevenDays = read[name].mock.calls.at(-1)![1];
    await run(name, { from: "2026-12-17", to: "2026-12-23" });
    expect(read[name].mock.calls.at(-1)![1]).toEqual(sevenDays);
    await expect(run(name, { from: "2026-12-07", to: "2026-12-01" })).rejects.toBeInstanceOf(BadRequestError);
  });

  it("counts each PPV once under its page and once under its author, whatever order the rows came in", async () => {
    const ppv = (pageId: number, userId: number | null, priceMills: number, netMills: number, firstPpv = false) => Object.freeze({
      pageId, pageLabel: `page-${pageId}`, platform: "fansly", priceMills, bought: netMills > 0, netMills, firstPpv, userId, username: userId === null ? null : `chatter-${userId}`,
    });
    // Two pages and two authors in turns, one PPV of nobody's; the rows and their list stay as they were read.
    const rows = Object.freeze([ppv(2, 8, 5_000, 4_000, true), ppv(1, 7, 20_000, 16_000), ppv(2, null, 5_000, 0), ppv(1, 8, 30_000, 0, true), ppv(2, 7, 30_000, 24_000)]);
    read.ppv.mockResolvedValue(rows);
    const answer = await readTeamSalesPpv(app, principal, { query: { days: 7 }, pageScope: undefined });
    const sold = (byPrice: (typeof answer.pages)[number]["byPrice"]) => byPrice.filter((cell) => cell.sent > 0).map((cell) => [cell.bucket, cell.sent, cell.netMills]);
    expect(answer.pages.map((page) => ({ ...page, byPrice: sold(page.byPrice), firstPpv: sold(page.firstPpv) }))).toEqual([
      { pageLabel: "page-2", platform: "fansly", total: { sent: 3, bought: 2, netMills: 28_000 }, byPrice: [["upTo10", 2, 4_000], ["25to50", 1, 24_000]], firstPpv: [["upTo10", 1, 4_000]], withoutAuthor: 1 },
      { pageLabel: "page-1", platform: "fansly", total: { sent: 2, bought: 1, netMills: 16_000 }, byPrice: [["10to25", 1, 16_000], ["25to50", 1, 0]], firstPpv: [["25to50", 1, 0]], withoutAuthor: 0 },
    ]);
    expect(answer.chatters.map(({ userId, username, total }) => ({ userId, username, total }))).toEqual([
      { userId: 7, username: "chatter-7", total: { sent: 2, bought: 2, netMills: 40_000 } },
      { userId: 8, username: "chatter-8", total: { sent: 2, bought: 1, netMills: 4_000 } },
    ]);
  });

  it("leaves out the replies whose day is not over, and only those", async () => {
    await run("replies", { from: "2026-12-20", to: "2026-12-22" });
    expect(read.replies.mock.calls[0]![1].to).toEqual(new Date(now.getTime() - 86_400_000));
    read.replies.mockClear();
    const answer = await run("replies", { from: "2026-12-23", to: "2026-12-23" });
    expect(read.replies).not.toHaveBeenCalled();
    expect(answer.to).toBe(answer.from);
  });

  it("tells the subscribers whose seven days are not over by now, not by the period's end", async () => {
    const page = { pageId: 1, pageLabel: "one", platform: "fansly", newSubscribers: 9, autoWelcomed: 0, greeted: 0, greetingMedianSeconds: null, repliedWithinHour: 0, boughtGreeted: 0, boughtNotGreeted: 0, recent: 5 };
    const recent = async (query: Parameters<typeof salesWindow>[0]) => (await run("greetings", query) as { pages: Array<{ recent: number }> }).pages[0]!.recent;
    read.greetings.mockResolvedValue([page]);
    expect(await recent({ days: 14 })).toBe(5);
    expect(read.greetings).toHaveBeenCalledTimes(1);
    expect(await recent({ from: "2026-12-01", to: "2026-12-10" })).toBe(0);
    expect(read.greetings).toHaveBeenCalledTimes(2);
    read.greetings.mockReset().mockResolvedValueOnce([page]).mockResolvedValueOnce([{ ...page, newSubscribers: 3 }]);
    expect(await recent({ from: "2026-12-10", to: "2026-12-20" })).toBe(3);
    expect(read.greetings.mock.calls[1]![1]).toMatchObject({ from: new Date(now.getTime() - 7 * 86_400_000), to: new Date("2026-12-20T21:00:00Z") });
  });
});
