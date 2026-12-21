/**
 * Workboard «Сегодня» and the person's paired shifts (products package W) in the demo: `accountShifts` plays the server
 * — the same three reads paired by the one pairing (contracts own-shift-rows.ts) — and `workboardToday` answers by the
 * role. `hub-demo-scenario`: `today-first` — a team lead's first days (the card «Первый день»); `today-noteam` — a team
 * lead with no team yet; `today-empty` — nothing anywhere (every empty state); `chatter-lead` — the chatter leads «Mia
 * Hart» (shell.ts). «Сейчас» of the shift going on (`accountShiftLive`): who waits now, by default; `shift-live-empty` —
 * nobody; `shift-live-stale` — a page whose data is late; a narrow session gets the counts without the fans.
 */
import {
  DEFAULT_HOME_PREFERENCES, workboardHomeViewSchema, type WorkboardHomeView,
  comparisonOf, ownShiftsWindow, pairShiftsWithReports, previousReportedMills, shiftLiveWithoutItems, shiftRowKey, shiftThresholdLeft,
  type KernelOperationResponse, type LiveShift,
} from "@agency_hub_core/contracts";
import { mondayOf } from "@agency_hub_core/look/moscow";

import { demoError, isDemoReply, queryNumber, queryString, type DemoHandlers, type DemoRequest } from "../core.ts";
import { DEMO_MODELS, demoPage, demoUserByRole } from "../world.ts";
import { accountHandlers } from "./account.ts";
import { accountReports } from "./account-shift-reports.ts";
import { chatterLeads } from "./shell.ts";
import { shiftReportHandlers } from "./shift-reports.ts";
import { teamWorld } from "./team-world.ts";

type Shifts = KernelOperationResponse<"accountShifts">;
type Journal = KernelOperationResponse<"accountShiftJournal">;
type CurrentShift = KernelOperationResponse<"accountCurrentShift">;
type Today = KernelOperationResponse<"workboardToday">;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const moscowDay = (at: number) => new Date(at + 3 * HOUR_MS).toISOString().slice(0, 10);
const iso = (at: number) => new Date(at).toISOString();

function accountShifts(request: DemoRequest): Shifts {
  const days = queryNumber(request, "days", 7);
  const until = queryString(request, "until");
  const now = request.now.getTime();
  const window = ownShiftsWindow({ days, until, now });
  const ask = (query: Record<string, string>) => ({ ...request, query });
  const stats = accountHandlers.accountChatterStats!(ask({ days: String(days), ...(until ? { until } : {}) }));
  const reports = accountReports(ask({ from: window.reportsFrom, to: window.reportsTo }));
  const previous = accountReports(ask({ from: window.previous.reportsFrom, to: window.previous.reportsTo }));
  const hub = shiftReportHandlers.shiftReportsList!(ask({ from: addDays(window.from, -1), to: window.to }));
  const previousHub = shiftReportHandlers.shiftReportsList!(ask({ from: window.previous.reportsFrom, to: window.previous.reportsTo }));
  if (isDemoReply(stats)) throw new Error("demo: accountChatterStats refused the window");
  const read = isDemoReply(reports) ? null : reports;
  const postsRead = read?.postsRead ?? true;
  const ongoing = stats.shifts.find((shift) => shift.ongoing)?.startedAt ?? null;
  const cut = comparisonOf(window, now, ongoing);
  return {
    stats,
    window: { from: window.from, to: window.to, startsAt: iso(window.startsAt), endsAt: iso(window.endsAt) },
    reportsRead: read !== null,
    postsRead,
    rows: pairShiftsWithReports({ shifts: stats.shifts, reports: read?.reports ?? null, postsRead, window, hub: isDemoReply(hub) ? null : hub }),
    previous: {
      startsAt: iso(cut.startsAt), endsAt: iso(cut.endsAt), sameTime: cut.sameTime,
      reportedMills: isDemoReply(previousHub) ? null
        : previousReportedMills(isDemoReply(previous) || !previous.postsRead ? null : previous.reports, cut, previousHub),
    },
    serverNow: request.now.toISOString(),
  };
}

