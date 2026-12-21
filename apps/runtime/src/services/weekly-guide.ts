import type { WeeklyGuide } from "@agency_hub_core/contracts";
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

type Sale = Pick<ShiftMoney["own"][number], "pageLabel" | "occurredAt" | "netMills" | "kind" | "fanId">;
export interface GuideShift {
  userId: number;
  date: string;
  work: Pick<ShiftMoney["work"], "startedAt" | "endedAt" | "workedMinutes" | "ongoing" | "pages">;
  own: Sale[];
}

export type PageRun = { start: number; end: number; page: string };
export type Traffic = { page: string; at: number; chats: number };
type Slot = { start: number; end: number; runs: PageRun[] };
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
  const { expectedMinutes, equivalent } = exposure(matches, slot, traffic);
  const estimate = (hour: number) => hour * equivalent / 60;
  const view: GuideSlot = {
    start: iso(slot.start), end: iso(slot.end), pages, expectedMinutes,
    sample: matches.length, weeks: rates.length,
    rateMills: rates.length ? millsToNumber(baseRate) : null,
    growthRateMills: reliable ? millsToNumber(rate) : null,
    estimateMills: reliable ? dollar(estimate(rate)) : null,
  };
  return {
    view, matches, reliable, base: estimate(baseRate), target: estimate(rate),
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

/** A read beside the rolling personal goals. The automatic week is always Monday to Sunday in Moscow. */
export function weeklyGuide(input: {
  monday: string; slots: Slot[]; flexible: boolean; history: GuideShift[]; traffic: Traffic[];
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
  const enough = estimates.length > 0 && estimates.every((s) => s.reliable) && !flexible;
  const base = total(estimates, (s) => s.base);
  const target = total(estimates, (s) => s.target);
  const point = enough && dollar(target) > 0;
  // Unknown weekdays do not mean seven shifts. Use the person's observed working weeks for a range only.
  const comparable = !flexible && estimates.every((s) => s.view.weeks >= 2);
  // On a new set of pages, scale the provisional band by the actual planned hours. Never assign
  // a whole week's earnings to a single cover just because it has no comparable page history yet.
  const priorHours = percentile([...weeks.keys()].map((key) => total(
    history.filter((s) => mondayOf(s.date) === key), (s) => s.work.endedAt - s.work.startedAt,
  )));
  const scale = flexible || !priorHours ? 1 : total(input.slots, (slot) => slot.end - slot.start) / priorHours;
  const low = comparable ? total(estimates, (s) => s.low) : percentile(sums, 0.25) * scale;
  const high = comparable ? total(estimates, (s) => s.high) : percentile(sums, 0.75) * scale;
  const range = !point && estimates.length && sums.length >= 2 && dollar(high) > dollar(low)
    ? { lowMills: dollar(low), highMills: dollar(high) } : null;
  return {
    from: monday, to: addDays(monday, 6), flexible,
    mode: !estimates.length ? "no_schedule" : point ? "target" : range ? "range" : "learning",
    baseMills: point ? dollar(base) : null, targetMills: point ? dollar(target) : null, range,
    bestWeekMills: sums.length === 6 ? Math.max(...sums) : null,
    slots: flexible ? [] : estimates.map((s) => s.view),
    comparison: typical ? comparisonOf(typical.matches, typical.view.pages) : null,
  };
}
