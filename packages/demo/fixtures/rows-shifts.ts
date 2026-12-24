import { goingNumbers, guideKeyOf, mondayOf, moscowDayOfMs, WB_MONEY_RULE_KEY, workKeyOf, type WbGuideDoc, type WbSaleDoc, type WbWorkDoc } from "@agency_hub_core/shared";

import type { DemoRequest } from "../core.ts";
import { DEMO_CHATTERS, DEMO_DATA_PAGES, DEMO_USERS, demoFanProfile, demoFans, demoPage, type DemoFan } from "../world.ts";
import { answerOf, pageIdOf, type DemoRows } from "./rows.ts";
import { shellHandlers } from "./shell.ts";
import { shiftNumbersRow } from "./team-review.ts";
import {
  DAY, DEMO_RULE_FROM_DAYS, HOUR, MIN, TRANSACTION_TYPE, addDays, intBetween, isoAt, mskDay, mskMidnight, numericRef, pick, rng, teamViewerPages, teamWorld, workedPages,
  type DemoSale, type DemoShift, type DemoVisit,
} from "./team-world.ts";
import { demoNoted } from "./teams.ts";

/** The rows of «Смены»: the demo team's work, what each shift came to, and every sale with whose it is. The old answers are made of the same rows (`builtOf`). */

const keyOf = ({ user, startedAt }: Pick<DemoShift, "user" | "startedAt">) => workKeyOf(user.id, startedAt);
const placeOf = (work: Pick<DemoShift, "user" | "startedAt">) => ({ i: keyOf(work), u: work.user.id, d: moscowDayOfMs(work.startedAt) });
const seenBy = (request: DemoRequest) => new Set(teamViewerPages(request)!);

/** The work up to its last action and the breaks before it: what comes after is counted from the clock (`workAt`). */
function standing({ ongoing, endedAt, lastInputAt, workedMinutes, pauses }: DemoShift): Pick<WbWorkDoc, "endedAt" | "workedMinutes" | "pauses"> {
  const before = ongoing ? pauses.filter((pause) => pause.from < lastInputAt) : pauses;
  return {
    endedAt: ongoing ? null : isoAt(endedAt),
    workedMinutes: ongoing ? workedMinutes - Math.min(endedAt - lastInputAt, 10 * MIN) / MIN : workedMinutes,
    pauses: before.map(({ from, to }) => ({ from: isoAt(from), to: isoAt(to) })),
  };
}

function shiftWork(shift: DemoShift): WbWorkDoc {
  const selling = new Set(workedPages(shift));
  return {
    username: shift.user.username, name: shift.user.name, personId: shift.user.id, kind: "shift", startedAt: isoAt(shift.startedAt), ...standing(shift),
    lastInputAt: isoAt(shift.lastInputAt), lastBeatAt: isoAt(shift.lastBeatAt), silentFrom: null, holdsSales: true,
    pages: shift.pages.map(({ pageLabel, activeMinutes, messages }) => ({
      id: pageIdOf(pageLabel), label: pageLabel, activeMinutes, messages, salesSince: selling.has(pageLabel) ? isoAt(shift.startedAt) : null,
    })),
  };
}

function visitWork(visit: DemoVisit): WbWorkDoc {
  const last = isoAt(visit.endedAt - MIN);
  return {
    username: visit.user.username, name: visit.user.name, personId: visit.user.id, kind: "visit", startedAt: isoAt(visit.startedAt), endedAt: isoAt(visit.endedAt),
    workedMinutes: visit.workedMinutes, pauses: [], lastInputAt: last, lastBeatAt: last, silentFrom: null, holdsSales: true,
    pages: [{ id: pageIdOf(visit.pageLabel), label: visit.pageLabel, activeMinutes: visit.workedMinutes, messages: visit.messages, salesSince: isoAt(visit.startedAt) }],
  };
}

