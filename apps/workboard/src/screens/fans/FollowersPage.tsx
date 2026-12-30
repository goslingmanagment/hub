import { useMemo } from "react";
import { useLocation, useNavigate } from "react-router";
import { usePageFollowers } from "@/screens/fans/data";
import { Badge, Button, Segmented, StatusDot } from "@agency_hub_core/ui";
import { useListParams } from "@agency_hub_core/ui/listParams";
import { formatAgo, formatCount, formatDate, formatDateTime, formatUsdFromCents } from "@agency_hub_core/look/format";
import { buildFanProfileNavigation, listOffset } from "@agency_hub_core/ui/fanLinks";
import { ruPlural } from "@agency_hub_core/look/plural";
import { isPlainRowClick } from "@agency_hub_core/ui/rowClick";
import { fanAhead } from "./fanAhead.js";
import { FanCell } from "./FanCell.js";
import { fanName, isNewWithinDay, subscriptionWords } from "./fanWords.js";
import { PageHeader, useFanPage } from "./frame.js";
import { EmptyRow, HowItCounts, LIST_LIMIT, ListBody, ListGate, ListTable, PastTheEnd, useKept } from "./listParts.js";
import { SearchInput } from "./parts/SearchInput.js";

const ACTIVE_WINDOW_MINUTES = 120;

type Segment = "all" | "new24h" | "unmessaged" | "active" | "subscribers";
const SEGMENTS: ReadonlyArray<{ value: Segment; label: string }> = [
  { value: "all", label: "Все" },
  { value: "new24h", label: "Новые за 24 ч" },
  { value: "unmessaged", label: "Без переписки" },
  { value: "active", label: "Онлайн за 2 ч" },
  { value: "subscribers", label: "Подписчики" },
];

function unread(count: number): string {
  return `${count} ${ruPlural(count, "непрочитанное", "непрочитанных", "непрочитанных")}`;
}

