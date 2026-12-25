import { describe, expect, it } from "vitest";

import { CHATTER_SHIFT_MIN_MESSAGES, CHATTER_SHIFT_MIN_WORKED_MINUTES, shiftThresholdLeft } from "@agency_hub_core/contracts";

import {
  activityInputAt,
  dayOfWork,
  workHoldsSale,
  workOnPages,
  type ComputedWork,
  type SentMinute,
} from "../apps/runtime/src/services/chatter-shifts.ts";
import type { RuleSlot } from "../apps/runtime/src/services/sale-rule.ts";
import { scheduleSpansOf, slotOccurrencesOf } from "../apps/runtime/src/services/schedule-slots.ts";
import { workOfMinutes, type ActivityMinute } from "./helpers/work-minutes.ts";

// The one definition of a shift (services/chatter-shifts.ts). The cases are the
// real ones of the first ten days of data: a browser restart, a look-in at noon,
// a tail of answers after a night shift, a tab of someone else's page.

const T0 = Date.UTC(2026, 9, 26, 15, 0); // 18:00 in Moscow
const at = (minute: number) => T0 + minute * 60_000;
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => from + index);

/** Open minutes [from, to) on a page; `active` lists the minutes with activity. */
function minutes(from: number, to: number, active: readonly number[], pageLabel = "ari-1"): ActivityMinute[] {
  const out: ActivityMinute[] = [];
  for (let minute = from; minute < to; minute += 1) out.push({ at: at(minute), pageLabel, input: active.includes(minute) });
  return out;
}
/** `count` messages spread over [from, to). */
function sends(from: number, to: number, count: number, pageLabel = "ari-1"): SentMinute[] {
  return Array.from({ length: count }, (_, index) => ({ at: at(from + Math.floor((index * (to - from)) / count)), pageLabel, messages: 1 }));
}
const FAR_LATER = at(10 * 24 * 60);
const bounds = (work: readonly ComputedWork[]) => work.map((one) => [one.kind, one.startedAt, one.endedAt]);
const totalMessages = (work: ComputedWork) => [...work.messages.values()].reduce((sum, count) => sum + count, 0);

describe("activityInputAt", () => {
  it.each([null, -1, 300_001, 86_400_000])("leaves the tab open without marking input for idleMs=%s", (idleMs) => {
    expect(activityInputAt(idleMs, new Date(T0))).toBeNull();
  });

  it.each([0, 300_000])("uses the server clock for idleMs=%i, including the five-minute limit", (idleMs) => {
    expect(activityInputAt(idleMs, new Date(T0))).toEqual(new Date(T0 - idleMs));
  });
});

