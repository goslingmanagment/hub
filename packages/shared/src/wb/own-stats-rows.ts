import { moscowDayOfMs } from "../time.ts";
import type { WbShiftDoc } from "./kinds/shift.ts";
import { creditedSales, moneyRuleOf, needsOldSettlement, periodByRule, type PeriodAlone, type SaleOfRows } from "./money-rows.ts";
import { ownCreditsOf, ownStatsOf, statsWindow, type OwnStats, type WrittenBy } from "./own-stats.ts";
import type { WbRowSource } from "./rows.ts";
import { ruledWork } from "./sale-credit.ts";
import type { WbViewer } from "./types.ts";
import { WORK_LONGEST_MS, workFromRows, workKeyOf } from "./work.ts";

const DAY_MS = 86_400_000;

/**
 * The reader's own statistics made of the rows, as Hub's own read counts them (apps/runtime chatter-stats.ts
 * `computeChatterStatsCore`): the work of every login of theirs, what the sales' homes credit it, what they wrote in it.
 * Null — the rows do not know: the screens do not count by the rule, or a piece of the window or of the one before is of
 * the days before it. Pure.
 */
export function ownStatsFromRows(
  rows: WbRowSource, query: { days: number; until?: string | undefined } & PeriodAlone, viewer: WbViewer, now: Date,
  view: "chart" | "journal" = "chart",
): OwnStats | null {
  const { from, to, previousFrom } = statsWindow({ ...query, now });
  // Streaks include the preceding period even when no comparison is shown. Keep shifts at both edges whole.
  const read = { from: previousFrom.getTime() - WORK_LONGEST_MS, to: Math.min(now.getTime(), to.getTime() + DAY_MS) };
  const known = moneyRuleOf(rows);
  if (known === null) return null;
  const { rule } = known;
  if (query.alone && !periodByRule(rule, { from: from.getTime(), previousFrom: previousFrom.getTime() }, true)) return null;
  const logins = [viewer.userId, ...[...viewer.ownLogins].filter((login) => login !== viewer.userId).sort((a, b) => a - b)];
  const works = workFromRows(rows, { ...read, now: now.getTime(), pages: null, users: logins })
    .sort((a, b) => a.work.startedAt - b.work.startedAt || logins.indexOf(a.userId) - logins.indexOf(b.userId));
  if (!works.every(({ work }) => (query.alone && work.endedAt <= from.getTime()) || ruledWork(rule, work))) return null;

  // A chart of one period uses only its own receipts. The journal lists both periods' shares
  // outside shifts even when their comparison totals are unavailable.
  const currentOnly = query.alone && view === "chart";
  const first = +(currentOnly ? from : previousFrom);
  const sales = creditedSales(rows, rule, first - DAY_MS, read.to, now, viewer.ownLogins);
  if (needsOldSettlement(rule, sales, first)) return null;
  const { credits, withoutShift } = ownCreditsOf({ rule, userId: viewer.userId, userIds: viewer.ownLogins, works, sales, logins: known.logins });
  const wrote = writtenOf(rows, { from: from.getTime(), to: to.getTime() }, logins);
  const own = pagesOfOwn(rows, { ...read, sales }, viewer, wrote);
  const firsts = logins.flatMap((login) => known.firstActivity.get(login) ?? []);

  const stats = ownStatsOf({
    userId: viewer.userId, username: known.logins.usernameOf(viewer.userId), days: query.days, until: query.until, now, rule,
    activitySince: firsts.length === 0 ? null : new Date(Math.min(...firsts.map((first) => first.getTime()))),
    works: works.map(({ userId, work }) => ({ userId, work, sales: credits.get(work) ?? [] })),
    withoutShift: currentOnly ? withoutShift.filter(({ day }) => day >= moscowDayOfMs(from.getTime())) : withoutShift,
    // Two people count one sale by the old rule alone.
    together: new Map(),
    detailPageIds: viewer.assignedPages,
    platformOf: own.platformOf,
    wroteIn(work, userId) {
      const pages = Object.entries(wrote.get(workKeyOf(userId, work.startedAt))?.pages ?? {}).filter(([page]) => own.pages.has(Number(page)));
      const marks = (of: "written" | "paid") => pages.flatMap(([page, fans]) => fans[of].map((fan) => `${page}:${fan}`));
      return {
        messages: pages.reduce((sum, [, page]) => sum + page.messages, 0), ppvSent: pages.reduce((sum, [, page]) => sum + page.priced, 0),
        written: marks("written"), paid: marks("paid"),
      };
    },
    sent: sentIn([...wrote.values()], { from: moscowDayOfMs(from.getTime()), to: moscowDayOfMs(to.getTime() - 1) }, own.pages),
  });
  return query.alone ? { ...stats, previous: null } : stats;
}

/** What the pieces of the window hold of the person's messages; one begun before it may run into it. */
function writtenOf(rows: WbRowSource, window: { from: number; to: number }, users: readonly number[]): Map<string, WbShiftDoc> {
  const days = { from: moscowDayOfMs(window.from - WORK_LONGEST_MS), to: moscowDayOfMs(window.to) };
  return new Map(rows.of("shift", { users, days }).map((row) => [row.i, row.x]));
}

/**
 * The pages a person's statistics are of: given to them now, worked in the days read, or with a share of a sale of theirs
 * (apps/runtime chatter-stats.ts `personStatsPages`); and the site of each page their work or money is on.
 */
function pagesOfOwn(
  rows: WbRowSource, read: { from: number; to: number; sales: readonly SaleOfRows[] }, viewer: WbViewer, wrote: ReadonlyMap<string, WbShiftDoc>,
): { pages: ReadonlySet<number>; platformOf: ReadonlyMap<string, string> } {
  const pages = new Set(viewer.assignedPages ?? []);
  const platformOf = new Map<string, string>();
  const days = { from: moscowDayOfMs(read.from - WORK_LONGEST_MS), to: moscowDayOfMs(read.to) };
  for (const { i, x } of rows.of("work", { users: [...viewer.ownLogins], days })) {
    for (const { id, label, activeMinutes } of x.pages) {
      if (activeMinutes > 0) pages.add(id);
      const platform = wrote.get(i)?.pages[id]?.platform;
      if (platform !== undefined) platformOf.set(label, platform);
    }
  }
  for (const { sale, home, platform } of read.sales) {
    if (!home.shares.some((share) => viewer.ownLogins.has(share.userId))) continue;
    pages.add(sale.pageId);
    platformOf.set(sale.pageLabel, platform);
  }
  return { pages, platformOf };
}

/** How the messages of these days on these pages were written. Pure. */
function sentIn(wrote: readonly WbShiftDoc[], days: { from: string; to: string }, pages: ReadonlySet<number>): WrittenBy {
  const sent: WrittenBy = { hand: 0, reply: 0, fix: 0, greet: 0, other: 0 };
  for (const { sent: byDay } of wrote) {
    for (const [day, byPage] of Object.entries(byDay)) {
      if (day < days.from || day > days.to) continue;
      for (const [page, by] of Object.entries(byPage)) {
        if (pages.has(Number(page))) for (const how of Object.keys(sent) as (keyof WrittenBy)[]) sent[how] += by[how];
      }
    }
  }
  return sent;
}
