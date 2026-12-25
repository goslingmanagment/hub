import { Activity, CircleAlert, Layers, PauseCircle } from "lucide-react";
import { useMemo } from "react";
import { Link, useNavigate } from "react-router";
import { useSyncEnginePages, useSyncOverview } from "@/api/adminSync";
import { useListState } from "@/components/layout/ListHistory";
import { usePageFilter } from "@/components/layout/usePageFilter";
import { Button, Card, Disclosure, EmptyState, ErrorState, LinkButton, Menu, Notice, QueryNotice, Skeleton, StatusBadge, TableSkeleton } from "@agency_hub_core/ui";
import { StatGridSkeleton } from "@/components/ui/StatGrid";
import { Initials } from "@/components/ui/Initials";
import { PageHeader } from "@/components/ui/PageHeader";
import { buildPageCollectionRoute, buildPageRoute, buildPageSectionRoute } from "@/lib/navigation";
import { platformWord } from "@agency_hub_core/look/words";
import { isPlainRowClick } from "@agency_hub_core/ui/rowClick";
import { COLLECTION_STATUS, type StatusWord } from "@agency_hub_core/ui/statusWords";
import { useEngineStatusOf } from "@/pages/settings/engine/useEngineStatusOf";
import { freshOf, MomentCell, OfapiOffBanner, OfapiUnknownNotice, useOfapi } from "../shared.js";
import { collectionRow, sortRows, type CollectionRow } from "./collectionRows.js";
import { FanslyPauseCard } from "./FanslyPauseCard.js";

const NEEDS_ACTION: ReadonlySet<string> = new Set([
  COLLECTION_STATUS.requiresAction.word,
  COLLECTION_STATUS.attention.word,
  COLLECTION_STATUS.delayed.word,
]);

function is(word: StatusWord | null, other: StatusWord): boolean {
  return word !== null && word.word === other.word;
}

type Cut = "all" | "action" | "working" | "off";

function matches(row: CollectionRow, cut: Cut) {
  switch (cut) {
    case "all": return true;
    case "action": return row.word !== null && NEEDS_ACTION.has(row.word.word);
    case "working": return is(row.word, COLLECTION_STATUS.healthy);
    case "off": return [COLLECTION_STATUS.notNeeded, COLLECTION_STATUS.paused, COLLECTION_STATUS.ofapiOff].some((word) => is(row.word, word));
  }
}

/** Loading, setup and unknown stay in "all". None imply a healthy or a disabled page. */
function CollectionFilters({ rows, ofapiOn, enginesFailed, cut, onChange }: {
  rows: readonly CollectionRow[];
  ofapiOn: boolean;
  enginesFailed: boolean;
  cut: Cut;
  onChange: (cut: Cut) => void;
}) {
  const counted = rows.filter((row) => row.page.platform === "fansly" || (ofapiOn && row.page.platform === "onlyfans"));
  const off = rows.filter((row) => matches(row, "off"));
  const action = rows.filter((row) => matches(row, "action"));
  const working = counted.filter((row) => matches(row, "working"));
  const pending = rows.filter((row) => row.word === null || is(row.word, COLLECTION_STATUS.unknown)).length;
  const labels = (list: readonly CollectionRow[]) => {
    const pages = list.slice(0, 3).map((row) => row.page.pageLabel);
    return pages.join(", ") + (list.length > 3 ? ` и ещё ${list.length - 3}` : "");
  };
  const button = (key: Cut, title: string, value: string | number, note: string, Icon: typeof Activity) => (
    <button type="button" aria-pressed={key === cut} onClick={() => onChange(key)} data-cut={key}>
      <span className="hub-cut-label"><Icon size={16} aria-hidden />{title}</span>
      <strong>{value}</strong>
      <small title={note}>{note}</small>
    </button>
  );
  return (
    <div className="ui-card hub-cuts" role="group" aria-label="Состояние сбора">
      {button("all", "Все страницы", rows.length, pending ? `Без статуса · ${pending}` : "Все площадки", Layers)}
      {button("action", "Нужно действие", enginesFailed ? "—" : action.length, enginesFailed ? "Hub не ответил" : labels(action) || "Нет известных сбоев", CircleAlert)}
      {button("working", "Работают", enginesFailed ? "—" : `${working.length} из ${counted.length}`, ofapiOn ? "Fansly и OnlyFans" : "Fansly", Activity)}
      {button("off", "Без сбора", off.length, [
        ["onlyfans", "OnlyFans"], ["telegram", "Telegram"], ["fansly", "Fansly"],
      ].flatMap(([platform, title]) => {
        const n = off.filter((row) => row.page.platform === platform).length;
        return n ? [`${title} ${n}`] : [];
      }).join(" · ") || "Нет таких страниц", PauseCircle)}
    </div>
  );
}

