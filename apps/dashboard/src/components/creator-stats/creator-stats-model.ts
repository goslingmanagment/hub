import type { CreatorStatsOverviewResponse } from "@agency_hub_core/contracts";
import { millsDividedBy, type Mills } from "@agency_hub_core/shared";
import { addDays } from "@agency_hub_core/ui/moscow";

import { businessDateRange } from "@/components/charts/scale";
import { formatBusinessDateShort, formatDuration, formatSeconds } from "@/lib/format";

// The shapes «Статистика» draws, built from Fansly's own answers. Fansly sends a
// row only for a day with activity: inside the span Hub has read, a day without a
// row is a zero; before it, the day is unknown (null, drawn as a gap) — never a
// zero nobody measured.

export type CreatorStats = CreatorStatsOverviewResponse;

/** The surfaces as the owner reads them (map §5: 0 For You, 1 Timeline, 2
 *  Suggestions, 3 Search, 4 Other). A code this build cannot name is shown, so a
 *  change on Fansly's side never looks like a drop. */
export const SOURCE_LABELS: Readonly<Record<number, string>> = {
  0: "For You",
  1: "Лента подписок",
  2: "Рекомендации",
  3: "Поиск",
  4: "Другое",
};

/** The colour belongs to the source, never to its place in a list (DL §8). */
export const SOURCE_COLORS: Readonly<Record<number, string>> = {
  0: "var(--color-chart-aqua)",
  1: "var(--color-chart-blue)",
  2: "var(--color-chart-violet)",
  3: "var(--color-chart-orange)",
  4: "var(--color-chart-magenta)",
};

export function sourceLabel(source: number): string {
  return SOURCE_LABELS[source] ?? `Источник ${source}`;
}

export function sourceColor(source: number): string {
  return SOURCE_COLORS[source] ?? "var(--color-text-muted)";
}

/** On profile visits source 1 is more than the subscribers' feed: direct visits
 *  (a link from outside, the address typed) come under it too. */
export const PROFILE_SOURCE_LABELS: Readonly<Record<number, string>> = {
  ...SOURCE_LABELS,
  1: "Прямые и лента",
};

export function profileSourceLabel(source: number): string {
  return PROFILE_SOURCE_LABELS[source] ?? `Источник ${source}`;
}

/** «Все» is no one source: its own colour, never source 1's blue. */
export const ALL_SOURCES_COLOR = "var(--color-accent)";

/** Video and photo views as one number («Просмотры» everywhere); null when the row carries neither. */
export function rowTotalViews(row: { views: number | null; imageViews?: number | null | undefined }): number | null {
  const images = row.imageViews ?? null;
  if (row.views === null && images === null) return null;
  return (row.views ?? 0) + (images ?? 0);
}

/** Fansly's revenue types (the server's labels), in the owner's words. */
const REVENUE_TYPE_LABELS: Readonly<Record<string, string>> = {
  media: "Платные медиа",
  media_sets: "Наборы медиа",
  tips: "Чаевые",
  locked_text: "Платный текст",
  stream_tickets: "Билеты на стримы",
  subscriptions: "Подписки",
  referrals: "Рефералы",
  refund: "Возвраты",
  internal_transfer: "Внутренние переводы",
  subscription_payment_credit: "Зачёт оплаты подписки",
  balance_purchase: "Пополнение баланса",
  canceled_payout_refund: "Возврат отменённой выплаты",
  leaderboard_prize_money: "Призы рейтинга",
  gift_code_claim: "Подарочные коды",
  promotional_credit: "Промо-начисления",
  crypto_balance_purchase: "Пополнение криптовалютой",
  product_order: "Заказы товаров",
};

/** A revenue type's name; a code this build cannot name reads «Другой вид». */
export function revenueTypeLabel(typeLabel: string): string {
  return REVENUE_TYPE_LABELS[typeLabel] ?? "Другой вид";
}

/* A type's colour belongs to the TYPE, never to its place in this window's list:
 * a period without tips must not repaint subscriptions. Refunds are muted; the
 * rest share «Прочее». */
const TYPE_COLORS: Readonly<Record<string, string>> = {
  subscriptions: "var(--color-chart-blue)",
  tips: "var(--color-chart-orange)",
  media: "var(--color-chart-aqua)",
  media_sets: "var(--color-chart-violet)",
  locked_text: "var(--color-chart-magenta)",
  stream_tickets: "var(--color-chart-lime)",
  refund: "var(--color-text-muted)",
};
export const OTHER_TYPE_COLOR = "var(--color-chart-compare)";

export function revenueTypeColor(typeLabel: string): string {
  return TYPE_COLORS[typeLabel] ?? OTHER_TYPE_COLOR;
}

const MONTHS = [
  "Январь", "Февраль", "Март", "Апрель", "Май", "Июнь",
  "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь",
];

/** «Октябрь 2026». */
export function formatMonth(year: number, month: number): string {
  const name = MONTHS[month - 1];
  return name === undefined ? `${year}-${String(month).padStart(2, "0")}` : `${name} ${year}`;
}

