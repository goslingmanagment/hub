import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { millsToNumber, sumMills, type TeamPersonSales } from "@agency_hub_core/shared";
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
   * The fans written to in the period's shifts and, of them, who paid before a shift's end, a fan once a page over the
   * period, every page. null — not known: not here yet, no shift in the period, or a page picked (Hub counts every page of
   * the reader's).
   */
  fans: { written: number; paid: number } | null;
}

const KIND_ORDER: readonly SaleKind[] = ["ppv", "tip", "subscription", "post"];

/** Hub's statistics of the person as the rows tell them: the shifts and the sales of the period's days. Pure. */
export function soldOf(stats: Stats, period: Pick<ResolvedPeriod, "from" | "to">): TeamPersonSales {
  const within = ({ date }: { date: string }) => date >= period.from && date <= period.to;
  const platformOf = new Map(stats.pages.map((one) => [one.pageLabel, one.platform]));
  const shifts = stats.shifts.filter(within);
  return {
    shifts: shifts.length,
    sales: [...shifts.flatMap((shift) => shift.sales), ...(stats.withoutShift ?? []).filter(within)]
      .map(({ kind, netMills, pageLabel, fanName }) => ({ kind, netMills, pageLabel, fanName, platform: platformOf.get(pageLabel) ?? null })),
  };
}

/**
 * A person's period: the sales of their shifts and their money with no shift (the owner's decision on a day off). `fans` —
 * the fans written to and who paid, Hub's own count over the period (`totals` of the statistics, a fan once a page); null —
 * not here yet. Pure.
 */
export function personSalesOf(sold: TeamPersonSales, fans: PersonSales["fans"], page: string | null): PersonSales {
  const sales = sold.sales.filter((sale) => page === null || sale.pageLabel === page);
  const byKind = KIND_ORDER.map((kind) => ({ kind, netMills: millsToNumber(sumMills(sales.filter((sale) => sale.kind === kind).map((sale) => sale.netMills))) }));
  const totalNetMills = millsToNumber(sumMills(sales.map((sale) => sale.netMills)));

  const payers = new Map<string, { fanName: string | null; pageLabel: string; netMills: number; sales: number }>();
  for (const sale of sales) {
    if (sale.fanName === null) continue;
    const key = `${sale.pageLabel}\u0000${sale.fanName}`;
    const fan = payers.get(key) ?? { fanName: sale.fanName, pageLabel: sale.pageLabel, netMills: 0, sales: 0 };
    fan.netMills = millsToNumber(sumMills([fan.netMills, sale.netMills]));
    fan.sales += 1;
    payers.set(key, fan);
  }
  const ranked = [...payers.values()].sort((a, b) => b.netMills - a.netMills);
  const topFans = ranked.slice(0, 5);
  const rest = ranked.slice(5);
  const restFans = { count: rest.length, netMills: millsToNumber(sumMills(rest.map((fan) => fan.netMills))) };

  const pages = new Map<string, { pageLabel: string; platform: string | null; netMills: number; sales: number }>();
  for (const sale of sales) {
    const one = pages.get(sale.pageLabel) ?? { pageLabel: sale.pageLabel, platform: sale.platform, netMills: 0, sales: 0 };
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
    fans: page !== null || sold.shifts === 0 ? null : fans,
  };
}
