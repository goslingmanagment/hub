import { Fragment, type ReactNode } from "react";

import { cx } from "@agency_hub_core/ui";
import { ChartTable, type ChartTableColumn } from "@agency_hub_core/ui/console/charts/ChartTable";
import { formatCount, formatSignedPercent } from "@agency_hub_core/look/format";

import { changePercent, formatWatchTime, type Kpi } from "./creator-stats-model.js";

/**
 * A block of «Статистика»: a title, one sentence of what it shows, the choice of
 * measure on the right (never a period: that is the header's), the body. Nothing
 * else: no badges of collection, no «?» — the explanations live in «Как это
 * считается» at the bottom of the tab. `wide`: both columns of its grid.
 */
export function StatsCard({ title, description, measure, wide = false, children, footer, id }: {
  title: string;
  description?: ReactNode;
  measure?: ReactNode;
  wide?: boolean;
  children: ReactNode;
  footer?: ReactNode;
  id: string;
}) {
  return (
    <section className={cx("ui-card stats-card", wide && "xl:col-span-2")} aria-labelledby={id} id={`${id}-card`}>
      <div className="ui-card__head">
        <div className="min-w-0">
          <h2 className="ui-card__title" id={id}>{title}</h2>
          {description && <p className="ui-card__desc">{description}</p>}
        </div>
        {measure && <div className="ui-card__actions">{measure}</div>}
      </div>
      {children}
      {footer && <div className="ui-card__foot">{footer}</div>}
    </section>
  );
}

/** The body of a chart card: the chart, then «Числа таблицей». */
export function ChartBody<Row>({ chart, rows, columns, rowKey, caption }: {
  chart: ReactNode;
  rows: readonly Row[];
  columns: readonly ChartTableColumn<Row>[];
  rowKey: (row: Row) => string;
  caption: string;
}) {
  return (
    <div className="ui-card__body">
      {chart}
      <div className="mt-3">
        <ChartTable rows={rows} columns={columns} rowKey={rowKey} caption={caption} />
      </div>
    </div>
  );
}

const MINUS = "−";

/** A whole number with its sign: «+404», «−79», «0». */
export function formatSignedCount(value: number): string {
  if (value === 0) return "0";
  return `${value > 0 ? "+" : MINUS}${formatCount(Math.abs(value))}`;
}

/**
 * The change of a counter or a time against the last period: «−34 141 (−13 %)»,
 * the amount in the colour of its direction, the percent quiet. Nothing to
 * compare with is «—». More is better here, so up is the up colour.
 */
export function KpiDelta({ kpi, unit = "count" }: { kpi: Kpi | null; unit?: "count" | "duration" }) {
  if (kpi === null || kpi.value === null || kpi.previous === null) {
    return (
      <span className="ui-delta ui-delta--none">
        <span aria-hidden="true">—</span>
        <span className="sr-only">нет сравнения</span>
      </span>
    );
  }
  const change = kpi.value - kpi.previous;
  const pct = changePercent(kpi);
  const tone = change > 0 ? "ui-delta--better" : change < 0 ? "ui-delta--worse" : "";
  const amount = unit === "duration"
    ? `${change > 0 ? "+" : change < 0 ? MINUS : ""}${formatWatchTime(Math.abs(change))}`
    : formatSignedCount(change);
  return (
    <span className="ui-delta">
      <span className={tone}>{amount}</span>
      {pct !== null && <span className="ui-delta__pct"> ({formatSignedPercent(pct)})</span>}
    </span>
  );
}

/**
 * Two or three parts of one number, each kept whole on its line: «продажи $1,200.00 · возвраты −$20.00»,
 * «видео 3 210 · фото 9 870». A part never breaks inside; the line breaks between them.
 */
export function Parts({ parts }: { parts: ReadonlyArray<string | null | undefined> }) {
  const shown = parts.filter((part): part is string => typeof part === "string" && part.length > 0);
  // The dot keeps to the part before it: a line breaks after «·», never before it.
  return (
    <>
      {shown.map((part, index) => (
        <Fragment key={part}>
          {index > 0 && "\u00a0· "}
          <span className="stats-part">{part}</span>
        </Fragment>
      ))}
    </>
  );
}
