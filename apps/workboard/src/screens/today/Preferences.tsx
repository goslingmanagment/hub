import { useState } from "react";
import { Check, ChevronRight, PencilLine, Target } from "lucide-react";
import { Button, Modal } from "@agency_hub_core/ui";
import { displayedDifferenceMills, millsToNumber } from "@agency_hub_core/shared";
import { Head } from "@/studio/ui";
import { previewId } from "@/app/edition";
import { defaults, display, keys, metrics, type Metric, type Values } from "./personalMetrics";

const goalKeys = ["sales", "ppv", "pace"] as const;
type GoalKey = (typeof goalKeys)[number];
type Goal = { metric: GoalKey; amount: number };
type Prefs = { selected: Metric[]; goal?: Goal | undefined; showGoal: boolean; showRecords: boolean; showQuality: boolean };
const initial = { selected: defaults, showGoal: true, showRecords: true, showQuality: true };
const preview = previewId !== null;

function load(storage: string): Prefs {
  try {
    const saved = JSON.parse(localStorage.getItem(storage) ?? "null") as Prefs | null;
    if (
      !saved ||
      !Array.isArray(saved.selected) ||
      saved.selected.length !== 4 ||
      !saved.selected.every((id) => keys.includes(id)) ||
      new Set(saved.selected).size !== 4
    )
      return initial;
    const goal = saved.goal;
    const valid = goal && goalKeys.includes(goal.metric) && Number.isFinite(goal.amount) && goal.amount > 0;
    return {
      selected: saved.selected,
      showGoal: saved.showGoal !== false,
      showRecords: saved.showRecords !== false,
      showQuality: saved.showQuality !== false,
      ...(valid ? { goal } : {}),
    };
  } catch {
    return initial;
  }
}

/** Only explicit choices, never earnings, history, chat text or an inferred goal. */
export function usePreferences(id: number) {
  const storage = "workboard:home:1:" + id;
  const [prefs, set] = useState<Prefs>(() => preview ? initial : load(storage));
  const [local, setLocal] = useState(true);
  function save(changes: Partial<Prefs>) {
    const updated = { ...prefs, ...changes };
    set(updated);
    if (preview) return;
    try {
      localStorage.setItem(storage, JSON.stringify(updated));
      setLocal(true);
    } catch {
      setLocal(false);
    }
  }
  return { prefs, save, local };
}

type Editor = { prefs: Prefs; onSave: (value: Partial<Prefs>) => void; close: () => void };

export function Preferences({ prefs, onSave, close }: Editor) {
  const [draft, set] = useState(prefs);
  return (
    <Modal
      title="Настроить главную"
      onClose={close}
      actions={
        <>
          <Button variant="ghost" onClick={close}>
            Отмена
          </Button>
          <Button variant="primary" disabled={draft.selected.length !== 4} onClick={() => onSave(draft)}>
            {preview ? "Примерить" : "Сохранить"}
          </Button>
        </>
      }
    >
      <div className="wb-prefs">
        <p>Выберите четыре показателя в нужном порядке. Выбрано {draft.selected.length} из 4.</p>
        <div className="wb-choice">
          {keys.map((id) => {
            const index = draft.selected.indexOf(id);
            return (
              <button
                type="button"
                key={id}
                aria-pressed={index !== -1}
                disabled={index === -1 && draft.selected.length === 4}
                title={metrics[id].hint}
                onClick={() =>
                  set({
                    ...draft,
                    selected: index === -1 ? [...draft.selected, id] : draft.selected.filter((key) => key !== id),
                  })
                }
              >
                <span>{index !== -1 && index + 1}</span>
                {metrics[id].title}
              </button>
            );
          })}
        </div>
        <div className="wb-prefs-extra">
          {(
            [
              ["showGoal", "Личная цель"],
              ["showRecords", "Рекорды"],
              ["showQuality", "Качество и среднее команды"],
            ] as const
          ).map(([field, label]) => (
            <label key={field}>
              <input
                type="checkbox"
                checked={draft[field]}
                onChange={(event) => set({ ...draft, [field]: event.target.checked })}
              />
              {label}
            </label>
          ))}
        </div>
        <small>{preview ? "Выбор изменит только этот просмотр. Настройки чаттера останутся прежними." : "Настройки хранятся в этом браузере для вашего входа."}</small>
      </div>
    </Modal>
  );
}

function target(metric: GoalKey, previous?: Values): number | undefined {
  const value = previous?.[metric];
  if (!value || value < 0) return undefined;
  const unit = metric === "sales" ? 50_000 : metric === "ppv" ? 5 : 0.1;
  const aim = Math.ceil(value / unit) * unit;
  return metric === "ppv" ? Math.min(aim, 100) : aim;
}

function amountText(metric: GoalKey, amount?: number) {
  return amount ? String(Number((amount / (metric === "sales" ? 1000 : 1)).toFixed(2))) : "";
}

