import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useNavigationType, useSearchParams } from "react-router";
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronRight, TrendingDown, TrendingUp } from "lucide-react";
import type { OverviewRevenueResponse } from "@agency_hub_core/contracts";
import { millsFromDollars, millsToNumber } from "@agency_hub_core/shared";
import { useAuthMe } from "@/api/auth";
import { useOverview, useOverviewRevenue } from "@/api/overview";
import { useOfapiStatus } from "@/api/waiting";
import { usePeriodStore, type PeriodOption } from "@agency_hub_core/ui/console/periodStore";
import { usePageFilter } from "@/components/layout/usePageFilter";
import { useScreenPeriod } from "@agency_hub_core/ui/console/useScreenPeriod";
import { MoneyDelta } from "@agency_hub_core/ui/console/Delta";
import { IncomeKinds, incomeKindRows } from "@/components/money/IncomeKinds";
import { RevenueDailyCard } from "@/components/money/RevenueDailyCard";
import { Disclosure } from "@agency_hub_core/ui/console/Disclosure";
import { Notice } from "@agency_hub_core/ui/console/Notice";
import { PageHeader } from "@/components/ui/PageHeader";
import { Initials } from "@/components/ui/Initials";
import { Segmented } from "@agency_hub_core/ui/console/Segmented";
import { Movers, PageSummary } from "./overview/IncomeSummary.js";
import { PlatformBadge } from "@agency_hub_core/ui/console/PlatformBadge";
import { NoAnswerPanel, StatusPanel } from "@agency_hub_core/ui/console/StatusPanel";
import { QueryNotice } from "@agency_hub_core/ui/console/QueryNotice";
import { Skeleton } from "@agency_hub_core/ui/console/Skeleton";
import { TableSkeleton } from "@agency_hub_core/ui/console/TableSkeleton";
import { formatMills } from "@agency_hub_core/look/format";
import { useScrollToAnchor } from "@/lib/useScrollToAnchor";
import { ruPlural } from "@agency_hub_core/look/plural";
import { buildPageRoute } from "@/lib/navigation";
import { overviewSearch, parseOverviewState, PERIOD_LABELS, type OverviewState, type PageSort } from "@/lib/overviewNavigation";
import { revenueWindowLabel } from "@/lib/revenueWindow";
import { OFAPI_FEED_NOTE, type OfapiStatus } from "@agency_hub_core/ui/console/statusWords";
import { groupRevenue, type PageRow } from "./overview/presentation.js";
import { FreeAudienceLink, PageKinds, PageSources, PaidSubscribersLink, agencyTransactionsLink, chartTransactionsLink, pageTransactionsLink, pageWindowOf } from "./overview/PageSources";
import { HomeStrip } from "./overview/HomeStrip";

// Contains only UI position, never API data or account information. Kept per
// exact URL so Back, reload, and another tab's period cannot overwrite it.
function positionKey(search: string) {
  return `hub-overview-position:${search}`;
}
function readPosition(search: string): { y: number; focus: string } | null {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(positionKey(search)) ?? "null");
    if (
      saved && typeof saved === "object" &&
      "y" in saved && typeof saved.y === "number" && Number.isFinite(saved.y) &&
      "focus" in saved && typeof saved.focus === "string"
    ) {
      // A fresh visit via a shared URL starts at its heading. Back within
      // this document, browser history and reload still recover the row.
      const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      if (navigation?.type === "navigate" && (!("visit" in saved) || saved.visit !== performance.timeOrigin)) return null;
      return { y: saved.y, focus: saved.focus };
    }
  } catch {
    /* Storage can be disabled; navigation still works. */
  }
  return null;
}

type Report = OverviewRevenueResponse;

/** Pages sort within each model. */
const NEXT_SORT: Record<PageSort, PageSort> = { source: "decline", decline: "growth", growth: "source" };

const SORT_TEXT: Record<PageSort, string> = { source: "без сортировки", decline: "сначала падение", growth: "сначала рост" };

function compareMode(period: PeriodOption): "none" | "yesterday" | "full" {
  return period === "all" ? "none" : period === "today" ? "yesterday" : "full";
}

