import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDownRight, ArrowUpRight, Check, ChevronDown, ChevronUp, CircleHelp, Clock3, Eye, Mountain, Palmtree, Target } from "lucide-react";
import type { TeamShiftSalesResponse } from "@agency_hub_core/contracts";
import { displayedDifferenceMills, millsToNumber } from "@agency_hub_core/shared";
import { Modal, Skeleton } from "@agency_hub_core/ui";
import { formatDayRange, formatWeekdayDay } from "@agency_hub_core/ui/format";
import { mondayOf, moscowDayOf, moscowToday } from "@agency_hub_core/ui/moscow";
import { previewHref } from "@/app/edition";
import { useChatters } from "@/app/Preview";
import { shiftSalesQuery } from "@/shared/reads";
import { clock, money } from "@/studio/format";
import { Avatar } from "@/studio/ui";
import { useToday } from "./data";
import "./owner-pace.css";

type Table = NonNullable<TeamShiftSalesResponse["weeklyPace"]>;
type Row = Table["rows"][number];

const states = {
  behind: ["Отстаёт", "red", ArrowDownRight],
  missed: ["Не достигнут", "red", Clock3],
  on_pace: ["В темпе", "green", ArrowUpRight],
  upcoming: ["До старта", "muted", Clock3],
  starting: ["Начало смены", "blue", Clock3],
  reached: ["Цель взята", "green", Check],
  stretch: ["Сильная неделя", "purple", Mountain],
  leave: ["Отпуск", "purple", Palmtree],
  no_schedule: ["Нет смен", "muted", Clock3],
  learning: ["Мало данных", "muted", Clock3],
  pending: ["Ждём расчёт", "muted", Clock3],
} as const;
const compact = (value: number | null) => money(value).replace(/\.00$/, "");
const difference = (a: number, b: number) => millsToNumber(displayedDifferenceMills(a, b));
const behind = (row: Row) => row.state === "behind" || row.state === "missed";
const key = "workboard-beta:weekly-pace:folded";
const pct = (value: number, target: number) => Math.floor(value * 100 / target) + "%";

function PaceHelp({ close }: { close: () => void }) {
  return (
    <Modal title="Как считаем темп" onClose={close}>
      <div className="wp-help">
        <p>Здесь всегда текущая неделя с понедельника по воскресенье по Москве. Фильтры продаж по дням на неё не влияют. Учитываем продажи в сменах после комиссии, как на главной чаттера.</p>
        <h3>Где нужно быть сейчас</h3>
        <p>Цветная полоса показывает выполнение, засечка — сколько ожидалось к этому часу. Учитываем вклад каждой смены в ориентир и прошедшую часть текущей смены. За первые 15 минут первой смены оценку не ставим.</p>
        <h3>Сколько нужно за смену</h3>
        <p>Делим остаток до ориентира на оставшиеся смены. Текущая входит в счётчик, в расчёте берём только оставшуюся часть. Если осталась только она, показываем сумму до конца.</p>
        <p>Знак ≈ означает прогноз по прошлым выходам. При плавающем графике можно пропустить день без отставания, пока впереди хватает дней для выходов. Отпуска и подтверждённые подмены уже учтены в графике.</p>
        <h3>Сильная неделя</h3>
        <p>Это дополнительная цель по лучшим результатам самого чаттера. Темп оцениваем по основному ориентиру. В сумме команды учитываем только строки с ориентиром.</p>
      </div>
    </Modal>
  );
}

