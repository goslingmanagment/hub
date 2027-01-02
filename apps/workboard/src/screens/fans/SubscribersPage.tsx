import { useMemo } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { usePageSubscribers } from "@/screens/fans/data";
import { Badge, Button, Checkbox, Notice, Segmented } from "@agency_hub_core/ui";
import { useListParams } from "@agency_hub_core/ui/listParams";
import { daysRemaining, formatCount, formatDate, formatDateTime, formatUsdFromCents } from "@agency_hub_core/look/format";
import { buildFanProfileNavigation, listOffset, safeBackTo, subscriberFilter, type SubscriberFilter } from "@agency_hub_core/ui/fanLinks";
import { ruPlural } from "@agency_hub_core/look/plural";
import { isPlainRowClick } from "@agency_hub_core/ui/rowClick";
import { fanAhead } from "./fanAhead.js";
import { FanCell } from "./FanCell.js";
import { daysLeftWords, fanName, isNewWithinDay } from "./fanWords.js";
import { PageHeader, useFanPage, useViewerOfapi } from "./frame.js";
import { EmptyRow, HowItCounts, LIST_LIMIT, ListBody, ListGate, ListTable, PastTheEnd, useKept } from "./listParts.js";
import { SearchInput } from "./parts/SearchInput.js";

type SubscriberCounts = NonNullable<NonNullable<ReturnType<typeof usePageSubscribers>["data"]>["counts"]>;

const SEGMENTS: ReadonlyArray<{ value: SubscriberFilter; label: string; count: keyof SubscriberCounts; params: { paid?: boolean; expiringWithinDays?: number; startedWithinHours?: number; autoRenew?: boolean } }> = [
  { value: "all", label: "Все", count: "all", params: {} },
  { value: "paid", label: "Платные", count: "paid", params: { paid: true } },
  { value: "free", label: "Бесплатные", count: "free", params: { paid: false } },
  { value: "expiring7d", label: "Кончаются за 7 дней", count: "expiring", params: { expiringWithinDays: 7 } },
  { value: "new24h", label: "Новые за 24 ч", count: "started", params: { startedWithinHours: 24 } },
  { value: "norenew", label: "Без автопродления", count: "notRenewing", params: { autoRenew: false } },
];

function subscribersWord(count: number): string {
  return `${formatCount(count)} ${ruPlural(count, "подписчик", "подписчика", "подписчиков")}`;
}

/**
 * «Подписчики» of one page: who is subscribed now, whose subscription ends, who
 * switched renewal off. A list for now: no period (design/screens/fans-page.md §3).
 */