describe("workOfMinutes", () => {
  it("is a shift from two hours of work and fifty messages, and nothing before the first activity counts", () => {
    const [shift, ...rest] = workOfMinutes(minutes(0, 245, range(5, 245)), sends(5, 245, 60), FAR_LATER);
    expect(rest).toEqual([]);
    expect(shift).toMatchObject({ kind: "shift", startedAt: at(5), endedAt: at(245), ongoing: false, workedMinutes: 240, pauses: [] });
    expect(totalMessages(shift!)).toBe(60);
  });

  it("is a visit with under two hours of work, however many messages", () => {
    const work = workOfMinutes(minutes(0, 71, range(0, 71)), sends(0, 71, 38), FAR_LATER);
    expect(bounds(work)).toEqual([["visit", at(0), at(71)]]);
  });

  it("is a visit with under fifty messages, however long the extension was in use", () => {
    const work = workOfMinutes(minutes(0, 400, range(0, 400)), sends(0, 400, 34), FAR_LATER);
    expect(bounds(work)).toEqual([["visit", at(0), at(400)]]);
  });

  it("keeps a short handed-in shift at its real close, without counting the idle tail or promoting another visit", () => {
    const open = [...minutes(0, 180, range(0, 180)), ...minutes(390, 447, range(390, 447))];
    const sent = [...sends(0, 180, 90), ...sends(390, 447, 25)];
    const reported = [{ startedAt: at(390), endedAt: at(494) }];
    const live = workOfMinutes(open, sent, at(495), [], reported).at(-1)!;
    expect(live.ongoing).toBe(true);
    expect(shiftThresholdLeft(live.ifClosedNow)).toBeNull();
    expect(workOfMinutes(open, sent, FAR_LATER).at(-1)!.kind).toBe("visit");
    const work = workOfMinutes(open, sent, FAR_LATER, [], reported);
    expect(bounds(work)).toEqual([["shift", at(0), at(180)], ["shift", at(390), at(447)]]);
    expect(work[1]).toMatchObject({ ongoing: false, workedMinutes: 57, pauses: [] });
    expect(workHoldsSale(work[1]!, { pageLabel: "ari-1", at: at(430) })).toBe(true);
    expect(workHoldsSale(work[1]!, { pageLabel: "ari-1", at: at(470) })).toBe(false);
    expect(workOfMinutes(open, sent, FAR_LATER, [], [{ startedAt: at(0), endedAt: at(180) }]).at(-1)!.kind).toBe("visit");
  });

  it("keeps one report on a shift that began with a joined visit and separates later work", () => {
    const open = [...minutes(0, 30, range(0, 30)), ...minutes(100, 145, range(100, 145)), ...minutes(215, 415, range(215, 415))];
    const sent = [...sends(0, 30, 12), ...sends(100, 145, 20), ...sends(215, 415, 90)];
    const work = workOfMinutes(open, sent, FAR_LATER, [], [{ startedAt: at(0), endedAt: at(185) }]);
    expect(bounds(work)).toEqual([["shift", at(0), at(145)], ["shift", at(215), at(415)]]);
  });

  it("still requires evidence of a shift and leaves the page sales threshold alone", () => {
    const open = minutes(0, 20, range(0, 20));
    const reported = [{ startedAt: at(0), endedAt: at(25) }];
    expect(workOfMinutes(open, sends(0, 20, 4), FAR_LATER, [], reported)[0]!.kind).toBe("visit");
    const work = workOfMinutes(open, sends(0, 20, 5), FAR_LATER, [], reported)[0]!;
    expect(workOnPages(work, new Set(["ari-1"]))?.kind).toBe("shift");
    expect(work.salesSince.size).toBe(0);
  });

  it("pauses from the 10th idle minute to the next activity; the first idle minutes are work", () => {
    const active = [...range(0, 100), ...range(125, 300)];
    const [shift] = workOfMinutes(minutes(0, 300, active), sends(0, 300, 100), FAR_LATER);
    expect(shift).toMatchObject({ kind: "shift", startedAt: at(0), endedAt: at(300), workedMinutes: 284, pauses: [{ from: at(109), to: at(125) }] });
  });

  it("goes on through a browser restart: the extension closing ends nothing, the gap is a pause", () => {
    const work = workOfMinutes(
      [...minutes(0, 200, range(0, 200)), ...minutes(235, 400, range(235, 400))],
      [...sends(0, 200, 60), ...sends(235, 400, 60)],
      FAR_LATER,
    );
    expect(bounds(work)).toEqual([["shift", at(0), at(400)]]);
    expect(work[0]!.pauses).toEqual([{ from: at(201), to: at(235) }]);
  });

  it("ends the work before a silence of the extension of 10 minutes at its last open minute plus 2, and holds the break's sales still", () => {
    // Open and idle until 203, closed until 230: work to 205, a pause after.
    const closed = workOfMinutes([...minutes(0, 204, range(0, 200)), ...minutes(230, 400, range(230, 400))], [...sends(0, 200, 100), ...sends(230, 400, 100)], FAR_LATER);
    expect(closed[0]).toMatchObject({ kind: "shift", startedAt: at(0), endedAt: at(400), workedMinutes: 375, pauses: [{ from: at(205), to: at(230) }] });
    expect(workHoldsSale(closed[0]!, { pageLabel: "ari-1", at: at(215) })).toBe(true);
    // Silent 7 minutes, then open and idle: the first 10 idle minutes stay work.
    const blip = workOfMinutes([...minutes(0, 204, range(0, 200)), ...minutes(211, 400, range(230, 400))], [...sends(0, 200, 100), ...sends(230, 400, 100)], FAR_LATER);
    expect(blip[0]).toMatchObject({ kind: "shift", endedAt: at(400), workedMinutes: 379, pauses: [{ from: at(209), to: at(230) }] });
  });

  it("ends after 60 minutes with no activity, the extension open or not, at the last activity plus the idle that counts", () => {
    const work = workOfMinutes(minutes(0, 600, [...range(0, 200), ...range(260, 500)]), [...sends(0, 200, 60), ...sends(260, 500, 60)], FAR_LATER);
    expect(bounds(work)).toEqual([
      ["shift", at(0), at(209)],
      ["shift", at(260), at(509)],
    ]);
  });

  it("takes a look-in with five messages that ended at most 90 minutes before the shift for its start; the next morning's stays a look-in", () => {
    const work = workOfMinutes(
      [...minutes(0, 8, range(0, 8)), ...minutes(74, 500, range(74, 500)), ...minutes(1000, 1030, range(1000, 1030))],
      [...sends(0, 8, 8), ...sends(74, 500, 800), ...sends(1000, 1030, 14)],
      FAR_LATER,
    );
    expect(bounds(work)).toEqual([
      ["shift", at(0), at(500)],
      ["visit", at(1000), at(1030)],
    ]);
    // 91 minutes before it: a look-in of its own.
    const earlier = workOfMinutes([...minutes(0, 8, range(0, 8)), ...minutes(99, 500, range(99, 500))], [...sends(0, 8, 8), ...sends(99, 500, 800)], FAR_LATER);
    expect(bounds(earlier)).toEqual([
      ["visit", at(0), at(8)],
      ["shift", at(99), at(500)],
    ]);
  });

  it("makes a morning's look-in before a break of an hour the shift's start, the break a pause, its sales the shift's", () => {
    // 92 minutes and 75 messages from 08:34, a break of 63 minutes, then the shift: one shift from 08:34.
    const work = workOfMinutes(
      [...minutes(0, 92, range(0, 92)), ...minutes(155, 455, range(155, 455))],
      [...sends(0, 92, 75), ...sends(155, 455, 150)],
      FAR_LATER,
    );
    expect(bounds(work)).toEqual([["shift", at(0), at(455)]]);
    // The extension closed in the break: the work before it ends 2 minutes after its last open minute.
    expect(work[0]).toMatchObject({ workedMinutes: 393, pauses: [{ from: at(93), to: at(155) }] });
    expect(totalMessages(work[0]!)).toBe(225);
    expect(workHoldsSale(work[0]!, { pageLabel: "ari-1", at: at(50) })).toBe(true);
    expect(workHoldsSale(work[0]!, { pageLabel: "ari-1", at: at(120) })).toBe(true);
  });

  it("leaves a look-in 68 minutes after a night out of it, many messages as it has", () => {
    const work = workOfMinutes(
      [...minutes(0, 480, range(0, 480)), ...minutes(548, 560, range(548, 560))],
      [...sends(0, 480, 300), ...sends(548, 560, 20)],
      FAR_LATER,
    );
    expect(bounds(work)).toEqual([
      ["shift", at(0), at(480)],
      ["visit", at(548), at(560)],
    ]);
  });

  it("keeps the piece next to the shift's end, under 30 minutes from it, with one message at least, and its sales", () => {
    // Two last answers 16 minutes after the night.
    const work = workOfMinutes(minutes(0, 450, [...range(0, 420), ...range(435, 437)]), [...sends(0, 420, 300), ...sends(435, 437, 2)], FAR_LATER);
    expect(bounds(work)).toEqual([["shift", at(0), at(446)]]);
    expect(totalMessages(work[0]!)).toBe(302);
    expect(workHoldsSale(work[0]!, { pageLabel: "ari-1", at: at(440) })).toBe(true);
    // One answer is enough.
    const one = workOfMinutes(minutes(0, 450, [...range(0, 420), 435]), [...sends(0, 420, 300), ...sends(435, 436, 1)], FAR_LATER);
    expect(bounds(one)).toEqual([["shift", at(0), at(445)]]);
  });

  it("leaves a piece next to the shift with none of the person's messages out of it, and the sales after the shift's own end with it", () => {
    // The night ends at 419 (its work to 429); a tab looked at 12 minutes later, no message: the shift does not stretch to it.
    const end = workOfMinutes(minutes(0, 450, [...range(0, 420), 431]), sends(0, 420, 300), FAR_LATER);
    expect(bounds(end)).toEqual([
      ["shift", at(0), at(429)],
      ["visit", at(431), at(441)],
    ]);
    expect(workHoldsSale(end[0]!, { pageLabel: "ari-1", at: at(428) })).toBe(true);
    // A colleague's sale in the minutes after it is not this shift's.
    expect(workHoldsSale(end[0]!, { pageLabel: "ari-1", at: at(430) })).toBe(false);
    // The same at the start: a glance 15 minutes before the shift is no part of it.
    const start = workOfMinutes(minutes(0, 450, [0, ...range(25, 450)]), sends(25, 450, 300), FAR_LATER);
    expect(bounds(start)).toEqual([
      ["visit", at(0), at(10)],
      ["shift", at(25), at(450)],
    ]);
  });

  it("keeps the pieces beyond in a block of five messages, and cuts a block with fewer", () => {
    // The night; a minute with no message 11 minutes after it; then 3 and 2 messages 15 minutes apart, 40 minutes on.
    const active = [...range(0, 420), 430, ...range(470, 472), ...range(487, 489)];
    const kept = workOfMinutes(minutes(0, 500, active), [...sends(0, 420, 300), ...sends(470, 472, 3), ...sends(487, 489, 2)], FAR_LATER);
    expect(bounds(kept)).toEqual([["shift", at(0), at(498)]]);
    // With fewer the block is cut, and the minute with no message next to the night with it.
    const cut = workOfMinutes(minutes(0, 500, active), [...sends(0, 420, 300), ...sends(470, 472, 3), ...sends(487, 488, 1)], FAR_LATER);
    expect(bounds(cut)).toEqual([
      ["shift", at(0), at(429)],
      ["visit", at(430), at(498)],
    ]);
  });

  it("keeps the piece next to the shift's start, and leaves a sparse block before it out", () => {
    // 2 and 2 messages 16 minutes apart, the third piece (3 messages) 16 minutes before the shift.
    const active = [...range(0, 3), ...range(18, 21), ...range(36, 39), ...range(54, 400)];
    const work = workOfMinutes(minutes(0, 400, active), [...sends(0, 3, 2), ...sends(18, 21, 2), ...sends(36, 39, 3), ...sends(54, 400, 200)], FAR_LATER);
    expect(bounds(work)).toEqual([
      ["visit", at(0), at(30)],
      ["shift", at(36), at(400)],
    ]);
  });

  it("ends a shift at its last piece of real work: the sparse answers after it are a visit", () => {
    // A night's work, then four hours of one or two messages at a time, each less than an hour apart.
    const active = [...range(0, 480), ...range(527, 537), ...range(557, 558), ...range(581, 583), ...range(593, 594), ...range(640, 641)];
    const sent = [...sends(0, 480, 300), ...sends(527, 537, 2), ...sends(557, 558, 1), ...sends(581, 583, 2), ...sends(593, 594, 1), ...sends(640, 641, 1)];
    const work = workOfMinutes(minutes(0, 650, active), sent, FAR_LATER);
    expect(bounds(work)).toEqual([
      ["shift", at(0), at(489)],
      ["visit", at(527), at(650)],
    ]);
    expect(totalMessages(work[0]!)).toBe(300);
    expect(totalMessages(work[1]!)).toBe(7);
  });

  it("keeps a last piece with five messages in the shift", () => {
    const work = workOfMinutes(minutes(0, 330, [...range(0, 300), ...range(320, 330)]), [...sends(0, 300, 100), ...sends(320, 330, 5)], FAR_LATER);
    expect(bounds(work)).toEqual([["shift", at(0), at(330)]]);
  });

  it("joins the pages of one person into one shift and keeps each page's active minutes and messages", () => {
    const work = workOfMinutes(
      [...minutes(0, 150, range(0, 60), "ari-1"), ...minutes(0, 150, range(60, 150), "lora-1")],
      [...sends(0, 60, 40, "ari-1"), ...sends(60, 150, 20, "lora-1")],
      FAR_LATER,
    );
    expect(work).toHaveLength(1);
    expect(work[0]!.workedMinutes).toBe(150);
    expect(Object.fromEntries(work[0]!.pages)).toEqual({ "ari-1": 60, "lora-1": 90 });
    expect(Object.fromEntries(work[0]!.messages)).toEqual({ "ari-1": 40, "lora-1": 20 });
  });

  it("counts work going on now as a shift once it has five messages, short as it is", () => {
    const [shift] = workOfMinutes(minutes(0, 30, [0, 27]), sends(0, 5, 5), at(30));
    expect(shift).toMatchObject({ kind: "shift", ongoing: true, endedAt: at(30), workedMinutes: 13, pauses: [{ from: at(10), to: at(27) }] });
  });

  it("keeps a shift going through a break with the extension closed: the same shift, its pages, the break so far a pause", () => {
    // Three hours of work, the extension closed after the minute at 180; 35 minutes later the person is on a break.
    const work = workOfMinutes(minutes(0, 181, range(0, 180)), sends(0, 180, 120), at(215));
    expect(bounds(work)).toEqual([["shift", at(0), at(215)]]);
    expect(work[0]).toMatchObject({ ongoing: true, workedMinutes: 182, lastInputAt: at(179), lastBeatAt: at(180), pauses: [{ from: at(182), to: at(215) }] });
    expect(work[0]!.salesSince.get("ari-1")).toBe(at(0));
    // Back before the hour is out: one shift, the break a pause between.
    const back = workOfMinutes([...minutes(0, 181, range(0, 180)), ...minutes(230, 260, range(230, 260))], [...sends(0, 180, 120), ...sends(230, 260, 20)], at(260));
    expect(bounds(back)).toEqual([["shift", at(0), at(260)]]);
    expect(back[0]!.pauses).toEqual([{ from: at(182), to: at(230) }]);
  });

  it("ends a shift whose extension closed an hour after its last action, at that action plus the idle that counts", () => {
    expect(bounds(workOfMinutes(minutes(0, 181, range(0, 180)), sends(0, 180, 120), at(238)))).toEqual([["shift", at(0), at(238)]]);
    const [shift] = workOfMinutes(minutes(0, 181, range(0, 180)), sends(0, 180, 120), at(239));
    expect(shift).toMatchObject({ kind: "shift", ongoing: false, endedAt: at(181), pauses: [] });
  });

  it("does not take a glance at the extension going on now for a shift", () => {
    expect(workOfMinutes(minutes(0, 10, range(0, 10)), sends(2, 3, 1), at(10))).toMatchObject([{ kind: "visit", ongoing: true }]);
  });

  it("leaves a look-in half an hour before the shift out of it", () => {
    // Two minutes and two answers at 17:20, the shift from 18:05.
    const work = workOfMinutes(
      [...minutes(0, 2, range(0, 2)), ...minutes(45, 400, range(45, 400))],
      [...sends(0, 2, 2), ...sends(45, 400, 200)],
      FAR_LATER,
    );
    expect(bounds(work)).toEqual([
      ["visit", at(0), at(2)],
      ["shift", at(45), at(400)],
    ]);
  });

  it("keeps the shift going while answers still come now, and cuts their tail only once it is over", () => {
    const active = [...range(0, 300), ...range(340, 341)];
    const sent = [...sends(0, 300, 200), ...sends(340, 341, 1)];
    expect(bounds(workOfMinutes(minutes(0, 345, active), sent, at(345)))).toEqual([["shift", at(0), at(345)]]);
    expect(bounds(workOfMinutes(minutes(0, 345, active), sent, FAR_LATER))).toEqual([
      ["shift", at(0), at(309)],
      ["visit", at(340), at(345)],
    ]);
  });

  it("has no work for an extension that was only open", () => {
    expect(workOfMinutes(minutes(0, 90, []), [], FAR_LATER)).toEqual([]);
  });
});