const AGENCY_DAY_GOAL = { mills: millsToNumber(millsFromDollars(1_000)), label: "$1 000" };

/** Only the platforms of this model’s pages belong in its chart. */
function modelWindows(report: Report, modelSlug: string) {
  return report.platformWindows.filter((window) => report.pages.some((page) => page.modelSlug === modelSlug && page.platform === window.platform));
}

function priorOf(row: Report["pages"][number] | Report["models"][number]) {
  return row.previousNetEarningsMills == null ? null : {
    netEarningsMills: row.previousNetEarningsMills, deltaNetMills: row.deltaNetMills, deltaPct: row.deltaPct,
  };
}

function LoadingReport({ reconnecting }: { reconnecting: boolean }) {
  return (
    <div role="status" className="space-y-6">
      <div className="card agency-loading">
        <span className={reconnecting ? "block text-sm text-text-secondary" : "sr-only"}>
          {reconnecting ? "Восстанавливаем связь с Hub…" : "Загружаем доход…"}
        </span>
        {!reconnecting && <Skeleton width="10rem" className="h-5" />}
        <Skeleton width="14rem" className="h-8 mt-2 max-w-full" />
        <div className="trend-plot mt-5"><Skeleton width="100%" className="h-full" /></div>
      </div>
      <div className="card"><TableSkeleton rows={6} columns={6} /></div>
    </div>
  );
}

/** Definitions for income, audience and the inbox. */
function AboutData({ frozen }: { frozen: boolean }) {
  return (
    <Disclosure label="О данных">
      <p>
        Доход показан за вычетом комиссии площадок. В него входят операции, которые ждут подтверждения,
        возвраты и чарджбэки. Расходы агентства и выплаты команде здесь не учитываются.
      </p>
      <p>Hub складывает суммы с учётом долей цента. В таблице видны только целые центы, поэтому сумма строк может немного отличаться от итога.</p>
      <p>
        Hub пересчитывает доход по сохранённым операциям каждую минуту. Часть операций может поступить с задержкой.
        Сутки начинаются в полночь по Москве. В среднее за день входят только завершённые сутки.
      </p>
      <p>Прошлый период охватывает столько же дней перед выбранными датами. Нажмите на его даты над графиком, чтобы скрыть или вернуть линию сравнения.</p>
      <p>
        Платные — подписчики, оплатившие текущий период. Бесплатные — на Fansly фолловеры, на OnlyFans бесплатные и
        пробные подписки. От выбранного периода эти числа не зависят, аудитория разных страниц не складывается,
        поэтому в строках моделей её нет.
      </p>
      {frozen && <p>Число подписок OnlyFans — по 1 ноября: полный обход шёл через OnlyFans API.</p>}
      <p>
        В «Ждут вас» считаются решения владельца, срочные риски и блокировки. Остальные проверки,
        уведомления и задачи команды можно посмотреть в самом разделе. Период дохода на них не влияет.
      </p>
      <p>Прочерк значит, что значения нет.</p>
    </Disclosure>
  );
}

/** The sentence under the money; the dates are in the header. */
function Footnote({ report, ofapi }: { report: Report; ofapi: OfapiStatus }) {
  const feed = ofapi === "off" && report.pages.some((page) => page.platform === "onlyfans");
  return (
    <p className="home-footnote">
      Суммы включают ожидающие подтверждения операции и корректировки.{feed ? ` ${OFAPI_FEED_NOTE}.` : ""}
    </p>
  );
}

