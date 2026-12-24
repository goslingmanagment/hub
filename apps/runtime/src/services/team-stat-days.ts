import { CHATTER_SHIFT_END_IDLE_MINUTES, MASS_SEND_MIN_CHATS, PPV_PRICE_BUCKETS, REPLY_DELAY_BUCKETS } from "@agency_hub_core/contracts";
import {
  forgetTeamStatDays, listAllPageIds, listBroadcasts, listFanHours, listNewSubscribers, listPageAuthors, listPageAuthorshipDays,
  listPpvFacts, listTeamStatDayMarks, listTeamStatDays, saveTeamStatDays,
  type BroadcastRow, type Database, type PpvFactRow, type TeamStatDay, type TeamStatDayMark,
} from "@agency_hub_core/db";
import { MOSCOW_UTC_OFFSET_MS, addUtcDays, moscowDayOfMs, moscowDayStartMs } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import { analyticsDbOf, type AppContext } from "../bootstrap.ts";
import { ANALYTICS_HOLD_MS, runAnalytics } from "./analytics-budget.ts";
import { readAutomatedSentTexts, readReplyDelayCounts } from "./automated-texts.ts";
import { ensureQueueCreated, type QueueCreationClient } from "./sync-queue.ts";

/**
 * The statistics of «Продажи», «Смены» and a person's card that read whole weeks of every page's messages, counted by the day and kept
 * (0519 `team_stat_days`): a period is added up of its days, in milliseconds instead of seconds.
 *
 * - ONE COUNT. A day is what `count` gives for it, whoever asks: the worker, which keeps it, or a read that finds no day
 *   kept (a deploy that changed the shape, a worker that stands still) and counts it on the spot, in the api's turns for
 *   long reads. A day says the same whatever period it is read in; what only the period knows (whom it names twice, whose
 *   week is over by now) the readers say (team-sales.ts, team-coverage.ts, team-authorship.ts).
 * - EVERY PAGE. A day holds all pages by their id; the reader takes the pages of its caller and names them as they are
 *   called now.
 * - HOW OLD. Almost everything reaches Hub within a day, so the last days are counted anew at every pass, the week behind
 *   them four times an hour (a broadcast and a new subscriber gather purchases for seven days) and the rest once an hour.
 *   Statistics, never what a person is paid by.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** The upper bounds of REPLY_DELAY_BUCKETS, seconds, as the repository takes them. */
export const DELAY_BOUNDS = REPLY_DELAY_BUCKETS.flatMap((bucket) => (bucket.underSeconds === null ? [] : [bucket.underSeconds]));

/** Whole Moscow days as [from, to), cut at now; and every page. */
interface DaySpan { from: Date; to: Date; now: Date; pages: readonly number[] }
type PagesOfDays<Doc> = Map<string, Record<string, Doc>>;

interface TeamStat<Doc> {
  /** Its name in the table. */
  key: string;
  /** Raised when the shape of a day changes. */
  revision: number;
  /** How many days back from today are kept: the longest period a screen asks for. */
  days: number;
  count(db: Database, span: DaySpan): Promise<PagesOfDays<Doc>>;
}

/** The page's place of a day, made when first asked for. */
function placeOf<Doc>(days: PagesOfDays<Doc>, day: string, pageId: number, empty: () => Doc): Doc {
  let pages = days.get(day);
  if (pages === undefined) days.set(day, pages = {});
  return pages[pageId] ??= empty();
}

/** Replies by who wrote them and how long the fan had waited: author (null — not known), bucket of REPLY_DELAY_BUCKETS, replies, bought after. */
export type RepliesDay = Array<[userId: number | null, bucket: number, replies: number, bought: number]>;

export const REPLIES_STAT: TeamStat<RepliesDay> = {
  key: "replies",
  revision: 1,
  days: 31,
  async count(db, { from, to: end, now, pages }) {
    const days: PagesOfDays<RepliesDay> = new Map();
    const to = repliesUntil(end, now);
    if (to <= from) return days;
    for (const row of await readReplyDelayCounts(db, { from, to, pages, burstMinFans: MASS_SEND_MIN_CHATS, delayBounds: DELAY_BOUNDS })) {
      placeOf(days, row.day, row.pageId, () => [] as RepliesDay).push([row.userId, row.bucket, row.replies, row.bought]);
    }
    for (const day of days.values()) {
      for (const rows of Object.values(day)) rows.sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0) || a[1] - b[1]);
    }
    return days;
  },
};

/** A reply's day for a purchase must be over: the newest replies are left for later. */
export const repliesUntil = (end: Date, now: Date): Date => new Date(Math.min(end.getTime(), now.getTime() - DAY_MS));