type SoldNow = Pick<DemoSale, "ref" | "pageLabel" | "kind" | "fan" | "netMills" | "at">;

/** A sale and the one person it counts for, in a work of theirs (`since`) or by the owner's word with none; no person — nobody's. */
function saleRow({ ref, pageLabel, kind, fan, netMills, at }: SoldNow, to: { userId: number; since: number | null } | null) {
  const shares = to === null ? [] : [{ userId: to.userId, workRef: to.since === null ? null : `${to.userId}:${isoAt(to.since)}`, shiftId: null, percent: 100, mills: netMills }];
  const x: WbSaleDoc = {
    pageLabel, platform: demoPage(pageLabel)!.platform, kind: TRANSACTION_TYPE[kind], at: isoAt(at), netMills, fan: { ref: fan.platformUserId, ...demoFanProfile(fan), alias: null },
    home: to === null ? { kind: "nobody", reason: "no_work", pot: null, waitsUntil: null, shares } : { kind: "shift", reason: to.since === null ? "decision" : "sender", pot: null, waitsUntil: null, shares },
    decision: null, claims: [], reports: [], reversal: null, pot: null,
  };
  return { i: ref, p: pageIdOf(pageLabel), d: moscowDayOfMs(at), x };
}

const FIRST_DAYS = 44;

/** What no work holds: a renewal, a PPV bought at night or before a shift — nobody's; and now and then one the owner gave a chatter who was off that day. */
function outsideSales(now: Date) {
  const { shifts, activitySince } = teamWorld(now);
  const today = mskDay(now.getTime());
  return Array.from({ length: FIRST_DAYS }, (_, back) => addDays(today, -back)).flatMap((day) => {
    const random = rng(`outside:${day}`);
    const sold = (label: string, fan: DemoFan, kind: DemoSale["kind"], netMills: number, at: number): SoldNow => ({
      ref: numericRef(`outside:${day}:${label}:${at}`), pageLabel: label, kind, fan, netMills, at,
    });
    const nobodys = Array.from({ length: intBetween(random, 0, 3) }, () => {
      const { label } = pick(random, DEMO_DATA_PAGES);
      const at = mskMidnight(day) + intBetween(random, 2, 10) * HOUR + intBetween(random, 0, 59) * MIN;
      return saleRow(sold(label, pick(random, demoFans(label)), pick(random, ["ppv", "subscription", "tip"] as const), pick(random, [8_000, 12_000, 19_200, 31_200, 40_000]), at), null);
    });
    const at = mskMidnight(day) + 15 * HOUR + 30 * MIN;
    const off = random() < 0.3 ? DEMO_CHATTERS.find((user) => user.active && activitySince.get(user.id)! < at
      && !shifts.some((shift) => shift.user.id === user.id && shift.startedAt < at + DAY && shift.endedAt > at - DAY / 2)) : undefined;
    const label = off?.pages[0];
    return label === undefined ? nobodys : [...nobodys, saleRow(sold(label, demoFans(label)[0]!, "ppv", 45_000, at), { userId: off!.id, since: null })];
  }).filter(({ x }) => Date.parse(x.at) < now.getTime());
}

/** Five shifts of the week, from Monday. */
function weekGuide(monday: string, pages: string[], targetMills: number): WbGuideDoc {
  return {
    from: monday, to: addDays(monday, 6), mode: "target", flexible: false, targetMills, stretch: { targetMills: targetMills + 140_000, repeatedRateMills: null, rateMills: null },
    baseMills: null, range: null, bestWeekMills: null, comparison: null, floating: null,
    slots: Array.from({ length: 5 }, (_, back) => mskMidnight(addDays(monday, back)) + 14 * HOUR).map((start) => ({
      start: isoAt(start), end: isoAt(start + 8 * HOUR), pages, expectedMinutes: 420, sample: 28, weeks: 6, rateMills: null, growthRateMills: null, estimateMills: targetMills / 5,
    })),
  };
}

