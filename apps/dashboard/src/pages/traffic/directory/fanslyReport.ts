import type { PagePromoResponse } from "@agency_hub_core/contracts";
import { millsToNumber, sumMills } from "@agency_hub_core/shared";
import { addDays } from "@agency_hub_core/ui/moscow";
import { formatCount, formatMills } from "@/lib/format";
import { daySlots, sumKnown } from "../trafficDays";
import type { Dates } from "./report";

export const FIELDS = ["follows", "subscriptions", "grossMills"] as const;
export type Field = typeof FIELDS[number];
export const NAMES = { follows: "Фолловеры", subscriptions: "Подписки", grossMills: "Доход до комиссии" };
type SourceLink = PagePromoResponse["trackingLinks"][number];
type TrafficDay = PagePromoResponse["trackingDays"][number];
type Counts = Pick<TrafficDay, Field> & { partial: Field[] };
export type LinkSeries = {
  link: SourceLink;
  title: string;
  builtin: boolean;
  days: Counts[];
  prior: Counts[];
  now: Counts;
  before: Counts;
};

export function valueText(value: number | null, field: Field) {
  if (value === null) return "—";
  return field === "grossMills" ? formatMills(value) : formatCount(value);
}

function totals(rows: Counts[]): Counts {
  const sums = rows.flatMap((row) => row.grossMills === null ? [] : [row.grossMills]);
  return {
    follows: sumKnown(rows.map((one) => one.follows)),
    subscriptions: sumKnown(rows.map((one) => one.subscriptions)),
    grossMills: sums.length ? millsToNumber(sumMills(sums)) : null,
    partial: FIELDS.filter((name) => rows.some((row) => row.partial.includes(name))),
  };
}

// The promo endpoint is sparse. An absent row means zero activity only
// within the link's observed lifetime in the 90-day UTC feed.
function reading(day: string, value: TrafficDay | undefined, link: SourceLink, floor: string): Counts {
  if (day < floor) return { follows: null, subscriptions: null, grossMills: null, partial: [...FIELDS] };
  if (value) return { ...value, partial: FIELDS.filter((name) => value[name] === null) };
  if (link.createdAt && day < link.createdAt.slice(0, 10)) {
    return { follows: null, subscriptions: null, grossMills: null, partial: [] };
  }
  if (day > link.lastSeenDay || (link.missingSince && day >= link.missingSince.slice(0, 10))) {
    return { follows: null, subscriptions: null, grossMills: null, partial: [...FIELDS] };
  }
  return { follows: 0, subscriptions: 0, grossMills: 0, partial: [] };
}

export function fanslyReport(data: PagePromoResponse, dates: Dates) {
  const slots = daySlots(dates.start, 2 * dates.span, dates.today);
  const floor = addDays(dates.today, -89);
  const readings = new Map(data.trackingDays.map((day) => [day.linkRef + "/" + day.day, day]));
  const links: LinkSeries[] = data.trackingLinks.map((link) => {
    const all = slots.map(({ date }) => reading(date, readings.get(link.linkRef + "/" + date), link, floor));
    const days = all.slice(dates.span);
    const prior = all.slice(0, dates.span);
    return {
      link, days, prior, title: link.label || link.description || `Ссылка · ${link.linkRef.slice(-6)}`, builtin: link.linkType === 1,
      now: totals(days), before: totals(prior),
    };
  });
  const current = slots.slice(dates.span);
  const days = current.map((_, i) => totals(links.map((row) => row.days[i]!)));
  const prior = current.map((_, i) => totals(links.map((row) => row.prior[i]!)));
  return { slots: current, days, prior, links, now: totals(days), before: totals(links.map((row) => row.before)) };
}

export type FanslyReport = ReturnType<typeof fanslyReport>;
