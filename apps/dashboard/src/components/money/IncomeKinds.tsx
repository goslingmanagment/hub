import { isHubBeta } from "@/lib/hubEdition";
import { Link } from "react-router";
import { formatMills } from "@/lib/format";
import { SOURCE_LABELS } from "@/lib/revenueDisplay";
import { MoneyDelta } from "./Delta.js";

/** One kind of income of a report, with its previous window when it has one. */
export interface IncomeKindRow {
  canonicalType: string;
  currentNetMills: number;
  previousNetMills: number | null;
  deltaNetMills: number | null;
  deltaPct: number | null;
}

/** The report's kinds, biggest first: `comparison.sources`, for all time `breakdown`.
 *  Nothing is computed here: every sum is the server's. */
export function incomeKindRows(report: {
  comparison?: { sources?: ReadonlyArray<IncomeKindRow> | undefined } | null | undefined;
  breakdown: ReadonlyArray<{ canonicalType: string; netAmountMills: number }>;
}): IncomeKindRow[] {
  const rows = report.comparison?.sources ?? report.breakdown.map((source) => ({
    canonicalType: source.canonicalType,
    currentNetMills: source.netAmountMills,
    previousNetMills: null,
    deltaNetMills: null,
    deltaPct: null,
  }));
  return [...rows].sort((a, b) => b.currentNetMills - a.currentNetMills || a.canonicalType.localeCompare(b.canonicalType));
}

/**
 * «Вид дохода · Доход · Прошлый период · Изменение», the same table wherever money is
 * broken down: Главная, a page's summary. `amountLink`: a sum opens the operations it
 * is made of, with the exact window (`buildRevenueTransactionsRoute`). `compare`
 * false drops the two columns: there is nothing to compare all time with.
 */
export function IncomeKinds({ rows, label, compare, previousLabel = "Прошлый период", amountLink, total }: {
  rows: readonly IncomeKindRow[];
  /** What the table is about, for a screen reader: «Виды дохода mia-1». */
  label: string;
  compare: boolean;
  previousLabel?: string;
  amountLink?: ((type: string | undefined, previous: boolean) => string | null) | undefined;
  /** The last row, from the server's own total. */
  total?: { label: string; currentNetMills: number; previousNetMills: number | null; deltaNetMills: number | null; deltaPct: number | null } | undefined;
}) {
  const amount = (row: Omit<IncomeKindRow, "canonicalType"> & { canonicalType?: string }, previous: boolean) => {
    const value = previous ? row.previousNetMills : row.currentNetMills;
    if (value === null) return "—";
    const to = isHubBeta || row.canonicalType ? amountLink?.(row.canonicalType, previous) : null;
    const id = `income-${previous ? "previous" : "current"}-${row.canonicalType ?? "total"}`;
    return to ? <Link id={isHubBeta ? id : undefined} className="money-link" to={to} title={isHubBeta ? "Открыть операции" : undefined}>{formatMills(value)}</Link> : formatMills(value);
  };
  return (
    <div className="table-wrap">
      <table className={isHubBeta ? "data-table hub-income" : "data-table"} data-comparison={compare ? "full" : "none"} aria-label={label}>
        <thead>
          <tr>
            <th scope="col">Вид дохода</th>
            <th scope="col" className="num">Доход</th>
            {compare && <th scope="col" className="num">{isHubBeta ? <><span className="home-long">{previousLabel}</span><span className="home-short">Было</span></> : previousLabel}</th>}
            {compare && <th scope="col" className="num">Изменение</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.canonicalType}>
              <td>{SOURCE_LABELS[row.canonicalType] ?? row.canonicalType}</td>
              <td className="num">{amount(row, false)}</td>
              {compare && <td className="num muted">{amount(row, true)}</td>}
              {compare && <td className="num"><MoneyDelta mills={row.deltaNetMills} pct={row.deltaPct} bare /></td>}
            </tr>
          ))}
          {total && (
            <tr className="row-total">
              <td>{total.label}</td>
              <td className="num">{amount(total, false)}</td>
              {compare && <td className="num">{amount(total, true)}</td>}
              {compare && <td className="num"><MoneyDelta mills={total.deltaNetMills} pct={total.deltaPct} bare /></td>}
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
