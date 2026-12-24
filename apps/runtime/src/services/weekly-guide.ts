import type { WeeklyGuide } from "@agency_hub_core/contracts";
import type { ShiftSale } from "@agency_hub_core/db";
import { addDays, mondayOf, shiftReportDay } from "@agency_hub_core/look";
import { millsRoundedTo, millsToNumber } from "@agency_hub_core/shared";

import { perHour } from "./chatter-stats.ts";
import { scheduleSpansOf } from "./schedule-slots.ts";
import type { ShiftMoney } from "./team-shift-sales.ts";

/**
 * A suggestion, never a settlement. Feed this function only this person's shifts with the sales
 * already credited to those shifts by teamShiftSalesRead. A zero-sale shift still contributes its hours.
 */
const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const dollar = (n: number) => millsToNumber(millsRoundedTo(n, "dollar"));
const total = <T>(rows: readonly T[], get: (row: T) => number) => rows.reduce((sum, item) => sum + get(item), 0);
const iso = (ms: number) => new Date(ms).toISOString();

function percentile(values: number[], p = 0.5) {
  if (values.length === 0) return 0;
  const ordered = [...values].sort((a, b) => a - b);
  const position = (ordered.length - 1) * p;
  const left = Math.floor(position);
  return ordered[left]! + (ordered[Math.ceil(position)]! - ordered[left]!) * (position - left);
}

type Sale = Pick<ShiftSale, "pageLabel" | "occurredAt" | "netMills" | "kind" | "fanId">;
export interface GuideShift {
  userId: number;
  date: string;
  work: Pick<ShiftMoney["work"], "startedAt" | "endedAt" | "workedMinutes" | "ongoing" | "pages">;
  own: Sale[];
}

export type PageRun = { start: number; end: number; page: string };
export type Traffic = { page: string; at: number; chats: number };
type Slot = { start: number; end: number; runs: PageRun[]; floating?: boolean };
type Match = { shift: GuideShift; sales: Sale[]; offset: number };

/** Join overlapping pages before counting hours. Follow the journal at midnight, including Sunday nights. */
export function guideSlots(runs: PageRun[], monday: string): Slot[] {
  return scheduleSpansOf(runs).filter(({ start, end }) => mondayOf(shiftReportDay(start, end)) === monday)
    .map(({ start, end }) => ({
      start, end,
      runs: runs.filter((run) => run.start < end && run.end > start)
        .sort((a, b) => a.start - b.start || a.end - b.end || a.page.localeCompare(b.page)),
    }));
}

function matchingShifts(history: GuideShift[], slot: Slot, pages: string[]) {
  const close: Match[] = [];
  const covering: Match[] = [];
  const length = slot.end - slot.start;
  for (const shift of history) {
    const { startedAt, endedAt } = shift.work;
    if (!pages.every((page) => (shift.work.pages.get(page) ?? 0) > 0)) continue;
    // Bring the upcoming slot to the closest midnight-relative time in the past.
    const offset = Math.round((startedAt - slot.start) / DAY) * DAY;
    const start = slot.start + offset;
    const end = start + length;
    const duration = endedAt - startedAt;
    const overlap = Math.min(end, endedAt) - Math.max(start, startedAt);
    if (overlap < length * 0.6) continue;
    const match = { shift, offset, sales: shift.own.filter((sale) => pages.includes(sale.pageLabel)) };
    if (Math.abs(startedAt - start) <= 60 * MINUTE && duration <= length * 1.4) close.push(match);
    else if (duration > length && overlap >= length * 0.8) covering.push(match);
  }
  return close.length >= 4 || close.length >= covering.length ? close : covering;
}

function weeklyRates(matches: Match[]) {
  const weeks = new Map<string, { minutes: number; net: number }>();
  for (const { shift, sales } of matches) {
    const monday = mondayOf(shift.date);
    const week = weeks.get(monday) ?? { minutes: 0, net: 0 };
    week.minutes += shift.work.workedMinutes;
    week.net += total(sales, (s) => s.netMills);
    weeks.set(monday, week);
  }
  return [...weeks.values()].map(({ net, minutes }) => perHour(net, minutes) ?? 0);
}

