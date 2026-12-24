import { averageShiftQuality, ownShiftsWindow, shiftQualityOf, type KernelOperationResponse } from "@agency_hub_core/contracts";
import { isValidBusinessDateString, numbersOf, qualityOfRow, teamChatterNumbersBuilder, teamShiftsBuilder } from "@agency_hub_core/shared";
import { moscowDayOf, shiftReportDay } from "@agency_hub_core/ui/moscow";

import { demoError, isDemoReply, queryNumber, queryString, type DemoHandlers, type DemoReply, type DemoRequest } from "../core.ts";
import { DEMO_CHATTERS, DEMO_DATA_PAGES, demoFans, demoPage, demoUserByRole } from "../world.ts";
import { teamGreetings, teamWinBackApproaches, teamWinBackResults } from "./team-extra.ts";
import { adminModelApplication, adminModelApplications } from "./team-applications.ts";
import { teamChatterStats, teamPeopleSummary, teamPersonShifts, teamShiftSales, type DemoShiftNumbers, type TeamPeriod } from "./team-stats.ts";
import { shiftNumbersRow, teamShiftReview, teamShiftReviewChat, teamShiftReviewSearch, teamShiftReviewSummary } from "./team-review.ts";
import {
  DAY,
  HOUR,
  MIN,
  between,
  clamp,
  intBetween,
  isoAt,
  messagesOnDay,
  mskDay,
  mskHour,
  mskMidnight,
  pageBuyFactor,
  ppvCells,
  replyCells,
  rng,
  teamWorld,
  teamViewerPages,
  windowDays,
  windowStart,
  workedPages,
  type DemoPeriod,
  type DemoShift,
} from "./team-world.ts";
import { builtOf } from "./workboard-rows.ts";

/** Demo answers of the «Команда» screens (see demo/core.ts); the team's life is simulated in team-world.ts. */

/** A window over a year ago: the demo tells of six weeks. */
const BEFORE_THE_DEMO = () => demoError(400, "Bad Request", "Так далеко демо не помнит.");
const FORBIDDEN = () => demoError(403, "Forbidden", "Этот раздел — для владельца и тимлидов.");

/**
 * `accountShiftNumbers`' window, as Hub reads it (account-shift-numbers.ts): `days`/`until` — `accountShifts`' days cut at
 * now, a shift by its report day; else `[from, to)`, a shift by its middle.
 */
function shiftNumbersWindow(request: DemoRequest): { from: number; to: number; holds: (shift: DemoShift) => boolean } | DemoReply {
  const now = request.now.getTime();
  const until = queryString(request, "until");
  if (queryString(request, "days") !== undefined || until !== undefined) {
    if (queryString(request, "from") !== undefined || queryString(request, "to") !== undefined) return demoError(400, "Bad Request", "Ask either `days`/`until` or `from`/`to`");
    const days = daysParam(request, 7, 31);
    if (days === null) return badDays(31);
    if (until !== undefined && !isValidBusinessDateString(until)) return demoError(400, "Bad Request", "querystring/until must be a date YYYY-MM-DD");
    const window = ownShiftsWindow({ days, until, now });
    const to = Math.min(now, window.endsAt);
    const lastDay = moscowDayOf(to - 1);
    return {
      from: window.startsAt,
      to,
      holds: (shift) => {
        const day = shiftReportDay(shift.startedAt, shift.endedAt);
        return day >= window.from && day <= lastDay && shift.startedAt < to;
      },
    };
  }
  const toParsed = parseInstant(queryString(request, "to"));
  const fromParsed = parseInstant(queryString(request, "from"));
  if (toParsed === null || fromParsed === null) return demoError(400, "Bad Request", "from и to: время в формате RFC 3339.");
  const to = toParsed ?? now;
  const from = fromParsed ?? to - 7 * DAY;
  if (from >= to || to - from > 31 * DAY) return demoError(400, "Bad Request", "Окно не больше 31 дня.");
  const middleOfWork = (shift: DemoShift) => Math.floor((shift.startedAt + shift.endedAt - 1) / 2);
  return { from, to, holds: (shift) => middleOfWork(shift) >= from && middleOfWork(shift) < to };
}

/** `days` as Hub's contract takes it (a whole number from 1 to `max`): absent — `fallback`; anything else — null (a 400). */
function daysParam(request: DemoRequest, fallback: number, max: number): number | null {
  const raw = queryString(request, "days");
  if (raw === undefined) return fallback;
  const days = Number(raw);
  return Number.isInteger(days) && days >= 1 && days <= max ? days : null;
}