describe("a break inside the person's own schedule slot (owner, 2026-11-19)", () => {
  // The same helpers, moved to 08:00 Moscow of a day: minute 0 is 08:00, 480 is 16:00.
  const from = (day: string) => Date.parse(`${day}T08:00:00+03:00`) - T0;
  const on = (day: string) => ({
    at: (minute: number) => at(minute) + from(day),
    minutes: (...args: Parameters<typeof minutes>) => minutes(...args).map((one) => ({ ...one, at: one.at + from(day) })),
    sends: (...args: Parameters<typeof sends>) => sends(...args).map((one) => ({ ...one, at: one.at + from(day) })),
  });
  const day = on("2026-11-20");
  const LATER = day.at(10 * 24 * 60);
  /** A slot of 08:00–16:00 that day. */
  const slot = [{ start: day.at(0), end: day.at(480) }];
  // Work 08:00–11:00, the extension closed for lunch, back at 13:22 (a break of 142 minutes), work to 16:00.
  const lunch = (of = day) => ({
    minutes: [...of.minutes(0, 182, range(0, 181)), ...of.minutes(322, 480, range(322, 480))],
    sent: [...of.sends(0, 181, 100), ...of.sends(322, 480, 100)],
  });

  it("is one shift with the break as a pause, and the break's sales are the shift's", () => {
    const { minutes: open, sent } = lunch();
    const work = workOfMinutes(open, sent, LATER, slot);
    expect(bounds(work)).toEqual([["shift", day.at(0), day.at(480)]]);
    // The work before ends 2 minutes after the extension's last open minute; the rest of the break is a pause.
    expect(work[0]).toMatchObject({ ongoing: false, workedMinutes: 341, pauses: [{ from: day.at(183), to: day.at(322) }] });
    expect(totalMessages(work[0]!)).toBe(200);
    expect(workHoldsSale(work[0]!, { pageLabel: "ari-1", at: day.at(250) })).toBe(true);
    // The extension left open through lunch: its first 10 idle minutes are work, the rest a pause, as in any break.
    const openLunch = workOfMinutes([...day.minutes(0, 322, range(0, 181)), ...day.minutes(322, 480, range(322, 480))], sent, LATER, slot);
    expect(openLunch).toMatchObject([{ kind: "shift", startedAt: day.at(0), endedAt: day.at(480), pauses: [{ from: day.at(190), to: day.at(322) }] }]);
    // No slot, the same day: two shifts, as before the rule.
    expect(bounds(workOfMinutes(open, sent, LATER))).toEqual([
      ["shift", day.at(0), day.at(182)],
      ["shift", day.at(322), day.at(480)],
    ]);
  });

  it("cuts a break begun before the rule as before: earlier days never change", () => {
    const before = on("2026-11-18");
    const { minutes: open, sent } = lunch(before);
    expect(bounds(workOfMinutes(open, sent, LATER, [{ start: before.at(0), end: before.at(480) }]))).toEqual([
      ["shift", before.at(0), before.at(182)],
      ["shift", before.at(322), before.at(480)],
    ]);
    // A night slot over the rule's midnight (18:00–04:00): a break from 23:00 to 01:00 begun before it still cuts.
    const night = on("2026-11-18");
    const nightSlot = [{ start: night.at(600), end: night.at(1200) }];
    const nightOpen = [...night.minutes(600, 902, range(600, 901)), ...night.minutes(1020, 1200, range(1020, 1200))];
    const nightSent = [...night.sends(600, 901, 100), ...night.sends(1020, 1200, 100)];
    expect(bounds(workOfMinutes(nightOpen, nightSent, LATER, nightSlot))).toEqual([
      ["shift", night.at(600), night.at(902)],
      ["shift", night.at(1020), night.at(1200)],
    ]);
    // The same night a day later, the break begun after the rule: one shift.
    const next = on("2026-11-19");
    const nextOpen = [...next.minutes(600, 902, range(600, 901)), ...next.minutes(1020, 1200, range(1020, 1200))];
    const nextSent = [...next.sends(600, 901, 100), ...next.sends(1020, 1200, 100)];
    expect(bounds(workOfMinutes(nextOpen, nextSent, LATER, [{ start: next.at(600), end: next.at(1200) }]))).toEqual([["shift", next.at(600), next.at(1200)]]);
  });

  it("leaves a return after the slot's end a work of its own, as before", () => {
    // Back at 16:30, after the slot of 08:00–16:00.
    const open = [...day.minutes(0, 182, range(0, 181)), ...day.minutes(510, 700, range(510, 700))];
    const sent = [...day.sends(0, 181, 100), ...day.sends(510, 700, 100)];
    expect(bounds(workOfMinutes(open, sent, LATER, slot))).toEqual([
      ["shift", day.at(0), day.at(182)],
      ["shift", day.at(510), day.at(700)],
    ]);
  });

  it("keeps the shift going, paused, through the break while the slot runs, and closes it at its last action once the slot is over", () => {
    const open = day.minutes(0, 182, range(0, 181));
    const sent = day.sends(0, 181, 100);
    // 12:30, an hour and a half after the last action: going, the break so far a pause.
    const [lunchtime] = workOfMinutes(open, sent, day.at(270), slot);
    expect(lunchtime).toMatchObject({ kind: "shift", ongoing: true, startedAt: day.at(0), endedAt: day.at(270), pauses: [{ from: day.at(183), to: day.at(270) }] });
    expect(workHoldsSale(lunchtime!, { pageLabel: "ari-1", at: day.at(250) })).toBe(true);
    expect(workOfMinutes(open, sent, day.at(479), slot)).toMatchObject([{ ongoing: true, endedAt: day.at(479) }]);
    // 16:00, the slot over and nobody back: closed at the last action plus the idle that counts, as without the rule.
    expect(workOfMinutes(open, sent, day.at(480), slot)).toMatchObject([{ kind: "shift", ongoing: false, endedAt: day.at(182), pauses: [] }]);
    // Without a slot it closed an hour after the last action.
    expect(workOfMinutes(open, sent, day.at(270))).toMatchObject([{ kind: "shift", ongoing: false, endedAt: day.at(182) }]);
  });

  it("ends the shift at a break the person was taken off for by a swap, and bridges one a «cover» line fills", () => {
    const { minutes: open, sent } = lunch();
    const line = (extra: Partial<RuleSlot>): RuleSlot => ({
      personId: 7, pageId: null, startMinute: 8 * 60, endMinute: 16 * 60, weekdays: null, validFrom: null, validTo: null, ...extra,
    });
    const schedule = (slots: readonly RuleSlot[]) => scheduleSpansOf(slotOccurrencesOf(slots, {
      userIds: new Set([7]), from: day.at(-480), to: day.at(1440), pagesOfAll: [11],
    }));
    // Off on page 11 from 11:00 to 14:00 (a colleague took those hours): the break lies in no one run of the slot.
    const off = line({ pageId: 11, startMinute: 11 * 60, endMinute: 14 * 60, validFrom: "2026-11-20", validTo: "2026-11-20", day: "off" });
    expect(bounds(workOfMinutes(open, sent, LATER, schedule([line({}), off])))).toEqual([
      ["shift", day.at(0), day.at(182)],
      ["shift", day.at(322), day.at(480)],
    ]);
    // Their own slot 08:00–12:00 and a colleague's hours 12:00–16:00 covered that day: one schedule, one shift.
    const own = line({ endMinute: 12 * 60 });
    const cover = line({ pageId: 11, startMinute: 12 * 60, validFrom: "2026-11-20", validTo: "2026-11-20", day: "cover" });
    expect(bounds(workOfMinutes(open, sent, LATER, schedule([own])))).toHaveLength(2);
    expect(bounds(workOfMinutes(open, sent, LATER, schedule([own, cover])))).toEqual([["shift", day.at(0), day.at(480)]]);
  });
});

