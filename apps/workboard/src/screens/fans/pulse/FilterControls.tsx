import { useMemo, useState } from "react";
import { CircleHelp, ListFilter, RotateCcw, UserRoundCheck, X } from "lucide-react";
import { Button, Modal } from "@agency_hub_core/ui";
import { applied, fields, filtered, initial, keys, type segmentsFor, type Filters } from "./filters.js";
import type { Collection, Marks, Row } from "./model.js";
import "./filters.css";

type Props = {
  filters: Filters;
  replace: (value: Filters) => void;
  rows: Row[];
  marks: Marks;
};

function Dialog({ filters, replace, rows, marks, close }: Props & { close: () => void }) {
  const [draft, set] = useState(filters);
  const count = rows.filter((row) => filtered(row, draft, marks)).length;
  return (
    <Modal title="Фильтры" onClose={close} actions={
      <>
        <Button variant="ghost" icon={RotateCcw} onClick={() => set(initial)}>Сбросить</Button>
        <Button variant="primary" onClick={() => { replace(draft); close(); }}>Показать · {count}</Button>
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

export function FilterButtons(props: Props & { owner: boolean }) {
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
        onClick={() => show(true)}>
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

export function Segments({ view, segments, rows, active, onChange }: {
  segments: ReturnType<typeof segmentsFor>;
  view: Collection; rows: Row[]; active: number; onChange: (i: number) => void;
}) {
  const [explain, show] = useState(false);
  const items = useMemo(() => segments.map(([name, matches]) => ({
    name, count: rows.reduce((n, row) => matches(row) ? n + 1 : n, 0),
  })), [segments, rows]);
  if (!items.length) return null;
  return (
    <div className="fp-cuts fp-segments" role="group" aria-label={view === "risk" ? "Сигналы" : "Аудитория"}>
      {items.map(({ name, count }, i) => (
        <button key={name} onClick={() => onChange(i)} aria-pressed={active === i} disabled={!count && i !== 0}>
          {name} <b>{count}</b>
        </button>
      ))}
      {view === "risk" && <button className="fp-why" onClick={() => show(true)}><CircleHelp size={15} />Как считали</button>}
      {view === "shift" && <button className="fp-why" onClick={() => show(true)}><CircleHelp size={15} />Как устроен приоритет</button>}
      {explain && view === "shift" && <Modal title="Как устроен приоритет" onClose={() => show(false)}>
        <div className="fp-explain">
          <p>Сначала показываем <b>китов, с которыми не переписывались пять суток или дольше</b>. Чем дольше фан не писал, тем выше его чат.</p>
          <p>Учитываем сообщения команды и на других доступных страницах. Если назначена проверка, ждём её срока. Перед отправкой посмотрите на статус чата.</p>
          <p>Дальше идут чаты <b>«Пора написать»</b> и диалоги с ранее активными фанами после паузы от семи дней.</p>
          <p>Затем идут входящие, начиная со свежих, и остальные проверки. Чтобы сразу перейти к ответам, откройте вкладку <b>«Ответить»</b>. Фаны, которые не писали и не платили 90 дней или дольше, собраны отдельно в фильтре «Давние 90+ д».</p>
          <p>При одинаковой срочности и типе задачи выше киты. Затем сравниваем траты за 30 дней и за всё время.</p>
        </div>
      </Modal>}
      {explain && view === "risk" && <Modal title="Кого стоит проверить" onClose={() => show(false)}>
        <div className="fp-explain">
          <p>Срок считаем от последней личной реплики любой стороны или первой оплаты, если она была позже.</p>
          <p><b>Активные</b> писали минимум в 4 из 14 дней до паузы. Через 5 полных суток подсвечиваем чат, через 7 поднимаем его в приоритете.</p>
          <p><b>Новые</b> попадают на проверку через 7 дней, если пауза началась в первый месяц после оплаты. У остальных спендеров срок 14 дней.</p>
          <p><b>Если команда уже писала</b> после 12 часов тишины, ждём ответа минимум 7 дней. После каждой попытки без ответа увеличиваем интервал. В «Паузе» виден следующий срок.</p>
          <p>Входящие вопросы видны сразу. Срок проверки помогает выбрать чат. Решение об отправке остаётся за вами.</p>
        </div>
      </Modal>}
    </div>
  );
}
