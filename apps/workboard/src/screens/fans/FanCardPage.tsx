import { usePrefetchQuery } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { ExternalLink } from "lucide-react";
import { toast } from "sonner";
import { pageFanDetailQuery, usePageFanDetail } from "@/screens/fans/data";
import { useAuthMe } from "@/screens/fans/frame";
import { KernelApiError } from "@/screens/fans/sdk";
import { useDashboardShell } from "@/screens/fans/frame";
import { useScreenPeriod } from "@agency_hub_core/ui/console/useScreenPeriod";
import { PLATFORM_WORD } from "@agency_hub_core/ui/console/PlatformBadge";
import { NoAnswerPanel, StatusPanel } from "@agency_hub_core/ui/console/StatusPanel";
import { QueryNotice } from "@agency_hub_core/ui/console/QueryNotice";
import { Disclosure } from "@agency_hub_core/ui/console/Disclosure";
import { PageHeader } from "@/screens/fans/frame";
import { RowMenu } from "@agency_hub_core/ui/console/RowMenu";
import { Skeleton } from "@agency_hub_core/ui/console/Skeleton";
import { formatDate, formatDateTime } from "@agency_hub_core/ui/format";
import { buildFansRoute, isSafeInAppPath, resolveFanProfileBackTarget } from "@agency_hub_core/ui/fanLinks";
import { listOffset } from "@agency_hub_core/ui/fanLinks";
import { PLATFORM_DISPLAY_NAME, resolveExternalLink, type ExternalLinkPlatform } from "@agency_hub_core/ui/console/platformUrls";
import { GoneMark } from "./FanCell.js";
import { ChargebackRiskBadge } from "./parts/ChargebackRiskBadge.js";
import { fanName, tierOf } from "./fanWords.js";
import { FanChat, FanDossier, FanMemory, FanOperations, FanOtherPages } from "./fan-card/FanBlocks.js";
import { FanMoneyBreakdown, FanMoneyTiles, useFanMoney } from "./fan-card/FanMoney.js";
import { FanWorkedWith } from "./fan-card/FanWorkedWith.js";
import { FanNotes } from "./fan-card/FanNotes.js";
import { useFanRow, useFollowerChat } from "./fan-card/useFanRow.js";
import { useListParams } from "./listParts.js";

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
  // As the old card: the router's own values, the same the note was always written with.
  const pageLabel = params.pageLabel ?? "";
  const platform = params.platform ?? "";
  const platformUserId = params.platformUserId ?? "";
  const location = useLocation();
  const navigate = useNavigate();
  const auth = useAuthMe();
  const owner = auth.data?.user.role === "owner";
  const principalId = auth.data?.user.id ?? null;
  const { findPageByLabel } = useDashboardShell();
  const catalogPage = findPageByLabel(pageLabel);
  const { key: period } = useScreenPeriod();
  const { search, update } = useListParams();
  const txOffset = listOffset(search.get("txOffset"));
  const backTo = resolveFanProfileBackTarget(location.state, pageLabel);
  const routeKey = `${pageLabel}\0${platform}\0${platformUserId}`;

  // Who he is and his money leave first (`usePrefetchQuery` asks while drawing): a section below asks before its page does.
  usePrefetchQuery(pageFanDetailQuery(pageLabel, platformUserId));
  const detail = usePageFanDetail(pageLabel, platformUserId);
  const money = useFanMoney(platform, platformUserId, pageLabel, period);
  const row = useFanRow({ pageLabel, platform, platformUserId });
  const needsFollower = platform === "fansly" && row.isSuccess && row.data === null;
  const follower = useFollowerChat(pageLabel, platformUserId, needsFollower);
  const conversationId = row.data?.conversation.platformConversationId
    ?? follower.data?.dm.platformConversationId
    ?? (platform === "onlyfans" && row.isSuccess ? platformUserId : null);
  const rowSettled = row.isSuccess && (!needsFollower || follower.isSuccess || follower.isError);

  const site = PLATFORM_DISPLAY_NAME[platform as ExternalLinkPlatform] ?? PLATFORM_WORD[platform as "fansly"] ?? platform;
  const here = `${location.pathname}${location.search}`;
  const back = hasRememberedReturn(location.state) ? <Link to={backTo} className="link fan-back">← Назад</Link> : null;

  if (!detail.data && detail.isError) {
    const missing = (detail.error instanceof KernelApiError && detail.error.status === 404);
    return (
      <div className="fan-screen">
        {back}
        {missing ? (
          <StatusPanel
            title={`Такого фана нет на ${pageLabel}`}
            description="Он мог удалить аккаунт или никогда не быть на этой странице."
            action={<button type="button" className="btn btn-sm" onClick={() => navigate(backTo)}>Назад к списку</button>}
          />
        ) : (
          <NoAnswerPanel retry={detail.refetch} />
        )}
      </div>
    );
  }

  const fan = detail.data?.fan;
  const page = detail.data?.page;
  if (fan !== undefined && fan.platform !== platform) {
    return (
      <div className="fan-screen">
        <StatusPanel title={`Такого фана нет на ${pageLabel}`} description="Он мог удалить аккаунт или никогда не быть на этой странице." action={<button type="button" className="btn btn-sm" onClick={() => navigate(backTo)}>Назад к списку</button>} />
      </div>
    );
  }
  const name = fan && fanName(fan);
  const username = fan ? fan.username : row.data?.fan.username ?? null;
  const modelName = page?.modelName ?? catalogPage?.modelName;
  const link = resolveExternalLink(platform as ExternalLinkPlatform, { username, platformConversationId: conversationId });
  const profileLink = resolveExternalLink(platform as ExternalLinkPlatform, { username });
  const linkWords = link?.kind === "chat" ? `Открыть чат на ${site}` : `Открыть профиль на ${site}`;
  const tier = money.lifetimeQuery.data ? tierOf(money.lifetimeQuery.data.metrics.lifetime.scopeGrossAmountMills) : null;
  const facts = page === undefined ? [] : [
    page.isSubscriber ? (page.subscriptionExpiresAt ? `Подписан до ${formatDate(page.subscriptionExpiresAt)}` : "Подписан") : null,
    page.isSubscriber && page.autoRenew === false ? `без автопродления${page.autoRenewOffDetectedAt ? ` с ${formatDate(page.autoRenewOffDetectedAt)}` : ""}` : null,
    page.isSubscriber && page.subscriberSince ? `Подписан с ${formatDate(page.subscriberSince)}` : null,
    page.isFollower && page.followerSince ? `Фолловит с ${formatDate(page.followerSince)}` : null,
  ].filter((value): value is string => value !== null);
  const miss = row.data?.accountLookupMissAt ?? null;
  const factsComing = page === undefined || (facts.length === 0 && miss === null && money.lifetimeQuery.isPending);

  return (
    <div className="fan-screen fan-card-screen">
      <PageHeader
        title={name?.label ?? nameOfList(location.state)}
        {...(hasRememberedReturn(location.state) ? { back: { to: backTo, label: "Фаны" } } : {})}
        description={
          <span className="fan-head-line">
            <Link className="fan-link" to={buildFansRoute("paying", pageLabel)}>{pageLabel}</Link>
            {modelName && <span>{modelName}</span>}
            <span>{PLATFORM_WORD[platform as "fansly"] ?? platform}</span>
            {name?.handle && <span>@{name.handle}</span>}
            {fan?.createdAtExternal && <span>на площадке с {formatDate(fan.createdAtExternal, { includeYear: true })}</span>}
            {detail.data?.chargebackRisk && <ChargebackRiskBadge risk={detail.data.chargebackRisk} />}
          </span>
        }
        actions={
          <>
            {/* The full words in the label and the tooltip; on screen the short ones, and below 1360 px the icon alone
                (fans.css), so the back button, the name, this, the menu and the period stay one 72 px row. */}
            {link && (
              <a
                className="btn fan-chat-link"
                href={link.url}
                target="_blank"
                rel="noreferrer"
                aria-label={linkWords}
                title={linkWords}
              >
                <ExternalLink size={16} aria-hidden="true" />
                <span className="fan-chat-words">{link.kind === "chat" ? `Чат на ${site}` : `Профиль на ${site}`}</span>
              </a>
            )}
            <RowMenu
              label="Ещё"
              items={[
                ...(link?.kind === "chat" ? [{ label: `Скопировать ссылку на чат ${site}`, onSelect: () => void copy(link.url, "chat") }] : []),
                ...(profileLink ? [{ label: `Скопировать ссылку на профиль ${site}`, onSelect: () => void copy(profileLink.url, "profile") }] : []),
              ]}
            />
          </>
        }
      />
      <QueryNotice error={detail.isError} stale retry={detail.refetch} at={detail.dataUpdatedAt} />
      {factsComing ? <p className="fan-facts fan-wait"><Skeleton width={360} /></p> : (facts.length > 0 || tier || miss) && (
        <p className="fan-facts">
          {facts.map((fact, index) => <span key={index}>{fact}</span>)}
          {tier && <span className="fan-tier">{tier}</span>}
          {miss && <span className="fan-facts-gone"><GoneMark missAt={miss} /> страница не видит аккаунт, проверено {formatDateTime(miss, { yearUnlessCurrent: true })}</span>}
        </p>
      )}

      <FanMoneyTiles money={money} pageLabel={pageLabel} platformName={site} period={period} row={row.data} lastTransactionAt={page?.lastTransactionAt ?? null} waiting={page === undefined} />

      <div className="fan-card-grid">
        <div className="fan-card-main">
          <FanMoneyBreakdown money={money} period={period} pageLabel={pageLabel} platform={platform} platformUserId={platformUserId} />
          <FanChat
            pageLabel={pageLabel}
            platform={catalogPage?.platform ?? platform}
            conversationId={conversationId}
            rowState={{ isError: row.isError, settled: rowSettled || row.isError, refetch: row.refetch }}
            owner={owner}
          />
        </div>
        <div className="fan-card-side">
          <FanNotes key={routeKey} pageLabel={pageLabel} platformUserId={platformUserId} routeKey={routeKey} principalId={principalId} notes={page?.notes ?? null} />
          <FanOtherPages detail={money.lifetimeQuery} platform={platform} platformUserId={platformUserId} platformName={site} period={period} backTo={here} />
          <FanWorkedWith pageLabel={pageLabel} platformUserId={platformUserId} />
        </div>
      </div>

      <FanMemory pageLabel={pageLabel} platformUserId={platformUserId} platformName={(value) => PLATFORM_WORD[value as "fansly"] ?? value} />
      <FanDossier key={routeKey} pageLabel={pageLabel} platformUserId={platformUserId} />
      <FanOperations pageLabel={pageLabel} platformUserId={platformUserId} offset={txOffset} onOffset={(next) => update({ txOffset: next === 0 ? null : String(next) }, { keepPosition: true })} />

      <div className="help-row">
        <Disclosure>
          <p>За всё время и за период — после комиссии, по операциям этой страницы. Всего на {site} — по всем страницам {site}, которые вам видны.</p>
          <p>Уровень, как в расширении: по тому, что фан заплатил этой странице за всё время, до комиссии. Whale от $600, Top от $350, Prime от $150, Base от $50, Low от $25, Micro меньше.</p>
        </Disclosure>
        <Disclosure label="Подробнее">
          <p>ID фана на площадке: <span className="tabular-nums text-text-primary">{platformUserId}</span></p>
        </Disclosure>
      </div>
    </div>
  );
}
