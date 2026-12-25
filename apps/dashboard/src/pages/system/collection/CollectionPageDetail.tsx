import type { ReactNode } from "react";
import type { SyncBlocksPage } from "@agency_hub_core/contracts";
import { Link, useParams } from "react-router";
import { usePageSyncBlocks, useSyncEnginePages, useSyncHistoryRequests } from "@/api/adminSync";
import { useDashboardShell } from "@/components/layout/DashboardShellContext";
import { OtherPageChip } from "@/components/layout/PageFilterChip";
import { Card, EmptyState, ErrorState, LinkButton, Notice, QueryNotice, Skeleton, StatusBadge, TableSkeleton } from "@agency_hub_core/ui";
import { capitalized } from "@agency_hub_core/ui/people/words";
import { PageHeader } from "@/components/ui/PageHeader";
import { formatMomentAgo } from "@agency_hub_core/look/format";
import { platformWord } from "@agency_hub_core/look/words";
import { buildPageCollectionRoute, buildPageRoute, buildPageSectionRoute, decodeRouteSegment } from "@/lib/navigation";
import { KernelApiError } from "@/api/sdk";
import { browserAlertLines, browserBufferTroubleLines } from "@/pages/settings/engine/engineBrowserDisplay";
import { engineAttentionText, engineBlockLabel, engineBlockOrder, isEngineBlock } from "@/pages/settings/engine/engineBlockDisplay";
import { engineAgeText, isCredentialsStop, openHistoryRequests, type EngineStatusState } from "@/pages/settings/engine/engineDisplay";
import { engineHasBrowser } from "@/pages/settings/engine/enginePageSummary";
import { useEngineStatusOf } from "@/pages/settings/engine/useEngineStatusOf";
import { SyncDiagnosisHeadline } from "./SyncDiagnosis.js";
import { EngineRequestsTable, OPEN_REQUESTS_LIMIT } from "../history/EngineRequestsCard.js";
import { freshOf, OfapiOffBanner, OfapiUnknownNotice, useOfapi } from "../shared.js";
import { collectionRow } from "./collectionRows.js";
import { CoverageBlock } from "./CoverageBlock.js";
import { EngineBlocksTable } from "./EngineBlocksTable.js";
import { EngineDetails } from "./EngineDetails.js";
import { LegacyBlocksTable } from "./LegacyBlocksTable.js";

/** The notices of a Fansly page: what is broken first, then what waits; no more than two. */
function EngineNotices({ page, state }: { page: SyncBlocksPage; state: EngineStatusState }) {
  const label = page.pageLabel;
  const browser = state.kind === "ready" ? state.status.browser : undefined;
  const login = <LinkButton size="sm" to={buildPageSectionRoute(label, "browser-login")}>Войти в Fansly</LinkButton>;
  const notices: ReactNode[] = [];
  const blocks = engineBlockOrder().map((key) => page.blocks[key]).filter(isEngineBlock);
  const refused = blocks.some((block) => block.engine.stops.some(isCredentialsStop));
  if (browser?.login.needed) {
    notices.push(
      <Notice key="login" tone="danger" action={login}>
        {label}: {browser.login.why === "login_required" ? "Fansly вышел из аккаунта в браузере страницы." : "Fansly не принимает сессию браузера."} Новые данные не приходят.
      </Notice>,
    );
  } else if (refused) {
    notices.push(
      <Notice
        key="refused"
        tone="danger"
        action={engineHasBrowser(state)
          ? login
          : <LinkButton size="sm" to={`/settings/pages/connect?forPage=${encodeURIComponent(label)}`}>Подключить страницу Fansly</LinkButton>}
      >
        {label}: Fansly не принимает вход. Из страницы ничего не читается.
      </Notice>,
    );
  } else if (browser !== undefined && (browser.proxy.problem === "unavailable" || browser.proxy.problem === "auth")) {
    notices.push(
      <Notice key="proxy" tone="danger">
        {label}: {browser.proxy.problem === "auth" ? "прокси не принимает вход." : "прокси недоступен."} Браузер страницы не может дойти до Fansly.
      </Notice>,
    );
  } else if (state.kind === "ready" && !state.status.owner.running) {
    const age = engineAgeText(state.status.owner.heartbeatAt);
    notices.push(
      <Notice key="owner" tone="danger">
        {label}: {age === null ? "сервер сбора не запущен." : `сервер сбора не отвечает ${age}.`} Из страницы ничего не читается.
      </Notice>,
    );
  }
  const browserLines = browser ? [...browserAlertLines(browser, Date.now()), ...browserBufferTroubleLines(browser, Date.now())] : [];
  const workLines = blocks
    .map((block) => ({ label: engineBlockLabel(block.block), text: engineAttentionText(block.engine) }))
    .filter((line) => line.text !== "")
    .map((line) => `${line.label}: ${line.text}.`);
  const warnings = [...browserLines.map((line) => `${capitalized(line)}.`), ...workLines];
  if (warnings.length > 0 && notices.length < 2) {
    notices.push(
      <Notice key="work" tone="warning">
        {warnings.map((line) => <span key={line} className="block">{line}</span>)}
      </Notice>,
    );
  }
  return <>{notices.slice(0, 2)}</>;
}

