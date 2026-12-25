import type { OfLink, OfLinkHistoryResponse } from "@agency_hub_core/contracts";
import { moscowDayOf, type MoscowDay } from "@agency_hub_core/look/moscow";
import { formatMills, formatWeekdayDay } from "@agency_hub_core/look/format";
import { ruPlural } from "@agency_hub_core/look/plural";
import { linkStateView } from "@/pages/marketing/ofLinksView";
import { arrivalOf, CHART_WEEKS, chartView, clicksWord, dayHint, dayMonth, daySlots, type ChartView, type DayMetric } from "./trafficDays.js";

// The page of one link: what its header, its figures, its chart and its table
// of days show, from the link's latest read (`ofLinksGet`) and its days
// (`ofLinksHistoryGet`). Pure: the days come from the history's own range.

export interface LinkDayRow {
  date: MoscowDay;
  /** «вт, 17 нояб.». */
  label: string;
  clicks: string;
  fans: string;
  /** New paying fans of the day; «—» when the snapshots do not know. */
  spenders: string;
  money: string;
  /** No figures: «нет чтения», or «день идёт» for today. */
  missing: string | null;
}

/** One day of the history as it is drawn: a no_baseline day of an older link is unknown. */
function dayFigures(day: OfLinkHistoryResponse["days"][number], madeInside: boolean) {
  const fans = arrivalOf(day.fans, day.flags, madeInside);
  if (fans === null) return { fans: null, clicks: null, spenders: null, money: null };
  return {
    fans,
    clicks: arrivalOf(day.clicks, day.flags, madeInside),
    spenders: arrivalOf(day.spenders, day.flags, madeInside),
    money: day.flags.includes("money_unknown") ? null : arrivalOf(day.vendorNetMills, day.flags, madeInside),
  };
}

/** The link's days on the grid of the eight weeks. It exists from the day it was made: before it there is nothing to read. */
function linkDays(history: OfLinkHistoryResponse) {
  const madeInside = history.linkCreatedAt !== null && history.linkCreatedAt >= history.range.fromAt;
  const madeOn = history.linkCreatedAt === null ? null : moscowDayOf(history.linkCreatedAt);
  const byDate = new Map(history.days.map((day) => [day.businessDate, dayFigures(day, madeInside)]));
  return daySlots(history.range.from, CHART_WEEKS * 7, history.range.to).map((slot) => ({
    slot,
    existed: madeOn === null || slot.date >= madeOn,
    figures: byDate.get(slot.date) ?? { fans: null, clicks: null, spenders: null, money: null },
  }));
}

export function linkChart(history: OfLinkHistoryResponse, metric: DayMetric): ChartView {
  const days = linkDays(history);
  return chartView({
    slots: days.map(({ slot }) => slot),
    values: days.map(({ slot, figures }) => (slot.when === "future" ? null : figures[metric])),
    hints: days.map(({ slot, figures }) => dayHint(slot, figures)),
    unread: days.map(({ figures, existed }) => existed && figures.fans === null),
  }, metric);
}

/** Every day of the range, newest first. */
export function linkTable(history: OfLinkHistoryResponse): LinkDayRow[] {
  const count = (value: number | null) => (value === null ? "—" : value.toLocaleString("ru-RU"));
  return linkDays(history).filter(({ slot, existed }) => slot.when !== "future" && existed).reverse().map(({ slot, figures }) => ({
    date: slot.date,
    label: formatWeekdayDay(slot.date),
    clicks: count(figures.clicks),
    fans: count(figures.fans),
    spenders: count(figures.spenders),
    money: figures.money === null ? "—" : formatMills(figures.money),
    missing: figures.fans !== null ? null : slot.when === "today" ? "день идёт" : "нет чтения",
  }));
}

export interface LinkFigure {
  /** null: unknown — the word alone says so. */
  value: string | null;
  word: string;
}

/** The link's source in its line of facts: a link to the source's page, or none yet. */
export type LinkSourceFact =
  | { kind: "bound"; channelKey: string; title: string; /** «Maple Media с 6 ноября». */ contractor: string | null }
  | { kind: "none" };

export interface LinkHead {
  name: string;
  /** «пробная на 360 дней» or «трекинг-ссылка», and the page: before the source. */
  before: string[];
  source: LinkSourceFact;
  /** The date it was made, its state: after the source. */
  after: string[];
  /** All-time of the link: fans, who pays, the money. */
  figures: LinkFigure[];
  /** «28 кликов». */
  clicks: string;
}

function trialWords(days: number): string {
  return `пробная на ${days} ${ruPlural(days, "день", "дня", "дней")}`;
}

export function linkHead(link: OfLink, pageLabel: string | null): LinkHead {
  const binding = link.binding;
  const source: LinkSourceFact = binding === null
    ? { kind: "none" }
    : {
      kind: "bound",
      channelKey: binding.channelKey,
      title: binding.channelTitle,
      contractor: binding.contractor
        ? `${binding.contractor.contractorTitle} с ${dayMonth(moscowDayOf(binding.contractor.validFrom), moscowDayOf(link.observedAt))}`
        : null,
    };
  const state = linkStateView(link);
  const fans = link.fans;
  const spenders = link.spenders;
  return {
    name: link.name ?? `Ссылка ${link.linkRef}`,
    before: [
      link.linkKind === "trial" ? (link.trialDays === null ? "пробная ссылка" : trialWords(link.trialDays)) : "трекинг-ссылка",
      ...(pageLabel ? [pageLabel] : []),
    ],
    source,
    after: [
      ...(link.linkCreatedAt ? [`создана ${dayMonth(moscowDayOf(link.linkCreatedAt), moscowDayOf(link.observedAt))}`] : []),
      `${state.label.toLowerCase()}${state.detail ? ` ${state.detail}` : ""}`,
    ],
    figures: [
      fans === null
        ? { value: null, word: "фанов не знаем" }
        : { value: fans.toLocaleString("ru-RU"), word: ruPlural(fans, "фан", "фана", "фанов") },
      spenders === null
        ? { value: null, word: "кто платит, не знаем" }
        : { value: spenders.toLocaleString("ru-RU"), word: ruPlural(spenders, "платит", "платят", "платят") },
      link.vendorMoney.netMills === null
        ? { value: null, word: "доход неизвестен" }
        : { value: formatMills(link.vendorMoney.netMills), word: "принесли" },
    ],
    clicks: clicksWord(link.clicks),
  };
}