/** Watch time: «669 ч 30 мин», «47 мин», under a minute «40 с». Never «669,5 ч». */
export function formatWatchTime(ms: number): string {
  const seconds = Math.abs(ms) / 1_000;
  const sign = ms < 0 ? "−" : "";
  if (seconds < 60) return `${sign}${formatSeconds(seconds)}`;
  const minutes = Math.round(seconds / 60);
  // «4 559 ч 7 мин»: the hours grouped like every other count.
  if (minutes < 60 * 1000) return `${sign}${formatDuration(minutes)}`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `${sign}${hours.toLocaleString("ru-RU")} ч${rest > 0 ? ` ${rest} мин` : ""}`;
}

/** A UTC day of Fansly as a date: «3 нояб.». */
export function formatStatsDay(day: string): string {
  return /^\d{4}-\d{2}-\d{2}/.test(day) ? formatBusinessDateShort(day.slice(0, 10)) : day;
}

/** «5 окт. – 3 нояб.», «21–27 окт.»; with the years when the span leaves the current year. */
export function formatStatsRange(fromDay: string, toDay: string, now = new Date()): string {
  const year = String(now.getUTCFullYear());
  const from = formatStatsDay(fromDay);
  const to = formatStatsDay(toDay);
  if (!fromDay.startsWith(year) || !toDay.startsWith(year)) {
    return `${from} ${fromDay.slice(0, 4)} – ${to} ${toDay.slice(0, 4)}`;
  }
  if (fromDay === toDay) return to;
  if (fromDay.slice(0, 7) === toDay.slice(0, 7)) return `${from.split(" ")[0]}–${to}`;
  return `${from} – ${to}`;
}

/** A UTC day with its year when the year is not the current one: «3 нояб.», «28 дек. 2025». */
export function formatStatsDayYear(day: string, now = new Date()): string {
  const short = formatStatsDay(day);
  return day.startsWith(String(now.getUTCFullYear())) ? short : `${short} ${day.slice(0, 4)}`;
}