function workboardToday(request: DemoRequest): Today {
  const now = request.now.getTime();
  const empty = request.scenario === "today-empty";
  const user = demoUserByRole(request.role);
  const today = moscowDay(now);
  const tomorrow = addDays(today, 1);
  const own = {
    handover: empty || user.role === "owner" ? [] : [{
      shiftId: 7001,
      person: { userId: 5, name: "Катя" },
      pages: ["mia-1"],
      endedAt: iso(now - 5 * HOUR_MS),
      comment: "Фан из Техаса ждёт видео к выходным, обещала ему ответ до вечера. Новенький на mia-1 спрашивал про скидку, я не обещала.",
    }],
    customsToGive: empty || user.role === "owner" ? [] : [
      { code: "K-14", pageLabel: "mia-1", fanName: "Jake", since: iso(now - 26 * HOUR_MS) },
    ],
  };
  const leads = request.narrow !== true && (user.role === "owner" || user.role === "team_lead" || chatterLeads(request));
  if (!leads) return { ...own, team: null, serverNow: request.now.toISOString() };
  const ledIds = user.role === "owner" ? DEMO_MODELS.map((model) => model.id) : request.scenario === "today-noteam" && user.role === "team_lead" ? [] : [1];
  const teams = DEMO_MODELS.filter((model) => ledIds.includes(model.id)).map((model) => ({
    modelId: model.id,
    name: model.name,
    leadName: model.id === 1 ? "Марта" : null,
    people: model.id === 1 ? 3 : 1,
    onShift: empty || model.id !== 1 ? [] : [{
      userId: 4, name: "Алекс", startedAt: iso(now - 3 * HOUR_MS - 12 * 60_000), endedAt: iso(now), pauses: [{ from: iso(now - 38 * 60_000), to: iso(now) }], pages: ["mia-1", "mia-2"],
    }],
    absent: empty || model.id !== 1 ? [] : [{ userId: 7, name: "Оля", start: "14:00", end: "22:00" }],
    schedule: empty || model.id !== 1 ? [] : [
      { day: today, userId: 4, name: "Алекс", start: "00:00", end: "14:00" },
      { day: today, userId: 7, name: "Оля", start: "14:00", end: "24:00" },
      { day: tomorrow, userId: 7, name: "Оля", start: "00:00", end: "02:00" },
      { day: tomorrow, userId: 4, name: "Алекс", start: "10:00", end: "24:00" },
      { day: addDays(today, 2), userId: 7, name: "Оля", start: "00:00", end: "12:00" },
      { day: addDays(today, 2), userId: 4, name: "Алекс", start: "12:00", end: "22:00" },
    ],
    gaps: empty ? [] : model.id === 1 ? [{ day: tomorrow, start: "02:00", end: "10:00" }, { day: addDays(today, 2), start: "22:00", end: "24:00" }] : [],
    noSchedule: empty || model.id !== 1,
  }));
  // Yesterday's closed shifts of the demo team (team-world.ts): their reviews open.
  const yesterday = moscowDay(now - DAY_MS);
  const reviews = empty ? [] : teamWorld(request.now).shifts
    .filter((shift) => !shift.ongoing && moscowDay(shift.startedAt) === yesterday && shift.user.role === "chatter")
    .slice(0, 4)
    .map((shift) => ({
      userId: shift.user.id, name: shift.user.name, startedAt: iso(shift.startedAt), endedAt: iso(shift.endedAt),
      pages: shift.pages.map((page) => page.pageLabel), workedMinutes: shift.workedMinutes,
    }));
  return {
    ...own,
    team: { firstDay: (request.scenario === "today-first" || request.scenario === "today-noteam") && user.role !== "owner", teams, reviews },
    serverNow: request.now.toISOString(),
  };
}

/** `accountShiftJournal`: `accountShifts` without the statistics' comparisons, as Hub answers it. */
function accountShiftJournal(request: DemoRequest): Journal {
  const { stats, ...rest } = accountShifts(request);
  const { ppv: _ppv, replies: _replies, ...journal } = stats;
  const response = { ...rest, stats: journal };
  if (stats.days !== 7 || queryString(request, "until") || request.scenario === "today-empty") return response;
  const from = mondayOf(moscowDay(request.now.getTime()));
  const pages = demoUserByRole(request.role).pages;
  return {
    ...response,
    weeklyGuide: {
      from, to: addDays(from, 6), mode: "target", flexible: false,
      stretch: { targetMills: 1_295_000, repeatedRateMills: 41_000, rateMills: 37_000 },
      baseMills: 1_120_000, targetMills: 1_155_000, range: null, bestWeekMills: 1_380_000,
      slots: Array.from({ length: 5 }, (_, i) => {
        const start = Date.parse(addDays(from, i) + "T08:00:00+03:00");
        return {
          start: iso(start), end: iso(start + 8 * HOUR_MS), pages: [...pages], expectedMinutes: 420,
          sample: 28, weeks: 6, rateMills: 32_000, growthRateMills: 33_000, estimateMills: 231_000,
        };
      }),
      comparison: {
        pages: [...pages], previous: { from: addDays(from, -14), to: addDays(from, -10), shifts: 5, ppv: 17, ppvPerHourMills: 14_500 },
        recent: { from: addDays(from, -7), to: addDays(from, -3), shifts: 5, ppv: 23, ppvPerHourMills: 18_200 },
        highlight: null,
      },
    },
  };
}

