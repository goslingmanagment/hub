import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { ArrowUpRight, ChevronDown, ChevronUp, CircleHelp, Eye } from "lucide-react";
import type { TeamShiftSalesResponse } from "@agency_hub_core/contracts";
import { displayedDifferenceMills, millsToNumber } from "@agency_hub_core/shared";
import { Modal, Skeleton } from "@agency_hub_core/ui";
import { formatDayRange, formatWeekdayDay } from "@agency_hub_core/ui/format";
import { mondayOf, moscowToday } from "@agency_hub_core/ui/moscow";
import { previewHref } from "@/app/document";
import { useChatters } from "@/app/Preview";
import { shiftPath, useBackState } from "@/shared/links";
import { useLivePollInterval } from "@/shared/live";
import { shiftSalesQuery } from "@/shared/reads";
import { clock, money } from "@/studio/format";
import { Avatar } from "@/studio/ui";
import "./weekly-guides.css";

type Table = NonNullable<TeamShiftSalesResponse["weeklyPace"]>;
type Row = Table["rows"][number] & { targetMills: number };
type Shifts = TeamShiftSalesResponse["shifts"];

const compact = (value: number) => money(value).replace(/\.00$/, "");
const remaining = (target: number, sales: number) => Math.max(0, millsToNumber(displayedDifferenceMills(target, sales)));

function GuideHelp({ close }: { close: () => void }) {
  return (
    <Modal title="Откуда берётся ориентир" onClose={close}>
      <div className="wp-help">
        <p>За каждую из шести прошлых недель считаем продажи чаттера за час работы. Сравниваем смены на тех же страницах примерно в то же время суток.</p>
        <p>К медиане этих значений добавляем до 5%. Умножаем на ожидаемые часы работы в каждой смене и складываем суммы за неделю. При плавающем графике число смен оцениваем по прошлым выходам.</p>
        <p>Если после прибавки получилось $30 в час, за пять смен по 8 рабочих часов ориентир составит <b>$1 200</b>. На выплаты он не влияет.</p>
        <p>Считаем продажи после комиссии в сменах с понедельника по воскресенье по дате отчёта в Москве. В итог входят только чаттеры с ориентиром. Из суммы их ориентиров вычитаем общие продажи этих чаттеров.</p>
      </div>
    </Modal>
  );
}

function Amounts({ sales, target }: { sales: number; target: number }) {
  return (
    <>
      <td data-label="Продажи"><b>{compact(sales)}</b></td>
      <td data-label="Ориентир">{compact(target)}</td>
      <td data-label="Осталось">{compact(remaining(target, sales))}</td>
    </>
  );
}

function GuideRow({ row, shifts, open, onToggle, preview }: {
  row: Row; shifts: Shifts; open: boolean; onToggle: () => void; preview: number | undefined;
}) {
  const { name, salesNetMills, targetMills } = row;
  const back = useBackState("Команда");
  const Fold = open ? ChevronUp : ChevronDown;
  const caseId = "weekly-pace-" + row.code;
  const hasShifts = shifts.length > 0;
  return (
    <>
      <tr className="wp-row" data-expandable={hasShifts || undefined} data-open={open || undefined}>
        <th scope="row">
          <div className="wp-who">
            <Avatar name={name} />
            {hasShifts ? (
              <button type="button" className="wp-name" onClick={onToggle} aria-expanded={open} aria-controls={open ? caseId : undefined}>
                {name}
              </button>
            ) : <span>{name}</span>}
            {preview !== undefined && (
              <a href={previewHref(preview)} target="_blank" rel="noopener noreferrer" title={"Глазами чаттера · " + name} aria-label={"Глазами чаттера · " + name}>
                <Eye size={16} aria-hidden />
              </a>
            )}
          </div>
        </th>
        <Amounts sales={salesNetMills} target={targetMills} />
        <td className="wp-more">{hasShifts && <Fold size={16} aria-hidden />}</td>
      </tr>
      {open && hasShifts && (
        <tr id={caseId} className="wp-detail">
          <td colSpan={5}>
            <div className="wp-journal">
              Продажи по сменам
              {shifts.map((shift) => (
                <Link key={shift.userId + ":" + shift.startedAt} to={shiftPath(shift.userId, shift.startedAt)} state={back}>
                  {formatWeekdayDay(shift.startedAt)} · {clock(shift.startedAt)}–{shift.ongoing ? "сейчас" : clock(shift.endedAt)}
                  <b>{compact(shift.salesNetMills)}</b><ArrowUpRight size={14} aria-hidden />
                </Link>
              ))}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function Board({ table, shifts, at, stale }: { table: Table; shifts: Shifts; at: string; stale: boolean }) {
  const rows = table.rows.filter((row): row is Row => row.targetMills !== null);
  const previews = useChatters(rows.length > 0);
  const [details, expand] = useState<string | null>(null);
  const [help, explain] = useState(false);
  const sales = rows.reduce((sum, r) => sum + r.salesNetMills, 0);
  const target = rows.reduce((sum, r) => sum + r.targetMills, 0);
  const partial = table.rows.some((row) => row.targetMills === null && row.salesNetMills !== 0);
  const week = shifts.filter((s) => s.date >= table.from && s.date <= table.to);
  return (
    <div className="wp-card">
      <div className="wp-head">
        <small>{formatDayRange(table.from, table.to)}</small>
        <button type="button" className="all" onClick={() => explain(true)}><CircleHelp size={15} aria-hidden />Как считается ориентир</button>
      </div>
      {stale && <p role="status">Не удалось обновить. Показаны данные на {clock(at)} МСК.</p>}
      {rows.length === 0 ? <p role="status">На эту неделю пока нет ориентиров.</p> : (
        <table aria-label="Ориентиры недели">
          <thead><tr>
            <th scope="col">Чаттер</th><th scope="col">Продажи за неделю</th><th scope="col">Ориентир</th><th scope="col">Осталось</th>
            <th aria-label="Смены" />
          </tr></thead>
          <tbody>
            {rows.map((row) => (
              <GuideRow key={row.code} row={row} shifts={week.filter((s) => row.userIds.includes(s.userId))}
                open={row.code === details} onToggle={() => expand(row.code === details ? null : row.code)}
                preview={previews.data?.chatters.find((one) => row.userIds.includes(one.id))?.id} />
            ))}
          </tbody>
          <tfoot><tr>
            <th scope="row">{partial ? "Только с ориентиром" : "Итого"}</th>
            <Amounts sales={sales} target={target} />
            <td className="wp-more" />
          </tr></tfoot>
        </table>
      )}
      {help && <GuideHelp close={() => explain(false)} />}
    </div>
  );
}

/** The current Moscow week on all pages, independent of the roster's filters. Only mounted while open. */
export default function WeeklyGuides() {
  const day = moscowToday();
  const read = useQuery({ ...shiftSalesQuery({ days: 7, until: day }), staleTime: 60_000, refetchInterval: useLivePollInterval(60_000) });
  const table = read.data?.weeklyPace;
  if (read.isPending) return <Skeleton height={120} />;
  if (!table || table.from !== mondayOf(day) || !read.data) return (
    <div className="wb-studio"><div className="wp-unavailable" role="status">
      Ориентиры недели пока недоступны.
      <button type="button" className="all" disabled={read.isFetching} onClick={() => void read.refetch()}>Обновить</button>
    </div></div>
  );
  return <div className="wb-studio wp-wrap"><Board table={table} shifts={read.data.shifts} at={read.data.serverNow} stale={read.isError} /></div>;
}
