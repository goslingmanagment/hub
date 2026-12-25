import { Fragment, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { useAdminQueueJobs } from "@/api/dev";
import { Card, ErrorState, QueryNotice, SearchInput, Segmented, StatusBadge, TableSkeleton } from "@agency_hub_core/ui";
import type { StatusWord } from "@agency_hub_core/ui/statusWords";
import { PageHeader } from "@/components/ui/PageHeader";
import { freshOf, MomentCell } from "../shared.js";
import { JsonBlock } from "./EventDetailPanel.js";
import { useLogPage } from "./useLogPage";

const STATE_FILTERS = [
  { value: "all", label: "Все" },
  { value: "created", label: "Созданы" },
  { value: "active", label: "Выполняются" },
  { value: "completed", label: "Завершены" },
  { value: "failed", label: "С ошибкой" },
] as const;
type StateFilter = typeof STATE_FILTERS[number]["value"];

const STATES: Record<string, StatusWord> = {
  created: { word: "Создана", tone: "info" },
  retry: { word: "Повтор", tone: "warning" },
  active: { word: "Выполняется", tone: "info" },
  completed: { word: "Завершена", tone: "success" },
  failed: { word: "Ошибка", tone: "danger" },
  cancelled: { word: "Отменена", tone: "off" },
  expired: { word: "Истекла", tone: "warning" },
};

const COLUMNS = ["Задача", "Состояние", "Создана", "Запущена", "Завершена", "Повторов"];

/** System → «Очередь задач»: the server's latest background jobs; a row
 *  opens its input and result right under it. */
export function QueuePage() {
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const [needle, setNeedle] = useState("");
  const raw = search.get("state");
  const stateFilter: StateFilter = STATE_FILTERS.some((entry) => entry.value === raw) ? raw as StateFilter : "all";
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const query = useAdminQueueJobs({ ...(stateFilter === "all" ? {} : { state: stateFilter }), limit: 100 });
  const { data } = query;
  const filter = needle.trim().toLowerCase();
  const jobs = (data ?? []).filter((job) => `${job.name} ${job.id}`.toLowerCase().includes(filter));
  const page = useLogPage(stateFilter + "|" + filter, jobs.length);

  const header = (
    <>
      <PageHeader fresh={freshOf(query)} />
      <div className="hub-filters">
        <Segmented
          label="Состояние задачи"
          value={stateFilter}
          options={STATE_FILTERS}
          onChange={(next) => {
            const query = new URLSearchParams(search);
            if (next === "all") query.delete("state");
            else query.set("state", next);
            void navigate({ search: query.toString(), hash: "queue" }, { state: location.state });
          }}
        />
        <SearchInput placeholder="Задача или ID" value={needle} onChange={setNeedle} />
      </div>
    </>
  );

  if (!data) {
    return (
      <div className="space-y-6 sys-screen">
        {header}
        <Card padding="none">{query.isLoading ? <TableSkeleton rows={8} columns={6} /> : <ErrorState onRetry={query.refetch} />}</Card>
      </div>
    );
  }

  return (
    <div className="space-y-6 sys-screen">
      {header}
      <QueryNotice error={query.isError} stale retry={query.refetch} at={query.dataUpdatedAt} />
      <Card padding="none" aria-label="Задачи">
        <div className="ui-table-wrap" ref={page.top} tabIndex={page.footer ? -1 : undefined}>
          <table className="ui-table hub-records ui-table--dense sys-queue">
            <thead>
              <tr>
                {COLUMNS.map((col) => <th key={col} className={col === "Повторов" ? "ui-table__num" : undefined}>{col}</th>)}
              </tr>
            </thead>
            <tbody>
              {jobs.length === 0 && (
                <tr>
                  <td colSpan={COLUMNS.length} className="text-ink-2 md:text-center">
                    {filter ? "Среди последних задач совпадений нет." : "Задач нет."}
                  </td>
                </tr>
              )}
              {jobs.slice(page.start, page.end).map((job) => {
                const isExpanded = expandedId === job.id;
                const toggle = () => setExpandedId(isExpanded ? null : job.id);

                return (
                  <Fragment key={job.id}>
                    <tr
                      className="sys-click-row"
                      onClick={toggle}
                      tabIndex={0}
                      aria-expanded={isExpanded}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          toggle();
                        }
                      }}
                    >
                      <td><span className="sys-code sys-code-strong">{job.name}</span></td>
                      <td className="status-col"><StatusBadge status={STATES[job.state] ?? { word: job.state, tone: "off" }} /></td>
                      <td data-field="Создана" className="ui-table__muted"><MomentCell at={job.createdOn} /></td>
                      <td data-field="Запущена" className="ui-table__muted"><MomentCell at={job.startedOn} /></td>
                      <td data-field="Завершена" className="ui-table__muted"><MomentCell at={job.completedOn} /></td>
                      <td data-field="Повторов" className="ui-table__num">{job.retryCount}</td>
                    </tr>
                    {isExpanded && (
                      <tr className="sys-detail-row">
                        <td colSpan={COLUMNS.length} className="sys-event-cell">
                          <div className="sys-event-detail">
                            <span className="sys-code">ID · {job.id}</span>
                            {job.data != null && <JsonBlock title="Данные" value={job.data} />}
                            {job.output != null && <JsonBlock title="Результат" value={job.output} />}
                            {job.data == null && job.output == null && (
                              <p className="cell-second">У задачи нет ни данных, ни результата.</p>
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        {page.footer}
      </Card>
    </div>
  );
}
