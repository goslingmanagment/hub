import { useId, useMemo, useRef, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import { useAuthMe } from "@/api/auth";
import { downloadOfapiCreditsLedgerCsv, useAdminOfapiCreditsDaily, useAdminOfapiCreditsLedger, useAdminOfapiCreditsSummary } from "@/api/adminOfapiCredits";
import { useOfapiStatusQuery } from "@/api/waiting";
import { Button, Card, Checkbox, Chip, Disclosure, EmptyState, ErrorState, Field, LinkButton, Notice, Pagination, QueryNotice, Segmented, Select, TableSkeleton, TextInput } from "@agency_hub_core/ui";
import { StackedBarChart } from "@/components/shared/StackedBarChart";
import { PageHeader } from "@/components/ui/PageHeader";
import { SectionIndex } from "@/components/ui/SectionIndex";
import { Stat, StatGrid, StatGridSkeleton } from "@/components/ui/StatGrid";
import { failureKindLabel } from "@/lib/failures";
import { credits, creditsToUsd, creditsWord, fmtCredits, operationLabel } from "@/lib/ofapiCredits";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { formatBusinessDateShort, formatDateTime, formatDayRange, formatMills } from "@agency_hub_core/look/format";
import {
  BREAKDOWN_DAYS,
  BalanceChart,
  BudgetMeter,
  CHART_DAYS,
  LEDGER_PAGE_SIZE,
  LedgerRow,
  SOURCE_FILTER_OPTIONS,
  SOURCE_SERIES,
  computeRoi,
  daysWord,
  ledgerDateEndExclusive,
  ledgerDateStart,
} from "./OfapiCostsParts.js";
import { OfapiVendorReconcile } from "./OfapiVendorReconcile.js";

type BreakdownDays = (typeof BREAKDOWN_DAYS)[number];

/**
 * Деньги → Расходы → OnlyFans API: how many credits are left and what they went
 * on, by 1 November. Switched off is not broken: nothing red and nothing green
 * while the API is off; the code stays for the day the key comes back.
 */
export function OfapiCostsPage() {
  const [search, setSearch] = useSearchParams();
  const location = useLocation();
  const user = useAuthMe();
  const { status: ofapi, isLoading: ofapiLoading, refetch: refetchOfapi } = useOfapiStatusQuery(user.data?.user.role ?? "team_lead");
  const off = ofapi === "off";
  const on = ofapi === "on";
  const defaultDays = off ? 90 : CHART_DAYS;
  const rawDays = Number(search.get("days"));
  const breakdownDays: BreakdownDays = (BREAKDOWN_DAYS as readonly number[]).includes(rawDays) ? (rawDays as BreakdownDays) : defaultDays;

  const summaryQuery = useAdminOfapiCreditsSummary();
  const breakdownQuery = useAdminOfapiCreditsDaily(breakdownDays);
  const operationListId = useId();

  // The journal's filters live in the screen's state, as before: it promises no address.
  const [ledgerStart, setLedgerOffset] = useState(0);
  const compact = useMediaQuery("(max-width: 767px)");
  const ledgerLimit = compact ? 12 : LEDGER_PAGE_SIZE;
  // Keep the first viewed entry in the new page when rotating the device.
  const ledgerOffset = Math.floor(ledgerStart / ledgerLimit) * ledgerLimit;
  const [sourceFilter, setSourceFilter] = useState("");
  const [operationFilter, setOperationFilter] = useState("");
  const [pageFilter, setPageFilter] = useState("");
  const [fromFilter, setFromFilter] = useState("");
  const [toFilter, setToFilter] = useState("");
  const [showHttp, setShowHttp] = useState(false);
  const ledgerRef = useRef<HTMLElement | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState(false);
  const [exportTruncated, setExportTruncated] = useState(false);

  const ledgerFrom = ledgerDateStart(fromFilter);
  const ledgerTo = ledgerDateEndExclusive(toFilter);
  const ledgerFilters = {
    ...(sourceFilter ? { source: sourceFilter } : {}),
    ...(operationFilter.trim() ? { operation: operationFilter.trim() } : {}),
    ...(pageFilter ? { pageId: Number(pageFilter) } : {}),
    ...(ledgerFrom === undefined ? {} : { from: ledgerFrom }),
    ...(ledgerTo === undefined ? {} : { to: ledgerTo }),
  };
  const ledgerQuery = useAdminOfapiCreditsLedger({ offset: ledgerOffset, limit: ledgerLimit, ...ledgerFilters });

  const summary = summaryQuery.data;
  const breakdown = breakdownQuery.data;
  const ledger = ledgerQuery.data;
  const pageOptions = ledger?.pageOptions ?? (breakdown?.byPage ?? []).map((row) => ({ pageId: row.pageId, pageLabel: row.pageLabel }));

  // No projected zeroes after the last known reading of a disconnected provider.
  const history = useMemo(() => {
    const days = breakdown?.days ?? [];
    if (!off || !breakdown) return days;
    const through = [
      ...breakdown.balance.map((row) => row.at.slice(0, 10)),
      ...breakdown.refills.map((row) => row.at.slice(0, 10)),
      ...days.filter((row) => Object.values(row.bySource).some((amount) => amount !== 0)).map((row) => row.day),
    ].sort().at(-1);
    return through ? days.filter((row) => row.day <= through) : [];
  }, [breakdown, off]);
  const chartDays = history.map((day) => day.day);
  const chartWindow = chartDays.length ? formatDayRange(chartDays[0]!, chartDays.at(-1)!) : "";
  const balanceByDay = useMemo(() => new Map((breakdown?.balance ?? []).map((point) => [point.at.slice(0, 10), point.value])), [breakdown]);
  // Balance residuals can be tiny and frequent; they are not payment receipts.
  const refillsByDay = useMemo(() => {
    const byDay = new Map<string, { day: string; credits: number; count: number }>();
    for (const refill of breakdown?.refills ?? []) {
      const day = refill.at.slice(0, 10);
      const bucket = byDay.get(day) ?? { day, credits: 0, count: 0 };
      bucket.credits += Math.abs(refill.credits);
      bucket.count += 1;
      byDay.set(day, bucket);
    }
    return [...byDay.values()];
  }, [breakdown]);
  const dailyBars = useMemo(() => history.map((day) => ({
    day: day.day,
    rest: day.bySource.rest,
    webhookAccrual: day.bySource.webhookAccrual,
    external: day.bySource.external,
    adjustment: day.bySource.adjustment,
  })), [history]);
  const activeSeries = useMemo(() => {
    const active = SOURCE_SERIES.filter((series) => dailyBars.some((row) => row[series.key] !== 0));
    return active.length > 0 ? active : [...SOURCE_SERIES];
  }, [dailyBars]);
  const chartsEmpty = dailyBars.every((row) => SOURCE_SERIES.every((series) => row[series.key] === 0)) && balanceByDay.size === 0;
  const showCharts = breakdown !== undefined && !(off && chartsEmpty);
  const operationOptions = useMemo(
    () => [...new Set((breakdown?.byOperation ?? []).map((row) => row.operation).filter((operation): operation is string => operation !== null))],
    [breakdown],
  );
  const operationTotal = (breakdown?.byOperation ?? []).reduce((sum, row) => sum + row.credits, 0);
  // A signed net total is no share denominator: +10 and −9 would make 1000 % and −900 %.
  const sharesComparable = operationTotal > 0 && (breakdown?.byOperation ?? []).every((row) => row.credits >= 0);

  const microUsdPerCredit = summary?.pricing?.microUsdPerCredit ?? 0;
  const priceKnown = microUsdPerCredit > 0;
  const usd = (amount: number) => creditsToUsd(amount, microUsdPerCredit);

  const focusLedger = () => ledgerRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  function drill(operation: string, pageId: string) {
    setSourceFilter("");
    setFromFilter(breakdown?.days[0]?.day ?? "");
    setToFilter(breakdown?.days.at(-1)?.day ?? "");
    setOperationFilter(operation);
    setPageFilter(pageId);
    setLedgerOffset(0);
    focusLedger();
  }
  const drillByOperation = (operation: string) => drill(operation, "");
  const drillByPage = (pageId: number) => drill("", String(pageId));
  const setBreakdownDays = (days: BreakdownDays) => {
    const next = new URLSearchParams(search);
    if (days === defaultDays) next.delete("days");
    else next.set("days", String(days));
    setSearch(next, { state: location.state });
  };
  const handleExport = async () => {
    setExporting(true);
    setExportError(false);
    setExportTruncated(false);
    try {
      const result = await downloadOfapiCreditsLedgerCsv(ledgerFilters);
      // A capped extract must never pass for a complete accounting export.
      setExportTruncated(result.truncated);
    } catch {
      setExportError(true);
    } finally {
      setExporting(false);
    }
  };
  const hasActiveFilters = Boolean(sourceFilter || operationFilter.trim() || pageFilter || fromFilter || toFilter);
  const clearFilters = () => {
    setSourceFilter("");
    setOperationFilter("");
    setPageFilter("");
    setFromFilter("");
    setToFilter("");
    setLedgerOffset(0);
  };

  // No answer about the key: the forecast below is not a claim that the API is on.
  const unknownNote = ofapi === "unknown" && !ofapiLoading && (
    <p className="text-13 text-ink-2">
      Не удалось проверить, включён ли OnlyFans API.{" "}
      <button type="button" className="ui-link" onClick={refetchOfapi}>Повторить</button>
    </p>
  );
  const header = (
    <PageHeader
      actions={(
        <Segmented<`${BreakdownDays}`>
          label="Период графиков и разбивки"
          value={`${breakdownDays}`}
          onChange={(value) => setBreakdownDays(Number(value) as BreakdownDays)}
          options={BREAKDOWN_DAYS.map((days) => ({ value: `${days}` as const, label: `${days} ${daysWord(days)}` }))}
        />
      )}
      window="Графики и разбивка по дням UTC"
      fresh={summaryQuery.dataUpdatedAt ? {
        at: summaryQuery.dataUpdatedAt, frozen: off,
        refreshing: summaryQuery.isFetching || breakdownQuery.isFetching || ledgerQuery.isFetching,
        onRefresh: () => void Promise.all([summaryQuery.refetch(), breakdownQuery.refetch(), ledgerQuery.refetch()]),
      } : undefined}
    />
  );
  const howCounted = (
    <Disclosure>
      <p>
        Кредиты расходуются на платные запросы к OnlyFans API и на учитываемые события. Журнал разделяет запросы
        приложения, начисления за события и сверку баланса с поставщиком.
      </p>
      <p>
        «Хватит на» — баланс, делённый на средний дневной расход за последние 7 дней. Дневной лимит обнуляется в
        полночь UTC, то есть в 03:00 по Москве.
      </p>
      <p>
        Отношение «выручка / стоимость» включает всю выручку страницы за период. Оно не показывает, сколько выручки
        принесли запросы к OnlyFans API, и не учитывает остальные расходы.
      </p>
    </Disclosure>
  );

  if (!summary) {
    return (
      <div className="space-y-6">
        {header}
        {off && (
          <Notice
            tone="off"
            action={<LinkButton size="sm" to="/system/onlyfans-api">Состояние</LinkButton>}
            title={<><b>OnlyFans API выключен с 1 ноября.</b> Баланс и траты ниже — по 1 ноября.</>}
          >
            <Link className="ui-link" to="/system/onlyfans-api#collection">Правила сбора</Link>
          </Notice>
        )}
        {unknownNote}
        {summaryQuery.isError ? <ErrorState onRetry={summaryQuery.refetch} /> : <StatGridSkeleton count={3} />}
        {howCounted}
      </div>
    );
  }

  const forecast = summary.forecast;
  const burn = summary.recentBurn;
  // The alarm only while the key works; switched off, there is nothing to raise.
  const showAlarm = on && (summary.floor.blocked || summary.incidents.length > 0 || (burn?.alerting ?? false));
  const runwayTone = !on || forecast.daysLeft === null ? "" : forecast.daysLeft < 3 ? "text-bad-text" : forecast.daysLeft < 7 ? "text-warn-text" : "";
  const refill = forecast.refillRecommendation ?? null;
  const recorded = forecast.basis === "recorded_activity";
  const residual = forecast.unverifiedResidual;
  const todaySources = SOURCE_SERIES.map((series) => ({ ...series, value: summary.today.bySource[series.key] })).filter((series) => series.value !== 0);
  const pendingToday = summary.accrual.pendingToday ?? null;
  // One limit, on every spend; the per-stream ones are a dead branch (audit costs §3.1).
  const limited = summary.budgets.filter((budget) => budget.dailyCeiling > 0);
  const budgets = limited.some((budget) => budget.stream === "all") ? limited.filter((budget) => budget.stream === "all") : limited.slice(0, 1);

  return (
    <div className="stack ofc-costs">
      {header}
      {unknownNote}
      <QueryNotice error={summaryQuery.isError} stale retry={summaryQuery.refetch} at={summaryQuery.dataUpdatedAt} />
      {showAlarm && (
        <Notice
          tone="danger"
          role="alert"
          action={summary.incidents.length > 0 ? (
            <LinkButton
              size="sm"
              to={`/system/failures?page=all${summary.incidents.length === 1 ? `&kind=${encodeURIComponent(summary.incidents[0]!.kind)}` : ""}`}
            >
              {summary.incidents.length === 1 ? "К сбою" : "Все сбои"}
            </LinkButton>
          ) : undefined}
        >
          {summary.floor.blocked && <p>Траты остановлены: баланс ниже порога автостопа ({credits(summary.floor.value)}). Пополните баланс, чтобы сбор продолжился.</p>}
          {burn?.alerting && (
            <p>
              Журнал показывает расход или разницу баланса: {credits(burn.total)} за последние {burn.windowMinutes} мин (порог тревоги — {credits(burn.threshold)} в час).
              {burn.topOperations.length + burn.topPages.length > 0 &&
                ` Больше всего тратят: ${[...burn.topOperations.map((op) => `${op.operation ? operationLabel(op.operation) : "без привязки"} (${fmtCredits(op.credits)})`), ...burn.topPages.map((page) => `${page.pageLabel} (${fmtCredits(page.credits)})`)].join(", ")}.`}
            </p>
          )}
          {summary.incidents.map((incident) => (
            <div className="ofc-incident" key={`${incident.kind}-${incident.openedAt}`}>
              <strong>{failureKindLabel(incident.kind)}</strong>
              <span> · с {formatDateTime(incident.openedAt, { yearUnlessCurrent: true })} МСК</span>
              {incident.kind === "ofapi_platform_notice" && <p>Проверьте сообщение площадки и срок ответа.</p>}
              {incident.errorSummary && (
                <Disclosure summary={incident.kind === "ofapi_platform_notice" ? "Сообщение OnlyFans" : "Подробности сбоя"}>
                  <p className="whitespace-pre-wrap">{incident.errorSummary}</p>
                </Disclosure>
              )}
            </div>
          ))}
        </Notice>
      )}

      <SectionIndex label="К разделу расходов" items={[
        { id: "ofc-balance", label: "Сводка" },
        ...(showCharts ? [{ id: "ofc-balance-title", label: "Графики" }] : []),
        { id: "ofc-where-title", label: "Расход кредитов" },
        { id: "ofc-ledger-title", label: "Журнал операций" },
      ]} />
      <section id="ofc-balance" className="space-y-3">
        {off ? (
          <div className="ui-card ofc-archive">
            <div>
              <p className="stat-label">Последний баланс</p>
              <p className="stat-value">{summary.balance.value !== null ? credits(summary.balance.value) : "Нет данных"}</p>
              <p className="stat-meta">
                {summary.balance.value !== null && priceKnown && `≈ ${usd(summary.balance.value)}`}
                {summary.balance.observedAt && ` · ${formatDateTime(summary.balance.observedAt, { yearUnlessCurrent: true })}`}
              </p>
            </div>
            <div>
              <h2 className="ui-card__title">OnlyFans API выключен с 1 ноября</h2>
              <p className="ui-card__desc">Показана история операций. Прогноз расхода приостановлен.</p>
              <div className="mt-2 flex flex-wrap gap-4">
                <Link className="hub-drill" to="/system/onlyfans-api">Состояние</Link>
                <Link className="hub-drill" to="/system/onlyfans-api#collection">Правила сбора</Link>
              </div>
            </div>
          </div>
        ) : (
          <StatGrid className="ofc-tiles">
            <Stat
              label="Баланс"
              value={summary.balance.value !== null ? <>{fmtCredits(summary.balance.value)} <span className="ofc-unit">{creditsWord(summary.balance.value)}</span></> : "—"}
              meta={summary.balance.observedAt
                ? `${summary.balance.value !== null && priceKnown ? `≈ ${usd(summary.balance.value)}, ` : ""}на ${formatDateTime(summary.balance.observedAt)}`
                : "ждём первое показание баланса"}
            />
            <Stat
              label={recorded ? "Прогноз по операциям" : "Хватит на"}
              value={forecast.daysLeft !== null ? <span className={runwayTone}>≈ {fmtCredits(forecast.daysLeft)} <span className="ofc-unit">{daysWord(forecast.daysLeft)}</span></span> : "—"}
              meta={forecast.daysLeft !== null
                ? <>{forecast.runOutDate && <span className="block">закончатся ≈ {formatBusinessDateShort(forecast.runOutDate)}</span>}≈ {credits(Math.round(forecast.avgDailySpend7d))} в день{priceKnown ? ` (≈ ${usd(Math.round(forecast.avgDailySpend7d))})` : ""}, среднее за 7 дней</>
                : forecast.avgDailySpend7d <= 0 ? "за последние 7 дней нет учтённых трат для прогноза" : "ждём показание баланса"}
            />
            {refill ? (
              refill.credits > 0 ? (
                <Stat
                  label="Пополнение"
                  value={<span className={on ? "text-warn-text" : undefined}>+{fmtCredits(refill.credits)} <span className="ofc-unit">{creditsWord(refill.credits)}</span></span>}
                  meta={`чтобы хватило на ${refill.targetDays} ${daysWord(refill.targetDays)}${priceKnown ? `, ≈ ${usd(refill.credits)}` : ""}`}
                />
              ) : (
                <Stat
                  label="Пополнение"
                  value={<span className={on ? "text-good-text" : undefined}>{residual && residual.credits > 0 ? "Уточнить расход" : "Не нужно"}</span>}
                  meta={`по учтённым операциям баланса хватит больше чем на ${refill.targetDays} ${daysWord(refill.targetDays)}`}
                />
              )
            ) : (
              <Stat label="Пополнение" value="—" meta="появится после нескольких дней истории трат" />
            )}
          </StatGrid>
        )}
        {recorded && !off && <p className="text-13 text-ink-2">Прогноз учитывает запросы приложения, их корректировки и оценку событий. Необъяснённая разница баланса в прогноз не включена.</p>}
        {residual && residual.credits > 0 && (
          <Notice
            tone={off ? "off" : "warning"}
            role="status"
            title={`По сверке за ${formatDateTime(residual.from)} – ${formatDateTime(residual.to)}: ещё ${credits(residual.credits)} уменьшения баланса без подтверждённого источника.`}
          >
            {off ? undefined : "Фактический расход может быть выше прогноза; требуется проверка этой разницы."}
          </Notice>
        )}
        {(!off || Boolean(forecast.monthToDateSpend || forecast.monthUnverifiedResidualCredits)) &&
          (forecast.monthToDateSpend !== undefined || forecast.monthEndProjection !== undefined) && (
          <p className="text-13 text-ink-2">
            {forecast.monthToDateSpend !== undefined && <>{recorded ? "По операциям за месяц: " : "Потрачено за месяц: "}{credits(forecast.monthToDateSpend)}{priceKnown ? ` (≈ ${usd(forecast.monthToDateSpend)})` : ""}</>}
            {forecast.monthUnverifiedResidualCredits !== undefined && forecast.monthUnverifiedResidualCredits !== 0 && <>, разница баланса за месяц: {credits(forecast.monthUnverifiedResidualCredits)}</>}
            {!off && forecast.monthEndProjection !== undefined && <>{forecast.monthToDateSpend !== undefined ? ", " : ""}к концу месяца выйдет ≈ {credits(forecast.monthEndProjection)}{priceKnown ? ` (≈ ${usd(forecast.monthEndProjection)})` : ""}</>}
            .
          </p>
        )}
      </section>

      {(!off || summary.today.total !== 0 || !!pendingToday?.eventCount) && (
        <section className="ui-card ofc-budget" aria-label="Учтено сегодня и дневной лимит">
          <div className="ui-card__body ofc-today">
            <div>
              <p className="stat-label">Учтено сегодня, {formatBusinessDateShort(summary.today.day)}</p>
              <p className="mt-1 text-20 font-semibold">
                {credits(summary.today.total)}
                {priceKnown && <span className="ofc-unit"> ≈ {usd(summary.today.total)}</span>}
              </p>
              {todaySources.length > 0 ? (
                <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-13 text-ink-2">
                  {todaySources.map((series) => (
                    <span key={series.key}><span className="mr-2 inline-block size-2 rounded-full" style={{ backgroundColor: series.color }} aria-hidden="true" />{series.label} {fmtCredits(series.value)}</span>
                  ))}
                </p>
              ) : <p className="mt-1.5 text-13 text-ink-2">Сегодня пока ничего не потрачено.</p>}
              {pendingToday && pendingToday.eventCount > 0 && (
                <p className="mt-1.5 text-13 text-ink-2">
                  За {fmtCredits(pendingToday.eventCount)} событий ожидается ещё ≈ {credits(pendingToday.estimatedCredits)}. Оценка появится в журнале после завершения дня.
                </p>
              )}
            </div>
            <div>
              <p className="stat-label">Дневной лимит кредитов</p>
              <div className="mt-2 space-y-3">
                {budgets.length > 0
                  ? budgets.map((budget) => <BudgetMeter key={budget.stream} spentToday={budget.spentToday} dailyCeiling={budget.dailyCeiling} state={budget.state} retryAt={budget.retryAt} ofapi={ofapi} />)
                  : <p className="text-13 text-ink-2">Дневной лимит не задан.</p>}
              </div>
            </div>
          </div>
          <div className="ui-card__foot justify-start">
            {summary.floor.value > 0
              ? `Порог автостопа: ${credits(summary.floor.value)}. Если баланс упадёт ниже, траты сами остановятся.`
              : "Автостоп по остатку не задан. Остальные ограничения расхода продолжают действовать."}
          </div>
        </section>
      )}

      {breakdownQuery.isLoading ? (
        <div className="ofc-charts">
          <div className="ui-card"><TableSkeleton rows={5} columns={2} /></div>
          <div className="ui-card"><TableSkeleton rows={5} columns={2} /></div>
        </div>
      ) : showCharts && (
        <div className="ofc-charts">
          <BalanceChart days={chartDays} balanceByDay={balanceByDay} refills={refillsByDay} usd={priceKnown ? usd : undefined} window={chartWindow} />
          <Card title="Движение кредитов по дням" actions={<span className="text-14 text-ink-2">{chartWindow}</span>}>
            <StackedBarChart
              data={dailyBars}
              xKey="day"
              series={activeSeries}
              xTickFormatter={formatBusinessDateShort}
              valueFormatter={fmtCredits}
              tooltipValueFormatter={(value) => (priceKnown ? `${credits(value)} · ${usd(value)}` : credits(value))}
              yAxisWidth={56}
              height={260}
            />
          </Card>
        </div>
      )}

      <section className="ui-card" aria-labelledby="ofc-where-title">
        <div className="ui-card__head">
          <div>
            <h2 id="ofc-where-title" className="ui-card__title">{on ? "Куда уходят кредиты" : "Куда уходили кредиты"}</h2>
            <p className="ui-card__desc">Выберите вид запроса или страницу, чтобы увидеть операции за этот период.</p>
          </div>
        </div>
        {breakdownQuery.isLoading ? (
          <TableSkeleton rows={6} columns={5} />
        ) : !breakdown ? (
          <ErrorState compact onRetry={breakdownQuery.refetch} />
        ) : (
          <>
            {breakdown.byOperation.length === 0 && breakdown.byPage.every((row) => row.credits === 0) && off ? (
              <EmptyState
                compact
                title="За выбранный период расходов нет"
                action={breakdownDays !== 90 ? <Button size="sm" onClick={() => setBreakdownDays(90)}>Показать 90 дней</Button> : undefined}
              />
            ) : (
              <>
                <div className="ui-table-wrap">
                  <table className="ui-table hub-records ofc-operations" aria-label="Траты по видам запросов">
                    <thead>
                      <tr>
                        <th scope="col">Активность</th>
                        <th scope="col" className="ui-table__num">Запросы</th>
                        <th scope="col" className="ui-table__num">Кредиты</th>
                        {priceKnown && <th scope="col" className="ui-table__num" title="Оценка в $ по заданной цене кредита">Стоимость</th>}
                        <th scope="col" className="ui-table__num">Доля</th>
                      </tr>
                    </thead>
                    <tbody>
                      {breakdown.byOperation.map((row) => {
                        const share = sharesComparable ? Math.round((row.credits / operationTotal) * 100) : null;
                        return (
                          <tr key={row.operation ?? "unknown"}>
                            <td>
                              {row.operation
                                ? <button type="button" className="money-link text-left" title={`Показать в журнале: ${row.operation}`} onClick={() => drillByOperation(row.operation!)}>{operationLabel(row.operation)}</button>
                                : "Без привязки"}
                            </td>
                            <td data-field="Запросы" className="ui-table__num ui-table__muted">{fmtCredits(row.requests)}</td>
                            <td data-field="Кредиты" className="ui-table__num">{fmtCredits(row.credits)}</td>
                            {priceKnown && <td data-field="Стоимость" className="ui-table__num ui-table__muted">{usd(row.credits)}</td>}
                            <td data-field="Доля" className="ui-table__num ui-table__muted">
                              {share === null ? "—" : (
                                <span className="inline-flex items-center justify-end gap-2">
                                  <span aria-hidden="true" className="inline-block h-1 w-10 overflow-hidden rounded-sm bg-hover max-md:hidden">
                                    <span className="block h-full bg-ink-3" style={{ width: `${share}%` }} />
                                  </span>
                                  {share} %
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                      {breakdown.byOperation.length === 0 && <tr><td colSpan={priceKnown ? 5 : 4} className="ui-table__muted">За эти дни трат через приложение нет</td></tr>}
                    </tbody>
                  </table>
                </div>
                <div className="ui-table-wrap">
                  <table className="ui-table hub-records" aria-label="Траты по страницам">
                    <thead>
                      <tr>
                        <th scope="col">Страница</th>
                        <th scope="col" className="ui-table__num">Кредиты</th>
                        {priceKnown && <th scope="col" className="ui-table__num">Стоимость</th>}
                        <th scope="col" className="ui-table__num" title="Доход страницы за период">Доход</th>
                        {priceKnown && <th scope="col" className="ui-table__num" title="Весь доход страницы ÷ оценка стоимости кредитов. Не доказывает влияние запросов на доход.">Доход / стоимость</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {breakdown.byPage.map((row) => {
                        const roi = row.revenueMills == null ? null : computeRoi(row.revenueMills, row.credits, microUsdPerCredit);
                        return (
                          <tr key={row.pageId}>
                            <td><button type="button" className="money-link text-left" title={`Показать в журнале: ${row.pageLabel}`} onClick={() => drillByPage(row.pageId)}>{row.pageLabel}</button></td>
                            <td data-field="Кредиты" className="ui-table__num">{fmtCredits(row.credits)}</td>
                            {priceKnown && <td data-field="Стоимость" className="ui-table__num ui-table__muted">{usd(row.credits)}</td>}
                            <td data-field="Доход" className="ui-table__num ui-table__muted">{row.revenueMills == null ? "Нет данных" : formatMills(row.revenueMills)}</td>
                            {priceKnown && <td data-field="Доход / стоимость" className="ui-table__num">{roi === null ? "—" : `${roi.toFixed(1).replace(".", ",")}×`}</td>}
                          </tr>
                        );
                      })}
                      {breakdown.byPage.length === 0 && <tr><td colSpan={priceKnown ? 5 : 3} className="ui-table__muted">За эти дни трат с привязкой к страницам нет</td></tr>}
                    </tbody>
                  </table>
                </div>
              </>
            )}
            {!priceKnown && (
              <div className="ui-card__foot justify-start">
                <span>
                  Цена кредита не задана: её задают при настройке сервера, чтобы видеть стоимость в $.{" "}
                  <Link className="ui-link" to="/system/dev#config-ofapiCreditMicroUsdPrice">Текущее значение</Link>
                </span>
              </div>
            )}
          </>
        )}
      </section>

      <section ref={ledgerRef} className="ui-card scroll-mt-20" aria-labelledby="ofc-ledger-title">
        <div className="ui-card__head">
          <div>
            <h2 id="ofc-ledger-title" className="ui-card__title">Журнал операций</h2>
            <p className="ui-card__desc">Каждое движение кредитов.</p>
          </div>
          <Button
            size="sm"
            onClick={() => void handleExport()}
            disabled={exporting || (ledger?.total ?? 0) === 0}
            title="Все строки по текущим фильтрам, не больше 50 000"
          >
            {exporting ? "Скачиваем…" : "Скачать CSV"}
          </Button>
        </div>
        <div className="ui-card__body space-y-3 pb-4">
          <div className="tx-filters">
            <Field label="Источник">
              {(control) => (
                <Select {...control} value={sourceFilter} onChange={(event) => { setSourceFilter(event.target.value); setLedgerOffset(0); }}>
                  {SOURCE_FILTER_OPTIONS.map((option) => <option key={option.value} value={option.value}>{compact && !option.value ? "Все" : option.label}</option>)}
                </Select>
              )}
            </Field>
            <Field label="Страница">
              {(control) => (
                <Select {...control} value={pageFilter} onChange={(event) => { setPageFilter(event.target.value); setLedgerOffset(0); }}>
                  <option value="">{compact ? "Все" : "Все страницы"}</option>
                  {pageOptions.map((row) => <option key={row.pageId} value={String(row.pageId)}>{row.pageLabel}</option>)}
                </Select>
              )}
            </Field>
            <Field label="С">
              {(control) => (
                <TextInput {...control} className="w-auto" type="date" value={fromFilter} onChange={(event) => { setFromFilter(event.target.value); setLedgerOffset(0); }} />
              )}
            </Field>
            <Field label="По">
              {(control) => (
                <TextInput {...control} className="w-auto" type="date" value={toFilter} onChange={(event) => { setToFilter(event.target.value); setLedgerOffset(0); }} />
              )}
            </Field>
            {hasActiveFilters && <Button variant="ghost" size="sm" className="mb-1" onClick={clearFilters}>Сбросить фильтры</Button>}
          </div>
          <p className="text-13 text-ink-2">Сутки по UTC, с 03:00 по Москве; «По» включительно.</p>
          {operationFilter.trim() && (
            <Chip
              size="md"
              selected
              removeLabel="Убрать фильтр по активности"
              onRemove={() => { setOperationFilter(""); setLedgerOffset(0); }}
            >
              Активность: {operationLabel(operationFilter.trim())}
            </Chip>
          )}
          <Disclosure summary="Подробнее">
            <div className="tx-filters">
              <Field label="Код операции">
                {(control) => (
                  <TextInput
                    {...control}
                    className="md:w-56"
                    value={operationFilter}
                    list={operationListId}
                    placeholder="например, ofapi_chats"
                    onChange={(event) => { setOperationFilter(event.target.value); setLedgerOffset(0); }}
                  />
                )}
              </Field>
              <datalist id={operationListId}>{operationOptions.map((operation) => <option key={operation} value={operation} />)}</datalist>
              <Checkbox className="pb-2 text-14" label="Показывать код ответа (HTTP)" checked={showHttp} onChange={setShowHttp} />
            </div>
          </Disclosure>
          {exportError && <Notice tone="warning" role="alert">Экспорт не удался, повторите.</Notice>}
          {exportTruncated && !exportError && <Notice tone="warning" role="alert">Экспорт обрезан до 50 000 строк: сузьте фильтры, чтобы выгрузить всё.</Notice>}
        </div>
        {ledgerQuery.isLoading ? (
          <TableSkeleton rows={8} columns={7} />
        ) : !ledger ? (
          <ErrorState compact onRetry={ledgerQuery.refetch}>Фильтры сохранены.</ErrorState>
        ) : ledger.rows.length === 0 ? (
          <EmptyState compact title="Ничего не найдено">Под текущие фильтры не попало ни одного движения кредитов.</EmptyState>
        ) : (
          <>
            <div className="ui-table-wrap">
              <table className="ui-table ui-table--dense hub-records ofc-ledger" aria-label="Журнал операций">
                <thead>
                  <tr>
                    <th scope="col" className="ofc-chevron"><span className="sr-only">Раскрыть</span></th>
                    <th scope="col">Время</th>
                    <th scope="col">Источник</th>
                    <th scope="col">Активность</th>
                    <th scope="col">Страница</th>
                    <th scope="col" className="ui-table__num">Кредиты</th>
                    <th scope="col" className="ui-table__num">Баланс после</th>
                    {showHttp && <th scope="col" className="ui-table__num">HTTP</th>}
                  </tr>
                </thead>
                <tbody>{ledger.rows.map((row) => <LedgerRow key={row.id} row={row} showHttp={showHttp} ofapi={ofapi} />)}</tbody>
              </table>
            </div>
            <div className="ui-card__foot">
              <Pagination offset={ledgerOffset} limit={ledgerLimit} total={ledger.total} onPageChange={(offset) => {
                setLedgerOffset(offset);
                ledgerRef.current?.scrollIntoView({ block: "start" });
              }} />
            </div>
          </>
        )}
      </section>

      <OfapiVendorReconcile ofapi={ofapi} />
      {howCounted}
    </div>
  );
}
