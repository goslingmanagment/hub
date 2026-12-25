import { addDays, mondayOf, weekdayIndex, type MoscowDay } from "@agency_hub_core/look/moscow";
import { formatDayRange, formatMills } from "@agency_hub_core/look/format";
import { ruPlural } from "@agency_hub_core/look/plural";

// The day language shared by «Источники» and the pages of one source and one
// link: the slots of a day grid, the words of a date, what one day of a link
// brought, the hint over a day, the sums of weeks. Pure.

export interface DaySlot {
  date: MoscowDay;
  /** «пн 9». */
  label: string;
  /** «вт 17 ноября». */
  long: string;
  when: "past" | "today" | "future";
}

const WEEKDAYS = ["пн", "вт", "ср", "чт", "пт", "сб", "вс"] as const;
const MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"] as const;

const dayOfMonth = (day: MoscowDay) => Number(day.slice(8, 10));
const monthOf = (day: MoscowDay) => MONTHS[Number(day.slice(5, 7)) - 1] ?? "";

/** «9 ноября»; with the year when it is not `thisYear`'s: «1 апреля 2025». */
export function dayMonth(day: MoscowDay, thisYear?: MoscowDay): string {
  const year = thisYear !== undefined && day.slice(0, 4) !== thisYear.slice(0, 4) ? ` ${day.slice(0, 4)}` : "";
  return `${dayOfMonth(day)} ${monthOf(day)}${year}`;
}

/** «9–15 ноября», «27 октября – 2 ноября». */
export function weekRange(from: MoscowDay, to: MoscowDay): string {
  return from.slice(0, 7) === to.slice(0, 7)
    ? `${dayOfMonth(from)}–${dayOfMonth(to)} ${monthOf(to)}`
    : `${dayOfMonth(from)} ${monthOf(from)} – ${dayOfMonth(to)} ${monthOf(to)}`;
}

/** `count` days from `from`, each past, today or to come against `today`. */
export function daySlots(from: MoscowDay, count: number, today: MoscowDay): DaySlot[] {
  return Array.from({ length: count }, (_, index) => {
    const date = addDays(from, index);
    const weekday = WEEKDAYS[weekdayIndex(date)];
    return {
      date,
      label: `${weekday} ${dayOfMonth(date)}`,
      long: `${weekday} ${dayMonth(date)}`,
      when: date < today ? "past" : date === today ? "today" : "future",
    };
  });
}

export const fansWord = (count: number) => `${count.toLocaleString("ru-RU")} ${ruPlural(count, "фан", "фана", "фанов")}`;
export const clicksWord = (count: number) => `${count.toLocaleString("ru-RU")} ${ruPlural(count, "клик", "клика", "кликов")}`;

/** Sum of the known values, null when none is known. */
export function sumKnown(values: ReadonlyArray<number | null>): number | null {
  let sum: number | null = null;
  for (const value of values) {
    if (value !== null) sum = (sum ?? 0) + value;
  }
  return sum;
}

/** What a day of a link brought. A day flagged no_baseline holds everything the
 *  link had accumulated by then: for a link made inside the shown days that is
 *  its arrivals since creation, and a zero is a zero for any link; a positive
 *  figure of an older link is unknown, never an arrival. */
export function arrivalOf(value: number | null, flags: readonly string[], madeInside: boolean): number | null {
  return flags.includes("no_baseline") && !madeInside && value !== 0 ? null : value;
}

export const subscribersWord = (count: number) => `${count.toLocaleString("ru-RU")} ${ruPlural(count, "подписчик", "подписчика", "подписчиков")}`;
const payersWord = (count: number) => `${count.toLocaleString("ru-RU")} ${ruPlural(count, "новый платящий", "новых платящих", "новых платящих")}`;
const daysWord = (count: number) => `${count} ${ruPlural(count, "день", "дня", "дней")}`;

export interface DayFigures {
  fans: number | null;
  clicks: number | null;
  /** Mills; null: unknown. */
  money: number | null;
  /** New paying fans; null or absent: unknown. */
  spenders?: number | null;
}

/** The hover hint of a day: «вт 17 ноября: 4 фана, 9 кликов, $12.50, 1 новый платящий». Null for a day to come. */
export function dayHint(slot: DaySlot, figures: DayFigures): string | null {
  if (slot.when === "future") return null;
  if (figures.fans === null) {
    return `${slot.long}: ${slot.when === "today" ? "за сегодня чтения ещё не было" : "нет чтения"}`;
  }
  const parts = [fansWord(figures.fans)];
  if (figures.clicks !== null) parts.push(clicksWord(figures.clicks));
  if (figures.money !== null) parts.push(formatMills(figures.money));
  if ((figures.spenders ?? 0) > 0) parts.push(payersWord(figures.spenders!));
  return `${slot.long}${slot.when === "today" ? ", день идёт" : ""}: ${parts.join(", ")}`;
}