/** Today's UTC day, Fansly's. */
export function todayUtc(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** The window ends today (UTC): its last day is still counting. */
export function windowOpen(window: { toDay: string }, now = new Date()): boolean {
  return window.toDay === todayUtc(now);
}

/** An hour of Fansly on the Moscow clock: «3 нояб., 15:00». */
const HOUR_FORMAT = new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Moscow" });
const HOUR_DAY_FORMAT = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", timeZone: "Europe/Moscow" });

export function formatStatsHour(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  return `${HOUR_DAY_FORMAT.format(at)}, ${HOUR_FORMAT.format(at)}`;
}

/** The day or hour that has not ended yet: its number will still grow. */
export function bucketInProgress(bucketStart: string, periodMs: number, now = Date.now()): boolean {
  const start = Date.parse(bucketStart.length === 10 ? `${bucketStart}T00:00:00Z` : bucketStart);
  return Number.isFinite(start) && start + periodMs > now;
}

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
export const IN_PROGRESS_NOTE = "День ещё идёт, число вырастет.";
export const HOUR_IN_PROGRESS_NOTE = "Час ещё идёт, число вырастет.";

/** A chart row of a day (UTC) that is still counting: its bar is drawn pale. */
export function dayUnfinished(row: Record<string, unknown>): boolean {
  return typeof row.bucketStart === "string" && bucketInProgress(row.bucketStart, DAY_MS);
}

/** A chart row of an hour that is still counting. */
export function hourUnfinished(row: Record<string, unknown>): boolean {
  return typeof row.bucketStart === "string" && bucketInProgress(row.bucketStart, HOUR_MS);
}

/** Every UTC day of the answer's window. */
export function windowDays(stats: { window: { fromDay: string; toDay: string } }): string[] {
  return businessDateRange(stats.window.fromDay, stats.window.toDay);
}

/** The UTC day `days` before or after `day`: calendar arithmetic, the same for a UTC and a Moscow day. */
export const shiftDay = addDays;

export interface StatsWindow {
  fromDay: string;
  toDay: string;
  days: number;
}

/** The window a period of `days` will show, before the server says it: the last
 *  `days` UTC days up to today. */
export function expectedWindow(days: number, now = new Date()): StatsWindow {
  const toDay = now.toISOString().slice(0, 10);
  return { fromDay: shiftDay(toDay, -(days - 1)), toDay, days };
}

/** The window just before, of the same length. */
export function previousWindow(window: StatsWindow): { fromDay: string; toDay: string } {
  return { fromDay: shiftDay(window.fromDay, -window.days), toDay: shiftDay(window.fromDay, -1) };
}

type CoverageRow = { scopeRef: string; oldestCapturedAt: string | null; newestCapturedAt: string | null; updatedAt: string };

/**
 * The family of a coverage scope, its lane dropped: `steady:series:views:day` →
 * `series:views:day`, `steady:summary:30d` → `summary`, `steady:geo:0` → `geo`,
 * `history:tags:1:0` → `tags`.
 */
export function scopeFamily(scopeRef: string): string {
  const bare = scopeRef.replace(/^(steady|history):/, "");
  const parts = bare.split(":");
  return parts[0] === "series" ? parts.slice(0, 3).join(":") : parts[0] ?? bare;
}

function isHistory(scopeRef: string): boolean {
  return scopeRef.startsWith("history:");
}

/**
 * The first day Hub has read for a family (`series:revenue:day`, `summary`, `geo`…),
 * over its steady and history scopes; null: never read. One floor, never ranges:
 * the steady lane keeps only its last 14 days in the coverage, so the days between
 * the history's end and the steady's start are read though no row says so.
 */
export function coveredFrom(holder: { coverage: readonly CoverageRow[] }, family: string): string | null {
  let oldest: string | null = null;
  for (const row of holder.coverage) {
    if (scopeFamily(row.scopeRef) !== family || row.oldestCapturedAt === null) continue;
    const day = row.oldestCapturedAt.slice(0, 10);
    if (oldest === null || day < oldest) oldest = day;
  }
  return oldest;
}

/** First captured instant (ms) for a coverage family; null: never read. */
function coveredFromAt(holder: { coverage: readonly CoverageRow[] }, family: string): number | null {
  let oldest: number | null = null;
  for (const row of holder.coverage) {
    if (scopeFamily(row.scopeRef) !== family || row.oldestCapturedAt === null) continue;
    const at = Date.parse(row.oldestCapturedAt);
    if (Number.isFinite(at) && (oldest === null || at < oldest)) oldest = at;
  }
  return oldest;
}

/** A family the tab needs fresh, how often Hub reads it, and its name in a notice. */
export interface CadenceEntry {
  family: string;
  label: string;
  everyMs: number;
}

/** Fansly is read on a rhythm; three hours past it, something is wrong with the collection. */
export const FRESHNESS_GRACE_MS = 3 * 3_600_000;

export const MAIN_CADENCE: readonly CadenceEntry[] = [
  { family: "series:views:day", label: "просмотры", everyMs: 3_600_000 },
  { family: "series:profile:day", label: "визиты профиля", everyMs: 3_600_000 },
  { family: "series:follows:day", label: "фолловеры", everyMs: 3_600_000 },
  { family: "series:subscriptions:day", label: "подписки", everyMs: 3_600_000 },
  { family: "series:revenue:day", label: "доход", everyMs: 3_600_000 },
  { family: "summary", label: "сводка Fansly", everyMs: 3_600_000 },
];

export const INCOME_CADENCE: readonly CadenceEntry[] = [
  { family: "series:revenue:day", label: "доход", everyMs: 3_600_000 },
];

export const AUDIENCE_CADENCE: readonly CadenceEntry[] = [
  { family: "geo", label: "страны", everyMs: 6 * 3_600_000 },
  { family: "tags", label: "теги", everyMs: 6 * 3_600_000 },
  { family: "active_hours", label: "часы просмотров", everyMs: 24 * 3_600_000 },
  { family: "benchmarks", label: "досмотр по длине", everyMs: 24 * 3_600_000 },
  { family: "media_shown", label: "показы медиа", everyMs: 3_600_000 },
];

export interface Freshness {
  /** When Hub last read anything of the tab (the newest steady read). */
  updatedAt: string | null;
  /** The families read longer ago than their rhythm and three hours. */
  stale: Array<{ family: string; label: string; updatedAt: string }>;
  /** How many of the tab's families Hub has read at all (all of them stale: the whole tab is). */
  read: number;
}

/**
 * How fresh a tab is, family by family. A family's freshness is its newest steady
 * read (an abandoned old scope beside fresh ones is not a stale family); a history
 * read never hides a stalled steady one. A family never read is not stale here:
 * the tab says «ещё не собирал» on its own.
 */
export function freshness(coverage: readonly CoverageRow[], cadence: readonly CadenceEntry[], now = Date.now()): Freshness {
  let updatedAt: string | null = null;
  let read = 0;
  const stale: Freshness["stale"] = [];
  for (const entry of cadence) {
    let newest: string | null = null;
    for (const row of coverage) {
      if (isHistory(row.scopeRef) || scopeFamily(row.scopeRef) !== entry.family) continue;
      if (newest === null || row.updatedAt > newest) newest = row.updatedAt;
    }
    if (newest === null) continue;
    read += 1;
    if (updatedAt === null || newest > updatedAt) updatedAt = newest;
    if (now - Date.parse(newest) > entry.everyMs + FRESHNESS_GRACE_MS) stale.push({ family: entry.family, label: entry.label, updatedAt: newest });
  }
  return { updatedAt, stale, read };
}

/** The cadence of «Главное»: the summary only for Fansly's own three periods. */
export function mainCadence(days: number): readonly CadenceEntry[] {
  return days > 90 ? MAIN_CADENCE.filter((entry) => entry.family !== "summary") : MAIN_CADENCE;
}

export type DayPoint = { bucketStart: string } & Record<string, number | null | string>;

/**
 * One point a day with one key per series: the sum of `value` over the rows of
 * that day and key; 0 for a read day without rows, null before `from`.
 */
export function pivotDays<R extends { day: string }>(
  days: readonly string[],
  rows: readonly R[],
  keyOf: (row: R) => string,
  valueOf: (row: R) => number | null,
  keys: readonly string[],
  from: string | null,
): DayPoint[] {
  const sums = new Map<string, number>();
  const daysWithRows = new Set<string>();
  for (const row of rows) {
    daysWithRows.add(row.day);
    const value = valueOf(row);
    if (value === null) continue;
    const at = `${row.day}|${keyOf(row)}`;
    sums.set(at, (sums.get(at) ?? 0) + value);
  }
  return days.map((day) => {
    const point: DayPoint = { bucketStart: day };
    // A day with a row was read, whatever the coverage says: a real number is never drawn as a gap.
    const read = (from !== null && day >= from) || daysWithRows.has(day);
    for (const key of keys) point[key] = sums.get(`${day}|${key}`) ?? (read ? 0 : null);
    return point;
  });
}

// ── weeks: a long period's bars ──────────────────────────────────────────────

/** Bars by day up to 90 days; by week over that (180 and 365 bars do not read). */
export function granularityOf(window: { days: number }): "day" | "week" {
  return window.days > 90 ? "week" : "day";
}

/** The Monday (UTC) of a day's ISO week. */
export function weekStartOf(day: string): string {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return shiftDay(day, weekday === 0 ? -6 : 1 - weekday);
}

/** What a week's bar is made of. Kept apart from the bar's row: nothing of it reaches the chart's series. */
export interface WeekMeta {
  /** The week's first and last day inside the window. */
  start: string;
  end: string;
  /** Days of the week inside the window (the first and last weeks may be partial). */
  daysInWindow: number;
  /** The week holds today: its number will still grow. */
  unfinished: boolean;
}

/**
 * Day points summed by week: a key is the sum of the days that carry it, null
 * when no day of the week does. The bar sits at the week's first day in the window.
 */
export function weekRows(rows: readonly DayPoint[], keys: readonly string[], today: string): { rows: DayPoint[]; meta: Map<string, WeekMeta> } {
  const groups = new Map<string, DayPoint[]>();
  for (const row of rows) {
    const week = weekStartOf(row.bucketStart);
    groups.set(week, [...(groups.get(week) ?? []), row]);
  }
  const out: DayPoint[] = [];
  const meta = new Map<string, WeekMeta>();
  for (const days of groups.values()) {
    const start = days[0]!.bucketStart;
    const end = days[days.length - 1]!.bucketStart;
    const point: DayPoint = { bucketStart: start };
    for (const key of keys) {
      let sum: number | null = null;
      for (const day of days) {
        const value = day[key];
        if (typeof value === "number") sum = (sum ?? 0) + value;
      }
      point[key] = sum;
    }
    out.push(point);
    meta.set(start, { start, end, daysInWindow: days.length, unfinished: start <= today && today <= end });
  }
  return { rows: out, meta };
}

/** «Неделя 3–9 нояб.» (a partial week: its days inside the period). */
export function weekLabel(meta: WeekMeta | undefined, start: string): string {
  return meta ? `Неделя ${formatStatsRange(meta.start, meta.end)}` : formatStatsDay(start);
}

/** The line under a week's tooltip: still going, or only part of it in the period. */
export function weekNote(meta: WeekMeta | undefined): string | null {
  if (meta === undefined) return null;
  if (meta.unfinished) return "Неделя ещё идёт, число вырастет.";
  if (meta.daysInWindow < 7) return `В периоде ${meta.daysInWindow} из 7 дней недели.`;
  return null;
}

/** Bars want numbers: a day Hub has not read keeps no keys and is drawn as no
 *  bar that says «нет данных» on hover, never as a zero. */
export function barRows(rows: readonly DayPoint[]): Array<Record<string, string | number>> {
  return rows.map((row) => {
    const out: Record<string, string | number> = { bucketStart: row.bucketStart };
    for (const [key, value] of Object.entries(row)) if (key !== "bucketStart" && typeof value === "number") out[key] = value;
    return out;
  });
}

/** The distinct keys of `rows`, ordered by their total, largest first. */
export function keysByTotal<R>(rows: readonly R[], keyOf: (row: R) => string, valueOf: (row: R) => number | null): string[] {
  const totals = new Map<string, number>();
  for (const row of rows) totals.set(keyOf(row), (totals.get(keyOf(row)) ?? 0) + Math.abs(valueOf(row) ?? 0));
  return [...totals.entries()].sort((a, b) => b[1] - a[1]).map(([key]) => key);
}

/** The sum of a series over the rows; null when no row carries it. */
export function seriesTotal(rows: ReadonlyArray<Record<string, unknown>>, key: string): number | null {
  let sum: number | null = null;
  for (const row of rows) {
    const value = row[key];
    if (typeof value === "number") sum = (sum ?? 0) + value;
  }
  return sum;
}

// ── the window's totals ─────────────────────────────────────────────────────

export interface Kpi {
  value: number | null;
  previous: number | null;
}

function total(stats: CreatorStats, scope: string, metric: string, ref = ""): Kpi | null {
  const row = stats.totals.find((entry) => entry.scope === scope && entry.ref === ref && entry.metric === metric);
  return row === undefined ? null : { value: row.value, previous: row.previous };
}

/** A metric summed over every row of a scope (views per source add up). */
function totalOverRefs(stats: CreatorStats, scope: string, metric: string): Kpi | null {
  const rows = stats.totals.filter((entry) => entry.scope === scope && entry.ref !== "" && entry.metric === metric);
  if (rows.length === 0) return null;
  const sum = (pick: (row: (typeof rows)[number]) => number | null) =>
    rows.every((row) => pick(row) === null) ? null : rows.reduce((acc, row) => acc + (pick(row) ?? 0), 0);
  return { value: sum((row) => row.value), previous: sum((row) => row.previous) };
}

function sumRows<R>(rows: readonly R[], valueOf: (row: R) => number | null): number | null {
  let sum: number | null = null;
  for (const row of rows) {
    const value = valueOf(row);
    if (value !== null) sum = (sum ?? 0) + value;
  }
  return sum;
}

/**
 * How Fansly's own summary stands to the window shown: `exact` — the summary of
 * exactly these days (its totals and comparison are used); `lagging` — the
 * summary of the day before (the new day's comes with the first poll after
 * midnight UTC); `none` — none read for this length; `long` — 180 days and a
 * year, which Fansly does not summarise.
 */
export type SummaryState = "exact" | "lagging" | "none" | "long";

export function summaryState(stats: Pick<CreatorStats, "window" | "totalsWindow">): SummaryState {
  if (stats.window.days > 90) return "long";
  if (stats.totalsWindow === null) return "none";
  return stats.totalsWindow.fromDay === stats.window.fromDay && stats.totalsWindow.toDay === stats.window.toDay ? "exact" : "lagging";
}

/** Why a figure only the summary has is «—»: said under it. */
export function summaryReason(state: SummaryState): string {
  switch (state) {
    case "long":
      return "Fansly считает их только за 7, 30 и 90 дней";
    case "lagging":
      return "сводка Fansly за новые сутки ещё не пришла";
    case "none":
      return "сводки Fansly за этот период ещё нет";
    case "exact":
      return "";
  }
}

/** Two summary metrics as one (video and photo views): a previous only when both parts have one. */
function plusKpi(left: Kpi | null, right: Kpi | null): Kpi | null {
  if (left === null) return right;
  if (right === null) return left;
  const add = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));
  const previousKnown = (part: Kpi) => part.value === null || part.previous !== null;
  return {
    value: add(left.value, right.value),
    previous: previousKnown(left) && previousKnown(right) ? add(left.previous, right.previous) : null,
  };
}

