import { describe, expect, it } from "vitest";

import {
  accountShiftNumbersBuilder, goingNumbers, goingNumbersAt, shiftPaceBuckets, shiftPulseMinutes, teamChatterNumbersBuilder, teamPersonSalesBuilder, wbBuild, WbRowSet, workKeyOf,
  WB_MONEY_RULE_KEY, type ShiftNumbersRow, type WbBuilder, type WbKindName, type WbViewer, type WbWorkDoc, type WireRow,
} from "@agency_hub_core/shared";

import { nextCount } from "../apps/runtime/src/workboard/kinds/shiftQuality.ts";

// A shift's numbers in a row: what the clock alone adds to a shift going on is the reader's, the next count comes at the
// login's own second, and an answer is built of the pages and the logins its reader may see.

const MINUTE = 60_000;
const T0 = Date.UTC(2026, 11, 1, 15, 0); // 18:00 in Moscow
const at = (minute: number) => T0 + minute * MINUTE;
const iso = (minute: number) => new Date(at(minute)).toISOString();

const part = (input: Partial<ShiftNumbersRow> = {}): ShiftNumbersRow => ({
  messages: 10, massMessages: 0, ppvSent: 1, ppvBought: 0, sentPrices: [9_000], boughtPrices: [], abandonedPpv: 0, writtenFans: ["1:7"], paidFans: [], replyDelays: [60],
  composed: { hand: 10, reply: 0, fix: 0, other: 0 }, waitingAtEnd: 1, textMessages: 10, aiUnedited: 5, paceMessages: 0, paceMinutes: 100, paceSeries: [], ...input,
});

describe("the pace of a shift going on", () => {
  it("is in its row as of the last message, and the reader adds the minutes since", () => {
    const start = at(0) + 25_000;
    const written = [3, 4, 17, 58, 59, 121].map((minute) => at(minute) + 40_000);
    const counted = (now: number): ShiftNumbersRow => {
      const sent = written.filter((one) => one < now);
      return part({ paceMessages: sent.length, paceMinutes: shiftPulseMinutes(start, now), paceSeries: shiftPaceBuckets(start, now, sent) });
    };
    let row = goingNumbers(counted(at(1)));
    let changes = 0;
    for (let now = at(1); now <= at(300); now += 20_000) {
      const next = goingNumbers(counted(now));
      if (JSON.stringify(next) !== JSON.stringify(row)) changes += 1;
      row = next;
      expect(goingNumbersAt(row, start, now)).toEqual(counted(now));
      // A row counted a minute ago reads the same, as long as nothing was written since.
      if (!written.some((one) => one >= now - MINUTE && one < now)) expect(goingNumbersAt(goingNumbers(counted(now - MINUTE)), start, now)).toEqual(counted(now));
    }
    expect(changes).toBe(written.length);
  });
});

describe("the next count", () => {
  it("of a shift going on is within the minute, at its login's second", () => {
    const seconds = new Set<number>();
    for (let userId = 1; userId <= 60; userId += 1) {
      const moments = Array.from({ length: 400 }, (_, step) => {
        const now = at(0) + step * 7_000;
        const next = nextCount({ userId, work: { ongoing: true, endedAt: now } }, new Date(now)).getTime();
        expect(next).toBeGreaterThan(now);
        expect(next).toBeLessThanOrEqual(now + MINUTE);
        return next % MINUTE;
      });
      expect(new Set(moments).size).toBe(1);
      seconds.add(moments[0]!);
    }
    // They do not all come at once.
    expect(seconds.size).toBe(60);
  });

  it("of one that is over comes later and later", () => {
    const waits = [1, 10, 60, 600].map((minute) => nextCount({ userId: 1, work: { ongoing: false, endedAt: at(0) } }, new Date(at(minute))).getTime() - at(minute));
    expect(waits).toEqual([MINUTE, MINUTE, 6 * MINUTE, 60 * MINUTE]);
  });
});

/** Login 1 was closed when its person got login 2; 3 is a colleague on their page; 4 works elsewhere. */
const viewer = {
  pages: new Set([1]), personId: 20, ownLogins: new Set([1, 2]), teamPages: new Set([1]), teamLogins: new Set([1, 2, 3]),
} as unknown as WbViewer;

function shift(userId: number, personId: number, from: number, to: number | null, byPage: Record<string, ShiftNumbersRow>): WireRow[] {
  const row = { i: workKeyOf(userId, at(from)), r: 1, u: userId, d: new Date(at(from) + 3 * 60 * MINUTE).toISOString().slice(0, 10) };
  const last = iso(to ?? from + 60);
  const work: WbWorkDoc = {
    kind: "shift", username: `login-${userId}`, name: `Person ${personId}`, personId, startedAt: iso(from), endedAt: to === null ? null : iso(to), workedMinutes: 100, pauses: [],
    lastInputAt: last, lastBeatAt: last, silentFrom: null, holdsSales: true,
    pages: Object.keys(byPage).map((id) => ({ id: Number(id), label: `page-${id}`, activeMinutes: 60, messages: 10, salesSince: iso(from) })),
  };
  return [{ ...row, k: "work", x: work }, { ...row, k: "shiftQuality", x: { byPage } }];
}

