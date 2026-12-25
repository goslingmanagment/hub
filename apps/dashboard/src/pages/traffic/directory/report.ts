import type { OfLinkChannelsResponse } from "@agency_hub_core/contracts";
import { millsToNumber, sumMills } from "@agency_hub_core/shared";
import { addDays, moscowDayOf } from "@agency_hub_core/look/moscow";
import { scopedTraffic } from "@/lib/trafficNavigation";
import { ruPlural } from "@agency_hub_core/look/plural";
import { formatCount, formatDayRange, formatMills } from "@agency_hub_core/look/format";
import { counterSeries, linkDays, type Channel, type Term } from "../sourcesView.js";
import { daySlots, linkPagePath, sourcePagePath, sumKnown, type DaySlot } from "../trafficDays.js";

export const METRICS = ["fans", "clicks", "spenders", "money"] as const;
export type Metric = (typeof METRICS)[number];
export const METRIC: Record<Metric, { label: string; short: string; description: string }> = {
  fans: { label: "Новые фаны", short: "Фаны", description: "Подписки по трекинг-ссылкам и активации пробных ссылок." },
  clicks: { label: "Клики", short: "Клики", description: "Переходы по трекинг-ссылкам и пробным ссылкам." },
  spenders: { label: "Новые платящие", short: "Платящие", description: "Фаны по ссылкам, впервые заплатившие за выбранный период." },
  money: { label: "Доход по ссылкам", short: "Доход", description: "После комиссии OnlyFans. Сюда входят и платежи фанов, пришедших раньше." },
};
export type Figures = Record<Metric, number | null> & { partial: Metric[] };
export type Series = { days: Figures[]; prior: Figures[]; now: Figures; before: Figures };
export interface TrafficLink extends Series {
  key: string;
  title: string;
  page: string;
  kind: "trial" | "tracking";
  to: string;
}
export interface Source extends Series {
  key: string;
  title: string;
  to: string | null;
  links: TrafficLink[];
  term: Term | null;
  terms: Term[];
  pages: string[];
  counter: boolean;
  inactive: boolean;
  alert: string | null;
}
export interface Dates {
  today: string;
  start: string;
  from: string;
  end: string;
  span: number;
  range: string;
  previous: string;
}
export interface Report extends Series {
  dates: Dates;
  slots: DaySlot[];
  sources: Source[];
  latest: string | null;
}

export function datesFor(today: string, span: number, offset = 0): Dates {
  const end = addDays(today, -(span === 1 ? 0 : 1) - offset * span);
  const from = addDays(end, 1 - span);
  const start = addDays(from, -span);
  return { today, start, from, end, span, range: formatDayRange(from, end), previous: formatDayRange(start, addDays(from, -1)) };
}

/** A missing observation is neither an observed zero nor a day before the link existed.
 * Partial totals keep their marker as days, links and sources are combined. */
export function combine(rows: Figures[]): Figures {
  const partial = METRICS.filter((metric) => rows.some((row) => row.partial.includes(metric)));
  const money = rows.flatMap((row) => row.money === null ? [] : [row.money]);
  return {
    fans: sumKnown(rows.map((one) => one.fans)),
    clicks: sumKnown(rows.map((one) => one.clicks)),
    spenders: sumKnown(rows.map((one) => one.spenders)),
    money: money.length ? millsToNumber(sumMills(money)) : null, partial,
  };
}

function series(values: Figures[], span: number): Series {
  const days = values.slice(span);
  const prior = values.slice(0, span);
  return { days, prior, now: combine(days), before: combine(prior) };
}

export function rollup(items: Series[], span: number): Series {
  const days = Array.from({ length: span }, (_, i) => combine(items.map((item) => item.days[i]!)));
  const prior = days.map((_, i) => combine(items.map((item) => item.prior[i]!)));
  return { days, prior, now: combine(days), before: combine(items.map((item) => item.before)) };
}

