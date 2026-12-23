import { useMemo, useState } from "react";
import { CircleHelp, ListFilter, RotateCcw, UserRoundCheck, X } from "lucide-react";
import { Button, Modal } from "@agency_hub_core/ui";
import { applied, fields, filtered, initial, keys, segmentsFor, type Filters } from "./filters.js";
import type { Collection, Marks, Row } from "./model.js";
import "./filters.css";

type Props = {
  filters: Filters;
  replace: (value: Filters) => void;
  rows: Row[];
  marks: Marks;
  /** `rows` is everyone of the queue; else a number of them says nothing. */
  complete: boolean;
};

function Dialog({ filters, replace, rows, marks, complete, close }: Props & { close: () => void }) {
  const [draft, set] = useState(filters);
  const count = complete && rows.filter((row) => filtered(row, draft, marks)).length;
  return (
    <Modal title="Фильтры" onClose={close} actions={
      <>
        <Button variant="ghost" icon={RotateCcw} onClick={() => set(initial)}>Сбросить</Button>
        <Button variant="primary" onClick={() => { replace(draft); close(); }}>{complete ? "Показать · " + count : "Показать"}</Button>
      </>
    }>
      <div className="fp-filter-fields">
        {keys.map((key) => (
          <label key={key}>
            {fields[key][0]}
            <select value={draft[key]} onChange={(e) => set({ ...draft, [key]: e.target.value })}>
              {Object.entries(fields[key][1]).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
            </select>
          </label>
        ))}
      </div>
    </Modal>
  );
}

export function FilterButtons(props: Props & { owner: boolean; onOpen: () => void }) {
  const [open, show] = useState(false);
  const { filters, replace, owner } = props;
  const count = applied(filters).length;
  const label = owner ? "С заданием" : "Мои задания";
  const task = owner ? "assigned" : "mine";
  return (
    <>
      <button className="fp-filter" title={label} aria-label={label} aria-pressed={filters.task === task}
        onClick={() => replace({ ...filters, task: filters.task === task ? "any" : task })}>
        <UserRoundCheck size={16} /><span>{label}</span>
      </button>
      <button className="fp-filter" aria-label="Фильтры" title="Фильтры" aria-haspopup="dialog" data-active={!!count || undefined}
        onClick={() => { props.onOpen(); show(true); }}>
        <ListFilter size={17} /><span>Фильтры</span>{count > 0 && <b>{count}</b>}
      </button>
      {open && <Dialog {...props} close={() => show(false)} />}
    </>
  );
}

export function AppliedFilters({ filters, replace }: Pick<Props, "filters" | "replace">) {
  const selected = applied(filters);
  if (!selected.length) return null;
  return (
    <div className="fp-cuts" aria-label="Выбранные фильтры">
      <button onClick={() => replace(initial)}><RotateCcw size={13} />Сбросить</button>
      {selected.map((key) => {
        const label = Object.entries(fields[key][1]).find(([id]) => id === filters[key])?.[1];
        return (
          <button key={key} aria-label={"Убрать фильтр «" + label + "»"} onClick={() => replace({ ...filters, [key]: "any" })}>
            {label} <X size={12} />
          </button>
        );
      })}
    </div>
  );
}

export function Segments({ view, rows, complete, active, onChange }: {
  view: Collection; rows: Row[]; complete: boolean; active: number; onChange: (i: number) => void;
}) {
  const [explain, show] = useState(false);
  const items = useMemo(() => segmentsFor(view).map(([name, matches]) => ({
    name, count: complete ? rows.reduce((n, row) => matches(row) ? n + 1 : n, 0) : 0,
  })), [view, rows, complete]);
  if (!items.length) return null;
  return (
    <div className="fp-cuts fp-segments" role="group" aria-label={view === "risk" ? "Сигналы" : "Аудитория"}>
      {items.map(({ name, count }, i) => (
        <button key={name} onClick={() => onChange(i)} aria-pressed={active === i} disabled={complete && !count && i !== 0}>
          {name} {complete && <b>{count}</b>}
        </button>
      ))}
      {view === "risk" && <button className="fp-why" onClick={() => show(true)}><CircleHelp size={15} />Как считали</button>}
      {explain && <Modal title="Кого стоит проверить" onClose={() => show(false)}>
        <div className="fp-explain">
          <p>В этом списке только видимые профили с доступным чатом. У каждого диалога один основной сигнал.</p>
          <p><b>Угасают.</b> Фан молчит от трёх до 60 дней, и пауза уже дольше его обычного интервала между днями общения.</p>
          <p><b>Ранние.</b> Пора сверить диалог, даже если обычный интервал ещё не превышен. При тратах от $250 учитываем и время последнего ответа команды.</p>
          <p><b>По оплатам.</b> Покупки поредели или фан стал меньше писать после оплаты. Сюда же попадают тихие подписчики.</p>
          <p>Откройте «Расчёт» в карточке, чтобы увидеть даты и медиану. Перед ответом проверьте действие и историю переписки.</p>
        </div>
      </Modal>}
    </div>
  );
}
