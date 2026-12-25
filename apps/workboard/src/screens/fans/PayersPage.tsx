import { useCallback, useEffect, useMemo, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { toast } from "sonner";
import { ArrowDown, ArrowUp } from "lucide-react";
import {
  SPENDER_RETENTION_ACTIVE_DAYS,
  SPENDER_RETENTION_INACTIVE_DAYS,
  type SpenderRetentionStatus,
} from "@agency_hub_core/shared";
import type { SpenderListResponse } from "@agency_hub_core/contracts";
import { platformWord } from "@agency_hub_core/look/words";
import { useSpenders } from "@/screens/fans/data";
import { useDashboardShell } from "@/screens/fans/frame";
import { usePageFilter } from "@/screens/fans/frame";
import { Select } from "@agency_hub_core/ui";
import { useScreenPeriod } from "@agency_hub_core/ui/console/useScreenPeriod";
import { MoneyDelta } from "@agency_hub_core/ui/console/Delta";
import { NoAnswerPanel } from "@agency_hub_core/ui/console/StatusPanel";
import { QueryNotice } from "@agency_hub_core/ui/console/QueryNotice";
import { SearchInput } from "@/screens/fans/parts/SearchInput";
import { TableSkeleton } from "@agency_hub_core/ui/console/TableSkeleton";
import { Disclosure } from "@agency_hub_core/ui/console/Disclosure";
import { PageHeader } from "@/screens/fans/frame";
import { RowMenu, type RowMenuItem } from "@agency_hub_core/ui/console/RowMenu";
import { changeDirection, formatCount, formatDateTime, formatDayRange, formatMills } from "@agency_hub_core/look/format";
import { buildFanProfileNavigation } from "@agency_hub_core/ui/fanLinks";
import { listOffset } from "@agency_hub_core/ui/fanLinks";
import { pathSegment } from "@agency_hub_core/ui/path";
import { resolveExternalLink, type ExternalLinkPlatform } from "@agency_hub_core/ui/console/platformUrls";
import { ruPlural } from "@agency_hub_core/look/plural";
import { isPlainRowClick } from "@agency_hub_core/ui/console/rowClick";
import { AwaitingNote, FanCell, GoneMark, TierMark } from "./FanCell.js";
import { awaitingWords, fanName, lastPurchaseKind, periodColumn, periodPhrase, spenderPeriodOf, subscriptionWords, type SubscriptionState } from "./fanWords.js";
import { EmptyRow, FeedNote, ListBody, ListPages, PastTheEnd, useKept, useListParams, useViewerOfapi } from "./listParts.js";
import { fanAhead } from "./fanAhead.js";
import { FanPanel, panelKind, type PanelFan } from "./panels/FanPanel.js";

const LIMIT = 50;

type Row = SpenderListResponse["items"][number];
type SortBy = "creatorNetAmountMills" | "lifetimeCreatorNetAmountMills" | "lastTransactionAt";
type Platform = "fansly" | "onlyfans";

const FILTERS: ReadonlyArray<{ value: SpenderRetentionStatus; label: string }> = [
  { value: "all", label: "Все" },
  { value: "active", label: "Покупают" },
  { value: "cooling", label: "Реже покупают" },
  { value: "inactive", label: "Не покупают" },
  { value: "needs_reactivation", label: "Вернуть" },
];
const FILTER_KEYS: ReadonlySet<string> = new Set(FILTERS.map((item) => item.value));
const SORTS: ReadonlySet<string> = new Set(["creatorNetAmountMills", "lifetimeCreatorNetAmountMills", "lastTransactionAt"]);

function fansWord(count: number): string {
  return `${formatCount(count)} ${ruPlural(count, "фан", "фана", "фанов")}`;
}

/** What the count line says after the number. */
function filterNote(filter: SpenderRetentionStatus): string | null {
  switch (filter) {
    case "active": return `покупали за последние ${SPENDER_RETENTION_ACTIVE_DAYS} дней`;
    case "cooling": return `не покупали ${SPENDER_RETENTION_ACTIVE_DAYS}–${SPENDER_RETENTION_INACTIVE_DAYS} дней`;
    case "inactive": return `не покупали больше ${SPENDER_RETENTION_INACTIVE_DAYS} дней`;
    case "needs_reactivation": return `ценные, не покупали больше ${SPENDER_RETENTION_INACTIVE_DAYS} дней, им ещё можно написать`;
    default: return null;
  }
}

/**
 * «Платящие»: who brings the money, who buys less often, whom to bring back. Every
 * page at once (one platform) or one page. A list of reads: the row menu opens
 * panels and copies links, nothing is written (design/screens/fans-page.md §2).
 */
export function PayersPage() {
  const filter = usePageFilter();
  const { pages } = useDashboardShell();
  const { role } = useViewerOfapi();
  const location = useLocation();
  const navigate = useNavigate();
  const { key: periodKey } = useScreenPeriod();
  const { search, update } = useListParams();

  const pageLabel = filter.page;
  const pagePlatform = (filter.item?.platform ?? null) as Platform | "telegram" | null;
  const platforms = useMemo(() => (["fansly", "onlyfans"] as const).filter((one) => pages.some((page) => page.platform === one)), [pages]);
  const askedPlatform = search.get("platform");
  const allPlatform: Platform = askedPlatform === "onlyfans" && platforms.includes("onlyfans") ? "onlyfans" : platforms.includes("fansly") ? "fansly" : (platforms[0] ?? "fansly");
  const platform: Platform = pageLabel ? (pagePlatform === "onlyfans" ? "onlyfans" : "fansly") : allPlatform;

  const rawFilter = search.get("filter") ?? "all";
  const retention = (FILTER_KEYS.has(rawFilter) ? rawFilter : "all") as SpenderRetentionStatus;
  const awaiting = pageLabel !== null && search.get("awaiting") === "1";
  const query = search.get("q") ?? "";
  const offset = listOffset(search.get("offset"));
  const rawSort = search.get("sortBy") ?? "creatorNetAmountMills";
  const sortBy = (SORTS.has(rawSort) ? rawSort : "creatorNetAmountMills") as SortBy;
  const sortDir = search.get("dir") === "asc" ? "asc" : "desc";
  const lifetime = periodKey === "all";
  const spenderPeriod = spenderPeriodOf(periodKey);
  const shownKind = panelKind(search.get("show"));
  const shownFan = search.get("fan");

  // «Ждут ответа» is of one page only.
  useEffect(() => {
    if (pageLabel === null && search.get("awaiting") === "1") update({ awaiting: null }, { keepPosition: true });
  }, [pageLabel, search, update]);

  const listQuery = useSpenders({
    scope: pageLabel ? "page" : "agency",
    ...(pageLabel ? { pageLabel } : { platform }),
    period: spenderPeriod,
    limit: LIMIT,
    offset,
    // «Ждут ответа» has one order: the most money first.
    sortBy: awaiting ? "lifetimeCreatorNetAmountMills" : sortBy,
    sortDir: awaiting ? "desc" : sortDir,
    ...(query ? { query } : {}),
    retentionStatus: retention,
    ...(awaiting ? { awaitingReply: true } : {}),
  });

  // Another filter, order or place of the list: the rows of the answer before stay, pale, until its own come.
  const waiting = listQuery.isPlaceholderData;
  const items: Row[] = listQuery.data?.items ?? [];
  const total = listQuery.data?.total ?? 0;

  const backTo = `${location.pathname}${location.search}`;
  const cardOf = useCallback((row: Row) => {
    const name = fanName(row.fan, pageLabel ? "page" : "global").label;
    const nav = pageLabel
      ? buildFanProfileNavigation(pageLabel, platform, row.fan.platformUserId, backTo, name)
      : { to: `/fans/${pathSegment(platform)}/${pathSegment(row.fan.platformUserId)}`, state: { backTo, fanLabel: name } };
    return { to: `${nav.to}?${new URLSearchParams({ period: periodKey })}`, state: nav.state };
  }, [backTo, pageLabel, periodKey, platform]);

  const openPanel = (row: Row, kind: "chat" | "operations" | "trend") => update({ fan: row.fan.platformUserId, show: kind }, { keepPosition: true });
  const closePanel = useCallback(() => update({ fan: null, show: null }, { keepPosition: true }), [update]);

  const payerTotal = listQuery.data?.payerTotal ?? 0;
  const countLine = useKept(awaiting
    ? `${formatCount(total)} из ${formatCount(payerTotal)} ${ruPlural(payerTotal, "платящего", "платящих", "платящих")}`
    : [fansWord(total), filterNote(retention)].filter(Boolean).join(" · "), waiting);
  const window = listQuery.data?.period;
  const asOf = window?.asOf ?? null;

  const header = (
    <PageHeader
      window={!lifetime && window?.fromBusinessDate && window.toBusinessDateInclusive
        ? formatDayRange(window.fromBusinessDate, window.toBusinessDateInclusive)
        : undefined}
      fresh={asOf ? { at: asOf, onRefresh: () => void listQuery.refetch(), refreshing: listQuery.isFetching && !listQuery.isLoading } : undefined}
    />
  );

  const toolbar = (
    <div className="table-toolbar fan-toolbar">
      <div className="fan-toolbar-filters">
        {/* Two lists, not two rows of segments: one toolbar row under the header's period and the tabs. */}
        {!pageLabel && platforms.length > 1 && (
          <Select
            aria-label="Площадка"
            value={platform}
            onChange={(event) => update({ platform: event.target.value === "fansly" ? null : event.target.value, fan: null, show: null })}
          >
            {platforms.map((one) => <option key={one} value={one}>{platformWord(one)}</option>)}
          </Select>
        )}
        <Select
          aria-label="Фильтр"
          value={retention}
          onChange={(event) => update({ filter: event.target.value === "all" ? null : event.target.value, fan: null, show: null })}
        >
          {FILTERS.map((item) => <option key={item.value} value={item.value}>{item.value === "all" ? "Все фаны" : item.label}</option>)}
        </Select>
        <label className="fan-check" title={pageLabel ? undefined : "Только на одной странице"}>
          <input
            type="checkbox"
            checked={awaiting}
            disabled={!pageLabel}
            onChange={(event) => update({ awaiting: event.target.checked ? "1" : null, fan: null, show: null })}
          />
          Ждут ответа
          {!pageLabel && <span className="fan-check-note">только на одной странице</span>}
        </label>
      </div>
      <SearchInput value={query} onChange={(value) => update({ q: value || null, fan: null, show: null })} placeholder="Найти фана" />
    </div>
  );

  if (listQuery.data === undefined) {
    return (
      <div className="fan-screen">
        {header}
        {toolbar}
        {listQuery.isError ? <NoAnswerPanel retry={listQuery.refetch} /> : <TableSkeleton rows={10} columns={7} />}
      </div>
    );
  }

  const where = pageLabel ? `На ${pageLabel} ` : "";
  const filterLabel = FILTERS.find((item) => item.value === retention)?.label ?? "";

  const showPages = !pageLabel;
  const showWindow = !lifetime;
  const showSubscription = Boolean(pageLabel);
  const columns = 1 + 1 + (showPages ? 1 : 0) + (showWindow ? 1 : 0) + 1 + (showSubscription ? 1 : 0) + 1 + 1;
  const sortable = !awaiting;

  const empty = (): ReactNode => {
    if (offset > 0) return <PastTheEnd colSpan={columns} onBack={() => update({ offset: null })} />;
    if (query) {
      return <EmptyRow colSpan={columns} title={`По запросу «${query}» никого нет.`} action={<button type="button" className="btn btn-sm" onClick={() => update({ q: null })}>Сбросить поиск</button>} />;
    }
    if (awaiting) return <EmptyRow colSpan={columns} title={`${where}никто из платящих не ждёт ответа.`.replace(/^н/, "Н")} />;
    if (retention === "needs_reactivation") {
      return <EmptyRow colSpan={columns} title={`${where}некого возвращать: ценных фанов, которые замолчали, нет.`.replace(/^н/, "Н")} />;
    }
    if (retention !== "all") return <EmptyRow colSpan={columns} title={`${where}нет фанов в фильтре «${filterLabel}».`.replace(/^н/, "Н")} />;
    if (pageLabel) {
      return <EmptyRow colSpan={columns} title={`На ${pageLabel} ${periodPhrase(periodKey)} покупок нет.`} action={<button type="button" className="btn btn-sm" onClick={() => filter.select(null)}>Показать все страницы</button>} />;
    }
    return (
      <EmptyRow
        colSpan={columns}
        title={`${periodColumn(periodKey)} покупок нет.`}
        action={periodKey !== "30d" && periodKey !== "all" ? <Link className="btn btn-sm" to={`?${new URLSearchParams({ ...Object.fromEntries(search), period: "30d" })}`}>Показать 30 дней</Link> : undefined}
      />
    );
  };

  const panelRow = shownFan ? items.find((row) => row.fan.platformUserId === shownFan) ?? null : null;
  const panelFan: PanelFan | null = panelRow && shownKind ? (() => {
    const card = cardOf(panelRow);
    return {
      platformUserId: panelRow.fan.platformUserId,
      name: fanName(panelRow.fan, pageLabel ? "page" : "global").label,
      platform,
      pageLabel,
      conversationId: panelRow.conversation.platformConversationId,
      cardHref: card.to,
      cardState: card.state,
      windowMills: panelRow.metrics.window?.creatorNetAmountMills ?? null,
      windowCount: panelRow.metrics.window?.transactionCount ?? null,
      lifetimeMills: panelRow.metrics.lifetime.scopeCreatorNetAmountMills,
      breakdown: panelRow.typeBreakdown ?? null,
    };
  })() : null;

  return (
    <div className="fan-screen">
      {header}
      {toolbar}
      <QueryNotice error={listQuery.isError} stale retry={listQuery.refetch} at={listQuery.dataUpdatedAt} />
      <p className="fan-count">{countLine}</p>
      <section className="card" aria-label="Платящие">
        <div className={`table-wrap ${listQuery.isFetching && !listQuery.isLoading ? "is-refreshing" : ""}`}>
          <table className="data-table data-table-sticky fan-table fan-payers">
            <colgroup>
              <col className="fan-payers-rank" />
              <col />
              {showPages && <col className="fan-payers-pages" />}
              {!lifetime && <col className="fan-payers-window" />}
              <col className="fan-payers-lifetime" />
              {showSubscription && <col className="fan-payers-subscription" />}
              <col className="fan-payers-last" />
              <col className="fan-payers-menu" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col" className="num fan-rank">#</th>
                <th scope="col">Фан</th>
                {showPages && <th scope="col">Страницы</th>}
                {!lifetime && <SortHeader label={periodColumn(periodKey)} sortKey="creatorNetAmountMills" sortBy={sortBy} dir={sortDir} enabled={sortable} onSort={(key, dir) => update({ sortBy: key === "creatorNetAmountMills" ? null : key, dir: dir === "desc" ? null : dir })} />}
                <SortHeader label="За всё время" sortKey={lifetime ? "creatorNetAmountMills" : "lifetimeCreatorNetAmountMills"} sortBy={lifetime && sortBy === "lifetimeCreatorNetAmountMills" ? "creatorNetAmountMills" : sortBy} dir={sortDir} enabled={sortable} onSort={(key, dir) => update({ sortBy: key === "creatorNetAmountMills" ? null : key, dir: dir === "desc" ? null : dir })} />
                {showSubscription && <th scope="col">Подписка</th>}
                <SortHeader label="Последняя покупка" sortKey="lastTransactionAt" sortBy={sortBy} dir={sortDir} enabled={sortable} align="left" onSort={(key, dir) => update({ sortBy: key, dir: dir === "desc" ? null : dir })} />
                <th scope="col" className="fan-menu-col"><span className="sr-only">Действия со строкой</span></th>
              </tr>
            </thead>
            <ListBody waiting={waiting}>
              {items.length === 0 && empty()}
              {items.map((row, index) => {
                const name = fanName(row.fan, pageLabel ? "page" : "global");
                const card = cardOf(row);
                const conversationId = row.conversation.platformConversationId;
                return (
                  <tr
                    key={row.fan.platformUserId}
                    className={`cursor-pointer ${shownFan === row.fan.platformUserId ? "is-selected" : ""}`}
                    {...(pageLabel ? fanAhead(pageLabel, platform, row.fan.platformUserId, periodKey) : {})}
                    onClick={(event) => {
                      if (!isPlainRowClick(event)) return;
                      navigate(card.to, { state: card.state });
                    }}
                  >
                    <td className="num muted fan-rank">{offset + index + 1}</td>
                    <td>
                      <FanCell
                        name={name.label}
                        to={card.to}
                        state={card.state}
                        handle={name.handle}
                        marks={<><TierMark lifetimeGrossMills={row.metrics.lifetime.scopeGrossAmountMills} />{pageLabel && <GoneMark missAt={row.accountLookupMissAt} />}</>}
                        note={awaitingWords(row.conversation) ? <AwaitingNote words={awaitingWords(row.conversation)} /> : null}
                      />
                    </td>
                    {showPages && <td><PagesCell pages={row.pages ?? []} platform={platform} platformUserId={row.fan.platformUserId} backTo={backTo} period={periodKey} /></td>}
                    {showWindow && (
                      <td className="num">
                        <div>{row.metrics.window ? formatMills(row.metrics.window.creatorNetAmountMills) : "—"}</div>
                        <div className="fan-cell-sub">
                          {/* Growth from an empty previous window would only repeat the sum above: nothing to compare with. */}
                          {periodKey === "today" || !row.metrics.comparison || changeDirection(row.metrics.comparison.previousCreatorNetAmountMills) === "flat"
                            ? "—"
                            : <MoneyDelta mills={row.metrics.comparison.deltaCreatorNetAmountMills} pct={row.metrics.comparison.deltaPct} />}
                        </div>
                      </td>
                    )}
                    <td className="num">{formatMills(row.metrics.lifetime.scopeCreatorNetAmountMills)}</td>
                    {showSubscription && <td className="fan-subscription"><SubscriptionCell state={row.subscription ?? null} /></td>}
                    <td><LastPurchase row={row} /></td>
                    <td className="fan-menu-col">
                      <RowMenu label={`Действия: ${name.label}`} items={menuItems(row, {
                        pageLabel,
                        platform,
                        open: () => navigate(card.to, { state: card.state }),
                        panel: (kind) => openPanel(row, kind),
                        conversationId,
                      })} />
                    </td>
                  </tr>
                );
              })}
            </ListBody>
          </table>
        </div>
        {total > 0 && <ListPages offset={offset} limit={LIMIT} total={total} onOffset={(next) => update({ offset: next === 0 ? null : String(next) })} />}
      </section>
      {platform === "onlyfans" && <FeedNote />}
      <Disclosure>
        <p>{lifetime ? "" : `«${periodColumn(periodKey)}» — доход от фана после комиссии площадки за эти даты. `}«За всё время» — всё, что фан принёс этой странице, а при «Все страницы» всем страницам выбранной площадки.</p>
        <p>Уровень, как в расширении, по тому, что фан заплатил за всё время до комиссии: Whale от $600, Top от $350, Prime от $150, Base от $50, Low от $25, Micro меньше.</p>
        <p>«Покупают» — последняя покупка за {SPENDER_RETENTION_ACTIVE_DAYS} дней. «Реже покупают» — {SPENDER_RETENTION_ACTIVE_DAYS}–{SPENDER_RETENTION_INACTIVE_DAYS} дней назад. «Не покупают» — больше {SPENDER_RETENTION_INACTIVE_DAYS} дней. «Вернуть» — больше {SPENDER_RETENTION_INACTIVE_DAYS} дней, потрачено от $100, и страница ещё может написать.</p>
        <p>«Ждут ответа» — фан написал последним. Массовая рассылка здесь считается ответом, поэтому в расширении у чаттера такой фан может быть в очереди, а здесь нет.</p>
        <p>«Обновлено» — когда Hub в последний раз получил все деньги этих страниц.</p>
      </Disclosure>
      {shownKind && panelFan && <FanPanel kind={shownKind} fan={panelFan} period={periodKey} owner={role === "owner"} onClose={closePanel} />}
    </div>
  );
}

function SortHeader({ label, sortKey, sortBy, dir, enabled, align = "right", onSort }: {
  label: string;
  sortKey: SortBy;
  sortBy: SortBy;
  dir: "asc" | "desc";
  enabled: boolean;
  align?: "left" | "right";
  onSort: (key: SortBy, dir: "asc" | "desc") => void;
}) {
  const active = enabled && sortBy === sortKey;
  const className = `${align === "right" ? "num" : ""} ${active ? "is-sorted" : ""}`.trim() || undefined;
  if (!enabled) return <th scope="col" className={className}>{label}</th>;
  return (
    <th scope="col" className={className} aria-sort={active ? (dir === "desc" ? "descending" : "ascending") : undefined}>
      <button type="button" className="sort fan-sort" onClick={() => onSort(sortKey, active && dir === "desc" ? "asc" : "desc")}>
        {label}
        {active ? (dir === "desc" ? <ArrowDown size={16} aria-hidden="true" /> : <ArrowUp size={16} aria-hidden="true" />) : <ArrowDown size={16} aria-hidden="true" className="fan-sort-idle" />}
      </button>
    </th>
  );
}

function SubscriptionCell({ state }: { state: SubscriptionState | null }) {
  if (state === null) return <span className="text-text-muted">—</span>;
  const words = subscriptionWords(state);
  return (
    <div>
      <div className={words.first === "—" ? "text-text-muted" : undefined}>{words.first}</div>
      {words.second && <div className="fan-cell-sub">{words.second}</div>}
    </div>
  );
}

function LastPurchase({ row }: { row: Row }) {
  const last = row.lastTransaction;
  if (!last) return <span className="text-text-muted">—</span>;
  return (
    <div>
      <div className="tabular-nums">{formatDateTime(last.occurredAt, { yearUnlessCurrent: true })}</div>
      <div className="fan-cell-sub">
        {lastPurchaseKind(last.canonicalType)} · <span className="tabular-nums">{formatMills(last.creatorNetAmountMills)}</span>
        {last.transactionState === "pending" && " · ожидает"}
      </div>
    </div>
  );
}

/** Up to three pages, the most money first, each opening the fan there; then «+2». */
function PagesCell({ pages, platform, platformUserId, backTo, period }: {
  pages: NonNullable<Row["pages"]>;
  platform: string;
  platformUserId: string;
  backTo: string;
  period: string;
}) {
  if (pages.length === 0) return <span className="text-text-muted">—</span>;
  const shown = pages.slice(0, 3);
  const rest = pages.length - shown.length;
  return (
    <div className="fan-pages">
      {shown.map((page) => {
        const nav = buildFanProfileNavigation(page.pageLabel, platform, platformUserId, backTo);
        return <Link key={page.pageLabel} className="fan-page-link" to={`${nav.to}?${new URLSearchParams({ period })}`} state={nav.state}>{page.pageLabel}</Link>;
      })}
      {rest > 0 && <Link className="fan-page-link" to={`/fans/${pathSegment(platform)}/${pathSegment(platformUserId)}?${new URLSearchParams({ period })}`} state={{ backTo }}>+{rest}</Link>}
    </div>
  );
}

async function copyLink(url: string, kind: "chat" | "profile") {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
    toast.error("Буфер обмена недоступен");
    return;
  }
  try {
    await navigator.clipboard.writeText(url);
    toast.success(kind === "chat" ? "Ссылка на чат скопирована" : "Ссылка на профиль скопирована");
  } catch {
    toast.error("Не удалось скопировать");
  }
}