/** The second set of charts can focus on a model or page without changing the agency line. */
function ChartScope({ report, scope, valid, onChange }: { report: Report; scope: string; valid: boolean; onChange: (scope: string) => void }) {
  const models = [...report.models].sort((a, b) => b.netEarningsMills - a.netEarningsMills || a.modelSlug.localeCompare(b.modelSlug));
  const pages = report.pages.filter((page) => page.status !== "deleted").sort((a, b) => a.pageLabel.localeCompare(b.pageLabel));
  return (
    <select
      id="overview-chart-scope"
      className="select w-auto max-w-full sm:min-w-56"
      aria-label="Графики моделей и страниц"
      value={scope}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="agency">Все модели</option>
      {!valid && <option value={scope}>Выбор недоступен</option>}
      <optgroup label="Модели">
        {models.map((model) => <option key={model.modelSlug} value={`model:${model.modelSlug}`}>{model.modelName}</option>)}
      </optgroup>
      <optgroup label="Страницы">
        {pages.map((page) => <option key={page.pageId} value={`page:${page.pageLabel}`}>{page.pageLabel}</option>)}
      </optgroup>
    </select>
  );
}

/** Always first, independent of both page and model selection. */
function AgencyChart({ report, period, backTo, pageLabel, returnFocus }: {
  report: Report;
  period: PeriodOption;
  backTo: string;
  pageLabel: string | null;
  returnFocus: string;
}) {
  return (
    <div id="overview-chart" className="stack">
      <RevenueDailyCard
        scope="agency"
        primary
        movers={<Movers report={report} period={period} />}
        title="Доход агентства"
        period={period}
        windowAt={report.windowAt}
        windows={report.platformWindows}
        returnFocus={returnFocus}
        detailTo={chartTransactionsLink("all", backTo)}
        currentTo={agencyTransactionsLink(report, backTo)}
        previousTo={agencyTransactionsLink(report, backTo, true)}
        totalMills={report.netEarningsMills}
        comparison={report.comparison}
        goal={{ ...AGENCY_DAY_GOAL, label: "Цель", onAxis: true }}
        scopeNote={pageLabel ? "Все страницы" : undefined}
        shortcut={pageLabel ? (
          <a href="#income-details">Доход {pageLabel}<ArrowDown size={14} aria-hidden /></a>
        ) : period !== "today" && report.models.length > 0 ? (
          <a href="#model-charts">Графики моделей<ArrowDown size={14} aria-hidden /></a>
        ) : null}
      />
    </div>
  );
}

/** Under the agency's chart, each working model's own line, full width one under another: its trend at a glance (owner, 2026-11-26). */
function ModelCharts({ report, period, backTo, scope, onScope, returnFocus }: {
  returnFocus: string;
  report: Report;
  period: PeriodOption;
  backTo: string;
  scope: string;
  onScope: (scope: string) => void;
}) {
  if (period === "today") return null;
  const list = scope === "agency";
  const page = scope.startsWith("page:")
    ? report.pages.find((item) => item.pageLabel === scope.slice(5) && item.status !== "deleted") : undefined;
  const models = report.models
    .filter((model) => list
      ? model.status !== "retired" && (model.netEarningsMills !== 0 || Boolean(model.previousNetEarningsMills))
      : scope === `model:${model.modelSlug}`)
    .sort((a, b) => b.netEarningsMills - a.netEarningsMills || a.modelSlug.localeCompare(b.modelSlug));
  const charts = page ? [page] : models;
  if (list && !charts.length && !report.models.length) return null;
  return (
    <section className="stack model-view" id="model-charts" aria-labelledby="model-charts-title">
      <div className="model-chart-head">
        <h2 className="card-title" id="model-charts-title">Графики моделей и страниц</h2>
        <a className="hub-drill" href="#overview-chart">К доходу агентства <ArrowUp size={14} aria-hidden /></a>
        <ChartScope report={report} scope={scope} valid={list || charts.length > 0} onChange={onScope} />
      </div>
      {charts.length === 0 && <p className="home-footnote">{list ? "За этот период операций нет." : "Для этого выбора график недоступен."}</p>}
      {charts.map((row) => {
        const single = "pageLabel" in row ? row : row.pageCount === 1
          ? report.pages.find((item) => item.modelSlug === row.modelSlug) : undefined;
        const window = single && report.platformWindows.find((item) => item.platform === single.platform);
        const key = "pageLabel" in row ? `page:${row.pageLabel}` : `model:${row.modelSlug}`;
        return (
          <RevenueDailyCard
            key={key}
            scope={key}
            defer={list}
            title={"pageLabel" in row ? row.pageLabel : row.modelName}
            period={period}
            windowAt={report.windowAt}
            windows={window ? [window] : modelWindows(report, row.modelSlug)}
            totalMills={row.netEarningsMills}
            comparison={priorOf(row)}
            returnFocus={returnFocus}
            detailTo={single ? chartTransactionsLink(single, backTo) : undefined}
            currentTo={single && window ? pageTransactionsLink(single, window, backTo) : null}
            previousTo={single && window ? pageTransactionsLink(single, window, backTo, true) : null}
          />
        );
      })}
    </section>
  );
}

