/**
 * Workboard «Сегодня» and the person's paired shifts (products package W) in the demo, made of the rows (rows-home.ts,
 * rows-shifts.ts). `hub-demo-scenario`: `today-first` — a team lead's first days (the card «Первый день»); `today-noteam` — a team
 * lead with no team yet; `today-empty` — nothing anywhere (every empty state); `chatter-lead` — the chatter leads «Mia
 * Hart» (shell.ts). «Сейчас» of the shift going on (`accountShiftLive`): who waits now, by default; `shift-live-empty` —
 * nobody; `shift-live-stale` — a page whose data is late.
 */
import {
  DEFAULT_HOME_PREFERENCES, workboardHomeViewSchema, type KernelOperationResponse, type WorkboardHomeView,
} from "@agency_hub_core/contracts";
import { accountCurrentShiftBuilder, accountShiftJournalBuilder, accountShiftLiveBuilder, workboardTodayBuilder } from "@agency_hub_core/shared";

import { demoError, isDemoReply, queryNumber, queryString, type DemoHandlers, type DemoRequest } from "../core.ts";
import { demoUserByRole } from "../world.ts";
import { accountHandlers } from "./account.ts";
import { chatterLeads } from "./shell.ts";
import { builtOf } from "./workboard-rows.ts";

const HOUR_MS = 3_600_000;

const iso = (at: number) => new Date(at).toISOString();
const journalAsked = (request: DemoRequest) => {
  const until = queryString(request, "until");
  return { days: queryNumber(request, "days", 7), ...(until === undefined ? {} : { until }) };
};

/** `accountShifts`: the journal with the statistics' comparisons beside it. */
function accountShifts(request: DemoRequest): KernelOperationResponse<"accountShifts"> {
  const { weeklyGuide: _guide, stats, ...journal } = builtOf(accountShiftJournalBuilder, request, journalAsked(request))!;
  const { days, until } = journalAsked(request);
  const own = accountHandlers.accountChatterStats!({ ...request, query: { days: String(days), ...(until ? { until } : {}) } });
  if (isDemoReply(own)) throw new Error("demo: accountChatterStats refused the window");
  return { ...journal, stats: { ...stats, ppv: own.ppv, replies: own.replies } };
}

type Newcomers = KernelOperationResponse<"teamNewcomers">;

/** «Команда → Новички»: one newcomer stuck on the extension's sign-in, one in her first week with two shifts. */
function teamNewcomers(request: DemoRequest): Newcomers | ReturnType<typeof demoError> {
  const user = demoUserByRole(request.role);
  const leads = user.role === "owner" || user.role === "team_lead" || chatterLeads(request);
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
  accountShifts, teamNewcomers,
  accountShiftJournal: (request) => builtOf(accountShiftJournalBuilder, request, journalAsked(request)) ?? demoError(503, "Service Unavailable", "The demo keeps no day so far back"),
  accountCurrentShift: (request) => builtOf(accountCurrentShiftBuilder, request, {})!,
  accountShiftLive: (request) => builtOf(accountShiftLiveBuilder, request, {})!,
  workboardToday: (request) => builtOf(workboardTodayBuilder, request, {}),
  // The demo has one personal home per role.
  workboardPreviewChatters: () => {
    const { id, name, username, pages } = demoUserByRole("chatter");
    return { chatters: [{ id, name, username, pages: [...pages] }] };
  },
};
