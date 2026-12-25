import { memo, useRef, useState } from "react";
import { ArrowDown, ArrowLeft, ChartSpline, ChevronRight, Users } from "lucide-react";
import { RowGlide } from "@agency_hub_core/ui";
import { formatDuration } from "@agency_hub_core/look/format";
import { day, money } from "@/shared/format";
import { Avatar } from "@/shared/ui/ui";
import { dayCaption, displayAmount, hasOverview, present, rowCaption, type Row, type SalesColumn, type Summary } from "./salesDays";

function Delta({ value, old, prior }: { value: number | null; old: number | null | undefined; prior: string }) {
  if (old == null || value == null || old <= 0) return null;
  const change = Math.round(((value - old) * 100) / old);
  return (
    <small className={"dailyDelta " + (change > 0 ? "dsUp" : change < 0 ? "dsDown" : "")} title={prior + " · " + money(old)}>
      <span className="sr">{"Было " + money(old) + " · "}</span>
      {change > 0 ? "+" : change < 0 ? "−" : ""}
      {Math.abs(change)}%
    </small>
  );
}
function RowName({ row, me }: { row: Row; me: boolean }) {
  const name = row.personName;
  return (
    <span className="dailyName">
      {name ? <Avatar className="dailyInitial" name={name} live={row.live} /> : (
        <span className="dailyInitial dailyTeamIcon" aria-hidden>
          <Users size={16} />
          {row.live && <i className="dot mint" />}
        </span>
      )}
      <span>
        <b>{me ? "Мои продажи" : (name ?? "Вся команда")}</b>
        <small>{rowCaption(row.total)}</small>
      </span>
      {row.live && <span className="sr">На смене</span>}
    </span>
  );
}
const extras = (value: Summary) => value.salesNetMills - value.shiftMills;
function description(v: Summary) {
  return rowCaption(v) + (extras(v) ? " · В том числе зачтено отдельно " + money(extras(v)) : "");
}
type PickCell = (row: Row, col?: SalesColumn, source?: HTMLButtonElement) => void;
export type TableProps = {
  rows: Row[];
  columns: SalesColumn[];
  me: boolean;
  person: string;
  date: string;
  periodTitle: string;
  prior: string;
  pick: PickCell;
  preview: boolean;
};
function Amount({
  row,
  value,
  col,
  pick,
  peak,
  selected,
}: {
  row: Row;
  value: Summary;
  col: SalesColumn;
  pick: PickCell;
  peak: number;
  selected: boolean;
}) {
  if (col.future)
    return (
      <span className="dailyOff" title="День ещё не наступил">
        —
      </span>
    );
  if (col.unknown)
    return (
      <span className="dailyOff" title="В этот день Hub ещё не считал смены">
        н/д
      </span>
    );
  if (!present(value))
    return (
      <span className="dailyOff" title="Смен не было">
        —
      </span>
    );
  const action = col.from !== col.to ? "Открыть по дням"
    : !value.shifts ? "Показать подробности"
    : value.shifts === 1 && !extras(value) ? "Открыть смену" : "Показать в журнале";
  const title = (row.personName ?? "Вся команда") + " · " + dayCaption(col) + " · " + description(value) + " · " + action;
  return (
    <button
      className={"dailyCell" + (selected ? " picked" : "")}
      aria-label={title + " · " + money(value.salesNetMills)}
      title={title}
      onClick={() => pick(row, col)}
    >
      <span>{money(value.salesNetMills)}</span>
      {peak > 0 && (
        <span className="dailyBar" aria-hidden>
          <i style={{ width: Math.max(0, (value.salesNetMills / peak) * 100) + "%" }} />
        </span>
      )}
    </button>
  );
}
function Totals({ row, prior, hour = false, pick }: { row: Row; prior: string; hour?: boolean; pick: PickCell }) {
  const key = hour ? "perHourMills" : "salesNetMills";
  const total = row.total[key];
  const before = row.previous?.[key];
  const tip =
    (hour ? money(row.total.shiftMills) + " за " + formatDuration(row.total.workedMinutes) : description(row.total)) +
    (before == null ? "" : " · " + prior + " · " + money(before));
  return (
    <button className={"dailyValue " + (hour ? "dailyHour" : "dailyNet")} onClick={(event) => pick(row, undefined, event.currentTarget)} title={tip}>
      <span>{money(total)}</span>
      <Delta value={total} old={before} prior={prior} />
    </button>
  );
}

