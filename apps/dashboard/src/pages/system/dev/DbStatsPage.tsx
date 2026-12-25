import { useState } from "react";
import { useAdminDbStats } from "@/api/dev";
import { Button, Card, ErrorState, QueryNotice, SearchInput, TableSkeleton } from "@agency_hub_core/ui";
import { PageHeader } from "@/components/ui/PageHeader";
import { Stat, StatGrid, StatGridSkeleton } from "@/components/ui/StatGrid";
import { formatBytes, formatCount, formatDateTime } from "@agency_hub_core/look/format";
import { freshOf } from "../shared.js";

/** The largest tables shown before «Показать все» (the server lists them largest first). */
const TABLES_SHOWN = 15;
/** The latest migrations shown before «Показать все» (the server lists them oldest first). */
const MIGRATIONS_SHOWN = 10;

function ShowAll({ total, shown, open, onToggle }: { total: number; shown: number; open: boolean; onToggle: () => void }) {
  if (total <= shown) return null;
  return (
    <div className="ui-card__foot">
      {open ? `Показаны все: ${total}` : `Показано ${shown} из ${total}`}
      <Button variant="ghost" size="sm" onClick={onToggle} aria-expanded={open}>{open ? "Свернуть" : "Показать все"}</Button>
    </div>
  );
}

const formatSize = (bytes: number) => formatBytes(bytes, { digits: 1 });

/** System → «База данных»: table sizes and the migrations applied. */
export function DbStatsPage() {
  const query = useAdminDbStats();
  const { data } = query;
  const [tableFilter, setTableFilter] = useState("");
  const [migrationFilter, setMigrationFilter] = useState("");
  const [allTables, setAllTables] = useState(false);
  const [allMigrations, setAllMigrations] = useState(false);

  if (!data) {
    return (
      <div className="space-y-6 sys-screen">
        {query.isLoading ? (
          <>
            <StatGridSkeleton count={3} />
            <Card padding="none"><TableSkeleton rows={8} columns={4} /></Card>
          </>
        ) : (
          <Card padding="none"><ErrorState onRetry={query.refetch} /></Card>
        )}
      </div>
    );
  }

  const { tables, migrations } = data;
  const foundTables = tables.filter((row) => row.table.toLowerCase().includes(tableFilter.trim().toLowerCase()));
  const shownTables = allTables ? foundTables : foundTables.slice(0, TABLES_SHOWN);
  // The latest first: the one applied last is what a deploy is checked against.
  const latestFirst = [...migrations].reverse();
  const foundMigrations = latestFirst.filter((row) => row.name.toLowerCase().includes(migrationFilter.trim().toLowerCase()));
  const shownMigrations = allMigrations ? foundMigrations : foundMigrations.slice(0, MIGRATIONS_SHOWN);

  const total = tables.reduce((sum, row) => sum + row.totalBytes, 0);
  const lastMigration = latestFirst[0];

  return (
    <div className="space-y-6 sys-screen">
      <PageHeader fresh={freshOf(query)} />
      <QueryNotice error={query.isError} stale retry={query.refetch} at={query.dataUpdatedAt} />
      <StatGrid className="sys-tiles-3">
        <Stat label="Размер базы" value={formatSize(total)} meta="все таблицы" />
        <Stat label="Таблиц" value={formatCount(tables.length)} />
        <Stat
          label="Миграций"
          value={formatCount(migrations.length)}
          meta={lastMigration ? `последняя ${formatDateTime(lastMigration.appliedAt, { yearUnlessCurrent: true })}` : undefined}
        />
      </StatGrid>

      <Card
        padding="none"
        title={<>Таблицы <span className="hub-count">{foundTables.length}</span></>}
        actions={<SearchInput placeholder="Название таблицы" value={tableFilter} onChange={setTableFilter} />}
      >
        <div className="ui-table-wrap">
          <table className="ui-table hub-records">
            <thead>
              <tr>
                <th>Таблица</th>
                <th className="ui-table__num">Строк (оценка)</th>
                <th className="ui-table__num">Всего</th>
                <th className="ui-table__num">Индексы</th>
              </tr>
            </thead>
            <tbody>
              {foundTables.length === 0 && (
                <tr>
                  <td colSpan={4} className="text-ink-2 md:text-center">{tableFilter.trim() ? "Таблица не найдена." : "Данных о таблицах нет."}</td>
                </tr>
              )}
              {shownTables.map((t) => (
                <tr key={t.table}>
                  <td><span className="sys-code sys-code-strong">{t.table}</span></td>
                  <td data-field="Строк, оценка" className="ui-table__num">{formatCount(t.rowEstimate)}</td>
                  <td data-field="Всего" className="ui-table__num">
                    <div className="hub-storage">
                      <meter min={0} max={total} value={t.totalBytes}
                        aria-label="Доля в известном объёме базы" title={`${(100 * t.totalBytes / total).toFixed(1)}%`} />
                      {formatSize(t.totalBytes)}
                    </div>
                  </td>
                  <td data-field="Индексы" className="ui-table__num">{formatSize(t.indexBytes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ShowAll total={foundTables.length} shown={TABLES_SHOWN} open={allTables} onToggle={() => setAllTables((value) => !value)} />
      </Card>

      <Card
        padding="none"
        title={<>Миграции <span className="hub-count">{foundMigrations.length}</span></>}
        actions={<SearchInput placeholder="Название миграции" value={migrationFilter} onChange={setMigrationFilter} />}
      >
        <div className="ui-table-wrap">
          <table className="ui-table hub-records">
            <thead>
              <tr>
                <th>Миграция</th>
                <th>Применена</th>
              </tr>
            </thead>
            <tbody>
              {foundMigrations.length === 0 && (
                <tr>
                  <td colSpan={2} className="text-ink-2 md:text-center">{migrationFilter.trim() ? "Миграция не найдена." : "Миграций нет."}</td>
                </tr>
              )}
              {shownMigrations.map((m) => (
                <tr key={m.name}>
                  <td><span className="sys-code sys-code-strong">{m.name}</span></td>
                  <td data-field="Применена" data-cell="wide" className="ui-table__muted md:whitespace-nowrap">{formatDateTime(m.appliedAt, { yearUnlessCurrent: true })}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ShowAll total={foundMigrations.length} shown={MIGRATIONS_SHOWN} open={allMigrations} onToggle={() => setAllMigrations((value) => !value)} />
      </Card>
    </div>
  );
}
