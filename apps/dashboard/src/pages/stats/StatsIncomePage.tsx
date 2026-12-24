import { isHubBeta } from "@/lib/hubEdition";
import { useCreatorStats } from "@/api/creator-stats";
import { useFanslyMonths } from "@/api/insights";
import { IncomeTiles, MismatchPanel, MonthsPanel, RevenueByDayPanel } from "@/components/creator-stats/IncomePanels";
import {
  INCOME_CADENCE,
  coveredFrom,
  expectedWindow,
  freshness,
  summaryState,
  todayUtc,
  type CreatorStats,
} from "@/components/creator-stats/creator-stats-model";
import { PERIOD_LABELS } from "@/lib/period";

import {
  CardSkeleton,
  HowCounted,
  QueryGate,
  StatsHeader,
  StatsNotices,
  TilesSkeleton,
  incompleteGoesQuiet,
  incompleteText,
} from "./StatsScreen.js";
import { useStatsCheck } from "./useStatsCheck.js";
import { useStatsPage } from "./useStatsPage.js";

function neverCollected(stats: CreatorStats): boolean {
  return stats.coverage.length === 0 && stats.revenue.length === 0 && stats.views.length === 0;
}

/** «Доход Fansly»: what the page earned by Fansly's numbers, by day and month, and whether Hub agrees. */
export function StatsIncomePage() {
  const { pageLabel, days, periodKey, substituted } = useStatsPage();
  const stats = useCreatorStats(pageLabel, days);
  const data = stats.data;
  const fresh = data && !stats.isPlaceholderData ? data : undefined;
  const check = useStatsCheck(pageLabel, fresh, data);
  const months = useFanslyMonths(pageLabel);
  const window = data?.window ?? expectedWindow(days);
  const reads = data ? freshness(data.coverage, INCOME_CADENCE) : { updatedAt: null, stale: [], read: 0 };
  const periodText = PERIOD_LABELS[periodKey].toLowerCase();
  const today = todayUtc();
  const incomplete = data ? incompleteText(pageLabel, coveredFrom(data, "series:revenue:day"), window, "доход") : null;
  const notices = { pageLabel, freshness: reads, incomplete, substituted };

  return (
    <div className="stats-screen">
      <StatsHeader
        window={window}
        compare
        summary={data ? summaryState(data) : undefined}
        updatedAt={reads.updatedAt}
        refreshing={stats.isFetching || check.hub.isFetching || check.hubDays.isFetching || months.isFetching}
        onRefresh={() => {
          void stats.refetch();
          if (check.hub.data || check.hub.isError) void check.hub.refetch();
          if (check.hubDays.data || check.hubDays.isError) void check.hubDays.refetch();
          void months.refetch();
        }}
        extraNote={incompleteGoesQuiet(notices) ? incomplete : null}
      />
      <StatsNotices {...notices} />
      <div className="stats-stack">
        <QueryGate
          query={stats}
          pageLabel={pageLabel}
          neverCollected={neverCollected}
          skeleton={<div className="stats-stack"><TilesSkeleton /><CardSkeleton wide height={300} /></div>}
        >
          {(data) => (
            <div className="stats-stack">
              <IncomeTiles stats={data} view={check} pageLabel={pageLabel} />
              {isHubBeta ? (
                <>
                  {check.check.kind === "differs" && (
                    <MismatchPanel key={`${pageLabel}-${days}`} check={check.check} pageLabel={pageLabel} today={today} hubDays={check.hubDays} />
                  )}
                  <RevenueByDayPanel stats={data} money={check.money} pageLabel={pageLabel} periodText={periodText} />
                </>
              ) : (
                <>
                  <RevenueByDayPanel stats={data} money={check.money} pageLabel={pageLabel} periodText={periodText} />
                  {check.check.kind === "differs" && (
                    <MismatchPanel key={`${pageLabel}-${days}`} check={check.check} pageLabel={pageLabel} today={today} hubDays={check.hubDays} />
                  )}
                </>
              )}
            </div>
          )}
        </QueryGate>
        <MonthsPanel months={months} pageLabel={pageLabel} />
      </div>
      <HowCounted>
        <p>Здесь данные самого Fansly: его дневные ряды и выписки. Виды дохода тоже его: платные медиа, наборы, чаевые, подписки. В Hub виды другие, поэтому разбивки не совпадают, а итог должен сходиться.</p>
        <p>Доход по данным Fansly — продажи минус возвраты. Возврат у Fansly — отдельная строка дня без продажи: Fansly называет, сколько вернули после комиссии, но не какую продажу. До комиссии сумму возврата Fansly часто не отдаёт — тогда в таблице «—», Hub её не выдумывает.</p>
        <p>Сверка — по продажам без возвратов с обеих сторон: дневные продажи Fansly за даты периода против операций Hub за те же даты, кроме строк возвратов. Сутки — по UTC, с 03:00 по Москве. Сегодняшний день ещё идёт, а Hub читает Fansly раз в час, поэтому сегодня (и в первый час после полуночи по UTC — вчера) продажи могут ненадолго разойтись: это «Продажи досчитываются».</p>
        <p>Возвраты сверяются отдельно: строка под плитками говорит, сколько возвратов назвал Fansly и сколько Hub привязал к продажам. Живые непривязанные возвраты от $40 на руки ($50 до комиссии) открывают карточку в «Ждут вас → Чарджбэки»; мелкие и исторические привязываются вручную. Сверку продаж они не делают красной.</p>
        <p>Если Hub начал собирать доход страницы позже начала периода, сверка идёт с первого собранного дня — это сказано под плиткой Hub.</p>
        <p>Главный учёт денег — на Главной, по операциям Hub. «До комиссии» и «после комиссии» — две разные базы, они никогда не складываются.</p>
        <p>«Последние 30 дней по Fansly» под итогами по месяцам — скользящий итог выписок Fansly, а не отдельный месяц: те же дни входят в месяцы, если сложить, доход посчитается дважды.</p>
      </HowCounted>
    </div>
  );
}