describe("the sales of a shift", () => {
  const shift = workOfMinutes(
    [
      ...minutes(0, 480, range(0, 480), "lora-vip-of"),
      ...minutes(140, 480, range(140, 300), "lora-1"),
      ...minutes(200, 210, range(200, 203), "ari-1"),
    ],
    [...sends(0, 480, 300, "lora-vip-of"), ...sends(140, 300, 20, "lora-1"), ...sends(200, 203, 3, "ari-1")],
    FAR_LATER,
  )[0]!;

  it("holds those on the pages it worked, from the first action there to its end", () => {
    expect(workHoldsSale(shift, { pageLabel: "lora-vip-of", at: at(0) })).toBe(true);
    expect(workHoldsSale(shift, { pageLabel: "lora-1", at: at(150) })).toBe(true);
    // Hours after the last message on it, still in the shift: a fan pays for what was sent earlier.
    expect(workHoldsSale(shift, { pageLabel: "lora-1", at: at(470) })).toBe(true);
  });

  it("does not hold a page's sales before the person took it over: they are the colleague's", () => {
    expect(workHoldsSale(shift, { pageLabel: "lora-1", at: at(100) })).toBe(false);
  });

  it("does not hold the sales of a page with only a look at it", () => {
    expect(workHoldsSale(shift, { pageLabel: "ari-1", at: at(201) })).toBe(false);
  });

  it("does not hold a sale after its end", () => {
    expect(workHoldsSale(shift, { pageLabel: "lora-vip-of", at: at(481) })).toBe(false);
  });

  it("in a visit, holds the pages it wrote on, with any message", () => {
    const [visit] = workOfMinutes(minutes(0, 30, range(0, 30)), sends(10, 11, 1), FAR_LATER);
    expect(visit!.kind).toBe("visit");
    expect(workHoldsSale(visit!, { pageLabel: "ari-1", at: at(20) })).toBe(true);
  });
});