/** `accountCurrentShift`: the demo person's shift going on, of the last two days' statistics. */
function accountCurrentShift(request: DemoRequest): CurrentShift {
  const stats = accountHandlers.accountChatterStats!({ ...request, query: { days: "2" } });
  return { serverNow: request.now.toISOString(), shift: isDemoReply(stats) ? null : stats.shifts.find((shift) => shift.ongoing) ?? null };
}

type ShiftLiveAnswer = KernelOperationResponse<"accountShiftLive">;

const MIN_S = 60;

/** «Сейчас» of the demo person's shift going on (`accountShiftLive`): the shift of `accountChatterStats`, its fans invented. */
function accountShiftLive(request: DemoRequest): ShiftLiveAnswer {
  const stats = accountHandlers.accountChatterStats!({ ...request, query: { days: "2" } });
  const going = isDemoReply(stats) ? undefined : stats.shifts.find((shift) => shift.ongoing);
  if (going === undefined || request.scenario === "today-empty") return { serverNow: request.now.toISOString(), shifts: [] };
  const [first = "mia-1", second = first] = going.pages;
  const head = { key: shiftRowKey({ userId: going.userId, startedAt: going.startedAt }), startedAt: going.startedAt, pages: going.pages };
  const pace = { hourMedianSeconds: 2 * MIN_S + 10, hourReplies: 14, shiftMedianSeconds: 3 * MIN_S + 5, shiftReplies: 61 };
  // A fan's chat on its page's site: Fansly's group, OnlyFans' fan (both links drawn).
  const fan = (pageLabel: string, n: number, fanName: string | null) => {
    const platform = demoPage(pageLabel)?.platform === "onlyfans" ? "onlyfans" as const : "fansly" as const;
    const tail = String(n).padStart(3, "0");
    return { pageLabel, platform, conversationRef: platform === "onlyfans" ? `700000${tail}` : `700000000000000${tail}`, fanName };
  };
  const onlyfans = going.pages.find((label) => demoPage(label)?.platform === "onlyfans") ?? second;
  let shift: LiveShift;
  if (request.scenario === "shift-live-empty" || request.scenario === "shift-live-stale") {
    shift = {
      ...head,
      threshold: null,
      ppv: { count: 0, chats: 0, oldestSeconds: 0, fanActive: 0, twoInRowChats: 0, items: [] },
      paid: { count: 0, oldestSeconds: 0, items: [] },
      waiting: { over: 0, oldestSeconds: 6 * MIN_S, cameBack: 0, items: [] },
      pace,
      stalePages: request.scenario === "shift-live-stale" ? [{ pageLabel: second, lagMinutes: 25 }] : [],
    };
  } else {
    shift = {
      ...head,
      threshold: shiftThresholdLeft({ workedMinutes: going.workedMinutes, messages: going.messages }),
      ppv: {
        count: 3, chats: 2, oldestSeconds: 92 * MIN_S, fanActive: 1, twoInRowChats: 1,
        items: [
          { ...fan(first, 101, "Jake"), ppvs: 2, oldestSeconds: 92 * MIN_S, fanWrote: true, fanOnline: true, twoInRow: true },
          { ...fan(second, 103, null), ppvs: 1, oldestSeconds: 64 * MIN_S, fanWrote: false, fanOnline: null, twoInRow: false },
        ],
      },
      paid: {
        count: 2, oldestSeconds: 18 * MIN_S,
        items: [
          { ...fan(first, 104, "Mike"), kind: "ppv", waitingSeconds: 18 * MIN_S },
          { ...fan(onlyfans, 105, "Chris"), kind: "tip", waitingSeconds: 12 * MIN_S },
        ],
      },
      waiting: {
        over: 2, oldestSeconds: 48 * MIN_S, cameBack: 1,
        items: [
          { ...fan(first, 106, "Sam"), waitingSeconds: 26 * MIN_S, cameBack: true },
          { ...fan(second, 107, "Leo"), waitingSeconds: 48 * MIN_S, cameBack: false },
        ],
      },
      pace,
      stalePages: [],
    };
  }
  // A narrow session (the extension's, no password): the counts, never the fans.
  return { serverNow: request.now.toISOString(), shifts: [request.narrow === true ? shiftLiveWithoutItems(shift) : shift] };
}