/**
 * For a shorter slot or a page handed over early, apportion the bundle's usual night by time of purchase.
 * Smooth sparse sales with paying fans and incoming conversations in those same hours. A buyer counts once
 * per shift and page. With identical full shifts there is nothing to apportion.
 */
function exposure(matches: Match[], slot: Slot, traffic: Traffic[]) {
  const duration = (slot.end - slot.start) / MINUTE;
  const minutes = percentile(matches.map((m) => m.shift.work.workedMinutes));
  const span = percentile(matches.map((m) => (m.shift.work.endedAt - m.shift.work.startedAt) / MINUTE));
  const shortened = span > duration * 1.25;
  const fraction = shortened ? duration / span : 1;
  const expectedMinutes = Math.min(duration, Math.round(minutes * fraction));
  if (!shortened && slot.runs.every((run) => run.start === slot.start && run.end === slot.end)) {
    return { expectedMinutes, equivalent: expectedMinutes };
  }

  const pages = new Set(slot.runs.map((r) => r.page));
  let net = 0, part = 0, buyers = 0, partBuyers = 0, chats = 0, partChats = 0;
  for (const { sales, shift, offset } of matches) {
    const within = (page: string, at: number) => slot.runs.some((run) =>
      run.page === page && run.start + offset <= at && at < run.end + offset);
    const all = new Set<string>();
    const selected = new Set<string>();
    for (const sale of sales) {
      const at = sale.occurredAt.getTime();
      if (at < shift.work.startedAt || at >= shift.work.endedAt) continue;
      const key = sale.pageLabel + "/" + String(sale.fanId);
      net += sale.netMills;
      if (sale.fanId !== null) all.add(key);
      if (within(sale.pageLabel, at)) {
        part += sale.netMills;
        if (sale.fanId !== null) selected.add(key);
      }
    }
    buyers += all.size;
    partBuyers += selected.size;
    for (const row of traffic) {
      const center = row.at + 15 * MINUTE;
      if (center < shift.work.startedAt || center >= shift.work.endedAt || !pages.has(row.page)) continue;
      chats += row.chats;
      if (within(row.page, center)) partChats += row.chats;
    }
  }
  const share = (2 * (net > 0 ? part / net : fraction) + (buyers ? partBuyers / buyers : fraction)
    + (chats ? partChats / chats : fraction)) / 4;
  return { expectedMinutes, equivalent: Math.min(duration / fraction, minutes) * share };
}

type GuideSlot = WeeklyGuide["slots"][number];
function estimateSlot(history: GuideShift[], slot: Slot, traffic: Traffic[]) {
  const pages = [...new Set(slot.runs.map((r) => r.page))].sort();
  const matches = matchingShifts(history, slot, pages);
  const rates = weeklyRates(matches);
  const baseRate = percentile(rates);
  // A single paying fan returning for weeks is too fragile a basis for a graded target.
  const buyers = new Set(matches.flatMap(({ sales }) => sales.flatMap((s) => s.fanId === null ? [] : [s.fanId])));
  const reliable = matches.length >= 8 && rates.length >= 4 && baseRate > 0 && buyers.size >= 3;
  const rate = Math.min(baseRate * 1.05, percentile(rates, 0.6));
  // Three independent shifts must have reached this pace. A single windfall cannot set the next level.
  const recent = matches.slice(-10);
  const repeated = recent.length < 10 ? null : recent.map(({ sales, shift }) =>
    perHour(total(sales, (s) => s.netMills), shift.work.workedMinutes) ?? 0).sort((a, b) => b - a)[2]!;
  const stretchRate = repeated === null ? rate : Math.max(rate, Math.min(rate * 1.25, (rate + repeated) / 2));
  const { expectedMinutes, equivalent } = exposure(matches, slot, traffic);
  const estimate = (hour: number) => hour * equivalent / 60;
  const view: GuideSlot = {
    start: iso(slot.start), end: iso(slot.end), pages, expectedMinutes,
    ...(expectedMinutes && equivalent < expectedMinutes && slot.runs.some((run) => run.end < slot.end || run.start > slot.start)
      ? { coveragePercent: Math.round(100 * equivalent / expectedMinutes) } : {}),
    sample: matches.length, weeks: rates.length,
    rateMills: rates.length ? millsToNumber(baseRate) : null,
    growthRateMills: reliable ? millsToNumber(rate) : null,
    estimateMills: reliable ? dollar(estimate(rate)) : null,
  };
  return {
    slot, view, matches, reliable, base: estimate(baseRate), target: estimate(rate),
    repeated, stretchRate, stretch: estimate(stretchRate),
    low: estimate(percentile(rates, 0.25)), high: estimate(percentile(rates, 0.75)),
  };
}