/** What of a shift is told to its person alone, and to whoever leads a team. */
function toldOf(shift: DemoShift, request: DemoRequest): Pick<WbWorkDoc, "ifClosedNow" | "review"> {
  const { user, teams } = answerOf(shellHandlers, "me", request)!;
  const calm = request.scenario === "shift-live-empty" || request.scenario === "shift-live-stale";
  const leads = user.role === "owner" || (teams?.lead.length ?? 0) > 0;
  return {
    ...(shift.ongoing && shift.user.id === user.id && !calm ? { ifClosedNow: { workedMinutes: shift.workedMinutes, messages: shift.messages } } : {}),
    ...(shift.ongoing || !leads ? {} : { review: demoNoted(shift.user.id) ? "noted" as const : "waits" as const }),
  };
}

export const shiftsRows: DemoRows = {
  work: (request) => {
    if (request.scenario === "today-empty") return [];
    const seen = seenBy(request);
    const { shifts, visits } = teamWorld(request.now);
    return [
      ...shifts.filter((shift) => shift.pages.some((page) => seen.has(page.pageLabel))).map((shift) => ({ ...placeOf(shift), x: { ...shiftWork(shift), ...toldOf(shift, request) } })),
      ...visits.filter((visit) => seen.has(visit.pageLabel)).map((visit) => ({ ...placeOf(visit), x: visitWork(visit) })),
    ];
  },

  // The demo counts a shift whole, whichever of its pages the reader sees: the first of them has it all.
  shiftQuality: (request) => {
    const seen = seenBy(request);
    return teamWorld(request.now).shifts.flatMap((shift) => {
      const page = shift.pages.find((one) => one.messages > 0 && seen.has(one.pageLabel));
      if (page === undefined) return [];
      const row = shiftNumbersRow(shift, request.now.getTime());
      return [{ ...placeOf(shift), x: { byPage: { [pageIdOf(page.pageLabel)]: shift.ongoing ? goingNumbers(row) : row } } }];
    });
  },

  sale: (request) => {
    const seen = seenBy(request);
    const { shifts, visits } = teamWorld(request.now);
    return [
      ...shifts.flatMap((shift) => shift.sales.filter((sale) => workedPages(shift).includes(sale.pageLabel)).map((sale) => saleRow(sale, { userId: shift.user.id, since: shift.startedAt }))),
      ...visits.flatMap((visit) => visit.sales.map((sale) => saleRow(sale, { userId: visit.user.id, since: visit.startedAt }))),
      ...outsideSales(request.now),
    ].filter(({ x }) => seen.has(x.pageLabel));
  },

  dayPage: (request) => {
    const { now, role } = request;
    const { activitySince } = teamWorld(now);
    const seen = seenBy(request);
    const firstOf = (userId: number) => {
      const first = activitySince.get(userId);
      return first !== undefined && Number.isFinite(first) ? isoAt(first) : null;
    };
    return [{
      i: WB_MONEY_RULE_KEY,
      x: {
        is: "rule", ruleFrom: addDays(mskDay(now.getTime()), -DEMO_RULE_FROM_DAYS), knownSince: isoAt(Math.min(...activitySince.values())),
        logins: DEMO_USERS.map(({ id, username, name, ...user }) => ({
          userId: id, username, personId: id, personCode: username, displayName: name, firstAt: firstOf(id),
          ...(role === "chatter" ? {} : { card: { role: user.role, state: "active", disabledAt: null, pages: user.pages.filter((label) => seen.has(label)) } }),
        })),
      },
    }];
  },

  guide: ({ now, role }) => {
    const monday = mondayOf(mskDay(now.getTime()));
    return role !== "owner" ? [] : DEMO_CHATTERS.filter((user) => user.active)
      .map((user, index) => ({ i: guideKeyOf(monday, user.id), d: monday, x: weekGuide(monday, [...user.pages], 1_155_000 + index * 120_000) }));
  },
};
