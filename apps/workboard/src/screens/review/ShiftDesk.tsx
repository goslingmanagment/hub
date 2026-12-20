import { ArrowDownRight, ArrowUpRight, ChartNoAxesCombined, ChevronRight, Clock3, Gauge, MessagesSquare } from "lucide-react";
import { useMemo, type ReactNode } from "react";
import { shiftReviewMedian } from "@agency_hub_core/contracts";
import { Money } from "@agency_hub_core/ui";
import { formatMills, formatTimeOfDay } from "@agency_hub_core/ui/format";
import { formatReplyMedian, perHourMills } from "@/shared/metrics";
import type { ReviewIndex } from "./data.js";
import { absoluteSpan, intervalOf, lengthOf, MIN, type buildMinutes, type Interval, type Span } from "./interval.js";
import { decimal, duration, Timeline } from "./Timeline.js";
import { tracks } from "./tracks.js";
import { REVIEW_TABS, type ReviewChange, type ReviewTab } from "./useReviewParams.js";
import type { Brush } from "./useBrush.js";
import "./desk.css";

const sections = { overview: "Обзор", chats: "Переписки", quality: "Качество", sales: "Продажи", report: "Отчёт" };
type Activity = ReturnType<typeof buildMinutes>;

function Summary({ index, pick, update }: { index: ReviewIndex; pick: Brush["commit"]; update: (c: ReviewChange) => void }) {
  const { totals: t, shift } = index;
  const { average, sent, landmarks } = useMemo(() => tracks(index, 10), [index]);
  const perHour = perHourMills(shift.salesNetMills, shift.workedMinutes);
  const items = [
    { label: "Темп за 10 мин", value: decimal(average), note: sent + " личных · без Hi", Icon: Gauge,
      go: () => pick(landmarks.drop ?? landmarks.peak), title: "Открыть наибольший спад темпа" },
    { label: "Медиана ответа", value: formatReplyMedian(t.replyMedianSeconds), note: "Ответов · " + t.replies, Icon: Clock3,
      go: () => landmarks.median ? pick(landmarks.median) : update({ section: "quality" }), title: "К пику медианы" },
    { label: shift.ongoing ? "Ждут ответа" : "Без ответа к концу", value: t.unanswered, note: "За последние 10 мин · " + t.unansweredLate,
      Icon: MessagesSquare, go: () => update({ section: "chats", show: "unanswered", chat: null, msg: null, q: "", span: null }),
      title: "Диалоги без ответа" },
    { label: "Продажи в час", value: perHour === null ? "—" : formatMills(perHour),
      note: formatMills(shift.salesNetMills) + " за смену", Icon: ChartNoAxesCombined,
      go: () => update({ section: "sales" }), title: "Разобрать продажи" },
  ];
  return <section className="sw-overview" aria-label="За всю смену">
    {items.map(({ label, value, note, Icon, go, title }) => <button key={label} title={title} onClick={go}>
      <span><Icon size={16}/>{label}<ChevronRight size={14}/></span>
      <b>{value}</b><small>{note}</small>
    </button>)}
  </section>;
}

function Change({ value, before, inverse }: { value: number | null; before: number | null | undefined; inverse?: boolean }) {
  if (value === null || before == null) return null;
  const delta = Math.round((value - before) * 10) / 10;
  if (!delta) return null;
  const Icon = delta > 0 ? ArrowUpRight : ArrowDownRight;
  return <small data-good={(delta > 0) !== !!inverse}><Icon size={13}/>{inverse ? duration(Math.abs(delta)) : decimal(Math.abs(delta))}</small>;
}

export function SegmentSummary({ index, span, segment, activity }: {
  index: ReviewIndex; span: Span; segment: Interval; activity: Activity;
}) {
  const prev = useMemo(() => {
    const range = { from: span.from - lengthOf(span), to: span.from };
    return range.from >= 0 ? intervalOf(activity.index, range, absoluteSpan(index, range)) : null;
  }, [activity, index, span]);
  const times = absoluteSpan(index, span);
  const paused = index.shift.pauses.reduce((sum, p) => sum + Math.max(0, Math.min(times.to, p.to) - Math.max(times.from, p.from)), 0);
  return <div className="sw-interval">
    <div><span>Темп / 10 мин</span><b>{decimal(segment.pace)}</b><Change value={segment.pace} before={prev?.pace}/></div>
    <div><span>Медиана · {segment.replies} отв.</span><b>{duration(segment.median)}</b>
      <Change value={segment.median} before={prev?.median} inverse/></div>
    <div><span>Входящие</span><b>{segment.incoming}</b></div>
    <div><span>Исходящие</span><b>{segment.sent}</b></div>
    <div><span>Ждут в конце</span><b>{span.to === index.minutes.length ? index.totals.unanswered : segment.open}</b></div>
    <div className="sw-comparison"><span>{prev ? "Сравнение с предыдущими " + lengthOf(span) + " мин" : "За выделенный участок"}</span>
      <b>{paused > 0 ? "Пауза · " + decimal(paused / MIN) + " мин" : segment.long ? "Ответов дольше 10 мин · " + segment.long
        : "Активных чатов · " + segment.rows.size}</b></div>
  </div>;
}

