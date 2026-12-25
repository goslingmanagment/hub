import { Fragment, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { MOSCOW_TIME_ZONE, toBusinessDate } from "@agency_hub_core/shared";
import { useAdminClientHealth } from "@/api/dev";
import { useScreenPeriod } from "@agency_hub_core/ui/useScreenPeriod";
import { Card, Disclosure, EmptyState, ErrorState, QueryNotice, Segmented, TableSkeleton } from "@agency_hub_core/ui";
import { StatGridSkeleton } from "@/components/ui/StatGrid";
import { PageHeader } from "@/components/ui/PageHeader";
import { formatDayRange } from "@agency_hub_core/look/format";
import {
  clientHealthPageModel,
  clientHealthRange,
  formatCount,
  type ClientHealthPeriod,
} from "@/pages/dev/clientHealthView";
import { freshOf } from "../shared.js";
import { CRITICAL_COUNTERS, ExtensionCriticalTiles } from "./ExtensionCriticalTiles.js";

/** A version, a build or a code: never broken across lines; the section scrolls sideways instead. */
const CODE_CELL = "ui-table__muted sys-code-cell";

/** One report: what it shows in a sentence, how it is counted folded, and its table. */
function Report({ title, description, help, children }: {
  title: string;
  description: ReactNode;
  help: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="ui-card">
      <div className="ui-card__head">
        <div className="min-w-0 sys-measure">
          <h2 className="ui-card__title">{title}</h2>
          <p className="ui-card__desc">{description}</p>
          <Disclosure className="mt-2">{help}</Disclosure>
        </div>
      </div>
      <div className="ui-table-wrap">{children}</div>
    </section>
  );
}

function EmptyRow({ columns, children }: { columns: number; children: ReactNode }) {
  return (
    <tr>
      <td colSpan={columns} className="text-ink-2 md:text-center">{children}</td>
    </tr>
  );
}

/**
 * The owner's view of the chat extension's health reports (chat-extension
 * H-11c): figures by extension version and ChatSpace build. The hub keeps no
 * person in them, so the page has none to show.
 */
export function ClientHealthPage() {
  const [detail, setDetail] = useState<"report" | "speed" | "counters" | "cache">("report");
  const { key } = useScreenPeriod("7d");
  const period: ClientHealthPeriod = key === "today" || key === "30d" ? key : "7d";
  const range = clientHealthRange(period, toBusinessDate(new Date(), MOSCOW_TIME_ZONE));
  // The same key as the row of «Ждут вас» at 7 days: one number on both.
  const query = useAdminClientHealth({ ...range, clientName: "chat-extension" });
  const { data } = query;

  const header = <PageHeader window={`${formatDayRange(range.from, range.to)}, дни по Москве`} fresh={freshOf(query)} />;

  if (!data) {
    return (
      <div className="space-y-6 sys-screen">
        {header}
        {query.isLoading ? (
          <>
            <StatGridSkeleton count={4} />
            <Card padding="none"><TableSkeleton rows={4} columns={5} /></Card>
          </>
        ) : (
          <>
            <ExtensionCriticalTiles data={undefined} />
            <Card padding="none">
              <ErrorState onRetry={query.refetch}>Числа не пришли. Это не ноль. Данные не потеряны: попробуйте ещё раз.</ErrorState>
            </Card>
          </>
        )}
      </div>
    );
  }

  const model = clientHealthPageModel(data);
  const critical = new Set(CRITICAL_COUNTERS.map(([code]) => code));
  const counters = model.counters.filter((row) => !critical.has(row.code));

  return (
    <div className="space-y-6 sys-screen">
      {header}
      <QueryNotice error={query.isError} stale retry={query.refetch} at={query.dataUpdatedAt} />
      <ExtensionCriticalTiles data={data} />

      {model.empty ? (
        <Card padding="none">
          <EmptyState title="За этот период отчётов нет">
            Отчёты приходят, когда в настройках включены{" "}
            <Link className="ui-link" to="/system/dev#config-chatExtensionEnabled">«Расширение для чата: общий выключатель»</Link> и{" "}
            <Link className="ui-link" to="/system/dev#config-chatExtensionHealthIngestEnabled">«Расширение для чата: отчёты о работе»</Link>,
            а сотрудник в расширении согласился отправлять технические замеры.
          </EmptyState>
        </Card>
      ) : (
        <div className="stack">
          <div className="hub-filters">
            <Segmented label="Отчёты расширения" value={detail} onChange={setDetail} options={[
              { value: "report", label: "ChatSpace", count: model.reports },
              { value: "speed", label: "Скорость" },
              { value: "counters", label: "Счётчики", count: counters.length },
              { value: "cache", label: "Хранилище" },
            ]} />
          </div>
          {detail === "report" && (
            <Report
              title="Проверка страницы ChatSpace"
              description={<>Всего отчётов: {formatCount(model.reports)}, с ошибкой: {formatCount(model.failedReports)}.</>}
              help={(
                <p>
                  При запуске расширение проверяет, что на странице ChatSpace есть всё, на что оно опирается.
                  Отчёт с ошибкой значит: чего-то не нашлось, и зависящие от этого функции были выключены.
                </p>
              )}
            >
              <table className="ui-table hub-records">
                <thead>
                  <tr>
                    <th>Версия расширения</th>
                    <th>Версия ChatSpace</th>
                    <th className="ui-table__num">Отчётов</th>
                    <th className="ui-table__num">С ошибкой</th>
                    <th>Что не найдено и в скольких отчётах</th>
                  </tr>
                </thead>
                <tbody>
                  {model.contract.length === 0 && <EmptyRow columns={5}>Отчётов о проверке нет.</EmptyRow>}
                  {model.contract.map((row) => (
                    <tr key={row.key}>
                      <td data-field="Расширение" className="md:whitespace-nowrap md:font-medium">{row.version}</td>
                      <td data-field="ChatSpace" data-cell="wide" className={CODE_CELL}>{row.build}</td>
                      <td data-field="Отчётов" className="ui-table__num">{row.reports}</td>
                      <td data-field="С ошибкой" className="ui-table__num">{row.failedReports}</td>
                      <td data-field="Что не найдено и в скольких отчётах" data-cell="wide" className={CODE_CELL}>{row.missing || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Report>
          )}

          {detail === "speed" && (
            <Report
              title="Скорость"
              description="Сколько времени занимают действия расширения, по версиям."
              help={(
                <p>
                  Медиана: половина замеров быстрее этого. «95 из 100»: быстрее этого 95 замеров из 100.
                  Если замеров меньше {formatCount(model.minGroupSize)}, показано только их число: по нескольким замерам судить нельзя.
                </p>
              )}
            >
              <table className="ui-table hub-records">
                <thead>
                  <tr>
                    <th>Версия расширения</th>
                    <th>Версия ChatSpace</th>
                    <th className="ui-table__num">Замеров</th>
                    <th className="ui-table__num">Среднее</th>
                    <th className="ui-table__num">Медиана</th>
                    <th className="ui-table__num">95 из 100</th>
                    <th className="ui-table__num">Самый долгий</th>
                  </tr>
                </thead>
                <tbody>
                  {model.perf.length === 0 && <EmptyRow columns={7}>Замеров скорости нет.</EmptyRow>}
                  {model.perf.map((block) => (
                    <Fragment key={block.key}>
                      <tr>
                        <th colSpan={7} scope="rowgroup" className="sys-rowgroup">
                          {block.label ?? block.metric}
                          {block.label !== null && <span className="sys-code ml-2 font-normal">{block.metric}</span>}
                        </th>
                      </tr>
                      {block.rows.map((row) => (
                        <tr key={row.key}>
                          <td data-field="Расширение" className="md:whitespace-nowrap md:font-medium">{row.version}</td>
                          <td data-field="ChatSpace" data-cell="wide" className={CODE_CELL}>{row.build}</td>
                          <td data-field="Замеров" className="ui-table__num">{row.count}</td>
                          {row.suppressed ? (
                            <td colSpan={4} className={`${CODE_CELL} md:text-right`}>мало замеров</td>
                          ) : (
                            <>
                              <td data-field="Среднее" className="ui-table__num">{row.mean}</td>
                              <td data-field="Медиана" className="ui-table__num">{row.p50}</td>
                              <td data-field="95 из 100" className="ui-table__num">{row.p95}</td>
                              <td data-field="Самый долгий" className="ui-table__num">{row.max}</td>
                            </>
                          )}
                        </tr>
                      ))}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </Report>
          )}

          {detail === "counters" && (
            <Report
              title="Счётчики"
              description="Сколько раз за период случилось событие, по всем версиям вместе."
              help={(
                <p>
                  Четыре критичных счётчика стоят наверху экрана и здесь не повторяются. Строки без названия — прочие коды;
                  те, что начинаются с CG-, — ошибки. Внизу служебные счётчики: что расширение не включило в отчёты. Это не ошибки.
                </p>
              )}
            >
              <table className="ui-table hub-records">
                <thead>
                  <tr>
                    <th>Событие</th>
                    <th>Код</th>
                    <th className="ui-table__num">Сколько раз</th>
                  </tr>
                </thead>
                <tbody>
                  {counters.length === 0 && <EmptyRow columns={3}>Счётчиков нет.</EmptyRow>}
                  {counters.map((row) => (
                    <tr key={row.code}>
                      <td>{row.label ?? "—"}</td>
                      <td data-field="Код" className={CODE_CELL}>{row.code}</td>
                      <td data-field="Сколько раз" className="ui-table__num">{row.total}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Report>
          )}

          {detail === "cache" && (
            <Report
              title="Сколько расширение держит у себя"
              description="Размер сохранённых данных и журналов расширения и число его элементов на странице ChatSpace."
              help={(
                <p>
                  Показано значение, которого не превышают 95 отчётов из 100. Нужно не меньше{" "}
                  {formatCount(model.minGroupSize)} отчётов.
                </p>
              )}
            >
              <table className="ui-table hub-records">
                <thead>
                  <tr>
                    <th>Версия расширения</th>
                    <th className="ui-table__num">Сохранённые данные</th>
                    <th className="ui-table__num">Журналы</th>
                    <th className="ui-table__num">Элементов на странице</th>
                  </tr>
                </thead>
                <tbody>
                  {model.footprint.length === 0 && <EmptyRow columns={4}>Данных о размере нет.</EmptyRow>}
                  {model.footprint.map((row) => (
                    <tr key={row.version}>
                      <td data-field="Расширение" className="md:whitespace-nowrap md:font-medium">{row.version}</td>
                      <td data-field="Сохранённые данные" className="ui-table__num">{row.caches}</td>
                      <td data-field="Журналы" className="ui-table__num">{row.logs}</td>
                      <td data-field="Элементов на странице" className="ui-table__num">{row.domNodes}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Report>
          )}
        </div>
      )}
    </div>
  );
}
