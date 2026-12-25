import { useRef, useState } from "react";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { Link, useLocation, useSearchParams } from "react-router";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { CrossPageTransactionItem, CrossPageTransactionListQuery } from "@agency_hub_core/contracts";
import { BUSINESS_TIME_ZONE, isValidBusinessDateString, reportableTransactionTypes, startOfBusinessDay, toBusinessDate } from "@agency_hub_core/shared";
import { useAuthMe } from "@/api/auth";
import { useRevenueTransactions } from "@/api/transactions";
import { useOfapiStatus } from "@/api/waiting";
import { useDashboardShell } from "@/components/layout/DashboardShellContext";
import { usePageFilter } from "@/components/layout/usePageFilter";
import { useScreenPeriod } from "@agency_hub_core/ui/console/useScreenPeriod";
import { Disclosure } from "@agency_hub_core/ui/console/Disclosure";
import { PageHeader } from "@/components/ui/PageHeader";
import { Segmented } from "@agency_hub_core/ui/console/Segmented";
import { Initials } from "@/components/ui/Initials";
import { ModalShell } from "@/components/shared/ModalShell";
import { StatusBadge } from "@agency_hub_core/ui/console/StatusBadge";
import { Pagination } from "@agency_hub_core/ui/console/Pagination";
import { ChainMoney } from "@/components/shared/ChainMoney";
import { QueryNotice } from "@agency_hub_core/ui/console/QueryNotice";
import { NoAnswerPanel, StatusPanel } from "@agency_hub_core/ui/console/StatusPanel";
import { SkeletonRows } from "@agency_hub_core/ui/console/TableSkeleton";
import { formatCount, formatDateTime, formatMills, formatWindowRange } from "@agency_hub_core/look/format";
import { buildFanProfileNavigation, buildPageRoute } from "@/lib/navigation";
import { safeBackTo } from "@/lib/overviewNavigation";
import { PERIOD_LABELS } from "@agency_hub_core/ui/console/period";
import { SOURCE_LABELS } from "@agency_hub_core/ui/console/revenueDisplay";
import { OFAPI_FEED_NOTE, TRANSACTION_STATUS } from "@agency_hub_core/ui/console/statusWords";
import { inclusiveTransactionWindow, matchesTransactionScope, parseTransactionUrl } from "@/lib/transactionNavigation";
import { usePeriodStore, type PeriodOption } from "@agency_hub_core/ui/console/periodStore";

type Query = CrossPageTransactionListQuery;
type PeriodChoice = PeriodOption | "custom";

const PERIODS: readonly PeriodOption[] = ["today", "7d", "30d", "all"];
const STATES = ["posted", "pending", "unknown"] as const;
const STATE_WORD: Record<(typeof STATES)[number], string> = { posted: "Проведена", pending: "Ожидает", unknown: "Неизвестно" };

const UTC_TIME = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });
const isBusinessMidnight = (iso: string) => startOfBusinessDay(new Date(iso), BUSINESS_TIME_ZONE).getTime() === Date.parse(iso);

/** The window in words: whole Moscow days as dates, anything else as its two instants in Moscow. */
function windowWords(query: Query): string {
  if (!query.from || !query.to) return "вся сохранённая история";
  if (isBusinessMidnight(query.from) && isBusinessMidnight(query.to)) return formatWindowRange(query.from, query.to);
  return `с ${formatDateTime(query.from)} до ${formatDateTime(query.to)}`;
}

