import { describe, expect, it } from "vitest";

import type { ComputedWork } from "../apps/runtime/src/services/chatter-shifts.ts";
import { aiOf, liveNumbersJobs, periodQualityOf, personNowOf } from "../apps/runtime/src/services/team-people-stats.ts";
import { numbersKey, teamWindowKey, type ShiftMoney, type TeamWindow } from "../apps/runtime/src/services/team-shift-sales.ts";

// «Команда»'s two reads cut one window (team-people-stats.ts): the window is one read whoever is asked about; a
// period's numbers are never the average of an incomplete set; the AI spend not read is never $0.

const NOW = new Date("2026-12-18T12:00:00Z");
const HOUR = 3_600_000;

function work(startedAt: number, hours: number, ongoing = false): ComputedWork {
  const endedAt = startedAt + hours * HOUR;
  return {
    kind: "shift", startedAt, endedAt, ongoing, workedMinutes: hours * 60, pauses: [], lastInputAt: endedAt, lastBeatAt: endedAt,
    pages: new Map([["p-1", hours * 60]]), messages: new Map([["p-1", 40]]), salesSince: new Map([["p-1", startedAt]]),
  };
}

const value = { replyMedianSeconds: 60, unansweredAtEnd: 2, aiUneditedShare: 0.5, messages: 40, replies: 10, repliesWithinHour: 9 };

describe("the team window's key", () => {
  it("names the window, the pages, the viewer's pages and the realm, never the person asked about", () => {
    const input = { days: 14, until: "2026-12-18", pages: [3, 1] as const, scope: [1, 3] as const, realm: "live" as const, hideNobody: false };
    expect(teamWindowKey(input)).toBe(teamWindowKey({ ...input, pages: [1, 3], scope: [3, 1] }));
    expect(teamWindowKey(input)).toBe("from=2026-12-05|to=2026-12-18|realm=live|pages=[1,3]|scope=[1,3]|hideNobody=false");
    expect(teamWindowKey({ ...input, pages: "all", scope: "all" })).not.toBe(teamWindowKey({ ...input, pages: [], scope: [] }));
    expect(teamWindowKey({ ...input, hideNobody: true })).not.toBe(teamWindowKey(input));
    // A read from the shift book is never shared with one computed live (the owner's switch moved meanwhile).
    expect(teamWindowKey({ ...input, fromBook: true })).not.toBe(teamWindowKey(input));
  });
});

describe("a period's numbers", () => {
  it("are the average of the finished shifts, the one going on aside", () => {
    const quality = periodQualityOf([
      { ongoing: false, quality: { status: "stored", value } },
      { ongoing: false, quality: { status: "live", value: { ...value, replyMedianSeconds: 120, unansweredAtEnd: 4 } } },
      { ongoing: true, quality: { status: "pending", value: null } },
    ]);
    expect(quality).toEqual({
      status: "live",
      value: { shifts: 2, replyMedianSeconds: 90, unansweredAtEnd: 3, aiUneditedShare: 0.5, replies: 20, repliesWithinHour: 18 },
    });
  });

  it("wait for a finished shift still without numbers: no value, never an average of the rest nor a zero", () => {
    expect(periodQualityOf([
      { ongoing: false, quality: { status: "stored", value } },
      { ongoing: false, quality: { status: "pending", value: null } },
    ])).toEqual({ status: "pending", value: null });
  });

  it("have no value without a finished shift", () => {
    expect(periodQualityOf([{ ongoing: true, quality: { status: "live", value } }])).toEqual({ status: "stored", value: null });
  });
});

describe("the AI spend of a person", () => {
  it("sums the person's logins; no request is null; not read is unavailable, never $0", () => {
    const spend = new Map([[1, 1_500_000], [2, 500_000]]);
    expect(aiOf(spend, [1, 2, 3])).toEqual({ status: "ready", microUsd: 2_000_000 });
    expect(aiOf(spend, [4])).toEqual({ status: "ready", microUsd: null });
    expect(aiOf(null, [1])).toEqual({ status: "unavailable" });
  });
});

/** A window with these current shifts of login 5 and their stored rows (`stored` — which have one). */
function windowOf(shifts: ComputedWork[], stored: readonly boolean[], extra: Partial<TeamWindow> = {}): { window: TeamWindow; money: ShiftMoney[] } {
  const money = shifts.map((one) => ({
    userId: 5, username: "five", work: one, held: [], current: true, date: "2026-12-18", ruled: false, own: [], salesNetMills: 0, overlapNetMills: 0,
    overlapIds: new Set<number>(),
  }));
  const numbers = new Map(shifts.map((one, index) => [numbersKey(5, one.startedAt), {
    job: { userId: 5, username: "five", shift: one, end: one.endedAt, pages: [], allFansPageIds: [], pageWatches: [], colleagueSpans: [] },
    row: stored[index] ? ({} as never) : null,
  }]));
  const window = {
    now: NOW,
    input: { days: 7, until: "2026-12-18", now: NOW, pages: "all", scope: "all", realm: "live", hideNobody: false },
    window: { from: Date.parse("2026-12-11T21:00:00Z"), to: NOW.getTime(), previousFrom: 0, previousTo: 0, sameTime: true, dates: [] },
    read: { money } as never,
    numbers,
    openings: [],
    recent: new Map(),
    ...extra,
  } as unknown as TeamWindow;
  return { window, money };
}

describe("the numbers a card counts itself", () => {
  it("are at most two: the finished shifts the table lacks first, the newest first, then the one going on", () => {
    const day = (n: number) => Date.parse("2026-12-10T08:00:00Z") + n * 24 * HOUR;
    const shifts = [work(day(0), 6), work(day(1), 6), work(day(2), 6), work(day(3), 6), work(day(8) - 2 * HOUR, 3, true)];
    const { window, money } = windowOf(shifts, [false, true, false, false, false]);
    expect(liveNumbersJobs(window, money).map((job) => job.shift.startedAt)).toEqual([day(3), day(2)]);
    const { window: fresh, money: freshMoney } = windowOf(shifts, [true, true, true, true, false]);
    expect(liveNumbersJobs(fresh, freshMoney).map((job) => job.shift.ongoing)).toEqual([true]);
  });
});

describe("who of a person is on shift now", () => {
  it("is the earliest shift going on of any of their logins, the last end of the rest", () => {
    const going = work(NOW.getTime() - 2 * HOUR, 2, true);
    const ended = work(NOW.getTime() - 30 * HOUR, 6);
    const old = work(NOW.getTime() - 9 * 24 * HOUR, 6);
    const recent = new Map([
      [5, { username: "five", pageIds: new Map(), work: [old, ended] }],
      [6, { username: "six", pageIds: new Map(), work: [going] }],
      [7, { username: "seven", pageIds: new Map(), work: [work(NOW.getTime() - HOUR, 1, true)] }],
    ]);
    const { window } = windowOf([], [], { recent } as Partial<TeamWindow>);
    expect(personNowOf(window, [5, 6])).toEqual({
      onShiftSince: new Date(going.startedAt).toISOString(),
      onShiftUserId: 6,
      lastShiftEnd: new Date(ended.endedAt).toISOString(),
      quietDays: 7,
    });
  });
});
