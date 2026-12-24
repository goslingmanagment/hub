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
import { accountCurrentShiftBuilder, accountShiftJournalBuilder, accountShiftLiveBuilder, teamNewcomersBuilder, workboardTodayBuilder } from "@agency_hub_core/shared";

import { demoError, isDemoReply, queryNumber, queryString, type DemoHandlers, type DemoRequest } from "../core.ts";
import { demoUserByRole } from "../world.ts";
import { accountHandlers } from "./account.ts";
import { builtOf } from "./workboard-rows.ts";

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
  accountShifts,
  teamNewcomers: (request) => builtOf(teamNewcomersBuilder, request, {}) ?? demoError(403, "Forbidden", "«Новички» are the team lead's"),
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
