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
  listUnseenPageSends,
  listUserPageAssignmentsForUsers,
  type ShiftLivePageRow,
  type ShiftPaidEventRow,
  type ShiftReviewSendRow,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { isNarrowPrincipal, requireSessionUser, type AuthPrincipal, type HumanAuthPrincipal } from "./auth.ts";
import { LIVE_NUMBERS_KEEP, liveShiftKeyOf, shiftJobsOf, type ShiftJob } from "./chatter-numbers.ts";
import { collectionStopsOf } from "./collection-stops.ts";
import { loginsOfPersonOf } from "./person-logins.ts";
import { remembered } from "./read-memo.ts";
import { RECENT_WORK_HOURS, readRecentPeopleWork, type WorkRealm } from "./recent-work.ts";
import { pendingSendsByChat, shiftChatsOf, shiftPageLabels, shiftRuleDataOf, workedWindowsOf, type PageWatch } from "./shift-review.ts";
import { ledPagesFor, teamFactsFor, teamPagesFor } from "./teams.ts";

/**
 * Workboard's five live numbers of the person's own shift going on (`accountShiftLive`, contracts routes-shift-live.ts):
 * who waits for them now, polled each minute while a shift goes on.
 *
 * - The shift is the shared recent read's (`readRecentPeopleWork`: one read per realm each RECENT_WORK_TTL_MS, never a
 *   read of the person's own): a shift going on of any login of the session's person (person-logins.ts; a login of
 *   nobody alone), in the session's realm. The answer goes out `private, no-store`; the api remembers
 *   its blocks for a few seconds, under the viewer's own name (`liveShiftOf`).
 * - Its pages are the review's (`shiftJobsOf`: the pages whose every fan it answers for, the handovers, the colleagues),
 *   cut to the pages whose fans the person may see now (`livePagesOf`: as `readAccountChatterStats`, a page taken from
 *   their login names no fan, whatever else of its model they hold). A stand-in page (0435) reads no chat at all: no fan
 *   of a real account reaches the test realm through it, and no link to one.
 * - A page the shift already handed over (`PageWatch.handedOver`) is the colleague's now: no PPV, payment or late data of
 *   it waits for this person, as no wait of it does.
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
    livePagesOf(app, principal, me.userIds),
  ]);
  const pageFacts = new Map((await listShiftLivePages(app.db, [...new Set(jobs.flatMap((job) => job.pages.map((page) => page.id)))]))
    .map((page) => [page.id, page]));
  const context: LiveContext = {
    viewer: principal.user.id,
    realm,
    narrow: isNarrowPrincipal(principal),
    reach,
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

/**
 * The pages whose chats the person's live block reads: the owner's full session every page of the realm (the team reads'
 * cut, `teamPagesFor`; null — every page); anyone else only the pages a login of theirs holds now and the pages of the
 * teams they lead, of their realm. Never a model's other pages by the team alone: a page taken from a login names no fan
 * of it (`readAccountChatterStats`), though its model's other page is still theirs.
 */
async function livePagesOf(app: Pick<AppContext, "db">, principal: HumanAuthPrincipal, userIds: readonly number[]): Promise<ReadonlySet<number> | null> {
  if (principal.user.role === "owner" && !isNarrowPrincipal(principal)) {
    const scope = await teamPagesFor(app, principal);
    return scope === undefined ? null : new Set(scope);
  }
  const [facts, led] = await Promise.all([
    teamFactsFor(app, principal),
    ledPagesFor(app, principal),
  ]);
  // Only active logins of the person hold current page access: a disabled login keeps its old assignment rows in DB.
  const active = new Set(facts.logins.map((login) => login.userId));
  const others = userIds.filter((userId) => userId !== principal.user.id && active.has(userId));
  const held = others.length === 0 ? [] : await listUserPageAssignmentsForUsers(app.db, others);
  const test = principal.sandbox?.test === true;
  const realm = new Set(facts.pages.filter((page) => page.test === test).map((page) => page.pageId));
  return new Set([...principal.assignedPageIds, ...held.map((row) => row.pageId), ...led].filter((pageId) => realm.has(pageId)));
}

