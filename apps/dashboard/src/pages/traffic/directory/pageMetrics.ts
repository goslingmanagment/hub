import type { DaySlot } from "../trafficDays";
import { FIELDS, NAMES, valueText, type FanslyReport, type Field, type LinkSeries } from "./fanslyReport";
import { METRIC, METRICS, byNumber, metricText, type Dates, type Metric, type Report, type Source } from "./report";

export type Measure = Metric | Field;
export type Column = {
  key: Measure;
  label: string;
  short: string;
  description: string;
  format: (value: number | null) => string;
};
export type Reading = { value: number | null; partial: boolean };
export type Timeline = { now: Reading; before: Reading; days: Reading[]; prior: Reading[] };
type Lines = Record<string, Timeline>;
export type Entry = {
  key: string;
  icon: string;
  title: string;
  caption: string;
  series: Lines;
} & ({ kind: "fansly"; detail: LinkSeries } | { kind: "onlyfans"; detail: Source });
export type PageData = {
  fields: Column[];
  dates: Dates;
  slots: DaySlot[];
  series: Lines;
  rows: Entry[];
  onlyFans?: Report;
};

type Counts<K extends string> = Record<K, number | null> & { partial: K[] };
type Stats<K extends string> = {
  now: Counts<K>; before: Counts<K>; days: Counts<K>[]; prior: Counts<K>[];
};

// Only share presentation. A Fansly follow, a subscription and a new
// OnlyFans payer are three different events, with different denominators.
function lines<K extends string>(keys: readonly K[], data: Stats<K>): Lines {
  const values: Lines = {};
  for (const key of keys) {
    const read = (sample: Counts<K>): Reading => ({ value: sample[key], partial: sample.partial.includes(key) });
    values[key] = { now: read(data.now), before: read(data.before), days: data.days.map(read), prior: data.prior.map(read) };
  }
  return values;
}

const fanNotes = {
  follows: "Новые фолловеры по трекинг-ссылкам Fansly.",
  subscriptions: "Подписки по ссылкам. Подписаться можно и без фоллоу.",
  grossMills: "Доход по ссылкам до вычета комиссии Fansly.",
};

export function fanslyPage(report: FanslyReport, dates: Dates): PageData {
  return {
    dates, slots: report.slots, series: lines(FIELDS, report),
    fields: FIELDS.map((key) => ({
      key, label: NAMES[key], short: key === "grossMills" ? "Доход" : NAMES[key],
      description: fanNotes[key], format: (n) => valueText(n, key),
    })),
    rows: report.links.map((detail) => ({
      kind: "fansly", detail, key: detail.link.linkRef, title: detail.title,
      icon: detail.builtin ? "fansly" : detail.title.split(" ")[0]!.toLowerCase(),
      caption: detail.builtin ? "Внутри Fansly" : "Своя ссылка",
      series: lines(FIELDS, detail),
    })),
  };
}

export function onlyFansPage(report: Report): PageData {
  return {
    dates: report.dates, slots: report.slots, series: lines(METRICS, report), onlyFans: report,
    fields: METRICS.map((key) => ({ key, ...METRIC[key], format: (n) => metricText(n, key) })),
    rows: report.sources.filter((row) => !row.counter).map((detail) => ({
      kind: "onlyfans", detail, key: detail.key, title: detail.title, icon: detail.key,
      caption: detail.term?.contractorTitle ?? "", series: lines(METRICS, detail),
    })),
  };
}

export function change(now: Reading, before: Reading, running: boolean) {
  if (running || now.partial || before.partial || now.value === null || before.value === null || before.value <= 0) return null;
  return Math.round((now.value - before.value) * 100 / before.value);
}

/** A row's part of the page's total. One sweep reads all of a Fansly page's links through the same moment (`together`), so
 *  an unfinished total still divides; each OnlyFans link has gaps of its own. */
export function share(value: Reading, total: Reading, together: boolean) {
  if ((!together && (total.partial || value.partial)) || total.value === null || value.value === null ||
      total.value <= 0 || value.value < 0 || value.value > total.value) return null;
  return value.value * 100 / total.value;
}

export function ranked(rows: Entry[], field: Measure, day = -1, ascending = false) {
  const get = (row: Entry) => readAt(row.series[field]!, day).value;
  return rows.slice().sort((a, b) => byNumber(get(a), get(b), ascending));
}

export function readAt(line: Timeline, day: number) {
  return line.days[day] ?? line.now;
}