function linksFor(channel: Channel, slots: DaySlot[], start: string, page: string): TrafficLink[] {
  return linkDays(channel.segments.filter((seg) => seg.pageLabel === page), slots, start).map((link) => {
    const values = slots.map((_, i): Figures => {
      const row = {
        fans: link.fans[i] ?? null, clicks: link.clicks[i] ?? null,
        money: link.money[i] ?? null, spenders: link.spenders[i] ?? null,
      };
      return { ...row, partial: METRICS.filter((metric) => link.unread[i] || (row.fans !== null && row[metric] === null)) };
    });
    return { key: link.key, title: link.name, page: link.page, to: scopedTraffic(linkPagePath(link.target), link.page), kind: link.target.linkKind,
      ...series(values, slots.length / 2) };
  });
}

function activity(data: Series, inactive: boolean, current: boolean): string | null {
  if (inactive) return null;
  if (data.now.fans === null) return current ? null : "Нет данных";
  if (current) return null;
  if (data.now.fans === 0 && !data.now.partial.includes("fans")) return (data.now.clicks ?? 0) > 0 ? "Клики без фанов" : "Нет новых фанов";
  let quiet = 0;
  for (const day of data.days.slice().reverse()) {
    if (day.fans !== 0 || day.partial.includes("fans")) break;
    quiet++;
  }
  return quiet >= 2 ? "Нет фанов " + dayCount(quiet) : null;
}

function dayCount(n: number) {
  return `${n} ${ruPlural(n, "день", "дня", "дней")}`;
}

export function buildReport(response: OfLinkChannelsResponse, dates: Dates, page: string): Report {
  const slots = daySlots(dates.start, dates.span * 2, dates.today);
  const sources: Source[] = [];
  let latest: string | null = null;
  for (const channel of response.channels) {
    const counterPage = channel.counterPage?.label;
    if (counterPage && counterPage !== page) continue;
    for (const segment of channel.segments) {
      if (segment.pageLabel === page && (!latest || segment.endObservedAt > latest)) latest = segment.endObservedAt;
    }
    const key = channel.channelKey;
    const terms = channel.contractors.filter((item) => slots.slice(dates.span).some(({ date }) => activeOn(item, date)));
    const term = terms.find((item) => activeOn(item, dates.end)) ?? null;
    const title = channel.channelTitle ?? key ?? "Без источника";
    const to = key ? scopedTraffic(sourcePagePath(key), page) : null;
    if (counterPage) {
      const counter = counterSeries(channel, slots);
      const values = counter.values.map((fans, index): Figures => ({
        fans, clicks: null, spenders: null, money: null, partial: counter.unread[index] ? ["fans"] : [],
      }));
      sources.push({ key: key!, title, to, term, terms, links: [], pages: [counterPage], counter: true, inactive: false, alert: null,
        ...series(values, dates.span) });
      continue;
    }
    const links = linksFor(channel, slots, response.range.fromAt, page);
    if (!links.length) continue;
    const totals = rollup(links, dates.span);
    const inactive = !!key && !term && (totals.now.fans ?? 0) === 0 && (totals.now.clicks ?? 0) === 0 && (totals.now.money ?? 0) === 0;
    sources.push({
      key: key ?? "unassigned", title, to, term, terms, links, pages: [...new Set(links.map((link) => link.page))],
      counter: false, inactive, alert: !key ? "Нужна привязка" : activity(totals, inactive, dates.end === dates.today),
      ...totals,
    });
  }
  const tracked = sources.filter((row) => !row.counter);
  return { ...rollup(tracked, dates.span), dates, slots: slots.slice(dates.span), sources, latest };
}

export function matches(text: string, ...parts: (string | null | undefined)[]) {
  return parts.join(" ").toLocaleLowerCase("ru").includes(text.toLocaleLowerCase("ru").trim());
}

export function byNumber(left: number | null, right: number | null, ascending = false) {
  if (left === null || right === null) return Number(left === null) - Number(right === null);
  return ascending ? left - right : right - left;
}

export function metricText(value: number | null, metric: Metric) {
  if (value === null) return "—";
  return metric === "money" ? formatMills(value) : formatCount(value);
}

export function activeOn(term: Term, day: string) {
  return moscowDayOf(term.validFrom) <= day && (term.validTo === null || moscowDayOf(term.validTo) > day);
}
