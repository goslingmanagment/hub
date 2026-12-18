/**
 * A chatter's «Статистика» for the owner and team leads (`teamChatterStats`),
 * built from the same simulated shifts as every other «Команда» screen.
 */
import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { shiftPayDay } from "@agency_hub_core/ui/shiftWhen";

import { intBetween, pick, rng, type DemoRequest } from "../core.ts";
import { DEMO_CHATTERS, demoFanProfile, demoFans, demoPage, type DemoFan, type DemoUser } from "../world.ts";
import {
  DAY,
  addDays,
  creditedOf,
  isoAt,
  mskDay,
  pageBuyFactor,
  ppvCells,
  replyCells,
  teamWorld,
  windowDays,
  windowStart,
  workedPages,
  type DemoSale,
  type DemoShift,
} from "./team-world.ts";

type Response = KernelOperationResponse<"teamChatterStats">;
type Stats = NonNullable<Response["stats"]>;

/** A fan as Hub names them in its answers: the name, else the handle; null when Hub knows the number only (world.ts). */
function fanNameOf(fan: DemoFan): string | null {
  const profile = demoFanProfile(fan);
  return profile.displayName ?? profile.username;
}

/** The screens count by the rule from this many days back (`ruleFrom`); the days' notes begin there too (shift-report-notes.ts). */
export const DEMO_RULE_FROM_DAYS = 14;

/** The day a shift belongs to: its report day, the payout sheet's day (one rule, @agency_hub_core/ui/shiftWhen). */
function dateOf(shift: Pick<DemoShift, "startedAt" | "endedAt">): string {
  return shiftPayDay(shift);
}

function salesIn(shift: DemoShift, scope: readonly string[]): DemoSale[] {
  const pages = workedPages(shift);
  return shift.sales.filter((sale) => pages.includes(sale.pageLabel) && scope.includes(sale.pageLabel));
}

function byKind(sales: readonly DemoSale[]) {
  const result = { ppv: 0, tip: 0, subscription: 0, post: 0 };
  for (const sale of sales) result[sale.kind] += sale.netMills;
  return result;
}

function net(sales: readonly DemoSale[]): number {
  return sales.reduce((sum, sale) => sum + sale.netMills, 0);
}

function periodTotals(shifts: readonly DemoShift[], scope: readonly string[]) {
  const sales = shifts.flatMap((shift) => salesIn(shift, scope));
  const workedMinutes = shifts.reduce((sum, shift) => sum + shift.workedMinutes, 0);
  const salesNetMills = net(sales);
  return {
    shifts: shifts.length,
    workedMinutes,
    salesNetMills,
    sales: sales.length,
    perHourMills: workedMinutes === 0 ? null : Math.round(salesNetMills / (workedMinutes / 60)),
  };
}

function sumReplies(tables: ReadonlyArray<ReturnType<typeof replyCells>>) {
  const template = tables[0] ?? replyCells(0, 300, 1, "empty");
  return template.map((cell, index) => ({
    bucket: cell.bucket,
    replies: tables.reduce((sum, table) => sum + (table[index]?.replies ?? 0), 0),
    bought: tables.reduce((sum, table) => sum + (table[index]?.bought ?? 0), 0),
  }));
}

function replyTables(shifts: readonly DemoShift[], pages: readonly string[]) {
  return shifts.flatMap((shift) => shift.pages
    .filter((page) => page.messages > 0 && pages.includes(page.pageLabel))
    .map((page) => replyCells(Math.round((shift.replies * page.messages) / shift.messages), shift.speed, pageBuyFactor(page.pageLabel), `${shift.user.username}:${shift.startedAt}:${page.pageLabel}`)));
}

/** Moscow days in a row with a shift, ending today (or yesterday while today has none yet). */
function streakOf(days: ReadonlySet<string>, today: string): number {
  let day = days.has(today) ? today : addDays(today, -1);
  let streak = 0;
  while (days.has(day)) {
    streak += 1;
    day = addDays(day, -1);
  }
  return streak;
}

