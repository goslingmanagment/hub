import { payMillsOf } from "../../money.ts";
import type { WbLedgerPayDay, WbLedgerPersonNow, WbOwnDeduction } from "../kinds/ledgerPay.ts";

/**
 * How the agency ledger's pay is shown: the same whether the ledger has just answered or its answer stands in Workboard's
 * rows. Nothing is accrued here: the ledger's own numbers are added up as the ledger adds them, micro-dollars first, and
 * rounded to the cent once.
 */

/** The ledger's own limits (payroll/payouts.go): the debts are rebuilt every hour, the sheets collected every hour. */
const DEBTS_STALE_MS = 2 * 60 * 60_000;
const SHEETS_STALE_MS = 3 * 60 * 60_000;

/** Never (null) or unreadable is old. */
function olderThan(at: string | null, limit: number, now: Date): boolean {
  const time = at === null ? NaN : Date.parse(at);
  return Number.isNaN(time) || now.getTime() - time > limit;
}

export const ledgerDebtsStale = (rebuiltAt: string | null, now: Date) => olderThan(rebuiltAt, DEBTS_STALE_MS, now);
export const ledgerSheetsStale = (collectedAt: string | null, now: Date) => olderThan(collectedAt, SHEETS_STALE_MS, now);

/** A person of «Выплаты»: what is true now, with the days and the sums of a period. */
export function ledgerPersonOf(now: WbLedgerPersonNow, period: { days: readonly WbLedgerPayDay[]; accruedMicros: number; paidMicros: number }) {
  const { slug, name, aliases, status, hubUser, ...money } = now;
  return {
    slug, name, aliases, status, hubUser,
    days: period.days.map(({ date, model, amountMicros, worked, source }) => ({ date, model, amountMills: payMillsOf(amountMicros), worked, source })),
    accruedMills: payMillsOf(period.accruedMicros),
    paidMills: payMillsOf(period.paidMicros),
    ...money,
  };
}

/** One's own pay as the ledger tells it; the days may be one a date and model, or one a date. */
export interface LedgerOwnPay {
  days: readonly { date: string; amountMicros: number; paidMicros: number; unpaidMicros: number }[];
  /** Absent — the ledger has no such breakdown. */
  potPay?: readonly { date: string; code: string; distributions: number; amountMicros: number }[] | null | undefined;
  payouts: readonly { date: string; amountMicros: number }[];
  balanceMicros: number;
  oldestUnpaidDate: string | null;
  lastPayout: { date: string; amountMicros: number } | null;
  deductions: readonly Omit<WbOwnDeduction, "open">[];
  /** «» — not switched. */
  reportsFrom: string;
  checks: { stale: boolean };
  generatedAt: string;
}

export interface OwnPay {
  accruedMills: number;
  potPay: { amountMills: number; pots: { code: string; distributions: number; amountMills: number }[] } | null;
  paidMills: number;
  balanceMills: number;
  oldestUnpaidDate: string | null;
  lastPayout: { date: string; amountMills: number } | null;
  days: { date: string; amountMills: number; potPayMills: number | null; state: "paid" | "to_pay" | "none"; paidMills: number; unpaidMills: number }[];
  deductions: {
    eventId: number; kind: "deduct" | "restore"; date: string; reportDate: string; fanName: string | null;
    amountMills: number; waivedMills: number; state: "open" | "settled" | "returned";
  }[];
  reportsFrom: string | null;
  stale: boolean;
  generatedAt: string;
}

/**
 * The person's own sums: the days by date (every model of a day added up in micro-dollars, then to the ledger's cent, as a
 * row shows it), and the window's totals as the sums of what is shown — the window's day rows, each payout to its cent — so a
 * total is never a cent apart from its rows.
 */
export function ownPayOf(pay: LedgerOwnPay, window: { from: string; to: string }): OwnPay {
  const inWindow = (date: string) => date >= window.from && date <= window.to;
  const byDate = new Map<string, { amount: number; paid: number; unpaid: number; pot: number }>();
  for (const one of pay.days) {
    const sum = byDate.get(one.date) ?? { amount: 0, paid: 0, unpaid: 0, pot: 0 };
    sum.amount += one.amountMicros;
    sum.paid += one.paidMicros;
    sum.unpaid += one.unpaidMicros;
    byDate.set(one.date, sum);
  }
  // These are already earnings from booked entries. Never price a live pot or add it to the day's accrual.
  const byPot = new Map<string, { amount: number; distributions: number }>();
  const complete = pay.potPay?.every((row) => byDate.has(row.date));
  for (const row of pay.potPay ?? []) {
    const total = byDate.get(row.date);
    if (!total) continue;
    total.pot += row.amountMicros;
    if (!inWindow(row.date)) continue;
    const pot = byPot.get(row.code) ?? { amount: 0, distributions: 0 };
    pot.amount += row.amountMicros;
    pot.distributions += row.distributions;
    byPot.set(row.code, pot);
  }
  const days = [...byDate.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([date, sum]) => ({
      date,
      amountMills: payMillsOf(sum.amount),
      potPayMills: complete ? payMillsOf(sum.pot) : null,
      state: sum.unpaid > 0 ? "to_pay" as const : sum.paid > 0 ? "paid" as const : "none" as const,
      paidMills: payMillsOf(sum.paid),
      unpaidMills: payMillsOf(sum.unpaid),
    }));
  const period = days.filter((one) => inWindow(one.date));
  const potTotal = period.reduce((sum, one) => sum + (one.potPayMills ?? 0), 0);
  return {
    accruedMills: period.reduce((sum, one) => sum + one.amountMills, 0),
    potPay: !complete ? null : {
      amountMills: potTotal,
      pots: [...byPot].map(([code, pot]) => ({
        // A sole pot is exactly the same total as the day rows. Independent subtotals may round apart.
        code, distributions: pot.distributions, amountMills: byPot.size === 1 ? potTotal : payMillsOf(pot.amount),
      })),
    },
    paidMills: pay.payouts.filter((one) => inWindow(one.date)).reduce((sum, one) => sum + payMillsOf(one.amountMicros), 0),
    balanceMills: payMillsOf(pay.balanceMicros),
    oldestUnpaidDate: pay.oldestUnpaidDate,
    lastPayout: pay.lastPayout === null ? null : { date: pay.lastPayout.date, amountMills: payMillsOf(pay.lastPayout.amountMicros) },
    days,
    deductions: pay.deductions.map((one) => ({
      eventId: one.eventId,
      kind: one.kind,
      date: one.date,
      reportDate: one.reportDate,
      fanName: one.fanName.trim() === "" ? null : one.fanName,
      amountMills: payMillsOf(one.amountMicros),
      waivedMills: payMillsOf(one.waivedMicros),
      state: one.state,
    })),
    reportsFrom: /^\d{4}-\d{2}-\d{2}$/.test(pay.reportsFrom) ? pay.reportsFrom : null,
    stale: pay.checks.stale,
    generatedAt: pay.generatedAt,
  };
}
