import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { millsToNumber, sumMills } from "@agency_hub_core/shared";
import type { ResolvedPeriod } from "@agency_hub_core/ui/period";
import type { SaleKind } from "@agency_hub_core/ui/people/words";

/**
 * «Команда → Продажи» of a person: what the period's money is made of, the best fans, the pages, and the fans written
 * to and who of them paid. Pure (tests/workboard-person-sales.test.ts); the screen's reads are data.ts.
 */

type Stats = NonNullable<KernelOperationResponse<"teamChatterStats">["stats"]>;

export interface PersonSales {
  /** The period's sales by kind (exact: from the shifts' sales). */
  byKind: { kind: SaleKind; netMills: number }[];
  totalNetMills: number;
  /** The fans who brought the most in the period (its shifts and its money with no shift), up to five. */
  topFans: { fanName: string | null; pageLabel: string; netMills: number; sales: number }[];
  /** The other paying fans (by name and page) and their money. */
  restFans: { count: number; netMills: number };
  /** Per page: sales and minutes on it. */
  pages: { pageLabel: string; platform: string | null; netMills: number; sales: number }[];
  /**
   * The fans written to in the period's shifts and, of them, who paid before a shift's end: Hub's (`totals` of the
   * statistics, read for the period's own window), a fan once a page over the period, every page. null — not known: no
   * shift in the period, or a page picked (Hub counts every page of the reader's).
   */
  fans: { written: number; paid: number } | null;
}

const KIND_ORDER: readonly SaleKind[] = ["ppv", "tip", "subscription", "post"];

/**
 * The period's cut of a person's statistics (read for the period's own window: `teamChatterStats` with its `days` and
 * `until`): the sales of their shifts and their money with no shift (`withoutShift`, the owner's decision on a day off),
 * by the day each counts on; the fans written to and who paid, Hub's own count over the period (a fan once a page). Pure.
 */
export function personSalesOf(stats: Stats, period: ResolvedPeriod, page: string | null): PersonSales {
  const shifts = stats.shifts.filter((shift) => shift.date >= period.from && shift.date <= period.to);
  const offShift = (stats.withoutShift ?? []).filter((sale) => sale.date >= period.from && sale.date <= period.to);
  const sales = [...shifts.flatMap((shift) => shift.sales), ...offShift].filter((sale) => page === null || sale.pageLabel === page);
  const byKind = KIND_ORDER.map((kind) => ({ kind, netMills: millsToNumber(sumMills(sales.filter((sale) => sale.kind === kind).map((sale) => sale.netMills))) }));
  const totalNetMills = millsToNumber(sumMills(sales.map((sale) => sale.netMills)));

  const fans = new Map<string, { fanName: string | null; pageLabel: string; netMills: number; sales: number }>();
  for (const sale of sales) {
    if (sale.fanName === null) continue;
    const key = `${sale.pageLabel}\u0000${sale.fanName}`;
    const fan = fans.get(key) ?? { fanName: sale.fanName, pageLabel: sale.pageLabel, netMills: 0, sales: 0 };
    fan.netMills = millsToNumber(sumMills([fan.netMills, sale.netMills]));
    fan.sales += 1;
    fans.set(key, fan);
  }
  const ranked = [...fans.values()].sort((a, b) => b.netMills - a.netMills);
  const topFans = ranked.slice(0, 5);
  const rest = ranked.slice(5);
  const restFans = { count: rest.length, netMills: millsToNumber(sumMills(rest.map((fan) => fan.netMills))) };

  const platformOf = new Map(stats.pages.map((one) => [one.pageLabel, one.platform]));
  const pages = new Map<string, { pageLabel: string; platform: string | null; netMills: number; sales: number }>();
  for (const sale of sales) {
    const one = pages.get(sale.pageLabel) ?? { pageLabel: sale.pageLabel, platform: platformOf.get(sale.pageLabel) ?? null, netMills: 0, sales: 0 };
    one.netMills = millsToNumber(sumMills([one.netMills, sale.netMills]));
    one.sales += 1;
    pages.set(sale.pageLabel, one);
  }

  return {
    byKind,
    totalNetMills,
    topFans,
    restFans,
    pages: [...pages.values()].sort((a, b) => b.netMills - a.netMills),
    fans: page !== null || shifts.length === 0 ? null : { written: stats.totals.fansWritten, paid: stats.totals.fansPaid },
  };
}