export function OverviewPage() {
  const [search, setSearch] = useSearchParams();
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const breakdown = search.get("breakdown") === "kinds" ? "kinds" : "pages";
  function toggleModel(slug: string, closed: boolean) {
    setFolded((current) => {
      const next = new Set(current);
      if (closed) next.delete(slug);
      else next.add(slug);
      return next;
    });
  }
  const location = useLocation();
  const navigationType = useNavigationType();
  const navigate = useNavigate();
  const storedPeriod = usePeriodStore((store) => store.period);
  const screenPeriod = useScreenPeriod();
  const period = screenPeriod.key as PeriodOption;
  const state: OverviewState = { ...parseOverviewState(search, storedPeriod), period };
  const filter = usePageFilter();
  const pageLabel = filter.page;
  const queryClient = useQueryClient();
  const user = useAuthMe();
  const catalog = useOverview();
  const revenue = useOverviewRevenue(period);
  const role = user.data?.user.role ?? "team_lead";
  const isOwner = role === "owner";
  const ofapi = useOfapiStatus(role);
  const report = revenue.data;
  const groups = report ? groupRevenue(report, catalog.data?.pages ?? [], period === "7d" || period === "30d" ? state.sort : "source") : [];
  const backTo = `${location.pathname}${location.search}`;
  const root = useRef<HTMLDivElement>(null);
  const lastFocus = useRef("");
  const restored = useRef<string | null>(null);
  // Back and the explicit return from operations resume a row. A new
  // visit through the sidebar always starts at the agency chart.
  const [entryKey] = useState(location.key);
  const entering = location.key === entryKey;
  const resume = navigationType === "POP" || (entering && location.state?.restoreOverview === true);
  const [entryFocus] = useState(() => resume ? readPosition(location.search)?.focus ?? "" : "");
  const returnFocus = entering ? entryFocus : "";
  const ready = Boolean(report);
  const anchor = location.hash.slice(1);
  const jump = ready && !returnFocus.startsWith("trend:") && ["overview-chart", "income-details", "model-charts"].includes(anchor);
  useScrollToAnchor(anchor, jump, location.key);
  const expanded = pageLabel === null && breakdown === "pages" ? report?.pages.find((page) => page.pageLabel === state.row) : undefined;
  const expandedPageId = expanded?.pageId;
  // Browser Back can revisit an expanded row after its model was folded.
  const isFolded = (slug: string) => slug !== expanded?.modelSlug && folded.has(slug);
  const refreshing = revenue.isFetching || catalog.isFetching;
  // A fresh windowAt requests the current lines. Those for the previous
  // period use fixed date keys, so refresh them explicitly as well.
  function refreshHome() {
    void revenue.refetch();
    void catalog.refetch();
    void queryClient.invalidateQueries({ queryKey: ["matters"] });
    void queryClient.invalidateQueries({
      queryKey: ["revenueChart"], predicate: ({ queryKey }) => queryKey[2] === "custom",
    });
  }
  const mode = compareMode(period);
  const columns = mode === "full" ? 6 : mode === "yesterday" ? 5 : 4;

  // The period goes into the address, so a link opens what its sender saw.
  useEffect(() => {
    if (search.get("period") === period) return;
    const next = new URLSearchParams(search);
    next.set("period", period);
    void navigate({ search: next.toString(), hash: location.hash }, { replace: true, state: location.state });
  }, [location.hash, location.state, navigate, period, search]);

  useLayoutEffect(() => {
    function save() {
      try {
        sessionStorage.setItem(positionKey(location.search), JSON.stringify({ visit: performance.timeOrigin, y: window.scrollY, focus: lastFocus.current }));
      } catch {
        /* Position persistence is optional. */
      }
    }
    window.addEventListener("pagehide", save);
    return () => {
      save();
      window.removeEventListener("pagehide", save);
    };
  }, [location.search]);

  useEffect(() => {
    if (!ready || jump || restored.current === location.key) return;
    restored.current = location.key;
    if (!resume && (!entering || !expandedPageId)) return;
    const saved = resume ? readPosition(location.search) : null;
    if (saved) {
      const restore = () => {
        window.scrollTo({ top: saved.y, behavior: "instant" });
        const focus = document.getElementById(saved.focus);
        if (focus && document.activeElement !== focus) {
          focus.focus({ preventScroll: true });
          if (saved.focus.startsWith("trend:")) focus.scrollIntoView({ block: "nearest", behavior: "instant" });
        }
      };
      // The report mounts before the chart and the kinds settle. Retry after
      // layout growth; a user's first interaction takes control and cancels it.
      restore();
      const observer = new ResizeObserver(restore);
      if (root.current) observer.observe(root.current);
      const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
      const stop = () => {
        window.clearTimeout(timer);
        observer.disconnect();
        for (const event of events) window.removeEventListener(event, stop);
      };
      const timer = window.setTimeout(stop, 4_000);
      for (const event of events) window.addEventListener(event, stop, { once: true, passive: true });
      return stop;
    } else if (expandedPageId != null) {
      const button = document.getElementById(`expand-${expandedPageId}`);
      button?.scrollIntoView({ block: "center", behavior: "instant" });
      button?.focus({ preventScroll: true });
    }
  }, [ready, jump, location.key, location.search, entering, resume, expandedPageId]);

  /** The screen's own parameters change; the page and the period of the address stay. */
  function update(patch: Partial<OverviewState>) {
    const next = overviewSearch({ ...state, ...patch });
    if (breakdown === "kinds") next.set("breakdown", breakdown);
    const page = search.get("page");
    if (page !== null) next.set("page", page);
    setSearch(next, { state: location.state });
  }

  const onePage = pageLabel !== null && report ? report.pages.find((page) => page.pageLabel === pageLabel) : undefined;
  const onePageRow: PageRow | undefined = onePage ? { ...onePage, catalog: catalog.data?.pages.find((page) => page.id === onePage.pageId) } : undefined;
  const headerWindows = report
    ? onePage?.platform ? report.platformWindows.filter((window) => window.platform === onePage.platform) : report.platformWindows
    : [];
  const frozen = ofapi === "off" && Boolean(report?.pages.some((page) => page.platform === "onlyfans"));

  function amount(page: PageRow, previous = false): ReactNode {
    const value = previous ? page.previousNetEarningsMills : page.netEarningsMills;
    if (value == null) return "—";
    const to = pageTransactionsLink(page, pageWindowOf(page, report?.platformWindows ?? []), backTo, previous);
    if (!to) return formatMills(value);
    return (
      <Link id={`${previous ? "previous" : "current"}-money-${page.pageId}`} className="money-link" to={to} title="Открыть операции за этот период">
        {formatMills(value)}
      </Link>
    );
  }

  let body: ReactNode;
  if (!report && revenue.isError) {
    body = <NoAnswerPanel retry={refreshHome} />;
  } else if (!report) {
    body = <LoadingReport reconnecting={revenue.failureCount > 0} />;
  } else if (report.pages.length === 0) {
    body = isOwner
      ? <StatusPanel title="Страниц пока нет" description="Добавьте страницу в «Модели и страницы»." action={<Link to="/settings/pages" className="btn btn-sm">Модели и страницы</Link>} />
      : <StatusPanel title="Вам ещё не назначили страницы" />;
  } else if (pageLabel !== null) {
    // A real zero is still a page with an audience, links and a history.
    const kinds = onePageRow && <PageKinds page={onePageRow} period={period} windowAt={report.windowAt}
      windows={report.platformWindows} backTo={backTo} total={period !== "today"} />;
    body = !onePageRow ? (
      <div id="income-details"><StatusPanel
        title={`На ${pageLabel} за ${PERIOD_LABELS[period].toLowerCase()} дохода нет`}
        action={<button type="button" className="btn btn-sm" onClick={() => filter.select(null)}>Показать все страницы</button>}
      /></div>
    ) : (
      <>
        <div className="overview-top" id="income-details">
          <RevenueDailyCard
            title={`Доход · ${onePageRow.pageLabel}`}
            todayBody={<div className="home-today-kinds">{kinds}</div>}
            scope={`page:${pageLabel}`}
            period={period}
            windowAt={report.windowAt}
            windows={headerWindows}
            totalMills={onePageRow.netEarningsMills}
            comparison={priorOf(onePageRow)}
            returnFocus={returnFocus}
            detailTo={chartTransactionsLink(onePageRow, backTo)}
            currentTo={pageTransactionsLink(onePageRow, pageWindowOf(onePageRow, report.platformWindows), backTo)}
            previousTo={pageTransactionsLink(onePageRow, pageWindowOf(onePageRow, report.platformWindows), backTo, true)}
            onShowWeek={() => screenPeriod.select("7d")}
          />
          <PageSummary page={onePageRow} backTo={backTo} period={period} ofapi={ofapi} />
        </div>
        {period !== "today" && (
          <section className="card" aria-labelledby="page-kinds-title">
            <div className="card-header">
              <h2 id="page-kinds-title" className="card-title">Виды дохода</h2>
              {pageTransactionsLink(onePageRow, pageWindowOf(onePageRow, report.platformWindows), backTo) && (
                <Link className="btn btn-sm" to={pageTransactionsLink(onePageRow, pageWindowOf(onePageRow, report.platformWindows), backTo)!}>Все операции за период</Link>
              )}
            </div>
            {kinds}
          </section>
        )}
        <div className="space-y-3">
          <Footnote report={{ ...report, pages: [onePage!] }} ofapi={ofapi} />
          <AboutData frozen={frozen && onePage?.platform === "onlyfans"} />
        </div>
      </>
    );
  } else {
    const kinds = incomeKindRows(mode === "full" ? report : { breakdown: report.breakdown });
    const total = (previous: boolean) => {
      const value = previous ? report.comparison?.netEarningsMills : report.netEarningsMills;
      if (value == null) return "—";
      const to = agencyTransactionsLink(report, backTo, previous);
      return to ? <Link id={previous ? "total-previous" : "total-current"} className="money-link" title="Открыть операции" to={to}>{formatMills(value)}</Link> : formatMills(value);
    };
    body = (
      <>
        {state.row && !report.pages.some((page) => page.pageLabel === state.row) && (
          <Notice role="status" action={<button type="button" className="btn btn-sm" onClick={() => update({ row: null })}>Закрыть</button>}>
            Страницы «{state.row}» нет среди ваших страниц.
          </Notice>
        )}
        <ModelCharts returnFocus={returnFocus} report={report} period={period} backTo={backTo} scope={state.chart} onScope={(chart) => update({ chart })} />
        <div className="space-y-3">
          <section className="card home-breakdown" id="income-details">
            <div className="card-header">
              <h2 className="card-title">{breakdown === "kinds" ? "Виды дохода" : "Модели и страницы"}</h2>
              <Segmented label="Разбивка дохода" value={breakdown}
                options={[{ value: "pages", label: "По страницам" }, { value: "kinds", label: "По видам" }]}
                onChange={(value) => {
                  const next = new URLSearchParams(search);
                  if (value === "kinds") next.set("breakdown", value);
                  else next.delete("breakdown");
                  setSearch(next, { state: location.state });
                }} />
            </div>
            {breakdown === "kinds" ? (
              <IncomeKinds
                rows={kinds}
                label="Доход агентства по видам"
                amountLink={(type, previous) => agencyTransactionsLink(report, backTo, previous, type)}
                compare={period === "7d" || period === "30d"}
                total={{
                  label: "Всего по агентству",
                  currentNetMills: report.netEarningsMills,
                  previousNetMills: report.comparison?.netEarningsMills ?? null,
                  deltaNetMills: report.comparison?.deltaNetMills ?? null,
                  deltaPct: report.comparison?.deltaPct ?? null,
                }}
              />
            ) : (
              <div className="table-wrap">
                <table className="data-table home-table hub-income" data-comparison={mode} aria-label={`Страницы агентства, доход за период ${PERIOD_LABELS[period]}`}>
                  <thead>
                    <tr>
                      <th scope="col">Страница</th>
                      <th scope="col" className="num">Доход</th>
                      {mode !== "none" && <th scope="col" className="num">{mode === "yesterday" ? "Вчера" : <><span className="home-long">Прошлый период</span><span className="home-short">Было</span></>}</th>}
                      {mode === "full" && (
                        <th
                          scope="col"
                          className={`num${state.sort !== "source" ? " is-sorted" : ""}`}
                          aria-sort={state.sort === "source" ? "none" : state.sort === "decline" ? "ascending" : "descending"}
                        >
                          <button
                            id="overview-sort"
                            type="button"
                            className="home-sort"
                            data-active={state.sort !== "source"}
                            title={`Порядок страниц внутри модели: ${SORT_TEXT[state.sort]}. Нажмите — ${SORT_TEXT[NEXT_SORT[state.sort]]}.`}
                            onClick={() => update({ sort: NEXT_SORT[state.sort] })}
                          >
                            Изменение
                            {state.sort === "source" ? <ArrowUpDown size={16} aria-hidden="true" />
                              : state.sort === "decline" ? <TrendingDown size={16} aria-hidden="true" />
                                : <TrendingUp size={16} aria-hidden="true" />}
                            <span className="sr-only">, {SORT_TEXT[state.sort]}</span>
                          </button>
                        </th>
                      )}
                      <th scope="col" className="num" title="Оплатили текущий период подписки">Платные</th>
                      <th scope="col" className="num" title="Fansly — фолловеры; OnlyFans — бесплатные и пробные подписки">Бесплатные</th>
                    </tr>
                  </thead>
                  <tbody>
                    {groups.map(({ model, pages }) => (
                      <Fragment key={model.modelSlug}>
                        {pages.length !== 1 && <tr className="row-group">
                          <td>
                            <button type="button" className="home-model" aria-expanded={!isFolded(model.modelSlug)}
                              onClick={() => {
                                toggleModel(model.modelSlug, isFolded(model.modelSlug));
                                if (pages.some((p) => p.pageLabel === state.row)) update({ row: null });
                              }}>
                              <ChevronRight size={15} aria-hidden />
                              <Initials name={model.modelName} />
                              <span>{model.modelName}{model.status === "retired" ? ", в архиве" : ""}</span>
                              <span className="hub-count" title={`${model.pageCount} ${ruPlural(model.pageCount, "страница", "страницы", "страниц")}`}>{model.pageCount}</span>
                            </button>
                          </td>
                          <td className="num">{formatMills(model.netEarningsMills)}</td>
                          {mode !== "none" && <td className="num">{model.previousNetEarningsMills == null ? "—" : formatMills(model.previousNetEarningsMills)}</td>}
                          {mode === "full" && <td className="num"><MoneyDelta mills={model.deltaNetMills ?? null} pct={model.deltaPct ?? null} bare /></td>}
                          <td colSpan={2} />
                        </tr>}
                        {(pages.length === 1 || !isFolded(model.modelSlug)) && pages.map((page) => {
                          const expanded = state.row === page.pageLabel;
                          const platform = page.platform ?? page.catalog?.platform;
                          return (
                            <Fragment key={page.pageId}>
                              <tr className={expanded ? "is-expanded" : undefined} data-solo={pages.length === 1} data-platform={platform}>
                                <td>
                                  <div className="home-page-cell">
                                    <button
                                      id={`expand-${page.pageId}`}
                                      type="button"
                                      className="home-expander"
                                      aria-label={`${expanded ? "Свернуть" : "Раскрыть"} виды дохода ${page.pageLabel}`}
                                      aria-expanded={expanded}
                                      aria-controls={expanded ? `sources-${page.pageId}` : undefined}
                                      onClick={() => update({ row: expanded ? null : page.pageLabel })}
                                    >
                                      <ChevronRight size={16} aria-hidden="true" />
                                    </button>
                                    {pages.length === 1 && <Initials name={model.modelName} />}
                                    <span className="home-name">
                                      {pages.length === 1 && <b>{model.modelName}{model.status === "retired" ? ", в архиве" : ""}</b>}
                                      <span className="home-account">
                                        {page.status === "deleted" ? (
                                          <>
                                            <span className="text-text-secondary">{page.pageLabel}</span>
                                            <span className="badge">Архив</span>
                                          </>
                                        ) : (
                                          <Link className="home-page-link" to={buildPageRoute(page.pageLabel, { period })} state={{ backTo }}>
                                            {page.pageLabel}
                                          </Link>
                                        )}
                                        {platform && <PlatformBadge platform={platform} />}
                                      </span>
                                    </span>
                                  </div>
                                </td>
                                <td className="num"><span className="home-amount">{amount(page)}</span></td>
                                {mode !== "none" && <td className="num muted">{amount(page, true)}</td>}
                                {mode === "full" && <td className="num"><MoneyDelta mills={page.deltaNetMills ?? null} pct={page.deltaPct ?? null} bare /></td>}
                                <td className="num"><PaidSubscribersLink page={page} backTo={backTo} ofapi={ofapi} /></td>
                                <td className="num"><FreeAudienceLink page={page} backTo={backTo} ofapi={ofapi} /></td>
                              </tr>
                              {expanded && (
                                <PageSources
                                  page={page}
                                  period={period}
                                  windowAt={report.windowAt}
                                  windows={report.platformWindows}
                                  backTo={backTo}
                                  isOwner={isOwner}
                                  ofapi={ofapi}
                                  columns={columns}
                                />
                              )}
                            </Fragment>
                          );
                        })}
                      </Fragment>
                    ))}
                    <tr className="row-total">
                      <td>Всего по агентству</td>
                      <td className="num">{total(false)}</td>
                      {mode !== "none" && <td className="num">{total(true)}</td>}
                      {mode === "full" && <td className="num"><MoneyDelta mills={report.comparison?.deltaNetMills ?? null} pct={report.comparison?.deltaPct ?? null} bare /></td>}
                      <td colSpan={2} />
                    </tr>
                  </tbody>
                </table>
              </div>
            )}
          </section>
          <Footnote report={report} ofapi={ofapi} />
          <AboutData frozen={frozen} />
        </div>
      </>
    );
  }

  return (
    <div ref={root} className="space-y-6 overview-body" onFocusCapture={(event) => { if (event.target.id) lastFocus.current = event.target.id; }}>
      <PageHeader
        window={report ? revenueWindowLabel({ windows: report.platformWindows, period }) : undefined}
        fresh={revenue.dataUpdatedAt ? {
          at: revenue.dataUpdatedAt,
          refreshing,
          onRefresh: refreshHome,
        } : undefined}
      />
      {isOwner && pageLabel === null && <HomeStrip />}
      {report && report.pages.length > 0 && <AgencyChart returnFocus={returnFocus} report={report} period={period} backTo={backTo} pageLabel={pageLabel} />}
      {catalog.isError && report && (
        <Notice tone="warning" role="status" action={<button type="button" className="btn btn-sm" onClick={() => void catalog.refetch()}>Повторить</button>}>
          {catalog.data ? "Не удалось обновить аудиторию. Показаны последние доступные значения." : "Данные об аудитории пока недоступны."}
        </Notice>
      )}
      {report && <QueryNotice error={revenue.isError} stale retry={revenue.refetch} at={revenue.dataUpdatedAt} />}
      <div className="stack">{body}</div>
    </div>
  );
}