function longestStreak(days: ReadonlySet<string>, from: string, to: string): number {
  let longest = 0;
  let run = 0;
  for (let day = from; day <= to; day = addDays(day, 1)) {
    run = days.has(day) ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  return longest;
}

function statsOf(request: DemoRequest, scope: readonly string[], days: number, user: DemoUser): Stats {
  const now = request.now;
  const world = teamWorld(now);
  const from = windowStart(now, days);
  const dayList = windowDays(now, days);
  const firstDay = dayList[0]!;
  const prevFirstDay = addDays(firstDay, -days);
  const touches = (shift: DemoShift) => shift.pages.some((page) => page.messages > 0 && scope.includes(page.pageLabel));
  const mine = world.shifts.filter((shift) => shift.user.id === user.id && touches(shift));
  const inWindow = mine.filter((shift) => dateOf(shift) >= firstDay);
  const inPrevious = mine.filter((shift) => dateOf(shift) >= prevFirstDay && dateOf(shift) < firstDay);
  const since = world.activitySince.get(user.id);
  const activitySince = since !== undefined && Number.isFinite(since) ? since : null;

  const windowSales = inWindow.flatMap((shift) => salesIn(shift, scope));
  const base = periodTotals(inWindow, scope);
  const confirmedNetMills = inWindow
    .filter((shift) => shift.confirmedAt !== null)
    .reduce((sum, shift) => sum + salesIn(shift, scope).reduce((inner, sale) => inner + creditedOf(sale), 0), 0);

  const shifts: Stats["shifts"] = inWindow.map((shift) => {
    const sales = salesIn(shift, scope);
    return {
      date: dateOf(shift),
      startedAt: isoAt(shift.startedAt),
      endedAt: isoAt(shift.endedAt),
      ongoing: shift.ongoing,
      workedMinutes: shift.workedMinutes,
      pauses: shift.pauses.map((pause) => ({ from: isoAt(pause.from), to: isoAt(pause.to) })),
      pages: workedPages(shift).filter((label) => scope.includes(label)),
      salesNetMills: net(sales),
      byKind: byKind(sales),
      overlapNetMills: net(sales.filter((sale) => sale.overlap)),
      together: shift.together,
      messages: shift.messages,
      ppvSent: shift.ppvSent,
      fansWritten: shift.fansWritten,
      fansPaid: Math.min(shift.fansWritten, new Set(sales.map((sale) => sale.fan.platformUserId)).size),
      confirmedNetMills: shift.confirmedAt === null ? null : sales.reduce((sum, sale) => sum + creditedOf(sale), 0),
      sales: sales.map((sale) => ({
        at: isoAt(sale.at),
        netMills: sale.netMills,
        kind: sale.kind,
        pageLabel: sale.pageLabel,
        fanName: fanNameOf(sale.fan),
        overlap: sale.overlap,
      })),
    };
  });

  const daily: Stats["daily"] = dayList.map((day) => {
    const ofDay = inWindow.filter((shift) => dateOf(shift) === day);
    const sales = ofDay.flatMap((shift) => salesIn(shift, scope));
    return {
      date: day,
      salesNetMills: net(sales),
      byKind: byKind(sales),
      shifts: ofDay.length,
      workedMinutes: ofDay.reduce((sum, shift) => sum + shift.workedMinutes, 0),
    };
  });

  const visits: Stats["visits"] = world.visits
    .filter((visit) => visit.user.id === user.id && scope.includes(visit.pageLabel) && visit.startedAt >= from)
    .map((visit) => ({
      // A look-in's day is the Moscow day holding most of it (Hub's `dayOfWork`); a shift's is its report day.
      date: mskDay(Math.floor((visit.startedAt + visit.endedAt - 1) / 2)),
      startedAt: isoAt(visit.startedAt),
      endedAt: isoAt(visit.endedAt),
      workedMinutes: visit.workedMinutes,
      messages: visit.messages,
      salesNetMills: net(visit.sales),
      sales: visit.sales.length,
    }));

  const pageMap = new Map<string, Stats["pages"][number]>();
  for (const shift of inWindow) {
    for (const page of shift.pages) {
      if (page.messages < 10 || !scope.includes(page.pageLabel)) continue;
      const entry = pageMap.get(page.pageLabel) ?? { pageLabel: page.pageLabel, platform: demoPage(page.pageLabel)?.platform ?? "fansly", salesNetMills: 0, sales: 0, activeMinutes: 0 };
      entry.activeMinutes += page.activeMinutes;
      pageMap.set(page.pageLabel, entry);
    }
  }
  for (const sale of windowSales) {
    const entry = pageMap.get(sale.pageLabel);
    if (!entry) continue;
    entry.salesNetMills += sale.netMills;
    entry.sales += 1;
  }
  const pages = [...pageMap.values()].sort((left, right) => right.salesNetMills - left.salesNetMills);
  const pageLabels = pages.map((page) => page.pageLabel);

  // The team on the same pages over the same days, the chatter included.
  const team = world.shifts.filter((shift) => dateOf(shift) >= firstDay && workedPages(shift).some((label) => pageLabels.includes(label)));
  const ppvSent = inWindow.reduce((sum, shift) => sum + shift.ppvSent, 0);
  const own = ppvCells(ppvSent, windowSales, `stats:${user.username}:${days}`);
  const teamSales = team.flatMap((shift) => salesIn(shift, pageLabels));
  const teamCells = ppvCells(team.reduce((sum, shift) => sum + shift.ppvSent, 0), teamSales, `stats-team:${user.username}:${days}`);
  const ppvByPrice = own.map((cell, index) => ({
    bucket: cell.bucket,
    sent: cell.sent,
    bought: cell.bought,
    netMills: cell.netMills,
    teamSent: Math.max(cell.sent, teamCells[index]?.sent ?? 0),
    teamBought: Math.max(cell.bought, teamCells[index]?.bought ?? 0),
  }));

  const repliesTo = now.getTime() - DAY;
  const ownReplies = sumReplies(replyTables(inWindow.filter((shift) => shift.endedAt <= repliesTo), pageLabels));
  const teamReplies = sumReplies(replyTables(team.filter((shift) => shift.endedAt <= repliesTo), pageLabels));
  const byDelay = ownReplies.map((cell, index) => ({
    bucket: cell.bucket,
    replies: cell.replies,
    bought: cell.bought,
    teamReplies: Math.max(cell.replies, teamReplies[index]?.replies ?? 0),
    teamBought: Math.max(cell.bought, teamReplies[index]?.bought ?? 0),
  }));

  const fans = new Map<string, Stats["topFans"][number]>();
  const names = new Map<string, string>();
  for (const sale of windowSales) {
    const key = `${sale.pageLabel}:${sale.fan.platformUserId}`;
    // Two fans with one name read as one: the second goes by the handle.
    const own = fanNameOf(sale.fan);
    const taken = own === null ? undefined : names.get(own);
    if (own !== null && taken === undefined) names.set(own, key);
    const name = taken === undefined || taken === key ? own : demoFanProfile(sale.fan).username;
    const entry = fans.get(key) ?? { fanName: name, pageLabel: sale.pageLabel, netMills: 0, sales: 0 };
    entry.netMills += sale.netMills;
    entry.sales += 1;
    fans.set(key, entry);
  }

  const bestShift = shifts.reduce<Stats["shifts"][number] | null>((best, shift) => (best === null || shift.salesNetMills > best.salesNetMills ? shift : best), null);
  const bestDay = daily.reduce<Stats["daily"][number] | null>((best, day) => (day.salesNetMills > 0 && (best === null || day.salesNetMills > best.salesNetMills) ? day : best), null);
  const biggest = windowSales.reduce<DemoSale | null>((best, sale) => (best === null || sale.netMills > best.netMills ? sale : best), null);
  const shiftDays = new Set(mine.map((shift) => dateOf(shift)));
  const today = mskDay(now.getTime());

  const previous = activitySince !== null && activitySince <= windowStart(now, days * 2) ? periodTotals(inPrevious, scope) : null;

  return {
    user: { userId: user.id, username: user.username },
    days,
    from: isoAt(from),
    to: now.toISOString(),
    activitySince: activitySince === null ? null : isoAt(activitySince),
    totals: {
      ...base,
      overlapNetMills: net(windowSales.filter((sale) => sale.overlap)),
      byKind: byKind(windowSales),
      confirmedNetMills,
      unconfirmedShifts: inWindow.filter((shift) => !shift.ongoing && shift.confirmedAt === null).length,
      messages: inWindow.reduce((sum, shift) => sum + shift.messages, 0),
      fansWritten: shifts.reduce((sum, shift) => sum + shift.fansWritten, 0),
      fansPaid: shifts.reduce((sum, shift) => sum + shift.fansPaid, 0),
    },
    previous,
    daily,
    shifts,
    visits,
    pages,
    ppv: {
      sent: own.reduce((sum, cell) => sum + cell.sent, 0),
      bought: own.reduce((sum, cell) => sum + cell.bought, 0),
      netMills: own.reduce((sum, cell) => sum + cell.netMills, 0),
      byPrice: ppvByPrice,
    },
    replies: {
      to: isoAt(repliesTo),
      replies: ownReplies.reduce((sum, cell) => sum + cell.replies, 0),
      bought: ownReplies.reduce((sum, cell) => sum + cell.bought, 0),
      byDelay,
    },
    composed: inWindow.reduce((sum, shift) => ({
      hand: sum.hand + shift.composed.hand,
      reply: sum.reply + shift.composed.reply,
      fix: sum.fix + shift.composed.fix,
      greet: sum.greet + shift.composed.greet,
      other: sum.other + shift.composed.other,
    }), { hand: 0, reply: 0, fix: 0, greet: 0, other: 0 }),
    topFans: [...fans.values()].sort((left, right) => right.netMills - left.netMills).slice(0, 5),
    records: {
      bestShift: bestShift === null || bestShift.salesNetMills === 0 ? null : { startedAt: bestShift.startedAt, salesNetMills: bestShift.salesNetMills },
      bestDay: bestDay === null ? null : { date: bestDay.date, salesNetMills: bestDay.salesNetMills },
      biggestSale: biggest === null ? null : { at: isoAt(biggest.at), netMills: biggest.netMills, kind: biggest.kind, pageLabel: biggest.pageLabel, fanName: fanNameOf(biggest.fan) },
      streakDays: streakOf(shiftDays, today),
      longestStreakDays: Math.max(streakOf(shiftDays, today), longestStreak(shiftDays, prevFirstDay, today)),
    },
    serverNow: now.toISOString(),
  };
}

export function teamChatterStats(request: DemoRequest, scope: readonly string[], days: number, userId: number | undefined): Response {
  const world = teamWorld(request.now);
  const monthStart = windowStart(request.now, 31);
  const people = DEMO_CHATTERS
    .map((user) => {
      const shifts = world.shifts.filter((shift) => shift.user.id === user.id && shift.startedAt >= monthStart
        && shift.pages.some((page) => page.messages > 0 && scope.includes(page.pageLabel)));
      return { user, shifts: shifts.length, net: shifts.reduce((sum, shift) => sum + net(salesIn(shift, scope)), 0) };
    })
    .filter((entry) => entry.shifts > 0)
    .sort((left, right) => right.net - left.net);
  const chosen = people.find((entry) => entry.user.id === userId) ?? people[0];
  return {
    people: people.map((entry) => ({ userId: entry.user.id, username: entry.user.username })),
    stats: chosen ? statsOf(request, scope, days, chosen.user) : null,
    serverNow: request.now.toISOString(),
  };
}

type ShiftSalesResponse = KernelOperationResponse<"teamShiftSales">;
type ShiftMoneyTotals = NonNullable<ShiftSalesResponse["previous"]>;

/** «Команда → Смены»: everyone's shifts of the window with their money, and the window before (`teamShiftSales`). */
export function teamShiftSales(request: DemoRequest, scope: readonly string[], days: number, until: string | undefined): ShiftSalesResponse {
  const now = request.now;
  const world = teamWorld(now);
  // As the server: the window ends on `until` (today by default, never leaving today out), the one before is cut at the same point.
  const today = mskDay(now.getTime());
  const latest = addDays(today, days - 1);
  const asked = until ?? today;
  const lastDay = asked > latest ? latest : asked;
  const dayList = Array.from({ length: days }, (_, index) => addDays(lastDay, index - (days - 1)));
  const firstDay = dayList[0]!;
  const prevFirstDay = addDays(firstDay, -days);
  const previousFrom = mskMidnightOf(prevFirstDay);
  const to = Math.min(now.getTime(), mskMidnightOf(addDays(lastDay, 1)));
  const middle = (shift: DemoShift) => shift.startedAt + (shift.endedAt - shift.startedAt) / 2;
  const touches = (shift: DemoShift) => shift.pages.some((page) => page.messages > 0 && scope.includes(page.pageLabel));
  const current = world.shifts.filter((shift) => touches(shift) && dateOf(shift) >= firstDay && dateOf(shift) <= lastDay);
  const before = world.shifts.filter((shift) => touches(shift) && dateOf(shift) >= prevFirstDay && dateOf(shift) < firstDay && middle(shift) < to - days * DAY);
  const shifts = [...current, ...before];
  const totals = (list: readonly DemoShift[]): ShiftMoneyTotals => periodTotals(list, scope);
  // The team counts a sale once, though two shifts hold it.
  const teamOf = (list: readonly DemoShift[]) => {
    const seen = new Map<string, { netMills: number; date: string }>();
    for (const shift of [...list].sort((left, right) => left.startedAt - right.startedAt)) {
      for (const sale of salesIn(shift, scope)) if (!seen.has(sale.ref)) seen.set(sale.ref, { netMills: sale.netMills, date: dateOf(shift) });
    }
    const workedMinutes = list.reduce((sum, shift) => sum + shift.workedMinutes, 0);
    const salesNetMills = [...seen.values()].reduce((sum, sale) => sum + sale.netMills, 0);
    return {
      totals: { shifts: list.length, workedMinutes, salesNetMills, sales: seen.size, perHourMills: workedMinutes === 0 ? null : Math.round(salesNetMills / (workedMinutes / 60)) },
      byDay: (date: string) => [...seen.values()].filter((sale) => sale.date === date).reduce((sum, sale) => sum + sale.netMills, 0),
    };
  };
  const dailyOf = (list: readonly DemoShift[], salesOfDay: (date: string, ofDay: readonly DemoShift[]) => number) => dayList.map((date) => {
    const ofDay = list.filter((shift) => dateOf(shift) === date);
    return { date, salesNetMills: salesOfDay(date, ofDay), shifts: ofDay.length, workedMinutes: ofDay.reduce((sum, shift) => sum + shift.workedMinutes, 0) };
  });
  const firsts = [...world.activitySince.values()].filter(Number.isFinite);
  const knownSince = firsts.length === 0 ? null : Math.min(...firsts);
  const covered = (first: number | null | undefined) => first !== null && first !== undefined && Number.isFinite(first) && first <= previousFrom;
  const team = teamOf(current);

  const chatters = DEMO_CHATTERS
    .filter((user) => shifts.some((shift) => shift.user.id === user.id))
    .map((user) => {
      const mine = current.filter((shift) => shift.user.id === user.id);
      return {
        userId: user.id,
        username: user.username,
        ...totals(mine),
        overlapNetMills: mine.reduce((sum, shift) => sum + net(salesIn(shift, scope).filter((sale) => sale.overlap)), 0),
        previous: covered(world.activitySince.get(user.id)) ? totals(before.filter((shift) => shift.user.id === user.id)) : null,
        daily: dailyOf(mine, (_, ofDay) => ofDay.reduce((sum, shift) => sum + net(salesIn(shift, scope)), 0)),
      };
    })
    .sort((left, right) => right.salesNetMills - left.salesNetMills || left.username.localeCompare(right.username));

  // The one rule's screens (`ruleFrom`): a sale the owner gave a chatter who had no shift that day — «вне смен» by name,
  // and in the chatter's row on the sale's day, never in a shift's (sale-rule-screens.ts `homeCredit`).
  const decided = decidedWithoutShift(current, dayList, scope, to);
  if (decided !== null) {
    const row = chatters.find((chatter) => chatter.userId === decided.user.id);
    if (row !== undefined) {
      row.salesNetMills += decided.sale.netMills;
      row.sales += 1;
      // As the server's `perHour`: whole mills an hour.
      row.perHourMills = row.workedMinutes === 0 ? null : Number((BigInt(row.salesNetMills) * 60n) / BigInt(row.workedMinutes));
      const day = row.daily.find((one) => one.date === decided.day);
      if (day !== undefined) day.salesNetMills += decided.sale.netMills;
    }
  }

  return {
    from: isoAt(mskMidnightOf(firstDay)),
    to: isoAt(to),
    knownSince: knownSince === null ? null : isoAt(knownSince),
    team: { ...team.totals, daily: dailyOf(current, (date) => team.byDay(date)) },
    previous: covered(knownSince) ? teamOf(before).totals : null,
    chatters,
    shifts: [...current].sort((left, right) => right.startedAt - left.startedAt).map((shift) => {
      const sales = salesIn(shift, scope);
      const pages = shift.pages
        .filter((page) => scope.includes(page.pageLabel))
        .map((page) => ({ pageLabel: page.pageLabel, activeMinutes: page.activeMinutes, messages: page.messages }))
        .sort((left, right) => right.messages - left.messages);
      return {
        userId: shift.user.id,
        username: shift.user.username,
        startedAt: isoAt(shift.startedAt),
        endedAt: isoAt(shift.endedAt),
        ongoing: shift.ongoing,
        workedMinutes: shift.workedMinutes,
        pauses: shift.pauses.map((pause) => ({ from: isoAt(pause.from), to: isoAt(pause.to) })),
        lastInputAt: isoAt(shift.lastInputAt),
        lastBeatAt: isoAt(shift.lastBeatAt),
        pages,
        authoredMessages: pages.reduce((sum, page) => sum + page.messages, 0),
        date: dateOf(shift),
        salesNetMills: net(sales),
        overlapNetMills: net(sales.filter((sale) => sale.overlap)),
        sales: sales.length,
      };
    }),
    outside: outsideOf(world, scope, dayList, to, decided === null ? [] : [decided.sale]),
    // The demo agency counts by the one rule «чья продажа» from a fortnight ago, as Hub does since its switch.
    ruleFrom: addDays(today, -DEMO_RULE_FROM_DAYS),
    serverNow: now.toISOString(),
  };
}

type OutsideSale = ShiftSalesResponse["outside"]["sales"][number];

/** The latest day before today the owner gave a sale to a chatter who worked the window but not that day; null — none. */
function decidedWithoutShift(current: readonly DemoShift[], dayList: readonly string[], scope: readonly string[], to: number) {
  const pageLabel = scope[0];
  const fan = pageLabel === undefined ? undefined : demoFans(pageLabel)[0];
  if (pageLabel === undefined || fan === undefined) return null;
  const worked = DEMO_CHATTERS.filter((one) => current.some((shift) => shift.user.id === one.id));
  const days = dayList.filter((one) => mskMidnightOf(one) + 16 * 3_600_000 < to).slice(0, -1).reverse();
  const found = days.flatMap((day) => {
    const user = worked.find((one) => !current.some((shift) => shift.user.id === one.id && dateOf(shift) === day));
    return user === undefined ? [] : [{ day, user }];
  })[0];
  if (found === undefined) return null;
  const { day, user } = found;
  const sale: OutsideSale = {
    at: isoAt(mskMidnightOf(day) + 15 * 3_600_000 + 30 * 60_000), pageLabel, fanName: fanNameOf(fan), kind: "ppv", netMills: 45_000, visitBy: user.name, home: "person",
  };
  return { user, day, sale };
}

/**
 * The sales no shift held: the look-ins' and, between shifts, a renewal or a PPV bought at night or before a shift
 * starts — nobody's. By the sale's day and page, as the server.
 */
function outsideOf(
  world: ReturnType<typeof teamWorld>, scope: readonly string[], dayList: readonly string[], to: number, decided: readonly OutsideSale[],
): ShiftSalesResponse["outside"] {
  type Sale = OutsideSale;
  const sales: Sale[] = world.visits
    .flatMap((visit) => visit.sales.map((sale) => ({ sale, by: visit.user.username })))
    .filter(({ sale }) => scope.includes(sale.pageLabel) && dayList.includes(mskDay(sale.at)) && sale.at < to)
    .map(({ sale, by }): Sale => ({ at: isoAt(sale.at), pageLabel: sale.pageLabel, fanName: fanNameOf(sale.fan), kind: sale.kind, netMills: sale.netMills, visitBy: by, home: "visit" }));
  sales.push(...decided);
  for (const day of dayList) {
    const random = rng(`outside:${day}`);
    for (let index = intBetween(random, 0, 3); index > 0; index -= 1) {
      const pageLabel = pick(random, scope);
      const fans = demoFans(pageLabel);
      const at = mskMidnightOf(day) + intBetween(random, 2, 10) * 3_600_000 + intBetween(random, 0, 59) * 60_000;
      if (fans.length === 0 || at >= to) continue;
      const kind = pick(random, ["ppv", "subscription", "tip"] as const);
      sales.push({ at: isoAt(at), pageLabel, fanName: fanNameOf(pick(random, fans)), kind, netMills: pick(random, [8_000, 12_000, 19_200, 31_200, 40_000]), visitBy: null, home: "nobody" });
    }
  }
  sales.sort((left, right) => left.at.localeCompare(right.at));
  const sumOf = (list: readonly Sale[], home: Sale["home"]) => list.filter((sale) => sale.home === home).reduce((sum, sale) => sum + sale.netMills, 0);
  const of = (list: readonly Sale[]) => ({
    visitsNetMills: sumOf(list, "visit"),
    nobodyNetMills: sumOf(list, "nobody"),
    personNetMills: sumOf(list, "person"),
    potNetMills: 0,
    waitingNetMills: 0,
    decideNetMills: 0,
  });
  const total = (one: ReturnType<typeof of>) => one.visitsNetMills + one.nobodyNetMills + one.personNetMills;
  const labels = [...new Set(sales.map((sale) => sale.pageLabel))];
  return {
    ...of(sales),
    daily: dayList.map((date) => ({ date, ...of(sales.filter((sale) => mskDay(Date.parse(sale.at)) === date)) })),
    pages: labels.map((pageLabel) => ({ pageLabel, ...of(sales.filter((sale) => sale.pageLabel === pageLabel)) }))
      .sort((left, right) => total(right) - total(left)),
    sales,
  };
}

function mskMidnightOf(day: string): number {
  return Date.parse(`${day}T00:00:00Z`) - 3 * 3_600_000;
}

// ── «Команда»'s list and a card's «Работа» (`teamPeopleSummary`, `teamPersonShifts`): the window of «Смены», cut ─────

type PersonShiftsResponse = KernelOperationResponse<"teamPersonShifts">;
type PeopleSummaryResponse = KernelOperationResponse<"teamPeopleSummary">;
/** A shift's numbers as Hub stores them: the review's three and its replies. */
export type DemoShiftNumbers = NonNullable<PersonShiftsResponse["shifts"][number]["quality"]["value"]>;
type PeriodQuality = PersonShiftsResponse["quality"];

const perHourOf = (netMills: number, minutes: number) => (minutes === 0 ? null : Number((BigInt(netMills) * 60n) / BigInt(minutes)));

/** The period's numbers: the average of its finished shifts, as Hub's `averageShiftQuality`. */
function periodQualityOf(values: readonly DemoShiftNumbers[]): PeriodQuality {
  if (values.length === 0) return { status: "stored", value: null };
  const mean = (list: readonly number[]) => (list.length === 0 ? null : list.reduce((sum, value) => sum + value, 0) / list.length);
  const reply = mean(values.flatMap((value) => (value.replyMedianSeconds === null ? [] : [value.replyMedianSeconds])));
  return {
    status: "stored",
    value: {
      shifts: values.length,
      replyMedianSeconds: reply === null ? null : Math.round(reply),
      unansweredAtEnd: mean(values.map((value) => value.unansweredAtEnd)),
      aiUneditedShare: mean(values.flatMap((value) => (value.aiUneditedShare === null ? [] : [value.aiUneditedShare]))),
      replies: values.reduce((sum, value) => sum + value.replies, 0),
      repliesWithinHour: values.reduce((sum, value) => sum + value.repliesWithinHour, 0),
    },
  };
}

/** Who of a login is on shift now and when their last shift ended: the shifts only. */
function nowOf(world: ReturnType<typeof teamWorld>, userId: number, now: number): PersonShiftsResponse["now"] {
  const mine = world.shifts.filter((shift) => shift.user.id === userId && shift.startedAt < now);
  const going = mine.find((shift) => shift.ongoing) ?? null;
  const ended = mine.filter((shift) => !shift.ongoing && shift.endedAt > now - 7 * DAY).map((shift) => shift.endedAt);
  return {
    onShiftSince: going === null ? null : isoAt(going.startedAt),
    onShiftUserId: going === null ? null : userId,
    lastShiftEnd: ended.length === 0 ? null : isoAt(Math.max(...ended)),
    quietDays: 7,
  };
}

/** The demo's AI spend of a login over some days: steady, a few dollars a day of shifts. */
function aiSpendOf(userId: number, shifts: number): number {
  return shifts === 0 ? 0 : shifts * (1_200_000 + (userId % 7) * 180_000);
}

/** The window both reads cut, as «Смены» answers it, and each login's world shifts of it. */
function windowOf(request: DemoRequest, scope: readonly string[], days: number, until: string) {
  const sales = teamShiftSales(request, scope, days, until);
  const world = teamWorld(request.now);
  const worldShift = (userId: number, startedAt: string) => world.shifts.find((shift) => shift.user.id === userId && isoAt(shift.startedAt) === startedAt);
  const firstDay = sales.team.daily[0]?.date ?? until;
  const previous = {
    startsAt: isoAt(mskMidnightOf(addDays(firstDay, -days))),
    endsAt: isoAt(Date.parse(sales.to) - days * DAY),
    sameTime: Date.parse(sales.to) < mskMidnightOf(addDays(until, 1)),
  };
  const meta = (knownSince: string | null) => ({
    asOf: request.now.toISOString(), window: { from: sales.from, to: sales.to }, previous, ruleFrom: sales.ruleFrom ?? null, knownSince,
  });
  return { sales, world, worldShift, meta };
}

/** A card's «Работа» of one login (`teamPersonShifts`); null — no such chatter (Hub's 404). */
export function teamPersonShifts(
  request: DemoRequest, scope: readonly string[], viewerScope: readonly string[], days: number, until: string, userId: number,
  numbersOf: (shift: DemoShift) => DemoShiftNumbers,
): PersonShiftsResponse | null {
  const user = DEMO_CHATTERS.find((one) => one.id === userId);
  if (user === undefined) return null;
  const { sales, world, worldShift, meta } = windowOf(request, scope, days, until);
  const row = sales.chatters.find((one) => one.userId === userId);
  const shifts = sales.shifts.filter((shift) => shift.userId === userId).map((shift) => {
    const of = worldShift(userId, shift.startedAt);
    const list = of === undefined ? [] : salesIn(of, scope);
    return {
      userId,
      date: shift.date,
      startedAt: shift.startedAt,
      endedAt: shift.endedAt,
      ongoing: shift.ongoing,
      workedMinutes: shift.workedMinutes,
      pauses: shift.pauses,
      pages: shift.pages.map((page) => page.pageLabel),
      salesNetMills: shift.salesNetMills,
      overlapNetMills: shift.overlapNetMills,
      sales: shift.sales,
      perHourMills: perHourOf(shift.salesNetMills, shift.workedMinutes),
      quality: { status: shift.ongoing ? "live" as const : "stored" as const, value: of === undefined ? null : numbersOf(of) },
      saleList: list.map((sale) => ({ at: isoAt(sale.at), netMills: sale.netMills, kind: sale.kind, pageLabel: sale.pageLabel, fanName: fanNameOf(sale.fan), overlap: sale.overlap })),
    };
  });
  const shiftSalesNetMills = shifts.reduce((sum, shift) => sum + shift.salesNetMills, 0);
  const from = Date.parse(sales.from);
  const to = Date.parse(sales.to);
  const since = world.activitySince.get(userId);
  return {
    meta: meta(since !== undefined && Number.isFinite(since) ? isoAt(since) : null),
    person: { userId, username: user.username, role: user.role, state: "active", disabledAt: null, pages: user.pages.filter((page) => viewerScope.includes(page)) },
    now: nowOf(world, userId, request.now.getTime()),
    work: {
      shifts: row?.shifts ?? 0,
      workedMinutes: row?.workedMinutes ?? 0,
      salesNetMills: row?.salesNetMills ?? 0,
      perHourMills: perHourOf(shiftSalesNetMills, row?.workedMinutes ?? 0),
      shiftSalesNetMills,
      withoutShiftNetMills: (row?.salesNetMills ?? 0) - shiftSalesNetMills,
      overlapNetMills: row?.overlapNetMills ?? 0,
    },
    previous: row?.previous ?? null,
    quality: periodQualityOf(shifts.filter((shift) => !shift.ongoing).flatMap((shift) => (shift.quality.value === null ? [] : [shift.quality.value]))),
    shifts,
    visits: world.visits
      .filter((visit) => visit.user.id === userId && scope.includes(visit.pageLabel) && visit.startedAt >= from && visit.startedAt < to)
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((visit) => ({
        date: mskDay(Math.floor((visit.startedAt + visit.endedAt - 1) / 2)),
        startedAt: isoAt(visit.startedAt),
        endedAt: isoAt(visit.endedAt),
        workedMinutes: visit.workedMinutes,
        messages: visit.messages,
        salesNetMills: net(visit.sales),
        sales: visit.sales.length,
      })),
    withoutShift: [],
    ...(request.role === "owner" ? { ai: { status: "ready" as const, microUsd: row ? aiSpendOf(userId, row.shifts) : null } } : {}),
  };
}

/** «Команда»'s list (`teamPeopleSummary`): every chatter of the window, one line a person (one login each in the demo). */
export function teamPeopleSummary(
  request: DemoRequest, scope: readonly string[], days: number, until: string, numbersOf: (shift: DemoShift) => DemoShiftNumbers,
): PeopleSummaryResponse {
  const { sales, world, worldShift, meta } = windowOf(request, scope, days, until);
  const people: PeopleSummaryResponse["people"] = sales.chatters.map((row) => {
    const mine = sales.shifts.filter((shift) => shift.userId === row.userId);
    const shiftSalesNetMills = mine.reduce((sum, shift) => sum + shift.salesNetMills, 0);
    const done = mine.filter((shift) => !shift.ongoing).flatMap((shift) => {
      const of = worldShift(row.userId, shift.startedAt);
      return of === undefined ? [] : [numbersOf(of)];
    });
    return {
      personId: row.userId,
      personCode: null,
      userIds: [row.userId],
      now: nowOf(world, row.userId, request.now.getTime()),
      work: {
        shifts: row.shifts,
        workedMinutes: row.workedMinutes,
        salesNetMills: row.salesNetMills,
        perHourMills: perHourOf(shiftSalesNetMills, row.workedMinutes),
        shiftSalesNetMills,
        withoutShiftNetMills: row.salesNetMills - shiftSalesNetMills,
        overlapNetMills: row.overlapNetMills,
      },
      previous: row.previous,
      quality: periodQualityOf(done),
      ...(request.role === "owner" ? { ai: { status: "ready" as const, microUsd: aiSpendOf(row.userId, row.shifts) } } : {}),
    };
  });
  const values = people.flatMap((one) => (one.quality.value === null ? [] : [one.quality.value]));
  const median = (list: readonly number[]) => {
    if (list.length === 0) return null;
    const sorted = [...list].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  };
  const reply = median(values.flatMap((value) => (value.replyMedianSeconds === null ? [] : [value.replyMedianSeconds])));
  return {
    meta: meta(sales.knownSince),
    comparable: sales.previous !== null && people.some((one) => one.previous !== null),
    team: {
      replyMedianSeconds: reply === null ? null : Math.round(reply),
      unansweredAtEnd: median(values.flatMap((value) => (value.unansweredAtEnd === null ? [] : [value.unansweredAtEnd]))),
    },
    people,
  };
}