function DateRangeDialog({ query, onApply, onClose }: {
  query: Query | undefined;
  onApply: (window: { from: string; to: string }) => void;
  onClose: () => void;
}) {
  const today = toBusinessDate(new Date());
  const [from, setFrom] = useState(query?.from ? toBusinessDate(new Date(query.from)) : today);
  const [to, setTo] = useState(query?.to ? toBusinessDate(new Date(Date.parse(query.to) - 1)) : today);
  const invalid = !isValidBusinessDateString(from) || !isValidBusinessDateString(to) || from > to || to > today;
  return (
    <ModalShell title="Период операций" onClose={onClose} size="confirm">
      <form onSubmit={(event) => {
        event.preventDefault();
        if (!invalid) onApply(inclusiveTransactionWindow(from, to));
      }}>
        <div className="tx-range">
          <label><span className="field-label">С</span>
            <input className="input" type="date" required max={today} value={from} onChange={(event) => setFrom(event.target.value)} />
          </label>
          <label><span className="field-label">По</span>
            <input className="input" type="date" required max={today} min={from} value={to} onChange={(event) => setTo(event.target.value)} />
          </label>
        </div>
        <p className="card-description mt-3" aria-live="polite">
          {from && to && from > to ? "Начало должно быть не позже конца периода."
            : to > today ? "Последний доступный день — сегодня." : "Оба дня входят в период. Время московское."}
        </p>
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onClose}>Отмена</button>
          <button type="submit" className="btn btn-primary" disabled={invalid}>Показать операции</button>
        </div>
      </form>
    </ModalShell>
  );
}

function FanCell({ item, backTo }: { item: CrossPageTransactionItem; backTo: string }) {
  const fan = item.fan;
  if (!fan) return <span className="text-text-muted">—</span>;
  const handle = fan.username ? `@${fan.username}` : null;
  const name = fan.displayName || handle || "Фан без имени";
  // The row's own page and platform: the fan opens on the page he paid on.
  const navigation = buildFanProfileNavigation(item.pageLabel, item.platform, fan.platformUserId, backTo, name);
  return (
    <Link className="hub-person tx-fan" to={navigation.to} state={navigation.state}>
      <Initials name={name} />
      <span>{name}{fan.displayName && handle && <small className="tx-sub">{handle}</small>}</span>
    </Link>
  );
}

function StateCell({ state }: { state: string }) {
  const word = TRANSACTION_STATUS[state];
  if (word === null) return <span className="tx-posted">{STATE_WORD.posted}</span>;
  return word ? <StatusBadge status={word} /> : <span className="text-text-secondary">{state}</span>;
}

function SortHeader({ label, column, query, onSort, num = false }: {
  label: string;
  column: Query["sortBy"];
  query: Query;
  onSort: (column: Query["sortBy"]) => void;
  num?: boolean;
}) {
  const active = query.sortBy === column;
  return (
    <th
      scope="col"
      className={`${num ? "num " : ""}${active ? "is-sorted" : ""}`.trim() || undefined}
      aria-sort={active ? (query.sortDir === "asc" ? "ascending" : "descending") : "none"}
    >
      <button type="button" className="tx-sort" data-active={active} onClick={() => onSort(column)}>
        {label}
        {active && (query.sortDir === "asc" ? <ArrowUp size={16} aria-hidden="true" /> : <ArrowDown size={16} aria-hidden="true" />)}
      </button>
    </th>
  );
}

/**
 * Деньги → Операции: which operations a sum is made of. Reads only. The page of a
 * row is the row's own; the filter only narrows what is shown.
 */