const daily = (value: number | null): Kpi => ({ value, previous: null });

/**
 * The page's headline figures. Fansly's own totals (and the comparison they
 * carry) only when Hub holds the summary of exactly this window; the sums of the
 * daily rows otherwise, without a comparison: the header, the tiles and both
 * tabs always speak of the same days. Views are video and photo views together;
 * unique viewers of video and of photos are never added.
 */
export function headline(stats: CreatorStats) {
  const state = summaryState(stats);
  const exact = state === "exact";
  const lastLevel = [...stats.levels].reverse().find((row) => row.subscriberCount !== null || row.followerCount !== null);
  const summary = (kpi: Kpi | null) => (exact ? kpi : null);
  const videoViews = summary(totalOverRefs(stats, "views", "views")) ?? daily(sumRows(stats.views, (r) => r.views));
  const imageViews = summary(totalOverRefs(stats, "views", "imageViews")) ?? daily(sumRows(stats.views, (r) => r.imageViews));
  return {
    state,
    views: summary(plusKpi(totalOverRefs(stats, "views", "views"), totalOverRefs(stats, "views", "imageViews")))
      ?? daily(sumRows(stats.views, rowTotalViews)),
    videoViews,
    imageViews,
    watchMs: summary(totalOverRefs(stats, "views", "watchMs")) ?? daily(sumRows(stats.views, (r) => r.watchMs)),
    profileVisits: summary(total(stats, "profile", "profileVisits")) ?? daily(sumRows(stats.profile, (r) => r.profileVisits)),
    netFollows: summary(total(stats, "follows", "netFollows"))
      ?? daily(sumRows(stats.follows, (r) => r.follows === null && r.unfollows === null ? null : (r.follows ?? 0) - (r.unfollows ?? 0))),
    followers: summary(total(stats, "account", "followerCount")) ?? daily(lastLevel?.followerCount ?? null),
    subscribers: summary(total(stats, "account", "subscriberCount")) ?? daily(lastLevel?.subscriberCount ?? null),
    /** Fansly's earnings after refunds of the summary window: its previous is the money tile's comparison. */
    earnings: summary(total(stats, "revenue", "netAfterRefundsMills")),
    payingFans: summary(total(stats, "revenue", "payingFans")),
    newPayingFans: summary(total(stats, "revenue", "newPayingFans")),
    uniqueViewers: (source: number) => summary(total(stats, "views", "uniqueViewers", String(source))),
    uniqueImageViewers: (source: number) => summary(total(stats, "views", "uniqueImageViewers", String(source))),
  };
}

