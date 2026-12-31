import { useMemo, useState, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { Activity, ArrowRight, RotateCw, TrendingUp, Undo2, type LucideIcon } from "lucide-react";
import { Coins, MessageSquareText, SlidersHorizontal, Zap } from "@agency_hub_core/ui/icons";
import { Button, Card, ErrorState, IconButton, Segmented, Skeleton, Spinner, Tooltip } from "@agency_hub_core/ui";
import { formatDayRange, formatDuration } from "@agency_hub_core/look/format";
import { addDays } from "@agency_hub_core/look/moscow";
import { ruPlural } from "@agency_hub_core/look/plural";
import { useMe } from "@/shared/useMe";
import type { AccountShiftNumbersResponse } from "@agency_hub_core/contracts";
import { shiftPath, useBackState } from "@/shared/links";
import { MetricDelta } from "@/shared/MetricDelta";
import { Compare } from "@/shared/ui/Compare";
import { Mix } from "@/shared/ui/Mix";
import { fmt, pct, secs } from "@/shared/format";
import "@/shared/ui/home.css";
import { useDailyNumbers, useHubToday, useTodayBefore, useTodayFigures, useTodayShifts } from "./data";
import { Achievements, MyDays } from "./MyDays";
import { GoalCard, Preferences } from "./Preferences";
import { usePreferences, type HomePreferences } from "./usePreferences";
import { Trend } from "@/shared/ui/Trend";
import { asPeriod, display, keys, metrics, type Days, type Metric, type Point } from "@/shared/personalMetrics";
import "./personal.css";

function range(daily: Point[]) {
  return daily.length > 0 ? formatDayRange(daily[0]!.date, daily.at(-1)!.date) : "";
}

function useFigures(days: Days, quality = true, withTeam = false) {
  const sales = useTodayFigures(days);
  const numbers = useDailyNumbers(days, { enabled: quality, withTeam });
  const period = useMemo(() => sales.data && asPeriod(sales.data.stats, numbers.data), [sales.data, numbers.data]);
  return { sales, numbers, period };
}

/** The days right before those shown. No period and nothing on its way: they cannot be told, and nothing is compared. */
function useFiguresBefore(days: Days, quality = true) {
  const until = addDays(useHubToday(), -days);
  const sales = useTodayBefore(days, until);
  const numbers = useDailyNumbers(days, { until, enabled: quality && sales.state !== "absent" });
  const stats = sales.state === "here" ? sales.value.stats : undefined;
  const period = useMemo(() => stats && asPeriod(stats, numbers.data), [stats, numbers.data]);
  return { coming: sales.state === "waiting", stats, numbers, period, sales };
}

/** The automatic guide follows Hub's Moscow week. Personal goals keep their rolling seven days. */
function Weekly({ home }: { home: HomePreferences }) {
  const { prefs } = home;
  const needsNumbers = !!prefs.goal && prefs.goal.metric !== "sales";
  const week = useFigures(7, needsNumbers);
  const last = useFiguresBefore(7, needsNumbers);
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
  const today = useHubToday();
  const current = useFigures(days, true, prefs.showQuality);
  const compared = useFiguresBefore(days);
  const stats = current.sales.data?.stats;
  const now = current.period;
  const before = compared.period;
  const numbers = current.numbers.data;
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
      <div className="wb-home-grid">
        <Card
          id="my-chart"
          className={"wb-chart-card wb-period-card" + (prefs.showGoal ? "" : " wb-home-wide")}
          title="Мои показатели"
          actions={
            <>
              {home.resetTrial && <Button size="sm" variant="ghost" icon={Undo2} onClick={home.resetTrial}>Сбросить примерку</Button>}
              <Segmented<1 | 7 | 30>
                size="sm"
                value={days}
                label="Период личной аналитики"
                options={[
                  { value: 1, label: <>Смена <Activity size={13} /></>, hint: "Открыть подробный разбор последней смены" },
                  { value: 7, label: "7 дней" },
                  { value: 30, label: "30 дней" },
                ]}
                onChange={(v) => (v === 1 ? navigate(opening, { state: back }) : update("personal", String(v)))}
              />
              <IconButton size="sm" icon={SlidersHorizontal} label="Настроить главную" disabled={home.saving || !known} onClick={() => configure(true)} />
            </>
          }
        >
          {chart}
          {(home.read.isError || home.importFailed) && (
            <Button size="sm" variant="ghost" className="wb-retry" icon={RotateCw}
              onClick={() => void (home.read.isError ? home.read.refetch() : home.save({}))}>
              {home.read.isError ? "Настройки не обновились. Повторить" : "Настройки не сохранились в Hub. Повторить"}
            </Button>
          )}
        </Card>
        {prefs.showGoal && (known ? <Weekly home={home} /> : <Skeleton height={280} radius={16} />)}
        {known && details}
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
        <div className="wb-figures" aria-hidden="true">
          {prefs.selected.map((key) => (
            <div key={key} className="wb-figure">
              <span className="wb-figure__name">{metrics[key].title}</span>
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
  // A failed rows batch has one shared retry. The sales fallback may have a separate HTTP read.
  const issue = [current.numbers, compared.sales, compared.numbers].find((request) => request.isError);
  const retry = () => {
    if (current.sales.isError) void current.sales.refetch();
    if (issue) void issue.refetch();
  };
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
    { name: "Продажи в час", id: "hour", note: "За " + formatDuration(stats.totals.workedMinutes) + " работы", icon: Activity },
    {
      name: "Средний чек",
      id: "avg",
      note: stats.totals.sales + " " + ruPlural(stats.totals.sales, "покупка", "покупки", "покупок"),
      icon: Coins,
    },
  ];
  return dashboard(
    <>
      <div className="wb-figures" role="group" aria-label="Показатель на графике">
        {prefs.selected.map((key) => (
          <button
            key={key}
            type="button"
            className="wb-figure"
            title={metrics[key].hint}
            onClick={() => setMetric(key)}
            aria-pressed={key === metric}
          >
            <span className="wb-figure__name">{metrics[key].title}</span>
            <span className="wb-figure__value">
              <strong>{display(key, now.values[key])}</strong>
              {/* In a narrow tile the change is a line of its own: its place is there before the period compared with. */}
              {compared.coming ? <span className="text-13" aria-hidden>{"\u00a0"}</span>
                : <MetricDelta id={key} now={now.values[key]} before={before?.values[key] ?? null} />}
            </span>
          </button>
        ))}
      </div>
      {!prefs.selected.includes(metric) && (
        <div className="wb-extra-metric">
          <span>
            {metrics[metric].title} · <b>{display(metric, now.values[metric])}</b>
          </span>
          <Button size="sm" variant="ghost" onClick={() => setMetric(prefs.selected[0]!)}>К основным</Button>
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
        {current.numbers.isPending ? (
          <span className="flex items-center gap-2" role="status">
            <Spinner /> Загружаем статистику чатов…
          </span>
        ) : (
          <span>{summary(metric) ?? "Выберите день, чтобы увидеть его смены"}</span>
        )}
      </div>
      {(current.sales.isError || issue) && (
        <Button size="sm" variant="ghost" className="wb-retry" icon={RotateCw} onClick={retry}>
          Часть данных не обновилась. Повторить
        </Button>
      )}
    </>,
    <>
      <div className="wb-home-wide" id="my-days">
        <MyDays
          stats={stats}
          previous={compared.stats}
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
          <Card className="wb-quality" title="Работа с фанами" actions={<small>{dates}</small>}>
            <div className="wb-quality__grid">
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
                  <div>
                    <strong>{display(c.id, now.values[c.id])}</strong>
                    <MetricDelta id={c.id} now={now.values[c.id]} before={before?.values[c.id] ?? null} />
                  </div>
                  <small>{c.note}</small>
                </button>
              ))}
            </div>
            {a && a.shifts > 0 && (
              <button
                className="wb-insight"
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
          </Card>
          <Card title="Из чего продажи" description={`${dates} · ${formatDuration(stats.totals.workedMinutes)} в работе`}>
            <Mix parts={stats.totals.byKind} base={stats.totals.salesNetMills} />
          </Card>
        </>
      )}
      {prefs.showRecords && stats.totals.shifts > 0 && <Achievements stats={stats} label={dates} />}
      {prefs.showQuality && numbers && a && a.shifts > 0 && (
        <Card id="my-compare" title="В сравнении с командой">
          <QualityCompare numbers={numbers} />
        </Card>
      )}
    </>,
  );
}

function QualityCompare({ numbers }: { numbers: AccountShiftNumbersResponse }) {
  const a = numbers.period.quality,
    b = numbers.team;
  return (
    <>
      <Compare
        head={["За смену", <>Я · {a.shifts}</>, <>Команда · {b?.shifts ?? "—"}</>]}
        rows={[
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
        ]}
      />
      <p className="wb-p-note">Среднее по закрытым сменам. Каждая смена имеет одинаковый вес.</p>
    </>
  );
}
