import { describe, expect, it } from "vitest";

import {
  kindSeenOnPages, teamShiftsBuilder, wbBuild, WbRowSet, workAt, workFromRows, workKeyOf,
  type WbViewer, type WbWorkDoc, type WireRow,
} from "@agency_hub_core/shared";

import type { SentMinute } from "../apps/runtime/src/services/chatter-work.ts";
import { standingWorkOfMinutes, workOfMinutes, type ActivityMinute } from "./helpers/work-minutes.ts";

// A piece of work in a row. What it is stands still between the data's changes: only `goesUntil` moves it, and the minutes
// a screen shows are counted from its moments.

const MINUTE = 60_000;
const T0 = Date.UTC(2026, 11, 1, 15, 0); // 18:00 in Moscow
const at = (minute: number) => T0 + minute * MINUTE;
const range = (from: number, to: number, step = 1) => Array.from({ length: Math.ceil((to - from) / step) }, (_, index) => from + index * step);
/** Active minutes at `active`; the extension beats on to `openTo`. */
const activity = (active: readonly number[], openTo = active.at(-1)! + 1, pageLabel = "one"): ActivityMinute[] =>
  range(active[0]!, openTo).map((minute) => ({ at: at(minute), pageLabel, input: active.includes(minute) }));
const sends = (minutes: readonly number[], pageLabel = "one"): SentMinute[] => minutes.map((minute) => ({ at: at(minute), pageLabel, messages: 1 }));

type Case = [minutes: ActivityMinute[], sent: SentMinute[], schedule?: Array<{ start: number; end: number }>, reported?: Array<{ startedAt: number; endedAt: number }>];
const CASES: Record<string, Case> = {
  "a shift, its extension beating on after the last action": [activity(range(0, 200), 240), sends(range(0, 200, 3))],
  "a shift, its extension closed at once": [activity(range(0, 200)), sends(range(0, 200, 3))],
  "one that fell silent a little after its last action": [activity(range(0, 200), 205), sends(range(0, 200, 3))],
  "one with breaks, on two pages": [
    [...activity([...range(0, 60), ...range(95, 180)], 220), ...activity(range(100, 130), 131, "two")], [...sends(range(0, 60, 2)), ...sends(range(100, 130, 2), "two")],
  ],
  "a tail that is no part of it once it is over": [activity([...range(0, 150), 185], 187), sends([...range(0, 150, 2), 185])],
  "a few messages: a shift only while it goes": [activity(range(0, 40)), sends(range(0, 40, 4))],
  "a look-in": [activity(range(0, 8)), sends([3])],
  "a look-in before a shift, joined to it": [activity([...range(0, 30), ...range(100, 260)]), sends([...range(0, 30, 2), ...range(100, 260, 2)])],
  "a break inside the person's slot": [activity(range(0, 130)), sends(range(0, 130, 2)), [{ start: at(-10), end: at(400) }]],
  "one handed in short": [activity(range(0, 40)), sends(range(0, 40, 4)), [], [{ startedAt: at(0), endedAt: at(40) }]],
};

describe("a piece of work in a row", () => {
  it.each(Object.entries(CASES))("%s: stands still until its moment, and the clock adds the rest", (_name, [minutes, sent, schedule = [], reported = []]) => {
    const last = Math.max(...minutes.filter((minute) => minute.input).map((minute) => minute.at));
    const standing = (now: number) => standingWorkOfMinutes(minutes, sent, now, schedule, reported);
    // The extension's last beat is known by then too.
    const from = Math.max(...minutes.map((minute) => minute.at));
    const due = standing(from).at(-1)!.goesUntil!;
    expect(due).toBeGreaterThanOrEqual(last + 60 * MINUTE);

    for (let now = from; now <= last + 24 * 60 * MINUTE; now += MINUTE) {
      const works = standing(now);
      expect(works).toEqual(standing(now < due ? from : due));
      expect(works.at(-1)!.goesUntil).toBe(now < due ? due : null);
      expect(works.map((work) => workAt(work, now))).toEqual(workOfMinutes(minutes, sent, now, schedule, reported));
    }
  });

  it("counts its idle to ten minutes, and less when the extension went silent", () => {
    const work = (openTo: number, now: number) => workOfMinutes(activity(range(0, 100), openTo), sends(range(0, 100, 5)), at(now)).at(-1)!;
    expect([work(130, 104).workedMinutes, work(130, 130).workedMinutes]).toEqual([104, 109]);
    // Closed at once: ten minutes on it is known, and the work is two minutes past the last beat.
    expect([work(100, 104).workedMinutes, work(100, 130).workedMinutes]).toEqual([104, 101]);
    expect(work(100, 130).pauses).toEqual([{ from: at(101), to: at(130) }]);
  });
});

