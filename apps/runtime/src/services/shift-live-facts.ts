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
  shiftLiveWaiting,
  shiftReviewCounts,
  shiftReviewWaits,
} from "@agency_hub_core/contracts";
import {
  listFanPresence,
  listLiveChatFans,
  listPageStops,
  listShiftPaidEvents,
  listShiftReviewMessages,
  listShiftReviewSends,
  listUnseenPageSends,
  type Database,
  type PageStopRow,
  type ShiftLivePageRow,
  type ShiftPaidEventRow,
  type ShiftReviewSendRow,
  type TeamFacts,
} from "@agency_hub_core/db";
import { nameableWaits, type WbShiftLiveChat, type WbShiftLiveDoc } from "@agency_hub_core/shared";

import { browserStopOf } from "./collection-stops.ts";
import type { ShiftJob } from "./shift-count.ts";
import { pendingSendsByChat, shiftChatsOf, shiftRuleDataOf, workedWindowsOf, type PageWatch } from "./shift-review-facts.ts";
import { pagesOfModels, teamsOfPerson } from "./team-rules.ts";
import { together } from "./together.ts";

/**
 * Who waits for a person in their shift going on, found the one way for «Моя смена» (shift-live.ts) and for Workboard's
 * rows of kind `shiftLive`. It reads the database it is given and keeps nothing.
 *
 * The reads are the review's of a shift (`listShiftReviewMessages` with the socket's fan messages not archived yet,
 * `listShiftReviewSends`) and the fans' payments of the shift (`listShiftPaidEvents`: no amount, no seller), counted by the
 * contracts' rules (shift-live-rules.ts over shift-review-rules.ts): the same chats, waits and replies as «Разбор смены»
 * and «Смены». A page the shift already handed over (`PageWatch.handedOver`) is the colleague's now: no PPV, payment or
 * late data of it waits for this person, as no wait of it does.
 */

const MINUTE_MS = 60_000;

/**
 * The pages whose fans a person may see now: what their living logins hold and the pages of the teams they lead. Never a
 * model's other pages by the team alone: a page taken from a login names no fan of it, though its model's other page is
 * still theirs. A closed login keeps its assignment rows, and they open nothing. `personId` null — a login of nobody: what
 * it holds itself. Pure.
 */
export function livePagesOf(facts: TeamFacts, personId: number | null, held: ReadonlyArray<{ userId: number; pageId: number }>): Set<number> {
  const living = new Set(facts.logins.filter((login) => login.personId === personId).map((login) => login.userId));
  return new Set([
    ...held.filter((row) => personId === null || living.has(row.userId)).map((row) => row.pageId),
    ...pagesOfModels(facts, teamsOfPerson(facts, personId).lead),
  ]);
}

const NOTHING: WbShiftLiveDoc = {
  ppvs: [], paid: [], waits: [], pace: { hourMedianSeconds: null, hourReplies: 0, shiftMedianSeconds: null, shiftReplies: 0 }, late: [], chats: {},
};

