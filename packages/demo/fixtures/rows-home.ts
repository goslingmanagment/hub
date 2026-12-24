import {
  guideKeyOf, mondayOf, moscowDayOfMs, workKeyOf,
  type ScheduleLine, type WbGuideDoc, type WbPersonDoc, type WbPersonNewcomer, type WbShiftDoc, type WbShiftLiveChat, type WbShiftLiveDoc, type WbTeamMember,
} from "@agency_hub_core/shared";

import type { DemoRequest } from "../core.ts";
import { DEMO_MODELS, DEMO_PAGES, demoPage, demoUserByRole } from "../world.ts";
import { peopleHandlers } from "./people.ts";
import { NEWCOMER, demoStartForCard, newcomerPages } from "./person-start.ts";
import { shiftsRows } from "./rows-shifts.ts";
import { readerOf, waitingRows } from "./rows-waiting.ts";
import { answerOf, pageIdOf, type DemoRows } from "./rows.ts";
import { shellHandlers } from "./shell.ts";
import { DAY, HOUR, MIN, addDays, isoAt, mskDay, mskHour, teamWorld, type DemoShift, type DemoVisit } from "./team-world.ts";

/** The rows of «Сегодня», of the person's own shifts and of the one going on. The old answers are made of them (`builtOf`). */

const LEAD = "Марта";

const goingShifts = (request: DemoRequest) => (request.scenario === "today-empty" ? [] : teamWorld(request.now).shifts.filter((shift) => shift.ongoing));

/** The models whose team the reader leads; the owner has every one. */
function modelsLed(request: DemoRequest) {
  const { user, teams } = answerOf(shellHandlers, "me", request)!;
  if (user.role === "owner") return DEMO_MODELS;
  return request.scenario === "today-noteam" ? [] : DEMO_MODELS.filter((model) => teams?.lead.includes(model.id));
}

/** «Новички» shows a first week too: hers, though the rest of the demo has her work for longer. */
const FIRST_WEEK = { code: "kate", days: 6 } as const;

/** What whoever leads their team is told of somebody new: Ника on her way to the first shift, by the scenario's stage, and the one above. */
function newcomerOf({ code, kind, state, logins, workingPages }: WbPersonDoc, request: DemoRequest): WbPersonNewcomer | null {
  if (request.scenario === "today-empty" || (code !== NEWCOMER.code && code !== FIRST_WEEK.code)) return null;
  const pages = code === NEWCOMER.code ? newcomerPages(request.scenario) : workingPages.map((page) => page.pageLabel);
  const { start } = demoStartForCard({ code, kind, state, pages, hasLogin: logins.length > 0 }, request);
  return { start, firstActiveAt: code === FIRST_WEEK.code ? isoAt(request.now.getTime() - FIRST_WEEK.days * DAY) : start?.firstActivity?.at ?? null };
}

/** Somebody is always due and not at work, else nobody would see how it looks: their line began two hours ago. */
function lateLine(member: WbTeamMember, now: Date): ScheduleLine {
  const from = now.getTime() - 120 * MIN;
  const day = mskDay(from);
  const startMinute = mskHour(from) * 60;
  return { personId: member.personId, pageId: member.pageIds[0]!, startMinute, endMinute: (startMinute + 8 * 60) % 1440, weekdays: null, validFrom: day, validTo: day, kind: "cover" };
}

