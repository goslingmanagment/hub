import { Link } from "react-router";

import { useCreatorStats } from "@/api/creator-stats";
import {
  ConversionStrip,
  EngagementPanel,
  FollowersPanel,
  LastHoursPanel,
  MoneyStrip,
  ProfilePanel,
  ReachStrip,
  SubscriptionsPanel,
  TiersPanel,
  ViewsPanel,
} from "@/components/creator-stats/CreatorStatsPanels";
import {
  coveredFrom,
  expectedWindow,
  formatStatsRange,
  freshness,
  mainCadence,
  previousWindow,
  summaryState,
  windowOpen,
  type CreatorStats,
} from "@/components/creator-stats/creator-stats-model";
import { PERIOD_LABELS } from "@/lib/period";
import { buildPageCollectionRoute } from "@/lib/navigation";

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

/** «к 5 сент. – 4 окт.» once a strip, when Fansly compares this exact window. */
function compareText(stats: CreatorStats): string | null {
  if (summaryState(stats) !== "exact") return null;
  const previous = previousWindow(stats.window);
  return formatStatsRange(previous.fromDay, previous.toDay);
}

/** Nothing was ever read: no coverage and no rows at all. */
function neverCollected(stats: CreatorStats): boolean {
  return stats.coverage.length === 0 && stats.views.length === 0 && stats.revenue.length === 0 && stats.levels.length === 0;
}

