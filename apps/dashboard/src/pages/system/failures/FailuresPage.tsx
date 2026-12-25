import { useCallback, useMemo, useRef, useState } from "react";
import type { NotificationsIncidentItem } from "@agency_hub_core/contracts";
import { Power } from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { useNotificationIncidents } from "@/api/adminNotifications";
import { usePageFilter } from "@/components/layout/usePageFilter";
import { Badge, Button, Card, Disclosure, EmptyState, ErrorState, LinkButton, Menu, Pagination, QueryNotice, Segmented, Select, StatusBadge, TableSkeleton } from "@agency_hub_core/ui";
import { PageHeader } from "@/components/ui/PageHeader";
import { formatDateTime } from "@agency_hub_core/look/format";
import { deliveryWord, FAILURE_KIND_GROUPS, failureKindLabel, failureWords, isOfapiOffFailure } from "@/lib/failures";
import { buildPageRoute } from "@/lib/navigation";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { ruPlural } from "@agency_hub_core/look/plural";
import { isPlainRowClick } from "@agency_hub_core/ui/rowClick";
import { FAILURE_CLOSED } from "@agency_hub_core/ui/statusWords";
import { syncStreamLabel } from "@/pages/settings/sync/syncVocabulary";
import { freshOf, OfapiUnknownNotice, useOfapi, WhenCell } from "../shared.js";
import { CloseFailureDialog } from "./CloseFailureDialog.js";
import { FailureDot, FailureDrawer } from "./FailureDrawer.js";

const LIMIT = 50;
/** The same open incidents used for last signal times in «Ждут вас». */
const OPEN_LIMIT = 200;

type StatusFilter = "open" | "resolved" | "all";

function statusOf(search: URLSearchParams): StatusFilter {
  const value = search.get("status");
  return value === "resolved" || value === "all" ? value : "open";
}

function DeliveryCell({ item }: { item: NotificationsIncidentItem }) {
  const word = deliveryWord(item);
  if (word.look === "warning") return <Badge tone="warning" bare>{word.text}</Badge>;
  return <span className={word.look === "quiet" ? "text-ink-2" : undefined}>{word.text}</span>;
}

