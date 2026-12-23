import { useMemo, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { Button, Spinner } from "@agency_hub_core/ui";
import { formatTimeOfDay } from "@agency_hub_core/ui/format";
import { withPeriod, type PeriodSpec } from "@agency_hub_core/ui/period";
import { Freshness } from "@/shared/Freshness";
import { useSectionPath } from "@/shared/links";
import { perHourMills } from "@/shared/metrics";
import type { PlacedNote } from "@/shared/reportNotes";
import { NO_NORMS } from "@/shared/shiftNorms";
import { shiftsWindow } from "@/shared/shiftsWindow";
import type { PeriodDays } from "@/shared/stalePeriod";
import type { UsePeriod } from "@/shared/usePeriod";
import { TodaySales } from "@/studio/TodaySales";
import { SalesFilters } from "@/studio/SalesFilters";
import { salesColumn, type Row } from "@/studio/salesDays";
import { money, span } from "@/studio/format";
import type { GridRow, ShiftsModel } from "./data";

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
  before,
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
  /** `model` is still of the period before: its days (shared/stalePeriod.ts). */
  before: PeriodDays | null;
  empty?: ReactNode;
}) {
  const [query, setQuery] = useSearchParams();
  const { spec, period: dates, today } = period;
  const asked = shiftsWindow(dates);
  const range = model?.window ?? asked;
  // The control says and steps from the period picked, also while the rows are of the one before.
  const filters = <SalesFilters spec={spec} range={before ? asked : range} today={today} change={change} />;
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
    pages: s.pages.map((p) => p.pageLabel),
    note: notes.get(s.key),
  })) ?? [], [model, notes, people]);
  // Label the exact buckets used to sum the cells, including any short first week.
  const columns = useMemo(() => model?.columns.map(salesColumn) ?? [], [model?.columns]);
  const parentFrom = query.get("salesFrom");
  const parentTo = query.get("salesTo");
  const previous = before
    ? "Сравнение с предыдущим периодом"
    : dates.current && now
      ? "Сравнение с " + dates.previousLabel + " до " + formatTimeOfDay(now) + " МСК"
      : "Сравнение с " + dates.previousLabel;
  return (
    <div className="wb-studio">
      <TodaySales
        rows={rows}
        columns={columns}
        range={range}
        journal={items}
        usual={model?.norms ?? NO_NORMS}
        page={page ?? ""}
        full={!home}
        empty={empty}
        waiting={!model && !empty}
        previous={previous}
        stale={before}
        next={span(asked.from, asked.to)}
        offTotal={mine || !model || before ? 0 : outsideParts(model.outside).reduce((sum, [, v]) => sum + v, 0)}
        explanation={model && !before && <SaleDetails outside={model.outside} mine={mine} />}
        filters={home ? filters : <span className="dailyFilters">{span(range.from, range.to)}</span>}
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
