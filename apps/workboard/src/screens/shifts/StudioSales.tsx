import type { ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { Button, Skeleton, Spinner } from "@agency_hub_core/ui";
import { formatTimeOfDay } from "@agency_hub_core/ui/format";
import { withPeriod, type PeriodSpec } from "@agency_hub_core/ui/period";
import { Freshness } from "@/shared/Freshness";
import { perHourMills } from "@/shared/metrics";
import type { PlacedNote } from "@/shared/reportNotes";
import type { UsePeriod } from "@/shared/usePeriod";
import { TodaySales } from "@/studio/TodaySales";
import { SalesFilters } from "@/studio/SalesFilters";
import { columnsFor, type Row } from "@/studio/salesDays";
import { money, span } from "@/studio/format";
import type { GridRow, ShiftsModel } from "./data";

function modelRows(model: ShiftsModel, mine: boolean) {
  const people = new Map<string, string>();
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
      cells,
    };
  }
  const rows = [...(mine ? [] : [make(model.team)]), ...model.chatters.map(make)];
  return { rows, people };
}

function outsideParts(o: Omit<ShiftsModel["outside"], "sales" | "pages" | "daily">): [string, number][] {
  return [
    ["Короткие заходы", o.visitsNetMills],
    ["Без смены по решению", o.personNetMills ?? 0],
    ["Общак", o.potNetMills ?? 0],
    ["Ждут смены отправителя", o.waitingNetMills ?? 0],
    ["Ждут решения", o.decideNetMills ?? 0],
    ["Без автора", o.nobodyNetMills],
  ];
}

function SaleDetails({ outside, mine }: { outside: ShiftsModel["outside"]; mine: boolean }) {
  return (
    <>
      <p>
        Показаны продажи после комиссии площадки по правилу Hub. В час учитываются только продажи в сменах и время работы без
        пауз. Ночная смена относится к дню, на который пришлась её большая часть.
      </p>
      {!mine && (
        <>
          <p>
            Продажи вне смен показаны отдельно. В строке человека могут быть продажи, отданные ему по решению владельца.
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
      <Link className="all" to="/shifts">
        Смены и правила подсчёта
      </Link>
    </>
  );
}

export default function StudioSales({
  model,
  home,
  mine,
  page,
  period,
  notes,
  now,
  quality,
  retry,
  busy,
  updated,
  refresh,
  refreshing,
  stale,
  empty,
}: {
  model?: ShiftsModel;
  home: boolean;
  mine: boolean;
  page: string | null;
  period: UsePeriod;
  notes: Map<string, PlacedNote>;
  now?: string;
  quality: "loading" | "ready" | "failed";
  retry: () => void;
  busy: boolean;
  updated: number;
  refresh: () => void;
  refreshing: boolean;
  stale: boolean;
  empty?: ReactNode;
}) {
  const [query, setQuery] = useSearchParams();
  const { spec, period: dates, today } = period;
  const filters = <SalesFilters spec={spec} range={model?.window ?? dates} today={today} change={change} />;
  function change(spec: PeriodSpec, row = "", parent = false) {
    const next = withPeriod(query, spec);
    for (const k of ["salesRow", "salesDay", "salesFrom", "salesTo", "salesShift", "salesMetric", "above", "all"]) next.delete(k);
    if (row) next.set("salesRow", row);
    if (parent && model) {
      next.set("salesFrom", model.window.from);
      next.set("salesTo", model.window.to);
    }
    setQuery(next, { preventScrollReset: true });
  }
  if (!model)
    return (
      <div className="wb-studio">
        {home && (
          <div className="dailyCard card">
            <div className="dailyTop">
              <h2>Продажи по дням</h2>
              {filters}
            </div>
          </div>
        )}
        {empty ?? <Skeleton height={442} radius={16} />}
      </div>
    );
  const { rows, people } = modelRows(model, mine);
  const items = model.journal.map((s) => ({
    ...s,
    personName: s.username,
    rowKey: people.get(s.key) ?? String(s.userId),
    pages: s.pages.map((p) => p.pageLabel),
    note: notes.get(s.key),
  }));
  const columns = columnsFor(model.window, model.today).map((c, i) => ({
    ...c,
    future: model.columns[i]?.future,
    unknown: model.columns[i]?.unknown,
    today: model.columns[i]?.today ?? false,
  }));
  const parentFrom = query.get("salesFrom");
  const parentTo = query.get("salesTo");
  const previous =
    dates.current && now
      ? "Сравнение с " + dates.previousLabel + " до " + formatTimeOfDay(now) + " МСК"
      : "Сравнение с " + dates.previousLabel;
  return (
    <div className="wb-studio">
      <TodaySales
        rows={rows}
        columns={columns}
        range={model.window}
        journal={items}
        usual={model.norms}
        page={page ?? ""}
        full={!home}
        empty={empty}
        previous={previous}
        offTotal={mine ? 0 : outsideParts(model.outside).reduce((sum, [, v]) => sum + v, 0)}
        explanation={<SaleDetails outside={model.outside} mine={mine} />}
        filters={home ? filters : <span className="dailyFilters">{span(model.window.from, model.window.to)}</span>}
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
          quality === "failed" ? (
            <Button size="sm" loading={busy} onClick={retry}>
              Повторить загрузку метрик
            </Button>
          ) : quality === "loading" ? (
            <span className="row gap8 subtle">
              <Spinner />
              Считаем показатели
            </span>
          ) : null
        }
        freshness={home && <Freshness updatedAt={updated} stale={stale} onRefresh={refresh} refreshing={refreshing} />}
      />
    </div>
  );
}