export function SubscribersPage() {
  const { page, item } = useFanPage();
  const pageLabel = page ?? "";
  const location = useLocation();
  const navigate = useNavigate();
  const ofapi = useViewerOfapi();
  const { search, update } = useListParams();
  const segment = subscriberFilter(search.get("filter"));
  const noRenew = segment === "expiring7d" && search.get("norenew") === "1";
  const query = search.get("query") ?? "";
  const offset = listOffset(search.get("offset"));

  const params = useMemo(() => ({
    limit: LIST_LIMIT,
    offset,
    query: query || undefined,
    ...SEGMENTS.find((one) => one.value === segment)!.params,
    ...(noRenew ? { autoRenew: false } : {}),
  }), [noRenew, offset, query, segment]);
  const list = usePageSubscribers(pageLabel, params, { suppressGlobalError: true });
  // Another segment, search or place of the list: the rows of the answer before stay, pale.
  const waiting = list.isPlaceholderData;
  const answer = waiting ? undefined : list.data;
  // The page's, whichever segment the answer is of.
  const counts = list.data?.counts;

  const platform = item?.platform ?? list.data?.page.platform ?? "fansly";
  const frozen = platform === "onlyfans" && ofapi === "off";
  const lastSync = list.data?.page.lastLightSyncAt ?? null;
  const narrowed = segment !== "all" || query !== "";
  const backTo = search.has("backTo") ? safeBackTo(search) : null;
  const here = `${location.pathname}${location.search}`;

  const countLine = useKept((() => {
    if (!answer) return "";
    if (!counts) return "Общее число недоступно";
    if (offset > 0 && answer.items.length === 0) return `Всего ${subscribersWord(counts.all)}`;
    if (narrowed) return `Найдено ${formatCount(answer.total)} из ${formatCount(counts.all)}`;
    return `${subscribersWord(counts.all)} · сначала те, у кого подписка кончится раньше`;
  })(), waiting);

  return (
    <>
      <PageHeader fresh={lastSync ? { at: lastSync, onRefresh: () => void list.refetch(), refreshing: list.isFetching && !list.isLoading } : undefined} />
      <div className="wb-content">
        {frozen && (
          <Notice tone="off" title="OnlyFans API выключен с 1 ноября.">
            Полного обхода подписок нет: список — на 1 ноября плюс те, кого Hub заметил в ленте ChatSpace. Даты окончания могли устареть.
          </Notice>
        )}
        {!frozen && list.data?.syncDelayed && (
          <Notice tone="warning" role="status" title="Список подписчиков обновляется с задержкой.">
            Не удалось сверить подписки с OnlyFans. Новые подписки и продления могут ещё не отображаться.
          </Notice>
        )}
        <div className="fan-filters">
          <Segmented
            label="Подписчики"
            value={segment}
            onChange={(next) => update({ filter: next === "all" ? null : next, norenew: null })}
            options={SEGMENTS.map((one) => ({ value: one.value, label: one.label, count: counts?.[one.count] }))}
          />
          {segment === "expiring7d" && (
            <Checkbox checked={noRenew} onChange={(checked) => update({ norenew: checked ? "1" : null })} label="Только без автопродления" />
          )}
        </div>
        {/* Outside the gate: the field is there before the list and after a refusal, whatever is typed in it. */}
        <div className="fan-toolbar">
          <p className="fan-sub">{countLine}{backTo && <> · <Link className="ui-link" to={backTo}>← Назад</Link></>}</p>
          <SearchInput value={query} onChange={(value) => update({ query: value || null })} placeholder="Найти подписчика" />
        </div>
        <ListGate query={list} columns={6}>
          <ListTable label="Подписчики" refreshing={list.isFetching} offset={offset} total={list.data?.total ?? 0} onOffset={(next) => update({ offset: next })}>
            <thead>
              <tr>
                <th scope="col">Фан</th>
                <th scope="col">Подписан с</th>
                <th scope="col">Подписан до</th>
                <th scope="col">Автопродление</th>
                <th scope="col" className="ui-table__num">Потратил за всё время</th>
                <th scope="col">Последняя покупка</th>
              </tr>
            </thead>
            <ListBody waiting={waiting}>
              {list.data && list.data.items.length === 0 && (offset > 0
                ? <PastTheEnd colSpan={6} onBack={() => update({ offset: null })} />
                : narrowed
                  ? <EmptyRow colSpan={6} title={`На ${pageLabel} под этот фильтр подписчиков нет.`} action={<Button size="sm" onClick={() => update({ filter: null, norenew: null, query: null })}>Показать всех</Button>} />
                  : <EmptyRow colSpan={6} title={`На ${pageLabel} подписчиков пока нет.`} />)}
              {list.data?.items.map((sub) => {
                const name = fanName(sub);
                const nav = buildFanProfileNavigation(pageLabel, platform, sub.platformUserId, here, name.label);
                const ended = sub.endsAt !== null && new Date(sub.endsAt).getTime() < Date.now();
                return (
                  <tr
                    key={sub.platformSubscriptionId}
                    className="ui-table__row--link"
                    {...fanAhead(pageLabel, platform, sub.platformUserId)}
                    onClick={(event) => {
                      if (isPlainRowClick(event)) navigate(nav.to, { state: nav.state });
                    }}
                  >
                    <td>
                      <FanCell
                        name={name.label}
                        to={nav.to}
                        state={nav.state}
                        handle={name.handle}
                        marks={isNewWithinDay(sub.startedAt) ? <Badge>Новый</Badge> : null}
                        note={sub.subscriptionTierName}
                      />
                    </td>
                    <td>{sub.startedAt ? formatDate(sub.startedAt) : "—"}</td>
                    <td>
                      {sub.endsAt === null ? "—" : ended ? (
                        <span>кончилась {formatDate(sub.endsAt)}</span>
                      ) : (
                        <>
                          <div>{formatDate(sub.endsAt)}</div>
                          <div className="fan-sub">{daysLeftWords(daysRemaining(sub.endsAt))}</div>
                        </>
                      )}
                    </td>
                    <td>
                      {sub.autoRenew === null ? "—" : sub.autoRenew ? "Вкл." : (
                        <>
                          <div>Выкл.</div>
                          {sub.autoRenewOffDetectedAt && <div className="fan-sub">с {formatDate(sub.autoRenewOffDetectedAt, { includeYear: true })}</div>}
                        </>
                      )}
                    </td>
                    <td className="ui-table__num">{formatUsdFromCents(sub.totalSpentCents)}</td>
                    <td>{sub.lastTransactionAt ? formatDateTime(sub.lastTransactionAt, { yearUnlessCurrent: true }) : "—"}</td>
                  </tr>
                );
              })}
            </ListBody>
          </ListTable>
        </ListGate>
        <HowItCounts>
          <p>Список — текущие подписки, которые сохранил Hub; он не зависит от периода дохода.</p>
          <p>Платные — фан оплатил текущий период подписки. Бесплатные — бесплатная или пробная подписка: покупки в чате такой фан может делать.</p>
          <p>Кончаются за 7 дней — подписки с известной датой окончания в ближайшие 7 дней. Без автопродления — фан явно выключил продление.</p>
          <p>Потратил за всё время — после комиссии, на этой странице.</p>
        </HowItCounts>
      </div>
    </>
  );
}
