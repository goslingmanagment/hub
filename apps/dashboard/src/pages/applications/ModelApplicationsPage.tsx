import { Link, useNavigate } from "react-router";
import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { useModelApplications } from "@/api/modelApplications";
import { useListState } from "@/components/layout/ListHistory";
import { QueryNotice } from "@agency_hub_core/ui/console/QueryNotice";
import { NoAnswerPanel, StatusPanel } from "@agency_hub_core/ui/console/StatusPanel";
import { TableSkeleton } from "@agency_hub_core/ui/console/TableSkeleton";
import { Disclosure } from "@agency_hub_core/ui/console/Disclosure";
import { FindField } from "@/components/ui/FindField";
import { Initials } from "@/components/ui/Initials";
import { PageHeader } from "@/components/ui/PageHeader";
import { SearchFallback } from "@/components/ui/SearchFallback";
import { Segmented } from "@agency_hub_core/ui/console/Segmented";
import { StatusBadge } from "@agency_hub_core/ui/console/StatusBadge";
import { formatDateTime, formatMomentAgo } from "@agency_hub_core/look/format";
import { isPlainRowClick } from "@agency_hub_core/ui/console/rowClick";
import { MODEL_APPLICATION_STATUS } from "@agency_hub_core/ui/console/statusWords";

/**
 * Команда → Анкеты: the agency site's model questionnaire, followed live (every
 * 5 s while open). A row is one filling (its page reports it while the model
 * types) or a sent questionnaire; it opens the answers. The owner's only.
 */

type Item = KernelOperationResponse<"adminModelApplications">["items"][number];

/** «Отправлена №12». */
export function applicationStatusWord(item: Pick<Item, "status" | "applicationId">) {
  const word = MODEL_APPLICATION_STATUS[item.status];
  return item.status === "sent" && item.applicationId !== null
    ? { ...word, word: `${word.word} №${item.applicationId}` }
    : word;
}

export function FillingProgress({ item }: { item: Pick<Item, "filled" | "total" | "status"> }) {
  return (
    <span className="application-progress" data-state={item.status}>
      <span aria-hidden><i style={{ width: `${item.total ? Math.min(100, 100 * item.filled / item.total) : 0}%` }} /></span>
      {item.filled} из {item.total}
    </span>
  );
}

export function ModelApplicationsPage() {
  const [cut, setCut] = useListState<"all" | Item["status"]>("cut", "all");
  const [query, setQuery] = useListState<string>("query", "");
  const navigate = useNavigate();
  const { data, isLoading, isError, isFetching, refetch, dataUpdatedAt } = useModelApplications();
  const header = <PageHeader fresh={data ? { at: dataUpdatedAt, onRefresh: () => void refetch(), refreshing: isFetching } : undefined} />;

  if (!data) {
    return (
      <div className="team-screen">
        {header}
        {isLoading ? <TableSkeleton rows={6} columns={6} /> : <NoAnswerPanel retry={refetch} />}
      </div>
    );
  }

  const now = Date.parse(data.serverNow);
  const term = query.trim().toLowerCase();
  const matches = data.items.filter((item) =>
    [item.name ?? "Без имени", item.section, item.applicationId ? `№${item.applicationId}` : ""].join(" ").toLowerCase().includes(term));
  const rows = matches.filter((item) => cut === "all" || item.status === cut);
  const count = (status: Item["status"]) => matches.filter((item) => item.status === status).length;
  const open = (event: React.MouseEvent<HTMLElement>, ref: string) => {
    if (isPlainRowClick(event)) navigate(`/team/applications/${ref}`);
  };

  return (
    <div className="team-screen">
      {header}
      <QueryNotice error={isError} stale retry={refetch} at={dataUpdatedAt} />
      {data.items.length === 0 ? (
        <StatusPanel title="Анкет пока нет" description="Как только модель начнёт заполнять анкету на сайте, она появится здесь." />
      ) : (
        <section className="card hub-applications" aria-label="Последние анкеты">
          <div className="card-header hub-filters">
            <Segmented label="Состояние анкеты" value={cut} onChange={setCut} options={[
              { value: "all", label: "Все", count: matches.length },
              { value: "filling", label: "Заполняют", count: count("filling") },
              { value: "sent", label: "Отправлены", count: count("sent") },
              { value: "abandoned", label: "Брошены", count: count("abandoned") },
            ]} />
            <FindField label="Имя, номер или раздел" value={query} onChange={setQuery} />
          </div>
          {rows.length === 0 ? (
            <SearchFallback title="Нет подходящих анкет" count={term ? matches.length : 0}
              widen={() => setCut("all")} reset={() => { setCut("all"); setQuery(""); }} />
          ) : (
            <div className="table-wrap">
              <table className="data-table team-sticky-first">
                <thead>
                  <tr>
                    <th scope="col">Имя</th>
                    <th scope="col">Заполнено</th>
                    <th scope="col">Раздел</th>
                    <th scope="col">Начала</th>
                    <th scope="col">Обновлено</th>
                    <th scope="col">Статус</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((item) => (
                    <tr key={item.ref} className="team-row-link" onClick={(event) => open(event, item.ref)}>
                      <td>
                        <Link to={`/team/applications/${item.ref}`} className="hub-person team-link font-medium">
                          <Initials name={item.name || "?"} />
                          {item.name ?? "Без имени"}
                        </Link>
                      </td>
                      <td><FillingProgress item={item} /></td>
                      <td className="team-text-cell">{item.section ?? <span className="team-muted">—</span>}</td>
                      <td className="muted whitespace-nowrap">{formatDateTime(item.startedAt, { yearUnlessCurrent: true })}</td>
                      <td className="muted whitespace-nowrap" title={formatDateTime(item.updatedAt)}>{formatMomentAgo(item.updatedAt, now)}</td>
                      <td className="status-col"><StatusBadge status={applicationStatusWord(item)} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
      <Disclosure>
        <p>
          Страница анкеты на сайте присылает, сколько заполнено, раздел и имя, пока модель печатает. «Бросила» — не
          отправлена и 30 минут без изменений; если модель вернётся, статус снова станет «Заполняет». О начале и
          о брошенной анкете приходит сообщение в Telegram. Показаны последние 200.
        </p>
      </Disclosure>
    </div>
  );
}
