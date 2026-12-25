import { useQuery } from "@tanstack/react-query";
import { ArrowRight, CircleCheck, TriangleAlert } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { MOSCOW_TIME_ZONE, businessDateToUtcStart, millsToWholeCents, toBusinessDate } from "@agency_hub_core/shared";
import type { TeamLedgerMonthCard } from "@agency_hub_core/contracts";
import { kernel, KernelApiError } from "@/api/sdk";
import { NoAnswerPanel, StatusPanel } from "@agency_hub_core/ui/console/StatusPanel";
import { TableSkeleton } from "@agency_hub_core/ui/console/TableSkeleton";
import { Initials } from "@/components/ui/Initials";
import { Disclosure } from "@agency_hub_core/ui/console/Disclosure";
import { buildRevenueTransactionsRoute } from "@/lib/overviewNavigation";
import { Notice } from "@agency_hub_core/ui/console/Notice";
import { PageHeader } from "@/components/ui/PageHeader";
import { PeriodStepper } from "@/components/ui/PeriodStepper";
import { Skeleton } from "@agency_hub_core/ui/console/Skeleton";
import { formatDateTime, formatMills } from "@agency_hub_core/look/format";
import { incomeOf, monthCheck } from "./check";
import { monthCut, monthWindow, stepMonth } from "./window";

/** The ledger's money, or «—» where it has none (a field it did not count is never a zero). */
const money = (mills: number | null) => (mills === null ? "—" : formatMills(mills));

/**
 * Hub's own income in the check's line, as the whole cents the check compares (the ledger keeps whole cents, Hub
 * keeps mills): the line's own arithmetic then holds to the cent, «Доход страниц» = this ∓ the difference it names.
 */
const hubCents = (mills: number) => formatMills(millsToWholeCents(mills) * 10);

const MONTHS = ["январь", "февраль", "март", "апрель", "май", "июнь", "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь"];
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** «Ноябрь 2026». */
function monthWords(month: string): string {
  const [year, number] = month.split("-").map(Number) as [number, number];
  const name = MONTHS[number - 1] ?? month;
  return `${name[0]!.toUpperCase()}${name.slice(1)} ${year}`;
}

/** Where the month's money is, in the ledger's words, each with one plain line of what it means. */
const STATES = [
  { key: "arrivedMills", label: "Пришло", means: "Выведено со страниц, перевод дошёл до агентства." },
  { key: "ridingMills", label: "В пути", means: "Вывод запрошен, перевод ещё не дошёл." },
  { key: "onPageMills", label: "На странице", means: "Можно выводить, вывод ещё не запрошен." },
  { key: "holdMills", label: "На удержании", means: "Площадка ещё держит эти деньги, выводить рано." },
  { key: "stuckMills", label: "До минимума", means: "Сумма меньше минимума для вывода со страницы." },
] as const;

/**
 * «Деньги → Месяц»: the agency's month as the ledger keeps it (its month card, read
 * with Hub's payouts key). Hub counts nothing here: the card is the ledger's, and
 * its first line, «Доход страниц», is set beside Hub's own income of the same
 * Moscow month (the custom window Главная counts) with «равно Главной» or the
 * difference named. The card is of the ledger's cut (`asOf`): while the cut is
 * inside the month, Hub's income is asked up to the same moment (one more read
 * of the same income), so the two are compared like with like and a shortfall
 * of the ledger is never excused as its hourly lag. Honest states: a month the
 * ledger could not prove, a ledger that does not answer, an older ledger
 * without the read.
 */