/** The period of a read of «Продажи»: `days` up to now, or the Moscow days `from`–`to`, the last one whole unless it goes on. */
function periodParam(request: DemoRequest, fallback: number, max: number): DemoPeriod | null {
  const now = request.now.getTime();
  const [first, last] = [queryString(request, "from"), queryString(request, "to")];
  if (first === undefined && last === undefined) {
    const days = daysParam(request, fallback, max);
    return days === null ? null : { from: windowStart(request.now, days), to: now, days };
  }
  if (first === undefined || last === undefined || !isValidBusinessDateString(first) || !isValidBusinessDateString(last)) return null;
  const days = Math.round((mskMidnight(last) - mskMidnight(first)) / DAY) + 1;
  return days < 1 || days > max || mskMidnight(first) > now ? null : { from: mskMidnight(first), to: Math.min(now, mskMidnight(last) + DAY), days };
}

function badDays(max: number) {
  return demoError(400, "Bad Request", `days — целое число от 1 до ${max}.`);
}

/** Shifts that touch the viewer's pages. */
function scopedShifts(shifts: readonly DemoShift[], scope: readonly string[]): DemoShift[] {
  return shifts.filter((shift) => shift.pages.some((page) => page.messages > 0 && scope.includes(page.pageLabel)));
}

// --- Authorship ---

type AuthorshipPage = KernelOperationResponse<"teamAuthorship">["pages"][number];

function authorshipOf(request: DemoRequest, scope: readonly string[], days: number): AuthorshipPage[] {
  const now = request.now;
  const shifts = teamWorld(now).shifts;
  const dayList = windowDays(now, days);
  const pages: AuthorshipPage[] = [];
  for (const page of DEMO_DATA_PAGES) {
    if (!scope.includes(page.label)) continue;
    const onPage = shifts.filter((shift) => shift.pages.some((item) => item.pageLabel === page.label && item.messages > 0));
    const authors = new Map<number, { userId: number; username: string; messages: number }>();
    const rows: AuthorshipPage["days"] = [];
    for (const day of dayList) {
      const random = rng(`authorship:${page.label}:${day}`);
      let authored = 0;
      for (const shift of onPage) {
        const count = messagesOnDay(shift, page.label, day);
        if (count === 0) continue;
        authored += count;
        const author = authors.get(shift.user.id) ?? { userId: shift.user.id, username: shift.user.username, messages: 0 };
        author.messages += count;
        authors.set(shift.user.id, author);
      }
      // Today is still going: only the part of it that has passed.
      const dayShare = day === mskDay(now.getTime()) ? clamp((now.getTime() - mskMidnight(day)) / DAY, 0.05, 1) : 1;
      // Nobody in the extension that day: a few messages from the model's phone (ivy-1 lives on the phone).
      const phone = authored === 0
        ? Math.round(intBetween(random, onPage.length === 0 ? 10 : 2, onPage.length === 0 ? 32 : 14) * dayShare)
        : Math.round(authored * between(random, 0.03, 0.1) + intBetween(random, 0, 6) * dayShare);
      const leakRate = page.label === "mia-3" ? between(random, 0.03, 0.09) : between(random, 0.004, 0.03);
      const inShiftWithout = authored === 0 ? 0 : Math.round(authored * leakRate);
      const personal = authored + phone;
      if (personal === 0) continue;
      rows.push({ day, personal, authored, inShift: authored + inShiftWithout, inShiftAuthored: authored });
    }
    if (rows.length === 0) continue;
    const total = rows.reduce((sum, row) => ({
      personal: sum.personal + row.personal,
      authored: sum.authored + row.authored,
      inShift: sum.inShift + row.inShift,
      inShiftAuthored: sum.inShiftAuthored + row.inShiftAuthored,
    }), { personal: 0, authored: 0, inShift: 0, inShiftAuthored: 0 });
    pages.push({
      pageLabel: page.label,
      platform: page.platform,
      total,
      days: rows,
      authors: [...authors.values()].filter((author) => author.messages > 0).sort((left, right) => right.messages - left.messages),
    });
  }
  return pages;
}

// --- Empty hours ---