const ppv = (s: Sale) => s.kind === "message_purchase" && s.netMills > 0;
type Comparison = NonNullable<WeeklyGuide["comparison"]>;

/** A real hour in the review, in minutes from its exact start. Exclude credits for purchases outside that shift. */
function highlight(recent: Match[]): Comparison["highlight"] {
  let best: Comparison["highlight"] = null;
  for (const { shift, sales } of recent) {
    const { startedAt, endedAt } = shift.work;
    const length = Math.ceil((endedAt - startedAt) / MINUTE);
    const purchases = sales.filter((s) => ppv(s) && +s.occurredAt >= startedAt && +s.occurredAt < endedAt);
    if (!purchases.length) continue;
    for (let from = 0; from < length; from += 5) {
      const to = Math.min(from + 60, length);
      const slice = purchases.filter((s) => +s.occurredAt >= startedAt + from * MINUTE && +s.occurredAt < startedAt + to * MINUTE);
      const netMills = total(slice, (s) => s.netMills);
      if (slice.length && (!best || slice.length > best.purchases || (slice.length === best.purchases && netMills > best.netMills))) {
        best = { userId: shift.userId, startedAt: iso(startedAt), fromMinute: from, toMinute: to, purchases: slice.length, netMills };
      }
      if (to === length) break;
    }
  }
  return best;
}

function comparisonOf(matches: Match[], pages: string[]): WeeklyGuide["comparison"] {
  if (matches.length < 10) return null;
  const period = (batch: Match[]) => {
    const minutes = total(batch, (m) => m.shift.work.workedMinutes);
    const purchases = batch.flatMap((m) => m.sales.filter(ppv));
    return {
      from: batch[0]!.shift.date, to: batch.at(-1)!.shift.date, shifts: batch.length,
      ppv: purchases.length, ppvPerHourMills: perHour(total(purchases, (s) => s.netMills), minutes) ?? 0,
    };
  };
  const recent = matches.slice(-5);
  return { pages, recent: period(recent), previous: period(matches.slice(-10, -5)), highlight: highlight(recent) };
}

type Estimate = ReturnType<typeof estimateSlot>;

/** Attendance is by distinct report day, including extended shifts which are not a fair hourly
 * benchmark. A split or second login on a day must not imply two days of availability. */
function forecastOf(options: Estimate[], history: GuideShift[]) {
  if (!options.length) return undefined;
  const byWeek = new Map<string, Set<string>>();
  for (const shift of history) {
    const { startedAt, endedAt, pages } = shift.work;
    if (!options.some(({ slot, view }) => {
      if (!view.pages.some((page) => pages.has(page))) return false;
      const offset = Math.round((startedAt - slot.start) / DAY) * DAY;
      const overlap = Math.min(endedAt, slot.end + offset) - Math.max(startedAt, slot.start + offset);
      return overlap >= (slot.end - slot.start) / 2;
    })) continue;
    const week = mondayOf(shift.date);
    const days = byWeek.get(week) ?? new Set<string>();
    days.add(shift.date);
    byWeek.set(week, days);
  }
  if (byWeek.size < 4) return undefined;
  const weeklyCounts = [...byWeek.values()].map((days) => days.size);
  const availableDays = new Set(options.map(({ slot }) => shiftReportDay(slot.start, slot.end))).size;
  const shifts = Math.min(availableDays, Math.max(1, Math.round(percentile(weeklyCounts) * availableDays / 7)));
  const weight = shifts / availableDays;
  const first = options[0]!.view;
  const uniform = options.every(({ view }) => view.rateMills === first.rateMills
    && view.growthRateMills === first.growthRateMills && view.pages.join() === first.pages.join());
  const forecast: NonNullable<WeeklyGuide["forecast"]> = {
    shifts, weeklyCounts, availableDays,
    minutes: Math.round(weight * total(options, ({ slot }) => (slot.end - slot.start) / MINUTE)),
    expectedMinutes: Math.round(weight * total(options, ({ view }) => view.expectedMinutes)),
    pages: [...new Set(options.flatMap(({ view }) => view.pages))].sort(),
    perShiftMills: options.every((s) => s.reliable) ? dollar(total(options, (s) => s.target) / availableDays) : null,
    sample: new Set(options.flatMap((s) => s.matches.map((m) => m.shift))).size,
    rateMills: uniform ? first.rateMills : null, growthRateMills: uniform ? first.growthRateMills : null,
  };
  return forecast;
}

