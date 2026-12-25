import { useState, type ReactNode } from "react";
import { Disclosure } from "../../components/Disclosure.js";

export interface ChartTableColumn<Row> {
  key: string;
  label: string;
  /** Numbers stand on the right. */
  num?: boolean;
  value: (row: Row) => ReactNode;
}

/**
 * «Числа таблицей» under a chart: no value lives only in a tooltip. Folded, and built
 * at the first opening: a year of days is not worth rendering for nobody.
 */
export function ChartTable<Row>({ rows, columns, rowKey, caption, initiallyOpen, summary }: {
  rows: readonly Row[];
  columns: readonly ChartTableColumn<Row>[];
  rowKey: (row: Row) => string;
  caption: string;
  /** Restore a drilldown into this table without opening other charts. */
  initiallyOpen?: boolean;
  /** Extra totals kept with the detailed figures until the table opens. */
  summary?: ReactNode;
}) {
  const [open] = useState(initiallyOpen);
  return (
    <Disclosure summary="Числа таблицей" lazy open={open}>
      {summary}
      <div className="ui-table-wrap">
        <table className="ui-table ui-table--dense" aria-label={caption}>
          <thead>
            <tr>
              {columns.map((column) => <th key={column.key} scope="col" className={column.num ? "ui-table__num" : undefined}>{column.label}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={rowKey(row)}>
                {columns.map((column) => <td key={column.key} className={column.num ? "ui-table__num" : undefined}>{column.value(row)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Disclosure>
  );
}
