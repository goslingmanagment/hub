import type { CreatorStatsAudienceResponse } from "@agency_hub_core/contracts";

import { HOUR_MS, rowTotalViews, type DayPoint } from "./creator-stats-model.js";

// The shapes «Аудитория» draws, from Fansly's audience answers. Pure: no React.

export type Audience = CreatorStatsAudienceResponse;
/** «Все» or one source of Fansly. */
export type SourcePick = "all" | number;

function picked(source: SourcePick, value: number): boolean {
  return source === "all" || source === value;
}

/**
 * The sources worth a button: those with a number above zero in some block.
 * Fansly answers source 4 with empty rows; a button that shows nothing is not one.
 */
export function audienceSources(data: Audience): number[] {
  const sources = new Set<number>();
  for (const row of data.countries) if ((rowTotalViews(row) ?? 0) > 0) sources.add(row.source);
  for (const row of data.tags?.rows ?? []) if ((rowTotalViews(row) ?? 0) > 0) sources.add(row.source);
  for (const cell of data.activeHours?.cells ?? []) if ((rowTotalViews(cell) ?? 0) > 0) sources.add(cell.source);
  for (const row of data.benchmarks?.rows ?? []) if ((row.mediaCount ?? 0) > 0) sources.add(row.source);
  for (const row of data.mediaShown) if ((row.mediaShown ?? 0) > 0) sources.add(row.source);
  return [...sources].sort((a, b) => a - b);
}

const regionNames = typeof Intl.DisplayNames === "function" ? new Intl.DisplayNames(["ru"], { type: "region" }) : null;

/** A country by its code; Fansly's empty code is a country it could not tell. */
export function countryName(code: string): string {
  if (code.trim() === "") return "Страна не определена";
  if (!/^[A-Z]{2}$/.test(code)) return code;
  try {
    return regionNames?.of(code) ?? code;
  } catch {
    return code;
  }
}

export interface CountryRow {
  country: string;
  /** Video and photo views of the picked source (or all). */
  views: number;
  /** The country's page-wide profile visits: under «Все» only (they belong to no source). */
  profileVisits: number | null;
}

/**
 * Countries by views. Under «Все» every country with views or visits, its visits
 * page-wide (a country may have visits and no views, or no row of some source);
 * under one source only the countries it brought, without visits: a page-wide
 * number beside one source's views would read as that source's.
 */
export function countryRows(data: Audience, source: SourcePick): CountryRow[] {
  const views = new Map<string, number>();
  for (const row of data.countries) {
    if (!picked(source, row.source)) continue;
    const value = rowTotalViews(row);
    if (value === null) continue;
    views.set(row.country, (views.get(row.country) ?? 0) + value);
  }
  const rows: CountryRow[] = [];
  if (source === "all") {
    const visits = new Map(data.countryVisits.map((entry) => [entry.country, entry.profileVisits]));
    for (const country of new Set([...views.keys(), ...visits.keys()])) {
      const seen = views.get(country) ?? 0;
      const visited = visits.get(country) ?? null;
      if (seen === 0 && (visited ?? 0) === 0) continue;
      rows.push({ country, views: seen, profileVisits: visited });
    }
  } else {
    for (const [country, seen] of views) if (seen > 0) rows.push({ country, views: seen, profileVisits: null });
  }
  return rows.sort((a, b) => b.views - a.views || (b.profileVisits ?? 0) - (a.profileVisits ?? 0) || a.country.localeCompare(b.country));
}

/** A length in seconds, or in whole minutes: «90 с», «3 мин». */
function lengthPart(ms: number): { value: number; unit: "с" | "мин" } {
  return ms < 60_000 || ms % 60_000 !== 0 ? { value: Math.round(ms / 1_000), unit: "с" } : { value: ms / 60_000, unit: "мин" };
}

/** Fansly's length buckets as it cuts them: «0–6 с», «40–90 с», «от 90 с», «1–3 мин». */
export function lengthLabel(minMs: number | null, maxMs: number | null): string {
  if (minMs === null && maxMs === null) return "—";
  const min = lengthPart(Math.max(0, minMs ?? 0));
  if (maxMs === null || maxMs <= 0) return `от ${min.value} ${min.unit}`;
  const max = lengthPart(maxMs);
  return min.unit === max.unit || min.value === 0 ? `${min.value}–${max.value} ${max.unit}` : `${min.value} ${min.unit} – ${max.value} ${max.unit}`;
}

