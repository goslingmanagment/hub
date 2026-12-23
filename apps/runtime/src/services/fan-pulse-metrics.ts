import { shiftReviewMedian, type FanPulseMetrics } from "@agency_hub_core/contracts";
import type { PulseAccount, PulseEvent, PulsePayment } from "@agency_hub_core/db";
import { millsToNumber, sumMills } from "@agency_hub_core/shared";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const dayIndex = (at: number) => Math.floor((at + 3 * HOUR) / DAY);
/** The Moscow midnight the day of `at` began with. */
export const midnightOf = (at: number) => dayIndex(at) * DAY - 3 * HOUR;
export const ms = (value: string | Date | null | undefined) => value ? new Date(value).getTime() : 0;
export const iso = (value: number) => value ? new Date(value).toISOString() : null;
const distinct = (dates: number[]) => [...new Set(dates.map(dayIndex))];
const p75 = (data: number[]) => [...data].sort((a, b) => a - b)[Math.ceil(data.length * 0.75) - 1]!;

/** Anchor the baseline to the last observed day, not the clock that moves while someone is silent. */
export function cadence(times: number[], length = 90) {
  const anchor = times.at(-1) ?? 0;
  const days = distinct(times.filter((at) => at >= anchor - length * DAY));
  const tail = days.slice(-10);
  const gaps = tail.slice(1).map((d, i) => d - tail[i]!);
  const median = gaps.length >= 3 ? shiftReviewMedian(gaps) : null;
  const upper = median ? p75(gaps) : null;
  const regular = days.length >= 7 && median !== null && upper !== null && upper <= median + 1;
  return { days, gaps, median, upper, regular };
}

export function breaksRhythm(age: number, median: number | null) {
  return median !== null && age >= 3 && age > median && age <= 60;
}

export type Episode = { sent: number; sender: string; mixed: boolean; gap: number; reply: number | null };

/** A first individual approach consumes the silence, even if unsigned or paid. A link, mass
 * send or competing approach before a reply makes the result uninterpretable. */
export function episodes(events: readonly PulseEvent[], now: number) {
  let fan = 0, prior = 0, tried = false, fundraiser = 0;
  let trial: Episode | null = null;
  const observed: Episode[] = [];
  function finish() {
    if (trial && trial.sent + 2 * DAY <= now) observed.push(trial);
    trial = null;
  }
  for (const [at, kind, author, , priced, pending, empty, linked] of events) {
    if (at > now) break;
    if (trial && at > trial.sent + 2 * DAY) finish();
    if (kind === "in") {
      if (trial) {
        if (pending || at <= trial.sent) trial.mixed = true;
        else trial.reply = at;
        finish();
      }
      prior = fan = at;
      tried = false;
    } else if (kind === "out") {
      if (trial) {
        if (pending || priced || linked || author !== trial.sender || at - prior >= 6 * HOUR) trial.mixed = true;
      } else if (fan && !tried && at - prior >= 2 * DAY) {
        tried = true;
        if (author && !priced && !pending && !empty) {
          trial = { sent: at, sender: author, mixed: linked || fundraiser > fan && at - fundraiser <= 2 * DAY,
            gap: at - fan, reply: null };
        }
      }
      prior = at;
    } else {
      if (trial) trial.mixed = true;
      if (kind === "tip") prior = at;
      if (kind === "fundraiser") fundraiser = at;
    }
  }
  finish();
  return observed;
}

export function restarts(events: readonly PulseEvent[], now: number) {
  const clean = episodes(events, now).filter((trial) => !trial.mixed);
  return { restarts: clean.length, answered: clean.filter((trial) => trial.reply !== null).length };
}

function timing(events: PulseEvent[], now: number, truncated: boolean) {
  const starts = new Map<number, number>();
  const answered: [number, number][] = [];
  let previous = truncated ? events[0]?.[0] ?? 0 : 0;
  let pending = 0;
  for (const [at, kind] of events) {
    // A reply to a campaign is not evidence that the fan initiated the session.
    // The link cannot end their outstanding turn or affect team response times.
    if (kind === "fundraiser") { previous = at; continue; }
    if (kind === "in") {
      if (at - previous >= 6 * HOUR && at >= now - 90 * DAY) starts.set(dayIndex(at), Math.floor(at / HOUR + 3) % 24);
      if (!pending) pending = at;
    } else if (kind === "out") {
      if (pending && at > pending) answered.push([pending, at]);
      pending = 0;
    } else continue;
    previous = at;
  }
  const waits = new Map<number, number>();
  const end = pending || now;
  for (const [start, finish] of answered) {
    const day = dayIndex(start);
    if (finish >= end || day >= dayIndex(end) || day < dayIndex(end) - 90) continue;
    waits.set(day, Math.max(waits.get(day) ?? 0, finish - start));
  }
  const hours = [...starts.values()].slice(-24).reverse();
  const best = Array.from({ length: 24 }, (_, hour) => {
    const distance = Math.abs((hour + 2) % 24 - (hours[0] ?? 0));
    return { hour, hits: hours.filter((h) => (h - hour + 24) % 24 < 4).length, distance: Math.min(distance, 24 - distance) };
  }).sort((a, b) => b.hits - a.hits || a.distance - b.distance || a.hour - b.hour)[0]!;
  return {
    pendingSince: iso(pending),
    usualReplyMinutes: waits.size >= 8 ? Math.max(1, Math.round(p75([...waits.values()]) / 60_000)) : null,
    startDays: hours.length, hourHits: best.hits, hour: hours.length >= 8 && 2 * best.hits >= hours.length ? best.hour : null,
    initiated: [...starts.keys()],
  };
}