/** The change from `previous` to `value` in percent; null without both. */
export function changePercent(kpi: Kpi | null): number | null {
  if (kpi === null || kpi.value === null || kpi.previous === null || kpi.previous === 0) return null;
  return ((kpi.value - kpi.previous) / Math.abs(kpi.previous)) * 100;
}

/**
 * Share of For You in the window's views, 0–100: video and photo views together
 * (For You shows only video, so the share is of all the page's views). From
 * Fansly's summary of exactly this window, else from the days.
 */
export function forYouShare(stats: CreatorStats): number | null {
  const fromTotals = summaryState(stats) === "exact"
    ? stats.totals.filter((entry) => entry.scope === "views" && entry.ref !== "" && (entry.metric === "views" || entry.metric === "imageViews"))
    : [];
  const pairs = fromTotals.length > 0
    ? fromTotals.map((entry) => ({ source: Number(entry.ref), views: entry.value }))
    : stats.views.map((row) => ({ source: row.source, views: rowTotalViews(row) }));
  let all = 0;
  let forYou = 0;
  for (const pair of pairs) {
    all += pair.views ?? 0;
    if (pair.source === 0) forYou += pair.views ?? 0;
  }
  return all > 0 ? (forYou / all) * 100 : null;
}

/** Average share of the video watched, 0–100: the sum of watched shares in
 *  hundredths of a percent over the video views (map §4). */