/** Personal PPVs of one kind together. */
export interface PpvCount {
  /** Whose; null — no author is recorded. */
  userId: number | null;
  /** The place of the price in PPV_PRICE_BUCKETS. */
  bucket: number;
  /** The first Hub knows of in their chats. */
  firstPpv: boolean;
  sent: number;
  bought: number;
  netMills: number;
}

/** The place in PPV_PRICE_BUCKETS of a price: up to and including each bound. Pure. */
export const priceBucketOf = (priceMills: number): number =>
  PPV_PRICE_BUCKETS.findIndex((bucket) => bucket.upToMills === null || priceMills <= bucket.upToMills);

/** One PPV as a count. Pure. */
export const ppvCountOf = ({ userId, priceMills, firstPpv, bought, netMills }: Pick<PpvFactRow, "userId" | "priceMills" | "firstPpv" | "bought" | "netMills">): PpvCount =>
  ({ userId, bucket: priceBucketOf(priceMills), firstPpv, sent: 1, bought: bought ? 1 : 0, netMills: bought ? netMills : 0 });

export const PPV_STAT: TeamStat<PpvCount[]> = {
  key: "ppv",
  revision: 1,
  days: 31,
  async count(db, { from, to, pages }) {
    const days: PagesOfDays<PpvCount[]> = new Map();
    for (const row of await listPpvFacts(db, { from, to, pages, burstMinFans: MASS_SEND_MIN_CHATS })) {
      const own = placeOf(days, row.day, row.pageId, () => [] as PpvCount[]);
      const one = ppvCountOf(row);
      const known = own.find((count) => count.userId === one.userId && count.bucket === one.bucket && count.firstPpv === one.firstPpv);
      if (known === undefined) {
        own.push(one);
        continue;
      }
      known.sent += 1;
      known.bought += one.bought;
      known.netMills += one.netMills;
    }
    for (const day of days.values()) {
      for (const rows of Object.values(day)) rows.sort((a, b) => (a.userId ?? 0) - (b.userId ?? 0) || a.bucket - b.bucket || Number(a.firstPpv) - Number(b.firstPpv));
    }
    return days;
  },
};

export interface AuthorshipDay {
  /** Null — no personal message that day. */
  counts: { personal: number; authored: number; inShift: number; inShiftAuthored: number } | null;
  /** Messages with an author, by their login. */
  authors: Record<string, number>;
}

export const AUTHORSHIP_STAT: TeamStat<AuthorshipDay> = {
  key: "authorship",
  revision: 1,
  days: 7,
  async count(db, { from, to, pages }) {
    const days: PagesOfDays<AuthorshipDay> = new Map();
    const at = (day: string, pageId: number) => placeOf(days, day, pageId, () => ({ counts: null, authors: {} }));
    // An automated message without an author (a welcome) is nobody's personal message (automated-texts.ts).
    const automatedTexts = await readAutomatedSentTexts(db, { from, to, pages });
    for (const { day, pageId, personal, authored, inShift, inShiftAuthored } of await listPageAuthorshipDays(db, { from, to, pages, burstMinFans: MASS_SEND_MIN_CHATS, automatedTexts })) {
      at(day, pageId).counts = { personal, authored, inShift, inShiftAuthored };
    }
    for (const { day, pageId, userId, messages } of await listPageAuthors(db, { from, to, pages })) at(day, pageId).authors[userId] = messages;
    return days;
  },
};

export interface EmptyHoursDay {
  /** The Moscow hours in which fans wrote: with a chatter in a shift, with none, and of a page nobody has worked on in the extension. */
  worked: number[];
  empty: number[];
  unknown: number[];
  /** Who wrote in the empty ones: the chat, its fan, and the first moment (epoch ms) one of their waits was over an hour; null — none was. */
  chats: Array<[conv: string, fanId: number | null, overAt: number | null]>;
}

export const EMPTY_HOURS_STAT: TeamStat<EmptyHoursDay> = {
  key: "empty_hours",
  revision: 1,
  days: 31,
  async count(db, { from, to, pages }) {
    const days: PagesOfDays<EmptyHoursDay> = new Map();
    for (const row of await listFanHours(db, { from, to, pages, burstMinFans: MASS_SEND_MIN_CHATS, idleEndMinutes: CHATTER_SHIFT_END_IDLE_MINUTES })) {
      const own = placeOf(days, moscowDayOfMs(row.hour.getTime()), row.pageId, () => ({ worked: [], empty: [], unknown: [], chats: [] }) as EmptyHoursDay);
      (row.empty === null ? own.unknown : row.empty ? own.empty : own.worked).push(new Date(row.hour.getTime() + MOSCOW_UTC_OFFSET_MS).getUTCHours());
      for (const { conv, fanId, overAt } of row.chats) {
        const known = own.chats.find((chat) => chat[0] === conv);
        if (known === undefined) own.chats.push([conv, fanId, overAt]);
        else known[2] = earlier(known[2], overAt);
      }
    }
    return days;
  },
};

