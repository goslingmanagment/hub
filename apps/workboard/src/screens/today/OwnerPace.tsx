import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { ArrowDownRight, ArrowUpRight, Check, ChevronDown, ChevronUp, CircleHelp, Clock3, Eye, Mountain, Palmtree, Target } from "lucide-react";
import type { TeamShiftSalesResponse } from "@agency_hub_core/contracts";
import { displayedDifferenceMills, millsToNumber } from "@agency_hub_core/shared";
import { Modal, Skeleton } from "@agency_hub_core/ui";
import { formatDayRange, formatSignedMills, formatWeekdayDay } from "@agency_hub_core/ui/format";
import { mondayOf, moscowDayOf, moscowToday } from "@agency_hub_core/ui/moscow";
import { previewHref } from "@/app/edition";
import { useChatters } from "@/app/Preview";
import { shiftPath, useBackState } from "@/shared/links";
import { shiftSalesQuery } from "@/shared/reads";
import { clock, duration, goalPercent, money, plural, time } from "@/studio/format";
import { Avatar } from "@/studio/ui";
import { useToday } from "./data";
import "./owner-pace.css";

type Table = NonNullable<TeamShiftSalesResponse["weeklyPace"]>;
type Row = Table["rows"][number];
type Shifts = TeamShiftSalesResponse["shifts"];

const states = {
  behind: ["Отстаёт", "red", ArrowDownRight],
  missed: ["Смен больше нет", "red", Clock3],
  on_pace: ["В темпе", "green", ArrowUpRight],
  upcoming: ["До старта", "muted", Clock3],
  starting: ["Начало смены", "blue", Clock3],
  reached: ["Цель достигнута", "green", Check],
  stretch: ["Сильная неделя", "purple", Mountain],
  leave: ["Отпуск", "purple", Palmtree],
  no_schedule: ["Нет смен", "muted", Clock3],
  learning: ["Мало данных", "muted", Clock3],
  pending: ["Ждём расчёт", "muted", Clock3],
} as const;
const compact = (value: number | null) => money(value).replace(/\.00$/, "");
const difference = (a: number, b: number) => millsToNumber(displayedDifferenceMills(a, b));
const signed = (amount: number) => formatSignedMills(amount).replace(/\.00$/, "");
const behind = (row: Row) => row.state === "behind" || row.state === "missed";
const key = "workboard-beta:weekly-pace:folded";

function PaceHelp({ close }: { close: () => void }) {
  return (
    <Modal title="Как считаем темп" onClose={close}>
      <div className="wp-help">
        <h3>Продажи и цель недели</h3>
        <p>Делим продажи в сменах после комиссии на цель недели. Например, $200 из $1 000 — это 20%. Для команды делим общие продажи чаттеров с целью на сумму их целей.</p>
        <p>Берём смены с понедельника по воскресенье по дате отчёта в Москве. Нажмите на строку, чтобы проверить суммы по сменам. Фильтры ниже на расчёт не влияют.</p>
        <h3>Разница с графиком</h3>
        <p>Из продаж вычитаем сумму, которую ожидали к этому часу. Если ожидали $150, а продали на $200, опережение составляет $50.</p>
        <p>Вклад каждой смены зависит от продаж в похожих сменах за шесть прошлых недель. Для текущей берём только прошедшую часть. Первые 15 минут первой смены не оцениваем.</p>
        <h3>Сколько нужно за смену</h3>
        <p>Остаток до цели делим на число оставшихся смен. Если впереди две смены и половина текущей, делим на 2,5. Для последней смены показываем весь остаток до её конца.</p>
        <p>Знак ≈ у смен означает прогноз по прошлым выходам. При плавающем графике выходной не снижает темп, пока хватает дней на остальные смены. Отпуска и подмены уже учтены.</p>
        <p>«Сильная неделя» в подробностях — дополнительная цель по лучшим сменам. На оценку темпа и выплаты она не влияет.</p>
      </div>
    </Modal>
  );
}