function money(payments: PulsePayment[], a: PulseAccount, now: number) {
  const buys = payments.filter((p) => ["message_purchase", "tip", "post_purchase"].includes(p[1])).map((p) => p[0]);
  const last = buys.at(-1) ?? 0;
  const pay = cadence(buys, 120);
  const payDays = distinct(buys.filter((t) => t > now - 60 * DAY)).length;
  const payThreshold = pay.median && payDays >= 4 ? Math.max(7, 2 * pay.median, (pay.upper ?? 0) + 1) : null;
  const tips = payments.filter((p) => p[1] === "tip");
  const sum = (items: PulsePayment[]) => millsToNumber(sumMills(items.map((item) => item[2])));
  return {
    payMedian: pay.median, payDays, payThreshold, lastPurchase: iso(last),
    payDrop: !a.reversal && payThreshold !== null && now - last >= payThreshold * DAY,
    spend30Mills: sum(payments.filter(([at]) => at > now - 30 * DAY)),
    prior30Mills: sum(payments.filter(([at]) => at > now - 60 * DAY && at <= now - 30 * DAY)),
    tip7Mills: sum(tips.filter(([at]) => at > now - 7 * DAY)),
    lastTipMills: tips.length ? millsToNumber(tips.at(-1)![2]) : null,
    support: tips.findLast((p) => p[3])?.[0] ?? 0,
  };
}

function weeks(dates: number[], today: number): [number, number, number] {
  const week = (n: number) => dates.filter((day) => day < today - n * 7 && day >= today - (n + 1) * 7).length;
  return [week(2), week(1), week(0)];
}

export function cadenceLimits(measured: ReturnType<typeof cadence>, today: number, question: boolean) {
  const { days, median, upper, regular } = measured;
  const active28 = days.filter((d) => d >= today - 27).length;
  const m = median ?? 0;
  const baseDays = regular ? Math.max(3, Math.ceil(1.5 * m), upper! + 1) : Math.max(5, Math.ceil(m + 1));
  const earlyDays = Math.max(2, Math.floor(m) + 1, baseDays - 2);
  const careDays = Math.max(baseDays + 2, Math.ceil(2 * m));
  const contactDays = active28 >= 7 && m <= 3 && !question ? earlyDays : baseDays;
  return { active28, baseDays, earlyDays, careDays, contactDays };
}

export function measurePulse(a: PulseAccount, events: PulseEvent[], inputs: number[], now: number, truncated: boolean, question: boolean) {
  const rhythm = cadence(inputs);
  const { days, gaps, median, regular, upper } = rhythm;
  const { initiated, ...time } = timing(events, now, truncated);
  const today = dayIndex(now);
  const { active28, baseDays, earlyDays, careDays, contactDays } = cadenceLimits(rhythm, today, question);
  const starts = weeks(initiated, today);
  const [a1, a2, active] = weeks(days, today);
  const [s1, s2, current] = starts;
  const declining = active >= 1 && Math.min(a1, a2) >= 2 && a1 + a2 >= 6 && s1 + s2 >= 4 && 4 * current <= s1 + s2;
  const payments = (a.payments ?? []).filter((p) => p[0] <= now && millsToNumber(p[2]) > 0);
  const { payMedian, support, ...spend } = money(payments, a, now);
  const clean = episodes(events, now).filter((e) => !e.mixed);
  const hits = clean.filter((e) => e.reply !== null);
  const hours = (data: number[]) => Math.round(shiftReviewMedian(data)! / HOUR);
  const metrics: FanPulseMetrics = {
    days: days.length, active28, upper, regular, starts, declining, baseDays, earlyDays, careDays, contactDays, ...time, ...spend,
    returnGapHours: hits.length >= 3 ? hours(hits.map((e) => e.gap)) : null,
    replyHours: hits.length ? hours(hits.map((e) => e.reply! - e.sent)) : null,
  };
  // Keep the promised review date still as active days fall out of the rolling display.
  const atLast = cadenceLimits(rhythm, days.at(-1) ?? today, question);
  return { gaps, median, metrics, support, payMedian, payments, restarts: clean.length, answered: hits.length, atLast };
}