/** How likely fans write to a page in an hour, by Moscow hour: the audience is mostly American. */
function fanHourWeight(hour: number): number {
  if (hour >= 2 && hour <= 8) return 1;
  if (hour >= 9 && hour <= 13) return 0.55;
  if (hour >= 14 && hour <= 18) return 0.72;
  return 0.9;
}

const FAN_HOUR_BASE: Readonly<Record<string, number>> = {
  "mia-1": 0.93, "mia-2": 0.86, "mia-3": 0.72, "mia-of": 0.9, "mia-vip-of": 0.82, "nova-1": 0.96, "ivy-1": 0.28, "ivy-2": 0.46,
};

function emptyHoursOf(request: DemoRequest, scope: readonly string[], { from, to, days }: DemoPeriod): KernelOperationResponse<"teamEmptyHours">["pages"] {
  const world = teamWorld(request.now);
  const result: KernelOperationResponse<"teamEmptyHours">["pages"] = [];
  for (const page of DEMO_DATA_PAGES) {
    if (!scope.includes(page.label)) continue;
    const onPage = world.shifts.filter((shift) => shift.pages.some((item) => item.pageLabel === page.label && item.messages > 0));
    const firstMinute = onPage.reduce((min, shift) => Math.min(min, shift.startedAt), Number.POSITIVE_INFINITY);
    if (!Number.isFinite(firstMinute)) {
      result.push({ pageLabel: page.label, platform: page.platform, shiftsSince: null, hoursWithFans: 0, emptyHours: 0, emptyByHour: Array.from({ length: 24 }, () => 0), fans: 0, payers: 0, waitedOverHour: 0, waitedNetMills: 0 });
      continue;
    }
    const start = Math.ceil(Math.max(from, firstMinute) / HOUR) * HOUR;
    const end = to;
    const byHour = Array.from({ length: 24 }, () => 0);
    let hoursWithFans = 0;
    let emptyHours = 0;
    for (let hour = start; hour + HOUR <= end; hour += HOUR) {
      const random = rng(`fanhour:${page.label}:${hour}`);
      if (random() > (FAN_HOUR_BASE[page.label] ?? 0.5) * fanHourWeight(mskHour(hour))) continue;
      hoursWithFans += 1;
      const covered = onPage.some((shift) => shift.startedAt < hour + HOUR && shift.endedAt > hour);
      if (covered) continue;
      emptyHours += 1;
      byHour[mskHour(hour)]! += 1;
    }
    const random = rng(`empty:${page.label}:${days}:${mskDay(to)}`);
    const fans = Math.round(emptyHours * between(random, 1.2, page.dailyNet > 100 ? 2.2 : 1.4));
    const payers = Math.round(fans * between(random, 0.22, 0.36));
    const waitedOverHour = Math.round(fans * between(random, 0.38, 0.62));
    const spenders = demoFans(page.label).filter((fan) => fan.spent30d > 0);
    let waitedNet = 0;
    for (let index = 0; index < Math.round(Math.min(payers, waitedOverHour) * 0.6); index += 1) {
      waitedNet += spenders[Math.floor(random() ** 1.6 * spenders.length)]?.spent30d ?? 0;
    }
    result.push({
      pageLabel: page.label,
      platform: page.platform,
      shiftsSince: isoAt(firstMinute),
      hoursWithFans,
      emptyHours,
      emptyByHour: byHour,
      fans,
      payers,
      waitedOverHour,
      waitedNetMills: Math.round(waitedNet * 1000),
    });
  }
  return result;
}

// --- Sales: PPVs and replies ---

function salesShifts(request: DemoRequest, { from, to }: DemoPeriod, scope: readonly string[]) {
  return scopedShifts(teamWorld(request.now).shifts, scope).filter((shift) => shift.startedAt >= from && shift.startedAt < to);
}

/** A shift's PPVs sent on one page, by its messages there. */
function ppvOnPage(shift: DemoShift, label: string): number {
  const page = shift.pages.find((item) => item.pageLabel === label);
  if (!page || shift.messages === 0) return 0;
  return Math.round((shift.ppvSent * page.messages) / shift.messages);
}

function totalOf(cells: ReadonlyArray<{ sent: number; bought: number; netMills: number }>) {
  return cells.reduce((sum, cell) => ({ sent: sum.sent + cell.sent, bought: sum.bought + cell.bought, netMills: sum.netMills + cell.netMills }), { sent: 0, bought: 0, netMills: 0 });
}