/** «Фолловеры» of one Fansly page: who follows it, who is new, whom nobody wrote yet (§4). */
export function FollowersPage() {
  const { page, item } = useFanPage();
  const pageLabel = page ?? "";
  const location = useLocation();
  const navigate = useNavigate();
  const { search, update } = useListParams();
  const raw = search.get("filter");
  const segment: Segment = SEGMENTS.some((one) => one.value === raw) ? raw as Segment : "all";
  const query = search.get("query") ?? "";
  const offset = listOffset(search.get("offset"));

  const params = useMemo(() => ({
    limit: LIST_LIMIT,
    offset,
    ...(query ? { query } : {}),
    ...(segment === "new24h" ? { followedWithinHours: 24 } : {}),
    ...(segment === "unmessaged" ? { dmStatus: "none" as const } : {}),
    ...(segment === "active" ? { activeWithinMinutes: ACTIVE_WINDOW_MINUTES } : {}),
    ...(segment === "subscribers" ? { subscriber: true } : {}),
  }), [offset, query, segment]);
  const list = usePageFollowers(pageLabel, params);
  const narrowed = segment !== "all" || query !== "";
  const here = `${location.pathname}${location.search}`;
  const lastFollowerSync = list.data?.page.lastFollowerSyncAt ?? item?.lastLightSyncAt ?? null;
  const total = list.data?.total ?? 0;
  // Another segment, search or place of the list: the rows of the answer before stay, pale, until its own come.
  const waiting = list.isPlaceholderData;
  const countLine = useKept(!list.data ? "" : narrowed ? `Найдено: ${formatCount(total)}` : `${formatCount(total)} ${ruPlural(total, "фолловер", "фолловера", "фолловеров")}`, waiting);

  return (
    <>
      <PageHeader fresh={lastFollowerSync ? { at: lastFollowerSync, onRefresh: () => void list.refetch(), refreshing: list.isFetching && !list.isLoading } : undefined} />
      <div className="wb-content">
        <div className="fan-toolbar">
          <Segmented label="Фолловеры" value={segment} onChange={(next) => update({ filter: next === "all" ? null : next })} options={SEGMENTS} />
          <SearchInput value={query} delayMs={160} onChange={(value) => update({ query: value || null })} placeholder="Найти фолловера" />
        </div>
        <ListGate query={list} columns={6}>
          <p className="fan-sub">{countLine}</p>
          <ListTable label="Фолловеры" refreshing={list.isFetching} offset={offset} total={total} onOffset={(next) => update({ offset: next })}>
            <thead>
              <tr>
                <th scope="col">Фан</th>
                <th scope="col">Фолловит с</th>
                <th scope="col">Подписка</th>
                <th scope="col" className="ui-table__num">Потратил за всё время</th>
                <th scope="col">Переписка</th>
                <th scope="col">Активность</th>
              </tr>
            </thead>
            <ListBody waiting={waiting}>
              {list.data && list.data.items.length === 0 && (offset > 0
                ? <PastTheEnd colSpan={6} onBack={() => update({ offset: null })} />
                : narrowed
                  ? <EmptyRow colSpan={6} title={`На ${pageLabel} под этот фильтр фолловеров нет.`} action={<Button size="sm" onClick={() => update({ filter: null, query: null })}>Показать всех</Button>} />
                  : <EmptyRow colSpan={6} title={`На ${pageLabel} фолловеров пока нет.`} />)}
              {list.data?.items.map((follower) => {
                const name = fanName(follower);
                const nav = buildFanProfileNavigation(pageLabel, list.data!.page.platform, follower.platformUserId, here, name.label);
                const fresh = isNewWithinDay(follower.followedAt);
                const sub = subscriptionWords({
                  status: follower.isSubscriber ? "active" : "never",
                  expiresAt: follower.subscriptionExpiresAt,
                  autoRenew: follower.autoRenew,
                });
                const dm = follower.dm;
                return (
                  <tr key={follower.platformUserId} className="ui-table__row--link" {...fanAhead(pageLabel, list.data!.page.platform, follower.platformUserId)} onClick={(event) => { if (isPlainRowClick(event)) navigate(nav.to, { state: nav.state }); }}>
                    <td>
                      <FanCell name={name.label} to={nav.to} state={nav.state} handle={name.handle} marks={fresh ? <Badge>Новый</Badge> : null} />
                    </td>
                    <td>{fresh ? formatDateTime(follower.followedAt) : formatDate(follower.followedAt)}</td>
                    <td>
                      {follower.isSubscriber ? (
                        <>
                          <div>{sub.first}</div>
                          {follower.autoRenew === false && follower.autoRenewOffDetectedAt
                            ? <div className="fan-sub">без автопродления с {formatDate(follower.autoRenewOffDetectedAt)}</div>
                            : sub.second && <div className="fan-sub">{sub.second}</div>}
                        </>
                      ) : <span className="ui-muted">Не подписан</span>}
                    </td>
                    <td className="ui-table__num">
                      <div className={follower.totalSpentCents === 0 ? "ui-muted" : undefined}>{formatUsdFromCents(follower.totalSpentCents)}</div>
                      {follower.totalSpentCents > 0 && follower.lastTransactionAt && <div className="fan-sub">{formatAgo(follower.lastTransactionAt)}</div>}
                    </td>
                    <td className="fan-dm">
                      {dm.hasConversation ? (
                        <>
                          <div>
                            {dm.unreadCount > 0 ? unread(dm.unreadCount) : "Есть переписка"}
                            {dm.lastMessageAt && `, ${formatAgo(dm.lastMessageAt)}`}
                          </div>
                          {dm.lastMessagePreview && <div className="fan-sub fan-preview" title={dm.lastMessagePreview}>{dm.lastMessagePreview}</div>}
                        </>
                      ) : <span className="ui-muted">Нет переписки</span>}
                    </td>
                    <td>
                      {follower.presence.status === "active_now"
                        ? <span className="fan-dotted"><StatusDot tone="success" />Онлайн</span>
                        : follower.presence.status === "recently_active"
                          ? "Недавно"
                          : follower.presence.lastSeenAt ? formatAgo(follower.presence.lastSeenAt) : <span className="ui-muted">Нет данных</span>}
                    </td>
                  </tr>
                );
              })}
            </ListBody>
          </ListTable>
        </ListGate>
        <HowItCounts>
          <p>Список — фолловеры, которых сохранил Hub.</p>
          <p>Без переписки — в Hub нет записанного диалога с фаном. Онлайн за 2 ч — у фана был сигнал активности в последние 120 минут.</p>
          <p>Писать отсюда нельзя: это делает чаттер в расширении.</p>
        </HowItCounts>
      </div>
    </>
  );
}