export function averageWatchPercent(watchPctSum: number | null, videoViews: number | null): number | null {
  if (watchPctSum === null || videoViews === null || videoViews === 0) return null;
  return watchPctSum / videoViews / 100;
}

/** The window's average watch over every source and day. */
export function averageWatch(stats: CreatorStats): number | null {
  let sum = 0;
  let videos = 0;
  for (const row of stats.views) {
    if (row.watchPctSum === null || row.videoViews === null) continue;
    sum += row.watchPctSum;
    videos += row.videoViews;
  }
  return averageWatchPercent(sum, videos);
}

/** A sentence ends once: «… 4 нояб.» takes no second dot. */
export function sentence(text: string): string {
  return text.endsWith(".") ? text : `${text}.`;
}

// ── profile visits of source 1, split ───────────────────────────────────────

/** Source 1's visits of a split day: the timeline and moves inside Fansly, the direct landings from outside. */
export interface ProfileSplitDay {
  timeline: number;
  landing: number;
  /** Logged-in visitors who landed from outside: a lower bound, never added to or taken from another unique count. */
  landingUniques: number | null;
}

export const PROFILE_WHOLE_KEY = "1";
export const PROFILE_TIMELINE_KEY = "1:timeline";
export const PROFILE_LANDING_KEY = "1:landing";

/**
 * The closed days whose source 1 the older profile stream splits exactly: its
 * timeline (10001) and its landings (10011, a missing one is none) add up to
 * source 1's visits of the day to the visit. Any other day stays whole: a
 * lagging or stopped stream never draws a split that does not add up, and
 * today is still counting.
 */
export function profileSplitDays(stats: Pick<CreatorStats, "profile" | "profileSplit">, today: string): Map<string, ProfileSplitDay> {
  const whole = new Map<string, number>();
  for (const row of stats.profile) {
    if (row.source === 1 && row.profileVisits !== null) whole.set(row.day, (whole.get(row.day) ?? 0) + row.profileVisits);
  }
  const out = new Map<string, ProfileSplitDay>();
  for (const split of stats.profileSplit) {
    if (split.day >= today || split.timelineVisits === null) continue;
    const landing = split.landingVisits ?? 0;
    if (whole.get(split.day) !== split.timelineVisits + landing) continue;
    out.set(split.day, { timeline: split.timelineVisits, landing, landingUniques: split.landingUniques });
  }
  return out;
}

/** The keys of the profile's visits in stacking order: source 1 whole where a day is not split, its halves where it is. */
export function profileVisitKeys(stats: Pick<CreatorStats, "profile">, split: ReadonlyMap<string, ProfileSplitDay>): string[] {
  const sources = [...new Set(stats.profile.map((row) => row.source))].sort((a, b) => a - b);
  const wholeDays = stats.profile.some((row) => row.source === 1 && !split.has(row.day));
  return sources.flatMap((source) => {
    if (source !== 1) return [String(source)];
    return [...(wholeDays || split.size === 0 ? [PROFILE_WHOLE_KEY] : []), ...(split.size > 0 ? [PROFILE_TIMELINE_KEY, PROFILE_LANDING_KEY] : [])];
  });
}

/**
 * Profile visits a day by key. A split day carries no whole source 1, a whole
 * day no halves (null: «—», never a zero nobody counted), so summed by week the
 * parts never overlap.
 */
export function profileVisitPoints(
  stats: Pick<CreatorStats, "profile">,
  days: readonly string[],
  keys: readonly string[],
  from: string | null,
  split: ReadonlyMap<string, ProfileSplitDay>,
): DayPoint[] {
  const entries = stats.profile.flatMap((row) => {
    const halves = row.source === 1 ? split.get(row.day) : undefined;
    if (halves) {
      return [
        { day: row.day, key: PROFILE_TIMELINE_KEY, value: halves.timeline as number | null },
        { day: row.day, key: PROFILE_LANDING_KEY, value: halves.landing as number | null },
      ];
    }
    return [{ day: row.day, key: String(row.source), value: row.profileVisits }];
  });
  const points = pivotDays(days, entries, (entry) => entry.key, (entry) => entry.value, keys, from);
  for (const point of points) {
    if (split.has(point.bucketStart)) {
      if (keys.includes(PROFILE_WHOLE_KEY)) point[PROFILE_WHOLE_KEY] = null;
    } else {
      if (keys.includes(PROFILE_TIMELINE_KEY)) point[PROFILE_TIMELINE_KEY] = null;
      if (keys.includes(PROFILE_LANDING_KEY)) point[PROFILE_LANDING_KEY] = null;
    }
  }
  return points;
}

/** Unique visitors a day by source, untouched, and the landings' logged-in visitors as a line of their own on split days. */
export function profileUniquePoints(
  stats: Pick<CreatorStats, "profile">,
  days: readonly string[],
  sourceKeys: readonly string[],
  from: string | null,
  split: ReadonlyMap<string, ProfileSplitDay>,
): DayPoint[] {
  const points = pivotDays(days, stats.profile, (row) => String(row.source), (row) => row.uniqueVisitors, sourceKeys, from);
  if (![...split.values()].some((day) => day.landingUniques !== null)) return points;
  for (const point of points) point[PROFILE_LANDING_KEY] = split.get(point.bucketStart)?.landingUniques ?? null;
  return points;
}

// ── conversions and the average check ───────────────────────────────────────

