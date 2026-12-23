import { SALE_FACTS_FIX_FROM, listShiftRows, type Database } from "@agency_hub_core/db";

import { moscowDayOf } from "./chatter-shifts.ts";
import { memoOf, remembered, type MemoKeep } from "./read-memo.ts";
import { computeSaleHomes, countedLinesOf, registrySlots, saleHomeRowOf, workPiecesOf, type CountedLine } from "./sale-homes.ts";
import { SALE_RULE } from "./sale-rule.ts";
import type { PeopleLogins, ScreenHome, ShareHolding } from "./sale-rule-screens.ts";

/**
 * The homes computed now, for the screens: of the days `sale_homes` does not settle yet (sale-rule-screens.ts, THE
 * HOMES). One Moscow day is one computation and one answer in the api's memory (read-memo.ts), the same for every
 * reader: it holds every sale of the day, of both realms, and nobody's rights; a reader takes the sales they asked for,
 * already cut to their pages.
 *
 * - An open day (today, and a day a shift still going on began on) is made anew every few seconds.
 * - A past day with a PPV that waits for its sender, or with a sale no row has yet, changes when a sale, a report or a
 *   person does — and when a sender comes online (`arrivals`): a shift of theirs can close the wait early.
 *
 * A sale the kept day does not have (it came a moment ago) is never dropped: its day is computed again for it.
 *
 * NEVER in a transaction and never for a write: there `homesMemoryServes` is false, and `sale_homes` is computed by
 * `refreshSaleHomesForDay` alone. Without the memory (the worker, the switch off, an erasure open) the screens compute
 * one window, as before.
 */

const DAY_MS = 86_400_000;

const OPEN_DAY: MemoKeep = { drops: ["sales", "report", "people"], freshMs: 4_000, serveMs: 15_000 };
const UNSETTLED_DAY: MemoKeep = { drops: ["sales", "report", "people", "arrivals"], freshMs: 60_000, serveMs: 60_000 };

/** Days computed at once: each reads a week of work. */
const DAYS_AT_ONCE = 2;

/** A reader whose clock is further from the memory's than this is not reading the present: computed for them alone. */
const PRESENT_MS = 60_000;

/** A sale's home computed now, and where `sale_homes` would hold its shares. Shared by readers: never changed. */
export interface HomeNow {
  home: ScreenHome;
  occurredAt: number;
  /** By share, as `home` lists them; null — not read (a sale before the cut of the fixed facts). */
  holding: readonly ShareHolding[] | null;
}

export interface HomesNow {
  homes: ReadonlyMap<number, HomeNow>;
  /** Every sale the computation covered: its reports were read. */
  coveredIds: ReadonlySet<number>;
  /** The report lines counting each covered sale, by the reports this computation read. */
  counted: ReadonlyMap<number, readonly CountedLine[]>;
  logins: PeopleLogins | undefined;
}

export const moscowDayStart = (day: string) => Date.parse(`${day}T00:00:00+03:00`);

/** The homes of the sales in [from, to) computed now; `only` — of these alone (the rest of the window is still covered). */
export async function computeHomesNow(db: Database, input: { from: Date; to: Date; now: Date; only?: ReadonlySet<number> }): Promise<HomesNow> {
  const computed = await computeSaleHomes(db, { from: input.from, to: input.to, now: input.now, slots: registrySlots(db) });
  const { answer } = computed;
  // The shift rows holding the shares of a sale from the cut of the fixed facts, as the hourly job names them
  // (`saleHomeRowOf`): what tells a share counted in its own shift's report from a «долёт» into another's.
  const fixedFrom = moscowDayStart(SALE_FACTS_FIX_FROM);
  const fixed = (sale: { occurredAt: string }) => Date.parse(sale.occurredAt) >= fixedFrom;
  const asked = (sale: { transactionRef: string }) => input.only?.has(Number(sale.transactionRef)) ?? true;
  const shiftRows = answer.sales.some((sale) => asked(sale) && fixed(sale))
    ? await listShiftRows(db, { from: new Date(Date.parse(answer.workFrom) - DAY_MS), to: new Date(Date.parse(answer.workTo) + DAY_MS) })
    : null;
  const pieces = shiftRows === null ? null : workPiecesOf(answer.works);
  const homes = new Map<number, HomeNow>();
  answer.sales.forEach((sale, at) => {
    if (!asked(sale)) return;
    const home = computed.homes[at]!;
    const id = Number(sale.transactionRef);
    const row = shiftRows === null || pieces === null || !fixed(sale) ? null : saleHomeRowOf({
      sale, home, pageId: computed.pageIds.get(sale.pageLabel) ?? 0, pieces, logins: computed.logins, shiftRows, rule: SALE_RULE,
    });
    homes.set(id, {
      home: {
        transactionId: id, kind: home.kind, reason: home.reason,
        shares: home.shares.map((share) => ({ userId: share.userId, workRef: share.workRef, mills: share.mills })),
      },
      occurredAt: Date.parse(sale.occurredAt),
      holding: row === null ? null : row.shares.map((share) => ({ shiftId: share.shiftId, daySource: share.daySource })),
    });
  });
  const coveredIds = new Set(answer.sales.map((sale) => Number(sale.transactionRef)));
  // A report counts sales of other days too: this computation's reading of them is not whole, only its own sales'.
  const counted = new Map([...countedLinesOf(computed.reports)].filter(([id]) => coveredIds.has(id)));
  return { homes, coveredIds, counted, logins: computed.logins };
}