function ShiftList({ shifts }: { shifts: Shifts }) {
  const back = useBackState("Сегодня");
  if (!shifts.length) return null;
  return (
    <div className="wp-journal">
      Продажи по сменам
      {shifts.map((shift) => (
        <Link key={shift.userId + ":" + shift.startedAt} to={shiftPath(shift.userId, shift.startedAt)} state={back}>
          {formatWeekdayDay(shift.startedAt)} · {clock(shift.startedAt)}–{shift.ongoing ? "сейчас" : clock(shift.endedAt)}
          <b>{compact(shift.salesNetMills)}</b><ArrowUpRight size={14} aria-hidden />
        </Link>
      ))}
    </div>
  );
}

function PaceRow({ row, at, shifts, open, onToggle, preview }: {
  row: Row; at: string; shifts: Shifts; open: boolean; onToggle: () => void; preview: number | undefined;
}) {
  const { name, salesNetMills: sales, targetMills: target, expectedMills: expected, left, planned, currentUntil, nextStart } = row;
  const [label, tone, Icon] = states[row.state];
  const delta = expected === null ? null : difference(sales, expected);
  const balance = target === null ? null : difference(target, sales);
  const done = row.state === "reached" || row.state === "stretch";
  const gap = delta && (row.state === "on_pace" || behind(row) || done) ? signed(delta) : null;
  const future = (left ?? 0) - (currentUntil ? 1 : 0);
  const Fold = open ? ChevronUp : ChevronDown;
  const caseId = "weekly-pace-" + row.code;
  return (
    <>
      <tr className="wp-row" data-tone={tone} data-open={open || undefined} data-ungraded={target === null || undefined}>
        <th scope="row">
          <div className="wp-who">
            <Avatar name={name} />
            <button type="button" className="wp-name" title={name} onClick={onToggle} aria-expanded={open} aria-controls={open ? caseId : undefined}>
              {name}
            </button>
            {preview !== undefined && (
              <a href={previewHref(preview)} target="_blank" rel="noopener noreferrer" title={"Глазами чаттера · " + name} aria-label={"Глазами чаттера · " + name}>
                <Eye size={16} aria-hidden />
              </a>
            )}
          </div>
        </th>
        <td className="wp-sales">
          <div className="wp-amount">
            <b>{compact(sales)}</b>
            {target !== null && <>из {compact(target)} <span>{goalPercent(sales, target)}</span></>}
          </div>
          {target !== null && <div className="wp-scale" aria-hidden>
            <i style={{ width: Math.min(100, Math.max(0, sales * 100 / target)) + "%" }} />
          </div>}
        </td>
        <td className="wp-expected" data-label={"Ожидалось к " + clock(at)}>{compact(expected)}</td>
        <td className="wp-state">
          <span><Icon size={15} aria-hidden />{gap ?? label}</span>
          {gap && <small className={done || row.state === "missed" ? undefined : "wp-mobile"}>{row.state === "on_pace" ? "Опережает" : label}</small>}
        </td>
        <td data-label="До цели">{balance === null ? "—" : compact(Math.max(0, balance))}</td>
        <td className="wp-shifts" data-label="Осталось смен">
          {planned && left !== null ? <>
            {row.flexible && future > 0 && "≈ "}
            {currentUntil ? <>{future > 0 && future + " + "}текущая<small>до {clock(currentUntil)}</small></> : <>{left} из {planned}</>}
          </> : "—"}
        </td>
        <td className="wp-need" data-label="Нужно за смену">
          {compact(row.neededMills)}
          {currentUntil && row.neededMills !== null && <small>{left === 1 ? "до конца" : "за полную"}</small>}
        </td>
        <td className="wp-more"><Fold size={16} aria-hidden /></td>
      </tr>
      {open && (
        <tr id={caseId} className="wp-detail">
          <td colSpan={8}>
            <div>
              <ShiftList shifts={shifts.filter((s) => row.userIds.includes(s.userId))} />
              {!!planned && <span>{row.flexible ? "Прогноз на неделю" : "На неделе по графику"} <b>{planned} {plural(planned, "смена", "смены", "смен")}</b></span>}
              {currentUntil && <span>До конца текущей <b>{time(duration(at, currentUntil))}</b></span>}
              {nextStart && <span>Следующая смена <b>{formatWeekdayDay(nextStart)} · {clock(nextStart)} МСК</b></span>}
              {balance !== null && balance < 0 && <span>Сверх цели <b>{compact(-balance)}</b></span>}
              {row.stretchMills !== null && <span>Сильная неделя <b>{compact(row.stretchMills)}</b></span>}
              {row.state === "leave" && <span>На эту неделю смен нет. Ориентир появится после отпуска.</span>}
              {row.state === "learning" && <span>Пока мало похожих смен для точного ориентира.</span>}
              {row.state === "pending" && <span>Ориентир пока недоступен. Таблица обновится автоматически.</span>}
              {row.state === "no_schedule" && <span>На эту неделю нет смен в графике.</span>}
              {preview !== undefined && (
                <a href={previewHref(preview)} target="_blank" rel="noopener noreferrer">Главная чаттера <ArrowUpRight size={15} /></a>
              )}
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
  const [onlyBehind, filter] = useState(false);
  const [details, expand] = useState<string | null>(null);
  const [help, explain] = useState(false);
  const graded = table.rows.filter((row) => row.targetMills !== null);
  const sales = graded.reduce((sum, r) => sum + r.salesNetMills, 0);
  const target = graded.reduce((sum, r) => sum + (r.targetMills ?? 0), 0);
  const expected = graded.reduce((sum, r) => sum + (r.expectedMills ?? 0), 0);
  const delta = difference(sales, expected);
  const late = table.rows.filter(behind);
  const week = shifts.filter((s) => s.date >= table.from && s.date <= table.to);
  const filtered = onlyBehind && late.length > 0 && !folded;
  const rows = [...(filtered ? late : table.rows)].sort((a, b) =>
    Number(behind(b)) - Number(behind(a)) || (b.targetMills ?? 0) - (a.targetMills ?? 0));
  const Fold = folded ? ChevronDown : ChevronUp;
  function collapse() {
    setFolded(!folded);
    filter(false);
    try { localStorage.setItem(key, folded ? "0" : "1"); } catch { /* Optional display preference. */ }
  }
  return (
    <section className="card wp-card" aria-labelledby="wp-title">
      <div className="wp-head">
        <div className="wp-title">
          <h2 id="wp-title"><Target size={19} aria-hidden />Ориентиры недели</h2>
          <button type="button" className="iconbtn" aria-label="Как считаем темп" onClick={() => explain(true)}><CircleHelp size={16} /></button>
          <small>{formatDayRange(table.from, table.to)} · {clock(at)} МСК</small>
        </div>
        {target > 0 && (
          <div className="wp-summary">
            {filtered && <small>Вся команда</small>}
            <div className="wp-total"><b>{compact(sales)}</b> из {compact(target)} <strong>{goalPercent(sales, target)} цели</strong></div>
            {expected > 0 && <div className="wp-vs">По графику {compact(expected)}
              <span data-tone={delta < 0 ? "red" : "green"}>{signed(delta)}</span>
            </div>}
          </div>
        )}
        <div className="wp-actions">
          {late.length > 0 && (
            <button type="button" className="wp-filter" aria-pressed={filtered} onClick={() => { if (folded) collapse(); filter(!filtered); }}>
              {filtered ? "Все · " + table.rows.length : "Отстают · " + late.length}
            </button>
          )}
          <button type="button" className="iconbtn" onClick={collapse} aria-expanded={!folded} aria-label={folded ? "Развернуть ориентиры" : "Свернуть ориентиры"}>
            <Fold size={18} />
          </button>
        </div>
      </div>
      {stale && <p role="status">Не удалось обновить. Показаны данные на {clock(at)} МСК.</p>}
      {!folded && (
        <table aria-labelledby="wp-title">
          <thead><tr>
            <th scope="col">Чаттер</th><th scope="col" className="wp-sales">Продажи и цель недели</th>
            <th scope="col">Ожидалось к {clock(at)}</th><th scope="col">Разница</th>
            <th scope="col">До цели</th><th scope="col">Осталось смен</th><th scope="col">Нужно за смену</th><th aria-label="Подробности" />
          </tr></thead>
          <tbody>
            {rows.map((row) => (
              <PaceRow key={row.code} row={row} at={at} shifts={week} open={row.code === details} onToggle={() => expand(row.code === details ? null : row.code)}
                preview={previews.data?.chatters.find((one) => row.userIds.includes(one.id))?.id} />
            ))}
          </tbody>
        </table>
      )}
      {help && <PaceHelp close={() => explain(false)} />}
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