/** A read beside the rolling personal goals. The automatic week is always Monday to Sunday in Moscow. */
export function weeklyGuide(input: {
  monday: string; slots: Slot[]; flexible: boolean; history: GuideShift[]; traffic: Traffic[];
  leaves?: WeeklyGuide["leaves"]; swaps?: WeeklyGuide["swaps"];
}): WeeklyGuide {
  const { monday, flexible } = input;
  const since = addDays(monday, -42);
  const history = input.history.filter((s) =>
    s.date >= since && s.date < monday && !s.work.ongoing && s.work.workedMinutes > 0)
    .sort((a, b) => a.work.startedAt - b.work.startedAt);
  const weeks = new Map<string, number>();
  for (const shift of history) {
    const key = mondayOf(shift.date);
    weeks.set(key, (weeks.get(key) ?? 0) + total(shift.own, (s) => s.netMills));
  }
  const sums = [...weeks.values()];
  const estimates = input.slots.map((slot) => estimateSlot(history, slot, input.traffic));
  const typical = [...estimates].sort((a, b) => b.matches.length - a.matches.length)[0];
  const floating = (s: Estimate) => s.slot.floating ?? flexible;
  const options = estimates.filter(floating);
  const forecast = forecastOf(options, history);
  const projected = options.length === 0 || !!forecast;
  const weight = forecast ? forecast.shifts / forecast.availableDays : 1;
  const sum = (get: (s: Estimate) => number) => total(estimates, (s) => get(s) * (floating(s) ? weight : 1));
  const enough = estimates.length > 0 && projected && estimates.every((s) => s.reliable);
  const base = sum((s) => s.base);
  const target = sum((s) => s.target);
  const point = enough && dollar(target) > 0;
  const next = dollar(sum((s) => s.stretch));
  const same = typical && estimates.every((s) => s.repeated === typical.repeated && s.stretchRate === typical.stretchRate);
  const stretch = point && next > dollar(target) && typical ? {
    targetMills: next,
    repeatedRateMills: same && typical.repeated !== null ? millsToNumber(typical.repeated) : null,
    rateMills: same ? millsToNumber(typical.stretchRate) : null,
  } : undefined;
  const comparable = projected && estimates.every((s) => s.view.weeks >= 2);
  // For a new page or a single cover, never assign an entire week's earnings to a few hours.
  const priorHours = percentile([...weeks.keys()].map((key) => total(
    history.filter((s) => mondayOf(s.date) === key), (s) => s.work.endedAt - s.work.startedAt,
  )));
  const hoursRatio = priorHours ? sum((s) => s.slot.end - s.slot.start) / priorHours : 1;
  const scale = projected ? hoursRatio : Math.min(1, hoursRatio);
  const low = comparable ? sum((s) => s.low) : percentile(sums, 0.25) * scale;
  const high = comparable ? sum((s) => s.high) : percentile(sums, 0.75) * scale;
  const range = !point && estimates.length && sums.length >= 2 && dollar(high) > dollar(low)
    ? { lowMills: dollar(low), highMills: dollar(high) } : null;
  return {
    from: monday, to: addDays(monday, 6), flexible: options.length > 0,
    mode: !estimates.length ? "no_schedule" : point ? "target" : range ? "range" : "learning",
    baseMills: point ? dollar(base) : null, targetMills: point ? dollar(target) : null, range,
    forecast, stretch, leaves: input.leaves, swaps: input.swaps,
    bestWeekMills: sums.length === 6 ? Math.max(...sums) : null,
    slots: estimates.filter((s) => !floating(s)).map((s) => s.view),
    comparison: typical ? comparisonOf(typical.matches, typical.view.pages) : null,
  };
}
