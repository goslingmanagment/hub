import { usePrefetchQuery } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { ExternalLink } from "lucide-react";
import { toast } from "sonner";
import { pageFanDetailQuery, usePageFanDetail } from "@/shared/fanReads";
import { useMe } from "@/shared/useMe";
import { Button, Disclosure, EmptyState, ErrorState, Menu, QueryNotice, Skeleton } from "@agency_hub_core/ui";
import { KernelApiError } from "@agency_hub_core/ui/hubClient";
import { useListParams } from "@agency_hub_core/ui/listParams";
import { useScreenPeriod } from "@agency_hub_core/ui/useScreenPeriod";
import { platformWord } from "@agency_hub_core/look/words";
import { formatDate, formatDateTime } from "@agency_hub_core/look/format";
import { buildFansRoute, isSafeInAppPath, listOffset, resolveFanProfileBackTarget } from "@agency_hub_core/ui/fanLinks";
import { resolveExternalLink, type ExternalLinkPlatform } from "@agency_hub_core/ui/platformUrls";
import { GoneMark } from "./FanCell.js";
import { PageHeader, useFanPages } from "./frame.js";
import { HowItCounts } from "./listParts.js";
import { ChargebackRiskBadge } from "./parts/ChargebackRiskBadge.js";
import { fanName, tierOf } from "./fanWords.js";
import { FanChat, FanDossier, FanMemory, FanOperations, FanOtherPages } from "./fan-card/FanBlocks.js";
import { FanMoneyBreakdown, FanMoneyTiles, useFanMoney } from "./fan-card/FanMoney.js";
import { FanWorkedWith } from "./fan-card/FanWorkedWith.js";
import { FanNotes } from "./fan-card/FanNotes.js";
import { useListRow } from "./fan-card/useListRow.js";

function hasRememberedReturn(state: unknown): boolean {
  return typeof state === "object" && state !== null && "backTo" in state && typeof state.backTo === "string" && isSafeInAppPath(state.backTo);
}

/** The name the list called him by: the title until his own card comes. */
function nameOfList(state: unknown): string | undefined {
  return typeof state === "object" && state !== null && "fanLabel" in state && typeof state.fanLabel === "string" ? state.fanLabel : undefined;
}