export interface Conversions {
  visits: number | null;
  follows: number | null;
  subscriptionsNew: number | null;
  /** Follows per profile visit, percent. */
  visitToFollow: number | null;
  /** New subscriptions per follow, percent. */
  followToSubscription: number | null;
  /** Fansly's income after refunds per paying fan (mills), and the same of the period before. */
  perPayer: { value: Mills | null; previous: Mills | null; newShare: number | null; reason: string | null };
  /** Sales after commission, before refunds, per purchase (mills). */
  averageCheck: Mills | null;
  purchases: number | null;
}

function ratio(part: number | null, whole: number | null): number | null {
  return part === null || whole === null || whole <= 0 ? null : (part / whole) * 100;
}

/**
 * The strip under the money: visit to follow, follow to new subscription, income
 * per paying fan (Fansly's summary of exactly this window: paying fans are no sum
 * of days) and the average check (Fansly's sales of the read days by purchase,
 * any period). A denominator of nothing is «—».
 */
export function conversions(stats: CreatorStats, money: { salesNet: bigint; purchases: number } | null): Conversions {
  const h = headline(stats);
  const visits = h.profileVisits.value;
  const exactFollows = h.state === "exact" ? total(stats, "follows", "follows")?.value ?? null : null;
  const follows = exactFollows
    ?? sumRows(stats.follows, (row) => row.follows)
    ?? (stats.follows.length === 0 && coveredFrom(stats, "series:follows:day") !== null ? 0 : null);
  const exactSubsNew = h.state === "exact" ? total(stats, "subscriptions", "subscriptionsNew")?.value ?? null : null;
  const subscriptionsNew = exactSubsNew
    ?? sumRows(stats.subscriptions, (row) => row.subscriptionsNew)
    ?? (stats.subscriptions.length === 0 && coveredFrom(stats, "series:subscriptions:day") !== null ? 0 : null);
  const paying = h.payingFans;
  const perPayer = (() => {
    if (h.state !== "exact") return { value: null, previous: null, newShare: null, reason: summaryReason(h.state) };
    const fans = paying?.value ?? null;
    if (fans === null) return { value: null, previous: null, newShare: null, reason: "Fansly не прислал платящих" };
    if (fans <= 0) return { value: null, previous: null, newShare: null, reason: "платящих за период нет" };
    const earnings = h.earnings;
    const per = (amount: number | null | undefined, count: number | null | undefined): Mills | null =>
      amount === null || amount === undefined || count === null || count === undefined || count <= 0
        ? null
        : millsDividedBy(amount, count);
    return {
      value: per(earnings?.value, fans),
      previous: per(earnings?.previous, paying?.previous),
      newShare: ratio(h.newPayingFans?.value ?? null, fans),
      reason: null,
    };
  })();
  const purchases = money?.purchases ?? null;
  return {
    visits,
    follows,
    subscriptionsNew,
    visitToFollow: ratio(follows, visits),
    followToSubscription: ratio(subscriptionsNew, follows),
    perPayer,
    averageCheck: money !== null && money.purchases > 0 ? millsDividedBy(money.salesNet, money.purchases) : null,
    purchases,
  };
}

// ── subscribers by tier ─────────────────────────────────────────────────────

/** A tier's colour is the chart palette's by its place, never Fansly's own hex (unreadable in the dark theme). */
const TIER_COLORS = [
  "var(--color-chart-violet)",
  "var(--color-chart-magenta)",
  "var(--color-chart-orange)",
  "var(--color-chart-aqua)",
  "var(--color-chart-lime)",
  "var(--color-chart-blue)",
];

export interface TierRow {
  tierId: string;
  /** Null: Fansly sent no name for this id. */
  name: string | null;
  color: string;
  active: boolean | null;
  /** The tier's last reading in the window, and its day. */
  count: number | null;
  countDay: string | null;
  /** The change over the window: Fansly's own comparison of exactly this window, else from the reading before it. */
  change: number | null;
  subscriptionsNew: number | null;
  subscriptionsRenewed: number | null;
  subscriptionsExpired: number | null;
  subscriptionsCancelled: number | null;
}

export interface Tiers {
  rows: TierRow[];
  /** The newest day any tier was read in the window. */
  day: string | null;
  /** The readings of that day summed (one fan may hold several tiers: never the page's subscribers). */
  levelsSum: number | null;
}

/**
 * The page's subscription tiers in Fansly's order (position, then name), each
 * with its last reading in the window, the change over the window and the
 * window's flows. The change is never dropped for the window's first day: from
 * the reading before the window, when Fansly's summary of these days is not here.
 */