describe("a piece of work on some of its pages", () => {
  it("is a shift where it sold, a look-in where it only looked", () => {
    const over = { kind: "shift" as const, ongoing: false };
    expect(kindSeenOnPages(over, { selling: 1, written: 2 }, { selling: 1, written: 1 })).toBe("shift");
    expect(kindSeenOnPages(over, { selling: 1, written: 2 }, { selling: 0, written: 1 })).toBe("visit");
    expect(kindSeenOnPages({ ...over, ongoing: true }, { selling: 1, written: 2 }, { selling: 0, written: 0 })).toBe("shift");
    // Handed in before any page earned its sales: whole only where all it wrote is seen.
    expect(kindSeenOnPages(over, { selling: 0, written: 2 }, { selling: 0, written: 2 })).toBe("shift");
    expect(kindSeenOnPages(over, { selling: 0, written: 2 }, { selling: 0, written: 1 })).toBe("visit");
  });
});

const iso = (minute: number) => new Date(at(minute)).toISOString();
const piece = (userId: number, from: number, to: number | null, more: Partial<WbWorkDoc> = {}): WireRow<"work"> => ({
  k: "work", i: workKeyOf(userId, at(from)), r: 1, u: userId, d: new Date(at(from) + 3 * 60 * MINUTE).toISOString().slice(0, 10),
  x: {
    username: `login-${userId}`, name: `login-${userId}`, personId: null, kind: "shift", startedAt: iso(from), endedAt: to === null ? null : iso(to), workedMinutes: 100, pauses: [],
    lastInputAt: iso(to ?? from + 100), lastBeatAt: iso(to ?? from + 100), silentFrom: null, holdsSales: true,
    pages: [{ id: 1, label: "one", activeMinutes: 90, messages: 60, salesSince: iso(from) }, { id: 2, label: "two", activeMinutes: 5, messages: 0, salesSince: null }],
    ...more,
  },
});
const rowsOf = (...work: WireRow<"work">[]) => {
  const rows = new WbRowSet();
  rows.load([{ kind: "work" }, { kind: "page" }], [
    ...work, ...["one", "two"].map((label, index) => ({ k: "page", i: String(index + 1), r: 1, p: index + 1, x: { label } }) as WireRow<"page">),
  ]);
  return rows;
};
const reader = (pages: number[] | null): WbViewer => ({ pages: pages === null ? null : new Set(pages) }) as WbViewer;

describe("everyone's work of a window", () => {
  const window = { from: at(0), to: at(600), now: at(900), pages: null };
  const read = (rows: WbRowSet, input = {}) => {
    const answer = wbBuild({ operation: "work", build: (source) => workFromRows(source, { ...window, ...input }) }, rows, {}, reader(null), new Date(at(900)));
    if (!answer.ok) throw new Error("not all of it is here");
    return answer.value.map(({ userId, work }) => [userId, work.kind, work.salesSince.size]);
  };

  it("is what runs into it, a login's in turn", () => {
    const rows = rowsOf(piece(9, 700, 800), piece(3, 500, 700), piece(3, -300, 1), piece(2, -200, 0), piece(1, 600, 700));
    expect(read(rows)).toEqual([[3, "shift", 1], [3, "shift", 1]]);
    expect(read(rows, { users: [9] })).toEqual([]);
  });

  it("is cut to the pages asked, and an owner's work sells nothing on any", () => {
    const rows = rowsOf(piece(1, 100, 300), piece(2, 100, 300, { holdsSales: false }));
    expect(read(rows)).toEqual([[1, "shift", 1], [2, "shift", 0]]);
    expect(read(rows, { pages: new Set([1]) })).toEqual([[1, "shift", 1], [2, "shift", 0]]);
    expect(read(rows, { pages: new Set([2]) })).toEqual([[1, "visit", 0], [2, "visit", 0]]);
    expect(read(rows, { pages: new Set([7]) })).toEqual([]);
  });
});

describe("the team's shifts", () => {
  const ask = (query: object, pages: number[] | null = null) => {
    const rows = rowsOf(piece(1, 100, 300), piece(2, 400, null), piece(3, 400, 410, { kind: "visit" }));
    const answer = wbBuild(teamShiftsBuilder, rows, query, reader(pages), new Date(at(504)));
    if (!answer.ok) throw new Error("not all of it is here");
    return answer.value;
  };

  it("are the shifts of the window asked, the newest first, one going on worked up to now", () => {
    const { shifts, ...window } = ask({})!;
    expect(window).toEqual({ from: iso(504 - 24 * 60), to: iso(504), serverNow: iso(504) });
    expect(shifts.map((shift) => [shift.userId, shift.ongoing, shift.endedAt, shift.workedMinutes])).toEqual([[2, true, iso(504), 104], [1, false, iso(300), 100]]);
    expect(ask({ from: iso(0), to: iso(400) })!.shifts.map((shift) => shift.userId)).toEqual([1]);
  });

  it("of a page are for who works it: one who does not hears there is none", () => {
    expect(ask({ pageLabel: "one" }, [1])!.shifts.map((shift) => shift.pages.map((page) => page.pageLabel))).toEqual([["one"], ["one"]]);
    expect(ask({ pageLabel: "two" }, [1])).toBeNull();
    expect(ask({ pageLabel: "three" })).toBeNull();
  });
});
