import { moscowDayOfMs } from "../../time.ts";
import type { WbRowSource } from "../rows.ts";

export interface LedgerPeriod {
  /** «2026-11», in order; of the ones to come there is nothing yet, and they are not here. */
  months: string[];
  /** Where what is true now is told. */
  current: string;
  /** Every day of the period is in the rows. False — it goes further back than they do, or the month has just turned. */
  mirrored: boolean;
}

/** The months of the ledger's answers a period is put together from. */
export function ledgerPeriod(rows: WbRowSource, { from, to }: { from: string; to: string }, now: Date): LedgerPeriod {
  const today = moscowDayOfMs(now.getTime());
  const current = today.slice(0, 7);
  const last = to.slice(0, 7) < current ? to.slice(0, 7) : current;
  const months: string[] = [];
  for (let month = from.slice(0, 7); month <= last; month = monthAfter(month)) months.push(month);
  const mirrored = rows.one("ledgerPay", "mirrored")?.x.mirrored;
  return { months, current, mirrored: mirrored !== undefined && from >= mirrored.from && today <= mirrored.to };
}

function monthAfter(month: string): string {
  const [year, number] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, number, 1)).toISOString().slice(0, 7);
}
