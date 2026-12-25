import { hubEntryHref } from "@agency_hub_core/ui/sites";
import { useLocation, useNavigate } from "react-router";
import { Segmented, cx } from "@agency_hub_core/ui";
import { useListParams } from "@agency_hub_core/ui/listParams";
import { formatCount, formatDateTime, formatMills } from "@agency_hub_core/look/format";
import { buildFanProfileNavigation, listOffset } from "@agency_hub_core/ui/fanLinks";
import { ruPlural } from "@agency_hub_core/look/plural";
import { isPlainRowClick } from "@agency_hub_core/ui/rowClick";
import { usePageDeletedFans, useSpenders } from "@/screens/fans/data";
import { useMe } from "@/shared/useMe";
import { fanAhead } from "./fanAhead.js";
import { FanCell } from "./FanCell.js";
import { fanName, lastPurchaseKind } from "./fanWords.js";
import { PageHeader, useFanPage, useViewerOfapi } from "./frame.js";
import { EmptyRow, LIST_LIMIT, ListBody, ListGate, ListTable, PastTheEnd } from "./listParts.js";

type Reason = "deleted" | "hidden";

function joinNames(values: Array<string | null>, exclude: string | null): string | null {
  const unique = [...new Set(values.filter((value): value is string => Boolean(value) && value !== exclude))];
  return unique.length > 0 ? unique.join(" / ") : null;
}

function accountsWord(count: number): string {
  return `${formatCount(count)} ${ruPlural(count, "аккаунт", "аккаунта", "аккаунтов")}`;
}

/**
 * «Ушли»: who deleted the account, and who the page no longer sees, and what they
 * brought. A deleted account has no card: its rows open nothing (§5).
 */
export function GonePage() {
  const { page, item } = useFanPage();
  const pageLabel = page ?? "";
  const platform = item?.platform ?? "fansly";
  const { search, update } = useListParams();
  const reason: Reason = search.get("reason") === "hidden" ? "hidden" : "deleted";
  const offset = listOffset(search.get("offset"));
  const deleted = usePageDeletedFans(pageLabel, { limit: LIST_LIMIT, offset }, { enabled: pageLabel.length > 0 && reason === "deleted" });
  const deletedCount = usePageDeletedFans(pageLabel, { limit: 1 }, { enabled: pageLabel.length > 0 });
  const hidden = useSpenders({
    scope: "page", pageLabel, period: "lifetime", limit: LIST_LIMIT, offset, sortBy: "lifetimeCreatorNetAmountMills", sortDir: "desc", accountLookupMissed: true,
  }, { enabled: pageLabel.length > 0 && reason === "hidden" });

  const onOffset = (next: string | null) => update({ offset: next });

  return (
    <>
      <PageHeader />
      <div className="wb-content">
        <div className="fan-filters">
          <Segmented
            label="Почему ушли"
            value={reason}
            onChange={(next) => update({ reason: next === "deleted" ? null : next })}
            options={[
              { value: "deleted", label: "Удалили аккаунт", count: deletedCount.data?.total },
              { value: "hidden", label: "Не видны странице", count: hidden.data?.total },
            ]}
          />
        </div>
        {reason === "deleted"
          ? <DeletedList pageLabel={pageLabel} offset={offset} query={deleted} onOffset={onOffset} />
          : <HiddenList pageLabel={pageLabel} platform={platform} offset={offset} query={hidden} onOffset={onOffset} />}
      </div>
    </>
  );
}

