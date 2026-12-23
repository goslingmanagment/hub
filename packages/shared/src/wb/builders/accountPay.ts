import { previousBusinessDate } from "../../time.ts";
import type { WbBuilder } from "../builder.ts";
import { ledgerDebtsStale, ownPayOf, type OwnPay } from "../rules/ledger-pay.ts";
import { ledgerPeriod } from "../rules/ledger-period.ts";

export interface WbAccountPay {
  /** They may see their pay. */
  enabled: boolean;
  from: string;
  to: string;
  /** Null — they may not, or the ledger has no payout tab of theirs. */
  pay: OwnPay | null;
  serverNow: string;
}

/** «Мои деньги» of the reader's own person; null — the rows do not answer, the ledger does. */
export const accountPayBuilder: WbBuilder<{ from: string; to: string }, WbAccountPay | null> = {
  operation: "accountPay",
  build: (rows, { from, to }, viewer, now) => {
    // A night begun the evening before is dated by it.
    const read = { from: previousBusinessDate(from), to };
    const { mirrored, months, current } = ledgerPeriod(rows, read, now);
    const own = (month: string) => (viewer.personId === null ? undefined : rows.one("ledgerPay", `${viewer.personId}/${month}`)?.x);
    const today = own(current);
    const parts = months.flatMap((month) => own(month)?.own ?? []);
    if (!mirrored) return null;
    // Whoever may not see their pay has no row at all.
    const answer = { enabled: today !== undefined, from, to, pay: null, serverNow: now.toISOString() };
    if (today === undefined || today.own === null) return answer;
    const known = today.own?.now;
    // A month whose pots the ledger cannot tell may still have them for a part of it.
    if (!known || parts.length < months.length || parts.some((part) => part.potPay === null)) return null;
    const inRead = ({ date }: { date: string }) => date >= read.from && date <= read.to;
    return {
      ...answer,
      pay: ownPayOf({
        ...known,
        days: parts.flatMap((part) => part.days).filter(inRead),
        potPay: parts.flatMap((part) => part.potPay ?? []).filter(inRead),
        payouts: parts.flatMap((part) => part.payouts).filter(inRead),
        deductions: known.deductions.filter((one) => one.open || inRead(one) || inRead({ date: one.reportDate })),
        checks: { stale: ledgerDebtsStale(known.debtsRebuiltAt, now) },
        generatedAt: now.toISOString(),
      }, { from, to }),
    };
  },
};