/** A week's sum as it is said: its known days' sum, how many of its finished days were not read, whether it goes on. */
export interface WeekFigure {
  /** null: no day of it is known. */
  sum: number | null;
  /** Finished days that should have been read and were not. */
  unread: number;
  running: boolean;
}

/** The figure of each week of a grid, from its slots' values and which of them were not read (null values of days that existed). */
export function weekFigures(slots: readonly DaySlot[], values: ReadonlyArray<number | null>, unread: readonly boolean[]): WeekFigure[] {
  const days = slots.map(({ when }, index) => ({ when, value: values[index] ?? null, unread: unread[index] }));
  return Array.from({ length: days.length / 7 }, (_, index) => {
    const week = days.slice(index * 7, index * 7 + 7);
    return {
      sum: sumKnown(week.map((day) => (day.when === "future" ? null : day.value))),
      unread: week.filter((day) => day.when === "past" && day.unread).length,
      running: week.some((day) => day.when === "today"),
    };
  });
}

/** What follows a week's sum: «, идёт», «, 2 дня без чтения»; a week with no known day says «нет чтения» alone. */
export function weekTail(week: WeekFigure): string {
  if (week.sum === null) return "";
  return `${week.running ? ", идёт" : ""}${week.unread > 0 ? `, ${daysWord(week.unread)} без чтения` : ""}`;
}

/** A week no day of which is known; «—»: nothing was due. */
export const unknownWeek = (week: WeekFigure) => (week.unread > 0 ? "нет чтения" : "—");

/** What the line of eight weeks of a source or a link may show. */
export type DayMetric = "fans" | "clicks" | "money";
export const DAY_METRICS: ReadonlyArray<{ value: DayMetric; label: string; title: string }> = [
  { value: "fans", label: "Фаны", title: "Новые фаны по дням" },
  { value: "clicks", label: "Клики", title: "Клики по дням" },
  { value: "money", label: "Доход", title: "Доход по дням" },
];
export const CHART_WEEKS = 8;

/** Eight Moscow weeks ending with the current one: Monday seven weeks back to today. */
export function chartRange(today: MoscowDay): { from: MoscowDay; to: MoscowDay } {
  return { from: addDays(mondayOf(today), -7 * (CHART_WEEKS - 1)), to: today };
}

export interface ChartView {
  slots: DaySlot[];
  values: Array<number | null>;
  /** The hover hint of each slot; null for a day to come. */
  hints: Array<string | null>;
  /** The top of the scale. */
  max: number;
  weeks: Array<{
    /** «3–9 нояб.». */
    label: string;
    /** «12 фанов», «40 кликов», «$120.00»; «нет чтения» when no day of it is known. */
    text: string;
    /** «2 дня без чтения» under the week's dates; null when every finished day was read. */
    note: string | null;
    running: boolean;
  }>;
}

export function chartView(days: Pick<ChartView, "slots" | "values" | "hints"> & { unread: readonly boolean[] }, metric: DayMetric, countWord = fansWord): ChartView {
  const { slots, values, hints, unread } = days;
  const word = metric === "fans" ? countWord : metric === "clicks" ? clicksWord : formatMills;
  return {
    slots,
    values,
    hints,
    max: Math.max(metric === "money" ? 1000 : 2, ...values.map((value) => value ?? 0)),
    weeks: weekFigures(slots, values, unread).map((week, index) => ({
      label: formatDayRange(slots[index * 7]!.date, slots[index * 7 + 6]!.date),
      text: week.sum === null ? unknownWeek(week) : word(week.sum),
      note: week.sum !== null && week.unread > 0 ? `${daysWord(week.unread)} без чтения` : null,
      running: week.running,
    })),
  };
}

export interface LinkTarget {
  pageId: number;
  linkKind: "tracking" | "trial";
  linkRef: string;
}

/** The page of one source (screens.ts `traffic-source`). */
export function sourcePagePath(channelKey: string): string {
  return `/traffic/source/${encodeURIComponent(channelKey)}`;
}

/** The page of one link (screens.ts `traffic-link`). */
export function linkPagePath(link: LinkTarget): string {
  return `/traffic/link/${link.pageId}/${link.linkKind}/${encodeURIComponent(link.linkRef)}`;
}