function DeletedList({ pageLabel, offset, query, onOffset }: {
  pageLabel: string;
  offset: number;
  query: ReturnType<typeof usePageDeletedFans>;
  onOffset: (offset: string | null) => void;
}) {
  const { isOwner } = useMe();
  const { items = [], total = 0 } = query.data ?? {};
  return (
    <ListGate query={query} columns={5}>
      <div className="fan-toolbar">
        <p className="fan-sub">
          {accountsWord(total)}. Даты показывают, когда Hub заметил удаление, а не точное время. Операции этих фанов остаются в истории.
        </p>
        {/* «Операции» is Hub's, the owner's: on the console's name, signed in on the way. */}
        {isOwner && <a className="ui-link" href={hubEntryHref(window.location.origin, `/money/transactions?${new URLSearchParams({ page: pageLabel })}`)}>Все операции страницы</a>}
      </div>
      <ListTable label="Удалили аккаунт" refreshing={query.isPlaceholderData} offset={offset} total={total} onOffset={onOffset}>
        <thead>
          <tr>
            <th scope="col">Фан</th>
            <th scope="col">Другие имена</th>
            <th scope="col" className="ui-table__num">Потратил за всё время</th>
            <th scope="col">Замечено</th>
            <th scope="col">Последняя проверка</th>
          </tr>
        </thead>
        <ListBody waiting={query.isPlaceholderData}>
          {items.length === 0 && (offset > 0
            ? <PastTheEnd colSpan={5} onBack={() => onOffset(null)} />
            : <EmptyRow colSpan={5} title={`На ${pageLabel} удалённых аккаунтов не найдено.`} />)}
          {items.map((item) => {
            const label = item.latestKnownLabel ?? `Удалённый аккаунт · ${item.platformUserId.slice(-8)}`;
            const others = joinNames([item.pageAlias, item.displayName, item.username, item.latestHistoricalPageAlias, item.latestHistoricalUsername], item.latestKnownLabel);
            return (
              <tr key={item.platformUserId}>
                <td><FanCell name={label} title={`Номер на площадке: ${item.platformUserId}`} /></td>
                <td className={others ? undefined : "ui-table__muted"}>{others ?? "—"}</td>
                <td className={cx("ui-table__num", item.totalCreatorNetMills === 0 && "ui-table__muted")}>{formatMills(item.totalCreatorNetMills)}</td>
                <td>{formatDateTime(item.deletedDetectedAt, { yearUnlessCurrent: true })}</td>
                <td className={item.deletedLastDetectedAt ? undefined : "ui-table__muted"}>{item.deletedLastDetectedAt ? formatDateTime(item.deletedLastDetectedAt, { yearUnlessCurrent: true }) : "—"}</td>
              </tr>
            );
          })}
        </ListBody>
      </ListTable>
    </ListGate>
  );
}

function HiddenList({ pageLabel, platform, offset, query, onOffset }: {
  pageLabel: string;
  platform: string;
  offset: number;
  query: ReturnType<typeof useSpenders>;
  onOffset: (offset: string | null) => void;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const ofapi = useViewerOfapi();
  const { items = [], total = 0 } = query.data ?? {};
  const here = `${location.pathname}${location.search}`;
  return (
    <ListGate query={query} columns={4}>
      <p className="fan-sub">
        Страница больше не видит аккаунт: скорее всего, фан заблокировал страницу или удалил аккаунт. Показаны только фаны с покупками.
        {platform === "onlyfans" && ofapi === "off" && " Проверка шла через OnlyFans API: по 1 ноября."}
      </p>
      <ListTable label="Не видны странице" refreshing={query.isPlaceholderData} offset={offset} total={total} onOffset={onOffset}>
        <thead>
          <tr>
            <th scope="col">Фан</th>
            <th scope="col" className="ui-table__num">Потратил за всё время</th>
            <th scope="col">Последняя покупка</th>
            <th scope="col">Проверено</th>
          </tr>
        </thead>
        <ListBody waiting={query.isPlaceholderData}>
          {items.length === 0 && (offset > 0
            ? <PastTheEnd colSpan={4} onBack={() => onOffset(null)} />
            : <EmptyRow colSpan={4} title={`Страница ${pageLabel} видит всех своих платящих.`} />)}
          {items.map((row) => {
            const name = fanName(row.fan);
            const nav = buildFanProfileNavigation(pageLabel, platform, row.fan.platformUserId, here, name.label);
            const last = row.lastTransaction;
            return (
              <tr key={row.fan.platformUserId} className="ui-table__row--link" {...fanAhead(pageLabel, platform, row.fan.platformUserId)} onClick={(event) => { if (isPlainRowClick(event)) navigate(nav.to, { state: nav.state }); }}>
                <td><FanCell name={name.label} to={nav.to} state={nav.state} handle={name.handle} /></td>
                <td className="ui-table__num">{formatMills(row.metrics.lifetime.scopeCreatorNetAmountMills)}</td>
                <td>
                  {last ? (
                    <>
                      <div>{formatDateTime(last.occurredAt, { yearUnlessCurrent: true })}</div>
                      <div className="fan-sub">{lastPurchaseKind(last.canonicalType)} · {formatMills(last.creatorNetAmountMills)}</div>
                    </>
                  ) : "—"}
                </td>
                <td>{row.accountLookupMissAt ? formatDateTime(row.accountLookupMissAt, { yearUnlessCurrent: true }) : "—"}</td>
              </tr>
            );
          })}
        </ListBody>
      </ListTable>
    </ListGate>
  );
}