function PaceRow({ row, open, onToggle, preview }: {
  row: Row; open: boolean; onToggle: () => void; preview: number | undefined;
}) {
  const { name, salesNetMills: sales, targetMills: target, expectedMills: expected, left, planned, currentUntil, nextStart } = row;
  const [label, tone, Icon] = states[row.state];
  const delta = expected === null ? null : difference(sales, expected);
  const balance = target === null ? null : difference(target, sales);
  const active = row.state === "on_pace" || behind(row);
  const gap = delta === null || !delta ? "" : (delta > 0 ? "+" : "−") + compact(Math.abs(delta));
  const when = currentUntil ? "до " + clock(currentUntil) : nextStart ? formatWeekdayDay(nextStart) + " · " + clock(nextStart) : null;
  const Fold = open ? ChevronUp : ChevronDown;
  const caseId = "weekly-pace-" + row.code;
  return (
    <>
      <tr className="wp-row" data-tone={tone} data-open={open || undefined}>
        <th scope="row">
          <div className="wp-who">
            <Avatar name={name} />
            <button type="button" className="wp-name" onClick={onToggle} aria-expanded={open} aria-controls={open ? caseId : undefined}>
              {name}
            </button>
            {preview !== undefined && (
              <a href={previewHref(preview)} target="_blank" rel="noopener noreferrer" title={"Глазами чаттера · " + name} aria-label={"Глазами чаттера · " + name}>
                <Eye size={16} aria-hidden />
              </a>
            )}
          </div>
        </th>
        <td className="wp-fact" data-label="Продажи"><b>{compact(sales)}</b></td>
        <td className="wp-goal" data-label="Ориентир">{compact(target)}</td>
        <td className="wp-track">
          {target && expected !== null ?
            <div className="wp-meter" title={"К этому часу " + compact(expected)}>
              <div aria-hidden className="wp-scale">
                <i style={{ width: Math.min(100, Math.max(0, sales * 100 / target)) + "%" }} />
                {expected > 0 && <span style={{ left: Math.min(100, expected * 100 / target) + "%" }} />}
              </div>
              <span>{pct(sales, target)}</span>
            </div> : "—"}
        </td>
        <td className="wp-strong" data-label="Сильная">{compact(row.stretchMills)}</td>
        <td className="wp-shifts" data-label="Осталось смен">
          {planned && left !== null ? <>{row.flexible && "≈ "}{left} из {planned}</> : "—"}
          {currentUntil && <small>до {clock(currentUntil)}</small>}
        </td>
        <td className="wp-need" data-label="Нужно за смену">
          {row.neededMills !== null ? compact(row.neededMills) : "—"}
          {currentUntil && left === 1 && row.neededMills !== null && <small>до конца</small>}
        </td>
        <td className="wp-state">
          <span><Icon size={15} aria-hidden />{label}</span>
          {active && gap && <small>{gap}</small>}
        </td>
        <td className="wp-more"><Fold size={16} aria-hidden /></td>
      </tr>
      {open && (
        <tr id={caseId} className="wp-detail">
          <td colSpan={9}>
            <div>
              {expected !== null && <span>К этому часу <b>{compact(expected)}</b></span>}
              {balance !== null && <span>{balance >= 0 ? "До цели" : "Сверх цели"} <b>{compact(Math.abs(balance))}</b></span>}
              {when && <span>{currentUntil ? "По графику" : "Следующая смена"} <b>{when} МСК</b></span>}
              {row.flexible && <span>Прогноз по выходам, дни не закреплены</span>}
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

function Board({ table, at, stale }: { table: Table; at: string; stale: boolean }) {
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
  const late = table.rows.filter(behind);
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
        {target > 0 && <div className="wp-total"><b>{compact(sales)}</b> из {compact(target)} <strong>{pct(sales, target)}</strong></div>}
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
            <th scope="col">Чаттер</th><th scope="col">Продажи</th><th scope="col">Ориентир</th><th scope="col">Выполнение</th>
            <th scope="col"><span><Mountain size={14} aria-hidden />Сильная неделя</span></th>
            <th scope="col">Осталось смен</th><th scope="col">Нужно за смену</th><th scope="col">Темп</th><th aria-label="Подробности" />
          </tr></thead>
          <tbody>
            {rows.map((row) => (
              <PaceRow key={row.code} row={row} open={row.code === details} onToggle={() => expand(row.code === details ? null : row.code)}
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
  return <div className="wb-studio wp-wrap"><Board table={table} at={read.data.serverNow} stale={read.isError} /></div>;
}