describe("a shift as a view of some pages sees it", () => {
  const [shift] = workOfMinutes(
    [...minutes(0, 300, range(0, 300), "lora-1"), ...minutes(100, 110, range(100, 104), "ari-1")],
    [...sends(0, 300, 100, "lora-1"), ...sends(100, 104, 3, "ari-1")],
    FAR_LATER,
  );

  it("stays the whole shift on a page it worked", () => {
    expect(workOnPages(shift!, new Set(["lora-1"]))).toMatchObject({ kind: "shift", startedAt: at(0), endedAt: at(300), workedMinutes: 300 });
  });

  it("is a look-in on a page it only touched, with no sales there", () => {
    const seen = workOnPages(shift!, new Set(["ari-1"]))!;
    expect(seen.kind).toBe("visit");
    expect(workHoldsSale(seen, { pageLabel: "ari-1", at: at(120) })).toBe(false);
  });

  it("is nothing on a page it never touched", () => {
    expect(workOnPages(shift!, new Set(["lora-2"]))).toBeNull();
  });
});

describe("dayOfWork", () => {
  const moscow = (day: string, time: string) => Date.parse(`${day}T${time}:00+03:00`);
  const day = (from: number, to: number) => dayOfWork({ startedAt: from, endedAt: to });

  it("puts an evening over midnight on the day it began", () => {
    expect(day(moscow("2026-11-01", "18:08"), moscow("2026-11-02", "02:44"))).toBe("2026-11-01");
  });

  it("puts one night on one day, entered at 23:54 or at 00:08", () => {
    expect(day(moscow("2026-10-27", "23:54"), moscow("2026-10-28", "08:21"))).toBe("2026-10-28");
    expect(day(moscow("2026-10-28", "00:08"), moscow("2026-10-28", "08:19"))).toBe("2026-10-28");
  });

  it("gives a tie to the day it began", () => {
    expect(day(moscow("2026-10-27", "20:00"), moscow("2026-10-28", "04:00"))).toBe("2026-10-27");
  });
});