async function copy(url: string, kind: "chat" | "profile") {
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

/**
 * The fan's card on one page: who he is to this page and on the others. The page
 * and the fan come from the path; the filter does not touch them (§8). They are enough for every read, so the
 * sections stand from the first frame and ask at once; what only the fan's own read knows (`detail`) comes into them.
 */
export function FanCardPage() {
  const params = useParams<{ pageLabel: string; platform: string; platformUserId: string }>();
  // The router's own values: the note is written with them.
  const pageLabel = params.pageLabel ?? "";
  const platform = params.platform ?? "";
  const platformUserId = params.platformUserId ?? "";
  const location = useLocation();
  const navigate = useNavigate();
  const { user, isOwner } = useMe();
  const catalogPage = useFanPages().data?.find((one) => one.label === pageLabel);
  const { key: period } = useScreenPeriod();
  const { search, update } = useListParams();
  const txOffset = listOffset(search.get("txOffset"));
  const backTo = resolveFanProfileBackTarget(location.state, pageLabel);
  const routeKey = `${pageLabel}\0${platform}\0${platformUserId}`;

  // Who he is and his money leave first (`usePrefetchQuery` asks while drawing): a section below asks before its page does.
  usePrefetchQuery(pageFanDetailQuery(pageLabel, platformUserId));
  const detail = usePageFanDetail(pageLabel, platformUserId);
  const money = useFanMoney(platform, platformUserId, pageLabel, period);
  const row = useListRow(pageLabel, platformUserId);
  // On OnlyFans a chat has its fan's number.
  const conversationId = platform === "onlyfans"
    ? platformUserId
    : (detail.data ? detail.data.conversationRef : row?.conversation.platformConversationId) ?? null;

  const site = platformWord(platform);
  const here = `${location.pathname}${location.search}`;
  const back = hasRememberedReturn(location.state) ? { back: { to: backTo, label: "Фаны" } } : {};

  const fan = detail.data?.fan;
  const page = detail.data?.page;
  // The fan's read answered that there is no such fan here, or answered of another platform's.
  const missing = detail.data ? detail.data.fan.platform !== platform : detail.error instanceof KernelApiError && detail.error.status === 404;
  if (missing || (!detail.data && detail.isError)) {
    return (
      <>
        <PageHeader {...back} />
        <div className="wb-content">
          {missing ? (
            <EmptyState title={`Такого фана нет на ${pageLabel}`} action={<Button size="sm" onClick={() => navigate(backTo, { state: { restoreScroll: true } })}>Назад к списку</Button>}>
              Он мог удалить аккаунт или никогда не быть на этой странице.
            </EmptyState>
          ) : (
            <ErrorState onRetry={detail.refetch} />
          )}
        </div>
      </>
    );
  }
  const known = fan ?? row?.fan;
  const name = known && fanName(known);
  const username = known?.username ?? null;
  const modelName = page?.modelName ?? catalogPage?.modelName;
  const link = resolveExternalLink(platform as ExternalLinkPlatform, { username, platformConversationId: conversationId });
  const profileLink = resolveExternalLink(platform as ExternalLinkPlatform, { username });
  const linkWords = link?.kind === "chat" ? `Открыть чат на ${site}` : `Открыть профиль на ${site}`;
  const lifetime = money.lifetimeQuery.data ?? row;
  const tier = lifetime ? tierOf(lifetime.metrics.lifetime.scopeGrossAmountMills) : null;
  const facts = page === undefined ? [] : [
    page.isSubscriber ? (page.subscriptionExpiresAt ? `Подписан до ${formatDate(page.subscriptionExpiresAt)}` : "Подписан") : null,
    page.isSubscriber && page.autoRenew === false ? `без автопродления${page.autoRenewOffDetectedAt ? ` с ${formatDate(page.autoRenewOffDetectedAt)}` : ""}` : null,
    page.isSubscriber && page.subscriberSince ? `Подписан с ${formatDate(page.subscriberSince)}` : null,
    page.isFollower && page.followerSince ? `Фолловит с ${formatDate(page.followerSince)}` : null,
  ].filter((value): value is string => value !== null);
  const miss = (detail.data ?? row)?.accountLookupMissAt ?? null;
  const factsComing = page === undefined || (facts.length === 0 && miss === null && money.lifetimeQuery.isPending);

  return (
    <div className="fan-card">
      <PageHeader
        title={name?.label ?? nameOfList(location.state)}
        {...back}
        description={
          <span className="fan-line">
            <Link className="ui-link" to={buildFansRoute("paying", pageLabel)}>{pageLabel}</Link>
            {modelName && <span>{modelName}</span>}
            <span>{site}</span>
            {name?.handle && <span>@{name.handle}</span>}
            {fan?.createdAtExternal && <span>на площадке с {formatDate(fan.createdAtExternal, { includeYear: true })}</span>}
            {detail.data?.chargebackRisk && <ChargebackRiskBadge risk={detail.data.chargebackRisk} />}
          </span>
        }
        actions={
          <>
            {/* The full words in the label and the tooltip; on screen the short ones, and below 1360 px the icon alone
                (fans.css), so the back button, the name, this, the menu and the period stay one row. */}
            {link && (
              <a className="ui-btn fan-chat-link" href={link.url} target="_blank" rel="noreferrer" aria-label={linkWords} title={linkWords}>
                <ExternalLink size={16} strokeWidth={1.75} aria-hidden />
                <span>{link.kind === "chat" ? `Чат на ${site}` : `Профиль на ${site}`}</span>
              </a>
            )}
            <Menu
              items={[
                ...(link?.kind === "chat" ? [{ label: `Скопировать ссылку на чат ${site}`, onSelect: () => void copy(link.url, "chat") }] : []),
                ...(profileLink ? [{ label: `Скопировать ссылку на профиль ${site}`, onSelect: () => void copy(profileLink.url, "profile") }] : []),
              ]}
            />
          </>
        }
      />
      <div className="wb-content">
        <QueryNotice error={detail.isError} stale retry={detail.refetch} at={detail.dataUpdatedAt} />
        {factsComing ? <p className="fan-facts fan-wait"><Skeleton width={360} /></p> : (facts.length > 0 || tier || miss) && (
          <p className="fan-facts fan-line">
            {facts.map((fact) => <span key={fact}>{fact}</span>)}
            {tier && <span className="fan-tier">{tier}</span>}
            {miss && <span className="fan-dotted"><GoneMark missAt={miss} /> страница не видит аккаунт, проверено {formatDateTime(miss, { yearUnlessCurrent: true })}</span>}
          </p>
        )}

        <FanMoneyTiles money={money} pageLabel={pageLabel} platformName={site} period={period} row={row} last={(detail.data ?? row)?.lastTransaction ?? null} lastTransactionAt={page?.lastTransactionAt ?? null} waiting={page === undefined} />

        <div className="fan-card-grid">
          <div className="fan-card-main">
            <FanMoneyBreakdown money={money} period={period} pageLabel={pageLabel} platform={platform} platformUserId={platformUserId} />
            <FanChat
              pageLabel={pageLabel}
              platform={catalogPage?.platform ?? platform}
              conversationId={conversationId}
              waiting={conversationId === null && detail.data === undefined}
              owner={isOwner}
            />
          </div>
          <div className="fan-card-side">
            <FanNotes key={routeKey} pageLabel={pageLabel} platformUserId={platformUserId} routeKey={routeKey} principalId={user?.id ?? null} notes={page?.notes ?? null} />
            <FanOtherPages detail={money.lifetimeQuery} platform={platform} platformUserId={platformUserId} platformName={site} period={period} backTo={here} />
            <FanWorkedWith pageLabel={pageLabel} platformUserId={platformUserId} />
          </div>
        </div>

        <FanMemory pageLabel={pageLabel} platformUserId={platformUserId} platformName={platformWord} />
        <FanDossier key={routeKey} pageLabel={pageLabel} platformUserId={platformUserId} />
        <FanOperations pageLabel={pageLabel} platformUserId={platformUserId} offset={txOffset} onOffset={(next) => update({ txOffset: next === 0 ? null : String(next) }, { keepPosition: true })} />

        <div className="fan-folds">
          <HowItCounts>
            <p>За всё время и за период — после комиссии, по операциям этой страницы. Всего на {site} — по всем страницам {site}, которые вам видны.</p>
            <p>Уровень, как в расширении: по тому, что фан заплатил этой странице за всё время, до комиссии. Whale от $600, Top от $350, Prime от $150, Base от $50, Low от $25, Micro меньше.</p>
          </HowItCounts>
          <Disclosure summary="Подробнее">
            <p className="fan-sub">ID фана на площадке: {platformUserId}</p>
          </Disclosure>
        </div>
      </div>
    </div>
  );
}