function answer<Query, Answer>(builder: WbBuilder<Query, Answer>, query: Query, now: number): Answer {
  const rows = new WbRowSet();
  rows.load([{ kind: "work" }, { kind: "shiftQuality" }, { kind: "person" }], [
    ...shift(1, 20, -2_000, -1_700, { 1: part({ waitingAtEnd: 2 }) }),
    ...shift(2, 20, 0, 200, { 1: part({ waitingAtEnd: 4 }), 5: part() }),
    ...shift(2, 20, 400, null, { 1: goingNumbers(part({ waitingAtEnd: 9 })) }),
    ...shift(3, 30, 0, 200, { 1: part({ waitingAtEnd: 0, replyDelays: [120] }) }),
    ...shift(4, 40, 0, 200, { 5: part({ waitingAtEnd: 50 }) }),
  ]);
  const built = wbBuild(builder, rows, query, viewer, new Date(at(now)));
  if (!built.ok) throw new Error("not all of it is here");
  return built.value;
}

describe("a person's own numbers", () => {
  it("are of every login of theirs, a closed one too, beside their team's average; a shift going on is in no average", () => {
    const { period, team, shifts, daily } = answer(accountShiftNumbersBuilder, { days: 3, groupBy: "day" }, 460);
    expect(shifts.map((one) => [one.userId, one.ongoing, one.numbers.waitingAtEnd])).toEqual([[2, true, 9], [2, false, 5], [1, false, 2]]);
    expect(period).toMatchObject({ shifts: 3, quality: { shifts: 2, unansweredAtEnd: 3.5 } });
    // The average is of the team's page alone, three closed shifts of two people: the closed login is no third.
    expect(team).toEqual({ shifts: 3, unansweredAtEnd: 2, replyMedianSeconds: 80, aiUneditedShare: 0.5, people: 2 });
    expect(daily!.map((day) => [day.date, day.quality.shifts])).toEqual([["2026-11-30", 1], ["2026-12-01", 1], ["2026-12-02", 0]]);
  });
});

describe("the team's numbers", () => {
  it("are one line a person, on the reader's pages alone", () => {
    const { chatters } = answer(teamChatterNumbersBuilder, {}, 460);
    expect(chatters.map((one) => [one.userId, one.userIds, one.week.shifts])).toEqual([[2, [2, 1], 3], [3, [3], 1]]);
    // Of the shift on two pages, the page not theirs says nothing.
    expect(chatters[0]!.shifts.map((one) => one.numbers.messages)).toEqual([10, 10, 10]);
    expect(answer(teamChatterNumbersBuilder, { userId: 1 }, 460).chatters.map((one) => one.userIds)).toEqual([[2, 1]]);
    expect(answer(teamChatterNumbersBuilder, { userId: 4 }, 460).chatters).toEqual([]);
  });
});

describe("whom a person wrote to in a period", () => {
  it("is a fan once over their shifts, and not known while one of them has no numbers", () => {
    const login = (userId: number) => ({ userId, username: `login-${userId}`, personId: 20, displayName: null, firstAt: iso(-90_000), card: {} });
    const rule = { k: "dayPage", i: WB_MONEY_RULE_KEY, r: 1, x: { is: "rule", ruleFrom: "2026-11-01", knownSince: iso(-90_000), logins: [login(1), login(2)] } } as unknown as WireRow;
    const [first, second] = [
      shift(1, 20, 0, 200, { 1: part({ writtenFans: ["1:7", "1:8"], paidFans: ["1:7"] }) }), shift(2, 20, 400, null, { 1: goingNumbers(part({ writtenFans: ["1:7", "1:9"] })) }),
    ];
    const fansOf = (given: WireRow[]) => {
      const rows = new WbRowSet();
      rows.load((["work", "shiftQuality", "sale", "page", "dayPage"] satisfies WbKindName[]).map((kind) => ({ kind })), [rule, ...given]);
      const owner = { owner: true, pages: null } as unknown as WbViewer;
      const built = wbBuild(teamPersonSalesBuilder, rows, { userId: 2, from: "2026-12-01", to: "2026-12-02", alone: true }, owner, new Date(at(460)));
      return built.ok ? built.value : built;
    };
    expect(fansOf([...first, ...second])).toEqual({ shifts: 2, sales: [], fans: { written: 3, paid: 1 } });
    expect(fansOf([...first, second[0]!])).toEqual({ shifts: 2, sales: [], fans: null });
  });
});