export function MonthPage() {
  const [search, setSearch] = useSearchParams();
  const today = toBusinessDate(new Date(), MOSCOW_TIME_ZONE);
  const current = today.slice(0, 7);
  const asked = search.get("month");
  const month = asked && MONTH_RE.test(asked) && asked <= current ? asked : current;
  const days = monthWindow(month);
  const card = useQuery({
    queryKey: ["ledger-month", month],
    queryFn: () => kernel.teamLedgerMonth({ query: { month } }),
    meta: { suppressGlobalError: true },
    retry: false,
  });
  const hub = useQuery({
    queryKey: ["overviewRevenue", "custom", days.from, days.to],
    queryFn: () => kernel.overviewRevenue({ query: { period: "custom", from: days.from, to: days.to } }),
    meta: { suppressGlobalError: true },
  });
  // The card covers the month up to the ledger's cut: Hub's own income up to the same moment, to compare like with like.
  const cut = card.data?.card ? monthCut(month, card.data.card.asOf) : null;
  const hubAtCut = useQuery({
    queryKey: ["overviewRevenue", "custom", days.from, days.to, "until", cut],
    queryFn: () => kernel.overviewRevenue({ query: { period: "custom", ...monthWindow(month, cut) } }),
    enabled: cut !== null,
    meta: { suppressGlobalError: true },
  });
  const go = (next: string) => {
    const query = new URLSearchParams(search);
    if (next === current) query.delete("month");
    else query.set("month", next);
    setSearch(query);
  };

  const data = card.data;
  const fresh = card.dataUpdatedAt
    ? {
      at: card.dataUpdatedAt,
      refreshing: card.isFetching || hub.isFetching || hubAtCut.isFetching,
      // The card first: a new cut asks Hub's income up to it by itself (its key), the same cut is asked again.
      onRefresh: () => void Promise.all([card.refetch(), hub.refetch(), ...(cut === null ? [] : [hubAtCut.refetch()])]),
    }
    : undefined;

  return (
    <div className="space-y-6">
      <PageHeader
        window={month === current ? "С начала месяца · МСК" : "Полный месяц · МСК"}
        fresh={fresh}
        actions={(
          <>
            {month !== current && <button type="button" className="btn btn-ghost btn-sm" onClick={() => go(current)}>Текущий месяц</button>}
            <PeriodStepper
              label={monthWords(month)}
              prevLabel="Предыдущий месяц"
              nextLabel="Следующий месяц"
              canNext={month < current}
              onPrev={() => go(stepMonth(month, -1))}
              onNext={() => go(stepMonth(month, 1))}
            />
          </>
        )}
      />
      {card.isLoading ? (
        <div className="card"><TableSkeleton rows={6} columns={4} /></div>
      ) : card.isError ? (
        <div className="card">
          {card.error instanceof KernelApiError && card.error.status === 503
            ? <StatusPanel title="Ledger не ответил" description="Карточка месяца не пришла. Это не ноль: деньги есть, экран их не получил." action={<button type="button" className="btn btn-sm" onClick={() => void card.refetch()}>Повторить</button>} />
            : <NoAnswerPanel retry={card.refetch} />}
        </div>
      ) : !data?.served || !data.card ? (
        <div className="card">
          <StatusPanel
            title="Ledger ещё не отдаёт месяц"
            description="Карточку месяца ledger пока не показывает Hub. Доход страниц за месяц есть на Главной."
            action={<Link className="btn btn-sm" to={`/?period=30d`}>На Главную</Link>}
          />
        </div>
      ) : data.card.pagesNetMills === null && data.card.earnedMills === null ? (
        <div className="card">
          <StatusPanel
            title="Ledger ещё не считал этот месяц"
            description={data.card.reason ?? "Карточки этого месяца у ledger нет. Доход страниц за месяц есть на Главной."}
            action={<Link className="btn btn-sm" to={`/?period=30d`}>На Главную</Link>}
          />
        </div>
      ) : (
        <Card month={month} card={data.card} hub={hub} cut={cut} hubAtCut={hubAtCut} />
      )}
    </div>
  );
}

/** One read of Hub's own income, as the card needs it. */
interface HubIncome {
  data?: { netEarningsMills: number } | undefined;
  isError: boolean;
  isLoading: boolean;
  refetch: () => unknown;
}

