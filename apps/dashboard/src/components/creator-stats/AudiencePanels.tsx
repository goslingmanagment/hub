import { useMemo, useState } from "react";

import { ChartTable } from "@/components/charts/ChartTable";
import { ShareBar } from "@/components/charts/ShareBar";
import { Pagination } from "@/components/shared/Pagination";
import { formatCount, formatPercent } from "@/lib/format";

import { DayChart } from "./DayChart.js";
import { ChartBody, StatsCard, StatsEmpty } from "./StatsCard.js";
import {
  WEEKDAYS,
  WEEKDAY_NAMES,
  countryName,
  countryRows,
  heatGrid,
  lengthLabel,
  mediaShownRows,
  peakOf,
  safeOffset,
  tagRows,
  type Audience,
  type SourcePick,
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

// ── countries ────────────────────────────────────────────────────────────────

const COUNTRIES_PAGE = 15;

export function CountriesPanel({ data, source, pageLabel, periodText }: { data: Audience; source: SourcePick; pageLabel: string; periodText: string }) {
  const [offset, setOffset] = useState(0);
  const rows = useMemo(() => countryRows(data, source), [data, source]);
  const all = source === "all";
  const total = rows.reduce((sum, row) => sum + row.views, 0);
  const max = rows.reduce((top, row) => Math.max(top, row.views), 0);
  const partial = data.countriesCoveredDays > 0 && data.countriesCoveredDays < data.window.days;
  const start = safeOffset(offset, rows.length, COUNTRIES_PAGE);
  const page = rows.slice(start, start + COUNTRIES_PAGE);
  const lead = all
    ? "Откуда смотрят медиа: просмотры видео и фото, визиты профиля."
    : `Откуда смотрят медиа из «${sourceLabel(source)}». Визиты профиля общие для всех источников — они под «Все».`;
  return (
    <StatsCard
      wide
      id="stats-countries"
      title="Страны"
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
  const span = data.activeHours ? formatStatsRange(data.activeHours.fromDay, data.activeHours.toDay) : null;
  const hours = Array.from({ length: 24 }, (_, hour) => hour);
  const color = pickColor(source);
  return (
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
}

// ── tags ─────────────────────────────────────────────────────────────────────

const TAGS_PAGE = 25;

function formatLift(points: number): string {
  const text = Math.abs(points).toFixed(1).replace(".", ",");
  return points > 0 ? `+${text}` : points < 0 ? `−${text}` : "0";
}

export function TagsPanel({ data, source, pageLabel, onPick }: {
  data: Audience;
  source: SourcePick;
  pageLabel: string;
  onPick: (source: SourcePick) => void;
}) {
  const [offset, setOffset] = useState(0);
  const all = data.tags?.rows ?? [];
  const rows = useMemo(() => tagRows(data, source), [data, source]);
  const max = rows.reduce((top, row) => Math.max(top, row.views ?? 0), 0);
  const span = data.tags ? formatStatsRange(data.tags.fromDay, data.tags.toDay) : null;
  const start = safeOffset(offset, rows.length, TAGS_PAGE);
  const page = rows.slice(start, start + TAGS_PAGE);
  const color = pickColor(source);
  const count = (value: number | null) => (value === null ? "—" : formatCount(value));

  return (
    <StatsCard
      wide
      id="stats-tags"
      title="Теги"
      description={span ? `${sentence(`По каким тегам находили медиа, ${span}`)} ${windowNote}` : "По каким тегам находили медиа."}
      footer={rows.length > TAGS_PAGE ? <Pagination offset={start} limit={TAGS_PAGE} total={rows.length} onPageChange={setOffset} /> : undefined}
    >
      {all.length === 0 ? (
        <StatsEmpty>На {pageLabel} тегов за это окно пока нет.</StatsEmpty>
      ) : rows.length === 0 ? (
        <StatsEmpty action={<button type="button" className="btn btn-sm" onClick={() => onPick(FOR_YOU)}>Показать For You</button>}>
          По этому источнику Fansly тегов не отдаёт.
        </StatsEmpty>
      ) : (
        <div className="table-wrap">
          <table className="data-table stats-tags-table">
            <thead>
              <tr>
                <th scope="col">Тег</th>
                <th scope="col" className="stats-bar-col"><span className="sr-only">Доля полосой</span></th>
                <th scope="col" className="num">Просмотры</th>
                <th scope="col" className="num">До конца</th>
                <th scope="col" className="num">К среднему</th>
                <th scope="col" className="num stats-col-wide">На всём Fansly: просмотры</th>
                <th scope="col" className="num stats-col-wide">На всём Fansly: посты</th>
              </tr>
            </thead>
            <tbody>
              {page.map((row) => (
                <tr key={`${source}-${row.tag}`}>
                  <td>{row.named ? `#${row.tag}` : <span className="muted">Без названия</span>}</td>
                  <td className="stats-bar-col"><ShareBar value={row.views ?? 0} max={max} color={color} /></td>
                  <td className="num">{count(row.views)}</td>
                  <td className="num">{count(row.completedViews)}</td>
                  <td className="num">
                    {row.lift === null ? "—" : <span className={row.lift > 0 ? "delta-up" : row.lift < 0 ? "delta-down" : ""}>{formatLift(row.lift)}</span>}
                  </td>
                  <td className="num muted stats-col-wide">{row.named ? count(row.platformViewCount) : "—"}</td>
                  <td className="num muted stats-col-wide">{row.named ? count(row.platformPostCount) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