/** Whether the api's memory serves the homes to a reader of this moment. */
export async function homesMemoryServes(db: Database, now: Date): Promise<boolean> {
  const memo = memoOf({ db });
  if (memo === undefined || Math.abs(memo.now() - now.getTime()) > PRESENT_MS) return false;
  const guard = await memo.guard();
  return guard.enabled && guard.open === 0;
}

/**
 * The homes of `sales` by their Moscow days through the memory, each day whole; `openFrom` — where the open window begins
 * (`openWindowFrom`). A sale its kept day lacks has the day computed again, under a name of its own: one that never has a
 * home (its page hidden) costs one computation per keep, not one per request.
 */
export async function homesOfDays(
  db: Database,
  input: { sales: ReadonlyArray<{ transactionId: number; occurredAt: Date }>; openFrom: number; now: Date },
): Promise<HomesNow> {
  const byDay = new Map<string, Array<{ transactionId: number; occurredAt: Date }>>();
  for (const sale of input.sales) {
    const day = moscowDayOf(sale.occurredAt.getTime());
    byDay.set(day, [...(byDay.get(day) ?? []), sale]);
  }
  const homes = new Map<number, HomeNow>();
  const coveredIds = new Set<number>();
  const counted = new Map<number, readonly CountedLine[]>();
  let logins: PeopleLogins | undefined;
  const openDay = moscowDayOf(input.openFrom);

  const readDay = async (day: string, sales: ReadonlyArray<{ transactionId: number; occurredAt: Date }>) => {
    const open = day >= openDay;
    const keep = open ? OPEN_DAY : UNSETTLED_DAY;
    const key = `homes|${day}|${open ? "open" : "unsettled"}`;
    const from = moscowDayStart(day);
    const last = Math.max(...sales.map((sale) => sale.occurredAt.getTime()));
    const to = new Date(Math.min(from + DAY_MS, Math.max(input.now.getTime(), last + 1)));
    const compute = () => computeHomesNow(db, { from: new Date(from), to, now: input.now });
    let found = await remembered({ db }, key, keep, compute);
    const absent = sales.flatMap((sale) => (found.coveredIds.has(sale.transactionId) ? [] : [sale.transactionId]));
    if (absent.length > 0) found = await remembered({ db }, `${key}|absent|${absent.sort((a, b) => a - b).join(",")}`, keep, compute);
    for (const { transactionId } of sales) {
      const home = found.homes.get(transactionId);
      if (home !== undefined) homes.set(transactionId, home);
      if (found.coveredIds.has(transactionId)) coveredIds.add(transactionId);
      const lines = found.counted.get(transactionId);
      if (lines !== undefined) counted.set(transactionId, lines);
    }
    logins = found.logins ?? logins;
  };

  const days = [...byDay].sort(([left], [right]) => (left < right ? 1 : -1));
  const next = async (): Promise<void> => {
    for (let one = days.shift(); one !== undefined; one = days.shift()) await readDay(...one);
  };
  await Promise.all(Array.from({ length: Math.min(DAYS_AT_ONCE, days.length) }, next));
  return { homes, coveredIds, counted, logins };
}
