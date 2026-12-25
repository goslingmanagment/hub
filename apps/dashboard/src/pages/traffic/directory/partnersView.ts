import type { OfLinkChannelsResponse } from "@agency_hub_core/contracts";
import { addDays, moscowDayOf } from "@agency_hub_core/look/moscow";
import { scopedTraffic } from "@/lib/trafficNavigation";
import { formatDayRange } from "@agency_hub_core/look/format";
import type { Term } from "../sourcesView";
import { dayMonth, sourcePagePath } from "../trafficDays";
import { activeOn, byNumber, combine, matches, rollup, type Report, type Series, type Source } from "./report";

interface Assignment {
  key: string;
  title: string;
  terms: Term[];
  href: string;
  counter: boolean;
}

export interface Partner {
  key: string;
  title: string;
  assignments: Assignment[];
  series: Series;
  rows: Source[];
  active: boolean;
  counter: boolean;
  since: string;
  note: string | null;
  paid: Term["paid"];
  income: number | null;
  partial: boolean;
  totalLinks: number;
  firstDay: string;
  noContract: boolean;
}

function termLabel(terms: Term[], today: string) {
  const starts = terms.map((term) => moscowDayOf(term.validFrom)).sort();
  const ends = terms.map((term) => term.validTo ? addDays(moscowDayOf(term.validTo), -1) : null).sort();
  if (ends.includes(null)) return "с " + dayMonth(starts[0]!, today);
  return formatDayRange(starts[0]!, ends.at(-1)!);
}

/** Only days covered by this supplier's assignment. A term change must not
 * transfer the outgoing supplier's days to the new one. */
function withinTerm(report: Report, source: Source, terms: Term[]): Source {
  const mask = report.slots.map(({ date }) => terms.some((term) => activeOn(term, date)));
  const slice = (series: Series): Series => {
    const days = series.days.map((values, i) => mask[i] ? values : combine([]));
    return { days, prior: days.map(() => combine([])), now: combine(days), before: combine([]) };
  };
  return {
    ...source, ...slice(source), alert: null,
    links: source.links.map((link) => ({ ...link, ...slice(link) })),
  };
}

export function partnersFor(all: OfLinkChannelsResponse, report: Report, scope: string, search: string): Partner[] {
  const groups = new Map<string, Assignment[]>();
  for (const channel of all.channels) {
    const key = channel.channelKey;
    const belongs = channel.counterPage ? channel.counterPage.label === scope : channel.segments.some((part) => part.pageLabel === scope);
    if (!key || !belongs) continue;
    for (const term of channel.contractors) {
      const owned = groups.get(term.contractorKey) ?? [];
      const exists = owned.find((item) => item.key === key);
      if (exists) exists.terms.push(term);
      else owned.push({ key, title: channel.channelTitle ?? key, terms: [term], href: scopedTraffic(sourcePagePath(key), scope), counter: !!channel.counterPage });
      groups.set(term.contractorKey, owned);
    }
  }
  const firstDay = all.seriesFloorAt ? moscowDayOf(all.seriesFloorAt) : all.range.from;
  const partners: Partner[] = [];
  for (const [key, assignments] of groups) {
    const terms = assignments.flatMap((item) => item.terms);
    const title = terms[0]!.contractorTitle;
    const rows = assignments.flatMap((assignment) => {
      const source = report.sources.find((one) => one.key === assignment.key);
      if (!source || !report.slots.some(({ date }) => assignment.terms.some((term) => activeOn(term, date)))) return [];
      return [withinTerm(report, source, assignment.terms)];
    });
    const counter = assignments.every((item) => item.counter);
    const own = all.contractors.find((contractor) => contractor.contractorKey === key);
    const known = own?.segments.some((part) => part.vendorNetMills !== null);
    const began = all.channels.flatMap((channel) => channel.contractors)
      .filter((term) => term.contractorKey === key).map((term) => moscowDayOf(term.validFrom)).sort()[0]!;
    const links = rows.flatMap((row) => row.links);
    if (!matches(search, title, ...assignments.map((one) => one.title), ...links.map((link) => link.title))) continue;
    partners.push({
      key, title, assignments, rows, counter,
      series: rollup(rows.filter((item) => item.counter === counter), report.dates.span),
      active: terms.some((term) => activeOn(term, report.dates.today)),
      since: termLabel(terms, report.dates.today), note: terms.find((part) => part.note)?.note ?? null,
      // The journal repeats the same supplier-level amount on every assignment.
      paid: terms.find((term) => term.paid !== null)?.paid ?? null,
      income: !counter && known && own ? own.totals.vendorNetMills : null,
      partial: !!own && own.flags.some((flag) => flag === "money_unknown" || flag === "no_baseline"),
      totalLinks: links.length,
      firstDay: began > firstDay ? began : firstDay,
      noContract: false,
    });
  }
  partners.sort((a, b) => Number(b.active) - Number(a.active) || Number(a.counter) - Number(b.counter)
    || byNumber(a.series.now.fans, b.series.now.fans) || a.title.localeCompare(b.title, "ru"));
  const rest = report.sources.filter((source) => !all.channels.some((ch) => ch.channelKey === source.key && ch.contractors.length));
  if (rest.length && matches(search, "Без подрядчика", ...rest.map((row) => row.title), ...rest.flatMap((row) => row.links.map((link) => link.title)))) {
    partners.push({
      key: "independent", title: "Без подрядчика", assignments: [], rows: rest, counter: false,
      series: rollup(rest.filter((source) => !source.counter), report.dates.span),
      active: false, since: "", note: null, paid: null, income: null, partial: false,
      totalLinks: rest.flatMap((row) => row.links).length, firstDay, noContract: true,
    });
  }
  return partners;
}
