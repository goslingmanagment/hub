import { ArrowUpRight, ChevronLeft, ChevronRight, Target, X } from "lucide-react";
import { Trend } from "@/screens/today/Trend";
import { PreviewLink } from "@/app/Preview";
import { display, metrics } from "@/screens/today/personalMetrics";
import { Change } from "./Change";
import { Head } from "./ui";
import { clock, money, moscow, pct, ratio, span, time } from "./format";
import { journalDates, rowCaption, type DayRange, type JournalItem, type Row } from "./salesDays";
import type { OpenShift } from "./HomeJournal";
import "@/screens/today/personal-studio.css";
import "@/screens/today/personal.css";
import "./person-overview.css";

const choices = ["sales", "pace", "reply", "ppv"] as const;

function pointFor(one: JournalItem) {
  return {
    date: moscow(one.startedAt),
    shift: { key: one.key, clock: clock(one.startedAt) },
    values: {
      sales: one.salesNetMills,
      pace: one.pace ?? null,
      reply: one.quality?.replyMedianSeconds ?? null,
      ppv: one.ppv ? ratio(one.ppv.bought, one.ppv.sent) : null,
    },
  };
}

/** The team's authorised journal only. One point per shift, including when several
 * share a report day. Never average reply medians or read another login's goals. */
export function PersonOverview({ row, items, range, prior, selected, measure, update, open, close }: {
  row: Row; items: JournalItem[]; range: DayRange; prior: string; open: OpenShift; close: () => void;
  selected: string | null; measure: string | null;
  update: (patch: Record<string, string>) => void;
}) {
  const metric = choices.find((key) => key === measure) ?? "sales";
  const shifts = [...items].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const points = shifts.map(pointFor);
  const index = shifts.findIndex((s) => s.startedAt === selected);
  const active = index < 0 ? shifts.length - 1 : index;
  const current = shifts[active];
  if (!current) return null;
  function choose(key: string) {
    const picked = shifts.find((shift) => shift.key === key);
    if (picked) update({ salesShift: picked.startedAt });
  }
  const now = points[active]!.values;
  const before = points[active - 1]?.values;
  const { total, previous } = row;
  const prev = previous?.salesNetMills;
  const progress = prev && prev > 0 ? total.salesNetMills / prev : null;
  const outside = total.salesNetMills - total.shiftMills;
  return (
    <section className="homegrid personalgrid person-overview" id="row-summary" tabIndex={-1} aria-label={"Аналитика · " + row.personName}>
      <section className="card analytics">
        <Head title={row.personName} extra={
          <div className="row gap8 overview-steps">
            <button type="button" className="iconbtn" aria-label="Предыдущая смена" disabled={active === 0}
              onClick={() => choose(shifts[active - 1]!.key)}><ChevronLeft size={17} /></button>
            <span>{journalDates(current)} · {clock(current.startedAt)}–{current.ongoing ? "сейчас" : clock(current.endedAt)}</span>
            <button type="button" className="iconbtn" aria-label="Следующая смена" disabled={active + 1 === shifts.length}
              onClick={() => choose(shifts[active + 1]!.key)}><ChevronRight size={17} /></button>
            <button type="button" className="iconbtn" aria-label="Вернуться ко всей команде" title="Вся команда" onClick={close}><X size={16} /></button>
          </div>
        } />
        <div className="metrics" role="group" aria-label="Показатели выбранной смены">
          {choices.map((key) => (
            <button type="button" key={key} className="kpi" aria-pressed={metric === key}
              onClick={() => update({ salesMetric: key === "sales" ? "" : key, salesShift: current.startedAt })}
              title={key === "sales" ? "Продажи в выбранной смене после комиссии площадки" : metrics[key].hint}>
              <span className="kpiName">{metrics[key].title}</span>
              <span className="kpiFigure">
                <strong>{display(key, now[key])}</strong>
                <Change id={key} now={now[key]} before={before?.[key] ?? null} />
              </span>
            </button>
          ))}
        </div>
        <Trend metric={metric} days={points} pick={choose} selected={current.key} previousLabel=""
          currentLabel={metrics[metric].title + " по сменам · " + span(range.from, range.to)} />
        <div className="overview-tail">
          <span>{time(current.workedMinutes)} в работе
            {metric === "ppv" && current.ppv ? " · Куплено " + current.ppv.bought + " из " + current.ppv.sent :
             before ? " · Изменение к предыдущей смене" : " · Первая смена периода"}
          </span>
          <PreviewLink login={row.key} />
          <button type="button" className="all" onClick={() => open(current)}>Открыть смену <ArrowUpRight size={15} /></button>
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
          <div className="goallabel overview-total">{rowCaption(total)} · {money(total.perHourMills)} в час</div>
          {!!outside && <div className="goallabel">В том числе вне смен · {money(outside)}</div>}
        </div>
      </section>
    </section>
  );
}
