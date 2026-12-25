import { Navigate, useLocation } from "react-router";
import { EmptyState, Hint, Money, Section, Table, type Column } from "@agency_hub_core/ui";
import { formatDay, formatSignedMills } from "@agency_hub_core/look/format";
import type { AccountPay } from "@agency_hub_core/contracts";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { useSectionPath } from "@/shared/links";
import { useMe } from "@/shared/useMe";
import { usePeriod } from "@/shared/usePeriod";
import { MoneyBlock } from "@/shared/money/MyMoney";
import { useMyMoney, type MoneyDay } from "@/shared/money/money";
import "@/shared/money/my-money.css";

/**
 * «Деньги» (products plan §2.3): the address opens the role's tab — the owner's «Долги» (`/money/debts`, with
 * «Отчёты» beside it: the team's route, screens/payouts), anyone else's «Мои деньги» (`/money/mine`). It was «Выплаты»
 * at `/payouts`, which leads to the owner's tabs (packages/ui old-addresses.ts).
 */
export function MoneyHome() {
  const pathname = useSectionPath("money");
  const location = useLocation();
  return <Navigate to={{ pathname, search: location.search, hash: location.hash }} replace />;
}

const STATE_WORDS: Readonly<Record<MoneyDay["state"], string>> = { paid: "оплачено", to_pay: "к выплате", none: "не начислено" };

type OwnDeduction = AccountPay["deductions"][number];

const DEDUCTION_STATE_WORDS: Readonly<Record<OwnDeduction["state"], string>> = {
  open: "открыт",
  settled: "учтён в выплате",
  returned: "возвращён",
};

const DEDUCTION_COLUMNS: Column<OwnDeduction>[] = [
  { key: "reportDate", header: "День смены", nowrap: true, cell: (one) => formatDay(one.reportDate) },
  { key: "fan", header: "Фан", grow: true, cell: (one) => one.fanName ?? "Фан" },
  { key: "amount", header: "Сумма", numeric: true, nowrap: true, cell: (one) => formatSignedMills(one.amountMills) },
  { key: "state", header: "Статус", nowrap: true, cell: (one) => DEDUCTION_STATE_WORDS[one.state] },
];

const DAY_COLUMNS: Column<MoneyDay>[] = [
  { key: "date", header: "День", cell: (day) => formatDay(day.date), grow: true },
  { key: "amount", header: "Начислено", numeric: true, cell: (day) => (
    <>
      <Money mills={day.amountMills} />
      {day.potPayMills ? <small className="mym-day__pot">с общака <Money mills={day.potPayMills} /></small> : null}
    </>
  ) },
  { key: "paid", header: "Выплачено", numeric: true, cell: (day) => <Money mills={day.paidMills} muted={day.paidMills === 0} /> },
  { key: "state", header: "Сейчас", cell: (day) => STATE_WORDS[day.state], nowrap: true },
];

/**
 * «Мои деньги»: the person's own pay as the agency ledger keeps it (`accountPay`, the session's own only), behind the
 * person's right «видит свои деньги». Off — the words that say so and nothing else; the owner's tabs are not here.
 * The same block «Мои смены» shows above its journal, and the period's days under it. Sums only, never a rate.
 */
export function MineScreen() {
  const { isOwner } = useMe();
  const location = useLocation();
  const { period } = usePeriod();
  const read = useMyMoney({ from: period.from, to: period.to });
  if (isOwner) return <Navigate to={{ pathname: "/money/debts", search: location.search }} replace />;
  const off = read.off;
  const days = (read.pay?.days ?? []).filter((day) => day.date >= period.from && day.date <= period.to && (day.amountMills !== 0 || day.potPayMills)).sort((a, b) => b.date.localeCompare(a.date));
  const deductions = [...(read.pay?.deductions ?? [])].sort((a, b) => b.reportDate.localeCompare(a.reportDate) || b.eventId - a.eventId);
  return (
    <>
      <ScreenHeader title="Деньги" period={!off} meta={null} />
      <div className="wb-content">
        {off ? (
          <EmptyState title="Деньги здесь пока не показываются">
            Их включает владелец. Когда включит, здесь будет видно, сколько вам начислено, к выплате и выплачено.
          </EmptyState>
        ) : (
          <>
            <MoneyBlock read={read} />
            {read.pay !== null && deductions.length > 0 && (
              <Section title={<Hint content="Вычеты и возвраты вычетов по чарджбэкам. Суммы исходных смен при этом не меняются.">Вычеты</Hint>}>
                <Table
                  label="Вычеты по чарджбэкам"
                  columns={DEDUCTION_COLUMNS}
                  rows={deductions}
                  rowKey={(one) => `${one.eventId}-${one.kind}-${one.date}-${one.amountMills}`}
                />
              </Section>
            )}
            {read.pay !== null && (
              <Section title={<Hint content="Начисления за дни смен этого периода, по отчёту дня.">По дням</Hint>}>
                <Table
                  label="Начисления по дням"
                  className="mym-days"
                  columns={DAY_COLUMNS}
                  rows={days}
                  rowKey={(day) => day.date}
                  empty={<EmptyState compact title="За эти дни начислений нет">Начисление появится, когда учёт примет отчёт дня.</EmptyState>}
                />
              </Section>
            )}
          </>
        )}
      </div>
    </>
  );
}
