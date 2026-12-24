import { isHubBeta } from "@/lib/hubEdition";
import { useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { Search } from "lucide-react";

import { ChartTable } from "@/components/charts/ChartTable";
import { ShareBar } from "@/components/charts/ShareBar";
import { Pagination } from "@/components/shared/Pagination";
import { Segmented } from "@/components/ui/Segmented";
import { formatCount, formatMills, formatPercent } from "@/lib/format";
import { buildPageSectionRoute } from "@/lib/navigation";

import { DayChart } from "./DayChart.js";
import { ChartBody, StatsCard, StatsEmpty } from "./StatsCard.js";
import {
  WEEKDAYS,
  WEEKDAY_NAMES,
  countryName,
  countryRows,
  heatGrid,
  isBuiltInGroup,
  lengthLabel,
  mediaShownRows,
  peakOf,
  safeOffset,
  shownTags,
  tagRows,
  tagSortAvailable,
  trackingGroupLabel,
  trackingTotals,
  type Audience,
  type SourcePick,
  type TagSort,
  type TrackingGroupRow,
} from "./audience-model.js";
import {
  ALL_SOURCES_COLOR,
  HOUR_IN_PROGRESS_NOTE,
  HOUR_MS,
  bucketInProgress,
  formatStatsDay,
  formatStatsHour,
  formatStatsRange,
  sentence,
  sourceColor,
  sourceLabel,
} from "./creator-stats-model.js";

export { audienceSources, type SourcePick } from "./audience-model.js";

const FOR_YOU = 0;

const windowNote = "Это окно Fansly: переключатель периода на него не влияет.";

/** The picked source's colour; «Все» has its own. */
function pickColor(source: SourcePick): string {
  return source === "all" ? ALL_SOURCES_COLOR : sourceColor(source);
}

// ── tracking links ───────────────────────────────────────────────────────────

/** Visits of a group: claims on Fansly's own links, clicks on the creator's (with their claims under them). */
function LinkVisits({ row }: { row: TrackingGroupRow }) {
  if (isBuiltInGroup(row.group)) return <>{row.claims === null ? "—" : formatCount(row.claims)}</>;
  return (
    <>
      {row.clicks === null ? "—" : formatCount(row.clicks)}
      {row.claims !== null && row.claims > 0 && <span className="stats-cell-sub">визитов {formatCount(row.claims)}</span>}
    </>
  );
}

function followRate(subscriptions: number | null, follows: number | null): string {
  return subscriptions !== null && follows !== null && follows > 0
    ? formatPercent((subscriptions / follows) * 100, { precise: true })
    : "—";
}

/**
 * «Ссылки»: what the page's tracking links brought over the period, by where they
 * lead from. Fansly's own (For You, Suggestions, Search) count a visit as a claim,
 * the creator's a click: the two never add up, so the total row has none.
 */
export function TrackingLinksPanel({ data, pageLabel, periodText }: { data: Audience; pageLabel: string; periodText: string }) {
  const links = data.trackingLinks;
  const groups = links?.groups ?? [];
  const totals = trackingTotals(groups);
  const count = (value: number | null) => (value === null ? "—" : formatCount(value));
  if (!isHubBeta) return (
    <StatsCard
      wide
      id="stats-links"
      title="Ссылки: откуда фолловы и подписки"
      description={`За ${periodText}, по дням Fansly (UTC). Доход до комиссии: после комиссии Fansly по ссылкам не отдаёт. Фильтр «Откуда пришли» на ссылки не действует.`}
      measure={<Link className="link stats-card-link" to={buildPageSectionRoute(pageLabel, "promo")}>Все ссылки</Link>}
    >
      {links === null ? (
        <StatsEmpty>У {pageLabel} трекинг-ссылок пока нет.</StatsEmpty>
      ) : groups.length === 0 ? (
        <StatsEmpty>За {periodText} по ссылкам {pageLabel} переходов и подписок пока нет.</StatsEmpty>
      ) : (
        <div className="table-wrap">
          <table className="data-table stats-links-table">
            <thead>
              <tr>
                <th scope="col">Источник</th>
                {/* On a phone the units that never add up give their room to follows, subscriptions and money. */}
                <th scope="col" className="num stats-col-wide">Визиты / клики</th>
                <th scope="col" className="num">Фолловы</th>
                <th scope="col" className="num">Подписки</th>
                <th scope="col" className="num stats-col-wide">Подписки / фолловы</th>
                <th scope="col" className="num">До комиссии</th>
              </tr>
            </thead>
            <tbody>
              {groups.map((row) => (
                <tr key={row.group}>
                  <td className={row.group === "unknown" ? "muted" : undefined}>{trackingGroupLabel(row)}</td>
                  <td className="num stats-col-wide"><LinkVisits row={row} /></td>
                  <td className="num">{count(row.follows)}</td>
                  <td className="num">{count(row.subscriptions)}</td>
                  <td className="num stats-col-wide">{followRate(row.subscriptions, row.follows)}</td>
                  <td className="num">{row.grossMills === null ? "—" : formatMills(row.grossMills)}</td>
                </tr>
              ))}
              {groups.length > 1 && (
                <tr className="row-total">
                  <td>Итого</td>
                  <td className="num muted stats-col-wide">—</td>
                  <td className="num">{count(totals.follows)}</td>
                  <td className="num">{count(totals.subscriptions)}</td>
                  <td className="num stats-col-wide">{followRate(totals.subscriptions, totals.follows)}</td>
                  <td className="num">{totals.grossMills === null ? "—" : formatMills(totals.grossMills)}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </StatsCard>
  );

  return (
    <StatsCard
      wide
      id="stats-links"
      title="Подписки по ссылкам"
      description={`Все источники за ${periodText} по UTC. Fansly показывает доход по ссылкам до комиссии.`}
      measure={<Link className="link stats-card-link" to={buildPageSectionRoute(pageLabel, "promo")}>Все ссылки</Link>}
    >
      {links === null ? (
        <StatsEmpty>У {pageLabel} трекинг-ссылок пока нет.</StatsEmpty>
      ) : groups.length === 0 ? (
        <StatsEmpty>За {periodText} по ссылкам {pageLabel} переходов и подписок пока нет.</StatsEmpty>
      ) : (
        <div className="table-wrap">
          <table className="data-table stats-links-table">
            <thead>
              <tr>
                <th scope="col">Источник</th>
                {/* On a phone the units that never add up give their room to follows, subscriptions and money. */}
                <th scope="col" className="num stats-col-wide">Визиты / клики</th>
                <th scope="col" className="num">Фолловы</th>
                <th scope="col" className="num">Подписки</th>
                <th scope="col" className="num stats-col-wide">Подписки / фолловы</th>
                <th scope="col" className="num">До комиссии</th>
              </tr>
            </thead>
            <tbody>
              {groups.map((row) => (
                <tr key={row.group}>
                  <td className={row.group === "unknown" ? "muted" : undefined}>{trackingGroupLabel(row)}</td>
                  <td className="num stats-col-wide"><LinkVisits row={row} /></td>
                  <td className="num">{count(row.follows)}</td>
                  <td className="num">{count(row.subscriptions)}</td>
                  <td className="num stats-col-wide">{followRate(row.subscriptions, row.follows)}</td>
                  <td className="num">{row.grossMills === null ? "—" : formatMills(row.grossMills)}</td>
                </tr>
              ))}
              {groups.length > 1 && (
                <tr className="row-total">
                  <td>Итого</td>
                  <td className="num muted stats-col-wide">—</td>
                  <td className="num">{count(totals.follows)}</td>
                  <td className="num">{count(totals.subscriptions)}</td>
                  <td className="num stats-col-wide">{followRate(totals.subscriptions, totals.follows)}</td>
                  <td className="num">{totals.grossMills === null ? "—" : formatMills(totals.grossMills)}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </StatsCard>
  );
}

// ── countries ────────────────────────────────────────────────────────────────

const COUNTRIES_PAGE = isHubBeta ? 7 : 15;

export function CountriesPanel({ data, source, pageLabel, periodText }: { data: Audience; source: SourcePick; pageLabel: string; periodText: string }) {
  const [offset, setOffset] = useState(0);
  const rows = useMemo(() => countryRows(data, source), [data, source]);
  const all = source === "all";
  const total = rows.reduce((sum, row) => sum + row.views, 0);
  const max = rows.reduce((top, row) => Math.max(top, row.views), 0);
  const partial = data.countriesCoveredDays > 0 && data.countriesCoveredDays < data.window.days;
  const start = safeOffset(offset, rows.length, COUNTRIES_PAGE);
  const page = rows.slice(start, start + COUNTRIES_PAGE);
  const lead = isHubBeta ? (all
    ? "Просмотры медиа и визиты профиля."
    : `Просмотры из «${sourceLabel(source)}». Визиты профиля доступны для всех источников вместе.`) : (all
    ? "Откуда смотрят медиа: просмотры видео и фото, визиты профиля."
    : `Откуда смотрят медиа из «${sourceLabel(source)}». Визиты профиля общие для всех источников — они под «Все».`);
  return (
    <StatsCard
      wide
      id="stats-countries"
      title={isHubBeta ? "География аудитории" : "Страны"}
      description={partial ? `${lead} За ${data.countriesCoveredDays} из ${data.window.days} дней: остальные ещё не собраны.` : lead}
      footer={rows.length > COUNTRIES_PAGE ? <Pagination offset={start} limit={COUNTRIES_PAGE} total={rows.length} onPageChange={setOffset} /> : undefined}
    >
      {rows.length === 0 ? <StatsEmpty>На {pageLabel} за {periodText} стран пока нет: сбор аудитории только начался.</StatsEmpty> : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Страна</th>
                <th scope="col" className="stats-bar-col"><span className="sr-only">Доля полосой</span></th>
                <th scope="col" className="num">Просмотры</th>
                <th scope="col" className={all ? "num stats-col-wide" : "num"}>Доля</th>
                {all && <th scope="col" className="num">Визиты</th>}
              </tr>
            </thead>
            <tbody>
              {page.map((row) => (
                <tr key={`${source}-${row.country}`}>
                  <td className={row.country.trim() === "" ? "muted" : undefined}>{countryName(row.country)}</td>
                  <td className="stats-bar-col"><ShareBar value={row.views} max={max} color={pickColor(source)} /></td>
                  <td className="num">{row.views > 0 ? formatCount(row.views) : "—"}</td>
                  <td className={all ? "num stats-col-wide" : "num"}>{total > 0 && row.views > 0 ? formatPercent((row.views / total) * 100, { precise: true }) : "—"}</td>
                  {all && <td className="num">{row.profileVisits !== null && row.profileVisits > 0 ? formatCount(row.profileVisits) : "—"}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </StatsCard>
  );
}

// ── active hours ─────────────────────────────────────────────────────────────

/** Views (video and photo) per weekday and hour, moved from UTC to Moscow time, Monday first. */
export function ActiveHoursPanel({ data, source, pageLabel }: { data: Audience; source: SourcePick; pageLabel: string }) {
  const cells = data.activeHours?.cells ?? [];
  const grid = useMemo(() => heatGrid(cells, source), [cells, source]);
  const max = Math.max(0, ...grid.flat());
  const peak = peakOf(grid);
  const table = useRef<HTMLTableElement>(null);
  const [picked, setPicked] = useState<{ weekday: number; hour: number } | null>(null);
  const [hover, setHover] = useState<{ weekday: number; hour: number } | null>(null);
  const selected = picked ?? peak;
  const point = hover ?? selected;
  const span = data.activeHours ? formatStatsRange(data.activeHours.fromDay, data.activeHours.toDay) : null;
  const hours = Array.from({ length: 24 }, (_, hour) => hour);
  const color = pickColor(source);
  if (!isHubBeta) return (
    <StatsCard
      wide
      id="stats-hours-grid"
      title="Когда смотрят"
      description={span ? `${sentence(`Просмотры видео и фото по дням недели и часам Москвы, ${span}`)} ${windowNote}` : "Просмотры видео и фото по дням недели и часам Москвы."}
    >
      {cells.length === 0 || max === 0 ? <StatsEmpty>Для {pageLabel} сетка часов ещё не собрана.</StatsEmpty> : (
        <div className="card-body">
          <div className="stats-heatmap-wrap">
            <table className="stats-heatmap">
              <thead>
                <tr>
                  <th scope="col" className="stats-heatmap-corner">МСК</th>
                  {hours.map((hour) => <th key={hour} scope="col">{hour % 3 === 0 ? hour : ""}</th>)}
                </tr>
              </thead>
              <tbody>
                {grid.map((row, index) => (
                  <tr key={WEEKDAYS[index]}>
                    <th scope="row">{WEEKDAYS[index]}</th>
                    {row.map((value, hour) => (
                      <td key={hour} title={`${WEEKDAYS[index]}, ${hour}:00 — ${formatCount(value)} просмотров`}>
                        {value > 0 && <span style={{ opacity: 0.12 + 0.88 * (value / max), background: color }} />}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {peak && (
            <p className="stats-heatmap-peak">
              Больше всего — {WEEKDAY_NAMES[peak.weekday]}, {peak.hour}:00–{(peak.hour + 1) % 24}:00 по Москве: {formatCount(peak.value)} просмотров.
            </p>
          )}
          <div className="stats-chart-table">
            <ChartTable
              caption="Просмотры по часам и дням недели"
              rows={hours}
              rowKey={(hour) => String(hour)}
              columns={[
                { key: "hour", label: "Час", value: (hour) => `${hour}:00` },
                ...WEEKDAYS.map((day, index) => ({ key: day, label: day, num: true, value: (hour: number) => formatCount(grid[index]![hour]!) })),
              ]}
            />
          </div>
          <p className="sr-only">Дни недели: {WEEKDAY_NAMES.join(", ")}.</p>
        </div>
      )}
    </StatsCard>
  );

  return (
    <StatsCard
      wide
      id="stats-hours-grid"
      title="Когда смотрят"
      description={span ? `${span} · По Москве. Период задаёт Fansly.` : "Просмотры по московскому времени."}
    >
      {cells.length === 0 || max === 0 ? <StatsEmpty>Для {pageLabel} сетка часов ещё не собрана.</StatsEmpty> : (
        <div className="card-body">
          <div className="stats-heatmap-wrap">
            <table className="stats-heatmap" ref={table} onMouseLeave={() => setHover(null)} aria-label="Просмотры по часам Москвы">
              <thead>
                <tr>
                  <th scope="col" className="stats-heatmap-corner">МСК</th>
                  {hours.map((hour) => <th key={hour} scope="col">{hour % 3 === 0 ? hour : ""}</th>)}
                </tr>
              </thead>
              <tbody>
                {grid.map((row, index) => (
                  <tr key={WEEKDAYS[index]}>
                    <th scope="row">{WEEKDAYS[index]}</th>
                    {row.map((value, hour) => (
                      <td key={hour} title={`${WEEKDAYS[index]}, ${hour}:00 — ${formatCount(value)} просмотров`}>
                        <button
                          type="button"
                          aria-label={`${WEEKDAY_NAMES[index]}, ${hour}:00 · ${formatCount(value)}`}
                          tabIndex={selected?.weekday === index && selected.hour === hour ? 0 : -1}
                          data-active={point?.weekday === index && point.hour === hour}
                          onMouseEnter={() => setHover({ weekday: index, hour })}
                          onClick={() => setPicked({ weekday: index, hour })}
                          onFocus={() => { setPicked({ weekday: index, hour }); setHover(null); }}
                          onKeyDown={(event) => {
                            const delta: Record<string, [number, number]> = {
                              ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
                            };
                            const step = delta[event.key];
                            if (!step) return;
                            event.preventDefault();
                            const day = (index + step[0] + grid.length) % grid.length;
                            const next = (hour + step[1] + hours.length) % hours.length;
                            table.current?.tBodies[0]?.rows[day]?.cells[next + 1]?.querySelector("button")?.focus();
                          }}
                        >
                          {value > 0 && <span style={{ opacity: 0.12 + 0.88 * (value / max), background: color }} />}
                        </button>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {peak && point && (
            <div className="stats-heatmap-peak">
              <div>
                <span>{WEEKDAY_NAMES[point.weekday]}, {point.hour}:00–{(point.hour + 1) % 24}:00</span>
                <b>{formatCount(grid[point.weekday]![point.hour]!)} просмотров</b>
              </div>
              {peak.weekday === point.weekday && peak.hour === point.hour
                ? <span className="stats-peak-flag">Пик просмотров</span>
                : <button type="button" className="link" onClick={() => { setPicked(null); setHover(null); }}>Показать пик</button>}
            </div>
          )}
          <div className="stats-chart-table">
            <ChartTable
              caption="Просмотры по часам и дням недели"
              rows={hours}
              rowKey={(hour) => String(hour)}
              columns={[
                { key: "hour", label: "Час", value: (hour) => `${hour}:00` },
                ...WEEKDAYS.map((day, index) => ({ key: day, label: day, num: true, value: (hour: number) => formatCount(grid[index]![hour]!) })),
              ]}
            />
          </div>
          <p className="sr-only">Дни недели: {WEEKDAY_NAMES.join(", ")}.</p>
        </div>
      )}
    </StatsCard>
  );
}

// ── tags ─────────────────────────────────────────────────────────────────────

const TAGS_PAGE = isHubBeta ? 10 : 25;

function formatLift(points: number): string {
  const text = Math.abs(points).toFixed(1).replace(".", ",");
  return points > 0 ? `+${text}` : points < 0 ? `−${text}` : "0";
}

const TAG_SORTS: ReadonlyArray<{ value: TagSort; label: string }> = [
  { value: "views", label: "Просмотры" },
  { value: "completed", label: "До конца" },
  { value: "lift", label: "К среднему" },
  { value: "platform", label: "На Fansly" },
];

export function TagsPanel({ data, source, pageLabel, onPick }: {
  data: Audience;
  source: SourcePick;
  pageLabel: string;
  onPick: (source: SourcePick) => void;
}) {
  const [offset, setOffset] = useState(0);
  const [query, setQuery] = useState("");
  const [picked, setSort] = useState<TagSort>("views");
  const all = data.tags?.rows ?? [];
  const rows = useMemo(() => tagRows(data, source), [data, source]);
  // An order is offered only when some tag has its number («К среднему» exists for one source at a time).
  const sorts = useMemo(() => TAG_SORTS.filter((entry) => tagSortAvailable(rows, entry.value)), [rows]);
  const sort = sorts.some((entry) => entry.value === picked) ? picked : "views";
  const shown = useMemo(() => shownTags(rows, sort, query), [rows, sort, query]);
  // A phone keeps the order's column: «До конца» and «К среднему» give way to the number across Fansly when the tags
  // are ordered by it, and «К среднему» to nothing when it says nothing.
  const liftWide = sort === "platform" || !sorts.some((entry) => entry.value === "lift");
  // The bars are of the rows found, not of the whole list: a search's best match fills its bar.
  const max = shown.reduce((top, row) => Math.max(top, row.views ?? 0), 0);
  const span = data.tags ? formatStatsRange(data.tags.fromDay, data.tags.toDay) : null;
  const start = safeOffset(offset, shown.length, TAGS_PAGE);
  const page = shown.slice(start, start + TAGS_PAGE);
  const color = pickColor(source);
  const count = (value: number | null) => (value === null ? "—" : formatCount(value));

  return (
    <StatsCard
      wide
      id="stats-tags"
      title="Теги"
      description={span ? `${sentence(`По каким тегам находили медиа, ${span}`)} ${windowNote}` : "По каким тегам находили медиа."}
      measure={sorts.length > 1 ? (
        <Segmented
          label="Порядок"
          value={sort}
          onChange={(value) => {
            setSort(value);
            setOffset(0);
          }}
          options={sorts.map((entry) => ({ value: entry.value, label: entry.label }))}
        />
      ) : undefined}
      footer={shown.length > TAGS_PAGE ? <Pagination offset={start} limit={TAGS_PAGE} total={shown.length} onPageChange={setOffset} /> : undefined}
    >
      {all.length === 0 ? (
        <StatsEmpty>На {pageLabel} тегов за это окно пока нет.</StatsEmpty>
      ) : rows.length === 0 ? (
        <StatsEmpty action={<button type="button" className="btn btn-sm" onClick={() => onPick(FOR_YOU)}>Показать For You</button>}>
          По этому источнику Fansly тегов не отдаёт.
        </StatsEmpty>
      ) : (
        <>
          <div className="stats-tags-search">
            <label className="stats-search">
              <span className="sr-only">Найти тег</span>
              <Search size={16} aria-hidden="true" className="stats-search-icon" />
              <input
                type="search"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setOffset(0);
                }}
                placeholder="Найти тег"
                className="input stats-search-input"
              />
            </label>
            {query.trim() !== "" && (
              <span className="stats-search-found">
                {shown.length === 0 ? "ничего не нашлось" : `${formatCount(shown.length)} из ${formatCount(rows.length)}`}
              </span>
            )}
          </div>
          {shown.length === 0 ? (
            <StatsEmpty action={<button type="button" className="btn btn-sm" onClick={() => setQuery("")}>Сбросить поиск</button>}>
              Тега «{query.trim()}» среди {formatCount(rows.length)} нет.
            </StatsEmpty>
          ) : (
            <div className="table-wrap">
              <table className="data-table stats-tags-table">
                <thead>
                  <tr>
                    <th scope="col">Тег</th>
                    <th scope="col" className="stats-bar-col"><span className="sr-only">Доля полосой</span></th>
                    <th scope="col" className="num">Просмотры</th>
                    <th scope="col" className={sort === "platform" ? "num stats-col-wide" : "num"}>До конца</th>
                    <th scope="col" className={liftWide ? "num stats-col-wide" : "num"}>К среднему</th>
                    {/* The column the tags are ordered by stays on a phone too. */}
                    <th scope="col" className={sort === "platform" ? "num" : "num stats-col-wide"}>На всём Fansly: просмотры</th>
                    <th scope="col" className="num stats-col-wide">На всём Fansly: посты</th>
                  </tr>
                </thead>
                <tbody>
                  {page.map((row) => (
                    <tr key={`${source}-${row.tag}`}>
                      <td>{row.named ? `#${row.tag}` : <span className="muted">Без названия</span>}</td>
                      <td className="stats-bar-col"><ShareBar value={row.views ?? 0} max={max} color={color} /></td>
                      <td className="num">{count(row.views)}</td>
                      <td className={sort === "platform" ? "num stats-col-wide" : "num"}>{count(row.completedViews)}</td>
                      <td className={liftWide ? "num stats-col-wide" : "num"}>
                        {row.lift === null ? "—" : <span className={row.lift > 0 ? "delta-up" : row.lift < 0 ? "delta-down" : ""}>{formatLift(row.lift)}</span>}
                      </td>
                      <td className={sort === "platform" ? "num muted" : "num muted stats-col-wide"}>{row.named ? count(row.platformViewCount) : "—"}</td>
                      <td className="num muted stats-col-wide">{row.named ? count(row.platformPostCount) : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </StatsCard>
  );
}

// ── benchmarks ───────────────────────────────────────────────────────────────

export { lengthLabel } from "./audience-model.js";

export function BenchmarksPanel({ data, source, pageLabel }: { data: Audience; source: SourcePick; pageLabel: string }) {
  const shownSource = source === "all" ? FOR_YOU : source;
  const rows = (data.benchmarks?.rows ?? []).filter((row) => row.source === shownSource && (row.mediaCount ?? 0) > 0)
    .sort((a, b) => a.lengthBucket - b.lengthBucket);
  const maxCompletion = Math.max(0, ...rows.map((row) => row.completionRate ?? 0));
  const span = data.benchmarks ? formatStatsRange(data.benchmarks.fromDay, data.benchmarks.toDay) : null;
  const lead = source === "all" ? "Показан For You: средний досмотр между источниками не складывается. " : "";
  return (
    <StatsCard
      id="stats-benchmarks"
      title="Досмотр по длине видео"
      description={`${lead}${sentence(`Как досматривают видео разной длины${span ? `, ${span}` : ""}`)} ${windowNote}`}
    >
      {rows.length === 0 ? <StatsEmpty>Сравнения по длине для {pageLabel} ещё нет.</StatsEmpty> : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Длина</th>
                <th scope="col" className="num">Видео</th>
                <th scope="col" className="num">Средний досмотр</th>
                <th scope="col" className="stats-bar-col-sm"><span className="sr-only">До конца полосой</span></th>
                <th scope="col" className="num">До конца</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.lengthBucket}>
                  <td className="whitespace-nowrap">{lengthLabel(row.minMs, row.maxMs)}</td>
                  <td className="num">{row.mediaCount === null ? "—" : formatCount(row.mediaCount)}</td>
                  <td className="num">{row.avgWatchPercent === null ? "—" : formatPercent(row.avgWatchPercent)}</td>
                  <td className="stats-bar-col-sm"><ShareBar value={row.completionRate ?? 0} max={maxCompletion} color={sourceColor(shownSource)} /></td>
                  <td className="num">{row.completionRate === null ? "—" : formatPercent(row.completionRate * 100)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </StatsCard>
  );
}

// ── media shown ──────────────────────────────────────────────────────────────

export function MediaShownPanel({ data, source, pageLabel }: { data: Audience; source: SourcePick; pageLabel: string }) {
  const view = useMemo(() => mediaShownRows(data, source), [data, source]);
  const series = view.sources.map((value) => ({ key: String(value), label: sourceLabel(value), color: sourceColor(value) }));
  const daily = view.granularity === "day";
  const note = (row: Record<string, unknown>) =>
    !daily && typeof row.bucketStart === "string" && bucketInProgress(row.bucketStart, HOUR_MS) ? HOUR_IN_PROGRESS_NOTE : null;
  return (
    <StatsCard
      id="stats-media-shown"
      title="Сколько разных медиа показывали"
      description={daily
        ? "Один замер Fansly в сутки, в 03:00 по Москве: сколько разных медиа он показывал. За выбранный период."
        : "По часам за последние 72 часа: сколько разных медиа Fansly показывал."}
    >
      {view.rows.length === 0 || series.length === 0 ? <StatsEmpty>Замеров показов для {pageLabel} пока нет.</StatsEmpty> : (
        <ChartBody
          chart={<DayChart fromZero hours={!daily} rows={view.rows} series={series} height={240} note={note} />}
          rows={view.rows}
          rowKey={(row) => row.bucketStart}
          caption={daily ? "Сколько разных медиа показывали по дням" : "Сколько разных медиа показывали по часам"}
          columns={[
            { key: "at", label: daily ? "День" : "Час", value: (row) => (daily ? formatStatsDay(row.bucketStart) : formatStatsHour(row.bucketStart)) },
            ...series.map((entry) => ({ key: entry.key, label: entry.label, num: true, value: (row: (typeof view.rows)[number]) => (typeof row[entry.key] === "number" ? formatCount(row[entry.key] as number) : "—") })),
          ]}
        />
      )}
    </StatsCard>
  );
}
