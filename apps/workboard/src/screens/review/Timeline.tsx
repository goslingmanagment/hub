import { useId, useMemo, useRef, useState } from "react";
import { useDismiss } from "@agency_hub_core/ui";
import {
  Check,
  ChevronDown,
  CircleHelp,
  GitCompare,
  Hand,
  Maximize2,
  Minimize2,
  SlidersHorizontal,
  Pin,
  PinOff,
  ZoomIn,
  ZoomOut,
  Flag,
  X,
  TrendingDown,
  MessageSquareText,
  MoveHorizontal,
} from "lucide-react";
import { formatDuration, formatTimeOfDay } from "@agency_hub_core/look/format";
import { ruPlural } from "@agency_hub_core/look/plural";
import { useBrush, type Brush } from "./useBrush";
import { moving, tempoFall, type Filter } from "./conversation";
import type { Pulse, Shift } from "./types";
import { Head } from "@/shared/ui/ui";
import { maxOf, clamp, path, yAt, type Values } from "@/shared/ui/Spark";
import { useWorkspace } from "./Workspace";
import { pulsePace } from "./conversation";
import { day, edgeClock, fmt, money, secs, exactTime } from "@/shared/format";
import type { Range } from "./types";
export type { Range } from "./types";
import { sum } from "./interval";
export { sum, windowStats } from "./interval";
const min = 60000;
const leftOf = (i: number, n: number) => (100 * i) / n + "%";
export const scale = (v: number) =>
  [
    3, 5, 8, 10, 12, 15, 20, 25, 30, 40, 50, 60, 80, 100, 120, 150, 180, 200, 250, 300, 400, 500, 600, 800, 900, 1200, 1800,
    2400, 3600,
  ].find((x) => x >= v) ?? v;
