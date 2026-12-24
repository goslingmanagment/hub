import { isHubBeta } from "@/lib/hubEdition";
import { useCallback } from "react";
import { useSearchParams } from "react-router";

import { useCreatorStatsAudience } from "@/api/creator-stats";
import {
  ActiveHoursPanel,
  BenchmarksPanel,
  CountriesPanel,
  MediaShownPanel,
  TagsPanel,
  TrackingLinksPanel,
  audienceSources,
  type SourcePick,
} from "@/components/creator-stats/AudiencePanels";
import { AUDIENCE_CADENCE, expectedWindow, freshness, sourceLabel } from "@/components/creator-stats/creator-stats-model";
import { Segmented } from "@/components/ui/Segmented";
import { PERIOD_LABELS } from "@/lib/period";

import { CardSkeleton, HowCounted, QueryGate, StatsHeader, StatsNotices } from "./StatsScreen.js";
import { useStatsPage } from "./useStatsPage.js";

function sourceFrom(raw: string | null): SourcePick {
  return raw !== null && /^\d+$/.test(raw) ? Number(raw) : "all";
}

/** «Аудитория»: where from and when they watch, by which tags they find the page. `?source=` is the filter. */
export function StatsAudiencePage() {
  const { pageLabel, days, periodKey, substituted } = useStatsPage();
  const [search, setSearch] = useSearchParams();
  const audience = useCreatorStatsAudience(pageLabel, days);
  const data = audience.data;
  const window = data?.window ?? expectedWindow(days);
  const reads = data ? freshness(data.coverage, AUDIENCE_CADENCE) : { updatedAt: null, stale: [], read: 0 };
  const periodText = PERIOD_LABELS[periodKey].toLowerCase();
  const source = sourceFrom(search.get("source"));

  const pick = useCallback((next: SourcePick) => {
    const query = new URLSearchParams(globalThis.location.search);
    if (next === "all") query.delete("source");
    else query.set("source", String(next));
    setSearch(query, { replace: true });
  }, [setSearch]);

  return (
    <div className="stats-screen">
      <StatsHeader
        window={window}
        updatedAt={reads.updatedAt}
        refreshing={audience.isFetching}
        onRefresh={() => void audience.refetch()}
      />
      <StatsNotices pageLabel={pageLabel} freshness={reads} incomplete={null} substituted={substituted} />
      <QueryGate
        query={audience}
        pageLabel={pageLabel}
        skeleton={<div className="stats-stack"><CardSkeleton wide /><CardSkeleton wide /></div>}
      >
        {(data) => {
          const sources = audienceSources(data);
          const shown: SourcePick = source === "all" || sources.includes(source) ? source : "all";
          // A list's place is the page's, period's and source's: another one starts at its first page.
          const listKey = `${pageLabel}-${days}-${shown}`;
          return (
            <div className="stats-stack">
              {isHubBeta ? (
                <>
                  {sources.length > 1 && (
                    <div className="table-toolbar stats-source-bar">
                      <div className="stats-source-pick">
                        <span className="stats-source-label" id="stats-source-label">Источник просмотров</span>
                        <Segmented
                          label="Источник просмотров"
                          value={String(shown)}
                          onChange={(value) => pick(value === "all" ? "all" : Number(value))}
                          options={[{ value: "all", label: "Все" }, ...sources.map((value) => ({ value: String(value), label: sourceLabel(value) }))]}
                        />
                      </div>
                    </div>
                  )}
                  <div className="stats-geography">
                    <CountriesPanel key={`countries-${listKey}`} data={data} source={shown} pageLabel={pageLabel} periodText={periodText} />
                    <ActiveHoursPanel key={`hours-${pageLabel}-${shown}`} data={data} source={shown} pageLabel={pageLabel} />
                  </div>
                  <TagsPanel key={`tags-${pageLabel}-${shown}`} data={data} source={shown} pageLabel={pageLabel} onPick={pick} />
                  <div className="stats-grid">
                    <BenchmarksPanel data={data} source={shown} pageLabel={pageLabel} />
                    <MediaShownPanel data={data} source={shown} pageLabel={pageLabel} />
                  </div>
                  {/* Link totals always cover every source, even when media are filtered. */}
                </>
              ) : (
                <>
                  {/* Above the source filter: the links are where visitors come from, the filter does not apply to them. */}
                </>
              )}
              <TrackingLinksPanel data={data} pageLabel={pageLabel} periodText={periodText} />
            {!isHubBeta && (
                <>
                  {sources.length > 1 && (
                    <div className="table-toolbar stats-source-bar">
                      <div className="stats-source-pick">
                        <span className="stats-source-label" id="stats-source-label">Откуда пришли</span>
                        <Segmented
                          label="Откуда пришли"
                          value={String(shown)}
                          onChange={(value) => pick(value === "all" ? "all" : Number(value))}
                          options={[{ value: "all", label: "Все" }, ...sources.map((value) => ({ value: String(value), label: sourceLabel(value) }))]}
                        />
                      </div>
                    </div>
                  )}
                  <CountriesPanel key={`countries-${listKey}`} data={data} source={shown} pageLabel={pageLabel} periodText={periodText} />
                  <ActiveHoursPanel data={data} source={shown} pageLabel={pageLabel} />
                  <TagsPanel key={`tags-${pageLabel}-${shown}`} data={data} source={shown} pageLabel={pageLabel} onPick={pick} />
                  <div className="stats-grid">
                    <BenchmarksPanel data={data} source={shown} pageLabel={pageLabel} />
                    <MediaShownPanel data={data} source={shown} pageLabel={pageLabel} />
                  </div>
                </>
              )}
            </div>
          );
        }}
      </QueryGate>
      <HowCounted>
        <p>Просмотры здесь — видео и фото вместе, как на «Главном».</p>
        <p>«Ссылки» — трекинг-ссылки страницы за выбранный период, по дням Fansly (UTC). For You, Рекомендации и Поиск — встроенные ссылки Fansly: Hub узнаёт их по внутреннему номеру, а не по названию. Их переходы Fansly считает визитами, у своих ссылок — кликами; это разные единицы, поэтому в «Итого» они не складываются. «Подписки / фолловы» — сколько подписок пришло на каждый фоллоу за период, бывает больше 100 %: подписаться можно и без фоллоу. Доход — до комиссии: после комиссии Fansly по ссылкам не отдаёт. Фильтр «Откуда пришли» на ссылки не действует. Все ссылки по отдельности — в «Трафик → Продвижение».</p>
        <p>Страны — просмотры за выбранный период. Fansly отдаёт их окнами: если часть дней ещё не собрана, в описании написано, за сколько дней. Визиты профиля у Fansly общие для страницы, а не для источника: они показаны только под «Все», каждое окно учтено один раз. «Страна не определена» — Fansly не смог определить страну.</p>
        <p>Теги и длина видео — окна Fansly в 30 дней, часы — в 90. Переключатель периода на них не влияет. Сейчас Fansly отдаёт теги только для For You.</p>
        <p>«К среднему» — на сколько пунктов досмотр медиа с этим тегом выше среднего по странице. Считает Fansly, есть не всегда.</p>
        <p>Теги можно искать по части названия и упорядочить по просмотрам, досмотру до конца, «К среднему» или по просмотрам тега на всём Fansly; где числа нет, тег внизу. Полосы считаются от самого большого тега среди найденных.</p>
        <p>«На всём Fansly» — цифры тега по всей площадке, а не только этой страницы, за последний собранный день. Это число самого тега: по источникам оно не складывается. Большой тег с малым числом просмотров страницы и малый тег с большим — разные возможности. «Без названия» — Fansly не прислал имя тега, Hub его не выдумывает.</p>
        <p>«Сколько разных медиа показывали» — Fansly отдаёт один замер в сутки (на 03:00 по Москве): точки по дням, без выдуманных нулей между ними.</p>
        <p>Все часы — по Москве. «До конца» — сколько просмотров дошло до конца видео.</p>
      </HowCounted>
    </div>
  );
}
