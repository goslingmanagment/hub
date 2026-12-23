import type { WbBuilder } from "../builder.ts";
import { ledgerDebtsStale, ledgerPersonOf, ledgerSheetsStale } from "../rules/ledger-pay.ts";
import { ledgerPeriod } from "../rules/ledger-period.ts";

export interface WbTeamLedgerPayouts {
  from: string;
  to: string;
  accrualFrom: string;
  factsFrom: string | null;
  reportsFrom: string | null;
  termsHubFrom: string | null;
  basisHubFrom: string | null;
  generatedAt: string;
  people: ReturnType<typeof ledgerPersonOf>[];
  checks: { stale: boolean; lastSheetsCollectAt: string | null; lastRebuildAt: string | null; debtsStale: boolean; sheetsStale: boolean };
  serverNow: string;
}

/** Everybody's pay of a period and what the agency owes now; null — the rows do not answer, the ledger does. */
export const teamLedgerPayoutsBuilder: WbBuilder<{ from: string; to: string }, WbTeamLedgerPayouts | null> = {
  operation: "teamLedgerPayouts",
  build: (rows, { from, to }, _viewer, now) => {
    const { mirrored, months, current } = ledgerPeriod(rows, { from, to }, now);
    const today = rows.one("ledgerPay", current)?.x.everyone?.now;
    const parts = months.map((month) => rows.one("ledgerPay", month)?.x.everyone);
    if (!mirrored || !today || !parts.every((part) => part !== undefined)) return null;
    const inPeriod = ({ date }: { date: string }) => date >= from && date <= to;
    const sum = (amounts: readonly { amountMicros: number }[]) => amounts.reduce((total, one) => total + one.amountMicros, 0);
    const debtsStale = ledgerDebtsStale(today.debtsRebuiltAt, now);
    const sheetsStale = ledgerSheetsStale(today.sheetsCollectedAt, now);
    return {
      from, to,
      accrualFrom: today.accrualFrom, factsFrom: today.factsFrom, reportsFrom: today.reportsFrom,
      termsHubFrom: today.termsHubFrom, basisHubFrom: today.basisHubFrom,
      // The rows answer only while they are the ledger's own answer.
      generatedAt: now.toISOString(),
      people: today.people.map((person) => {
        const own = parts.flatMap((part) => part.people.filter((one) => one.slug === person.slug));
        const days = own.flatMap((month) => month.days).filter(inPeriod);
        return ledgerPersonOf(person, { days, accruedMicros: sum(days), paidMicros: sum(own.flatMap((month) => month.payouts).filter(inPeriod)) });
      }),
      checks: { stale: debtsStale || sheetsStale, lastSheetsCollectAt: today.sheetsCollectedAt, lastRebuildAt: today.debtsRebuiltAt, debtsStale, sheetsStale },
      serverNow: now.toISOString(),
    };
  },
};
