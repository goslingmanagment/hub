import { RotateCw } from "lucide-react";
import { useMemo, type ReactNode } from "react";
import { Button, Facts, Money, Tooltip, type FactItem } from "@agency_hub_core/ui";
import { formatDay, formatMills } from "@agency_hub_core/ui/format";
import type { AccountPay } from "@agency_hub_core/contracts";
import type { PeriodDays } from "@/shared/stalePeriod";
import { useMe } from "@/shared/useMe";
import type { MyShiftRow, MyShiftsWindow } from "./model.js";
import { accrualOfRows, useMyMoney, type MoneyDay, type MyMoneyRead } from "./money.js";
import { SkeletonLine } from "@/shared/SkeletonLine";
import "./my-money.css";

/**
 * «Мои деньги» on «Мои смены» (ecosystem package H1): above the shifts, what is accrued for the period, what the
 * agency owes now and what it paid, with the date of the last payout; on each shift's card, under the report's sum, the
 * accrual of its day once the ledger has it. Behind the person's switch «видит свои деньги»: off — no block, no line,
 * the screen as before. Sums only: a rate is never on this screen.
 */

/** The day's accrual under a card's report sum: «начислено $13.75», its state on hover and in the shade of the words. */
export function AccrualLine({ day }: { day: MoneyDay }) {
  const state = day.state === "paid" ? "оплачено" : day.paidMills > 0 ? `к выплате ${formatMills(day.unpaidMills)}` : "ждёт выплаты";
  const pot = day.potPayMills ? `, из них с общака ${formatMills(day.potPayMills)}` : "";
  return (
    <Tooltip content={`Начислено за день этой смены ${formatMills(day.amountMills)}${pot}. Статус выплаты — ${state}.`} align="end">
      <span className={day.state === "paid" ? "mym-line" : "mym-line mym-line--due"}>
        начислено {formatMills(day.amountMills)}{day.state === "paid" ? ", оплачено" : ""}
      </span>
    </Tooltip>
  );
}

/** The same payable balance on the home and in the journal. Keep an advance and a deduction distinguishable. */
export function payableBalance(pay: AccountPay) {
  const ahead = pay.balanceMills < 0;
  const hasOpenDeduction = pay.deductions.some((one) => one.state === "open" && one.amountMills < 0);
  return {
    amount: ahead ? 0 : pay.balanceMills,
    note: ahead
      ? `${hasOpenDeduction ? "перенесётся на следующую выплату" : "выплачено вперёд"} ${formatMills(-pay.balanceMills)}`
      : pay.oldestUnpaidDate ? `ждёт с ${formatDay(pay.oldestUnpaidDate)}` : "всё выплачено",
  };
}

/**
 * `accruedLabel`: the first number's words where the screen has no period control and names the window itself
 * («Сегодня»: «Начислено за 7 дней»); elsewhere «за период» means the period chosen above.
 */
export function MoneyBlock({ read, accruedLabel = "Начислено за период" }: { read: MyMoneyRead; accruedLabel?: string }) {
  if (read.away) {
    return (
      <section className="mym" aria-label="Мои деньги">
        <span className="mym__title">Мои деньги</span>
        <span className="mym__away">
          сейчас не пришли
          <Button size="sm" variant="ghost" icon={RotateCw} loading={read.retrying} onClick={read.retry}>{read.retrying ? "Повторяем…" : "Повторить"}</Button>
        </span>
      </section>
    );
  }
  if (read.none) {
    return (
      <section className="mym" aria-label="Мои деньги">
        <span className="mym__title">Мои деньги</span>
        <span className="mym__away">начислений пока нет</span>
      </section>
    );
  }
  const pay = read.pay;
  if (pay === null) return null;
  const balance = payableBalance(pay);
  const reports = pay.reportsFrom ? `С ${formatDay(pay.reportsFrom)} по отчётам смен` : undefined;
  const items: FactItem[] = [
    {
      label: accruedLabel,
      value: <Money mills={pay.accruedMills} />,
      meta: pay.potPay?.pots.length ? `из них с общака ${formatMills(pay.potPay.amountMills)}` : reports,
      hint: `Заработок за дни смен этого периода вместе с начислениями с общака.${reports ? ` ${reports}.` : ""}`,
    },
    {
      label: "К выплате",
      strong: true,
      value: <Money mills={balance.amount} strong />,
      meta: balance.note,
      hint: "Всё начисленное и ещё не выплаченное на сегодня, за любые дни, не только за этот период.",
    },
    {
      // The payouts made on the period's days, whatever days they paid for: not «paid for this period».
      label: "Выплачено в эти дни",
      value: <Money mills={pay.paidMills} />,
      // The last payout's sum only when it is not the number above it already (one payout in these days).
      meta: pay.lastPayout
        ? `последняя выплата ${formatDay(pay.lastPayout.date)}${pay.lastPayout.amountMills === pay.paidMills ? "" : `, ${formatMills(pay.lastPayout.amountMills)}`}`
        : "выплат ещё не было",
      hint: "Выплаты, сделанные в дни этого периода. Они могли закрыть и более ранние дни.",
    },
  ];
  return (
    <section className="mym" aria-label="Мои деньги">
      <span className="mym__title">Мои деньги</span>
      <Facts items={items} layout="stacked" columns={3} label="Мои деньги" className="mym__facts" />
      {pay.stale && <span className="mym__note">Суммы могли отстать: их пересчитывали больше двух часов назад.</span>}
    </section>
  );
}

/** The block while its sums come: its words and as tall, no number. */
function MoneySkeleton() {
  const items = ["Начислено за период", "К выплате", "Выплачено в эти дни"].map((label): FactItem => ({
    label, value: <SkeletonLine width={112} height={24} />, meta: <SkeletonLine width={150} />,
  }));
  return (
    <section className="mym" aria-label="Мои деньги" aria-busy>
      <span className="mym__title">Мои деньги</span>
      <Facts items={items} layout="stacked" columns={3} label="Мои деньги" className="mym__facts" />
    </section>
  );
}

/**
 * The block, and each card's accrual of its day (`accrualOfRows`): the screen's one line of wiring. Its place is held
 * while the sums come only for whoever has the switch on (`me`); for anyone else the block is nothing until the answer
 * says otherwise. No card has an accrual before it. `shown` — the days on screen: while another period loads the sums
 * stay only beside the shifts of the very days they are of.
 */
export function useMyMoneyParts(window: MyShiftsWindow, shown: PeriodDays, rows: readonly MyShiftRow[] | undefined): {
  block: ReactNode;
  accrual: ReadonlyMap<string, MoneyDay>;
} {
  const { ownMoney } = useMe();
  const read = useMyMoney(window, false, shown);
  const { days } = read;
  const accrual = useMemo(() => accrualOfRows(rows ?? [], days), [days, rows]);
  return { block: read.loading && ownMoney ? <MoneySkeleton /> : <MoneyBlock read={read} />, accrual };
}

/** «Мои деньги» alone, for «Сегодня»: the same block over the same read; nothing while the person's switch is off. */
export function MyMoneyBlock({ window, accruedLabel }: { window: Pick<MyShiftsWindow, "from" | "to">; accruedLabel?: string }) {
  return <MoneyBlock read={useMyMoney(window)} {...(accruedLabel === undefined ? {} : { accruedLabel })} />;
}