describe("return-minute send activity (CHATTER_SHIFT_SEND_ACTIVE_SINCE)", () => {
  const from = (day: string) => Date.parse(`${day}T18:00:00+03:00`) - T0;
  const on = (day: string) => ({
    at: (minute: number) => at(minute) + from(day),
    minutes: (...args: Parameters<typeof minutes>) => minutes(...args).map((one) => ({ ...one, at: one.at + from(day) })),
    sends: (...args: Parameters<typeof sends>) => sends(...args).map((one) => ({ ...one, at: one.at + from(day) })),
  });

  it("fills missed/return-minute beats with authored sends after cutoff without shifting stretch bounds or historical shifts", () => {
    const after = on("2026-11-27");
    const later = after.at(10 * 24 * 60);
    // Input beats at 0..100 and 125..300, with extension open; chatter actually sent in minute 110 and 120 (missed beats).
    const active = [...range(0, 100), ...range(125, 300)];
    const sentWithReturn = [
      ...after.sends(0, 100, 50),
      { at: after.at(110), pageLabel: "ari-1", messages: 1 },
      { at: after.at(120), pageLabel: "ari-1", messages: 1 },
      ...after.sends(125, 300, 60),
    ];
    const [shift] = workOfMinutes(after.minutes(0, 300, active), sentWithReturn, later);
    // Sends at 110 and 120 bridge the 99->125 gap so there is a 1-min pause 109..110 instead of a 16-min pause 109..125.
    expect(shift).toMatchObject({ kind: "shift", startedAt: after.at(0), endedAt: after.at(300), pauses: [{ from: after.at(109), to: after.at(110) }] });

    // Sends strictly outside [firstInput, lastInput] never move startedAt/endedAt or bridge separate closed shifts.
    const outsideSends = [
      { at: after.at(-20), pageLabel: "ari-1", messages: 3 },
      ...after.sends(0, 200, 60),
      { at: after.at(230), pageLabel: "ari-1", messages: 2 },
      ...after.sends(260, 460, 60),
      { at: after.at(490), pageLabel: "ari-1", messages: 3 },
    ];
    const split = workOfMinutes(after.minutes(0, 460, [...range(0, 200), ...range(260, 460)]), outsideSends, later);
    expect(bounds(split)).toEqual([
      ["shift", after.at(0), after.at(209)],
      ["shift", after.at(260), after.at(460)],
    ]);

    // Before cutoff (2026-11-25): historical shifts are untouched.
    const before = on("2026-11-25");
    const histSent = [
      ...before.sends(0, 100, 50),
      { at: before.at(110), pageLabel: "ari-1", messages: 1 },
      { at: before.at(120), pageLabel: "ari-1", messages: 1 },
      ...before.sends(125, 300, 60),
    ];
    const [histShift] = workOfMinutes(before.minutes(0, 300, active), histSent, before.at(10 * 24 * 60));
    expect(histShift!.pauses).toEqual([{ from: before.at(109), to: before.at(125) }]);
  });
});

