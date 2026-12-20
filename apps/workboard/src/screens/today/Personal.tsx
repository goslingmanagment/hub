import { useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { SlidersHorizontal } from "lucide-react";
import { ErrorState, Skeleton, Tooltip } from "@agency_hub_core/ui";
import { formatDayRange } from "@agency_hub_core/ui/format";
import { addDays, moscowToday } from "@agency_hub_core/ui/moscow";
import { useMe } from "@/shared/useMe";
import { PeriodQualityLine } from "../my-shifts/MyQuality";
import { useTodayNumbers, useTodayShifts } from "./data";
import { Achievements, MyDays } from "./MyDays";
import { GoalCard, Preferences, usePreferences } from "./Preferences";
import { Trend } from "./Trend";
import { asPeriod, display, metrics, movement, type Days, type Metric, type Point } from "./personalMetrics";
import "./personal.css";

function range(daily: Point[]) {
  return daily.length > 0 ? formatDayRange(daily[0]!.date, daily.at(-1)!.date) : "";
}

function useFigures(days: Days, until?: string, quality = true) {
  const sales = useTodayShifts(days, until);
  const numbers = useTodayNumbers(days, until, true, quality);
  const period = useMemo(() => sales.data && asPeriod(sales.data.stats, numbers.data), [sales.data, numbers.data]);
  return { sales, numbers, period };
}

/** The goal always follows a rolling week, even with 30 days selected in the chart. Identical reads are shared. */
function Weekly({ prefs, save }: ReturnType<typeof usePreferences>) {
  const needsNumbers = !!prefs.goal && prefs.goal.metric !== "sales";
  const week = useFigures(7, undefined, needsNumbers);
  const last = useFigures(7, addDays(moscowToday(), -7), needsNumbers);
  if (!week.period) return week.sales.isError
    ? <ErrorState onRetry={() => void week.sales.refetch()} /> : <Skeleton height={280} radius={16} />;
  return <GoalCard prefs={prefs} save={save} date={range(week.period.daily)}
    now={week.period.values} previous={last.period?.values} />;
}

export default function Personal() {
  const { user } = useMe();
  return user && <OwnAnalytics key={user.id} id={user.id} />;
}

function OwnAnalytics({ id }: { id: number }) {
  const [query, change] = useSearchParams();
  const [settings, configure] = useState(false);
  const options = usePreferences(id);
  const { prefs, save, local } = options;
  const days = query.get("personal") === "30" ? 30 : 7;
  const metric = prefs.selected.find((key) => key === query.get("metric")) ?? prefs.selected[0]!;
  const selected = query.get("dayOfShift") ?? "";
  const today = moscowToday();
  const current = useFigures(days);
  const previous = useFigures(days, addDays(today, -days));
  const stats = current.sales.data?.stats;
  const now = current.period;
  const before = previous.period;
  const numbers = current.numbers.data;
  const update = (key: string, value: string) => change((current) => {
    const next = new URLSearchParams(current);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key === "personal") next.delete("dayOfShift");
    return next;
  }, { replace: true, preventScrollReset: true });
  const pick = (date: string) => update("dayOfShift", selected === date ? "" : date);
  if (!stats || !now) return current.sales.isError
    ? <ErrorState onRetry={() => void current.sales.refetch()} retrying={current.sales.isFetching} />
    : <Skeleton height={405} radius={16} />;
  const dates = range(now.daily);
  const prev = before ? range(before.daily) : "";
  const issue = [current.sales, current.numbers, previous.sales, previous.numbers].find((request) => request.isError);
  const summary = (key: Metric) => {
    const group = numbers?.period.numbers;
    if (!group) return null;
    switch (key) {
      case "ppv": return `Куплено ${group.ppvBought} из ${group.ppvSent} PPV`;
      case "reply": return `Ответов за период · ${group.replies}`;
      case "fanRate": return `Заплатили ${group.fansPaid} из ${group.fansWritten} фанов`;
      case "pace": return group.paceMinutes ? `Сообщений без Hi · ${group.paceMessages}` : null;
      default: return null;
    }
  };
  return (
    <>
      <div className="wb-personal-grid" data-goal={prefs.showGoal}>
        <section className="wb-personal-card wb-personal-chart">
          <div className="wb-p-head">
            <h2>Мои показатели</h2>
            <div className="wb-p-buttons">
              <div role="group" aria-label="Период личной аналитики">
                {([7, 30] as const).map((count) => (
                  <button type="button" key={count} aria-pressed={count === days} onClick={() => update("personal", String(count))}>{count} дней</button>
                ))}
              </div>
              <button type="button" className="wb-p-icon" onClick={() => configure(true)} aria-label="Настроить главную" title="Настроить главную"><SlidersHorizontal size={17} /></button>
            </div>
          </div>
          <div className="wb-p-measures" role="group" aria-label="Показатель на графике">
            {prefs.selected.map((key) => {
              const amount = now.values[key];
              const prior = before?.values[key] ?? null;
              const delta = movement(key, amount, prior);
              return (
                <button key={key} type="button" onClick={() => update("metric", key)} aria-pressed={key === metric}>
                  <span>{metrics[key].title}</span>
                  <span className="wb-number">
                    <b>{display(key, amount)}</b>
                    {delta && <span className="wb-change" data-tone={delta.tone} title={prev + " · " + display(key, prior)}>{delta.text}</span>}
                  </span>
                </button>
              );
            })}
          </div>
          <Trend key={days} metric={metric} days={now.daily} previous={before?.daily}
            currentLabel={dates} previousLabel={prev} pick={pick} selected={selected} />
          <div className="wb-p-foot">
            <Tooltip content={metrics[metric].hint}><span tabIndex={0}>Как считаем</span></Tooltip>
            <span>{summary(metric) ?? "Выберите день, чтобы увидеть его смены"}</span>
          </div>
          {issue && <button className="wb-p-note" type="button" onClick={() => void issue.refetch()}>Часть данных не обновилась. Повторить</button>}
          {!local && <span className="wb-p-note" role="status">Браузер ограничил сохранение. Выбор действует до закрытия страницы.</span>}
        </section>
        {prefs.showGoal && <Weekly {...options} />}
      </div>
      <MyDays stats={stats} period={now} numbers={numbers} selected={selected} pick={pick} />
      {prefs.showRecords && stats.totals.shifts > 0 && <Achievements stats={stats} label={dates} />}
      {prefs.showQuality && numbers && numbers.period.quality.shifts > 0 && (
        <section className="wb-personal-card wb-home-quality">
          <div className="wb-p-head"><h2>Качество диалогов</h2><span className="wb-my-sum">В среднем за завершённую смену · {dates}</span></div>
          <PeriodQualityLine answer={numbers} />
        </section>
      )}
      {settings && <Preferences prefs={prefs} close={() => configure(false)} onSave={(value) => { save(value); configure(false); }} />}
    </>
  );
}