/** Who waits for the person of a shift going on. `shift-live-empty` — nobody; `shift-live-stale` — a page whose data is late. */
function waitingIn({ pages }: DemoShift, { now, scenario }: DemoRequest): WbShiftLiveDoc {
  const labels = pages.map((page) => page.pageLabel).sort();
  const [first = "mia-1", second = first] = labels;
  const onlyfans = labels.find((label) => demoPage(label)?.platform === "onlyfans") ?? second;
  const ago = (minutes: number) => isoAt(now.getTime() - minutes * MIN);
  const paid = (chat: string, kind: "ppv" | "tip", minutes: number) => ({ chat, kind, at: ago(minutes), knownAt: ago(minutes) });
  // A fan's chat on its page's site: Fansly's group, OnlyFans' fan (both links drawn).
  const fan = (pageLabel: string, fanName: string | null, n: number): WbShiftLiveChat => {
    const platform = demoPage(pageLabel)?.platform === "onlyfans" ? "onlyfans" : "fansly";
    return { pageLabel, platform, conversationRef: `${platform === "onlyfans" ? "700000" : "700000000000000"}${n}`, fanName };
  };
  const pace = { hourMedianSeconds: 130, hourReplies: 14, shiftMedianSeconds: 185, shiftReplies: 61 };
  if (scenario === "shift-live-empty" || scenario === "shift-live-stale") {
    return {
      ppvs: [], paid: [], waits: [{ chat: "sam", since: ago(6), cameBack: false }], pace,
      late: scenario === "shift-live-stale" ? [{ pageLabel: second, since: ago(25) }] : [], chats: { sam: fan(first, "Sam", 106) },
    };
  }
  return {
    ppvs: [
      { chat: "jake", at: ago(92), fanWrote: false, twoInRow: false }, { chat: "jake", at: ago(75), fanWrote: true, twoInRow: true },
      { chat: "nameless", at: ago(64), fanWrote: false, twoInRow: false },
    ],
    paid: [paid("mike", "ppv", 18), paid("chris", "tip", 12)],
    waits: [{ chat: "sam", since: ago(26), cameBack: true }, { chat: "leo", since: ago(48), cameBack: false }],
    pace, late: [],
    chats: {
      jake: { ...fan(first, "Jake", 101), online: true }, nameless: fan(second, null, 103), mike: fan(first, "Mike", 104), chris: fan(onlyfans, "Chris", 105),
      sam: fan(first, "Sam", 106), leo: fan(second, "Leo", 107),
    },
  };
}

const SENT = { hand: 0, reply: 0, fix: 0, greet: 0, other: 0 };

/** What the person wrote in a shift: the first of its pages has the PPVs, the fans and how it all was written. */
function writtenIn({ startedAt, pages, sales, messages, ppvSent, fansWritten, composed }: DemoShift): WbShiftDoc {
  const paid = [...new Set(sales.map((sale) => `${sale.pageLabel}:${sale.fan.platformUserId}`))];
  const others = Array.from({ length: Math.max(0, fansWritten - paid.length) }, (_, n) => `${startedAt}-${n}`);
  const first = pages[0]!.pageLabel;
  return {
    pages: Object.fromEntries(pages.map((page) => [pageIdOf(page.pageLabel), {
      platform: demoPage(page.pageLabel)!.platform, messages: page.messages, ...(page.pageLabel === first ? { priced: ppvSent, written: [...paid, ...others], paid } : { priced: 0, written: [], paid: [] }),
    }])),
    sent: messages === 0 ? {} : { [mskDay(startedAt)]: { [pageIdOf(first)]: { ...composed } } },
  };
}

const wroteOnVisit = ({ startedAt, pageLabel, messages }: DemoVisit): WbShiftDoc => ({
  pages: { [pageIdOf(pageLabel)]: { platform: demoPage(pageLabel)!.platform, messages, priced: 0, written: messages === 0 ? [] : [`${startedAt}`], paid: [] } },
  sent: { [mskDay(startedAt)]: { [pageIdOf(pageLabel)]: { ...SENT, hand: messages } } },
});

/** The estimate of the person's week. */
function guideOf(monday: string, pages: readonly string[]): WbGuideDoc {
  return {
    from: monday, to: addDays(monday, 6), mode: "target", flexible: false,
    stretch: { targetMills: 1_295_000, repeatedRateMills: 41_000, rateMills: 37_000 },
    baseMills: 1_120_000, targetMills: 1_155_000, range: null, bestWeekMills: 1_380_000,
    slots: Array.from({ length: 5 }, (_, day) => {
      const start = Date.parse(`${addDays(monday, day)}T08:00:00+03:00`);
      return { start: isoAt(start), end: isoAt(start + 8 * HOUR), pages: [...pages], expectedMinutes: 420, sample: 28, weeks: 6, rateMills: 32_000, growthRateMills: 33_000, estimateMills: 231_000 };
    }),
    comparison: {
      pages: [...pages], previous: { from: addDays(monday, -14), to: addDays(monday, -10), shifts: 5, ppv: 17, ppvPerHourMills: 14_500 },
      recent: { from: addDays(monday, -7), to: addDays(monday, -3), shifts: 5, ppv: 23, ppvPerHourMills: 18_200 },
      highlight: null,
    },
  };
}