export function tierRows(stats: CreatorStats): Tiers {
  const known = new Map(stats.tiers.map((tier) => [tier.tierId, tier]));
  const ids = new Set([...stats.tiers.map((tier) => tier.tierId), ...stats.tierLevels.map((row) => row.tierId), ...stats.subscriptions.map((row) => row.tierId)]);
  const ordered = [...ids].sort((a, b) => {
    const left = known.get(a);
    const right = known.get(b);
    const pa = left?.position ?? Number.POSITIVE_INFINITY;
    const pb = right?.position ?? Number.POSITIVE_INFINITY;
    if (pa !== pb) return pa - pb;
    const na = left?.name ?? null;
    const nb = right?.name ?? null;
    if (na === null && nb !== null) return 1;
    if (na !== null && nb === null) return -1;
    return na === nb ? a.localeCompare(b) : na!.localeCompare(nb!);
  });
  const exact = summaryState(stats) === "exact";
  const baselines = new Map(stats.tierLevelBaselines.map((row) => [row.tierId, row.subscriberCount]));
  const flowsRead = stats.subscriptions.length > 0;
  let day: string | null = null;
  const rows = ordered.map((tierId, index): TierRow => {
    let count: number | null = null;
    let countDay: string | null = null;
    for (const row of stats.tierLevels) {
      if (row.tierId !== tierId || row.subscriberCount === null) continue;
      if (countDay === null || row.day > countDay) {
        countDay = row.day;
        count = row.subscriberCount;
      }
    }
    if (countDay !== null && (day === null || countDay > day)) day = countDay;
    const summary = exact ? total(stats, "subscriptions", "subscriberCount", tierId) : null;
    const baseline = baselines.get(tierId);
    // Fansly sends previous = 0 when the prior window ends before its tier history began:
    // accept a zero previous only when our pre-window snapshot confirms it.
    const summaryValid = summary !== null && summary.value !== null && summary.previous !== null
      && (summary.previous > 0 || baseline === 0);
    const change = summaryValid
      ? summary.value! - summary.previous!
      : count !== null && baseline !== undefined ? count - baseline : null;
    const flows = stats.subscriptions.filter((row) => row.tierId === tierId);
    const flow = (pick: (row: CreatorStats["subscriptions"][number]) => number | null) => (flowsRead ? sumRows(flows, pick) ?? 0 : null);
    const tier = known.get(tierId);
    return {
      tierId,
      name: tier?.name ?? null,
      color: TIER_COLORS[index % TIER_COLORS.length]!,
      active: tier?.active ?? null,
      count,
      countDay,
      change,
      subscriptionsNew: flow((row) => row.subscriptionsNew),
      subscriptionsRenewed: flow((row) => row.subscriptionsRenewed),
      subscriptionsExpired: flow((row) => row.subscriptionsExpired),
      subscriptionsCancelled: flow((row) => row.subscriptionsCancelled),
    };
  });
  let levelsSum: number | null = null;
  if (day !== null) {
    for (const row of stats.tierLevels) if (row.day === day && row.subscriberCount !== null) levelsSum = (levelsSum ?? 0) + row.subscriberCount;
  }
  return { rows, day, levelsSum };
}

// ── the last 72 hours' money ────────────────────────────────────────────────

/** Every hour from the first to the last of the given ones. */
export function hourAxis(hours: Iterable<string>): string[] {
  let first: number | null = null;
  let last: number | null = null;
  for (const hour of hours) {
    const at = Date.parse(hour);
    if (!Number.isFinite(at)) continue;
    if (first === null || at < first) first = at;
    if (last === null || at > last) last = at;
  }
  if (first === null || last === null) return [];
  const out: string[] = [];
  for (let at = first; at <= last; at += HOUR_MS) out.push(new Date(at).toISOString());
  return out;
}

export const HOUR_SALES_KEY = "sales";
export const HOUR_REFUNDS_KEY = "refunds";

/**
 * Fansly's money by hour on the hours the views were read too: sales up, refunds
 * down. An hour with no row is a zero only once hourly revenue has been read;
 * uncollected hourly revenue never turns into a confirmed $0.00.
 */
export function hourRevenuePoints(stats: Pick<CreatorStats, "hourlyViews" | "hourlyRevenue" | "coverage">): {
  rows: DayPoint[];
  netMills: number;
  purchases: number;
  refunds: number;
  refundedNetMills: number;
} {
  const fromAt = coveredFromAt(stats, "series:revenue:hour");
  if (stats.hourlyRevenue.length === 0 && fromAt === null) {
    return { rows: [], netMills: 0, purchases: 0, refunds: 0, refundedNetMills: 0 };
  }
  const axis = hourAxis([...stats.hourlyViews.map((row) => row.hour), ...stats.hourlyRevenue.map((row) => row.hour)]);
  const byHour = new Map<number, { sales: number; refunds: number }>();
  let netMills = 0;
  let purchases = 0;
  let refunds = 0;
  let refundedNetMills = 0;
  for (const row of stats.hourlyRevenue) {
    const at = Date.parse(row.hour);
    const sum = byHour.get(at) ?? { sales: 0, refunds: 0 };
    const refunded = row.refundedNetMills ?? 0;
    sum.sales += row.netMills ?? 0;
    sum.refunds += refunded;
    byHour.set(at, sum);
    netMills += (row.netMills ?? 0) - refunded;
    purchases += row.transactions ?? 0;
    refunds += Math.max(row.refunds ?? 0, refunded > 0 ? 1 : 0);
    refundedNetMills += refunded;
  }
  const rows = axis.map((hour): DayPoint => {
    const at = Date.parse(hour);
    const sum = byHour.get(at);
    if (sum !== undefined) {
      return { bucketStart: hour, [HOUR_SALES_KEY]: sum.sales, [HOUR_REFUNDS_KEY]: sum.refunds > 0 ? -sum.refunds : 0 };
    }
    const read = fromAt === null || at >= fromAt;
    return { bucketStart: hour, [HOUR_SALES_KEY]: read ? 0 : null, [HOUR_REFUNDS_KEY]: read ? 0 : null };
  });
  return { rows, netMills, purchases, refunds, refundedNetMills };
}