export interface MediaShownView {
  granularity: "day" | "hour";
  /** The sources drawn: those with a reading above zero. */
  sources: number[];
  rows: DayPoint[];
}

/**
 * How many different media Fansly showed, as points. One reading a day: the days
 * read, nothing between them (no 23 made-up zeros). A reading an hour: the hours,
 * a gap where an hour was not read.
 */
export function mediaShownRows(data: Audience, source: SourcePick): MediaShownView {
  const sources = [...new Set(data.mediaShown.filter((row) => (row.mediaShown ?? 0) > 0).map((row) => row.source))]
    .filter((value) => picked(source, value))
    .sort((a, b) => a - b);
  const granularity = data.mediaShownGranularity;
  const keyOf = (hour: string) => (granularity === "day" ? hour.slice(0, 10) : new Date(Date.parse(hour)).toISOString());
  const values = new Map<string, number>();
  const buckets = new Set<string>();
  for (const row of data.mediaShown) {
    if (!sources.includes(row.source)) continue;
    const at = keyOf(row.hour);
    buckets.add(at);
    if (row.mediaShown === null) continue;
    const key = `${at}|${row.source}`;
    values.set(key, Math.max(values.get(key) ?? 0, row.mediaShown));
  }
  const ordered = [...buckets].sort();
  const points: string[] = [];
  if (granularity === "hour" && ordered.length > 0) {
    for (let at = Date.parse(ordered[0]!); at <= Date.parse(ordered.at(-1)!); at += HOUR_MS) points.push(new Date(at).toISOString());
  } else {
    points.push(...ordered);
  }
  const rows = points.map((at) => {
    const point: DayPoint = { bucketStart: at };
    for (const value of sources) point[String(value)] = values.get(`${at}|${value}`) ?? null;
    return point;
  });
  return { granularity, sources, rows };
}

export const WEEKDAYS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"] as const;
export const WEEKDAY_NAMES = ["понедельник", "вторник", "среда", "четверг", "пятница", "суббота", "воскресенье"] as const;
const MOSCOW_OFFSET_HOURS = 3;

/** Views (video and photo) per weekday and hour, moved from UTC to Moscow time, Monday first. */
export function heatGrid(cells: ReadonlyArray<{ source: number; weekday: number; hour: number; views: number | null; imageViews?: number | null }>, source: SourcePick): number[][] {
  const grid = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  for (const cell of cells) {
    if (!picked(source, cell.source)) continue;
    const shifted = cell.weekday * 24 + cell.hour + MOSCOW_OFFSET_HOURS;
    const weekday = Math.floor(shifted / 24) % 7; // 0 = Sunday
    const hour = shifted % 24;
    grid[(weekday + 6) % 7]![hour]! += rowTotalViews(cell) ?? 0;
  }
  return grid;
}

/** The busiest cell of the grid; null when it is all zeros. */
export function peakOf(grid: readonly (readonly number[])[]): { weekday: number; hour: number; value: number } | null {
  let peak: { weekday: number; hour: number; value: number } | null = null;
  grid.forEach((row, weekday) => row.forEach((value, hour) => {
    if (value > 0 && (peak === null || value > peak.value)) peak = { weekday, hour, value };
  }));
  return peak;
}

export interface TagRow {
  tag: string;
  named: boolean;
  views: number | null;
  completedViews: number | null;
  lift: number | null;
  platformViewCount: number | null;
  platformPostCount: number | null;
}

/** A name or a number: a number Fansly sent instead of a name is never shown. */
export function isNamedTag(tag: string): boolean {
  return !/^\d+$/.test(tag);
}

/**
 * The tags of the picked source (or all), the most viewed first. Views add up
 * over sources; the numbers across all of Fansly are the tag's own, the same on
 * every source's row: taken once, never added.
 */
