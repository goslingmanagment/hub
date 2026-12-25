import { ArrowUpRight, ChevronLeft, ChevronRight, Target, X } from "lucide-react";
import { formatDuration, formatTimeOfDay } from "@agency_hub_core/look/format";
import { moscowDayOf } from "@agency_hub_core/look/moscow";
import { salesByDay } from "./byPerson";
import { Trend } from "@/shared/ui/Trend";
import { PreviewLink } from "@/app/Preview";
import { display, metrics, ratio } from "@/shared/personalMetrics";
import { Change } from "@/shared/ui/Change";
import { Head } from "@/shared/ui/ui";
import { day, money, pct, span } from "@/shared/format";
import { journalDates, rowCaption, type DayRange, type JournalItem, type Row, type SalesDay } from "./salesDays";
import type { OpenShift } from "./HomeJournal";
import "@/shared/ui/personal-studio.css";
import "./person-overview.css";

const choices = ["sales", "pace", "reply", "ppv"] as const;

function shiftPoint(one: JournalItem) {
  return {
    date: moscowDayOf(one.startedAt),
    shift: { key: one.key, clock: formatTimeOfDay(one.startedAt) },
    values: {
      pace: one.pace ?? null,
      reply: one.quality?.replyMedianSeconds ?? null,
      ppv: one.ppv ? ratio(one.ppv.bought, one.ppv.sent) : null,
    },
  };
}

function breakdown(value: SalesDay, separator = " · ") {
  const extra = value.salesNetMills - value.shiftMills;
  if (!extra) return "";
  if (!value.shifts) return "Зачтено без смены";
  return (value.shifts === 1 ? "В смене " : "В сменах ") + money(value.shiftMills) + separator + "Отдельно " + money(extra);
}

const hours = (s: JournalItem) => formatTimeOfDay(s.startedAt) + "–" + (s.ongoing ? "сейчас" : formatTimeOfDay(s.endedAt));

/** Sales follow the grid's report days. Pace, replies and PPV keep their own shift
 * readings, even if several shifts share a day. Never average reply medians. */
export function PersonOverview({ row, items, range, prior, selected, measure, update, open, close }: {
  row: Row; items: JournalItem[]; range: DayRange; prior: string; open: OpenShift; close: () => void;
  selected: string | null; measure: string | null;
  update: (patch: Record<string, string>) => void;
}) {
  const shifts = [...items].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const days = salesByDay(row.daily ?? [], shifts);
  // Keep old shift links. A report date also selects days with no shift.
  const picked = shifts.find((s) => s.startedAt === selected || s.key === selected);
  const report = days.find((d) => d.date === (picked?.date ?? selected)) ?? days.at(-1);
  if (!report) return null;
  const current = picked ?? report.list.at(-1);
  const metric = current ? choices.find((key) => key === measure) ?? "sales" : "sales";
  const daily = metric === "sales";
  const dayIndex = days.indexOf(report);
  const shiftIndex = current ? shifts.indexOf(current) : -1;
  const shiftPoints = shifts.map(shiftPoint);
  const now = { ...shiftPoints[shiftIndex]?.values, sales: report.salesNetMills };
  const before = { ...shiftPoints[shiftIndex - 1]?.values, sales: days[dayIndex - 1]?.salesNetMills };
  const points = daily ? days.map((d) => ({
    date: d.date, values: { sales: d.salesNetMills }, detail: breakdown(d, "\n") || "Выбрать день",
  })) : shiftPoints;
  const active = daily ? dayIndex : shiftIndex;
  const pointKey = (index: number) => daily ? days[index]!.date : shifts[index]!.key;
  const choose = (key: string) => update({ salesShift: key });
  const { total, previous } = row;
  const prev = previous?.salesNetMills;
  const progress = prev && prev > 0 ? total.salesNetMills / prev : null;
  const parts = breakdown(report);
  const periodParts = breakdown(total);
  return (
    <section className="homegrid personalgrid person-overview" id="row-summary" tabIndex={-1} aria-label={"Аналитика · " + row.personName}>
      <section className="card analytics">
        <Head title={row.personName} extra={
          <div className="row gap8 overview-steps">
            <button type="button" className="iconbtn" aria-label={daily ? "Предыдущий день" : "Предыдущая смена"} disabled={active === 0}
              onClick={() => choose(pointKey(active - 1))}><ChevronLeft size={17} /></button>
            <span>{daily || !current ? day(report.date, true) : journalDates(current)}
              {daily && report.list.length > 1 ? (
                <select aria-label="Смена для показателей" value={current?.key} onChange={(e) => choose(e.target.value)}>
                  {report.list.map((s) => <option key={s.key} value={s.key}>{hours(s)}</option>)}
                </select>
              ) : current ? " · " + hours(current) : " · Без смены"}
            </span>
            <button type="button" className="iconbtn" aria-label={daily ? "Следующий день" : "Следующая смена"} disabled={active + 1 === points.length}
              onClick={() => choose(pointKey(active + 1))}><ChevronRight size={17} /></button>
            <button type="button" className="iconbtn" aria-label="Вернуться ко всей команде" title="Вся команда" onClick={close}><X size={16} /></button>
          </div>
        } />
        <div className="metrics" role="group" aria-label="Продажи за день и показатели смены">
          {choices.map((key) => (
            <button type="button" key={key} className="kpi" aria-pressed={metric === key}
              disabled={key !== "sales" && !current}
              onClick={() => update({ salesMetric: key === "sales" ? "" : key, salesShift: current?.key ?? report.date })}
              title={key === "sales" ? "Все продажи за " + day(report.date) + " после комиссии площадки, включая зачтённые отдельно" : metrics[key].hint}>
              <span className="kpiName">{key === "sales" ? "Продажи за день" : metrics[key].title}</span>
              <span className="kpiFigure">
                <strong>{display(key, now[key] ?? null)}</strong>
                <Change id={key} now={now[key] ?? null} before={before[key] ?? null} />
              </span>
            </button>
          ))}
        </div>
        <Trend metric={metric} days={points} pick={choose} selected={pointKey(active)} previousLabel=""
          currentLabel={metrics[metric].title + (daily ? " по дням · " : " по сменам · ") + span(range.from, range.to)} />
        <div className="overview-tail">
          <span>{daily ? parts || rowCaption(report) : current && <>
            {formatDuration(current.workedMinutes)} в работе
            {metric === "ppv" && current.ppv && " · Куплено " + current.ppv.bought + " из " + current.ppv.sent}
          </>}</span>
          <PreviewLink login={row.key} />
          {current && <button type="button" className="all" onClick={() => open(current)}>Открыть смену <ArrowUpRight size={15} /></button>}
        </div>
      </section>
      <section className="card goal">
        <Head title={<><Target size={19} />Итог периода</>} />
        <div className="goalbody">
          <div className="goallabel">Продажи · {span(range.from, range.to)}</div>
          <div className="goalvalues"><strong>{money(total.salesNetMills)}</strong></div>
          {progress !== null && prev != null ? (
            <>
              <progress aria-label="К прошлому периоду" max={1} value={Math.min(1, Math.max(progress, 0))} />
              <div className="goaltail" title={prior}>
                <span>Было {money(prev)}</span>
                <b>{progress > 1 ? "+" : ""}{pct((progress - 1) * 100)}</b>
              </div>
            </>
          ) : <div className="goallabel">Нет базы для сравнения</div>}
          <div className="goallabel overview-total">{rowCaption(total)}{total.perHourMills != null && " · " + money(total.perHourMills) + " в час"}</div>
          {periodParts && <div className="goallabel">{periodParts}</div>}
        </div>
      </section>
    </section>
  );
}