function salesPpv(request: DemoRequest, scope: readonly string[], period: DemoPeriod): KernelOperationResponse<"teamSalesPpv"> {
  const { from, to, days } = period;
  const shifts = salesShifts(request, period, scope);
  const pages: KernelOperationResponse<"teamSalesPpv">["pages"] = [];
  for (const page of DEMO_DATA_PAGES) {
    if (!scope.includes(page.label)) continue;
    const onPage = shifts.filter((shift) => workedPages(shift).includes(page.label));
    const authoredSent = onPage.reduce((sum, shift) => sum + ppvOnPage(shift, page.label), 0);
    const sales = onPage.flatMap((shift) => shift.sales.filter((sale) => sale.pageLabel === page.label));
    const random = rng(`ppv-page:${page.label}:${days}`);
    let withoutAuthor = Math.round(authoredSent * between(random, 0.06, 0.14));
    if (onPage.length === 0) {
      // Nobody works the page in the extension: every PPV went out from a phone.
      const liveDays = days;
      withoutAuthor = page.dailyNet < 20 ? Math.round(liveDays * between(random, 0.3, 0.7)) : 0;
    }
    if (authoredSent + withoutAuthor === 0) continue;
    const byPrice = ppvCells(authoredSent + withoutAuthor, sales, `${page.label}:${days}`);
    if (onPage.length === 0 && random() < 0.6 && byPrice[1]) {
      byPrice[1].bought += 1;
      byPrice[1].netMills += 11_992;
      byPrice[1].sent = Math.max(byPrice[1].sent, 2);
    }
    const chats = Math.max(1, Math.round((authoredSent + withoutAuthor) * between(random, 0.12, 0.2)));
    const firstPpv = byPrice.map((cell, index) => {
      const sent = Math.round(chats * [0.3, 0.45, 0.18, 0.06, 0.01][index]!);
      const rate = [0.52, 0.38, 0.27, 0.16, 0.1][index]! * pageBuyFactor(page.label);
      const bought = Math.min(sent, Math.round(sent * rate * between(random, 0.8, 1.2)));
      const average = cell.bought > 0 ? cell.netMills / cell.bought : [7_992, 15_992, 27_992, 59_992, 119_992][index]!;
      return { bucket: cell.bucket, sent, bought, netMills: Math.round(bought * average) };
    });
    pages.push({ pageLabel: page.label, platform: page.platform, total: totalOf(byPrice), byPrice, firstPpv, withoutAuthor });
  }
  const chatters = DEMO_CHATTERS.map((user) => {
    const own = shifts.filter((shift) => shift.user.id === user.id);
    const sent = own.reduce((sum, shift) => sum + workedPages(shift).filter((label) => scope.includes(label)).reduce((inner, label) => inner + ppvOnPage(shift, label), 0), 0);
    const sales = own.flatMap((shift) => shift.sales.filter((sale) => scope.includes(sale.pageLabel)));
    const byPrice = ppvCells(sent, sales, `chatter:${user.username}:${days}`);
    return { userId: user.id, username: user.username, total: totalOf(byPrice), byPrice };
  }).filter((chatter) => chatter.total.sent > 0).sort((left, right) => right.total.netMills - left.total.netMills);
  return { from: isoAt(from), to: isoAt(to), pages, chatters, serverNow: request.now.toISOString() };
}

type ReplyCells = ReturnType<typeof replyCells>;

function sumReplyCells(tables: readonly ReplyCells[]): ReplyCells {
  const template = tables[0] ?? replyCells(0, 300, 1, "empty");
  return template.map((cell, index) => ({
    bucket: cell.bucket,
    replies: tables.reduce((sum, table) => sum + (table[index]?.replies ?? 0), 0),
    bought: tables.reduce((sum, table) => sum + (table[index]?.bought ?? 0), 0),
  }));
}

function replyTotal(cells: ReplyCells) {
  return cells.reduce((sum, cell) => ({ replies: sum.replies + cell.replies, bought: sum.bought + cell.bought }), { replies: 0, bought: 0 });
}