function Quality({ activity, index, update }: { activity: Activity; index: ReviewIndex; update: (c: ReviewChange) => void }) {
  const t = index.totals;
  const values = [...activity.pages.values()].flatMap((p) => p.delays).sort((a,b) => a - b);
  const limits = [60, 180, 300, 600, 1_200, Infinity];
  const ranges = ["до минуты", "1–3 мин", "3–5 мин", "5–10 мин", "10–20 мин", "больше 20 мин"];
  const bars = limits.map((edge, i) => values.filter((x) => x <= edge && x > (limits[i - 1] ?? -1)).length);
  const max = Math.max(1, ...bars);
  return <div className="sw-quality">
    <section className="sw-card">
      <h2>Скорость ответа</h2>
      <p>Половина ответов · {duration(t.replyMedianSeconds)} {values.length > 0 && " · 90% за " + duration(values[Math.ceil(values.length * .9) - 1]!)}</p>
      <div className="sw-hist">{ranges.map((label, i) => <div key={label}><span>{label}</span>
        <div><i style={{ width: bars[i]! / max * 100 + "%" }}/></div><b>{bars[i]}</b></div>)}</div>
      <button onClick={() => update({ section: "chats", show: "waited", span: null, chat: null, msg: null, q: "" })}>
        Долго ждали <ChevronRight size={15}/></button>
    </section>
    <section className="sw-card">
      <h2>По страницам</h2><p>Личные сообщения без Hi · вся смена</p>
      <div className="sw-pages">
        <header><span>Страница</span><span>Вход.</span><span>Исх.</span><span>Медиана</span></header>
        {[...activity.pages].map(([page, p]) => <button key={page}
          onClick={() => update({ section: "chats", chat: null, show: "all", page, span: null, q: "", msg: null })}>
          <span>{page}</span><b>{p.received}</b><b>{p.sent}</b><b>{duration(shiftReviewMedian(p.delays))}</b></button>)}
      </div>
      <p>ИИ без правки · {t.aiUnedited} из {t.textMessages} текстов. Приветствия Hi в этом показателе не учитываются.</p>
    </section>
  </div>;
}

function Sales({ index, update, description }: { index: ReviewIndex; update: (c: ReviewChange) => void; description: ReactNode }) {
  const { shift, chats, totals } = index;
  const paid = chats.filter((chat) => chat.shiftNetMills > 0).sort((a, b) => b.shiftNetMills - a.shiftNetMills);
  return <div className="sw-quality">
    <section className="sw-card">
      <h2>Продажи за смену · <Money mills={shift.salesNetMills}/></h2>
      <p>Куплено PPV · {totals.ppvBought} из {totals.ppvSent} отправленных</p>
      {description}
      <button onClick={() => update({ section: "report" })}>Перейти к отчёту <ChevronRight size={15}/></button>
    </section>
    <section className="sw-card">
      <h2>Диалоги с продажами</h2>
      <p>Доля смены по каждому чату. Остальные продажи учитываются отдельно.</p>
      <div className="sw-sales">
        {paid.length === 0 && <span>В переписках нет продаж, отнесённых к этой смене.</span>}
        {paid.map((r) => <button key={r.key} onClick={() => update({ section: "chats", chat: r.key, msg: null, span: null, page: null, q: "", show: "all" })}>
          <span>{r.fanDisplayName || r.fanUsername || r.fanRef || "Чат"}<small>{r.pageLabel}</small></span>
          <Money mills={r.shiftNetMills}/><ChevronRight size={15}/>
        </button>)}
      </div>
    </section>
  </div>;
}

export function ShiftDesk({ index, section, update, activity, segment, sheet, report, notes, tiles, description, ...brush }: Brush & {
  index: ReviewIndex; section: ReviewTab; update: (change: ReviewChange) => void; activity: Activity;
  segment: Interval | null; sheet: ReactNode; report: ReactNode; notes: ReactNode; tiles: ReactNode; description: ReactNode;
}) {
  const overview = section === "overview";
  const chats = section === "chats";
  const { span } = brush;
  const inspecting = chats || (overview && !!span && !!segment);
  return <>
    <nav className="sw-nav" aria-label="Разделы смены">
      {REVIEW_TABS.map((key) => <button key={key} aria-current={key === section ? "page" : undefined}
        onClick={() => update({ section: key, msg: null })}>{sections[key]}{key === "chats" && <span>{index.chats.length}</span>}</button>)}
      <span>{formatTimeOfDay(index.shift.start)}–{formatTimeOfDay(index.shift.end)} · МСК</span>
    </nav>
    {overview && <Summary index={index} pick={brush.commit} update={update}/>}
    {(overview || chats) && <Timeline index={index} compact={chats} {...brush}/>}
    {inspecting && span && segment && <SegmentSummary index={index} span={span} segment={segment} activity={activity}/>}
    {inspecting && sheet}
    {(overview || section === "quality") && <section className="sw-card sw-all">{tiles}</section>}
    {(overview || section === "quality") && <Quality index={index} activity={activity} update={update}/>}
    {section === "sales" && <Sales index={index} update={update} description={description}/>}
    <div className="sw-report" hidden={section !== "report"}>{report}</div>
    <div className="sw-notes" hidden={chats || section === "sales"}>{notes}</div>
  </>;
}