describe("a going shift as it would stand were it closed now (`ifClosedNow`)", () => {
  /** The work of the same minutes and messages long after them, with nothing more done: the shift as it closes. */
  const closedLater = (open: ActivityMinute[], sent: SentMinute[]) => workOfMinutes(open, sent, FAR_LATER).find((one) => one.kind === "shift") ?? null;

  it("is what the same work is once it closes: its tail cut, its idle counted as at a close", () => {
    // Three hours of work, 120 messages, then idle; at 215 still going (a break), its pause running to now.
    const open = minutes(0, 181, range(0, 180));
    const sent = sends(0, 180, 120);
    const [going] = workOfMinutes(open, sent, at(215));
    expect(going).toMatchObject({ kind: "shift", ongoing: true, workedMinutes: 182 });
    const later = closedLater(open, sent)!;
    expect(going!.ifClosedNow).toEqual({ workedMinutes: later.workedMinutes, messages: totalMessages(later) });
    expect(shiftThresholdLeft(going!.ifClosedNow)).toBeNull();
  });

  it("cuts a last look at a page with no message, as a close would, and says what the shift still lacks", () => {
    // 100 minutes of work and 40 messages, a break, then 5 minutes of looking with nothing written; going at 135.
    const open = [...minutes(0, 101, range(0, 100)), ...minutes(125, 131, range(125, 130))];
    const sent = sends(0, 100, 40);
    const [going] = workOfMinutes(open, sent, at(135));
    expect(going).toMatchObject({ kind: "shift", ongoing: true });
    const later = closedLater(open, sent);
    // Closed, it is no shift (under two hours, under fifty messages): a visit, as the ifClosedNow numbers say. They are
    // the body a close judges (to the last minute with work and its idle: 0..99 and 2 minutes), the look after it cut.
    expect(later).toBeNull();
    expect(going!.ifClosedNow).toEqual({ workedMinutes: 101, messages: 40 });
    expect(going!.ifClosedNow!.workedMinutes).toBeLessThan(going!.workedMinutes);
    expect(shiftThresholdLeft(going!.ifClosedNow)).toEqual({
      leftMinutes: CHATTER_SHIFT_MIN_WORKED_MINUTES - going!.ifClosedNow!.workedMinutes, leftMessages: CHATTER_SHIFT_MIN_MESSAGES - 40,
    });
  });

  it("judges the body alone: a look-in before it never makes up the threshold a close checks without it", () => {
    // A look-in of 80 minutes and 35 messages, an hour and ten away, then 50 minutes and 20 messages going on at 205.
    const open = [...minutes(0, 81, range(0, 80)), ...minutes(150, 201, range(150, 200))];
    const sent = [...sends(0, 80, 35), ...sends(150, 200, 20)];
    const [going, ...rest] = workOfMinutes(open, sent, at(205));
    // Going, the look-in joins the shift (its start); together they would pass both thresholds.
    expect(rest).toEqual([]);
    expect(going).toMatchObject({ kind: "shift", ongoing: true, startedAt: at(0) });
    expect(going!.workedMinutes).toBeGreaterThanOrEqual(CHATTER_SHIFT_MIN_WORKED_MINUTES);
    expect(totalMessages(going!)).toBeGreaterThanOrEqual(CHATTER_SHIFT_MIN_MESSAGES);
    // Closed, the body alone is judged: no shift at all, and the board says what it lacks.
    expect(closedLater(open, sent)).toBeNull();
    expect(going!.ifClosedNow!.messages).toBe(20);
    expect(shiftThresholdLeft(going!.ifClosedNow)).not.toBeNull();
  });

  it("is absent once the work is over, and a view of some pages keeps it whole", () => {
    expect(workOfMinutes(minutes(0, 181, range(0, 180)), sends(0, 180, 120), FAR_LATER)[0]!.ifClosedNow).toBeUndefined();
    const [going] = workOfMinutes(minutes(0, 30, [0, 27]), sends(0, 5, 5), at(30));
    expect(going!.ifClosedNow).toEqual({ workedMinutes: 10, messages: 5 });
    expect(workOnPages(going!, new Set(["ari-1"]))!.ifClosedNow).toEqual(going!.ifClosedNow);
  });
});

describe("shiftThresholdLeft", () => {
  it("names what lacks of each threshold, nothing when both are met, nothing for a shift that is not going", () => {
    expect(shiftThresholdLeft({ workedMinutes: 80, messages: 38 })).toEqual({ leftMinutes: 40, leftMessages: 12 });
    expect(shiftThresholdLeft({ workedMinutes: 125, messages: 38 })).toEqual({ leftMinutes: 0, leftMessages: 12 });
    expect(shiftThresholdLeft({ workedMinutes: 80, messages: 60 })).toEqual({ leftMinutes: 40, leftMessages: 0 });
    expect(shiftThresholdLeft({ workedMinutes: 120, messages: 50 })).toBeNull();
    expect(shiftThresholdLeft(undefined)).toBeNull();
  });
});
