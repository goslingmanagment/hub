import { memo, useMemo, useState, type CSSProperties } from "react";
import { ChevronLeft, ChevronRight, Clock3, GripVertical, Minimize2, Maximize2, X } from "lucide-react";
import { formatTimeOfDay as time } from "@agency_hub_core/ui/format";
import { activityRuns, PACE_WINDOW_MINUTES, REPLY_LINE_MIN_REPLIES, REPLY_WINDOW_MINUTES, waitText } from "@agency_hub_core/ui/shiftReview";
import type { ReviewIndex } from "./data.js";
import { absoluteSpan, centered, lengthOf, MIN, type Span } from "./interval.js";
import { asMinutes, marks, path, tracks, type Tracks } from "./tracks.js";
import { translate, useBrush, type Brush } from "./useBrush.js";

export const decimal = (n: number) => n.toLocaleString("ru-RU", { maximumFractionDigits: 1 });
export const duration = (n: number | null) => n === null ? "—" : waitText(n);
const pct = (n: number, total: number) => (n * 100 / total).toFixed(4) + "%";
const bounds = (s: Span, n: number): CSSProperties => ({ left: pct(s.from, n), width: pct(lengthOf(s), n) });

function Line({ values, max, kind, average, open }: {
  values: (number | null)[]; max: number; kind: string; average?: number; open?: number[];
}) {
  const size = values.length;
  return <svg className={"sw-line sw-" + kind} viewBox={"0 0 " + size + " 100"} preserveAspectRatio="none" aria-hidden>
    <defs><linearGradient id={"sw-fill-" + kind} x1="0" x2="0" y1="0" y2="1">
      <stop stopColor="currentColor" stopOpacity=".23"/><stop offset="1" stopColor="currentColor" stopOpacity=".01"/>
    </linearGradient></defs>
    {kind === "reply" && <rect x={0} width={size} y={94 - 600 * 85 / max} height={300 * 85 / max} fill="currentColor" opacity=".07"/>}
    <path d={path(values, max, true)} fill={"url(#sw-fill-" + kind + ")"}/>
    {open && <path d={path(open, max, true)} fill="currentColor" opacity=".2"/>}
    <path d={path(values, max)} stroke="currentColor" strokeWidth="1.85" vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" fill="none"/>
    {average !== undefined && <path d={"M0 " + (94 - average * 85 / max) + "H" + size}
      stroke="currentColor" strokeOpacity=".65" strokeWidth="1" strokeDasharray="4 4" vectorEffect="non-scaling-stroke"/>}
  </svg>;
}

/** Keep all three paths and marks stationary throughout a drag. */
const Plot = memo(function Plot({ index, series }: { index: ReviewIndex; series: Tracks }) {
  const { minutes, shift } = index;
  const n = minutes.length;
  const { ticks, pauses, breaks, dots } = marks(index);
  return <div className="sw-plot" aria-hidden>
    {ticks.map((tick) => <div key={tick} className="sw-tick" style={{ left: pct(tick, n) }}>
      <span>{time(tick === n ? shift.end : minutes[tick]!.at)}</span>
    </div>)}
    {pauses.map((p, i) => <i key={i} style={bounds(p, n)} className="sw-pause"/>)}
    <Line values={series.pace} max={series.top.pace} kind="pace" average={series.average}/>
    <Line values={series.reply} max={series.top.reply} kind="reply"/>
    <Line values={series.waiting} max={series.top.waiting} kind="wait" open={series.open}/>
    <div className="sw-beat">{activityRuns(minutes).map((run) =>
      <i key={run.from} data-state={run.state} style={bounds(asMinutes(index, run.from, run.to), n)}/>)}</div>
    <div className="sw-breaks">{breaks.map((b, i) => <i key={i} data-kind={b.kind} style={bounds(b, n)}/>)}</div>
    {[...dots.entries()].map(([at, count]) => <i className="sw-sale" key={at} data-many={count > 1 || undefined} style={{ left: pct(at + .5, n) }}/>)}
  </div>;
});

