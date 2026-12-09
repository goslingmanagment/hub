import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { millsToNumber, sumMills } from "@agency_hub_core/shared";
import type { ResolvedPeriod } from "@agency_hub_core/ui/period";
import type { SaleKind } from "@agency_hub_core/ui/people/words";

/**
 * «Команда → Продажи» of a person: what the period's money is made of, the best fans, the pages, and the fans written
 * to and who of them paid. Pure (tests/workboard-person-sales.test.ts); the screen's reads are data.ts.
 */

type Stats = NonNullable<KernelOperationResponse<"teamChatterStats">["stats"]>;
type ChatterNumbersAnswer = KernelOperationResponse<"teamChatterNumbers">;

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
   * The fans written to in the period's shifts and, of them, who paid before a shift's end: Hub's (`teamChatterNumbers`),
   * a fan once a page over the period, every page. null — not known: no shift, a page picked, not read for this period,
   * or Hub's numbers hold other shifts than the sales.
   */
  fans: { written: number; paid: number } | null;
}

/** The person's `teamChatterNumbers` read: its answer and the period the screen asked it for. */
export interface PersonNumbersRead {
  answer: ChatterNumbersAnswer | undefined;
  /** The screen's period as the read takes it (`numbersWindow`, shared/reads.ts); null — longer than Hub reads. */
  asked: { from: string; to: string } | null;
}

/**
 * The person's fans written to and paid over the period, a fan once a page (Hub's `week`: the same fan in two shifts is
 * one fan). null when the answer is not of what the screen shows: another period (a read still on its way, or an old
 * one), a page picked (Hub counts every page of the reader's), no shift of the person in it, or other shifts than the
 * sales' (`shifts`, the statistics' shifts of the period): Hub's numbers take a shift by its middle, the statistics by its
 * report day, so a night on the period's edge may be in one alone. The person is found by any of their logins
 * (`logins`): the answer names only the logins that worked its shifts. Pure.
 */
export function personFansOf(
  read: PersonNumbersRead,
  logins: readonly number[],
  page: string | null,
  shifts: ReadonlyArray<{ startedAt: string }>,
): { written: number; paid: number } | null {
  const { answer, asked } = read;
  if (page !== null || asked === null || answer === undefined) return null;
  if (Date.parse(answer.from) !== Date.parse(asked.from) || Date.parse(answer.to) !== Date.parse(asked.to)) return null;
  const person = answer.chatters.find((one) => one.userIds.some((id) => logins.includes(id)));
  if (person === undefined || person.shifts.length === 0) return null;
  if (!sameStarts(person.shifts, shifts)) return null;
  return { written: person.week.fansWritten, paid: person.week.fansPaid };
}

/** Whether two lists of shifts begin at the same moments, as many of each. */
function sameStarts(left: ReadonlyArray<{ startedAt: string }>, right: ReadonlyArray<{ startedAt: string }>): boolean {
  if (left.length !== right.length) return false;
  const starts = (list: ReadonlyArray<{ startedAt: string }>) => list.map((one) => Date.parse(one.startedAt)).sort((a, b) => a - b);
  const [a, b] = [starts(left), starts(right)];
  return a.every((start, index) => start === b[index]);
}

const KIND_ORDER: readonly SaleKind[] = ["ppv", "tip", "subscription", "post"];

/**
 * The period's cut of a person's statistics: the sales of their shifts and their money with no shift (`withoutShift`,
 * the owner's decision on a day off), by the day each counts on; the fans from the person's numbers (`personFansOf`),
 * found by any of `userIds` (every login of the person; absent — the statistics' own) or of the logins of the shifts.
 * Pure.
 */
export function personSalesOf(
  stats: Stats,
  period: ResolvedPeriod,
  page: string | null,
  numbers: PersonNumbersRead,
  userIds: readonly number[] = [stats.user.userId],
): PersonSales {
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

  const logins = [...new Set([...userIds, stats.user.userId, ...shifts.flatMap((shift) => (shift.userId === undefined ? [] : [shift.userId]))])];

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
    fans: personFansOf(numbers, logins, page, shifts),
  };
}