/** «Главное»: how Fansly itself sees the page — reach, money, subscribers. */
export function StatsMainPage() {
  const { pageLabel, days, periodKey, substituted } = useStatsPage();
  const stats = useCreatorStats(pageLabel, days);
  const data = stats.data;
  const fresh = data && !stats.isPlaceholderData ? data : undefined;
  const check = useStatsCheck(pageLabel, fresh, data);
  const window = data?.window ?? expectedWindow(days);
  const reads = data ? freshness(data.coverage, mainCadence(data.window.days)) : { updatedAt: null, stale: [], read: 0 };
  const periodText = PERIOD_LABELS[periodKey].toLowerCase();
  const incomplete = data ? incompleteText(pageLabel, coveredFrom(data, "series:views:day"), window, "статистику") : null;
  const notices = { pageLabel, freshness: reads, incomplete, substituted };

  return (
    <div className="stats-screen">
      <StatsHeader
        window={window}
        compare
        summary={data ? summaryState(data) : undefined}
        updatedAt={reads.updatedAt}
        refreshing={stats.isFetching || check.hub.isFetching || check.hubDays.isFetching}
        onRefresh={() => {
          void stats.refetch();
          if (check.hub.data || check.hub.isError) void check.hub.refetch();
          if (check.hubDays.data || check.hubDays.isError) void check.hubDays.refetch();
        }}
        extraNote={incompleteGoesQuiet(notices) ? incomplete : null}
      />
      <StatsNotices {...notices} />
      <QueryGate
        query={stats}
        pageLabel={pageLabel}
        neverCollected={neverCollected}
        skeleton={(
          <div className="stats-stack">
            <TilesSkeleton />
            <TilesSkeleton />
            <TilesSkeleton />
            <div className="stats-grid"><CardSkeleton wide height={300} /><CardSkeleton /><CardSkeleton /></div>
          </div>
        )}
      >
        {(data) => {
          const compare = compareText(data);
          const open = windowOpen(data.window);
          return (
            <div className="stats-stack">
              <ReachStrip stats={data} compare={compare} open={open} />
              <MoneyStrip stats={data} compare={compare} open={open} pageLabel={pageLabel} periodKey={periodKey} check={check} />
              <ConversionStrip stats={data} money={check.money} compare={compare} open={open} />
              <div className="stats-grid">
                <ViewsPanel stats={data} pageLabel={pageLabel} periodText={periodText} />
                <ProfilePanel stats={data} pageLabel={pageLabel} periodText={periodText} />
                <FollowersPanel stats={data} pageLabel={pageLabel} periodText={periodText} />
                <SubscriptionsPanel stats={data} pageLabel={pageLabel} periodText={periodText} />
                <EngagementPanel stats={data} pageLabel={pageLabel} periodText={periodText} />
                <TiersPanel stats={data} pageLabel={pageLabel} periodText={periodText} />
                <LastHoursPanel stats={data} pageLabel={pageLabel} />
              </div>
            </div>
          );
        }}
      </QueryGate>
      <HowCounted>
        <p>Все числа на этой вкладке — данные самого Fansly. Hub читает их каждый час и каждый раз перечитывает последние 14 дней.</p>
        <p>Итоги за 7, 30 и 90 дней и сравнение с прошлым периодом считает Fansly. Его сводка берётся, только когда она ровно за эти дни; в первый час после полуночи по UTC её за новые сутки ещё нет, и итоги — сумма по дням, без сравнения. За 180 дней и год сводок нет вовсе: итог — сумма по дням, уникальных зрителей и платящих фанов нет. Столбцы за 180 дней и год — по неделям.</p>
        <p>Сутки Fansly считает по UTC, с 03:00 по Москве. Сегодняшний день ещё идёт: он входит в период, как у самого Fansly, но его столбец бледный, точка на линии полая, а число вырастет. Утром по Москве поэтому сравнение с прошлым периодом занижено. Графики по часам — по Москве.</p>
        <p>Просмотры — видео и фото вместе. «Доля For You» — от всех просмотров, хотя в For You показывают только видео. Уникальные зрители видео и фото считаются отдельно и никогда не складываются: один человек мог смотреть и то, и другое.</p>
        <p>Разрыв на графике — день, о котором у Hub нет данных. Ноль — день, когда Fansly ничего не насчитал.</p>
        <p>Уникальные считаются за день и по каждому источнику: человек, который смотрел и в For You, и в ленте подписок, учтён в обоих. Поэтому они не складываются. В визитах профиля «Прямые и лента» — переходы из ленты подписок и прямые входы по ссылке.</p>
        <p>С тех пор как Fansly стал считать прямые входы извне отдельно, «Прямые и лента» на закрытых днях делятся на «Ленту и переходы в Fansly» и «Прямые входы извне» — только если обе части в сумме ровно дают визиты дня. Если части не сходятся (старый поток отстаёт или остановился), а также сегодня, день остаётся целым. Уникальные прямых входов — только залогиненные посетители, нижняя граница: они показаны отдельной линией и ни с чем не складываются и не вычитаются. Время на профиле не делится.</p>
        <p>«Конверсии и чек»: «Визит → фоллоу» — новые фолловеры на визиты профиля за период (фолловить можно и без визита, поэтому бывает больше 100 %). «Фоллоу → новая подписка» — новые подписки на новых фолловеров. «Доход на платящего» — доход после возвратов на платящего фана; платящих считает только сводка Fansly за 7, 30 и 90 дней. «Средний чек» — продажи после комиссии, до возвратов, на одну покупку; считается за любой период.</p>
        <p>«Подписчики по уровням» — последний замер Fansly за период по каждому уровню. «За период» — сравнение самого Fansly, когда его сводка ровно за эти дни; иначе разница с последним замером до начала периода. Фан может быть подписан на несколько уровней, поэтому сумма по уровням — не число подписчиков страницы.</p>
        <p>«Последние 72 часа», показатель «Доход» — доход Fansly после комиссии по часам Москвы: продажи вверх, возвраты вниз.</p>
        <p>Прирост фолловеров — пришли минус ушли, бывает меньше нуля. Отменённые подписки — выключили автопродление, подписка ещё идёт. Истёкшие — закончилась.</p>
        <p>«Подписчиков по данным Fansly» — счётчик самого Fansly. Платные и бесплатные подписки по данным Hub — на Главной.</p>
        <p>Доход здесь — число Fansly после возвратов. Сверка с Hub — по продажам без возвратов с обеих сторон: возвраты сверяются отдельно, на вкладке «Доход Fansly». Главный учёт денег — на Главной, по операциям Hub. Лайки здесь — числа; кто именно лайкнул, Fansly не отдаёт.</p>
        <p>
          Как собрана эта страница, читает ли её Hub и насколько глубоко —{" "}
          <Link className="link" to={buildPageCollectionRoute(pageLabel)}>Сбор данных {pageLabel}</Link>.
        </p>
      </HowCounted>
    </div>
  );
}