function salesReplies(request: DemoRequest, scope: readonly string[], period: DemoPeriod): KernelOperationResponse<"teamSalesReplies"> {
  const { from, days } = period;
  const to = Math.min(period.to, request.now.getTime() - DAY);
  const shifts = salesShifts(request, period, scope);
  const settled = shifts.filter((shift) => shift.endedAt <= to);
  const pages: KernelOperationResponse<"teamSalesReplies">["pages"] = [];
  for (const page of DEMO_DATA_PAGES) {
    if (!scope.includes(page.label)) continue;
    const tables = settled.flatMap((shift) => {
      const onPage = shift.pages.find((item) => item.pageLabel === page.label);
      if (!onPage || onPage.messages === 0) return [];
      const replies = Math.round((shift.replies * onPage.messages) / shift.messages);
      return [replyCells(replies, shift.speed, pageBuyFactor(page.label), `${shift.user.username}:${shift.startedAt}:${page.label}`)];
    });
    // Replies with no author: from a phone, slower.
    const random = rng(`replies-phone:${page.label}:${days}`);
    const authored = tables.reduce((sum, table) => sum + replyTotal(table).replies, 0);
    const liveDays = days - 1;
    const phone = authored > 0 ? Math.round(authored * between(random, 0.05, 0.12)) : Math.round(liveDays * (page.dailyNet < 20 ? between(random, 3, 7) : 0));
    if (phone > 0) tables.push(replyCells(phone, 1800, pageBuyFactor(page.label), `phone:${page.label}:${days}`));
    if (tables.length === 0) continue;
    const byDelay = sumReplyCells(tables);
    const total = replyTotal(byDelay);
    if (total.replies === 0) continue;
    pages.push({ pageLabel: page.label, platform: page.platform, total, byDelay });
  }
  const chatters = DEMO_CHATTERS.map((user) => {
    const tables = settled.filter((shift) => shift.user.id === user.id).flatMap((shift) => shift.pages
      .filter((item) => item.messages > 0 && scope.includes(item.pageLabel))
      .map((item) => replyCells(Math.round((shift.replies * item.messages) / shift.messages), shift.speed, pageBuyFactor(item.pageLabel), `${shift.user.username}:${shift.startedAt}:${item.pageLabel}`)));
    const byDelay = sumReplyCells(tables);
    return { userId: user.id, username: user.username, total: replyTotal(byDelay), byDelay };
  }).filter((chatter) => chatter.total.replies > 0).sort((left, right) => right.total.replies - left.total.replies);
  return { from: isoAt(from), to: isoAt(to), pages, chatters, serverNow: request.now.toISOString() };
}

function parseInstant(value: string | undefined): number | null | undefined {
  if (value === undefined) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}


/** A shift's numbers, of the demo's review of it (`shiftNumbersRow`). */
const countedOf = (shift: DemoShift, now: Date) => ({ workedMinutes: shift.workedMinutes, row: shiftNumbersRow(shift, now.getTime()) });

/** What Hub keeps of them beside the shift's money (the review's three and its replies). */
function shiftNumbersFor(request: DemoRequest): (shift: DemoShift) => DemoShiftNumbers {
  return (shift) => {
    const numbers = numbersOf([countedOf(shift, request.now)]);
    return { ...shiftQualityOf(numbers), messages: numbers.messages, replies: numbers.replies, repliesWithinHour: numbers.repliesWithinHour };
  };
}

/**
 * The period of «Команда»'s reads (`from`…`to`, Moscow days, both included), as Hub checks it: at most 31 days, beginning
 * today at the latest; its pages (one asked, or the viewer's).
 */
function teamPeriodOf(request: DemoRequest, scope: readonly string[]): TeamPeriod | DemoReply {
  const from = queryString(request, "from");
  const to = queryString(request, "to");
  if (from === undefined || to === undefined || !isValidBusinessDateString(from) || !isValidBusinessDateString(to)) {
    return demoError(400, "Bad Request", "from и to — дни в формате YYYY-MM-DD.");
  }
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY) + 1;
  if (from > to || days > 31 || from > mskDay(request.now.getTime())) return demoError(400, "Bad Request", "Период — от 1 до 31 дня, не позже сегодня.");
  const pageLabel = queryString(request, "pageLabel");
  if (pageLabel !== undefined) {
    if (!demoPage(pageLabel)) return demoError(404, "Not Found", `Страницы «${pageLabel}» нет.`);
    if (!scope.includes(pageLabel)) return demoError(403, "Forbidden", `Страница «${pageLabel}» вам не назначена.`);
  }
  return { days, until: to, pageLabel, labels: pageLabel === undefined ? scope : [pageLabel] };
}

