import { useMemo, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { Link, useLocation, useSearchParams } from "react-router";
import { Button, EmptyState, ErrorState, LinkButton, Spinner } from "@agency_hub_core/ui";
import { formatDay, formatTimeOfDay } from "@agency_hub_core/look/format";
import { currentWeek, stepWeek, withPeriod, type PeriodSpec } from "@agency_hub_core/ui/period";
import { periodWords } from "@agency_hub_core/ui/people/words";
import { money, span } from "@/shared/format";
import { useSectionPath } from "@/shared/links";
import { perHourMills } from "@/shared/metrics";
import { NO_NORMS } from "@/shared/shiftNorms";
import type { GridRow, ShiftsModel } from "@/shared/shifts/teamShifts";
import { SalesFilters } from "./SalesFilters";
import { salesColumn, type Row } from "./salesDays";
import { TodaySales } from "./TodaySales";
import type { usePeriodSales } from "./usePeriodSales";

function modelRows(model: ShiftsModel | undefined, mine: boolean) {
  const people = new Map<string, string>();
  if (!model) return { rows: [], people };
  function make(row: GridRow): Row {
    const key = row.userId === null ? "" : String(row.userId);
    let live = false;
    let inShift = 0;
    const cells = row.cells.map(({ list, salesNetMills, workedMinutes, shifts }) => {
      let shiftMills = 0;
      for (const shift of list) {
        if (row.userId !== null) people.set(shift.key, key);
        if (shift.ongoing) live = true;
        shiftMills += shift.salesNetMills;
      }
      inShift += shiftMills;
      return { salesNetMills, shiftMills, shifts, workedMinutes, perHourMills: perHourMills(shiftMills, workedMinutes) };
    });
    return {
      key,
      personName: key ? row.username : null,
      live: !!key && live,
      total: { ...row.totals, shiftMills: inShift },
      previous: row.previous,
      daily: row.daily,
      cells,
    };
  }
  const rows = [...(mine ? [] : [make(model.team)]), ...model.chatters.map(make)];
  return { rows, people };
}

function outsideParts(o: Omit<ShiftsModel["outside"], "sales" | "pages" | "daily">): [string, number][] {
  return [
    ["Короткие заходы", o.visitsNetMills],
    ["Зачтено отдельно", o.personNetMills ?? 0],
    ["Общак", o.potNetMills ?? 0],
    ["Ждут смены отправителя", o.waitingNetMills ?? 0],
    ["Ждут решения", o.decideNetMills ?? 0],
    ["Без автора", o.nobodyNetMills],
  ];
}

function SaleDetails({ outside, mine }: { outside: ShiftsModel["outside"]; mine: boolean }) {
  const shifts = useSectionPath("shifts");
  return (
    <>
      <p>
        Показаны продажи после комиссии площадки по правилу Hub. В час учитываются только продажи в сменах и время работы без
        пауз. Ночная смена относится к дню, на который пришлась её большая часть.
      </p>
      {!mine && (
        <>
          <p>
            В строке чаттера и на его графике показаны все продажи за отчётный день. Сюда входят и продажи,
            зачтённые отдельно от смен, например в более позднем отчёте. В строке «Вся команда» только продажи смен.
            Суммы отчётов и начисления смотрите в «Деньгах».
          </p>
          <dl className="dailyLines">
            {outsideParts(outside)
              .filter(([, v]) => v !== 0)
              .map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{money(v)}</dd>
                </div>
              ))}
            {outside.pages.map((p) => (
              <div key={p.pageLabel} className="dailyMinor">
                <dt>{p.pageLabel}</dt>
                <dd>{money(outsideParts(p).reduce((sum, [, v]) => sum + v, 0))}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
      <Link className="all" to={shifts}>
        Смены и правила подсчёта
      </Link>
    </>
  );
}

export function PeriodSales({ read }: { read: ReturnType<typeof usePeriodSales> }) {
  const { home, calendar, page, setPage, window, sales, numbers, mine, everyone, model, notes, beforeCounting } = read;
  const { spec, period, today } = calendar;
  const [query, setQuery] = useSearchParams();
  const { pathname } = useLocation();
  function change(spec: PeriodSpec, row = "", parent = false) {
    const next = withPeriod(query, spec);
    for (const k of ["salesRow", "salesDay", "salesFrom", "salesTo", "salesShift", "salesMetric", "above", "all", "journalRows"]) next.delete(k);
    if (row) next.set("salesRow", row);
    if (parent && model) {
      next.set("salesFrom", model.window.from);
      next.set("salesTo", model.window.to);
    }
    setQuery(next, { preventScrollReset: true });
  }
  const { rows, people } = useMemo(() => modelRows(model, mine), [model, mine]);
  const items = useMemo(() => model?.journal.map((s) => ({
    ...s,
    personName: s.username,
    rowKey: people.get(s.key) ?? String(s.userId),
    note: notes.get(s.key),
  })) ?? [], [model, notes, people]);
  // Label the exact buckets used to sum the cells, including any short first week.
  const columns = useMemo(() => model?.columns.map(salesColumn) ?? [], [model?.columns]);
  const parentFrom = query.get("salesFrom");
  const parentTo = query.get("salesTo");
  const previous = "Сравнение с " + period.previousLabel + (period.current && sales.data ? " до " + formatTimeOfDay(sales.data.serverNow) + " МСК" : "");
  const nothing = model !== undefined && model.journal.length === 0 && model.chatters.length === 0;
  // What stands in the table's place when it has nothing to show.
  let empty: ReactNode;
  if (sales.isError && !sales.data) {
    empty = <ErrorState onRetry={() => void sales.refetch()} retrying={sales.isFetching} />;
  } else if (nothing && beforeCounting) {
    const thisWeek = withPeriod(query, currentWeek(today)).toString();
    empty = (
      <EmptyState
        title={`Hub считает смены с ${formatDay(model.knownSince!)}`}
        action={<LinkButton to={{ pathname, search: thisWeek }}>К этой неделе</LinkButton>}
      >
        Раньше этого дня расширение ChatGoose не сообщало Hub о работе чаттеров, поэтому смен здесь нет.
      </EmptyState>
    );
  } else if (nothing) {
    const words = periodWords(period);
    const previousWeek = spec.kind === "week" ? withPeriod(query, stepWeek(spec, -1, today)).toString() : null;
    empty = mine ? (
      <EmptyState
        title={`У вас ${words} смен нет`}
        action={<LinkButton to={everyone}>Все смены</LinkButton>}
      />
    ) : page !== null ? (
      <EmptyState
        title={`На ${page} ${words} смен нет`}
        action={<Button onClick={() => setPage(null)}>Показать все страницы</Button>}
      >
        На этой странице никто не работал в расширении ChatGoose столько, чтобы это стало сменой.
      </EmptyState>
    ) : (
      <EmptyState
        title={`${words[0]!.toUpperCase()}${words.slice(1)} смен нет`}
        action={previousWeek ? <LinkButton to={{ pathname, search: previousWeek }}>Показать прошлую неделю</LinkButton> : undefined}
      >
        Никто не работал в расширении ChatGoose, или у чаттеров ещё старая версия расширения.
      </EmptyState>
    );
  }

  return (
    <div className="wb-studio">
      <TodaySales
        rows={rows}
        columns={columns}
        range={window}
        journal={items}
        usual={model?.norms ?? NO_NORMS}
        page={page ?? ""}
        full={!home}
        empty={empty}
        waiting={!model && !empty}
        previous={previous}
        offTotal={mine || !model ? 0 : outsideParts(model.outside).reduce((sum, [, v]) => sum + v, 0)}
        explanation={model && <SaleDetails outside={model.outside} mine={mine} />}
        filters={home ? (
          <SalesFilters spec={spec} range={window} today={today} change={change} />
        ) : (
          <span className="dailyFilters">{span(window.from, window.to)}</span>
        )}
        openDays={(range, key) => change({ kind: "range", ...range }, key, true)}
        notice={
          parentFrom &&
          parentTo && (
            <button className="all dailyReturn" onClick={() => change({ kind: "range", from: parentFrom, to: parentTo })}>
              <ArrowLeft size={15} />
              Вернуться к {span(parentFrom, parentTo)}
            </button>
          )
        }
        status={
          numbers.data ? null : numbers.isError ? (
            <Button size="sm" loading={numbers.isFetching} onClick={() => void numbers.refetch()}>
              Повторить загрузку метрик
            </Button>
          ) : (
            <span className="row gap8 subtle">
              <Spinner />
              Считаем показатели
            </span>
          )
        }
      />
    </div>
  );
}
