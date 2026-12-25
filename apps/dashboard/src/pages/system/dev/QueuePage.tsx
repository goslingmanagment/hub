import { Fragment, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { useAdminQueueJobs } from "@/api/dev";
import { staleDataText } from "@agency_hub_core/ui/console/QueryNotice";
import { NoAnswerPanel } from "@agency_hub_core/ui/console/StatusPanel";
import { TableSkeleton } from "@agency_hub_core/ui/console/TableSkeleton";
import { FindField } from "@/components/ui/FindField";
import { Notice } from "@agency_hub_core/ui/console/Notice";
import { PageHeader } from "@/components/ui/PageHeader";
import { Segmented } from "@agency_hub_core/ui/console/Segmented";
import { freshOf, MomentCell } from "../shared.js";
import { useLogPage } from "./useLogPage";

const STATE_FILTERS = [
  { value: "all", label: "Все" },
  { value: "created", label: "Созданы" },
  { value: "active", label: "Выполняются" },
  { value: "completed", label: "Завершены" },
  { value: "failed", label: "С ошибкой" },
] as const;
type StateFilter = typeof STATE_FILTERS[number]["value"];

const STATES: Record<string, { label: string; badge: string }> = {
  created: { label: "Создана", badge: "badge badge-bare badge-info" },
  retry: { label: "Повтор", badge: "badge badge-warning" },
  active: { label: "Выполняется", badge: "badge badge-bare badge-info" },
  completed: { label: "Завершена", badge: "badge badge-bare badge-success" },
  failed: { label: "Ошибка", badge: "badge badge-danger" },
  cancelled: { label: "Отменена", badge: "badge badge-off" },
  expired: { label: "Истекла", badge: "badge badge-warning" },
};

const COLUMNS = ["Задача", "Состояние", "Создана", "Запущена", "Завершена", "Повторов"];

function JobState({ state }: { state: string }) {
  const known = STATES[state];
  return <span className={known?.badge ?? "badge badge-off"} data-job-state={state}>{known?.label ?? state}</span>;
}

function JsonBlock({ title, value }: { title: string; value: unknown }) {
  return (
    <div>
      <p className="sys-label">{title}</p>
      <pre className="sys-json">
        {JSON.stringify(value, null, 2)}
      </pre>
    </div>
  );
}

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

  const params = {
    ...(stateFilter === "all" ? {} : { state: stateFilter }),
    limit: 100,
  };

  const query = useAdminQueueJobs(params);
  const { data, isLoading, isError } = query;
  const filter = needle.trim().toLowerCase();
  const jobs = (data ?? []).map((job, index) => ({ job, rowId: job.id != null ? String(job.id) : `index-${index}` }))
    .filter(({ job }) => `${job.name ?? ""} ${job.id ?? ""}`.toLowerCase().includes(filter));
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
        <FindField label="Задача или ID" value={needle} onChange={setNeedle} />
      </div>
    </>
  );

  if (isLoading || !data) {
    return (
      <div className="space-y-6 sys-screen">
        {header}
        <div className="card">{isLoading ? <TableSkeleton rows={8} columns={6} /> : <NoAnswerPanel retry={query.refetch} />}</div>
      </div>
    );
  }

  return (
    <div className="space-y-6 sys-screen">
      {header}
      {isError && (
        <Notice tone="warning" role="alert" action={<button type="button" className="btn btn-sm" onClick={() => void query.refetch()}>Повторить</button>}>
          {staleDataText(query.dataUpdatedAt)}
        </Notice>
      )}
      <section className="card" aria-label="Задачи">
        <div className="table-wrap" ref={page.top} tabIndex={page.footer ? -1 : undefined}>
          <table className="data-table hub-records data-table-dense sys-queue">
            <thead>
              <tr>
                {COLUMNS.map((col) => <th key={col} className={col === "Повторов" ? "num" : undefined}>{col}</th>)}
              </tr>
            </thead>
            <tbody>
              {jobs.length === 0 && (
                <tr>
                  <td colSpan={COLUMNS.length} className="text-center text-text-secondary">
                    {filter ? "Среди последних задач совпадений нет." : "Задач нет."}
                  </td>
                </tr>
              )}
              {jobs.slice(page.start, page.end).map(({ job, rowId }) => {
                const isExpanded = expandedId === rowId;
                const toggle = () => setExpandedId(isExpanded ? null : rowId);

                return (
                  <Fragment key={rowId}>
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
                      <td><span className="sys-code sys-code-strong">{job.name ?? "—"}</span></td>
                      <td className="status-col"><JobState state={job.state} /></td>
                      <td data-field="Создана" className="muted"><MomentCell at={job.createdOn} /></td>
                      <td data-field="Запущена" className="muted"><MomentCell at={job.startedOn} /></td>
                      <td data-field="Завершена" className="muted"><MomentCell at={job.completedOn} /></td>
                      <td data-field="Повторов" className="num">{job.retryCount ?? 0}</td>
                    </tr>
                    {isExpanded && (
                      <tr data-job-detail={rowId} className="sys-detail-row">
                        <td colSpan={COLUMNS.length} className="sys-event-cell">
                          <div className="sys-event-detail">
                            {job.id != null && <span className="sys-code">ID · {job.id}</span>}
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
      </section>
    </div>
  );
}