/** «Заявки на историю · открыто N» of the page: the first two, the rest on their screen. */
function PageRequests({ pageLabel }: { pageLabel: string }) {
  const open = useSyncHistoryRequests({ pageLabel, state: "open", limit: OPEN_REQUESTS_LIMIT });
  const list = openHistoryRequests(open.data?.requests ?? []);
  return (
    <Card
      padding={list.length > 0 ? "none" : "md"}
      title={<>Заявки на историю{list.length > 0 && <span className="hub-count">{list.length}</span>}</>}
      actions={<Link to={`/system/history-requests?page=${encodeURIComponent(pageLabel)}`} className="ui-link text-14">Все заявки страницы</Link>}
    >
      {!open.data ? (
        open.isLoading ? <Skeleton width={240} /> : <p className="text-ink-2">Заявки не загрузились.</p>
      ) : list.length === 0 ? (
        <p className="text-ink-2">Открытых заявок нет.</p>
      ) : (
        <EngineRequestsTable requests={list.slice(0, 2)} showPage={false} />
      )}
    </Card>
  );
}

function FanslyBody({ page }: { page: SyncBlocksPage }) {
  const statusOf = useEngineStatusOf();
  const state = statusOf(page.pageLabel);
  return (
    <>
      <EngineNotices page={page} state={state} />
      <EngineBlocksTable page={page} />
      <div className="hub-collection-extra">
        <PageRequests pageLabel={page.pageLabel} />
        <CoverageBlock pageLabel={page.pageLabel} pageId={page.pageId} />
      </div>
      <EngineDetails page={page} state={state} />
    </>
  );
}

function OnlyFansBody({ page }: { page: SyncBlocksPage }) {
  const ofapi = useOfapi();
  return (
    <>
      {ofapi.status === "off" && (
        <OfapiOffBanner>Сбор этой страницы через него не идёт. Деньги, переписка и замеченные фаны приходят из ленты ChatSpace.</OfapiOffBanner>
      )}
      <OfapiUnknownNotice ofapi={ofapi} />
      {ofapi.status === "on" && page.diagnosis && <SyncDiagnosisHeadline diagnosis={page.diagnosis} />}
      <LegacyBlocksTable page={page} ofapi={ofapi.status} blocked={ofapi.block} />
    </>
  );
}

function Body({ pageLabel }: { pageLabel: string }) {
  // A page the catalog does not know is not asked for: the screen says so at once.
  const { findPageByLabel, pageCatalogState } = useDashboardShell();
  const unknown = pageCatalogState === "ready" && findPageByLabel(pageLabel) === null;
  const query = usePageSyncBlocks(pageLabel, { enabled: !unknown });
  const engines = useSyncEnginePages();
  const statusOf = useEngineStatusOf();
  const ofapi = useOfapi();
  const page = query.data?.page;
  const notFound = unknown || (query.error instanceof KernelApiError && query.error.status === 404);
  const row = page ? collectionRow(page, statusOf(page.pageLabel), ofapi.status) : null;
  const isFansly = page?.platform === "fansly";

  const description = page
    ? [platformWord(page.platform), page.modelName, page.username ? `@${page.username}` : null].filter(Boolean).join(" · ")
    : undefined;
  const actions = (
    <>
      <OtherPageChip current={pageLabel} to={buildPageCollectionRoute} />
      <LinkButton to={buildPageRoute(pageLabel)}>Обзор страницы</LinkButton>
      {isFansly && (
        row?.login
          ? <LinkButton variant="primary" to={buildPageSectionRoute(pageLabel, "browser-login")}>Войти в Fansly</LinkButton>
          : <LinkButton to={buildPageSectionRoute(pageLabel, "account")}>Аккаунт</LinkButton>
      )}
    </>
  );

  return (
    <div className="space-y-6 sys-screen">
      <PageHeader title={pageLabel} description={description} actions={actions} fresh={freshOf(query, [engines])} />
      {notFound ? (
        <Card padding="none">
          <EmptyState
            title={`Страницы ${pageLabel} нет в списке сбора`}
            action={<LinkButton size="sm" to="/system/collection">К сбору данных</LinkButton>}
          />
        </Card>
      ) : !page ? (
        <Card padding="none">
          {query.isLoading ? <TableSkeleton rows={5} columns={5} /> : <ErrorState onRetry={query.refetch} />}
        </Card>
      ) : (
        <>
          {row?.word && page.platform !== "telegram" && (
            <div className="ui-card hub-sync-status">
              <StatusBadge status={row.word} />
              {row.second && !row.login && (!isFansly || row.word.tone !== "warning") && <span className="text-ink-2">{row.second}</span>}
              {row.lastAt && <span className="hub-meta">Последние данные · {formatMomentAgo(row.lastAt)}</span>}
            </div>
          )}
          <QueryNotice error={query.isError} stale retry={query.refetch} at={query.dataUpdatedAt} />
          {page.platform === "telegram" ? (
            <Card padding="none">
              <EmptyState title="Сбор не нужен" action={<LinkButton size="sm" to={buildPageRoute(pageLabel)}>Открыть на Главной</LinkButton>}>
                Hub не собирает данные Telegram: расширение читает открытый чат само.
              </EmptyState>
            </Card>
          ) : page.platform === "onlyfans" ? (
            <OnlyFansBody page={page} />
          ) : (
            <FanslyBody page={page} />
          )}
        </>
      )}
    </div>
  );
}

/** «Сбор данных страницы»: the page is in the path, never in the filter; a new page starts the screen anew (§3). */
export function CollectionPageDetail() {
  const { pageLabel: raw = "" } = useParams<{ pageLabel: string }>();
  const pageLabel = decodeRouteSegment(raw);
  return <Body key={pageLabel} pageLabel={pageLabel} />;
}
