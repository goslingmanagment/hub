import { useMemo, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router";
import { usePageSpenderAutoList } from "@/screens/fans/data";
import { Button, Checkbox, EmptyState, LinkButton } from "@agency_hub_core/ui";
import { KernelApiError } from "@agency_hub_core/ui/hubClient";
import { useListParams } from "@agency_hub_core/ui/listParams";
import { useScreenPeriod } from "@agency_hub_core/ui/useScreenPeriod";
import { formatCount, formatDate, formatDateTime, formatMills } from "@agency_hub_core/look/format";
import { buildFanProfileNavigation, buildFansRoute, listOffset } from "@agency_hub_core/ui/fanLinks";
import { ruPlural } from "@agency_hub_core/look/plural";
import { isPlainRowClick } from "@agency_hub_core/ui/rowClick";
import { bucketAmount, copyFanNames } from "./copyFanNames.js";
import { fanAhead } from "./fanAhead.js";
import { FanCell, GoneMark } from "./FanCell.js";
import { fanName, periodColumn, spenderPeriodOf } from "./fanWords.js";
import { PageHeader, useFanPage } from "./frame.js";
import { EmptyRow, LIST_LIMIT, ListBody, ListGate, ListTable, PastTheEnd } from "./listParts.js";
import { SearchInput } from "./parts/SearchInput.js";

/** One list by the sum spent: its fans, and their names to copy (§7). */
export function BySpendListPage() {
  const { page, item: pageItem } = useFanPage();
  const pageLabel = page ?? "";
  const fansly = pageItem?.platform === "fansly";
  const { bucketKey = "" } = useParams<{ bucketKey: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const { key } = useScreenPeriod();
  const period = spenderPeriodOf(key);
  const { search, update } = useListParams();
  const query = search.get("query") ?? "";
  const followersOnly = fansly && search.get("followersOnly") === "true";
  const offset = listOffset(search.get("offset"));
  const [copying, setCopying] = useState(false);

  const params = useMemo(() => ({
    limit: LIST_LIMIT,
    offset,
    period,
    ...(query ? { query } : {}),
    ...(followersOnly ? { excludeNonFollowers: true } : {}),
  }), [followersOnly, offset, period, query]);
  const list = usePageSpenderAutoList(pageLabel, bucketKey, params, { enabled: pageLabel.length > 0 && bucketKey.length > 0 });
  const bucket = list.data?.bucket;
  const amount = bucket ? bucketAmount(bucket) : null;
  // Another search or place of the list: the rows of the answer before stay, pale.
  const waiting = list.isPlaceholderData;
  const here = `${location.pathname}${location.search}`;
  const listsRoute = buildFansRoute("by-spend", pageLabel, { period: key === "all" ? null : key });

  const copy = (
    <Button
      loading={copying}
      disabled={list.data?.total === 0}
      onClick={() => {
        if (!amount) return;
        setCopying(true);
        void copyFanNames({ pageLabel, bucketKey, bucketLabel: amount, period, query, followersOnly }).finally(() => setCopying(false));
      }}
    >
      {copying ? "Копируем…" : "Скопировать имена"}
    </Button>
  );

  if (list.error instanceof KernelApiError && !list.data && (list.error.status === 400 || list.error.status === 404)) {
    return (
      <>
        <PageHeader />
        <div className="wb-content"><EmptyState title="Такого списка нет" action={<LinkButton size="sm" to={listsRoute}>К спискам</LinkButton>} /></div>
      </>
    );
  }
  const { items = [], total = 0 } = list.data ?? {};
  const platform = list.data?.page.platform ?? "fansly";
  const columns = fansly ? 6 : 5;

  return (
    <>
      <PageHeader
        title={amount ? `${amount} · ${pageLabel}` : undefined}
        description={bucket ? `${periodColumn(key)}, до комиссии.${fansly ? ` На Fansly этот список называется ${bucket.label}.` : ""}` : undefined}
        actions={bucket ? copy : undefined}
      />
      <div className="wb-content">
        <div className="fan-toolbar">
          <div className="fan-filters">
            {fansly && <Checkbox checked={followersOnly} onChange={(checked) => update({ followersOnly: checked ? "true" : null })} label="Только фолловеры" />}
          </div>
          <SearchInput value={query} onChange={(value) => update({ query: value || null })} placeholder="Найти фана" />
        </div>
        <ListGate query={list} columns={6}>
          <p className="fan-sub">{formatCount(total)} {ruPlural(total, "фан", "фана", "фанов")}</p>
          <ListTable label="Фаны списка" refreshing={list.isFetching} offset={offset} total={total} onOffset={(next) => update({ offset: next })}>
            <thead>
              <tr>
                <th scope="col">Фан</th>
                <th scope="col">Подписка</th>
                {fansly && <th scope="col">Фолловит</th>}
                <th scope="col" className="ui-table__num">После комиссии</th>
                <th scope="col" className="ui-table__num">До комиссии</th>
                <th scope="col">Последняя покупка</th>
              </tr>
            </thead>
            <ListBody waiting={waiting}>
              {items.length === 0 && (offset > 0
                ? <PastTheEnd colSpan={columns} onBack={() => update({ offset: null })} />
                : query
                  ? <EmptyRow colSpan={columns} title={`По запросу «${query}» никого нет.`} action={<Button size="sm" onClick={() => update({ query: null })}>Сбросить поиск</Button>} />
                  : <EmptyRow colSpan={columns} title="В этом списке фанов нет." />)}
              {items.map((item) => {
                const name = fanName(item.fan);
                const nav = buildFanProfileNavigation(pageLabel, platform, item.fan.platformUserId, here, name.label);
                const to = `${nav.to}?${new URLSearchParams({ period: key })}`;
                return (
                  <tr key={item.fan.platformUserId} className="ui-table__row--link" {...fanAhead(pageLabel, platform, item.fan.platformUserId, key)} onClick={(event) => { if (isPlainRowClick(event)) navigate(to, { state: nav.state }); }}>
                    <td><FanCell name={name.label} to={to} state={nav.state} handle={name.handle} marks={<GoneMark missAt={item.accountLookupMissAt} />} /></td>
                    <td>
                      {item.subscriptionStatus === "active"
                        ? (item.subscriptionExpiresAt ? `Подписан до ${formatDate(item.subscriptionExpiresAt)}` : "Подписан")
                        : item.subscriptionStatus === "expired"
                          ? (item.lastSubscriptionEndedAt ? `Подписка кончилась ${formatDate(item.lastSubscriptionEndedAt)}` : "Подписка кончилась")
                          : <span className="ui-muted">Без подписки</span>}
                    </td>
                    {fansly && <td className={item.isFollower ? undefined : "ui-table__muted"}>{item.isFollower ? "Фолловит" : "—"}</td>}
                    <td className="ui-table__num">{formatMills(item.creatorNetAmountMills)}</td>
                    <td className="ui-table__num ui-table__muted">{formatMills(item.grossAmountMills)}</td>
                    <td>{item.lastTransactionAt ? formatDateTime(item.lastTransactionAt, { yearUnlessCurrent: true }) : "—"}</td>
                  </tr>
                );
              })}
            </ListBody>
          </ListTable>
        </ListGate>
      </div>
    </>
  );
}
