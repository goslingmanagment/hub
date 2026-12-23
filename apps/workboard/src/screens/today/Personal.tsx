import { useMemo, useState, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router";
import {
  Activity,
  ArrowRight,
  Coins,
  MessageSquareText,
  SlidersHorizontal,
  TrendingUp,
  Undo2,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { ErrorState, Skeleton, Spinner, Tooltip } from "@agency_hub_core/ui";
import { formatDayRange } from "@agency_hub_core/ui/format";
import { addDays, moscowDayOf, moscowToday } from "@agency_hub_core/ui/moscow";
import { StaleArea } from "@/shared/StaleArea";
import { daysOfSeries, shownPeriod } from "@/shared/stalePeriod";
import { useMe } from "@/shared/useMe";
import type { AccountShiftNumbersResponse } from "@agency_hub_core/contracts";
import { shiftPath, useBackState } from "@/shared/links";
import { Head, Seg } from "@/studio/ui";
import { Change } from "@/studio/Change";
import { Mix } from "@/studio/Mix";
import { fmt, pct, plural, secs, time } from "@/studio/format";
import "./personal-studio.css";
import { useTodayNumbers, useTodayShifts } from "./data";
import { Achievements, MyDays } from "./MyDays";
import { GoalCard, Preferences } from "./Preferences";
import { usePreferences, type HomePreferences } from "./usePreferences";
import { Trend } from "./Trend";
import { asPeriod, display, keys, metrics, type Days, type Metric, type Point } from "./personalMetrics";
import "./personal.css";

function range(daily: Point[]) {
  return daily.length > 0 ? formatDayRange(daily[0]!.date, daily.at(-1)!.date) : "";
}

/**
 * `keepPrevious`: while other days load, the days before stay (`stale` — theirs, from the answer). The two reads come at
 * different times: the numbers are taken only when they begin on the very day the sales do.
 */
function useFigures(days: Days, until?: string, quality = true, keepPrevious = false) {
  const sales = useTodayShifts(days, until, keepPrevious);
  const numbers = useTodayNumbers(days, until, true, quality, keepPrevious);
  const { shown: answer, stale } = shownPeriod(sales, (data) => daysOfSeries(data.stats.daily));
  const mixed = sales.isPlaceholderData || numbers.isPlaceholderData;
  const reading = !mixed || (numbers.data && moscowDayOf(numbers.data.from) === answer?.stats.daily[0]?.date) ? numbers.data : undefined;
  const period = useMemo(() => answer && asPeriod(answer.stats, reading), [answer, reading]);
  return { sales, numbers, answer, reading, stale, period };
}

/** The automatic guide follows Hub's Moscow week. Personal goals keep their rolling seven days. */
function Weekly({ home }: { home: HomePreferences }) {
  const { prefs } = home;
  const needsNumbers = !!prefs.goal && prefs.goal.metric !== "sales";
  const week = useFigures(7, undefined, needsNumbers);
  const last = useFigures(7, addDays(moscowToday(), -7), needsNumbers);
  if (!week.period)
    return week.sales.isError ? (
      <ErrorState onRetry={() => void week.sales.refetch()} />
    ) : (
      <Skeleton height={280} radius={16} />
    );
  return (
    <GoalCard
      home={home}
      guide={week.sales.data?.weeklyGuide}
      shifts={week.sales.data?.stats.shifts ?? []}
      date={range(week.period.daily)}
      now={week.period.values}
      previous={last.period?.values}
    />
  );
}

export default function Personal({ days }: { days: Days }) {
  const { user } = useMe();
  return user && <OwnAnalytics key={user.id} id={user.id} days={days} />;
}

function OwnAnalytics({ id, days }: { id: number; days: Days }) {
  const [query, change] = useSearchParams();
  const navigate = useNavigate();
  const back = useBackState("Сегодня");
  const [settings, configure] = useState(false);
  const home = usePreferences(id);
  const { prefs } = home;
  const metric = keys.find((key) => key === query.get("metric")) ?? prefs.selected[0]!;
  const selected = query.get("dayOfShift") ?? "";
  const today = moscowToday();
  const current = useFigures(days, undefined, true, true);
  const compared = useFigures(days, addDays(today, -days), true, true);
  const stats = current.answer?.stats;
  const now = current.period;
  // The days compared with are those right before the days shown, whichever of the two came first.
  const previous = now && now.daily.length > 0 && compared.period?.daily.at(-1)?.date === addDays(now.daily[0]!.date, -1) ? compared : null;
  const before = previous?.period;
  const numbers = current.reading;
  const update = (key: string, value: string) =>
    change(
      (current) => {
        const next = new URLSearchParams(current);
        if (value) next.set(key, value);
        else next.delete(key);
        if (key === "personal") {
          next.delete("dayOfShift");
          next.delete("part");
        }
        if (key === "dayOfShift") {
          next.delete("part");
          next.delete("above");
          next.delete("all");
          next.delete("journalRows");
        }
        return next;
      },
      { replace: true, preventScrollReset: true },
    );
  const pick = (date: string) => {
    update("dayOfShift", selected === date ? "" : date);
    if (date && selected !== date) document.getElementById("my-days")?.scrollIntoView({ block: "start" });
  };
  // The hero already reads this week. Keep the last shift reachable while another period loads.
  const week = useTodayShifts();
  const last = (stats ?? week.data?.stats)?.shifts[0];
  const opening = last ? shiftPath(last.userId ?? id, last.startedAt) : "/shifts/mine";
  // The chart does not wait for the settings: until Hub says them it has the usual metrics. What they may take away (the
  // goal, the blocks under the chart) or what would change them waits for the answer.
  const known = home.read.data !== undefined;
  if (!known && home.read.isError) {
    return (
      <ErrorState onRetry={() => void home.read.refetch()} retrying={home.read.isFetching}>
        Не удалось загрузить настройки главной из Hub.
      </ErrorState>
    );
  }
  if (!known && !now && !current.sales.isError) return <Skeleton height={420} radius={16} />;
  const dashboard = (chart: ReactNode, details?: ReactNode) => (
    <div className="wb-studio">
      <div className={"homegrid personalgrid " + (prefs.showGoal ? "" : "noGoal")}>
        <section className="card analytics" id="my-chart">
          <Head
            title="Мои показатели"
            after={home.resetTrial && (
              <button type="button" className="all" onClick={home.resetTrial}>
                <Undo2 size={14} /> Сбросить примерку
              </button>
            )}
            extra={
              <div className="row gap8">
                <Seg<1 | 7 | 30>
                  value={days}
                  label="Период личной аналитики"
                  opts={[
                    [
                      1,
                      <span className="rInline" title="Открыть подробный разбор последней смены">
                        Смена <Activity size={13} />
                      </span>,
                    ],
                    [7, "7 дней"],
                    [30, "30 дней"],
                  ]}
                  onChange={(v) => (v === 1 ? navigate(opening, { state: back }) : update("personal", String(v)))}
                />
                <button
                  type="button"
                  className="iconbtn adjust"
                  disabled={home.saving || !known}
                  onClick={() => configure(true)}
                  aria-label="Настроить главную"
                  title="Настроить главную"
                >
                  <SlidersHorizontal size={17} />
                </button>
              </div>
            }
          />
          <StaleArea stale={current.stale} next={`последние ${days} дней`}>{chart}</StaleArea>
          {home.read.isError ? (
            <button type="button" className="wb-p-note" onClick={() => void home.read.refetch()}>
              Настройки не обновились. Повторить
            </button>
          ) : home.importFailed && (
            <button type="button" className="wb-p-note" onClick={() => void home.save({})}>
              Настройки не сохранились в Hub. Повторить
            </button>
          )}
        </section>
        {prefs.showGoal && (known ? <Weekly home={home} /> : <Skeleton height={280} radius={16} />)}
        {known && details !== undefined && <StaleArea stale={current.stale} quiet layout="grid">{details}</StaleArea>}
      </div>
      {settings && <Preferences home={home} close={() => configure(false)} />}
    </div>
  );
  if (!stats || !now) {
    if (current.sales.isError) {
      return dashboard(<ErrorState onRetry={() => void current.sales.refetch()} retrying={current.sales.isFetching} />);
    }
    return dashboard(
      <>
        <div className="metrics" aria-hidden="true">
          {prefs.selected.map((key) => (
            <div key={key} className="kpi">
              <span className="kpiName">{metrics[key].title}</span>
              <Skeleton height={30} width="70%" />
            </div>
          ))}
        </div>
        <div className="wb-period-pending" role="status">
          <Spinner /> Собираем показатели за {days} дней…
        </div>
      </>,
    );
  }
  const dates = range(now.daily);
  const prev = before ? range(before.daily) : "";
  const issue = [current.sales, current.numbers, compared.sales, compared.numbers].find((request) => request.isError);
  const summary = (key: Metric) => {
    const group = numbers?.period.numbers;
    if (!group) return null;
    switch (key) {
      case "ppv":
        return `Куплено ${group.ppvBought} из ${group.ppvSent} PPV`;
      case "reply":
        return `Ответов за период · ${group.replies}`;
      case "fanRate":
        return `Заплатили ${group.fansPaid} из ${group.fansWritten} фанов`;
      case "pace":
        return group.paceMinutes ? `Сообщений без Hi · ${group.paceMessages}` : null;
      default:
        return null;
    }
  };
  const setMetric = (key: Metric) => update("metric", key);
  const a = numbers?.period.quality,
    b = numbers?.team;
  const ahead =
    a?.replyMedianSeconds != null && b?.replyMedianSeconds != null ? b.replyMedianSeconds - a.replyMedianSeconds : null;
  const group = numbers?.period.numbers;
  const cells: { name: string; id: Metric; note: string; icon: LucideIcon }[] = [
    {
      name: "Конверсия в оплату",
      id: "fanRate",
      note: group ? group.fansPaid + " из " + group.fansWritten + " фанов" : "Нет данных",
      icon: TrendingUp,
    },
    {
      name: "Личные сообщения",
      id: "messages",
      note: group?.workedMinutes ? fmt((group.messages * 60) / group.workedMinutes, 1) + " в час" : "Без рассылок",
      icon: MessageSquareText,
    },
    { name: "Продажи в час", id: "hour", note: "За " + time(stats.totals.workedMinutes) + " работы", icon: Activity },
    {
      name: "Средний чек",
      id: "avg",
      note: stats.totals.sales + " " + plural(stats.totals.sales, "покупка", "покупки", "покупок"),
      icon: Coins,
    },
  ];
  return dashboard(
    <>
      <div className="metrics" role="group" aria-label="Показатель на графике">
        {prefs.selected.map((key) => (
          <button
            key={key}
            type="button"
            className="kpi"
            title={metrics[key].hint}
            onClick={() => setMetric(key)}
            aria-pressed={key === metric}
          >
            <span className="kpiName">{metrics[key].title}</span>
            <span className="kpiFigure">
              <strong>{display(key, now.values[key])}</strong>
              {/* In a narrow tile the change is a line of its own: its place is there before the period compared with. */}
              {compared.sales.isPending ? <span className="change" aria-hidden>{"\u00a0"}</span>
                : <Change id={key} now={now.values[key]} before={before?.values[key] ?? null} />}
            </span>
          </button>
        ))}
      </div>
      {!prefs.selected.includes(metric) && (
        <div className="wb-extra-metric">
          <span>
            {metrics[metric].title} · <b>{display(metric, now.values[metric])}</b>
          </span>
          <button className="all" onClick={() => setMetric(prefs.selected[0]!)}>
            К основным
          </button>
        </div>
      )}
      <Trend
        key={now.daily.length}
        metric={metric}
        days={now.daily}
        previous={before?.daily}
        currentLabel={dates}
        previousLabel={prev}
        pick={pick}
        selected={selected}
      />
      <div className="wb-p-foot">
        <Tooltip content={metrics[metric].hint}>
          <span tabIndex={0}>Как считаем</span>
        </Tooltip>
        {current.numbers.isPending || (current.numbers.isPlaceholderData && !numbers) ? (
          <span className="row gap8" role="status">
            <Spinner /> Загружаем статистику чатов…
          </span>
        ) : (
          <span>{summary(metric) ?? "Выберите день, чтобы увидеть его смены"}</span>
        )}
      </div>
      {issue && (
        <button className="wb-p-note" type="button" onClick={() => void issue.refetch()}>
          Часть данных не обновилась. Повторить
        </button>
      )}
    </>,
    <>
      <div className="personalwide" id="my-days">
        <MyDays
          stats={stats}
          previous={previous?.answer?.stats}
          numbers={numbers}
          today={today}
          folding={{
            // A day picked on the chart opens its shifts without changing the saved layout.
            collapsed: prefs.salesCollapsed && !selected,
            saving: home.saving,
            onChange: (salesCollapsed) => {
              if (salesCollapsed && selected) update("dayOfShift", "");
              if (salesCollapsed !== prefs.salesCollapsed) void home.save({ salesCollapsed });
            },
          }}
        />
      </div>
      {prefs.showQuality && (
        <>
          <section className="card quality">
            <Head title="Работа с фанами" extra={<small>{dates}</small>} />
            <div className="qualityGrid">
              {cells.map((c) => (
                <button
                  key={c.id}
                  title={metrics[c.id].hint}
                  onClick={() => {
                    setMetric(c.id);
                    document.getElementById("my-chart")?.scrollIntoView({ block: "start" });
                  }}
                >
                  <span>
                    <c.icon size={16} />
                    {c.name}
                  </span>
                  <div className="row gap8">
                    <strong>{display(c.id, now.values[c.id])}</strong>
                    <Change id={c.id} now={now.values[c.id]} before={before?.values[c.id] ?? null} />
                  </div>
                  <small>{c.note}</small>
                </button>
              ))}
            </div>
            {a && a.shifts > 0 && (
              <button
                className="insight"
                onClick={() => document.getElementById("my-compare")?.scrollIntoView({ block: "center" })}
              >
                <Zap size={17} />
                <span>
                  {ahead && ahead > 0
                    ? "За смену ты отвечаешь в среднем на " + secs(ahead) + " быстрее команды по медиане."
                    : "Сравнить время ответа и пропущенные диалоги с командой"}
                </span>
                <ArrowRight size={16} />
              </button>
            )}
          </section>
          <section className="card composition">
            <Head title="Из чего продажи" />
            <p className="subtle">
              {dates} · {time(stats.totals.workedMinutes)} в работе
            </p>
            <Mix parts={stats.totals.byKind} base={stats.totals.salesNetMills} />
          </section>
        </>
      )}
      {prefs.showRecords && stats.totals.shifts > 0 && <Achievements stats={stats} label={dates} />}
      {prefs.showQuality && numbers && a && a.shifts > 0 && (
        <section className="card" id="my-compare">
          <Head title="В сравнении с командой" />
          <QualityCompare numbers={numbers} />
        </section>
      )}
    </>,
  );
}

function QualityCompare({ numbers }: { numbers: AccountShiftNumbersResponse }) {
  const a = numbers.period.quality,
    b = numbers.team;
  const rows = [
    ["Медиана ответа", secs(a.replyMedianSeconds), secs(b?.replyMedianSeconds)],
    [
      "Без ответа к концу",
      a.unansweredAtEnd == null ? "—" : fmt(a.unansweredAtEnd, 1),
      b?.unansweredAtEnd == null ? "—" : fmt(b.unansweredAtEnd, 1),
    ],
    [
      "ИИ без правки",
      a.aiUneditedShare == null ? "—" : pct(100 * a.aiUneditedShare),
      b?.aiUneditedShare == null ? "—" : pct(100 * b.aiUneditedShare),
    ],
  ];
  return (
    <>
      <div className="rCompare noTeam">
        <div>
          <small>За смену</small>
          <small>Я · {a.shifts}</small>
          <small>Команда · {b?.shifts ?? "—"}</small>
        </div>
        {rows.map((x) => (
          <div key={x[0]}>
            <span>{x[0]}</span>
            <b>{x[1]}</b>
            <span>{x[2]}</span>
          </div>
        ))}
      </div>
      <p className="rSub">Среднее по закрытым сменам. Каждая смена имеет одинаковый вес.</p>
    </>
  );
}