function GoalEditor({ prefs, previous, onSave, close }: Editor & { previous: Values | undefined }) {
  const [metric, set] = useState<GoalKey>(prefs.goal?.metric ?? "sales");
  const defaultValue = (id: GoalKey) => amountText(id, prefs.goal?.metric === id ? prefs.goal.amount : target(id, previous));
  const [text, edit] = useState(() => defaultValue(metric));
  const value = Number(text.trim().replace(",", "."));
  const valid = /^\d{1,7}([.,]\d{1,2})?$/.test(text.trim()) && value > 0 && (metric !== "ppv" || value <= 100);
  const amount = metric === "sales" ? Math.round(value * 1000) : value;
  return (
    <Modal
      title="Личная цель на 7 дней"
      onClose={close}
      actions={
        <>
          {prefs.goal && (
            <Button variant="ghost" onClick={() => onSave({ goal: undefined })}>
              Вернуть ориентир
            </Button>
          )}
          <Button variant="primary" type="submit" form="wb-goal-form" disabled={!valid}>
            {preview ? "Примерить цель" : "Сохранить"}
          </Button>
        </>
      }
    >
      <form
        className="wb-prefs"
        id="wb-goal-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid) onSave({ goal: { metric, amount } });
        }}
      >
        <div className="wb-choice">
          {goalKeys.map((key) => (
            <button
              type="button"
              key={key}
              aria-pressed={key === metric}
              onClick={() => {
                set(key);
                edit(defaultValue(key));
              }}
            >
              {metrics[key].title}
            </button>
          ))}
        </div>
        <label>
          {metric === "sales"
            ? "Продажи в долларах"
            : metric === "ppv"
              ? "Выкуп PPV в процентах, до 100"
              : "Сообщений за 10 минут"}
          <input
            type="text"
            inputMode="decimal"
            value={text}
            onChange={(event) => edit(event.target.value)}
            aria-invalid={!!text && !valid}
          />
        </label>
        {text && !valid && (
          <small role="alert">Введите число больше нуля{metric === "ppv" && " и не больше 100"} с точностью до сотых.</small>
        )}
        <small>{preview ? "Цель за 7 дней будет видна только в этом просмотре. У чаттера ничего не изменится." :
          "В расчёте всегда последние 7 дней. Цель видна только вам в этом браузере и не влияет на выплаты."}</small>
      </form>
    </Modal>
  );
}

export function GoalCard({
  prefs,
  save,
  now,
  previous,
  date,
}: {
  prefs: Prefs;
  save: Editor["onSave"];
  now: Values;
  previous: Values | undefined;
  date: string;
}) {
  const [editing, edit] = useState(false);
  const key = prefs.goal?.metric ?? "sales";
  const aim = prefs.goal?.amount ?? target(key, previous);
  const current = now[key];
  const progress = aim && current !== null ? Math.max(0, current / aim) : null;
  const left = aim && current !== null
    ? key === "sales" ? millsToNumber(displayedDifferenceMills(aim, current)) : aim - current
    : null;
  return (
    <section className="card goal">
      <Head
        title={
          <>
            <Target size={19} />
            {preview && prefs.goal ? "Пример цели" : prefs.goal || !aim ? "Моя цель" : "Ориентир недели"}
          </>
        }
        extra={
          <button type="button" className="iconbtn" onClick={() => edit(true)} aria-label="Изменить цель недели">
            <PencilLine size={16} />
          </button>
        }
      />
      <div className="goalbody">
        <div className="goallabel">
          {metrics[key].title} · {date}
        </div>
        <div className="goalvalues">
          <strong>{display(key, current)}</strong>
          {aim && <span>из {display(key, aim)}</span>}
        </div>
        {progress !== null && left !== null && (
          <>
            <progress aria-label="Прогресс за 7 дней" max={1} value={Math.min(1, progress)} />
            <div className="goaltail">
              <span>
                {left <= 0 ? (
                  <>
                    <Check size={16} />
                    Цель достигнута
                  </>
                ) : (
                  "Осталось " + (key === "ppv" ? formatPoints(left) : display(key, left))
                )}
              </span>
              <b>
                {Math.min(999, Math.floor(100 * progress))}
                {progress >= 10 && "+"}%
              </b>
            </div>
          </>
        )}
        <button type="button" className="rGoalCaption" onClick={() => edit(true)}>
          {prefs.goal
            ? "Личная цель · 7 дней"
            : aim && previous
              ? "За прошлые 7 дней · " + display(key, previous[key])
              : "Задать свой ориентир →"}
          <ChevronRight size={13} />
        </button>
      </div>
      {editing && (
        <GoalEditor
          prefs={prefs}
          previous={previous}
          close={() => edit(false)}
          onSave={(value) => {
            save(value);
            edit(false);
          }}
        />
      )}
    </section>
  );
}

function formatPoints(left: number) {
  return new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(left) + " п.п.";
}