/** The earlier of two moments; null is never. Pure. */
export const earlier = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.min(a, b));

export interface GreetingsDay {
  subscribers: Array<{ at: number; auto: boolean; greeted: number | null; replied: boolean; bought: boolean }>;
  broadcasts: Array<Omit<BroadcastRow, "pageId" | "pageLabel" | "platform" | "sentAt"> & { sentAt: string }>;
}

export const GREETINGS_STAT: TeamStat<GreetingsDay> = {
  key: "greetings",
  revision: 1,
  days: 31,
  async count(db, { from, to, pages }) {
    const days: PagesOfDays<GreetingsDay> = new Map();
    const at = (moment: Date, pageId: number) => placeOf(days, moscowDayOfMs(moment.getTime()), pageId, () => ({ subscribers: [], broadcasts: [] }) as GreetingsDay);
    const window = { from, to, pages, burstMinFans: MASS_SEND_MIN_CHATS };
    for (const row of await listNewSubscribers(db, window)) {
      at(row.subscribedAt, row.pageId).subscribers.push({
        at: row.subscribedAt.getTime(), auto: row.autoWelcomed, greeted: row.greetedAfterSeconds, replied: row.replied, bought: row.bought,
      });
    }
    for (const { pageId, pageLabel: _label, platform: _platform, sentAt, ...cast } of await listBroadcasts(db, window)) {
      at(sentAt, pageId).broadcasts.push({ ...cast, sentAt: sentAt.toISOString() });
    }
    return days;
  },
};

export const TEAM_STATS: readonly TeamStat<unknown>[] = [REPLIES_STAT, PPV_STAT, AUTHORSHIP_STAT, EMPTY_HOURS_STAT, GREETINGS_STAT];

// ─── How old a day may be ────────────────────────────────────────────────────

/** How long a kept day stands before the job counts it again. Pure. */
export function recountAfterMs(day: string, now: Date): number {
  const age = Math.round((moscowDayStartMs(moscowDayOfMs(now.getTime())) - moscowDayStartMs(day)) / DAY_MS);
  // Replies are counted a day after they were sent: the two days before today are as young as today.
  return age <= 2 ? 0 : age <= 8 ? 15 * MINUTE_MS : HOUR_MS;
}

/** Whether a read takes a kept day: of this shape, and no more than a few passes late. Pure. */
export function dayStands(kept: TeamStatDayMark | undefined, revision: number, now: Date): boolean {
  return kept !== undefined && kept.revision === revision
    && now.getTime() - kept.asOf.getTime() <= Math.max(10 * MINUTE_MS, 3 * recountAfterMs(kept.day, now));
}

const daysOf = (first: string, last: string): string[] => {
  const days: string[] = [];
  for (let at = moscowDayStartMs(first); at <= moscowDayStartMs(last); at += DAY_MS) days.push(moscowDayOfMs(at));
  return days;
};

async function countDays<Doc>(db: Database, stat: TeamStat<Doc>, first: string, last: string, now: Date): Promise<Array<TeamStatDay & { pages: Record<string, Doc> }>> {
  const end = new Date(moscowDayStartMs(last) + DAY_MS);
  const counted = await stat.count(db, { from: new Date(moscowDayStartMs(first)), to: end < now ? end : now, now, pages: await listAllPageIds(db) });
  return daysOf(first, last).map((day) => ({ day, revision: stat.revision, asOf: now, pages: counted.get(day) ?? {} }));
}

// ─── The reads ───────────────────────────────────────────────────────────────

export interface TeamStatRow<Doc> { day: string; pageId: number; doc: Doc }

/**
 * What a period [from, to) of the pages in `scope` (undefined — every page) is added up of, the oldest day first. The kept
 * days are taken as they are; those that are not kept, and no day between them, are counted on the spot (`signal` — the request's). `asOf` — the
 * moment the period's last day was counted at: what is «now» for the numbers.
 */
