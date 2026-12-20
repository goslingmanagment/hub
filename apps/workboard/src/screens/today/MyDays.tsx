import { ChevronRight, Flame, Medal, Trophy, X } from "lucide-react";
import { Link } from "react-router";
import type { AccountShiftNumbersResponse } from "@agency_hub_core/contracts";
import { formatDay, formatDuration, formatMills, formatTimeOfDay, formatWeekdayDay } from "@agency_hub_core/ui/format";
import { shiftPath, useBackState } from "@/shared/links";
import { formatAiUnedited, formatReplyMedian, shiftPace } from "@/shared/metrics";
import { numbersOfRow } from "../my-shifts/MyQuality";
import { display, type Period, type Stats } from "./personalMetrics";

/** Personal daily sales and the chart share one day selection. The rule's no-shift credit can stand on its own. */
export function MyDays({ stats, period, numbers, selected, pick }: {
  stats: Stats; period: Period; numbers: AccountShiftNumbersResponse | undefined; selected: string;
  pick: (date: string) => void;
}) {
  const { back } = useBackState("Сегодня");
  const days = period.daily;
  const max = Math.max(0, ...days.map(({ values }) => values.sales!));
  const day = days.find((one) => one.date === selected);
  const recent = day ? day.shifts : stats.shifts.slice(0, 3);
  const outside = day ? stats.daily.find(({ date }) => date === selected)?.withoutShiftNetMills : stats.totals.withoutShiftNetMills;
  const href = "/shifts/mine?from=" + days[0]?.date + "&to=" + days.at(-1)?.date;
  return (
    <section className="wb-personal-card wb-my-days">
      <div className="wb-p-head">
        <h2>Продажи по дням</h2>
        <span className="wb-my-sum">{stats.totals.shifts} смен · {formatDuration(stats.totals.workedMinutes)} · <b>{formatMills(stats.totals.salesNetMills)}</b></span>
      </div>
      <div className="wb-daily" role="group" aria-label="Продажи и смены за день">
        {days.map(({ date, values, shifts }) => (
          <button type="button" key={date} onClick={() => pick(date)} aria-pressed={selected === date}>
            <span>{formatWeekdayDay(date)}</span>
            <b>{shifts.length || values.sales ? display("sales", values.sales) : "—"}</b>
            <i aria-hidden><i style={{ width: max ? Math.max(0, 100 * values.sales! / max) + "%" : "0" }} /></i>
          </button>
        ))}
      </div>
      <div className="wb-p-head">
        {day ? <button className="wb-clear-day" type="button" onClick={() => pick("")}>{formatWeekdayDay(day.date)} <X size={14} /></button> : <h3>Последние смены</h3>}
        {!!outside && <span className="wb-my-sum">Вне смен {formatMills(outside)}</span>}
        <Link className="wt-link" to={href}>Все смены →</Link>
      </div>
      {recent.length > 0 ? (
        <div className="wb-mini-scroll">
          <table className="wb-mini">
            <thead>
              <tr><th>Смена</th><th>Отработал</th><th>Продажи</th><th>Темп / 10 мин</th><th>Медиана</th><th>Без ответа</th><th>ИИ без правки</th><th /></tr>
            </thead>
            <tbody>
              {recent.map((shift) => {
                const login = shift.userId ?? stats.user.userId;
                const item = numbersOfRow(numbers, shift);
                const q = item?.quality;
                return (
                  <tr key={login + ":" + shift.startedAt}>
                    <th>
                      <Link to={shiftPath(login, shift.startedAt)} state={{ back }}>
                        {formatWeekdayDay(shift.startedAt)} · {formatTimeOfDay(shift.startedAt)}–{shift.ongoing ? "сейчас" : formatTimeOfDay(shift.endedAt)}
                      </Link>
                      <small>{shift.pages.join(", ")}</small>
                    </th>
                    <td>{formatDuration(shift.workedMinutes)}</td>
                    <td><b>{formatMills(shift.salesNetMills)}</b></td>
                    <td>{display("pace", shiftPace(item?.numbers))}</td>
                    <td>{formatReplyMedian(q?.replyMedianSeconds)}</td>
                    <td>{q?.unansweredAtEnd ?? "—"}</td>
                    <td>{formatAiUnedited(q?.aiUneditedShare)}</td>
                    <td><ChevronRight size={15} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : <p className="wb-p-note">{day ? "В этот день смен не было." : "За этот период смен нет."}</p>}
    </section>
  );
}

export function Achievements({ stats, label }: { stats: Stats; label: string }) {
  const { back } = useBackState("Сегодня");
  const { bestShift, biggestSale, streakDays, longestStreakDays } = stats.records;
  const best = stats.shifts.find((shift) => shift.startedAt === bestShift?.startedAt);
  return (
    <section className="wb-personal-card wb-personal-records">
      <div className="wb-p-head"><h2>Личные рекорды</h2><span className="wb-my-sum">{label}</span></div>
      <div className="wb-records">
        {best && <Link to={shiftPath(best.userId ?? stats.user.userId, best.startedAt)} state={{ back }}>
          <Trophy size={20} /><span>Лучшая смена · {formatDay(best.startedAt)}</span><b>{formatMills(best.salesNetMills)}</b>
        </Link>}
        {biggestSale && <div>
          <Medal size={20} /><span>Лучшая продажа · {formatDay(biggestSale.at)}</span><b>{formatMills(biggestSale.netMills)}</b>
        </div>}
        <div>
          <Flame size={20} /><span>Дней подряд · рекорд за два периода {longestStreakDays}</span><b>{streakDays}</b>
        </div>
      </div>
    </section>
  );
}
