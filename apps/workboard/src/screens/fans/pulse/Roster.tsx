import { ArrowDown, ArrowUp, ArrowUpDown, Check, ChevronRight, Clock3 } from "lucide-react";
import { usd, when } from "../sources/model.js";
import {
  action, cues, elapsed, lanes, markKey, risk, shortName, signalLabel, sortLabels, whale,
  type Mark, type Marks, type Row, type Sort,
} from "./model.js";
import "./roster.css";

export type Column = "gross" | "spend30" | "last" | "seen";
type Props = {
  rows: Row[];
  picked: number;
  asOf: string;
  mask: boolean;
  frozen: boolean;
  marks: Marks;
  sort: Sort;
  reverse: boolean;
  sortBy: (column: Column) => void;
  open: (row: Row) => void;
  mark: (row: Row, value: Mark) => void;
};

export function ActivityBars({ row }: { row: Row }) {
  const max = Math.max(1, ...row.daily);
  return <span className="fp-bars" role="img" aria-label={"Входящие за 14 дней по дням " + row.daily.join(", ")}>
    {row.daily.map((v, i) => <i key={i} style={{ height: Math.max(8, v * 100 / max) + "%" }} data-empty={v === 0 || undefined} />)}
  </span>;
}

function Person({ row: r, current, asOf, mask, frozen, marks, open, mark }: Pick<Props, "asOf" | "mask" | "frozen" | "marks" | "open" | "mark"> & {
  row: Row; current: boolean;
}) {
  const name = shortName(r, mask);
  const canRead = !mask && r.hasChat;
  const by = mask ? "Команда" : r.author ?? "Страница";
  const status = frozen && r.review?.checkpoint ? ({
    fan: "Фан первым", team: "Команда первой", quiet: "Без личных реплик", ambiguous: "Нет точных данных",
  })[r.review.checkpoint.first] : r.recentReturn ? "Вернулся" : signalLabel[r.signal];
  const cue = !mask && r.cue && cues[r.cue];
  const context = frozen ? status : cue ? cue.title : r.queue?.mine ? "Моё задание" : r.queue ? "С заданием"
    : r.fundraiser?.afterDialogue ? "Сбор · " + elapsed(asOf, r.fundraiser.at) : status;
  const selected = marks.get(markKey(r));
  const seen = selected === "seen" ? "Снять отметку" : "Просмотрел";
  const later = selected === "later" ? "Вернуть" : "Отложить";
  return <tr data-current={current || undefined} data-lane={r.lane} onClick={() => open(r)}>
    <td>
      <button className="fp-person fp-name" aria-current={current} aria-haspopup="dialog"
        title={canRead ? "Открыть чат" : "Открыть информацию о фане"}>
        <span className="fp-face" data-swatch={r.member % 6} aria-hidden>{mask ? "·" : r.name.trim().slice(0, 1).toLocaleUpperCase() || "?"}</span>
        <span>
          <b>{name}</b>
          <small className="fp-sub">{r.subscribed ? "Подписан" : "Без подписки"}</small>
          <small className="fp-compact">{usd(r.grossMills)}{whale(r) && " ◆"}</small>
        </span>
      </button>
    </td>
    <td className="fp-gross">
      <b>{usd(r.grossMills)}</b>
      <small>{r.rank && "№" + r.rank}{whale(r) && <i title="Кит от $600">◆ Кит</i>}</small>
    </td>
    <td className="fp-spend30"><b>{usd(r.metrics.spend30Mills)}</b></td>
    <td className="fp-last" title={when(r.lastIn)}>
      <b data-risk={risk(r) || undefined}>{elapsed(asOf, r.lastIn)}</b>
      <small>{r.median ? "Обычно " + r.median + " д" : "Мало истории"}</small>
    </td>
    <td className="fp-activity" title={"Входящих за 14 дней · " + r.daily.reduce((sum, n) => sum + n, 0)}>
      <ActivityBars row={r} />
    </td>
    <td className="fp-team" title={when(r.lastOut)}>
      <b>{r.lastOut ? by : "—"}</b>
      <small>{r.lastOut ? elapsed(asOf, r.lastOut) : "Нет личных"}</small>
    </td>
    <td className="fp-seen" title={when(r.seenAt)}>{elapsed(asOf, r.seenAt)}</td>
    <td className="fp-action">
      <b className="fp-lane" title={lanes[r.lane] + " · " + action(r)}>{action(r)}</b>
      <small title={cue && !frozen ? cue.next : context}>{context}</small>
      <small className="fp-compact">{r.lastIn ? "Фан · " + elapsed(asOf, r.lastIn) : "Нет входящих"}</small>
    </td>
    <td className="fp-quick">
      <div onClick={(event) => event.stopPropagation()}>
        <button title={seen + " · только в этой вкладке"} aria-label={seen + " · " + name}
          aria-pressed={selected === "seen"} onClick={() => mark(r, "seen")}><Check size={17} /></button>
        <button title={later + " · только в этой вкладке"} aria-label={later + " · " + name}
          aria-pressed={selected === "later"} onClick={() => mark(r, "later")}><Clock3 size={16} /></button>
      </div>
      {selected === "seen" ? <Check size={16} aria-label="Просмотрено" />
        : selected === "later" ? <Clock3 size={16} aria-label="Отложено" /> : <ChevronRight size={16} />}
    </td>
  </tr>;
}

export function Roster({ rows, picked, sort, reverse, sortBy, ...props }: Props) {
  function heading(column: Column, label: string) {
    const active = sort === column || (column === "last" && sort === "gap");
    const ascending = reverse || sort === "gap";
    const Icon = active ? ascending ? ArrowUp : ArrowDown : ArrowUpDown;
    return <th scope="col" className={"fp-" + column} aria-sort={active ? ascending ? "ascending" : "descending" : undefined}>
      <button onClick={() => sortBy(column)} title={sortLabels[column === "last" && sort === "last" ? "gap" : column]}>{label}<Icon size={13} aria-hidden /></button>
    </th>;
  }
  return <table className="fp-table" aria-label="Спендеры" onKeyDown={(event) => {
    if (event.altKey || event.metaKey || event.ctrlKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    const current = (event.target as HTMLElement).closest("tbody tr");
    if (!current) return;
    const next = event.key === "ArrowUp" ? current.previousElementSibling : current.nextElementSibling;
    if (!next) return;
    event.preventDefault();
    next.querySelector<HTMLButtonElement>(".fp-person")?.focus({ preventScroll: true });
    next.scrollIntoView({ block: "nearest" });
  }}>
    <thead><tr>
      <th scope="col">Фан</th>
      {heading("gross", "Всего")}
      {heading("spend30", "За 30 дней")}
      {heading("last", "Писал фан")}
      <th scope="col" className="fp-activity" title="Входящие за 14 дней">14 дней</th>
      <th scope="col" className="fp-team">Команда</th>
      {heading("seen", "Был в сети")}
      <th scope="col" className="fp-action">{props.frozen ? "После среза" : "Действие"}</th>
      <th scope="col" className="fp-quick"><span>Отметки</span></th>
    </tr></thead>
    <tbody>{rows.map((row, i) => <Person {...props} key={row.member} row={row} current={i === picked} />)}</tbody>
  </table>;
}