/** What waits in one shift going on at `now`, on the pages of it its person may see (`readable`). */
export async function readShiftLiveFacts(
  db: Database, job: ShiftJob, openings: readonly string[], { now, readable }: { now: Date; readable: readonly ShiftLivePageRow[] },
): Promise<WbShiftLiveDoc> {
  if (readable.length === 0) return NOTHING;
  const start = job.shift.startedAt;
  const end = now.getTime();
  const pageIds = readable.map((page) => page.id);
  const pageOf = new Map(readable.map((page) => [page.id, page]));
  const labelOf = new Map(readable.map((page) => [page.id, page.label]));
  const allFans = job.allFansPageIds.filter((id) => pageOf.has(id));
  const watches = job.pageWatches.filter((watch) => pageOf.has(watch.pageId));
  const from = new Date(start);
  const to = new Date(end + 1);

  const chatsByKey = new Map<string, { pageId: number; conv: string }>();
  const keyOf = (pageId: number, conv: string): string => {
    const key = `${labelOf.get(pageId)!}:${conv}`;
    if (!chatsByKey.has(key)) chatsByKey.set(key, { pageId, conv });
    return key;
  };

  // A page handed over already is the colleague's now: M1, M2 and its late data are none of this person's (M3 cuts its
  // waits by the handover itself).
  const handedOver = handedOverPagesOf(watches, end);

  // The fans' payments of the shift on its pages: every message purchase is M1's insurance, read before M2's filters.
  const payments = await listShiftPaidEvents(db, { pageIds, from, to });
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

  const [rows, sends] = await together(db, [
    () => listShiftReviewMessages(db, {
      userId: job.userId, pageIds, workedPageIds: allFans, workedWindows: workedWindowsOf(watches, allFans, end), from, to,
      horizonHours: SHIFT_REVIEW_WAIT_HORIZON_HOURS, burstMinChats: MASS_SEND_MIN_CHATS,
      deletedUnseenSeconds: SHIFT_REVIEW_DELETED_UNSEEN_SECONDS, broadcastOwnWords: SHIFT_REVIEW_BROADCAST_OWN_WORDS, texts: "mine",
      liveIncoming: true, extraChats,
    }),
    () => listShiftReviewSends(db, { userId: job.userId, pageIds, from, to }),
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

  // M1: the PPVs without a follow-up, a purchase taking one PPV as bought at once; a page handed over is not weighed.
  const ppvs = shiftLivePpv(data, { from: start, until: end, purchases });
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
  const unseen = paidOfShift.length === 0 ? [] : await listUnseenPageSends(db, { pageIds: [...new Set(paidOfShift.map((one) => one.pageId))], from, to });
  for (const send of unseen) answered(send.pageId, send.conv, send.observedAt.getTime());
  const paid = shiftLivePaid(paidOfShift.map((one) => ({
    chat: keyOf(one.pageId, one.conv), kind: one.kind, at: one.occurredAt.getTime(), knownAt: one.knownAt.getTime(),
  })), answers);
  // M3.
  const waiting = shiftLiveWaiting(waits, end);

  // Which fans: presence for M1's chats alone, the names of the chats a screen may name alone.
  const online = await listFanPresence(db, {
    chats: [...new Set(ppvs.map((one) => one.chat))].map((key) => chatsByKey.get(key)!),
    since: new Date(end - SHIFT_LIVE_FAN_ONLINE_MINUTES * MINUTE_MS),
  });
  const named = [...new Set([...ppvs, ...paid, ...nameableWaits(waiting)].map((one) => one.chat))].map((key) => ({ key, ...chatsByKey.get(key)! }));
  const names = await listLiveChatFans(db, named);
  return {
    ppvs,
    paid,
    waits: waiting,
    // M5.
    pace: shiftLivePace(shiftReviewCounts(data, waits).replies, end),
    late: latePagesOf({ pages: readable, handedOver, sends, stops: await listPageStops(db, pageIds), now }),
    chats: Object.fromEntries(named.map(({ key, pageId, conv }): [string, WbShiftLiveChat] => [key, {
      pageLabel: labelOf.get(pageId)!,
      platform: pageOf.get(pageId)!.platform as WbShiftLiveChat["platform"],
      conversationRef: conv,
      fanName: names.get(`${pageId}:${conv}`) ?? null,
      ...(online.has(`${pageId}:${conv}`) ? { online: true } : {}),
    }])),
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

/**
 * The pages whose events reach Hub late now, and since when: a Fansly page whose browser stopped (`browserStopOf`) or whose
 * event intake is halted or lost; an OnlyFans page by the chatter's own sends the archive still lacks
 * (`shiftLiveStaleBySends`, no read of its own). A quiet page is never late, and a page the shift handed over is the
 * colleague's to watch now. Pure.
 */
export function latePagesOf(input: {
  pages: readonly ShiftLivePageRow[];
  handedOver: ReadonlySet<number>;
  sends: ReadonlyArray<Pick<ShiftReviewSendRow, "pageId" | "observedAt" | "inArchive">>;
  stops: readonly PageStopRow[];
  now: Date;
}): WbShiftLiveDoc["late"] {
  const held = new Map(input.pages.filter((page) => !input.handedOver.has(page.id)).map((page) => [page.id, page]));
  const since = new Map<string, number>();
  const late = (pageLabel: string, at: number) => since.set(pageLabel, Math.min(since.get(pageLabel) ?? at, at));
  for (const stop of input.stops) {
    const page = held.get(stop.pageId);
    if (page?.platform !== "fansly") continue;
    for (const at of [browserStopOf(stop, input.now)?.since, stop.intakeSince]) if (at) late(page.label, at.getTime());
  }
  const bySends = shiftLiveStaleBySends(input.sends.flatMap((send) => {
    const page = held.get(send.pageId);
    return page?.platform === "onlyfans" ? [{ page: page.label, at: send.observedAt.getTime(), inArchive: send.inArchive }] : [];
  }), input.now.getTime());
  for (const [pageLabel, at] of bySends) late(pageLabel, at);
  return [...since].map(([pageLabel, at]) => ({ pageLabel, since: new Date(at).toISOString() })).sort((a, b) => a.pageLabel.localeCompare(b.pageLabel));
}