const jumpNames = { drop: "Спад", peak: "Пик темпа", median: "Пик медианы", queue: "Пик очереди" };
type Props = Brush & { index: ReviewIndex; compact: boolean };
export function Timeline({ index, compact, ...brush }: Props) {
  const { minutes, totals, shift } = index;
  const [width, setWidth] = useState<number>(PACE_WINDOW_MINUTES);
  const [expanded, setExpanded] = useState(false);
  const series = useMemo(() => tracks(index, width), [index, width]);
  const { span, commit } = brush;
  const n = minutes.length;
  const { cursor, handlers, dragging } = useBrush(n, brush);
  const at = Math.min(n - 1, cursor ?? (span ? span.to - 1 : n - 1));
  const minute = minutes[at]!;
  const hovered = cursor !== null || span !== null;
  const label = (s: Span) => {
    const range = absoluteSpan(index, s);
    return time(range.from) + "–" + time(range.to);
  };
  const pick = (m: number) => commit(centered(span ? Math.floor((span.to + span.from) / 2) : at, m, n));
  const move = (delta: number) => { if (span) commit(translate(span, "move", delta, n)); };
  const pause = shift.pauses.some((p) => p.from < minute.at + MIN && p.to > minute.at);
  const rest = shift.pausePolicy?.breaks.find((p) => p.from < minute.at + MIN && p.to > minute.at);
  const sales = index.sales.filter((s) => s.at >= minute.at && s.at < minute.at + MIN);
  const lines = [
    { key: "pace", name: "Темп", value: hovered ? series.pace[at] : decimal(series.average), sub: (hovered ? "за " : "среднее / ") + width + " мин",
      hint: "Личные исходящие без Hi. Пунктир показывает среднее за смену, полоса внизу — активность расширения." },
    { key: "reply", name: "Медиана", value: duration(hovered ? series.reply[at] ?? null : totals.replyMedianSeconds), sub: hovered ? "за " + REPLY_WINDOW_MINUTES + " мин" : "за смену",
      hint: "Ответы за последние 30 минут. Линия видна от пяти ответов, полоса — ориентир 5–10 минут." },
    { key: "wait", name: "В очереди", value: hovered ? series.waiting[at] : series.top.waiting === 4 ? Math.max(...series.waiting) : series.top.waiting, sub: hovered ? "ждут ответа" : "максимум",
      hint: "Ждут ответа в эту минуту. Насыщенная часть — без ответа до конца смены. Молчащие с прошлой смены исключены." },
  ];
  return <section className="sw-timeline" aria-label="Пульс смены" data-compact={compact && !expanded || undefined}>
    <header>
      <h2>Пульс смены</h2>
      <div className="sw-options" role="group" aria-label="Окно темпа">
        {[5, 10, 30].map((w) => <button key={w} aria-pressed={width === w} onClick={() => setWidth(w)}>{w} мин</button>)}
      </div>
      <div className="sw-jumps">
        {(Object.keys(jumpNames) as (keyof typeof jumpNames)[]).map((key) => {
          const s = series.landmarks[key];
          return <button key={key} disabled={!s} onClick={() => s && commit(s)} title={s ? label(s) : "Нет данных для этого участка"}>
            {jumpNames[key]}
          </button>;
        })}
      </div>
      {compact && <button className="sw-icon sw-resize" onClick={() => setExpanded(!expanded)}
        title={expanded ? "Уменьшить график" : "Увеличить график"} aria-label={expanded ? "Уменьшить график" : "Увеличить график"}>
        {expanded ? <Minimize2 size={16}/> : <Maximize2 size={16}/>}
      </button>}
    </header>
    <div className="sw-graph">
      <div className="sw-labels">
        {lines.map((l) => <div key={l.key} className={"sw-" + l.key} title={l.hint}>
          <span>{l.name}</span><b>{l.value}</b><small>{l.sub}</small>
        </div>)}
      </div>
      <div className="sw-area" role="slider" aria-label="Интервал разбора смены" tabIndex={0}
        aria-valuemin={0} aria-valuemax={n - 1} aria-valuenow={span?.from ?? 0}
        aria-valuetext={span ? label(span) : "Вся смена"}
        aria-description="Стрелки двигают окно. Shift и стрелки меняют правую границу, Alt и стрелки левую. Escape снимает выделение."
        data-drag={dragging || undefined} {...handlers}>
        <Plot index={index} series={series}/>
        {span && <div className="sw-brush" style={bounds(span, n)}>
          <div data-grip="left"><GripVertical size={13}/></div>
          <div data-grip="right"><GripVertical size={13}/></div>
        </div>}
        {cursor !== null && <div className="sw-guide" style={{ left: pct(at + .5, n) }}>
          {!dragging && <div className="sw-pop" data-flip={at > n / 2 || undefined}>
            <strong>{time(minute.at)} МСК</strong>
            <span>Темп за {width} мин <b>{series.pace[at]}{minute.paceHi > 0 && width === 10 ? " · +" + minute.paceHi + " Hi" : ""}</b></span>
            <span>Ответов за 30 мин <b>{minute.replies}</b></span>
            <span>Медиана <b>{minute.replies >= REPLY_LINE_MIN_REPLIES ? duration(minute.replyMedianSeconds) : "мало ответов"}</b></span>
            <span>Ждут · более 10 мин <b>{series.waiting[at]} · {minute.waitingLong}</b></span>
            <span>Расширение <b>{minute.activity === "input" ? "активно" : minute.activity === "open" ? "открыто" : "нет сигнала"}</b></span>
            {(pause || rest) && <span>{pause ? "Пауза" : rest?.kind === "rest" ? "Перерыв" : "Отлучка"}{rest && " · " + rest.minutes + " мин"}</span>}
            {sales.length > 0 && <span>Покупки PPV и чаевые <b>{sales.length}</b></span>}
          </div>}
        </div>}
      </div>
    </div>
    <footer>
      {span ? <>
        <div className="sw-time">
          <button className="sw-icon" disabled={span.from === 0} onClick={() => move(-5)} aria-label="На 5 минут раньше"><ChevronLeft size={17}/></button>
          <b>{label(span)}</b>
          <button className="sw-icon" disabled={span.to === n} onClick={() => move(5)} aria-label="На 5 минут позже"><ChevronRight size={17}/></button>
        </div>
        <div className="sw-options" role="group" aria-label="Длина выделения">
          {[10, 20, 30, 60].map((m) => <button key={m} disabled={n < m} aria-pressed={lengthOf(span) === m} onClick={() => pick(m)}>{m}</button>)} мин
        </div>
        <button className="sw-clear" onClick={() => commit(null)}><X size={14}/>Вся смена</button>
      </> : <span className="sw-help"><Clock3 size={15}/>Выделите участок, чтобы увидеть переписки. Клик открывает 20 минут.</span>}
      <span className="sw-legend"><i/>Пауза <i/>Покупки PPV и чаевые</span>
    </footer>
  </section>;
}