function RowActions({ row }: { row: CollectionRow }) {
  const navigate = useNavigate();
  const label = row.page.pageLabel;
  const telegram = row.page.platform === "telegram";
  return (
    <div className="sys-actions-inner">
      {row.login && row.page.platform === "fansly" && (
        <LinkButton size="sm" to={buildPageSectionRoute(label, "browser-login")}>Войти в Fansly</LinkButton>
      )}
      <Menu
        label={`Ещё: ${label}`}
        items={telegram
          ? [{ label: "Открыть на Главной", onSelect: () => navigate(buildPageRoute(label)) }]
          : [
            { label: "Сбор данных страницы", onSelect: () => navigate(buildPageCollectionRoute(label)) },
            { label: "Открыть на Главной", onSelect: () => navigate(buildPageRoute(label)) },
            { label: "Сбои страницы", onSelect: () => navigate(`/system/failures?page=${encodeURIComponent(label)}`) },
            { label: "Заявки на историю страницы", onSelect: () => navigate(`/system/history-requests?page=${encodeURIComponent(label)}`) },
          ]}
      />
    </div>
  );
}

function PagesTable({ rows }: { rows: readonly CollectionRow[] }) {
  const navigate = useNavigate();
  return (
    <div className="ui-table-wrap">
      <table className="ui-table sys-collection">
        <thead>
          <tr>
            <th>Страница</th>
            <th className="sys-col-platform">Площадка</th>
            <th>Состояние</th>
            <th>Последние данные</th>
            <th><span className="sr-only">Действия</span></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const { page } = row;
            const telegram = page.platform === "telegram";
            const owner = [page.modelName, page.username ? `@${page.username}` : null].filter(Boolean).join(" · ");
            return (
              <tr
                key={page.pageId}
                className={telegram ? undefined : "sys-click-row"}
                onClick={(event) => {
                  if (!telegram && isPlainRowClick(event)) navigate(buildPageCollectionRoute(page.pageLabel));
                }}
              >
                <td>
                  <span className="hub-person">
                    <Initials name={page.modelName || page.pageLabel} />
                    <span>
                      <Link to={telegram ? buildPageRoute(page.pageLabel) : buildPageCollectionRoute(page.pageLabel)} className="sys-row-link">{page.pageLabel}</Link>
                      <small className="hub-meta">
                        {owner}
                        <span className="sys-platform-inline"> · {platformWord(page.platform)}</span>
                      </small>
                    </span>
                  </span>
                </td>
                <td className="sys-col-platform text-ink-2">{platformWord(page.platform)}</td>
                <td className="status-col">
                  {row.word === null ? (
                    <Skeleton width={96} />
                  ) : telegram ? (
                    <StatusBadge status={row.word} bare />
                  ) : (
                    <Link to={buildPageCollectionRoute(page.pageLabel)} className="sys-badge-link"><StatusBadge status={row.word} bare /></Link>
                  )}
                  {row.second && <span className="cell-second sys-clamp">{row.second}</span>}
                </td>
                <td className="text-ink-2">{telegram ? "—" : <MomentCell at={row.lastAt} />}</td>
                <td className="sys-actions"><RowActions row={row} /></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** «Сбор данных»: every page in one table — is it collected and what to press (design/screens/system.md §2). */
export function CollectionPage() {
  const overview = useSyncOverview();
  const engines = useSyncEnginePages();
  const statusOf = useEngineStatusOf();
  const ofapi = useOfapi();
  const filter = usePageFilter();
  const [cut, setCut] = useListState<Cut>("cut", "all");

  const allRows = useMemo(() => {
    const now = Date.now();
    return sortRows((overview.data?.pages ?? []).map((page) => collectionRow(page, statusOf(page.pageLabel), ofapi.status, now)));
    // statusOf is rebuilt every render from the engine read; its data is the dependency.
  }, [overview.data, engines.data, engines.isError, ofapi.status]);

  const pageLabel = filter.page;
  const rows = pageLabel ? allRows.filter((row) => row.page.pageLabel === pageLabel) : allRows.filter((row) => matches(row, cut));
  const othersNeedAction = pageLabel
    ? allRows.filter((row) => row.page.pageLabel !== pageLabel && matches(row, "action")).length
    : 0;

  return (
    <div className="space-y-6 sys-screen">
      <PageHeader fresh={freshOf(overview, [engines])} />

      {!overview.data ? (
        <>
          {overview.isLoading && !pageLabel && <StatGridSkeleton />}
          <Card padding="none">
            {overview.isLoading ? <TableSkeleton rows={9} columns={5} /> : <ErrorState onRetry={overview.refetch} />}
          </Card>
        </>
      ) : (
        <>
          {pageLabel ? (
            <p className="table-toolbar-note">
              Показана только {pageLabel}.
              {othersNeedAction > 0 && <> Нужно действие ещё на {othersNeedAction} {othersNeedAction === 1 ? "странице" : "страницах"}.</>}{" "}
              <button type="button" className="ui-link" onClick={() => filter.select(null)}>Показать все страницы</button>
            </p>
          ) : allRows.length > 0 && (
            <CollectionFilters cut={cut} onChange={setCut} rows={allRows} ofapiOn={ofapi.status === "on"} enginesFailed={engines.isError && !engines.data} />
          )}

          {ofapi.status === "off" && rows.some((row) => row.page.platform === "onlyfans") && (
            <OfapiOffBanner>Страницы OnlyFans через него не собираются. Деньги и переписка приходят из ленты ChatSpace.</OfapiOffBanner>
          )}
          <OfapiUnknownNotice ofapi={ofapi} />
          <QueryNotice error={overview.isError} stale retry={overview.refetch} at={overview.dataUpdatedAt} />
          {engines.isError && !engines.data && (
            <Notice tone="warning" action={<Button size="sm" onClick={() => void engines.refetch()}>Повторить</Button>}>
              Статусы сбора Fansly недоступны. Список проблем может быть неполным.
            </Notice>
          )}
          <Card
            padding="none"
            title={pageLabel || cut === "all" ? "Страницы" : cut === "action" ? "Нужно действие" : cut === "working" ? "Сбор работает" : "Сбор отключён или не нужен"}
            actions={!pageLabel && cut !== "all" ? <button type="button" className="hub-drill" onClick={() => setCut("all")}>Все страницы</button> : undefined}
          >
            {allRows.length === 0 ? (
              <EmptyState title="Страниц пока нет" action={<LinkButton size="sm" to="/settings/pages/connect">Подключить страницу Fansly</LinkButton>}>
                Сбор страницы начинается с её подключения.
              </EmptyState>
            ) : !pageLabel && rows.length === 0 ? (
              <EmptyState title="Нет страниц с таким статусом" />
            ) : rows.length === 0 ? (
              <EmptyState
                title={`Для ${pageLabel} данных сбора нет`}
                action={<Button size="sm" onClick={() => filter.select(null)}>Показать все страницы</Button>}
              />
            ) : (
              <PagesTable rows={rows} />
            )}
          </Card>
        </>
      )}

      <FanslyPauseCard filteredPage={pageLabel} />

      <Disclosure>
        <p>
          Работает: Hub читает страницу, и ничто его не держит. Отстаёт: часть данных приходит позже обычного. Не читается: страницу
          никто не читает, например молчит сервер сбора или нет прокси. Нужен вход: Fansly вышел из аккаунта, без входа новых данных нет.
          На паузе: все блоки остановлены вами. Выключено с 1 ноября: OnlyFans API выключен. Сбор не нужен: у Telegram расширение читает
          открытый чат само. Последние данные: самое свежее чтение любого блока страницы.
        </p>
      </Disclosure>
    </div>
  );
}