interface LiveContext {
  viewer: number;
  realm: WorkRealm;
  narrow: boolean;
  /** The pages whose chats the person's block reads (`livePagesOf`); null — every page (a live owner). */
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

type LiveBlocks = Omit<LiveShift, "key" | "startedAt" | "pages" | "threshold">;

/**
 * One shift going on: its own line as it is now, its blocks through the api's memory for a few seconds — named by the
 * viewer, their session's kind and the pages it reads, so no other session is given them.
 */
async function liveShiftOf(app: Pick<AppContext, "db">, job: ShiftJob, openings: readonly string[], context: LiveContext): Promise<LiveShift> {
  const start = job.shift.startedAt;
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
  const pagesKey = readable.map((page) => page.id).sort((a, b) => a - b).join(",");
  const key = `shiftLive|${context.viewer}|${context.narrow ? "narrow" : "full"}|pages=${pagesKey}|${liveShiftKeyOf(context.realm, job, openings)}`;
  return { ...head, ...await remembered(app, key, LIVE_NUMBERS_KEEP, () => liveBlocksOf(app, job, openings, { narrow: context.narrow, now: context.now, readable })) };
}

async function liveBlocksOf(
  app: Pick<AppContext, "db">, job: ShiftJob, openings: readonly string[],
  context: { narrow: boolean; now: Date; /** The shift's pages the session reads. */ readable: readonly ShiftLivePageRow[] },
): Promise<LiveBlocks> {
  const { now, readable } = context;
  const start = job.shift.startedAt;
  const end = now.getTime();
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

  // A page handed over already is the colleague's now: M1, M2 and its late data are none of this person's (M3 cuts its
  // waits by the handover itself).
  const handedOver = handedOverPagesOf(watches, end);

  // The fans' payments of the shift on its pages: every message purchase is M1's insurance, read before M2's filters.
  const payments = await listShiftPaidEvents(app.db, { pageIds, from, to });
  const purchases = new Map<string, Array<{ at: number; messageRef: string | null }>>();
  for (const one of payments) {
    if (one.kind !== "ppv") continue;
    const key = keyOf(one.pageId, one.conv);
    purchases.set(key, [...(purchases.get(key) ?? []), { at: one.occurredAt.getTime(), messageRef: one.messageRef }]);
  }
  // Load messages for every paid chat on active (not handed over) pages — including shared pages where the chatter's
  // own send may still be unarchived while a colleague's reply is already in the archive.
  const paidShift = { start, watches, allFans: new Set(allFans), handedOver };
  const extraChats = [...new Map(
    payments
      .filter((one) => !handedOver.has(one.pageId))
      .map((one) => [`${one.pageId}:${one.conv}`, { pageId: one.pageId, conv: one.conv }]),
  ).values()];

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
  // Extra paid chats on shared pages are loaded only so M2 sees archived colleague replies before the chatter's own
  // send hits the archive; M1/M3/M5 keep the review's exact chat selection (allFans pages, or chats the chatter sent
  // into in this shift).
  const sendRefs = new Set(sends.map((send) => `${send.pageId}:${send.ref}`));
  const reviewChats = chats.filter((chat) => paidShift.allFans.has(chat.pageId)
    || chat.messages.some((message) => message.by === "me" && sendRefs.has(`${message.pageId}:${message.ref}`)));
  const data = shiftRuleDataOf(reviewChats, labelOf, start, end, { pageWatches: watches, colleagueSpans: job.colleagueSpans });
  const waits = shiftReviewWaits(data);
  const counts = shiftReviewCounts(data, waits);

  // M1: the PPVs without a follow-up, a purchase taking one PPV as bought at once; a page handed over is not weighed.
  const ppvChats = shiftLivePpv(data, { from: start, until: end, purchases });
  // M2 of a page shared with colleagues too: the payments in the chats the person wrote in this shift.
  const wroteIn = new Set<string>(pendingSendsByChat(sends, job.userId, job.username).keys());
  for (const chat of chats) {
    if (chat.messages.some((message) => message.by === "me" && message.at.getTime() >= start)) wroteIn.add(`${chat.pageId}:${chat.conv}`);
  }
  const paidOfShift = livePaidOf(payments, { ...paidShift, wroteIn });
  // An answer is any personal page message, or anyone's confirmed send on the page the archive and the socket lack yet
  // (a colleague's fast word before OnlyFans' import too).
  const answers = new Map<string, number[]>();
  const answered = (pageId: number, conv: string, at: number) => {
    if (!pageOf.has(pageId)) return;
    const key = keyOf(pageId, conv);
    answers.set(key, [...(answers.get(key) ?? []), at]);
  };
  for (const chat of chats) {
    for (const message of chat.messages) if (message.sent && message.personal && !message.hi) answered(chat.pageId, chat.conv, message.at.getTime());
  }
  const unseen = paidOfShift.length === 0 ? [] : await listUnseenPageSends(app.db, { pageIds: [...new Set(paidOfShift.map((one) => one.pageId))], from, to });
  for (const send of unseen) answered(send.pageId, send.conv, send.observedAt.getTime());
  const paidChats = shiftLivePaid(paidOfShift.map((one) => ({
    chat: keyOf(one.pageId, one.conv), kind: one.kind, at: one.occurredAt.getTime(), knownAt: one.knownAt.getTime(),
  })), answers, end);
  // M3, M5.
  const waiting = shiftLiveWaiting(waits, end);
  const pace = shiftLivePace(counts.replies, end);
  const stalePages = await stalePagesOf(app, { pages: readable, handedOver, sends, labelOf, now });

  const blocks = { pace, stalePages };
  if (context.narrow) {
    return {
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

/** The pages a going shift already handed over by `end`: a colleague holds them now (`PageWatch`). Pure. */
export function handedOverPagesOf(watches: ReadonlyArray<Pick<PageWatch, "pageId" | "to" | "handedOver">>, end: number): Set<number> {
  return new Set(watches.filter((watch) => watch.handedOver || watch.to < end).map((watch) => watch.pageId));
}

/**
 * M2's payments of a going shift: none on a page it handed over (`handedOver`), none before it held the page; on a page
 * whose every fan it answers for (`allFans`), every one; on a page it shares with colleagues, the ones in the chats the
 * person wrote in this shift (`wroteIn`, by `<page id>:<conversation ref>`). Pure.
 */
export function livePaidOf<T extends Pick<ShiftPaidEventRow, "pageId" | "conv" | "occurredAt">>(
  payments: readonly T[],
  shift: {
    start: number;
    watches: ReadonlyArray<Pick<PageWatch, "pageId" | "from">>;
    allFans: ReadonlySet<number>;
    handedOver: ReadonlySet<number>;
    wroteIn: ReadonlySet<string>;
  },
): T[] {
  const heldFrom = new Map(shift.watches.map((watch) => [watch.pageId, watch.from]));
  return payments.filter((one) => !shift.handedOver.has(one.pageId)
    && one.occurredAt.getTime() >= (heldFrom.get(one.pageId) ?? shift.start)
    && (shift.allFans.has(one.pageId) || shift.wroteIn.has(`${one.pageId}:${one.conv}`)));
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
 * chatter's own sends the archive still lacks (`shiftLiveStaleBySends`, no read of its own). A quiet page is never late,
 * and a page the shift handed over is the colleague's to watch now.
 */
export async function stalePagesOf(
  app: Pick<AppContext, "db">,
  input: {
    pages: readonly ShiftLivePageRow[];
    handedOver: ReadonlySet<number>;
    sends: ReadonlyArray<Pick<ShiftReviewSendRow, "pageId" | "observedAt" | "inArchive">>;
    labelOf: ReadonlyMap<number, string>;
    now: Date;
  },
): Promise<LiveShift["stalePages"]> {
  const held = input.pages.filter((page) => !input.handedOver.has(page.id));
  const fansly = held.filter((page) => page.platform === "fansly").map((page) => page.id);
  const [stops, intake] = await Promise.all([
    collectionStopsOf(app.db, fansly, input.now, input.now),
    listBrowserIntakeStops(app.db, fansly),
  ]);
  const since = new Map<string, number>();
  const late = (pageLabel: string, at: number) => since.set(pageLabel, Math.min(since.get(pageLabel) ?? at, at));
  for (const stop of stops) late(stop.pageLabel, Date.parse(stop.since));
  for (const row of intake) late(row.pageLabel, row.since.getTime());
  const onlyfans = new Set(held.filter((page) => page.platform === "onlyfans").map((page) => page.id));
  const bySends = shiftLiveStaleBySends(input.sends.filter((send) => onlyfans.has(send.pageId)).map((send) => ({
    page: input.labelOf.get(send.pageId) ?? String(send.pageId), at: send.observedAt.getTime(), inArchive: send.inArchive,
  })), input.now.getTime());
  for (const [pageLabel, at] of bySends) late(pageLabel, at);
  return [...since]
    .map(([pageLabel, at]) => ({ pageLabel, lagMinutes: Math.max(0, Math.floor((input.now.getTime() - at) / MINUTE_MS)) }))
    .sort((a, b) => b.lagMinutes - a.lagMinutes || a.pageLabel.localeCompare(b.pageLabel));
}