function Card({ month, card, hub, cut, hubAtCut }: {
  month: string;
  card: TeamLedgerMonthCard;
  /** Hub's own income of the whole month: what Главная has for it now. */
  hub: HubIncome;
  /** The ledger's cut when the card covers the month only up to it (`monthCut`); null — the whole month. */
  cut: string | null;
  /** Hub's own income of the month up to that cut (asked only when there is one). */
  hubAtCut: HubIncome;
}) {
  // Like beside like: a card of a cut inside the month against Hub's income up to that cut, else the whole month.
  const like = cut === null ? hub : hubAtCut;
  const likeMills = incomeOf(like);
  const nowMills = incomeOf(hub);
  // To the cent: the ledger keeps whole cents, Hub keeps mills; both are compared as the cents they print.
  const check = likeMills === null || card.pagesNetMills === null ? null : monthCheck({ pagesNetMills: card.pagesNetMills, hubMills: likeMills, cut });
  const states = STATES.map((state) => ({ ...state, amount: card[state.key] }));
  const chartable = states.every(({ amount }) => amount !== null && amount >= 0) && states.some(({ amount }) => amount);
  const days = monthWindow(month);
  const from = businessDateToUtcStart(days.from).toISOString();
  const to = cut ?? businessDateToUtcStart(days.to).toISOString();
  const operations = buildRevenueTransactionsRoute({ pageLabel: "all", from, to, backTo: `/money/month?month=${month}` });
  return (
    <>
      {card.status === "unknown" && (
        <Notice tone="warning" role="status">
          Ledger пока не подтвердил расчёт. Суммы предварительные.
          {card.reason && <details className="hub-evidence"><summary>Причина в Ledger</summary><p>{card.reason}</p></details>}
        </Notice>
      )}
      <div className="month-summary">
        <section className="card month-tile" aria-labelledby="month-earned-title">
          <h2 id="month-earned-title" className="card-title">Доля агентства</h2>
          <p className="month-value">{money(card.earnedMills)}</p>
          <p className="card-description">По курсу вывода</p>
          {chartable && (
            <div className="month-flow" aria-hidden>
              {states.map(({ key, amount }) => amount ? <span key={key} data-fund={key} style={{ flexGrow: amount }} /> : null)}
            </div>
          )}
          <dl className="month-states">
            {states.map(({ key, label, amount, means }) => (
              <div key={key} title={means}>
                <dt><i data-fund={key} />{label}</dt>
                <dd>{money(amount)}</dd>
              </div>
            ))}
          </dl>
          <Disclosure label="Что означают статусы">
            {states.map(({ key, label, means }) => <p key={key}><b>{label}.</b> {means}</p>)}
          </Disclosure>
        </section>

        <section className="card month-tile" aria-labelledby="month-turnover-title">
          <h2 id="month-turnover-title" className="card-title">Оборот</h2>
          <p className="month-value">{money(card.turnoverMills)}</p>
          <p className="card-description">Доход страниц и оплаты вне площадок</p>
          <dl className="month-states month-turnover">
            <div>
              <dt>Доход страниц<small>После комиссии площадок</small></dt>
              <dd>{money(card.pagesNetMills)}</dd>
            </div>
            <div>
              <dt>Вне площадок<small>После доли модели</small></dt>
              <dd>{money(card.offPlatformMills)}</dd>
            </div>
          </dl>
          {card.pagesNetMills !== null && (
            <div className="month-check" data-result={check?.kind} role="status">
              {like.isLoading ? <Skeleton width={220} />
                : likeMills === null ? (
                  <span>
                    Не удалось сверить доход страниц с Hub.{" "}
                    <button type="button" className="link" onClick={() => void like.refetch()}>Повторить</button>
                  </span>
                ) : check?.kind === "differs" ? (
                  <>
                    <b><TriangleAlert size={16} aria-hidden />Расхождение на {formatMills(Math.abs(check.deltaMills))}</b>
                    <p>В Hub {hubCents(likeMills)}{check.cut ? ` на ${formatDateTime(check.cut)}` : ""}. В Ledger {check.deltaMills > 0 ? "больше" : "меньше"}.</p>
                  </>
                ) : check && (
                  <b>
                    <CircleCheck size={16} aria-hidden />
                    Доход страниц совпадает с Hub{check.kind === "equal_so_far" ? ` на ${formatDateTime(check.cut)}` : ""}
                  </b>
                )}
              {likeMills !== null && hubCents(likeMills) !== formatMills(likeMills) && (
                <p>В операциях {formatMills(likeMills)}. Для сверки Ledger округляет доли цента, а список операций их отбрасывает.</p>
              )}
              {cut && (
                <p>Ledger обновляет продажи раз в час.
                  {nowMills !== null && likeMills !== null && millsToWholeCents(nowMills) !== millsToWholeCents(likeMills) ? ` Сейчас в Hub ${hubCents(nowMills)}.` : ""}
                </p>
              )}
            </div>
          )}
          {Date.parse(to) > Date.parse(from) && (
            <Link className="hub-drill" to={operations}>Операции за этот период <ArrowRight size={15} aria-hidden /></Link>
          )}
        </section>
      </div>

      {card.models.length > 0 && (
        <section className="card" aria-labelledby="month-models-title">
          <div className="card-header"><h2 id="month-models-title" className="card-title">По моделям <span className="hub-count">{card.models.length}</span></h2></div>
          <div className="table-wrap">
            <table className="data-table month-models">
              <thead>
                <tr>
                  <th scope="col">Модель</th>
                  <th scope="col" className="num">Доход страниц</th>
                  <th scope="col" className="num">Вне площадок</th>
                  <th scope="col" className="num">Доля агентства</th>
                  <th scope="col" className="num">Пришло</th>
                  <th scope="col" className="num">В пути</th>
                </tr>
              </thead>
              <tbody>
                {card.models.map((line) => (
                  <tr key={line.model}>
                    <td><span className="hub-person"><Initials name={line.model} />{line.model}</span></td>
                    <td className="num"><span className="month-field" aria-hidden>Доход страниц</span>{formatMills(line.pagesNetMills)}</td>
                    <td className="num"><span className="month-field" aria-hidden>Вне площадок</span>{formatMills(line.offPlatformMills)}</td>
                    <td className="num"><span className="month-field" aria-hidden>Доля агентства</span><b>{formatMills(line.earnedMills)}</b></td>
                    <td className="num"><span className="month-field" aria-hidden>Пришло</span>{formatMills(line.arrivedMills)}</td>
                    <td className="num"><span className="month-field" aria-hidden>В пути</span>{formatMills(line.ridingMills)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <div className="month-foot">
        {card.notes.length > 0 && (
          <ul className="month-notes">
            {card.notes.map((note) => <li key={note}>{note}</li>)}
          </ul>
        )}
        <p>
          Данные Ledger{card.asOf ? ` на ${formatDateTime(card.asOf, { yearUnlessCurrent: true })}` : ""}
          {card.computedAt ? `, расчёт ${formatDateTime(card.computedAt, { yearUnlessCurrent: true })}` : ""}.
        </p>
      </div>
    </>
  );
}
