import { Fragment, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { useAdminIncidents, useAdminLogs } from "@/api/dev";
import { Button, Card, cx, EmptyState, ErrorState, QueryNotice, SearchInput, Segmented, TableSkeleton } from "@agency_hub_core/ui";
import { PageHeader } from "@/components/ui/PageHeader";
import { syncStreamLabel } from "@/pages/settings/sync/syncVocabulary";
import { freshOf, MomentCell, OfapiOffBanner, useOfapi } from "../shared.js";
import { EventDetailPanel, eventCode, eventSeverity, SeverityBadge } from "./EventDetailPanel.js";
import { useLogPage } from "./useLogPage";

type Mode = "all" | "info" | "warn" | "error" | "problems";

/** A problem is a record of the log too: the same fields in both answers. */
type LogItem = NonNullable<ReturnType<typeof useAdminLogs>["data"]>[number];

function EventsTable({ items, problems = false, off, needle }: { items: readonly LogItem[]; problems?: boolean; off: boolean; needle: string }) {
  const filter = needle.trim().toLowerCase();
  const found = items.filter((item) =>
    [item.pageLabel, item.stream, syncStreamLabel(item.stream), item.eventType, eventCode(item), item.message, item.syncRunId]
      .join(" ").toLowerCase().includes(filter));
  const [expanded, setExpanded] = useState<number | null>(null);
  const page = useLogPage(useLocation().search + "|" + filter, found.length);
  return (
    <div className="ui-table-wrap" ref={page.top} tabIndex={page.footer ? -1 : undefined}>
      <table className="ui-table hub-records ui-table--dense sys-log">
        <thead>
          <tr>
            <th>Время</th>
            <th>Страница</th>
            <th>Поток</th>
            <th>Важность</th>
            <th>{problems ? "Код" : "Тип"}</th>
            <th>Сообщение</th>
          </tr>
        </thead>
        <tbody>
          {found.length === 0 && (
            <tr><td colSpan={6} className="text-ink-2 md:text-center">{filter ? "Среди последних записей совпадений нет." : "Записей нет."}</td></tr>
          )}
          {found.slice(page.start, page.end).map((item) => {
            const isOpen = expanded === item.id;
            const toggle = () => setExpanded(isOpen ? null : item.id);
            return (
              <Fragment key={item.id}>
                <tr
                  className="sys-click-row"
                  onClick={toggle}
                  tabIndex={0}
                  aria-expanded={isOpen}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      toggle();
                    }
                  }}
                >
                  <td className="ui-table__muted"><MomentCell at={item.emittedAt} /></td>
                  <td className="md:whitespace-nowrap">{item.pageLabel}</td>
                  <td className="ui-table__muted">{syncStreamLabel(item.stream)}</td>
                  <td className="status-col"><SeverityBadge severity={eventSeverity(item)} off={off} /></td>
                  <td data-cell="wide"><span className="sys-code">{problems ? eventCode(item) : item.eventType}</span></td>
                  <td data-cell="wide" className="ui-table__muted"><span className="sys-truncate">{item.message}</span></td>
                </tr>
                {isOpen && (
                  <tr className="sys-detail-row">
                    <td colSpan={6} className="sys-event-cell"><EventDetailPanel event={item} off={off} /></td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      {page.footer}
    </div>
  );
}

function LogMode({ severity, off, needle }: { needle: string; severity: string | null; off: boolean }) {
  const query = useAdminLogs({ ...(severity ? { severity } : {}), limit: 100 });
  const { data } = query;
  return (
    <>
      <PageHeader fresh={freshOf(query, [], off)} />
      <QueryNotice error={query.isError && data !== undefined} stale retry={query.refetch} at={query.dataUpdatedAt} />
      <Card padding="none" aria-label="События">
        {data ? <EventsTable items={data} off={off} needle={needle} />
          : query.isLoading ? <TableSkeleton rows={8} columns={6} />
          : <ErrorState onRetry={query.refetch} />}
      </Card>
    </>
  );
}

function ProblemsMode({ code, onCode, off, needle }: { needle: string; code: string | null; onCode: (code: string | null) => void; off: boolean }) {
  const query = useAdminIncidents({ ...(code ? { code } : {}), limit: 100 });
  const { data } = query;
  return (
    <>
      <PageHeader fresh={freshOf(query, [], off)} />
      <QueryNotice error={query.isError && data !== undefined} stale retry={query.refetch} at={query.dataUpdatedAt} />
      {!data ? (
        <Card padding="none">
          {query.isLoading ? <TableSkeleton rows={8} columns={6} /> : <ErrorState onRetry={query.refetch} />}
        </Card>
      ) : (
        <>
          {(!off || code || data.summary.length > 0) && (
            <Card
              padding="none"
              title="Коды за 7 дней"
              actions={code ? (
                <>
                  <span className="text-ink-2">Показан код: <span className="sys-code">{code}</span></span>
                  <Button variant="ghost" size="sm" onClick={() => onCode(null)}>Показать все</Button>
                </>
              ) : undefined}
            >
              {data.summary.length === 0 ? (
                <EmptyState title="За 7 дней кодов нет">Ниже — последние записи журнала.</EmptyState>
              ) : (
                <div className="ui-table-wrap">
                  <table className="ui-table hub-records ui-table--dense">
                    <thead>
                      <tr>
                        <th>Код</th>
                        <th>Важность</th>
                        <th className="ui-table__num">Сколько</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.summary.map((entry) => {
                        const active = entry.code !== null && entry.code === code;
                        return (
                          <tr
                            key={`${entry.code ?? "none"}:${entry.severity}`}
                            className={cx(entry.code !== null && "sys-click-row", active && "ui-table__row--selected")}
                            onClick={() => {
                              if (entry.code !== null) onCode(active ? null : entry.code);
                            }}
                          >
                            <td>{entry.code === null ? <span className="text-ink-2">Без кода</span> : <button type="button" className="sys-code ui-link" aria-pressed={active}>{entry.code}</button>}</td>
                            <td className="status-col"><SeverityBadge severity={entry.severity} off={off} /></td>
                            <td data-field="Сколько" className="ui-table__num">{entry.count}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          )}
          <Card padding="none" aria-label="Записи">
            <EventsTable items={data.items} problems off={off} needle={needle} />
          </Card>
        </>
      )}
    </>
  );
}

/** «Журнал сбора OnlyFans»: the old collection's events, the last 100; `?problems=1` is only the problems (§14). */
export function LogPage() {
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const [needle, setNeedle] = useState("");
  const ofapi = useOfapi();
  const off = ofapi.status === "off";
  const problems = search.get("problems") === "1";
  const severityParam = search.get("severity");
  const severity = severityParam === "info" || severityParam === "warn" || severityParam === "error" ? severityParam : null;
  const mode: Mode = problems ? "problems" : severity ?? "all";
  const code = search.get("code");

  function show(change: (query: URLSearchParams) => void) {
    const query = new URLSearchParams(search);
    change(query);
    void navigate({ search: query.toString(), hash: "log" }, { state: location.state });
  }

  return (
    <div className="space-y-6 sys-screen">
      {off && <OfapiOffBanner link={false}>Здесь хранится история до отключения.</OfapiOffBanner>}
      <div className="hub-filters">
        <Segmented
          label="Какие записи"
          value={mode}
          onChange={(next: Mode) => show((query) => {
            for (const name of ["problems", "severity", "code"]) query.delete(name);
            if (next === "problems") query.set("problems", "1");
            else if (next !== "all") query.set("severity", next);
          })}
          options={[
            { value: "all", label: "Все" },
            { value: "info", label: "Инфо" },
            { value: "warn", label: "Предупреждения" },
            { value: "error", label: "Ошибки" },
            { value: "problems", label: "Только проблемы" },
          ]}
        />
        <SearchInput placeholder="Страница, тип или сообщение" value={needle} onChange={setNeedle} />
      </div>
      {problems ? (
        <ProblemsMode
          needle={needle}
          code={code}
          off={off}
          onCode={(next) => show((query) => {
            if (next === null) query.delete("code");
            else query.set("code", next);
          })}
        />
      ) : (
        <LogMode needle={needle} severity={severity} off={off} />
      )}
    </div>
  );
}
