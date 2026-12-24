import { isHubBeta } from "@/lib/hubEdition";
import { useBetaLayout } from "@/lib/useBetaLayout";
import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import { X } from "lucide-react";
import { useAuthMe } from "@/api/queries";
import { downloadOfapiCreditsLedgerCsv, useAdminOfapiCreditsDaily, useAdminOfapiCreditsLedger, useAdminOfapiCreditsSummary } from "@/api/adminOfapiCredits";
import { useOfapiStatusQuery } from "@/api/waiting";
import { Pagination } from "@/components/shared/Pagination";
import { QueryNotice } from "@/components/shared/QueryNotice";
import { StackedBarChart } from "@/components/shared/StackedBarChart";
import { NoAnswerPanel, StatusPanel } from "@/components/shared/StatusPanel";
import { StatCardSkeleton, TableSkeleton } from "@/components/shared/TableSkeleton";
import { Disclosure } from "@/components/ui/Disclosure";
import { Notice } from "@/components/ui/Notice";
import { PageHeader } from "@/components/ui/PageHeader";
import { SectionIndex } from "@/components/ui/SectionIndex";
import { Segmented } from "@/components/ui/Segmented";
import { Stat, StatGrid } from "@/components/ui/StatGrid";
import { failureKindLabel } from "@/lib/failures";
import { formatBusinessDateShort, formatDateTime, formatDayRange, formatMills } from "@/lib/format";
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
  credits,
  creditsToUsd,
  creditsWord,
  daysWord,
  fmtCredits,
  humanDay,
  ledgerDateEndExclusive,
  ledgerDateStart,
  operationLabel,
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
  const defaultDays = isHubBeta && off ? 90 : CHART_DAYS;
  const rawDays = Number(search.get("days"));
  const breakdownDays: BreakdownDays = (BREAKDOWN_DAYS as readonly number[]).includes(rawDays) ? (rawDays as BreakdownDays) : defaultDays;

  const summaryQuery = useAdminOfapiCreditsSummary();
  const breakdownQuery = useAdminOfapiCreditsDaily(breakdownDays);
  // Classic keeps its fixed graph when the breakdown changes. The beta
  // has one period for both views and only needs the selected data.
  const fixedChart = !isHubBeta && breakdownDays !== CHART_DAYS;
  const fixedQuery = useAdminOfapiCreditsDaily(CHART_DAYS, fixedChart);
  const chartsQuery = fixedChart ? fixedQuery : breakdownQuery;
  const operationListId = useId();

  // The journal's filters live in the screen's state, as before: it promises no address.
  const [ledgerStart, setLedgerOffset] = useState(0);
  const compact = useBetaLayout("(max-width: 767px)");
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
  const charts = chartsQuery.data;
  const ledger = ledgerQuery.data;
  const pageOptions = ledger?.pageOptions ?? (breakdown?.byPage ?? []).map((row) => ({ pageId: row.pageId, pageLabel: row.pageLabel }));

  // No projected zeroes after the last known reading of a disconnected provider.
  const history = useMemo(() => {
    const days = charts?.days ?? [];
    if (!isHubBeta || !off || !charts) return days;
    const through = [
      ...charts.balance.map((row) => row.at.slice(0, 10)),
      ...charts.refills.map((row) => row.at.slice(0, 10)),
      ...days.filter((row) => Object.values(row.bySource).some((amount) => amount !== 0)).map((row) => row.day),
    ].sort().at(-1);
    return through ? days.filter((row) => row.day <= through) : [];
  }, [charts, off]);
  const chartDays = history.map((day) => day.day);
  const chartWindow = isHubBeta
    ? chartDays.length ? formatDayRange(chartDays[0]!, chartDays.at(-1)!) : ""
    : `Последние ${CHART_DAYS} дней${off ? ", по 1 ноября" : ""}`;
  const balanceByDay = useMemo(() => new Map((charts?.balance ?? []).map((point) => [point.at.slice(0, 10), point.value])), [charts]);
  // Balance residuals can be tiny and frequent; they are not payment receipts.
  const refillsByDay = useMemo(() => {
    const byDay = new Map<string, { day: string; credits: number; count: number }>();
    for (const refill of charts?.refills ?? []) {
      const day = refill.at.slice(0, 10);
      const bucket = byDay.get(day) ?? { day, credits: 0, count: 0 };
      bucket.credits += Math.abs(refill.credits);
      bucket.count += 1;
      byDay.set(day, bucket);
    }
    return [...byDay.values()];
  }, [charts]);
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
    if (isHubBeta) {
      setSourceFilter("");
      setFromFilter(breakdown?.days[0]?.day ?? "");
      setToFilter(breakdown?.days.at(-1)?.day ?? "");
    }
    if (isHubBeta || operation) setOperationFilter(operation);
    if (isHubBeta || pageId) setPageFilter(pageId);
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
  const filterField = (label: string, control: ReactNode, hint?: string) => (
    <label className="tx-field">
      <span className="field-label">{label}</span>
      {control}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );

  const offNotice = off && (
    <Notice
      tone="off"
      action={<Link className="btn btn-sm" to="/system/onlyfans-api">Состояние</Link>}
      detail={<Link className="link" to="/system/onlyfans-api#collection">Правила сбора</Link>}
    >
      <b>OnlyFans API выключен с 1 ноября.</b> Баланс и траты ниже — по 1 ноября.
    </Notice>
  );
  // No answer about the key: the forecast below is not a claim that the API is on.
  const unknownNote = ofapi === "unknown" && !ofapiLoading && (
    <p className="ofc-note">
      Не удалось проверить, включён ли OnlyFans API.{" "}
      <button type="button" className="link" onClick={refetchOfapi}>Повторить</button>
    </p>
  );
  const periodControl = (
    <Segmented<`${BreakdownDays}`>
      label={isHubBeta ? "Период графиков и разбивки" : "Период"}
      value={`${breakdownDays}`}
      onChange={(value) => setBreakdownDays(Number(value) as BreakdownDays)}
      options={BREAKDOWN_DAYS.map((days) => ({ value: `${days}` as const, label: `${days} ${daysWord(days)}` }))}
    />
  );
  const header = (
    <PageHeader
      actions={isHubBeta && periodControl}
      window={isHubBeta && "Графики и разбивка по дням UTC"}
      fresh={summaryQuery.dataUpdatedAt ? {
        at: summaryQuery.dataUpdatedAt, frozen: off,
        refreshing: summaryQuery.isFetching || chartsQuery.isFetching || breakdownQuery.isFetching || ledgerQuery.isFetching,
        onRefresh: () => void Promise.all([
          summaryQuery.refetch(), breakdownQuery.refetch(), ledgerQuery.refetch(),
          ...(fixedChart ? [fixedQuery.refetch()] : []),
        ]),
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
        {offNotice}
        {unknownNote}
        {summaryQuery.isError ? <NoAnswerPanel retry={summaryQuery.refetch} /> : <StatCardSkeleton count={3} />}
        {howCounted}
      </div>
    );
  }

  const forecast = summary.forecast;
  const burn = summary.recentBurn;
  // The alarm only while the key works; switched off, there is nothing to raise.
  const showAlarm = on && (summary.floor.blocked || summary.incidents.length > 0 || (burn?.alerting ?? false));
  const runwayTone = !on || forecast.daysLeft === null ? "" : forecast.daysLeft < 3 ? "ofc-danger" : forecast.daysLeft < 7 ? "ai-warn" : "";
  const refill = forecast.refillRecommendation ?? null;
  const recorded = forecast.basis === "recorded_activity";
  const residual = forecast.unverifiedResidual;
  const todaySources = SOURCE_SERIES.map((series) => ({ ...series, value: summary.today.bySource[series.key] })).filter((series) => series.value !== 0);
  const pendingToday = summary.accrual.pendingToday ?? null;
  // One limit, on every spend; the per-stream ones are a dead branch (audit costs §3.1).
  const limited = summary.budgets.filter((budget) => budget.dailyCeiling > 0);
  const budgets = limited.some((budget) => budget.stream === "all") ? limited.filter((budget) => budget.stream === "all") : limited.slice(0, 1);

  return (
    <div className={isHubBeta ? "stack ofc-costs" : "space-y-6"}>
      {header}
      {!isHubBeta && offNotice}
      {unknownNote}
      <QueryNotice error={summaryQuery.isError} stale retry={summaryQuery.refetch} at={summaryQuery.dataUpdatedAt} />
      {showAlarm && (
        <Notice tone="danger" role="alert"
          action={isHubBeta && summary.incidents.length > 0 && (
            <Link className="btn btn-sm" to={`/system/failures?page=all${summary.incidents.length === 1 ? "&kind=" + encodeURIComponent(summary.incidents[0]!.kind) : ""}`}>
              {summary.incidents.length === 1 ? "К сбою" : "Все сбои"}
            </Link>
          )}
          detail={!isHubBeta && summary.incidents.length > 0 ? <Link className="link" to="/system/failures">Все сбои</Link> : undefined}>
          {summary.floor.blocked && <p>Траты остановлены: баланс ниже порога автостопа ({credits(summary.floor.value)}). Пополните баланс, чтобы сбор продолжился.</p>}
          {burn?.alerting && (
            <p>
              Журнал показывает расход или разницу баланса: {credits(burn.total)} за последние {burn.windowMinutes} мин (порог тревоги — {credits(burn.threshold)} в час).
              {burn.topOperations.length + burn.topPages.length > 0 &&
                ` Больше всего тратят: ${[...burn.topOperations.map((op) => `${op.operation ? operationLabel(op.operation) : "без привязки"} (${fmtCredits(op.credits)})`), ...burn.topPages.map((page) => `${page.pageLabel} (${fmtCredits(page.credits)})`)].join(", ")}.`}
            </p>
          )}
          {summary.incidents.map((incident) => isHubBeta ? (
            <div className="ofc-incident" key={`${incident.kind}-${incident.openedAt}`}>
              <strong>{failureKindLabel(incident.kind)}</strong>
              <span> · с {formatDateTime(incident.openedAt, { yearUnlessCurrent: true })} МСК</span>
              {incident.kind === "ofapi_platform_notice" && <p>Проверьте сообщение площадки и срок ответа.</p>}
              {incident.errorSummary && (
                <details className="hub-evidence">
                  <summary>{incident.kind === "ofapi_platform_notice" ? "Сообщение OnlyFans" : "Подробности сбоя"}</summary>
                  <p>{incident.errorSummary}</p>
                </details>
              )}
            </div>
          ) : (
            <p key={`${incident.kind}-${incident.openedAt}`}>
              {failureKindLabel(incident.kind)}, открыт с {formatDateTime(incident.openedAt)}.{incident.errorSummary ? ` ${incident.errorSummary}.` : ""}
            </p>
          ))}
        </Notice>
      )}

      {isHubBeta && <SectionIndex label="К разделу расходов" items={[
        { id: "ofc-balance", label: "Сводка" },
        ...(charts && !(chartsEmpty && off) ? [{ id: "ofc-balance-title", label: "Графики" }] : []),
        { id: "ofc-where-title", label: "Расход кредитов" },
        { id: "ofc-ledger-title", label: "Журнал операций" },
      ]} />}
      <section id={isHubBeta ? "ofc-balance" : undefined} className="space-y-3">
        {isHubBeta && off ? (
          <div className="card ofc-archive">
            <div>
              <p className="stat-label">Последний баланс</p>
              <p className="stat-value">{summary.balance.value !== null ? credits(summary.balance.value) : "Нет данных"}</p>
              <p className="stat-meta">
                {summary.balance.value !== null && priceKnown && `≈ ${usd(summary.balance.value)}`}
                {summary.balance.observedAt && ` · ${formatDateTime(summary.balance.observedAt, { yearUnlessCurrent: true })}`}
              </p>
            </div>
            <div>
              <h2 className="card-title">OnlyFans API выключен с 1 ноября</h2>
              <p className="card-description">Показана история операций. Прогноз расхода приостановлен.</p>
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
            {off ? (
              <Stat label="Хватит на" value="—" meta="API выключен, кредиты не тратятся" />
            ) : (
              <Stat
                label={recorded ? "Прогноз по операциям" : "Хватит на"}
                value={forecast.daysLeft !== null ? <span className={runwayTone}>≈ {fmtCredits(forecast.daysLeft)} <span className="ofc-unit">{daysWord(forecast.daysLeft)}</span></span> : "—"}
                meta={forecast.daysLeft !== null
                  ? <>{forecast.runOutDate && <span className="block">закончатся ≈ {humanDay(forecast.runOutDate)}</span>}≈ {credits(Math.round(forecast.avgDailySpend7d))} в день{priceKnown ? ` (≈ ${usd(Math.round(forecast.avgDailySpend7d))})` : ""}, среднее за 7 дней</>
                  : forecast.avgDailySpend7d <= 0 ? "за последние 7 дней нет учтённых трат для прогноза" : "ждём показание баланса"}
              />
            )}
            {off ? (
              <Stat label="Пополнение" value="—" meta="Не нужно, пока API выключен" />
            ) : refill ? (
              refill.credits > 0 ? (
                <Stat
                  label="Пополнение"
                  value={<span className={on ? "ai-warn" : undefined}>+{fmtCredits(refill.credits)} <span className="ofc-unit">{creditsWord(refill.credits)}</span></span>}
                  meta={`чтобы хватило на ${refill.targetDays} ${daysWord(refill.targetDays)}${priceKnown ? `, ≈ ${usd(refill.credits)}` : ""}`}
                />
              ) : (
                <Stat
                  label="Пополнение"
                  value={<span className={on ? "ofc-good" : undefined}>{residual && residual.credits > 0 ? "Уточнить расход" : "Не нужно"}</span>}
                  meta={`по учтённым операциям баланса хватит больше чем на ${refill.targetDays} ${daysWord(refill.targetDays)}`}
                />
              )
            ) : (
              <Stat label="Пополнение" value="—" meta="появится после нескольких дней истории трат" />
            )}
          </StatGrid>
        )}
        {recorded && !off && <p className="ofc-note">Прогноз учитывает запросы приложения, их корректировки и оценку событий. Необъяснённая разница баланса в прогноз не включена.</p>}
        {residual && residual.credits > 0 && (
          <Notice tone={off ? "off" : "warning"} role="status" detail={off ? undefined : "Фактический расход может быть выше прогноза; требуется проверка этой разницы."}>
            По сверке за {formatDateTime(residual.from)} – {formatDateTime(residual.to)}: ещё {credits(residual.credits)} уменьшения баланса без подтверждённого источника.
          </Notice>
        )}
        {(!isHubBeta || !off || Boolean(forecast.monthToDateSpend || forecast.monthUnverifiedResidualCredits)) &&
          (forecast.monthToDateSpend !== undefined || forecast.monthEndProjection !== undefined) && (
          <p className="ofc-note">
            {forecast.monthToDateSpend !== undefined && <>{recorded ? "По операциям за месяц: " : "Потрачено за месяц: "}{credits(forecast.monthToDateSpend)}{priceKnown ? ` (≈ ${usd(forecast.monthToDateSpend)})` : ""}</>}
            {forecast.monthUnverifiedResidualCredits !== undefined && forecast.monthUnverifiedResidualCredits !== 0 && <>, разница баланса за месяц: {credits(forecast.monthUnverifiedResidualCredits)}</>}
            {!off && forecast.monthEndProjection !== undefined && <>{forecast.monthToDateSpend !== undefined ? ", " : ""}к концу месяца выйдет ≈ {credits(forecast.monthEndProjection)}{priceKnown ? ` (≈ ${usd(forecast.monthEndProjection)})` : ""}</>}
            .
          </p>
        )}
      </section>

      {(!isHubBeta || !off || summary.today.total !== 0 || !!pendingToday?.eventCount) && (
        <section className="card ofc-budget" aria-label="Учтено сегодня и дневной лимит">
          <div className="card-body ofc-today">
            <div>
              <p className="stat-label">Учтено сегодня, {humanDay(summary.today.day)}</p>
              <p className="ofc-today-value">
                {credits(summary.today.total)}
                {priceKnown && <span className="ofc-unit"> ≈ {usd(summary.today.total)}</span>}
              </p>
              {todaySources.length > 0 ? (
                <p className="ofc-sources">
                  {todaySources.map((series) => (
                    <span key={series.key}><span className="ofc-dot" style={{ backgroundColor: series.color }} aria-hidden="true" />{series.label} {fmtCredits(series.value)}</span>
                  ))}
                </p>
              ) : <p className="ofc-note">Сегодня пока ничего не потрачено.</p>}
              {pendingToday && pendingToday.eventCount > 0 && (
                <p className="ofc-note">
                  {isHubBeta ? (
                    <>За {fmtCredits(pendingToday.eventCount)} событий ожидается ещё ≈ {credits(pendingToday.estimatedCredits)}. Оценка появится в журнале после завершения дня.</>
                  ) : (
                    <>Ещё ≈ {credits(pendingToday.estimatedCredits)} за {fmtCredits(pendingToday.eventCount)} событий ещё не проведены: оценка добавится в журнал после завершения дня.</>
                  )}
                </p>
              )}
            </div>
            <div>
              <p className="stat-label">Дневной лимит кредитов</p>
              <div className="mt-2 space-y-3">
                {budgets.length > 0
                  ? budgets.map((budget) => <BudgetMeter key={budget.stream} spentToday={budget.spentToday} dailyCeiling={budget.dailyCeiling} state={budget.state} retryAt={budget.retryAt} ofapi={ofapi} />)
                  : <p className="ofc-note">Дневной лимит не задан.</p>}
              </div>
            </div>
          </div>
          <div className="card-footer justify-start">
            {summary.floor.value > 0
              ? `Порог автостопа: ${credits(summary.floor.value)}. Если баланс упадёт ниже, траты сами остановятся.`
              : "Автостоп по остатку не задан. Остальные ограничения расхода продолжают действовать."}
          </div>
        </section>
      )}

      {chartsQuery.isLoading ? (
        <div className="ofc-charts"><div className="card"><TableSkeleton rows={5} columns={2} /></div><div className="card"><TableSkeleton rows={5} columns={2} /></div></div>
      ) : !charts ? (
        isHubBeta ? null : <NoAnswerPanel retry={chartsQuery.refetch} />
      ) : chartsEmpty && off ? (
        isHubBeta ? null : (
          <StatusPanel title={`За последние ${CHART_DAYS} дней движений нет: OnlyFans API выключен с 1 ноября`} />
        )
      ) : (
        <div className="ofc-charts">
          <BalanceChart days={chartDays} balanceByDay={balanceByDay} refills={refillsByDay} usd={priceKnown ? usd : undefined} window={chartWindow} />
          <StackedBarChart
            title="Движение кредитов по дням"
            data={dailyBars}
            xKey="day"
            series={[...activeSeries]}
            xTickFormatter={formatBusinessDateShort}
            valueFormatter={fmtCredits}
            tooltipValueFormatter={(value) => (priceKnown ? `${credits(value)} · ${usd(value)}` : credits(value))}
            yAxisWidth={56}
            height={260}
            headerExtra={<span className="text-sm text-text-secondary">{chartWindow}</span>}
          />
        </div>
      )}

      <section className="card" aria-labelledby="ofc-where-title">
        <div className="card-header">
          <div className="min-w-0">
            <h2 id="ofc-where-title" className="card-title">{on ? "Куда уходят кредиты" : "Куда уходили кредиты"}</h2>
            <p className="card-description">{isHubBeta
              ? "Выберите вид запроса или страницу, чтобы увидеть операции за этот период."
              : "По видам запросов и по страницам. Нажмите строку, чтобы открыть её в журнале."}</p>
          </div>
          {!isHubBeta && periodControl}
        </div>
        {breakdownQuery.isLoading ? (
          <TableSkeleton rows={6} columns={5} />
        ) : !breakdown ? (
          <div className="card-body"><NoAnswerPanel retry={breakdownQuery.refetch} /></div>
        ) : (
          <>
            {breakdown.byOperation.length === 0 && (isHubBeta ? breakdown.byPage.every((row) => row.credits === 0) : breakdown.byPage.length === 0) && off ? (
              <div className="card-body">
                <div className="empty">
                  <p className="empty-title">{isHubBeta ? "За выбранный период расходов нет" : "За эти дни трат нет: OnlyFans API выключен с 1 ноября"}</p>
                  {breakdownDays !== 90 && <div className="empty-actions"><button type="button" className="btn btn-sm" onClick={() => setBreakdownDays(90)}>Показать 90 дней</button></div>}
                </div>
              </div>
            ) : (
              <>
                <div className="table-wrap">
                  <table className="data-table hub-records ofc-operations" aria-label="Траты по видам запросов">
                    <thead>
                      <tr>
                        <th scope="col">Активность</th>
                        <th scope="col" className="num">Запросы</th>
                        <th scope="col" className="num">Кредиты</th>
                        {priceKnown && <th scope="col" className="num" title="Оценка в $ по заданной цене кредита">Стоимость</th>}
                        <th scope="col" className="num">Доля</th>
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
                            <td data-field="Запросы" className="num muted">{fmtCredits(row.requests)}</td>
                            <td data-field="Кредиты" className="num">{fmtCredits(row.credits)}</td>
                            {priceKnown && <td data-field="Стоимость" className="num muted">{usd(row.credits)}</td>}
                            <td data-field="Доля" className="num muted">
                              {share === null ? "—" : (
                                <span className="inline-flex items-center justify-end gap-2">
                                  <span aria-hidden="true" className="ofc-share"><span style={{ width: `${share}%` }} /></span>
                                  {share} %
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                      {breakdown.byOperation.length === 0 && <tr><td colSpan={priceKnown ? 5 : 4} className="muted">За эти дни трат через приложение нет</td></tr>}
                    </tbody>
                  </table>
                </div>
                <div className="table-wrap ofc-second">
                  <table className="data-table hub-records" aria-label="Траты по страницам">
                    <thead>
                      <tr>
                        <th scope="col">Страница</th>
                        <th scope="col" className="num">Кредиты</th>
                        {priceKnown && <th scope="col" className="num">Стоимость</th>}
                        <th scope="col" className="num" title="Доход страницы за период">Доход</th>
                        {priceKnown && <th scope="col" className="num" title="Весь доход страницы ÷ оценка стоимости кредитов. Не доказывает влияние запросов на доход.">Доход / стоимость</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {breakdown.byPage.map((row) => {
                        const roi = row.revenueMills == null ? null : computeRoi(row.revenueMills, row.credits, microUsdPerCredit);
                        return (
                          <tr key={row.pageId}>
                            <td><button type="button" className="money-link text-left" title={`Показать в журнале: ${row.pageLabel}`} onClick={() => drillByPage(row.pageId)}>{row.pageLabel}</button></td>
                            <td data-field="Кредиты" className="num">{fmtCredits(row.credits)}</td>
                            {priceKnown && <td data-field="Стоимость" className="num muted">{usd(row.credits)}</td>}
                            <td data-field="Доход" className="num muted">{row.revenueMills == null ? "Нет данных" : formatMills(row.revenueMills)}</td>
                            {priceKnown && <td data-field="Доход / стоимость" className="num">{roi === null ? "—" : `${roi.toFixed(1).replace(".", ",")}×`}</td>}
                          </tr>
                        );
                      })}
                      {breakdown.byPage.length === 0 && <tr><td colSpan={priceKnown ? 5 : 3} className="muted">За эти дни трат с привязкой к страницам нет</td></tr>}
                    </tbody>
                  </table>
                </div>
              </>
            )}
            {!priceKnown && (
              <div className="card-footer justify-start">
                <span>
                  Цена кредита не задана: её задают при настройке сервера, чтобы видеть стоимость в $.{" "}
                  <Link className="link" to="/system/dev#config-ofapiCreditMicroUsdPrice">Текущее значение</Link>
                </span>
              </div>
            )}
          </>
        )}
      </section>

      <section ref={ledgerRef} className="card scroll-mt-20" aria-labelledby="ofc-ledger-title">
        <div className="card-header">
          <div className="min-w-0">
            <h2 id="ofc-ledger-title" className="card-title">Журнал операций</h2>
            <p className="card-description">Каждое движение кредитов.</p>
          </div>
          <button type="button" className="btn btn-sm" onClick={() => void handleExport()} disabled={exporting || (ledger?.total ?? 0) === 0} title="Все строки по текущим фильтрам, не больше 50 000">
            {exporting ? "Скачиваем…" : "Скачать CSV"}
          </button>
        </div>
        <div className="card-body space-y-3 pb-4">
          <div className="tx-filters">
            {filterField("Источник", (
              <select className="select" value={sourceFilter} onChange={(event) => { setSourceFilter(event.target.value); setLedgerOffset(0); }}>
                {SOURCE_FILTER_OPTIONS.map((option) => <option key={option.value} value={option.value}>{compact && !option.value ? "Все" : option.label}</option>)}
              </select>
            ))}
            {filterField("Страница", (
              <select className="select" value={pageFilter} onChange={(event) => { setPageFilter(event.target.value); setLedgerOffset(0); }}>
                <option value="">{compact ? "Все" : "Все страницы"}</option>
                {pageOptions.map((row) => <option key={row.pageId} value={String(row.pageId)}>{row.pageLabel}</option>)}
              </select>
            ))}
            {filterField("С", <input type="date" className="input w-auto" value={fromFilter} onChange={(event) => { setFromFilter(event.target.value); setLedgerOffset(0); }} />)}
            {filterField("По", <input type="date" className="input w-auto" value={toFilter} onChange={(event) => { setToFilter(event.target.value); setLedgerOffset(0); }} />)}
            {hasActiveFilters && <button type="button" className="btn btn-ghost btn-sm mb-1" onClick={clearFilters}>Сбросить фильтры</button>}
          </div>
          <p className="ofc-note">Сутки по UTC, с 03:00 по Москве; «По» включительно.</p>
          {operationFilter.trim() && (
            <p className="ofc-note">
              <span className="chip chip-on">
                Активность: {operationLabel(operationFilter.trim())}
                <button type="button" className="chip-clear" aria-label="Убрать фильтр по активности" onClick={() => { setOperationFilter(""); setLedgerOffset(0); }}>
                  <X size={14} aria-hidden="true" />
                </button>
              </span>
            </p>
          )}
          <Disclosure label="Подробнее">
            <div className="tx-filters">
              {filterField("Код операции", (
                <input className="input w-56" value={operationFilter} list={operationListId} placeholder="например, ofapi_chats" onChange={(event) => { setOperationFilter(event.target.value); setLedgerOffset(0); }} />
              ))}
              <datalist id={operationListId}>{operationOptions.map((operation) => <option key={operation} value={operation} />)}</datalist>
              <label className="inline-flex items-center gap-2 pb-2">
                <input type="checkbox" checked={showHttp} onChange={(event) => setShowHttp(event.target.checked)} />
                Показывать код ответа (HTTP)
              </label>
            </div>
          </Disclosure>
          {exportError && <Notice tone="warning" role="alert">Экспорт не удался, повторите.</Notice>}
          {exportTruncated && !exportError && <Notice tone="warning" role="alert">Экспорт обрезан до 50 000 строк: сузьте фильтры, чтобы выгрузить всё.</Notice>}
        </div>
        {ledgerQuery.isLoading ? (
          <TableSkeleton rows={8} columns={7} />
        ) : !ledger ? (
          <div className="card-body">
            <StatusPanel
              title="Hub не ответил"
              description="Фильтры сохранены."
              action={<button type="button" className="btn btn-sm" onClick={() => void ledgerQuery.refetch()}>Повторить</button>}
            />
          </div>
        ) : ledger.rows.length === 0 ? (
          <div className="card-body"><StatusPanel title="Ничего не найдено" description="Под текущие фильтры не попало ни одного движения кредитов." /></div>
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table hub-records data-table-dense ofc-ledger" aria-label="Журнал операций">
                <thead>
                  <tr>
                    <th scope="col" className="ofc-chevron"><span className="sr-only">Раскрыть</span></th>
                    <th scope="col">Время</th>
                    <th scope="col">Источник</th>
                    <th scope="col">Активность</th>
                    <th scope="col">Страница</th>
                    <th scope="col" className="num">Кредиты</th>
                    <th scope="col" className="num">Баланс после</th>
                    {showHttp && <th scope="col" className="num">HTTP</th>}
                  </tr>
                </thead>
                <tbody>{ledger.rows.map((row) => <LedgerRow key={row.id} row={row} showHttp={showHttp} ofapi={ofapi} />)}</tbody>
              </table>
            </div>
            <Pagination
              offset={ledgerOffset}
              limit={ledgerLimit}
              total={ledger.total}
              onPageChange={(offset) => {
                setLedgerOffset(offset);
                if (isHubBeta) ledgerRef.current?.scrollIntoView({ block: "start" });
              }}
              emptyLabel="0 записей"
              formatRange={(start, end, total) => `${start}–${end} из ${fmtCredits(total)}`}
            />
          </>
        )}
      </section>

      <OfapiVendorReconcile ofapi={ofapi} />
      {howCounted}
    </div>
  );
}