type Newcomers = KernelOperationResponse<"teamNewcomers">;

/** «Команда → Новички»: one newcomer stuck on the extension's sign-in, one in her first week with two shifts. */
function teamNewcomers(request: DemoRequest): Newcomers | ReturnType<typeof demoError> {
  const user = demoUserByRole(request.role);
  const leads = request.narrow !== true && (user.role === "owner" || user.role === "team_lead" || chatterLeads(request));
  if (!leads) return demoError(403, "Forbidden", "«Новички» are the team lead's");
  const now = request.now.getTime();
  if (request.scenario === "today-empty") return { newcomers: [], serverNow: request.now.toISOString() };
  const step = (id: "install" | "extension" | "pages" | "activity" | "payout", doneHoursAgo: number | null) => ({ step: id, done: doneHoursAgo !== null, doneAt: doneHoursAgo === null ? null : iso(now - doneHoursAgo * HOUR_MS) });
  const quality = (reply: number, unanswered: number, ai: number) => ({ replyMedianSeconds: reply, unansweredAtEnd: unanswered, aiUneditedShare: ai });
  return {
    newcomers: [
      {
        code: "nika", name: "Ника", state: "working", teams: ["Mia Hart"],
        start: {
          newcomer: false, signedUp: true, steps: [step("install", 120), step("extension", 119), step("pages", 118), step("activity", 100), step("payout", 90)],
          done: 5, total: 5, current: null, since: null, stuck: false,
          extension: { label: "Firefox · Windows · ChatGoose", signedInAt: iso(now - 119 * HOUR_MS), active: true },
          pages: [{ pageLabel: "mia-3", platform: "fansly", modelName: "Mia Hart" }], firstActivity: { at: iso(now - 100 * HOUR_MS), pageLabel: "mia-3" },
        },
        firstActiveAt: iso(now - 100 * HOUR_MS),
        shifts: [
          { userId: 10, startedAt: iso(now - 98 * HOUR_MS), endedAt: iso(now - 92 * HOUR_MS), ongoing: false, pages: ["mia-3"], workedMinutes: 331, quality: quality(412, 6, 0.12), noted: true },
          { userId: 10, startedAt: iso(now - 50 * HOUR_MS), endedAt: iso(now - 43 * HOUR_MS), ongoing: false, pages: ["mia-3"], workedMinutes: 388, quality: quality(305, 4, 0.2), noted: false },
        ],
        team: { shifts: 31, replyMedianSeconds: 246, unansweredAtEnd: 3.1, aiUneditedShare: 0.3, people: 3 },
      },
      {
        code: "sasha", name: "Саша", state: "set_up", teams: ["Mia Hart"],
        start: {
          newcomer: true, signedUp: true, steps: [step("install", 60), step("extension", null), step("pages", null), step("activity", null), step("payout", null)],
          done: 1, total: 5, current: "extension", since: iso(now - 60 * HOUR_MS), stuck: true, extension: null, pages: [], firstActivity: null,
        },
        firstActiveAt: null, shifts: [], team: null,
      },
    ],
    serverNow: request.now.toISOString(),
  };
}

const homes = new Map<number, WorkboardHomeView>();
function homeOf(role: DemoRequest["role"]): WorkboardHomeView {
  const userId = demoUserByRole(role).id;
  return homes.get(userId) ?? { userId, revision: 0, preferences: DEFAULT_HOME_PREFERENCES };
}

export const todayHandlers: DemoHandlers = {
  accountHomePreferences: ({ role }) => homeOf(role),
  accountHomePreferencesSet: ({ role, body }) => {
    const current = homeOf(role);
    const view = workboardHomeViewSchema.parse(body);
    if (view.userId !== current.userId) return demoError(403, "forbidden", "Wrong login");
    if (view.revision !== current.revision) return demoError(409, "conflict", "Reload home preferences");
    const saved = { ...view, revision: current.revision + 1 };
    homes.set(current.userId, saved);
    return saved;
  },
  accountShifts, accountShiftJournal, accountCurrentShift, accountShiftLive, workboardToday, teamNewcomers,
  // The demo has one personal home per role.
  workboardPreviewChatters: () => {
    const { id, name, username, pages } = demoUserByRole("chatter");
    return { chatters: [{ id, name, username, pages: [...pages] }] };
  },
};