function FailureRows({ items, off, onOpen, onClose, closing }: {
  items: readonly NotificationsIncidentItem[];
  /** The grey group: the switched-off OnlyFans API, nothing to repair. */
  off: boolean;
  onOpen: (item: NotificationsIncidentItem) => void;
  onClose: (item: NotificationsIncidentItem) => void;
  closing: boolean;
}) {
  const navigate = useNavigate();
  return (
    <div className="ui-table-wrap">
      <table className="ui-table sys-failures">
        <thead>
          <tr>
            <th>Сбой</th>
            <th>Страница</th>
            <th className="sys-col-opened">Открыт</th>
            <th className="sys-col-telegram">Telegram</th>
            <th><span className="sr-only">Действия</span></th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => {
            const words = failureWords(item);
            const open = item.status === "open";
            const second = off ? "Сбор через OnlyFans API не идёт." : `${words.what} ${words.todo}`;
            // A closed failure has nothing to repair: no button of where.
            const fix = off || !open ? null : words.fix;
            return (
              <tr
                key={item.id}
                className="sys-click-row"
                onClick={(event) => {
                  if (isPlainRowClick(event)) onOpen(item);
                }}
              >
                <td className="sys-failure-cell">
                  <span className="sys-failure-title">
                    {open && <FailureDot item={item} off={off} />}
                    <button type="button" className="sys-row-link" onClick={() => onOpen(item)}>{words.title}</button>
                    {!open && <StatusBadge status={FAILURE_CLOSED} />}
                  </span>
                  <span className="cell-second sys-clamp">{second}</span>
                  {item.stream && <span className="cell-second">поток: {syncStreamLabel(item.stream)}</span>}
                </td>
                <td className="md:whitespace-nowrap">
                  {item.pageLabel
                    ? <Link to={buildPageRoute(item.pageLabel)} className="sys-row-link">{item.pageLabel}</Link>
                    : <span className="text-ink-2">Вся система</span>}
                </td>
                <td className="sys-col-opened">
                  <WhenCell at={item.openedAt} />
                  {!open && item.resolvedAt && (
                    <span className="cell-second">закрыт {formatDateTime(item.resolvedAt, { yearUnlessCurrent: true })}</span>
                  )}
                </td>
                <td className="sys-col-telegram md:whitespace-nowrap"><DeliveryCell item={item} /></td>
                <td className="sys-actions">
                  <div className="sys-actions-inner">
                    {fix
                      ? <LinkButton size="sm" className="sys-fix-btn" to={fix.to}>{fix.label}</LinkButton>
                      : open && !off && (
                        <Button size="sm" disabled={closing} onClick={() => onClose(item)}>Закрыть сбой</Button>
                      )}
                    <Menu
                      label={`Ещё: ${words.title}`}
                      items={[
                        { label: "Подробнее", onSelect: () => onOpen(item) },
                        ...(fix ? [{ label: fix.label, onSelect: () => navigate(fix.to) }] : []),
                        ...(open ? [{ label: "Закрыть сбой", onSelect: () => onClose(item), disabled: closing }] : []),
                      ]}
                    />
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** «Сбои»: what broke, what to do and where it is repaired (design/screens/system.md §4). */
export function FailuresPage() {
  const [search, setSearch] = useSearchParams();
  const filter = usePageFilter();
  const ofapi = useOfapi();
  const status = statusOf(search);
  const kind = search.get("kind") ?? undefined;
  const offset = Math.max(0, Number(search.get("offset") ?? 0) || 0);
  const limit = useMediaQuery("(max-width: 767px)") ? 15 : LIMIT;
  const filters = useRef<HTMLDivElement>(null);
  const failureId = search.get("failure");
  const pageLabel = filter.page ?? undefined;

  const narrow = { ...(kind ? { kind } : {}), ...(pageLabel ? { pageLabel } : {}) };
  const params = status === "open"
    ? { status: "open", ...narrow, limit: OPEN_LIMIT }
    : { ...(status === "resolved" ? { status: "resolved" } : {}), ...narrow, limit, offset };
  const list = useNotificationIncidents(params);
  // Every open failure: the same read as «Ждут вас», for the line about what the filter hides.
  const everyOpen = useNotificationIncidents({ status: "open", limit: OPEN_LIMIT });
  const [closing, setClosing] = useState<NotificationsIncidentItem | null>(null);

  const change = useCallback((patch: Record<string, string | null>) => {
    const next = new URLSearchParams(search);
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) next.delete(key);
      else next.set(key, value);
    }
    setSearch(next);
  }, [search, setSearch]);
  // A filter's change goes back to the first page and closes the panel.
  const refilter = (patch: Record<string, string | null>) => change({ ...patch, offset: null, failure: null });
  function changePage(next: number) {
    change({ offset: next === 0 ? null : String(next), failure: null });
    filters.current?.scrollIntoView({ block: "start" });
  }

  const ofapiOff = ofapi.status === "off";
  const items = list.data?.items ?? [];
  const paginated = status !== "open" && Boolean(list.data && (list.data.total > limit || offset > 0));
  const greyed = ofapiOff && status !== "resolved" ? items.filter((item) => item.status === "open" && isOfapiOffFailure(item)) : [];
  const main = items.filter((item) => !greyed.includes(item));
  const selected = failureId === null ? null : items.find((item) => String(item.id) === failureId) ?? null;

  const elsewhere = useMemo(() => {
    if (!pageLabel || !everyOpen.data) return null;
    const others = everyOpen.data.items.filter((item) => item.pageLabel !== pageLabel && !(ofapiOff && isOfapiOffFailure(item)));
    return { count: others.length, global: others.filter((item) => item.pageLabel === null).length };
  }, [everyOpen.data, ofapiOff, pageLabel]);

  const openKinds = new Map<NotificationsIncidentItem["kind"], number>();
  if (status === "open" && !kind) {
    for (const item of main) openKinds.set(item.kind, (openKinds.get(item.kind) ?? 0) + 1);
  }
  const open = (item: NotificationsIncidentItem) => change({ failure: String(item.id) });

  return (
    <div className="space-y-6 sys-screen">
      <PageHeader fresh={freshOf(list, [everyOpen])} />
      <OfapiUnknownNotice ofapi={ofapi} />

      <div className="space-y-3 hub-failure-controls">
        <div className="hub-filters justify-between" ref={filters}>
          <Segmented
            label="Какие сбои"
            value={status}
            onChange={(value) => refilter({ status: value === "open" ? null : value })}
            options={[
              { value: "open", label: "Открытые", count: status === "open" && list.data ? main.length : undefined },
              { value: "resolved", label: "Закрытые" },
              { value: "all", label: "Все" },
            ]}
          />
          <Select
            className="sys-select"
            aria-label="Вид сбоя"
            value={kind ?? ""}
            onChange={(event) => refilter({ kind: event.target.value || null })}
          >
            <option value="">Все виды</option>
            {FAILURE_KIND_GROUPS.map((group) => (
              <optgroup key={group.label} label={group.label}>
                {group.kinds.map((value) => <option key={value} value={value}>{failureKindLabel(value)}</option>)}
              </optgroup>
            ))}
          </Select>
        </div>
        {(kind || openKinds.size > 1) && (
          <div className="hub-kind-row">
            {kind ? (
              <button type="button" className="hub-drill" onClick={() => refilter({ kind: null })}>Сбросить вид сбоя</button>
            ) : (
              [...openKinds].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([id, count]) => (
                <button key={id} type="button" onClick={() => refilter({ kind: id })}>
                  {failureKindLabel(id)} <span className="hub-count">{count}</span>
                </button>
              ))
            )}
          </div>
        )}
        {pageLabel && (
          <p className="table-toolbar-note">
            Показаны сбои {pageLabel}.
            {elsewhere && elsewhere.count > 0 && (
              <> В других местах открыто ещё {elsewhere.count}{elsewhere.global > 0 ? `, из них ${elsewhere.global} всей системы` : ""}.</>
            )}{" "}
            <button type="button" className="ui-link" onClick={() => filter.select(null)}>Показать все страницы</button>
          </p>
        )}
      </div>

      <QueryNotice error={list.isError && list.data !== undefined} stale retry={list.refetch} at={list.dataUpdatedAt} />

      {!list.data ? (
        <Card padding="none">
          {list.isLoading ? <TableSkeleton rows={5} columns={5} /> : <ErrorState onRetry={list.refetch} />}
        </Card>
      ) : main.length === 0 && greyed.length === 0 ? (
        <Card padding="none">
          {offset > 0 ? (
            <EmptyState
              title="На этой странице списка сбоев нет"
              action={<Button size="sm" onClick={() => change({ offset: null })}>К первой странице</Button>}
            />
          ) : status === "open" && !kind && pageLabel ? (
            <EmptyState
              title={`На ${pageLabel} открытых сбоев нет`}
              action={<Button size="sm" onClick={() => filter.select(null)}>Показать все страницы</Button>}
            />
          ) : status === "open" && !kind ? (
            <EmptyState title="Открытых сбоев нет">Если что-то сломается, сбой появится здесь и в «Ждут вас».</EmptyState>
          ) : (
            <EmptyState
              title="Под эти фильтры сбоев нет"
              action={<Button size="sm" onClick={() => refilter({ status: null, kind: null })}>Сбросить фильтры</Button>}
            >
              Пустой список с фильтром ничего не говорит о системе в целом.
            </EmptyState>
          )}
        </Card>
      ) : (
        <>
          {main.length > 0 ? (
            <Card
              padding="none"
              aria-label="Сбои"
              footer={status === "open" && list.data.total > OPEN_LIMIT ? `Показаны первые ${OPEN_LIMIT} из ${list.data.total}.`
                : paginated && greyed.length === 0 ? <Pagination offset={offset} limit={limit} total={list.data.total} onPageChange={changePage} />
                : undefined}
            >
              <FailureRows items={main} off={false} onOpen={open} onClose={setClosing} closing={list.isError} />
            </Card>
          ) : (
            <Card padding="none">
              <EmptyState title="Здесь только сбои выключенного OnlyFans API">Пока API выключен, действий не требуется.</EmptyState>
            </Card>
          )}
          {greyed.length > 0 && (
            <details className="ui-card sys-off-group">
              <summary>
                <Power size={16} aria-hidden="true" className="mt-0.5 flex-none text-ink-3" />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">
                    OnlyFans API выключен · {greyed.length} {ruPlural(greyed.length, "сбой", "сбоя", "сбоев")}
                  </span>
                  <span className="cell-second">Пока API выключен, чинить нечего. Эти сбои не считаются в «Ждут вас».</span>
                </span>
                <Link to="/system/onlyfans-api" className="ui-link flex-none self-center text-14">Что это значит</Link>
              </summary>
              <FailureRows items={greyed} off onOpen={open} onClose={setClosing} closing={list.isError} />
            </details>
          )}
          {paginated && greyed.length > 0 && (
            <Pagination offset={offset} limit={limit} total={list.data.total} onPageChange={changePage} />
          )}
        </>
      )}

      <Disclosure>
        <p>
          Сбой открывается сам, когда Hub замечает проблему, и обычно сам закрывается, когда она прошла. Закрыть вручную нужно те,
          что сами не закрываются. Без страницы — сбои всей системы: при выбранной странице они скрыты. В «Ждут вас» в счётчик входят
          только сбои, требующие вашего вмешательства. Остальные попадают в «На контроле» или, если за сутки не повторялись,
          в «Уведомления». Серая группа в очередь не попадает, а заблокированный вход показывается один раз.
        </p>
      </Disclosure>

      {failureId !== null && list.data && (
        <FailureDrawer
          id={failureId}
          item={selected}
          off={selected !== null && greyed.includes(selected)}
          closing={list.isError}
          onCloseFailure={setClosing}
          onShowAll={() => change({ status: "all", kind: null, offset: null })}
          onDismiss={() => change({ failure: null })}
        />
      )}

      {closing && (
        <CloseFailureDialog
          item={closing}
          onDone={(closed) => {
            const id = String(closing.id);
            setClosing(null);
            if (closed && failureId === id) change({ failure: null });
          }}
        />
      )}
    </div>
  );
}