export async function readTeamStat<Doc>(
  app: Pick<AppContext, "db" | "analyticsDb" | "analyticsPool" | "pool" | "logger">, stat: TeamStat<Doc>,
  period: { from: Date; to: Date; now: Date; scope: readonly number[] | undefined; signal?: AbortSignal | undefined },
): Promise<{ rows: Array<TeamStatRow<Doc>>; asOf: Date }> {
  const { now } = period;
  const [first, last] = [moscowDayOfMs(period.from.getTime()), moscowDayOfMs(Math.max(period.from.getTime(), period.to.getTime() - 1))];
  const days = new Map<string, TeamStatDay>((await listTeamStatDays(app.db, { stat: stat.key, from: first, to: last })).map((one) => [one.day, one]));
  const missing = daysOf(first, last).filter((day) => !dayStands(days.get(day), stat.revision, now));
  const counted = await Promise.all(spansOf(missing).map((span) =>
    runAnalytics(app, `${span.first}..${span.last}`, { op: `teamStat:${stat.key}`, signal: period.signal, lane: "heavy", holdMs: ANALYTICS_HOLD_MS },
      () => countDays(analyticsDbOf(app), stat, span.first, span.last, now))));
  for (const one of counted.flat()) days.set(one.day, one);
  const scope = period.scope === undefined ? undefined : new Set(period.scope);
  const rows = daysOf(first, last).flatMap((day) => Object.entries(days.get(day)!.pages)
    .map(([pageId, doc]) => ({ day, pageId: Number(pageId), doc: doc as Doc }))
    .filter((row) => scope === undefined || scope.has(row.pageId)));
  return { rows, asOf: days.get(last)!.asOf };
}

// ─── The job ─────────────────────────────────────────────────────────────────

/** Days counted by one statement: a week of every page's messages takes a second or two. */
const SPAN_DAYS = 8;

/** The days in stretches of neighbours, SPAN_DAYS at most, the newest first. Pure. */
export function spansOf(days: readonly string[]): Array<{ first: string; last: string }> {
  const spans: Array<{ first: string; last: string; days: number }> = [];
  for (const day of [...days].sort().reverse()) {
    const open = spans.at(-1);
    if (open !== undefined && open.days < SPAN_DAYS && moscowDayStartMs(open.first) - DAY_MS === moscowDayStartMs(day)) {
      open.first = day;
      open.days += 1;
    } else spans.push({ first: day, last: day, days: 1 });
  }
  return spans.map(({ first, last }) => ({ first, last }));
}

/** Counts every day that is not kept or whose time has come. How many days were counted. */
export async function refreshTeamStatDays(db: Database, now: () => Date = () => new Date()): Promise<number> {
  let counted = 0;
  for (const stat of TEAM_STATS) {
    const at = now();
    const today = moscowDayOfMs(at.getTime());
    const oldest = moscowDayOfMs(addUtcDays(at, -(stat.days - 1)).getTime());
    const kept = new Map((await listTeamStatDayMarks(db, stat.key)).map((one) => [one.day, one]));
    const due = daysOf(oldest, today).filter((day) => {
      const mark = kept.get(day);
      return mark === undefined || mark.revision !== stat.revision || at.getTime() - mark.asOf.getTime() >= recountAfterMs(day, at);
    });
    for (const { first, last } of spansOf(due)) {
      const days = await db.transaction(async (tx) => {
        // Planned as the api plans its statistics: for an SSD, sorting in memory.
        await tx.execute(sql`set local random_page_cost = 1.1`);
        await tx.execute(sql`set local work_mem = '32MB'`);
        await tx.execute(sql`set local statement_timeout = '60s'`);
        return countDays(tx, stat, first, last, now());
      }, { accessMode: "read only" });
      await saveTeamStatDays(db, stat.key, days);
      counted += days.length;
    }
    if ([...kept.keys()].some((day) => day < oldest)) await forgetTeamStatDays(db, stat.key, oldest);
  }
  return counted;
}

export const TEAM_STAT_DAYS_QUEUE = "team.stat-days";

/** One pass. Its returned `detail` is its routine's line in «Система → Состояние». */
export async function runTeamStatDaysTick(app: Pick<AppContext, "db">): Promise<{ detail: string }> {
  return { detail: `Посчитано дней: ${await refreshTeamStatDays(app.db)}` };
}

export async function ensureTeamStatDaysQueue(boss: QueueCreationClient, createdQueues?: Set<string>) {
  await ensureQueueCreated(boss, TEAM_STAT_DAYS_QUEUE, { policy: "exclusive" }, createdQueues);
}

export async function ensureTeamStatDaysSchedule(boss: QueueCreationClient) {
  if (!boss.schedule) return;
  await boss.schedule(TEAM_STAT_DAYS_QUEUE, "*/3 * * * *", null, { tz: "UTC" });
}