function menuItems(row: Row, input: {
  pageLabel: string | null;
  platform: string;
  open: () => void;
  panel: (kind: "chat" | "operations" | "trend") => void;
  conversationId: string | null;
}): RowMenuItem[] {
  const platform = input.platform as ExternalLinkPlatform;
  const site = platformWord(platform);
  // On «Все страницы» the chat's number may be another page's: the profile only.
  const chatId = input.pageLabel ? input.conversationId : null;
  const link = resolveExternalLink(platform, { username: row.fan.username, platformConversationId: chatId });
  const items: RowMenuItem[] = [
    { label: "Открыть карточку", onSelect: input.open },
    input.pageLabel && input.conversationId
      ? { label: "Переписка", onSelect: () => input.panel("chat") }
      : { label: "Переписка", onSelect: () => undefined, disabled: true, hint: input.pageLabel ? "Переписки нет" : "Только на одной странице" },
    { label: "Операции", onSelect: () => input.panel("operations") },
    { label: "Траты по дням", onSelect: () => input.panel("trend") },
  ];
  if (link) {
    items.push({
      label: link.kind === "chat" ? `Скопировать ссылку на чат ${site}` : `Скопировать ссылку на профиль ${site}`,
      onSelect: () => void copyLink(link.url, link.kind),
    });
  }
  return items;
}
