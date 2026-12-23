import { ArrowUpRight, ChevronRight, Wallet } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import type { AccountPotsResponse } from "@agency_hub_core/contracts";
import { sumMills } from "@agency_hub_core/shared";
import { Modal, Money, Skeleton } from "@agency_hub_core/ui";
import { formatDay, formatDayRange, formatMills } from "@agency_hub_core/ui/format";
import { payableBalance } from "../my-shifts/MyMoney";
import { useMyMoney } from "../my-shifts/money";
import { useTodayPots } from "./data";
import { splitWords } from "./MyPots";
import type { Days } from "./personalMetrics";
import "./balance.css";

/** The balance is current. Accruals and distributions follow the personal chart's Moscow dates. */
export function Balance({ days, window }: { days: Days; window: { from: string; to: string } }) {
  const money = useMyMoney(window, 5 * 60_000);
  const pots = useTodayPots(window);
  const pay = money.pay;
  const answer = pots.data?.from === window.from && pots.data.to === window.to && pots.data.on && pots.data.pots.length
    ? pots.data : null;
  const balance = pay && payableBalance(pay);
  if (money.off && !answer && !pots.isPending && !pots.isError) return null;
  return (
    <section className="today-card today-balance" aria-label={money.off ? "Общак" : "Мой баланс"}>
      {money.loading ? <Skeleton height={84} radius={8} /> : !money.off && (
        <div className="today-pay">
          <div className="today-balance__head">
            <h2 className="today-card__title"><Wallet size={18} aria-hidden />Мой баланс</h2>
            {pay && <Link to={`/money/mine?from=${window.from}&to=${window.to}`}>По дням <ArrowUpRight size={14} aria-hidden /></Link>}
          </div>
          {money.failed ? (
            <button type="button" className="today-balance__retry" disabled={money.retrying} onClick={money.retry}>
              Баланс недоступен. Повторить
            </button>
          ) : pay && balance ? (
            <>
              <dl className="today-balance__pair">
                <div>
                  <dt>К выплате</dt>
                  <dd><Money mills={balance.amount} hint="Всё начисленное, что осталось выплатить за все дни." /></dd>
                </div>
                <div>
                  <dt>Начислено за {days} дней</dt>
                  <dd><Money mills={pay.accruedMills} hint="Заработок по учтённым отчётам, включая начисления с доли общака." /></dd>
                </div>
              </dl>
              {pay.balanceMills < 0 ? <small>{balance.note}</small> : pay.lastPayout && (
                <small className="today-balance__line">
                  <span>Последняя выплата · {formatDay(pay.lastPayout.date)}</span>
                  <Money mills={pay.lastPayout.amountMills} />
                </small>
              )}
              {pay.stale && <small className="today-balance__warn">Баланс не обновлялся больше двух часов</small>}
            </>
          ) : <small>Начислений пока нет</small>}
        </div>
      )}
      {pots.isPending ? <Skeleton height={76} radius={8} /> : answer && <PotShare answer={answer} days={days} />}
      {pots.isError && (
        <button type="button" className="today-balance__retry" disabled={pots.isFetching} onClick={() => void pots.refetch()}>
          {answer ? "Общак не обновился." : "Общак недоступен."} Повторить
        </button>
      )}
    </section>
  );
}

function PotShare({ answer, days }: { answer: AccountPotsResponse; days: Days }) {
  const [open, setOpen] = useState(false);
  const from = answer.potsFrom && answer.potsFrom > answer.from ? answer.potsFrom : answer.from;
  const current = answer.pots.flatMap((pot) => typeof pot.balanceMills === "number" ? [pot.balanceMills] : []);
  const balance = current.length ? sumMills(current) : null;
  const debt = sumMills(answer.pots.map((pot) => pot.chargeOutstandingMills));
  return (
    <div className="today-share">
      <div className="today-balance__head">
        <h2 className="today-card__title">Общак {from === answer.from ? `за ${days} дней` : `с ${formatDay(from)}`}</h2>
        <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog">
          Подробнее <ChevronRight size={15} aria-hidden />
        </button>
      </div>
      <dl className="today-balance__pair">
        <div>
          <dt>Всего разделили</dt>
          <dd><Money mills={answer.distributedMills} hint="Только распределения с вашим участием." /></dd>
        </div>
        <div>
          <dt>Моя доля продаж</dt>
          <dd><Money mills={answer.totalMills} hint="Эта сумма идёт в ваши продажи. С неё начисляют заработок по вашей ставке." /></dd>
        </div>
      </dl>
      {answer.distributedMills > 0 && <progress aria-hidden value={answer.totalMills} max={answer.distributedMills} />}
      {(balance !== null || answer.pendingMills > 0) && (
        <small className="today-balance__line">
          {balance !== null && <span>Сейчас в общаке {formatMills(balance)}</span>}
          {answer.pendingMills > 0 && <span>Ожидаю {formatMills(answer.pendingMills)}</span>}
        </small>
      )}
      {debt > 0n && <small className="today-balance__warn">Следующие поступления сначала погасят чарджбэк {formatMills(debt)}.</small>}
      {open && (
        <Modal title={`Общак · ${formatDayRange(from, answer.to)}`} onClose={() => setOpen(false)}>
          <div className="today-splits">
            <p>Показаны распределения с вашим участием. Ваша доля идёт в продажи. Заработок с неё начисляют по вашей ставке.</p>
            <table>
              <thead><tr><th>Общак</th><th>Разделили</th><th>Моя доля</th></tr></thead>
              <tbody>
                {answer.pots.map((pot) => (
                  <tr key={pot.code}>
                    <th scope="row">
                      {pot.name}
                      {pot.lastFormula && <small>{pot.distributions > 1 && "Последний раз "}{splitWords(pot)}</small>}
                    </th>
                    <td>{formatMills(pot.distributedMills)}</td>
                    <td>{formatMills(pot.mineMills)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot><tr><th scope="row">Всего</th><td>{formatMills(answer.distributedMills)}</td><td>{formatMills(answer.totalMills)}</td></tr></tfoot>
            </table>
            {balance !== null && <div className="today-splits__line">Сейчас в моих общаках <Money mills={balance} strong /></div>}
            {answer.pendingMills > 0 && <div className="today-splits__line">Моя ожидаемая доля <Money mills={answer.pendingMills} strong /></div>}
            {answer.pots.filter((pot) => pot.pendingMills || pot.balanceMills || pot.chargeOutstandingMills).map((pot) => (
              <small key={pot.code}>
                {pot.name}
                {pot.balanceMills !== null && ` · остаток ${formatMills(pot.balanceMills)}`}
                {pot.pendingMills > 0 && ` · ожидаю ${formatMills(pot.pendingMills)}`}
                {pot.chargeOutstandingMills > 0 && ` · чарджбэк ${formatMills(pot.chargeOutstandingMills)}`}
              </small>
            ))}
          </div>
        </Modal>
      )}
    </div>
  );
}