export function tagRows(data: Audience, source: SourcePick): TagRow[] {
  const groups = new Map<string, NonNullable<Audience["tags"]>["rows"]>();
  for (const row of data.tags?.rows ?? []) {
    if (!picked(source, row.source)) continue;
    groups.set(row.tag, [...(groups.get(row.tag) ?? []), row]);
  }
  const sum = <R>(list: readonly R[], pick: (row: R) => number | null) =>
    list.every((row) => pick(row) === null) ? null : list.reduce((acc, row) => acc + (pick(row) ?? 0), 0);
  const most = <R>(list: readonly R[], pick: (row: R) => number | null) =>
    list.reduce<number | null>((acc, row) => {
      const value = pick(row);
      return value === null ? acc : acc === null ? value : Math.max(acc, value);
    }, null);
  return [...groups.entries()].map(([tag, list]) => {
    const single = list.length === 1 ? list[0]! : null;
    return {
      tag,
      named: isNamedTag(tag),
      views: sum(list, rowTotalViews),
      completedViews: sum(list, (row) => row.completedViews),
      lift: single && single.liftAvailable !== false && single.liftPoints !== null ? single.liftPoints : null,
      platformViewCount: most(list, (row) => row.platformViewCount),
      platformPostCount: most(list, (row) => row.platformPostCount),
    };
  }).sort((a, b) => (b.views ?? -1) - (a.views ?? -1) || a.tag.localeCompare(b.tag));
}

/** A list's offset that still shows a page: past the end (a shorter list after a switch), the last page. */
export function safeOffset(offset: number, total: number, pageSize: number): number {
  if (offset < total || total === 0) return total === 0 ? 0 : Math.max(0, offset);
  return Math.max(0, Math.floor((total - 1) / pageSize) * pageSize);
}

/** What the tags are ordered by, the most first: views, views to the end, the lift, views across all of Fansly. */
export type TagSort = "views" | "completed" | "lift" | "platform";

const TAG_SORT_VALUE: Readonly<Record<TagSort, (row: TagRow) => number | null>> = {
  views: (row) => row.views,
  completed: (row) => row.completedViews,
  lift: (row) => row.lift,
  // A tag without a name has no number across Fansly worth ranking by.
  platform: (row) => (row.named ? row.platformViewCount : null),
};

/** Whether some tag has a number to order by: views always; the rest only when Fansly sent them. */
export function tagSortAvailable(rows: readonly TagRow[], sort: TagSort): boolean {
  return sort === "views" || rows.some((row) => TAG_SORT_VALUE[sort](row) !== null);
}

/**
 * The tags a search keeps (a part of the name, any case, «#» optional; a tag
 * without a name is never found by one), the most first by `sort`, the unknown
 * ones last; equal ones by views, then by name.
 */
export function shownTags(rows: readonly TagRow[], sort: TagSort, query: string): TagRow[] {
  const needle = query.trim().replace(/^#/, "").toLocaleLowerCase("ru");
  const kept = needle === "" ? [...rows] : rows.filter((row) => row.named && row.tag.toLocaleLowerCase("ru").includes(needle));
  const value = TAG_SORT_VALUE[sort];
  return kept.sort((a, b) => {
    const left = value(a);
    const right = value(b);
    if (left !== right) {
      if (left === null) return 1;
      if (right === null) return -1;
      return right - left;
    }
    return (b.views ?? -1) - (a.views ?? -1) || a.tag.localeCompare(b.tag);
  });
}

// ── tracking links ───────────────────────────────────────────────────────────

export type TrackingGroupRow = NonNullable<Audience["trackingLinks"]>["groups"][number];

/** A group's name; the creator's own links say how many there are. */
export function trackingGroupLabel(row: Pick<TrackingGroupRow, "group" | "links">): string {
  switch (row.group) {
    case "fyp":
      return "For You";
    case "suggestions":
      return "Рекомендации";
    case "search":
      return "Поиск";
    case "fansly_other":
      return "Другие ссылки Fansly";
    case "own":
      return `Свои ссылки (${row.links})`;
    case "unknown":
      return "Прочие ссылки";
  }
}

/** Fansly counts a visit of its built-in links as a claim, of the creator's as a click. */
export function isBuiltInGroup(group: TrackingGroupRow["group"]): boolean {
  return group === "fyp" || group === "suggestions" || group === "search" || group === "fansly_other";
}

/** The groups' sums of what adds up across them: follows, subscriptions, money (visits and clicks do not). */
export function trackingTotals(groups: readonly TrackingGroupRow[]): { follows: number | null; subscriptions: number | null; grossMills: number | null } {
  const sum = (pick: (row: TrackingGroupRow) => number | null) =>
    groups.every((row) => pick(row) === null) ? null : groups.reduce((acc, row) => acc + (pick(row) ?? 0), 0);
  return { follows: sum((row) => row.follows), subscriptions: sum((row) => row.subscriptions), grossMills: sum((row) => row.grossMills) };
}
