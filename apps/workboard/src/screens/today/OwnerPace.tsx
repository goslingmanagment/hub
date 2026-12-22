import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { ArrowUpRight, ChevronDown, ChevronUp, CircleHelp, Eye, Target } from "lucide-react";
import type { TeamShiftSalesResponse } from "@agency_hub_core/contracts";
import { displayedDifferenceMills, millsToNumber } from "@agency_hub_core/shared";
import { Modal, Skeleton } from "@agency_hub_core/ui";
import { formatDayRange, formatWeekdayDay } from "@agency_hub_core/ui/format";
import { mondayOf, moscowDayOf, moscowToday } from "@agency_hub_core/ui/moscow";
import { previewHref } from "@/app/edition";
import { useChatters } from "@/app/Preview";
import { shiftPath, useBackState } from "@/shared/links";
import { shiftSalesQuery } from "@/shared/reads";
import { clock, money } from "@/studio/format";
import { Avatar } from "@/studio/ui";
import { useToday } from "./data";
import "./owner-pace.css";

type Table = NonNullable<TeamShiftSalesResponse["weeklyPace"]>;
type Row = Table["rows"][number];
type Shifts = TeamShiftSalesResponse["shifts"];

const compact = (value: number | null) => money(value).replace(/\.00$/, "");
const remaining = (target: number, sales: number) => Math.max(0, millsToNumber(displayedDifferenceMills(target, sales)));
const key = "workboard-beta:weekly-pace:folded";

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

function noTarget(state: Row["state"]) {
  switch (state) {
    case "leave": return "Отпуск";
    case "no_schedule": return "Нет смен";
    case "learning": return "Мало данных";
    default: return "Ждём расчёт";
  }
}

function Amounts({ sales, target, reason }: { sales: number; target: number | null; reason?: string }) {
  return (
    <>
      <td data-label="Продажи"><b>{compact(sales)}</b></td>
      <td data-label="Ориентир">{target === null ? reason : compact(target)}</td>
      <td data-label="Осталось">{target === null ? "—" : compact(remaining(target, sales))}</td>
    </>
  );
}

function GuideRow({ row, shifts, open, onToggle, preview }: {
  row: Row; shifts: Shifts; open: boolean; onToggle: () => void; preview: number | undefined;
}) {
  const { name, salesNetMills, targetMills } = row;
  const back = useBackState("Сегодня");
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
        <Amounts sales={salesNetMills} target={targetMills} reason={noTarget(row.state)} />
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
  const previews = useChatters(true);
  const [folded, setFolded] = useState(() => {
    try { return localStorage.getItem(key) === "1"; } catch { return false; }
  });
  const [details, expand] = useState<string | null>(null);
  const [help, explain] = useState(false);
  const withTarget = table.rows.filter((row) => row.targetMills !== null);
  const sales = withTarget.reduce((sum, r) => sum + r.salesNetMills, 0);
  const target = withTarget.reduce((sum, r) => sum + (r.targetMills ?? 0), 0);
  const week = shifts.filter((s) => s.date >= table.from && s.date <= table.to);
  const withoutTarget = table.rows.filter((row) => row.targetMills === null);
  const partial = withoutTarget.some((row) => row.salesNetMills !== 0);
  const Fold = folded ? ChevronDown : ChevronUp;
  function collapse() {
    setFolded(!folded);
    try { localStorage.setItem(key, folded ? "0" : "1"); } catch { /* Optional display preference. */ }
  }
  return (
    <section className="card wp-card" aria-labelledby="wp-title">
      <div className="wp-head">
        <div className="wp-title">
          <h2 id="wp-title"><Target size={19} aria-hidden />Ориентиры недели</h2>
          <button type="button" className="iconbtn" aria-label="Откуда берётся ориентир" onClick={() => explain(true)}><CircleHelp size={16} /></button>
          <small>{formatDayRange(table.from, table.to)}</small>
        </div>
        {folded && target > 0 && (
          <div className="wp-summary">
            {partial && <span>Только с ориентиром</span>}
            <span><b>{compact(sales)}</b> из {compact(target)}</span>
            <span>Осталось {compact(remaining(target, sales))}</span>
          </div>
        )}
        <button type="button" className="iconbtn" onClick={collapse} aria-expanded={!folded} aria-label={folded ? "Развернуть ориентиры" : "Свернуть ориентиры"}>
          <Fold size={18} />
        </button>
      </div>
      {stale && <p role="status">Не удалось обновить. Показаны данные на {clock(at)} МСК.</p>}
      {!folded && (
        <table aria-labelledby="wp-title">
          <thead><tr>
            <th scope="col">Чаттер</th><th scope="col">Продажи за неделю</th><th scope="col">Ориентир</th><th scope="col">Осталось</th>
            <th aria-label="Смены" />
          </tr></thead>
          <tbody>
            {[...withTarget, ...withoutTarget].map((row) => (
              <GuideRow key={row.code} row={row} shifts={week.filter((s) => row.userIds.includes(s.userId))}
                open={row.code === details} onToggle={() => expand(row.code === details ? null : row.code)}
                preview={previews.data?.chatters.find((one) => row.userIds.includes(one.id))?.id} />
            ))}
          </tbody>
          {target > 0 && (
            <tfoot><tr>
              <th scope="row">{partial ? "Только с ориентиром" : "Итого"}</th>
              <Amounts sales={sales} target={target} />
              <td className="wp-more" />
            </tr></tfoot>
          )}
        </table>
      )}
      {help && <GuideHelp close={() => explain(false)} />}
    </section>
  );
}

export default function OwnerPace() {
  const today = useToday();
  const day = today.data ? moscowDayOf(today.data.serverNow) : moscowToday();
  // Share the owner's always-current, unfiltered sales request and its minute refresh (Owner.tsx).
  const read = useQuery({ ...shiftSalesQuery({ days: 7, until: day }), staleTime: 60_000 });
  const table = read.data?.weeklyPace;
  if (read.isPending) return <Skeleton height={350} radius={16} />;
  if (!table || table.from !== mondayOf(day) || !read.data) return (
    <div className="wb-studio"><div className="card wp-unavailable" role="status">
      Ориентиры недели пока недоступны.
      <button type="button" className="all" disabled={read.isFetching} onClick={() => void read.refetch()}>Обновить</button>
    </div></div>
  );
  if (!table.rows.length) return null;
  return <div className="wb-studio wp-wrap"><Board table={table} shifts={read.data.shifts} at={read.data.serverNow} stale={read.isError} /></div>;
}