export const teamHandlers: DemoHandlers = {
  teamShiftReview,
  teamShiftReviewSummary,
  teamShiftReviewChat,
  teamShiftReviewSearch,
  teamShifts: (request) => {
    const scope = teamViewerPages(request);
    if (!scope) return FORBIDDEN();
    const pageLabel = queryString(request, "pageLabel");
    if (pageLabel !== undefined) {
      if (!demoPage(pageLabel)) return demoError(404, "Not Found", `Страницы «${pageLabel}» нет.`);
      if (!scope.includes(pageLabel)) return demoError(403, "Forbidden", `Страница «${pageLabel}» вам не назначена.`);
    }
    const toParsed = parseInstant(queryString(request, "to"));
    const fromParsed = parseInstant(queryString(request, "from"));
    if (toParsed === null || fromParsed === null) return demoError(400, "Bad Request", "from и to — время в формате RFC 3339.");
    const to = toParsed ?? request.now.getTime();
    const from = fromParsed ?? to - DAY;
    if (from >= to || to - from > 7 * DAY + MIN) return demoError(400, "Bad Request", "Окно — не больше 7 дней.");
    return builtOf(teamShiftsBuilder, request, { from: isoAt(from), to: isoAt(to), pageLabel })!;
  },

  teamShiftSales: (request) => {
    const scope = teamViewerPages(request);
    if (!scope) return FORBIDDEN();
    const pageLabel = queryString(request, "pageLabel");
    if (pageLabel !== undefined) {
      if (!demoPage(pageLabel)) return demoError(404, "Not Found", `Страницы «${pageLabel}» нет.`);
      if (!scope.includes(pageLabel)) return demoError(403, "Forbidden", `Страница «${pageLabel}» вам не назначена.`);
    }
    const days = daysParam(request, 7, 31);
    if (days === null) return badDays(31);
    const until = queryString(request, "until");
    if (until !== undefined && !isValidBusinessDateString(until)) return demoError(400, "Bad Request", "until — день в формате YYYY-MM-DD.");
    return teamShiftSales(request, { days, until, pageLabel, with: queryString(request, "with") === "numbers" ? "numbers" : undefined }) ?? BEFORE_THE_DEMO();
  },

  teamPersonShifts: (request) => {
    const scope = teamViewerPages(request);
    if (!scope) return FORBIDDEN();
    const period = teamPeriodOf(request, scope);
    if (isDemoReply(period)) return period;
    const userId = queryNumber(request, "userId", Number.NaN);
    const answer = Number.isInteger(userId) && userId > 0
      ? teamPersonShifts(request, period, scope, userId, shiftNumbersFor(request))
      : null;
    return answer ?? demoError(404, "Not Found", "Такого человека на ваших страницах нет.");
  },

  teamPeopleSummary: (request) => {
    const scope = teamViewerPages(request);
    if (!scope) return FORBIDDEN();
    const period = teamPeriodOf(request, scope);
    if (isDemoReply(period)) return period;
    return teamPeopleSummary(request, period, shiftNumbersFor(request)) ?? BEFORE_THE_DEMO();
  },

  teamAuthorship: (request) => {
    const scope = teamViewerPages(request);
    if (!scope) return FORBIDDEN();
    const days = daysParam(request, 7, 7);
    if (days === null) return badDays(7);
    return { from: isoAt(windowStart(request.now, days)), to: request.now.toISOString(), pages: authorshipOf(request, scope, days), serverNow: request.now.toISOString() };
  },

  teamEmptyHours: (request) => {
    const scope = teamViewerPages(request);
    if (!scope) return FORBIDDEN();
    const period = periodParam(request, 7, 31);
    if (period === null) return badDays(31);
    return { from: isoAt(period.from), to: isoAt(period.to), pages: emptyHoursOf(request, scope, period), serverNow: request.now.toISOString() };
  },

  teamGreetings: (request) => {
    const scope = teamViewerPages(request);
    if (!scope) return FORBIDDEN();
    const period = periodParam(request, 7, 31);
    if (period === null) return badDays(31);
    return teamGreetings(request, scope, period);
  },

  teamSalesPpv: (request) => {
    const scope = teamViewerPages(request);
    if (!scope) return FORBIDDEN();
    const period = periodParam(request, 30, 31);
    if (period === null) return badDays(31);
    return salesPpv(request, scope, period);
  },

  teamSalesReplies: (request) => {
    const scope = teamViewerPages(request);
    if (!scope) return FORBIDDEN();
    const period = periodParam(request, 30, 31);
    if (period === null) return badDays(31);
    return salesReplies(request, scope, period);
  },

  teamChatterNumbers: (request) => {
    const scope = teamViewerPages(request);
    if (!scope) return FORBIDDEN();
    const toParsed = parseInstant(queryString(request, "to"));
    const fromParsed = parseInstant(queryString(request, "from"));
    if (toParsed === null || fromParsed === null) return demoError(400, "Bad Request", "from и to — время в формате RFC 3339.");
    const to = toParsed ?? request.now.getTime();
    const from = fromParsed ?? to - 7 * DAY;
    if (from >= to || to - from > 31 * DAY) return demoError(400, "Bad Request", "Окно — не больше 31 дня.");
    const userId = queryNumber(request, "userId", Number.NaN);
    return builtOf(teamChatterNumbersBuilder, request, { from: isoAt(from), to: isoAt(to), ...(Number.isNaN(userId) ? {} : { userId }) });
  },

  // «Мои смены»: the chatter's own numbers and the team's average beside them, as Hub answers (account-shift-numbers.ts).
  accountShiftNumbers: (request) => {
    const me = demoUserByRole(request.role);
    const window = shiftNumbersWindow(request);
    if (isDemoReply(window)) return window;
    const { from, to } = window;
    const inWindow = teamWorld(request.now).shifts.filter(window.holds);
    const mine = inWindow.filter((shift) => shift.user.id === me.id).map((shift) => {
      const counted = countedOf(shift, request.now);
      return { shift, counted, numbers: numbersOf([counted]) };
    });
    const periodNumbers = numbersOf(mine.map((one) => one.counted));
    // The team: the chatters of the pages of my pages' models; its closed shifts only (Hub reads them from the table).
    const team = inWindow.filter((shift) => !shift.ongoing && shift.user.pages.some((page) => me.pages.some((own) => own.split("-")[0] === page.split("-")[0])));
    const teamQuality = team.map((shift) => qualityOfRow(countedOf(shift, request.now).row));
    return {
      from: isoAt(from),
      to: isoAt(to),
      personId: me.id,
      ...(queryString(request, "groupBy") === "day" && {
        daily: [...new Set(mine.map(({ shift }) => shiftReportDay(shift.startedAt, shift.endedAt)))].map((date) => {
          const group = mine.filter(({ shift }) => shiftReportDay(shift.startedAt, shift.endedAt) === date);
          return { date, numbers: numbersOf(group.map((one) => one.counted)), quality: averageShiftQuality(group.filter(({ shift }) => !shift.ongoing).map(({ numbers }) => shiftQualityOf(numbers))) };
        }),
      }),
      period: {
        shifts: mine.length,
        workedMinutes: periodNumbers.workedMinutes,
        // Of the closed shifts: the one going on still moves (Hub's account-shift-numbers.ts).
        quality: averageShiftQuality(mine.filter((one) => !one.shift.ongoing).map((one) => shiftQualityOf(one.numbers))),
        numbers: periodNumbers,
      },
      team: team.length === 0 ? null : { ...averageShiftQuality(teamQuality), people: new Set(team.map((shift) => shift.user.id)).size },
      shifts: [...mine].sort((a, b) => b.shift.startedAt - a.shift.startedAt).map(({ shift, numbers }) => ({
        userId: me.id,
        startedAt: isoAt(shift.startedAt),
        endedAt: isoAt(shift.endedAt),
        ongoing: shift.ongoing,
        pages: workedPages(shift),
        workedMinutes: shift.workedMinutes,
        quality: shiftQualityOf(numbers),
        numbers,
      })),
      serverNow: request.now.toISOString(),
    };
  },

  teamChatterStats: (request) => {
    const scope = teamViewerPages(request);
    if (!scope) return FORBIDDEN();
    const days = daysParam(request, 7, 31);
    if (days === null) return badDays(31);
    const userId = queryNumber(request, "userId", Number.NaN);
    return teamChatterStats(request, scope, days, Number.isInteger(userId) && userId > 0 ? userId : undefined);
  },

  adminModelApplications,
  adminModelApplication,

  teamWinBackApproaches: (request) => {
    if (request.role !== "owner") return demoError(403, "Forbidden", "Подходы меняет только владелец.");
    return teamWinBackApproaches();
  },

  teamWinBackResults: (request) => {
    const scope = teamViewerPages(request);
    if (!scope) return FORBIDDEN();
    const period = periodParam(request, 30, 90);
    if (period === null) return badDays(90);
    return teamWinBackResults(request, scope, period);
  },
};