export function TransactionsPage() {
  const [search, setSearch] = useSearchParams();
  const [rangeOpen, setRangeOpen] = useState(false);
  const table = useRef<HTMLElement>(null);
  const compact = useMediaQuery("(max-width: 767px)");
  const location = useLocation();
  const filter = usePageFilter();
  const { pages } = useDashboardShell();
  const { data: auth } = useAuthMe();
  const ofapi = useOfapiStatus(auth?.user.role ?? "team_lead");
  // The operations of OnlyFans go on from the feed: said once under them (build-rules R8).
  const feed = ofapi === "off" && (filter.item ? filter.item.platform === "onlyfans" : pages.some((page) => page.platform === "onlyfans"));
  const screenPeriod = useScreenPeriod();
  const setStored = usePeriodStore((state) => state.setPeriod);
  const period = screenPeriod.key as PeriodOption;
  const exact = search.has("from") || search.has("to");
  const platform = filter.item?.platform === "onlyfans" || (!filter.item && !pages.some((page) => page.platform === "fansly") && pages.some((page) => page.platform === "onlyfans"))
    ? "onlyfans" as const
    : "fansly" as const;
  const parsed = parseTransactionUrl(search, { pageLabel: filter.page, platform, period });
  const params = parsed.success ? { ...parsed.data, limit: compact ? 15 : parsed.data.limit } : undefined;
  const query = useRevenueTransactions(params);
  // Only an answer for these very filters has a sum and rows here.
  const data = query.data && params && matchesTransactionScope(query.data, params) ? query.data : undefined;
  const back = search.has("backTo") ? safeBackTo(search) : null;
  const here = `${location.pathname}${location.search}`;
  const showPage = !params?.pageLabel;
  const columns = showPage ? 6 : 5;

  function update(changes: Record<string, string | null>) {
    const next = new URLSearchParams(search);
    for (const [key, value] of Object.entries(changes)) {
      if (value === null || value === "") next.delete(key);
      else next.set(key, value);
    }
    if (!("offset" in changes)) next.delete("offset");
    setSearch(next, { state: location.state });
  }
  function choosePeriod(key: PeriodChoice) {
    if (key === "custom") return setRangeOpen(true);
    // A choice by hand: remembered, and the exact window of a clicked sum goes.
    setStored(key);
    update({ period: key, from: null, to: null });
  }
  function sort(column: Query["sortBy"]) {
    if (!params) return;
    update({ sortBy: column, sortDir: params.sortBy === column && params.sortDir === "desc" ? "asc" : "desc" });
  }

  const periodControl = (
    <Segmented<PeriodChoice>
      className="tx-period"
      label="Период"
      value={exact ? "custom" : period}
      onChange={choosePeriod}
      options={[
        ...PERIODS.map((key) => ({ value: key as PeriodChoice, label: PERIOD_LABELS[key] })),
        { value: "custom" as const, label: "Свои даты" },
      ]}
    />
  );
  const backHome = back && new URL(back, "http://hub").pathname === "/";
  const backLink = back && (
    <Link className="btn btn-ghost btn-sm" to={back} state={backHome ? { restoreOverview: true } : null}>
      {backHome ? "На Главную" : "Назад"}
    </Link>
  );

  let body;
  if (!params) {
    body = (
      <StatusPanel
        title="Некорректная ссылка на операции"
        description="В ссылке нет периода или он задан неверно."
        action={<Link to="/" className="btn btn-sm">К доходу</Link>}
      />
    );
  } else {
    const noSum = query.isLoading ? "…" : "—";
    const types = [...reportableTransactionTypes, ...(!params.reportableOnly ? ["payout_reversal"] : [])];
    const filtered = Boolean(params.type || params.state);
    body = (
      <>
        <section className="card tx-overview" aria-label="Итого и фильтры">
          <div className="tx-totals" aria-live="polite" aria-busy={query.isLoading}>
            <div>
              <span>После комиссии</span>
              <strong>{data ? formatMills(data.summary!.netAmountMills) : noSum}</strong>
            </div>
            <div>
              <span>Операций</span>
              <strong>{data ? formatCount(data.total) : noSum}</strong>
            </div>
            <label className="tx-reportable">
              <input type="checkbox" checked={params.reportableOnly} onChange={() => update(params.reportableOnly
                ? { reportableOnly: "false" }
                : { reportableOnly: "true", ...(params.type === "payout_reversal" ? { type: null } : {}) })} />
              Только входящие в доход
            </label>
          </div>
          <div className="tx-filters">
            <label className="tx-field">
              <span className="sr-only">Вид дохода</span>
              <select className="select" value={params.type ?? ""} onChange={(event) => update({ type: event.target.value })}>
                <option value="">Все виды дохода</option>
                {types.map((type) => <option key={type} value={type}>{SOURCE_LABELS[type] ?? type}</option>)}
              </select>
            </label>
            <div className="tx-field">
              <span className="sr-only">Статус</span>
              <Segmented<"" | (typeof STATES)[number]>
                label="Статус"
                value={params.state ?? ""}
                onChange={(value) => update({ state: value })}
                options={[{ value: "", label: "Все" }, ...STATES.map((state) => ({ value: state, label: STATE_WORD[state] }))]}
              />
            </div>
            {filtered && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => update({ type: null, state: null })}>Сбросить фильтры</button>
            )}
          </div>
        </section>
        {data && <QueryNotice error={query.isError} stale retry={query.refetch} at={query.dataUpdatedAt} />}
        {!data && query.isError ? (
          <NoAnswerPanel retry={query.refetch} />
        ) : !data && query.data ? (
          <StatusPanel title="Сервер не подтвердил выбранные фильтры" description="По такому ответу сумму не сверить, поэтому список скрыт." />
        ) : data?.items.length === 0 ? (
          data.total > 0 ? (
            <StatusPanel title="На этой странице списка записей нет" action={<button type="button" className="btn btn-sm" onClick={() => update({ offset: null })}>К первой странице</button>} />
          ) : !filtered && params.pageLabel ? (
            <StatusPanel
              title={`На ${params.pageLabel} за ${exact ? "эти дни" : PERIOD_LABELS[period].toLowerCase()} операций нет`}
              action={<button type="button" className="btn btn-sm" onClick={() => filter.select(null)}>Показать все страницы</button>}
            />
          ) : (
            <StatusPanel
              title="С этими фильтрами операций нет"
              action={filtered ? <button type="button" className="btn btn-sm" onClick={() => update({ type: null, state: null })}>Сбросить фильтры</button> : undefined}
            />
          )
        ) : (
          <section ref={table} className="card scroll-mt-4" aria-busy={!data} tabIndex={-1}>
            <div className="table-wrap">
              <table className="data-table data-table-sticky data-table-page tx-table" aria-label="Операции">
                <thead>
                  <tr>
                    <SortHeader label="Время" column="occurredAt" query={params} onSort={sort} />
                    <th scope="col">Фан</th>
                    {showPage && <th scope="col">Страница</th>}
                    <th scope="col">Вид дохода</th>
                    <th scope="col">Статус</th>
                    <SortHeader label="После комиссии" column="netAmountMills" query={params} onSort={sort} num />
                  </tr>
                </thead>
                <tbody>
                  {data ? data.items.map((item) => (
                    <tr key={`${item.pageLabel}:${item.transactionId}`}>
                      <td className="whitespace-nowrap" title={`ID операции: ${item.transactionId} · ${UTC_TIME.format(new Date(item.occurredAt))} UTC`}>
                        {formatDateTime(item.occurredAt, { yearUnlessCurrent: true })}
                      </td>
                      <td><FanCell item={item} backTo={here} /></td>
                      {showPage && <td><Link className="money-link" to={buildPageRoute(item.pageLabel)}>{item.pageLabel}</Link></td>}
                      <td>{SOURCE_LABELS[item.canonicalType] ?? item.canonicalType}</td>
                      <td className="status-col"><StateCell state={item.transactionState} /></td>
                      <td className={`num${item.netAmountMills < 0 ? " delta-down" : ""}`} title={`До комиссии: ${formatMills(item.amountMills)}`}>
                        {item.netAmountMills > 0
                          ? <ChainMoney pageLabel={item.pageLabel} transactionRef={item.transactionId}>{formatMills(item.netAmountMills)}</ChainMoney>
                          : formatMills(item.netAmountMills)}
                      </td>
                    </tr>
                  )) : <SkeletonRows rows={8} columns={columns} />}
                </tbody>
              </table>
            </div>
            {data && (
              <Pagination offset={params.offset} limit={params.limit} total={data.total} onPageChange={(offset) => {
                update({ offset: String(offset) });
                table.current?.scrollIntoView({ block: "start" });
                table.current?.focus({ preventScroll: true });
              }} />
            )}
          </section>
        )}
      </>
    );
  }

  return (
    <div className="stack">
      <PageHeader
        actions={<>{periodControl}{backLink}</>}
        window={params ? `${windowWords(params)} · МСК` : undefined}
        fresh={data?.summary ? { at: data.summary.readAt, refreshing: query.isFetching, onRefresh: () => void query.refetch() } : undefined}
      />
      {rangeOpen && (
        <DateRangeDialog query={params} onClose={() => setRangeOpen(false)} onApply={(window) => {
          update({ ...window, period: null });
          setRangeOpen(false);
        }} />
      )}
      {body}
      {feed && <p className="home-footnote">{OFAPI_FEED_NOTE}</p>}
      <Disclosure>
        <p>
          Операции, которые сохранил Hub, после комиссии площадок. Сутки считаются по Москве, с полуночи до полуночи.
          Для сверки с обзором выберите ту же страницу и период, оставьте все виды и статусы и включите «Только входящие в доход».
        </p>
      </Disclosure>
    </div>
  );
}
