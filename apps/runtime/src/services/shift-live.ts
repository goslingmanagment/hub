import {
  MASS_SEND_MIN_CHATS,
  SHIFT_LIVE_FAN_ONLINE_MINUTES,
  SHIFT_REVIEW_BROADCAST_OWN_WORDS,
  SHIFT_REVIEW_DELETED_UNSEEN_SECONDS,
  SHIFT_REVIEW_WAIT_HORIZON_HOURS,
  shiftLivePace,
  shiftLivePaid,
  shiftLivePpv,
  shiftLiveStaleBySends,
  shiftLiveUrgentFirst,
  shiftLiveWaiting,
  shiftLiveWaitingCounts,
  shiftLiveWaitingNamed,
  shiftReviewCounts,
  shiftReviewWaits,
  shiftRowKey,
  shiftThresholdLeft,
  type AccountShiftLiveResponse,
  type LiveShift,
  type ShiftLivePaidChat,
  type ShiftLivePaidItem,
  type ShiftLivePpvChat,
  type ShiftLiveWaitingChat,
} from "@agency_hub_core/contracts";
import {
  listBrowserIntakeStops,
  listFanPresence,
  listLiveChatFans,
  listShiftLivePages,
  listShiftPaidEvents,
  listShiftReviewMessages,
  listShiftReviewSends,
  type ShiftLivePageRow,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { isNarrowPrincipal, requireSessionUser, type AuthPrincipal } from "./auth.ts";
import { shiftJobsOf, type ShiftJob } from "./chatter-numbers.ts";
import { collectionStopsOf } from "./collection-stops.ts";
import { loginsOfPersonOf } from "./person-logins.ts";
import { RECENT_WORK_HOURS, readRecentPeopleWork, type WorkRealm } from "./recent-work.ts";
import { pendingSendsByChat, shiftChatsOf, shiftPageLabels, shiftRuleDataOf, workedWindowsOf } from "./shift-review.ts";
import { teamPagesFor } from "./teams.ts";

/**
 * Workboard's five live numbers of the person's own shift going on (`accountShiftLive`, contracts routes-shift-live.ts):
 * who waits for them now, polled each minute while a shift goes on.
 *
 * - The shift is the shared recent read's (`readRecentPeopleWork`: one read per realm each RECENT_WORK_TTL_MS, never a
 *   read of the person's own): a shift going on of any login of the session's person (person-logins.ts; a login of
 *   nobody alone), in the session's realm. Nothing is kept per person: the answer goes out `private, no-store`.
 * - Its pages are the review's (`shiftJobsOf`: the pages whose every fan it answers for, the handovers, the colleagues),
 *   cut to the pages the session reaches (`teamPagesFor`). A stand-in page (0435) reads no chat at all: no fan of a
 *   real account reaches the test realm through it, and no link to one.
 * - The reads are the review's of a shift (`listShiftReviewMessages` with the socket's fan messages not archived yet,
 *   `listShiftReviewSends`) and the fans' payments of the shift (`listShiftPaidEvents`: no amount, no seller), counted by
 *   the contracts' rules (shift-live-rules.ts over shift-review-rules.ts): the same chats, waits and replies as «Разбор
 *   смены» and «Смены», at this minute.
 * - A narrow session (the extension's, no password) gets the counts alone: no fan's name, presence or chat is read for
 *   it. A full one gets which fans (`items`), at most SHIFT_LIVE_ITEMS_MAX a block, the most urgent first, after the
 *   full counts.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

interface LiveChat {
  pageId: number;
  pageLabel: string;
  platform: ShiftLivePaidItem["platform"];
  conv: string;
}

export async function readAccountShiftLive(app: AppContext, principal: AuthPrincipal, now: Date = new Date()): Promise<AccountShiftLiveResponse> {
  requireSessionUser(principal);
  const serverNow = now.toISOString();
  const realm: WorkRealm = principal.sandbox?.test === true ? "test" : "live";
  const [me, people] = await Promise.all([loginsOfPersonOf(app.db, principal.user.id), readRecentPeopleWork(app, realm, now)]);
  // The person's shifts going on: any login of theirs, of the shared read (never changed here).
  const found = me.userIds.flatMap((userId) => {
    const person = people.get(userId);
    if (person === undefined) return [];
    return person.work.filter((work) => work.kind === "shift" && work.ongoing).map((shift) => ({ userId, username: person.username, shift }));
  });
  if (found.length === 0) return { serverNow, shifts: [] };

  const around = { from: new Date(now.getTime() - RECENT_WORK_HOURS * HOUR_MS), to: now };
  const [{ jobs, openings }, reach] = await Promise.all([
    shiftJobsOf(app, { found, everyone: people, realm, around, now }),
    teamPagesFor(app, principal),
  ]);
  const pageFacts = new Map((await listShiftLivePages(app.db, [...new Set(jobs.flatMap((job) => job.pages.map((page) => page.id)))]))
    .map((page) => [page.id, page]));
  const context: LiveContext = {
    narrow: isNarrowPrincipal(principal),
    reach: reach === undefined ? null : new Set(reach),
    pageFacts,
    now,
  };
  const shifts: LiveShift[] = [];
  // One shift after another: usually there is one.
  for (const job of [...jobs].sort((a, b) => a.shift.startedAt - b.shift.startedAt || a.userId - b.userId)) {
    shifts.push(await liveShiftOf(app, job, openings, context));
  }
  return { serverNow, shifts };
}

interface LiveContext {
  narrow: boolean;
  /** The pages the session reaches; null — every page (a live owner). */
  reach: ReadonlySet<number> | null;
  pageFacts: ReadonlyMap<number, ShiftLivePageRow>;
  now: Date;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** A shift's blocks with nothing in them (no page to read): a full session's with no fan, a narrow one's without the lists. */
function emptyBlocks(narrow: boolean): Pick<LiveShift, "ppv" | "paid" | "waiting" | "pace" | "stalePages"> {
  const none = narrow ? {} : { items: [] };
  return {
    ppv: { count: 0, chats: 0, oldestSeconds: 0, fanActive: 0, twoInRowChats: 0, ...none },
    paid: { count: 0, oldestSeconds: 0, ...none },
    waiting: { over: 0, oldestSeconds: 0, cameBack: 0, ...none },
    pace: { hourMedianSeconds: null, hourReplies: 0, shiftMedianSeconds: null, shiftReplies: 0 },
    stalePages: [],
  };
}

async function liveShiftOf(app: Pick<AppContext, "db">, job: ShiftJob, openings: readonly string[], context: LiveContext): Promise<LiveShift> {
  const { now } = context;
  const start = job.shift.startedAt;
  const end = now.getTime();
  const head = {
    key: shiftRowKey({ userId: job.userId, startedAt: iso(start) }),
    startedAt: iso(start),
    pages: shiftPageLabels(job.shift),
    threshold: shiftThresholdLeft(job.shift.ifClosedNow),
  };
  // The pages read: the session reaches them, and none is a stand-in (it reads no chat of a real account).
  const readable = job.pages.flatMap((page) => {
    const fact = context.pageFacts.get(page.id);
    return fact === undefined || fact.standIn || (context.reach !== null && !context.reach.has(page.id)) ? [] : [fact];
  });
  if (readable.length === 0) return { ...head, ...emptyBlocks(context.narrow) };

  const pageIds = readable.map((page) => page.id);
  const readableIds = new Set(pageIds);
  const pageOf = new Map(readable.map((page) => [page.id, page]));
  const labelOf = new Map(readable.map((page) => [page.id, page.label]));
  const allFans = job.allFansPageIds.filter((id) => readableIds.has(id));
  const watches = job.pageWatches.filter((watch) => readableIds.has(watch.pageId));
  const from = new Date(start);
  const to = new Date(end + 1);

  const chatsByKey = new Map<string, LiveChat>();
  const keyOf = (pageId: number, conv: string): string => {
    const page = pageOf.get(pageId)!;
    const key = `${page.label}:${conv}`;
    if (!chatsByKey.has(key)) chatsByKey.set(key, { pageId, pageLabel: page.label, platform: page.platform as LiveChat["platform"], conv });
    return key;
  };

  // The fans' payments of the shift on its pages: every message purchase is M1's insurance, read before M2's filters.
  const payments = await listShiftPaidEvents(app.db, { pageIds, from, to });
  const purchases = payments.filter((one) => one.kind === "ppv").map((one) => ({ chat: keyOf(one.pageId, one.conv), at: one.occurredAt.getTime() }));
  // M2 is of the pages whose every fan the shift answers for, while it holds them (a handover ends it there).
  const watchOf = new Map(watches.map((watch) => [watch.pageId, watch]));
  const allFansIds = new Set(allFans);
  const paidOfShift = payments.filter((one) => {
    if (!allFansIds.has(one.pageId)) return false;
    const watch = watchOf.get(one.pageId);
    const at = one.occurredAt.getTime();
    return watch === undefined ? at >= start : at >= watch.from && (!watch.handedOver || at < watch.to);
  });
  const extraChats = [...new Map(paidOfShift.map((one) => [`${one.pageId}:${one.conv}`, { pageId: one.pageId, conv: one.conv }])).values()];

  const workedWindows = workedWindowsOf(watches, allFans, end);
  const [rows, sends] = await Promise.all([
    listShiftReviewMessages(app.db, {
      userId: job.userId, pageIds, workedPageIds: allFans, workedWindows, from, to,
      horizonHours: SHIFT_REVIEW_WAIT_HORIZON_HOURS, burstMinChats: MASS_SEND_MIN_CHATS,
      deletedUnseenSeconds: SHIFT_REVIEW_DELETED_UNSEEN_SECONDS, broadcastOwnWords: SHIFT_REVIEW_BROADCAST_OWN_WORDS, texts: "mine",
      liveIncoming: true, extraChats,
    }),
    listShiftReviewSends(app.db, { userId: job.userId, pageIds, from, to }),
  ]);
  const chats = shiftChatsOf({ rows, sends, userId: job.userId, username: job.username, openings, start, end });
  for (const chat of chats) keyOf(chat.pageId, chat.conv);
  const data = shiftRuleDataOf(chats, labelOf, start, end, { pageWatches: watches, colleagueSpans: job.colleagueSpans });
  const waits = shiftReviewWaits(data);
  const counts = shiftReviewCounts(data, waits);

  // M1: the PPVs without a follow-up, a purchase taking its PPV as bought at once.
  const ppvChats = shiftLivePpv(data, { from: start, until: end, purchases });
  // M2: an answer is any personal page message, or the chatter's confirmed send the archive and the socket lack yet.
  const answers = new Map<string, number[]>();
  const answered = (pageId: number, conv: string, at: number) => {
    if (!pageOf.has(pageId)) return;
    const key = keyOf(pageId, conv);
    answers.set(key, [...(answers.get(key) ?? []), at]);
  };
  for (const chat of chats) {
    for (const message of chat.messages) if (message.sent && message.personal) answered(chat.pageId, chat.conv, message.at.getTime());
  }
  for (const pending of pendingSendsByChat(sends, job.userId, job.username).values()) {
    for (const message of pending) answered(message.pageId, message.conv, message.at.getTime());
  }
  const paidChats = shiftLivePaid(paidOfShift.map((one) => ({
    chat: keyOf(one.pageId, one.conv), kind: one.kind, at: one.occurredAt.getTime(), knownAt: one.knownAt.getTime(),
  })), answers, end);
  // M3, M5.
  const waiting = shiftLiveWaiting(waits, end);
  const pace = shiftLivePace(counts.replies, end);
  const stalePages = await stalePagesOf(app, { readable, sends, labelOf, now });

  const blocks = { pace, stalePages };
  if (context.narrow) {
    return {
      ...head,
      ppv: ppvBlock(ppvChats, (chat) => chat.fanWrote),
      paid: paidBlock(paidChats),
      waiting: shiftLiveWaitingCounts(waiting),
      ...blocks,
    };
  }

  // A full session: which fans. Presence for M1's chats alone, the names of the chats named alone.
  const chatOf = (key: string) => chatsByKey.get(key)!;
  const online = await listFanPresence(app.db, {
    chats: ppvChats.map((one) => ({ pageId: chatOf(one.chat).pageId, conv: chatOf(one.chat).conv })),
    since: new Date(end - SHIFT_LIVE_FAN_ONLINE_MINUTES * MINUTE_MS),
  });
  const isOnline = (key: string) => online.has(`${chatOf(key).pageId}:${chatOf(key).conv}`);
  const ppvNamed = shiftLiveUrgentFirst(ppvChats, (one) => one.oldestSeconds, (one) => one.fanWrote || isOnline(one.chat));
  const paidNamed = shiftLiveUrgentFirst(paidChats, (one) => one.waitingSeconds);
  const waitingNamed = shiftLiveUrgentFirst(shiftLiveWaitingNamed(waiting), (one) => one.waitingSeconds, (one) => one.cameBack);
  const named = [...new Set([...ppvNamed, ...paidNamed, ...waitingNamed].map((one) => one.chat))].map(chatOf);
  const names = await listLiveChatFans(app.db, named.map((chat) => ({ pageId: chat.pageId, conv: chat.conv })));
  const chatItem = (key: string) => {
    const chat = chatOf(key);
    return { pageLabel: chat.pageLabel, platform: chat.platform, conversationRef: chat.conv, fanName: names.get(`${chat.pageId}:${chat.conv}`) ?? null };
  };
  return {
    ...head,
    ppv: {
      ...ppvBlock(ppvChats, (chat) => chat.fanWrote || isOnline(chat.chat)),
      items: ppvNamed.map((one) => ({
        ...chatItem(one.chat), ppvs: one.ppvs, oldestSeconds: one.oldestSeconds, fanWrote: one.fanWrote,
        fanOnline: isOnline(one.chat) ? true : null, twoInRow: one.twoInRow,
      })),
    },
    paid: { ...paidBlock(paidChats), items: paidNamed.map((one) => ({ ...chatItem(one.chat), kind: one.kind, waitingSeconds: one.waitingSeconds })) },
    waiting: {
      ...shiftLiveWaitingCounts(waiting),
      items: waitingNamed.map((one: ShiftLiveWaitingChat) => ({ ...chatItem(one.chat), waitingSeconds: one.waitingSeconds, cameBack: one.cameBack })),
    },
    ...blocks,
  };
}

function ppvBlock(chats: readonly ShiftLivePpvChat[], active: (chat: ShiftLivePpvChat) => boolean): Omit<LiveShift["ppv"], "items"> {
  return {
    count: chats.reduce((sum, chat) => sum + chat.ppvs, 0),
    chats: chats.length,
    oldestSeconds: chats.reduce((oldest, chat) => Math.max(oldest, chat.oldestSeconds), 0),
    fanActive: chats.filter(active).length,
    twoInRowChats: chats.filter((chat) => chat.twoInRow).length,
  };
}

function paidBlock(chats: readonly ShiftLivePaidChat[]): Omit<LiveShift["paid"], "items"> {
  return { count: chats.length, oldestSeconds: chats.reduce((oldest, chat) => Math.max(oldest, chat.waitingSeconds), 0) };
}

/**
 * The pages whose events reach Hub late now, the longest lag first: a Fansly page whose browser stopped
 * (`collectionStopsOf`) or whose event intake is halted or lost (`listBrowserIntakeStops`); an OnlyFans page by the
 * chatter's own sends the archive still lacks (`shiftLiveStaleBySends`, no read of its own). A quiet page is never late.
 */
async function stalePagesOf(
  app: Pick<AppContext, "db">,
  input: { readable: readonly ShiftLivePageRow[]; sends: Awaited<ReturnType<typeof listShiftReviewSends>>; labelOf: ReadonlyMap<number, string>; now: Date },
): Promise<LiveShift["stalePages"]> {
  const fansly = input.readable.filter((page) => page.platform === "fansly").map((page) => page.id);
  const [stops, intake] = await Promise.all([
    collectionStopsOf(app.db, fansly, input.now, input.now),
    listBrowserIntakeStops(app.db, fansly),
  ]);
  const since = new Map<string, number>();
  const late = (pageLabel: string, at: number) => since.set(pageLabel, Math.min(since.get(pageLabel) ?? at, at));
  for (const stop of stops) late(stop.pageLabel, Date.parse(stop.since));
  for (const row of intake) late(row.pageLabel, row.since.getTime());
  const onlyfans = new Set(input.readable.filter((page) => page.platform === "onlyfans").map((page) => page.id));
  const bySends = shiftLiveStaleBySends(input.sends.filter((send) => onlyfans.has(send.pageId)).map((send) => ({
    page: input.labelOf.get(send.pageId) ?? String(send.pageId), at: send.observedAt.getTime(), inArchive: send.inArchive,
  })), input.now.getTime());
  for (const [pageLabel, at] of bySends) late(pageLabel, at);
  return [...since]
    .map(([pageLabel, at]) => ({ pageLabel, lagMinutes: Math.max(0, Math.floor((input.now.getTime() - at) / MINUTE_MS)) }))
    .sort((a, b) => b.lagMinutes - a.lagMinutes || a.pageLabel.localeCompare(b.pageLabel));
}