export function series(p: Pulse) {
  return [p.points.map((x) => x[0]), p.points.map((x) => (x[2] >= 5 ? x[1] : null)), p.points.map((x) => x[3] + x[4])];
}
const labels = ["Темп", "Медиана ответа", "Ждут ответа"];
const colors = ["var(--ui-series-1)", "var(--wb-purple)", "var(--ui-good)"];
const icons = ["сообщений за 10 мин", "окно 30 мин", "фанов"];
function pathOf(points: Values, n: number, h: number) {
  return { line: path(points, h, n), fill: path(points, h, n, true) };
}
function trackData(p: Pulse, prev: Pulse | undefined, width: number, incoming: boolean, full: boolean) {
  const n = p.points.length,
    main = series(p),
    old = prev ? series(prev) : null;
  main[0] = moving(p, width, "sent");
  if (old && prev) old[0] = moving(prev, width, "sent");
  const demand = incoming ? moving(p, width, "received") : [];
  return main.map((s, i) => {
    const prior = old?.[i]?.slice(0, n);
    const top = scale(
      Math.max(i === 1 ? 150 : 3, maxOf([...s, ...(i === 0 ? demand : []), ...(prior ?? [])].map((v) => v || 0))),
    );
    const h = i === 1 && !full ? Math.min(top, 3600) : top;
    return {
      h,
      top,
      demand: i === 0 && demand.length ? path(demand, h, n) : null,
      value: s,
      prior,
      ...pathOf(s, n, h),
      prev: prior ? path(prior, h, n) : null,
      open:
        i === 2
          ? path(
              p.points.map((x) => x[4]),
              h,
              n,
              true,
            )
          : null,
    };
  });
}
type Props = {
  p: Pulse;
  s: Shift;
  prev?: Pulse;
  range: Range;
  select: (r: Range, show?: Filter, feed?: boolean) => void;
  width?: number;
  setWidth?: (n: number) => void;
  locate?: number;
  messageAt?: number;
  onChats?: () => void;
  locked?: boolean;
  toggleLock?: () => void;
  preview?: (v: Brush | null) => void;
  shiftSpan?: (v: Brush) => void;
};
export function Timeline({
  p,
  s,
  prev,
  range,
  select,
  width = 10,
  setWidth,
  locate,
  messageAt,
  onChats,
  locked = false,
  toggleLock,
  preview,
  shiftSpan,
}: Props) {
  const { explain } = useWorkspace();
  const [compare, toggle] = useState(false),
    [sales, showSales] = useState(true),
    [pauses, showPauses] = useState(true);
  const [zoom, setZoom] = useState<Range>(null);
  const [layers, showLayers] = useState(false);
  const layerId = useId();
  const layerButton = useRef<HTMLButtonElement>(null);
  const layerMenu = useRef<HTMLDivElement>(null);
  useDismiss(layers, () => showLayers(false), [layerButton, layerMenu], layerButton);
  const [markers, showMarkers] = useState(false);
  const [large, setLarge] = useState(false);
  const [full, fullScale] = useState(false);
  const [incoming, toggleIncoming] = useState(false);
  const received = useMemo(() => moving(p, width, "received"), [p, width]);
  const fall = useMemo(() => tempoFall(p, width), [p, width]);
  const average = useMemo(() => ((pulsePace(p) ?? 0) * width) / 10, [p, width]);
  const activityPaths = useMemo(
    () => [1, 2].map((level) => p.points.map((q, j) => (q[9] === level ? "M" + j + " 0h1.04v1H" + j + "Z" : "")).join("")),
    [p],
  );
  const n = p.points.length,
    from = Math.floor(p.start / min) * min,
    data = useMemo(
      () => trackData(p, compare ? prev : undefined, width, incoming, full),
      [p, compare, prev, width, incoming, full],
    ),
    point = (i: number) => edgeClock(Math.min(p.end, from + i * min)),
    { high, peak, busy, slow } = useMemo(() => {
      const high = data.map((v) => maxOf(v.value.map((x) => x ?? 0)));
      return {
        high, peak: data[0]!.value.indexOf(high[0]!),
        busy: data[2]!.value.indexOf(high[2]!), slow: data[1]!.value.indexOf(high[1]!),
      };
    }, [data]);
  const focused = zoom && range && range[0] >= zoom[0] && range[1] <= zoom[1] ? zoom : null;
  const domain: NonNullable<Range> = focused ?? [0, n];
  const [first, last] = domain,
    count = last - first;
  const left = (i: number) => leftOf(i - first, count);
  function magnify() {
    if (!range || focused) {
      setZoom(null);
      return;
    }
    const margin = Math.max(8, Math.min(60, Math.ceil((range[1] - range[0]) / 2)));
    setZoom([Math.max(0, range[0] - margin), Math.min(n, range[1] + margin)]);
    setCursor(null);
  }
  const bucket = (a: number, b: number): [number, number] => [Math.min(a, b), Math.max(a, b) + 1];
  const pin = locate != null && locate >= first && locate < last ? locate : null;
  const { cursor, drag, setCursor, handlers } = useBrush({
    domain,
    range,
    snap: bucket,
    preview,
    focus,
    current: pin ?? (range ? range[1] - 1 : Math.max(0, peak)),
    commit: (span, preserve) => {
      showMarkers(false);
      if (!preserve) setLarge(false);
      if (shiftSpan) shiftSpan({ span, preserve });
      else select(span);
    },
    clear: () => {
      setZoom(null);
      select(null);
      setLarge(false);
    },
  });
  const active = drag ?? range;
  const current = drag
    ? drag[1] - 1
    : cursor != null && cursor >= first && cursor < last
      ? cursor
      : (pin ?? (range ? range[1] - 1 : null));
  const idx = current ?? Math.max(0, peak);
  const now = p.points[clamp(idx, 0, n - 1)]!;
  const metrics =
    current == null
      ? [fmt(average, 1), exactTime(p.totals.replyMedianSeconds), String(high[2]!)]
      : [fmt(data[0]!.value[idx]!), exactTime(data[1]!.value[idx]), fmt(now[3] + now[4])];
  const details =
    current == null
      ? ["в среднем за " + width + " мин", "за всю смену", "максимум за смену"]
      : [
          "за " + width + " мин · без Hi",
          now[2] < 5
            ? now[2] + " из 5 для графика"
            : now[2] + " " + ruPlural(now[2], "ответ", "ответа", "ответов") + " за 30 мин",
          now[5] + " дольше 10 мин",
        ];
  function focus(i: number, track = -1) {
    showMarkers(false);
    const len = track === 0 ? width : track === 1 ? 30 : track === 2 ? 10 : 20;
    const to = track < 0 ? Math.min(n, i + 10) : i + 1;
    const a = track < 0 ? Math.max(0, i - 10) : Math.max(0, to - len);
    select(bucket(a, to - 1), track === 1 ? "median" : track === 0 ? "pace" : track === 2 ? "queue" : "all");
    setCursor(null);
  }
  const step = count <= 25 ? 5 : count <= 85 ? 10 : count <= 210 ? 30 : count <= 650 ? 60 : 120;
  const ticks = useMemo(() => Array.from({ length: count }, (_, i) => i + first).filter(
    (i) => (from / min + 180 + i) % step === 0 && (i - first) / count > 0.065 && (i - first) / count < 0.935,
  ), [count, first, from, step]);
  const events = useMemo(() => s.sales
    .map((x) => ({ ...x, index: Math.floor((Date.parse(x.at) - from) / min) }))
    .filter((x) => x.index >= 0 && x.index < n), [s.sales, from, n]);
  const near = current == null ? [] : events.filter((x) => Math.abs(x.index - current) < Math.max(1, n / 150));
  const pause = current == null ? null : p.pauses.find((x) => x.from <= from + current * min && x.to > from + current * min);
  const rangeTag = active ? point(active[0]) + "–" + point(active[1]) : "";
  const prevTime = prev ? formatTimeOfDay(prev.start + idx * min) : "";
  const outside = s.sales.length - events.length;
  const tempoSwitcher = setWidth && (
    <span className="cWidth" role="group" aria-label="Окно темпа в минутах">
      {[5, 10, 30].map((v) => (
        <button
          type="button"
          key={v}
          title={"Темп за " + v + " минут"}
          aria-label={"Темп за " + v + " минут"}
          aria-pressed={v === width}
          onClick={() => setWidth(v)}
        >
          {v}
        </button>
      ))}
    </span>
  );
  return (
    <section
      className={
        "card rTimeline" +
        (large ? " rZoom" : "") +
        (locked ? " dPinned" : "") +
        (drag ? " dBrushing" : "") +
        (markers ? " dMarksOpen" : "")
      }
    >
      <Head
        title={
          <>
            <span className="dPulseName">{locked ? s.personName : "Пульс смены"}</span>
            {locked && <small className="dDay">{day(s.reportDate)}</small>}
            <button className="rHint" title="Как читать графики" aria-label="Как читать графики" onClick={explain}>
              <CircleHelp size={15} />
            </button>
            {locked && tempoSwitcher}
            {locked && (
              <span className="dReadout">
                {current != null ? (
                  <>
                    <b>{point(idx)}</b>
                    <span>
                      {now[6]} исх. · {now[8]} вх.
                    </span>
                  </>
                ) : (
                  <span>За всю смену</span>
                )}
              </span>
            )}
          </>
        }
        extra={
          <div
            className="rSwitches"
            onBlur={(e) => {
              const next = e.relatedTarget;
              if (layers && next && next !== layerButton.current && !layerMenu.current?.contains(next)) showLayers(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && markers) {
                e.stopPropagation();
                e.preventDefault();
                showMarkers(false);
              }
            }}
          >
            {locked && (
              <button
                ref={layerButton}
                className="dTool dOptions"
                title="Настроить слои графика"
                aria-label="Слои графика"
                aria-controls={layerId}
                aria-expanded={layers}
                data-changed={incoming || !sales || !pauses || (full && data[1]!.top > 3600) || (compare && !!prev)}
                onClick={() => {
                  showLayers(!layers);
                  showMarkers(false);
                }}
              >
                <SlidersHorizontal size={15} />
                <span>Слои</span>
                <ChevronDown size={12} />
              </button>
            )}
            <div ref={layerMenu} id={layerId} className="dLayers" role="group" aria-label="Слои графика">
              <button
                aria-pressed={incoming}
                onClick={() => toggleIncoming(!incoming)}
                title={"Входящие от фанов за те же " + width + " мин"}
              >
                <i className="rIncomingKey" />
                Входящие
                {locked && incoming && <Check size={14} />}
              </button>
              <button
                aria-pressed={sales}
                title={events.length + " продаж по времени, " + outside + " за границами смены"}
                onClick={() => showSales(!sales)}
              >
                <i className="dot mint" />
                Продажи
                {locked && sales && <Check size={14} />}
              </button>
              <button aria-pressed={pauses} onClick={() => showPauses(!pauses)}>
                <i className="pauseKey" />
                Паузы
                {locked && pauses && <Check size={14} />}
              </button>
              {data[1]!.top > 3600 && (
                <button
                  aria-pressed={full}
                  title="По умолчанию на шкале до 60 минут. При наведении всегда показано полное время."
                  onClick={() => fullScale(!full)}
                >
                  Вся шкала медианы
                  {locked && full && <Check size={14} />}
                </button>
              )}
              {prev && (
                <button
                  aria-pressed={compare}
                  onClick={() => toggle(!compare)}
                  title="Совместить по времени от начала смены"
                >
                  <GitCompare size={14} />
                  Прошлая смена
                  {locked && compare && <Check size={14} />}
                </button>
              )}
            </div>
            {locked && (
              <button
                className="dTool"
                title="Ключевые моменты"
                aria-label="Ключевые моменты"
                aria-expanded={markers}
                onClick={() => {
                  showMarkers(!markers);
                  showLayers(false);
                }}
              >
                <Flag size={14} />
                <span>Моменты</span>
              </button>
            )}
            {range && range[1] - range[0] < n && (
              <button
                className="dTool"
                aria-label={focused ? "Вся шкала" : "Приблизить отрезок"}
                title={focused ? "Вся шкала" : "Приблизить отрезок"}
                aria-pressed={!!focused}
                onClick={magnify}
              >
                {focused ? <ZoomOut size={16} /> : <ZoomIn size={16} />}
              </button>
            )}
            <button
              className="dTool dSize"
              aria-pressed={large}
              onClick={() => {
                setLarge(!large);
                showLayers(false);
              }}
              aria-label={large ? "Обычная высота" : "Увеличить графики"}
              title={large ? "Обычная высота" : "Увеличить графики"}
            >
              {large ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            </button>
            {toggleLock && (
              <button
                className="dTool dLock"
                aria-label={locked ? "Открепить график" : "Закрепить график над чатами"}
                title={locked ? "Открепить и вернуть большой график" : "Закрепить график над чатами"}
                aria-pressed={locked}
                onClick={() => {
                  setLarge(false);
                  showMarkers(false);
                  showLayers(false);
                  toggleLock();
                }}
              >
                {locked ? <PinOff size={15} /> : <Pin size={15} />}
                <span>{locked ? "Открепить" : "Закрепить"}</span>
              </button>
            )}
          </div>
        }
      />
      <div className="rTopLine">
        <span className="rCursorStamp">
          {current == null ? (
            <>
              <Hand size={14} />
              Выберите время
            </>
          ) : (
            <>
              <i className="dot peach" />
              {point(idx)}
            </>
          )}
        </span>
        <div>
          {current == null ? (
            <span className="rGuide">
              Выделите отрезок, чтобы открыть чаты. Тяните за середину для сдвига, за края — для изменения границ.
            </span>
          ) : (
            <>
              <b>{pause ? "Пауза" : now[9] === 2 ? "В работе" : now[9] === 1 ? "Расширение открыто" : "Нет активности"}</b>
              <span>
                За минуту {now[6]} исх. и {now[8]} вх.{now[7] ? " · +" + now[7] + " Hi" : ""}
                {incoming && (
                  <span className="cBlue">
                    {" "}
                    · {received[idx]} вх. за {width} мин
                  </span>
                )}
              </span>
              {near.length > 0 && <b className="mint">{money(sum(near.map((x) => x.netMills)))} вблизи</b>}
            </>
          )}
          {compare && prev && (
            <span className="rOld">
              <i className="dash" />{" "}
              {current == null
                ? "По минутам от старта"
                : prev.points[idx]
                  ? prevTime +
                    " · темп " +
                    data[0]!.prior?.[idx] +
                    " · " +
                    exactTime(data[1]!.prior?.[idx]) +
                    " · ждут " +
                    (prev.points[idx][3] + prev.points[idx][4])
                  : "Смена уже закончилась"}
            </span>
          )}
        </div>
      </div>
      <div className="rPlotWrap">
        <div className="rTrackNames">
          {data.map(({ h }, i) => (
            <div
              className={"rAxis rAxis" + i}
              key={i}
              title={
                i === 1 && current != null
                  ? "За последние 30 минут нужно хотя бы 5 ответов. В расчёте сейчас " + now[2]
                  : details[i]
              }
            >
              <span>
                <i className="dot" style={{ background: colors[i] }} />
                {locked
                  ? [
                      (current === null ? "Ср. темп · " : "Темп · ") + width + " мин",
                      current === null ? "Медиана за смену" : "Медиана · 30 мин",
                      current === null ? "Пик очереди" : "Ждали",
                    ][i]
                  : labels[i]}
                {i === 0 && !locked && tempoSwitcher}
              </span>
              <b>{locked && i === 1 && current != null && now[2] < 5 ? now[2] + " из 5" : metrics[i]}</b>
              <small>{details[i]}</small>
              <em>{i === 1 ? (data[i]!.top > h ? "≥ " : "") + secs(h) : fmt(h)}</em>
            </div>
          ))}
        </div>
        <div
          className="rPlot"
          role="slider"
          aria-label={
            active
              ? "Пульс смены. Стрелки сдвигают отрезок, Shift ускоряет. Escape снимает выделение"
              : "Пульс смены. Стрелками выберите минуту, Enter выделит интервал"
          }
          aria-valuemin={first}
          aria-valuemax={last - 1}
          aria-valuenow={idx}
          aria-valuetext={
            (active ? rangeTag : point(idx)) +
            ", темп " +
            data[0]!.value[idx] +
            " за " +
            width +
            " минут, медиана за 30 минут " +
            exactTime(data[1]!.value[idx]) +
            ", ждут " +
            (now[3] + now[4])
          }
          tabIndex={0}
          {...handlers}
        >
          <div className="rGrid">
            {ticks.map((i) => (
              <i style={{ left: left(i) }} key={i} />
            ))}
          </div>
          {pauses &&
            p.pauses
              .filter((x) => x.to > from + first * min && x.from < from + last * min)
              .map((x, i) => (
                <i
                  key={i}
                  className="rPause"
                  style={{
                    left: left(Math.max(first, (x.from - from) / min)),
                    width: leftOf(Math.min(last, (x.to - from) / min) - Math.max(first, (x.from - from) / min), count),
                  }}
                />
              ))}
          {data.map((v, i) => (
            <div className="rTrack" key={i}>
              {i === 1 && v.h > 300 && (
                <span
                  className="rNorm"
                  style={{
                    bottom: (((100 * 61) / 64) * 300) / v.h + "%",
                    height: (((100 * 61) / 64) * Math.min(300, v.h - 300)) / v.h + "%",
                  }}
                />
              )}
              <svg
                viewBox={[(first * 1000) / n, 0, (count * 1000) / n, 64].join(" ")}
                aria-label={labels[i] + " · " + (i === 0 ? "за " + width + " мин" : icons[i])}
                role="img"
                preserveAspectRatio="none"
              >
                <defs>
                  <linearGradient id={"track" + i} x1={0} y1={0} x2={0} y2={1}>
                    <stop stopColor={colors[i]} offset="0%" stopOpacity=".36" />
                    <stop stopColor={colors[i]} offset="100%" stopOpacity=".025" />
                  </linearGradient>
                </defs>
                <path
                  d="M0 32H1000"
                  stroke="var(--wb-grid)"
                  strokeDasharray="3 5"
                  vectorEffect="non-scaling-stroke"
                  fill="none"
                />
                {i === 0 && (
                  <path
                    d={"M0 " + yAt(average, v.h) + "H1000"}
                    stroke="var(--ui-accent)"
                    strokeOpacity=".53"
                    strokeDasharray="4 4"
                    vectorEffect="non-scaling-stroke"
                    fill="none"
                  />
                )}
                {v.demand && (
                  <path
                    d={v.demand}
                    stroke="var(--wb-blue)"
                    opacity=".87"
                    strokeWidth="1.55"
                    strokeDasharray="5 3"
                    fill="none"
                    vectorEffect="non-scaling-stroke"
                  />
                )}
                {v.prev && (
                  <path
                    d={v.prev}
                    stroke="var(--ui-text-3)"
                    strokeWidth="1.5"
                    strokeDasharray="3 4"
                    vectorEffect="non-scaling-stroke"
                    fill="none"
                  />
                )}
                <path d={v.fill} fill={"url(#track" + i + ")"} />
                {v.open && <path d={v.open} fill={colors[i]} fillOpacity=".13" />}
                <path
                  d={v.line}
                  fill="none"
                  stroke={colors[i]}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  strokeWidth="1.85"
                  vectorEffect="non-scaling-stroke"
                />
              </svg>
              {i === 1 && v.value.slice(first, last).every((x) => x == null) && (
                <span className="rInsufficient">Меньше 5 ответов за окно</span>
              )}
              {current != null && v.value[current] != null && (
                <i
                  className="rPoint"
                  style={{
                    background: colors[i],
                    left: left(current + 0.5),
                    top: (100 * yAt(v.value[current]!, v.h)) / 64 + "%",
                  }}
                />
              )}
              {i === 0 && (
                <svg className="rBeat" viewBox={first + " 0 " + count + " 1"} preserveAspectRatio="none" aria-hidden>
                  {activityPaths.map((d, i) => (
                    <path d={d} key={i} opacity={i === 1 ? 0.73 : 0.24} fill="var(--ui-text-3)" />
                  ))}
                </svg>
              )}
            </div>
          ))}
          {sales && (
            <div className="rSalesMarks">
              {events
                .filter((v) => v.index >= first && v.index < last)
                .map((sale, i) => (
                  <i
                    key={i}
                    className="rSalesDot"
                    style={{
                      left: left(sale.index + 0.5),
                      background: sale.netMills >= 0 ? "var(--ui-good)" : "var(--ui-bad)",
                    }}
                  />
                ))}
            </div>
          )}
          {active && (
            <>
              <i className="cShade" style={{ left: 0, width: left(active[0]) }} />
              <i className="cShade" style={{ right: 0, width: leftOf(last - active[1], count) }} />
              <div
                className="rPicked"
                data-grip="move"
                style={{ left: left(active[0]), width: leftOf(active[1] - active[0], count) }}
              >
                <i data-grip="left" title="Изменить начало отрезка" />
                <i data-grip="right" title="Изменить конец отрезка" />
                <span data-grip="move" title="Перетащить отрезок целиком">
                  <MoveHorizontal size={15} />
                </span>
              </div>
              {drag && (
                <b className="cDrag" style={{ left: "clamp(72px," + left((active[0] + active[1]) / 2) + ",100% - 72px)" }}>
                  <MoveHorizontal size={13} />
                  {rangeTag}
                </b>
              )}
            </>
          )}
          {!drag && messageAt != null && messageAt >= first && messageAt < last && (
            <span
              className="dMessageTick"
              aria-label={"Реплика в " + point(messageAt)}
              style={{ left: left(messageAt + 0.5) }}
            />
          )}
          {current != null && <span className="rNow" style={{ left: left(current + 0.5) }} />}
          {current != null && !drag && (
            <span className="rPinnedClock" style={{ left: "clamp(23px," + left(current + 0.5) + ",100% - 23px)" }}>
              {point(current)}
            </span>
          )}
          <div className="rTicks">
            <b>{point(first)}</b>
            {ticks.map((i) => (
              <span key={i} style={{ left: left(i) }}>
                {point(i)}
              </span>
            ))}
            <b>{point(last)}</b>
          </div>
        </div>
      </div>
      {locked && compare && prev && (
        <div className="dComparison" aria-label="Прошлая смена на графике">
          <span>
            <i className="dash" />
            {day(prev.start)}
            {current != null && prev.points[idx] && " · " + prevTime}
          </span>
          {current == null ? (
            <span>Прошлая смена по минутам от начала</span>
          ) : prev.points[idx] ? (
            <>
              <span>
                Темп <b>{data[0]!.prior?.[idx]}</b>
              </span>
              <span>
                Медиана <b>{exactTime(data[1]!.prior?.[idx])}</b>
              </span>
              <span>
                Ждали <b>{prev.points[idx][3] + prev.points[idx][4]}</b>
              </span>
            </>
          ) : (
            <span>Прошлая смена уже закончилась</span>
          )}
        </div>
      )}
      <div className="rLandmarks" onClick={() => showMarkers(false)}>
        {locked ? null : active ? (
          <>
            <button
              className="rClear"
              title="Снять выделение"
              onClick={() => {
                select(null);
                setCursor(null);
              }}
            >
              <X size={14} />
              {rangeTag}
            </button>
            {onChats ? (
              <button className="cLink" onClick={onChats}>
                <MessageSquareText size={14} />К чатам
              </button>
            ) : (
              <span>Выделено {formatDuration(active[1] - active[0])}</span>
            )}
          </>
        ) : (
          <span>Ключевые моменты</span>
        )}
        {fall && (
          <button
            title={"За " + width + " мин к предыдущим " + width + " минутам"}
            onClick={() => select(bucket(fall.from, fall.to - 1), "all", true)}
          >
            <TrendingDown size={14} color="var(--ui-series-1)" />
            Спад{" "}
            <b>
              {fall.before} → {fall.after}
            </b>{" "}
            · {point(fall.from)}
          </button>
        )}
        {peak >= 0 && high[0]! > 0 && (
          <button onClick={() => focus(peak, 0)}>
            <i className="dot peach" />
            Пик темпа <b>{high[0]!}</b> · {point(peak)}
          </button>
        )}
        {slow >= 0 && high[1]! > 0 && (
          <button onClick={() => focus(slow, 1)}>
            <i className="dot purple" />
            Пик медианы <b>{exactTime(high[1]!)}</b> · {point(slow)}
          </button>
        )}
        {busy >= 0 && high[2]! > 0 && (
          <button onClick={() => focus(busy, 2)}>
            <i className="dot mint" />
            Пик очереди <b>{high[2]!}</b> · {point(busy)}
          </button>
        )}
      </div>
    </section>
  );
}