export const homeRows: DemoRows = {
  person: (request) => {
    const led = new Set(modelsLed(request).map((model) => model.slug));
    return waitingRows.person!(request).map((row) => {
      const newcomer = row.x.workingPages.some((page) => led.has(page.modelSlug)) ? newcomerOf(row.x, request) : null;
      return newcomer === null ? row : { ...row, x: { ...row.x, newcomer } };
    });
  },

  // The person's own alone.
  shift: (request) => {
    if (request.scenario === "today-empty") return [];
    const { id } = demoUserByRole(request.role);
    const { shifts, visits } = teamWorld(request.now);
    return [...shifts.map((shift) => ({ of: shift, x: writtenIn(shift) })), ...visits.map((visit) => ({ of: visit, x: wroteOnVisit(visit) }))]
      .filter(({ of }) => of.user.id === id).map(({ of, x }) => ({ i: workKeyOf(id, of.startedAt), u: id, d: moscowDayOfMs(of.startedAt), x }));
  },

  // The owner has everybody's.
  guide: (request) => {
    if (request.role === "owner") return shiftsRows.guide!(request);
    const person = readerOf(request);
    if (person === null || request.scenario === "today-empty") return [];
    const monday = mondayOf(moscowDayOfMs(request.now.getTime()));
    return [{ i: guideKeyOf(monday, person.id), d: monday, x: guideOf(monday, demoUserByRole(request.role).pages) }];
  },

  team: (request) => {
    const people = answerOf(peopleHandlers, "teamPeople", { ...request, role: "owner" })!.people.filter((person) => person.state !== "left");
    const going = new Set(goingShifts(request).map((shift) => shift.user.id));
    return modelsLed(request).map((model) => {
      const pages = DEMO_PAGES.filter((page) => page.modelSlug === model.slug);
      const team = people.filter((person) => person.workingPages.some((page) => page.modelSlug === model.slug));
      const members = team.map((person): WbTeamMember => {
        const userIds = person.logins.filter((login) => login.state === "active" || login.state === "invited").map((login) => login.userId);
        return {
          personId: person.id, name: person.displayName, userIds, pageIds: person.workingPages.filter((page) => page.modelSlug === model.slug).map((page) => pageIdOf(page.pageLabel)),
          onShift: userIds.some((id) => going.has(id)),
        };
      }).sort((left, right) => left.name.localeCompare(right.name, "ru"));
      const standing = request.scenario === "today-empty" ? [] : team.flatMap((person) => [person.schedule, ...person.pageSchedules]).flatMap((slot) => (slot === null ? [] : [slot]))
        .map(({ personId, pageId, startMinute, endMinute, weekdays, validFrom, validTo }): ScheduleLine => ({ personId, pageId, startMinute, endMinute, weekdays, validFrom, validTo, kind: null }));
      const late = model.id === 1 && standing.length > 0 ? members.find((member) => !member.onShift && member.userIds.length > 0) : undefined;
      return {
        i: String(model.id),
        x: {
          name: model.name, leadName: model.id === 1 ? LEAD : null, pages: pages.map(({ id, label }) => ({ id, label })), members,
          scheduled: standing.length > 0, lines: [...standing, ...(late === undefined ? [] : [lateLine(late, request.now)])],
        },
      };
    });
  },

  shiftLive: (request) => {
    const { user } = answerOf(shellHandlers, "me", request)!;
    return goingShifts(request).filter((shift) => shift.user.id === user.id).map((shift) => ({
      i: workKeyOf(shift.user.id, shift.startedAt), u: shift.user.id, d: moscowDayOfMs(shift.startedAt), x: waitingIn(shift, request),
    }));
  },
};