/** Drawn again only when its numbers or the picked cell change: the screen around it draws at every click kept in the address and every poll. */
export const SalesTable = memo(function SalesTable({ rows, columns, me, person, date, periodTitle, prior, pick, preview }: TableProps) {
  const [sort, setSort] = useState<"amount" | "rate">("amount");
  const body = useRef<HTMLTableSectionElement>(null);
  const ordered =
    sort === "amount"
      ? rows
      : [...rows].sort((a, b) =>
          a.personName === null
            ? -1
            : b.personName === null
              ? 1
              : (b.total.perHourMills ?? -Infinity) - (a.total.perHourMills ?? -Infinity),
        );
  return (
    <>
    <RowGlide of={body} order={ordered.map((row) => row.key).join()} />
    <table className="dailyTable" aria-label="Продажи по дням">
      <thead>
        <tr>
          <th scope="col" className="dailyFirst">
            {me ? "Показатель" : "Чаттер"}
          </th>
          {columns.map((col) => (
            <th key={col.from} scope="col" className={col.today ? "dailyToday" : ""}>
              <span>{col.label}</span>
              <small>{col.sub}</small>
            </th>
          ))}
          {(["amount", "rate"] as const).map((key) => (
            <th className={"dailyEnd " + key} key={key} scope="col" aria-sort={sort === key ? "descending" : "none"}>
              {me ? (
                key === "amount" ? (
                  periodTitle
                ) : (
                  "В час"
                )
              ) : (
                <button
                  onClick={() => setSort(key)}
                  title={key === "amount" ? "Сначала большие продажи" : "Сначала лучшие продажи в час"}
                >
                  {key === "amount" ? periodTitle : "В час"}
                  {sort === key && <ArrowDown size={13} />}
                </button>
              )}
            </th>
          ))}
        </tr>
      </thead>
      <tbody ref={body}>
        {ordered.map((row) => {
          const main = row.personName === null || me;
          const peak = main ? Math.max(0, ...row.cells.map((x) => x.salesNetMills)) : 0;
          const selected = person !== "" && person === row.key;
          const overview = preview && !main && hasOverview(row);
          return (
            <tr key={row.key} className={(main ? "dailyTeam " : "") + (selected ? "dailyPicked" : "")}>
              <th scope="row">
                <button
                  onClick={(event) => pick(row, undefined, event.currentTarget)}
                  title={(overview ? "Продажи по дням и показатели смен · " : "Показать смены · ") + (row.personName ?? "Вся команда")}
                  aria-expanded={overview ? selected && !date : undefined}
                >
                  <RowName row={row} me={me} />
                  {overview && <ChartSpline className="dailyChartHint" size={16} aria-hidden />}
                </button>
              </th>
              {row.cells.map((v, i) => {
                const col = columns[i]!;
                return (
                  <td key={col.from} className={col.today ? "dailyToday" : ""}>
                    <Amount
                      row={row}
                      value={v}
                      col={col}
                      pick={pick}
                      peak={peak}
                      selected={date === col.from && person === row.key}
                    />
                  </td>
                );
              })}
              <td className="dailyEnd amount">
                <Totals row={row} pick={pick} prior={prior} />
              </td>
              <td className="dailyEnd rate">
                <Totals row={row} pick={pick} prior={prior} hour />
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
    </>
  );
});

export const SmallSales = memo(function SmallSales({
  rows,
  columns,
  me,
  person,
  date,
  periodTitle,
  prior,
  pick,
  pin,
}: TableProps & { pin: (date: string) => void }) {
  const i = me ? -1 : columns.findIndex((c) => c.from === date);
  const col = columns[i];
  const primary = rows[0];
  if (!primary) return null;
  const peak = Math.max(0, ...primary.cells.map((c) => c.salesNetMills));
  return (
    <div className="dailySmall">
      <div
        className={"dsStrip" + (me ? " dsPersonal" : "")}
        style={{ gridTemplateColumns: "repeat(" + columns.length + ",minmax(0,1fr))" }}
      >
        {columns.map((c, k) => (
          <button
            type="button"
            key={c.from}
            className={[c.today ? "dsCurrent" : "", c.from !== c.to ? "dsChunk" : ""].join(" ")}
            aria-label={c.from === c.to ? undefined : dayCaption(c)}
            aria-pressed={i === k}
            title={dayCaption(c)}
            onClick={() => {
              if (c.from !== c.to) pick(primary, c);
              else pin(i === k ? "" : c.from);
            }}
          >
            {c.from === c.to ? (
              <>
                <span>{c.label}</span>
                <b>{Number(c.from.slice(-2))}</b>
              </>
            ) : c.from.slice(0, 7) === c.to.slice(0, 7) ? (
              <>
                <span>{day(c.to).split(" ")[1]}</span>
                <b>
                  {Number(c.from.slice(-2))}–{Number(c.to.slice(-2))}
                </b>
              </>
            ) : (
              <>
                <span>{day(c.from)}</span>
                <b className="dsMonthEnd">– {day(c.to)}</b>
              </>
            )}
            <i aria-hidden>
              <span style={{ width: peak ? Math.max(0, (primary.cells[k]!.salesNetMills * 100) / peak) + "%" : "0" }} />
            </i>
          </button>
        ))}
      </div>
      <div className="dsPocket heading">
        {col ? (
          <button onClick={() => pin("")}>
            <ArrowLeft size={13} />
            Весь период
          </button>
        ) : (
          <span>{me ? "Мои смены" : "Чаттер"}</span>
        )}
        <span>{col ? dayCaption(col) : periodTitle}</span>
        <span>В час</span>
      </div>
      {rows.map((row) => {
        const v = col ? row.cells[i]! : row.total;
        return (
          <button
            className={"dsPocket" + (row.personName === null || me ? " total" : "") + (row.key === person ? " chosen" : "")}
            key={row.key}
            disabled={!present(v)}
            onClick={(event) => pick(row, col, event.currentTarget)}
            title={description(v)}
          >
            <RowName row={{ ...row, total: v, live: row.live && (!col || col.today) }} me={me} />
            <strong>
              {displayAmount(v)}
              {!col && <Delta value={v.salesNetMills} old={row.previous?.salesNetMills} prior={prior} />}
            </strong>
            <span>
              {money(v.perHourMills)}
              {!col && <Delta value={v.perHourMills} old={row.previous?.perHourMills} prior={prior} />}
            </span>
          </button>
        );
      })}
      {me && (
        <div className="dsPersonalDays">
          {columns.map((c, k) => {
            const v = primary.cells[k]!;
            return (
              <button key={c.from} onClick={() => pick(primary, c)} disabled={!present(v)} aria-pressed={date === c.from}>
                <span>{dayCaption(c)}</span>
                <small>{v.shifts ? formatDuration(v.workedMinutes) : "—"}</small>
                <strong>
                  {displayAmount(v)}
                  {present(v) && peak > 0 && (
                    <span className="dailyBar" aria-hidden>
                      <i style={{ width: Math.max(0, (100 * v.salesNetMills) / peak) + "%" }} />
                    </span>
                  )}
                </strong>
                <ChevronRight size={14} />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
});
