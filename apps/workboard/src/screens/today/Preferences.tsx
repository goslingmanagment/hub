import { useState } from "react";
import { Check, ChevronRight, PencilLine, Target } from "lucide-react";
import { Button, Modal, toast } from "@agency_hub_core/ui";
import { displayedDifferenceMills, millsFromDollars, millsToDollarsNumber, millsToNumber } from "@agency_hub_core/shared";
import type { WeeklyGuide, WorkboardHomePreferences } from "@agency_hub_core/contracts";
import { Head } from "@/shared/ui/ui";
import { previewId } from "@/app/document";
import { display, keys, metrics, type Stats, type Values } from "@/shared/personalMetrics";
import { GuideBody } from "./WeeklyGuide";
import type { HomePreferences } from "./usePreferences";

const goalKeys = ["sales", "ppv", "pace"] as const;
type GoalKey = (typeof goalKeys)[number];
const preview = previewId !== null;
type Editor = { home: HomePreferences; close: () => void };

function useEditor({ home, close }: Editor) {
  const [openedAt] = useState(home.revision);
  const stale = !preview && openedAt !== home.revision;
  const commit = async (changes: Partial<WorkboardHomePreferences>) => {
    if (stale || !(await home.save(changes, openedAt))) return;
    if (!preview) toast.success("Сохранено в Hub");
    close();
  };
  return {
    commit, stale,
    warning: stale && <small role="alert">Настройки уже изменились. Откройте редактор заново, чтобы увидеть свежую версию.</small>,
  };
}

export function Preferences({ home, close }: Editor) {
  const [draft, set] = useState(home.prefs);
  const { commit, stale, warning } = useEditor({ home, close });
  const { selected, showGoal, showQuality, showRecords } = draft;
  return (
    <Modal
      title="Настроить главную"
      onClose={close}
      actions={
        <>
          <Button variant="ghost" onClick={close}>
            Отмена
          </Button>
          <Button
            variant="primary"
            loading={home.saving}
            disabled={stale || selected.length !== 4}
            onClick={() => void commit({ selected, showGoal, showQuality, showRecords })}
          >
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
              ["showGoal", "Ориентир или личная цель"],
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
        {warning || <small>{preview
          ? "Изменения видны только вам."
          : "Вид главной сохраняется в Hub и доступен владельцу."}</small>}
      </div>
    </Modal>
  );
}

function suggestedAmount(metric: GoalKey, previous: Values | undefined, guide: WeeklyGuide | undefined) {
  if (metric === "sales") return guide?.targetMills ?? undefined;
  const value = previous?.[metric];
  if (!value || value < 0) return undefined;
  const unit = metric === "ppv" ? 5 : 0.1;
  const aim = Math.ceil(value / unit) * unit;
  return metric === "ppv" ? Math.min(aim, 100) : aim;
}

function amountText(metric: GoalKey, amount?: number) {
  return amount ? String(Number((metric === "sales" ? millsToDollarsNumber(amount) : amount).toFixed(2))) : "";
}

function GoalEditor({ home, previous, guide, close }: Editor & { previous: Values | undefined; guide: WeeklyGuide | undefined }) {
  const { prefs } = home;
  const { commit, stale, warning } = useEditor({ home, close });
  const [metric, set] = useState<GoalKey>(prefs.goal?.metric ?? "sales");
  const defaultValue = (id: GoalKey) => amountText(id, prefs.goal?.metric === id ? prefs.goal.amount : suggestedAmount(id, previous, guide));
  const [text, edit] = useState(() => defaultValue(metric));
  const value = Number(text.trim().replace(",", "."));
  const valid = /^\d{1,7}([.,]\d{1,2})?$/.test(text.trim()) && value > 0 && (metric !== "ppv" || value <= 100);
  const amount = valid && metric === "sales" ? millsToNumber(millsFromDollars(value)) : value;
  return (
    <Modal
      title="Личная цель на 7 дней"
      onClose={close}
      actions={
        <>
          {prefs.goal && (
            <Button variant="ghost" disabled={home.saving || stale} onClick={() => void commit({ goal: undefined })}>
              Вернуть ориентир
            </Button>
          )}
          <Button variant="primary" type="submit" form="wb-goal-form" loading={home.saving} disabled={stale || !valid}>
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
          if (valid) void commit({ goal: { metric, amount } });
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
        {warning || <small>{preview
          ? "Цель чаттера не изменится."
          : "Личная цель заменит ориентир и будет считаться за последние 7 дней. Видна вам и владельцу. На выплаты не влияет."}</small>}
      </form>
    </Modal>
  );
}

export function GoalCard({
  home,
  guide,
  shifts,
  now,
  previous,
  date,
}: {
  home: HomePreferences;
  guide: WeeklyGuide | undefined;
  shifts: Stats["shifts"];
  now: Values;
  previous: Values | undefined;
  date: string;
}) {
  const { prefs } = home;
  const [editing, edit] = useState(false);
  const key = prefs.goal?.metric ?? "sales";
  const aim = prefs.goal?.amount;
  const current = now[key];
  const progress = aim && current !== null ? Math.max(0, current / aim) : null;
  const left = aim && current !== null
    ? key === "sales" ? millsToNumber(displayedDifferenceMills(aim, current)) : aim - current
    : null;
  return (
    <section className={prefs.goal ? "card goal" : "card goal weekly-guide"}>
      <Head
        title={
          <>
            <Target size={19} />
            {prefs.goal ? "Моя цель" : "Ориентир недели"}
          </>
        }
        extra={
          <button type="button" className="iconbtn" onClick={() => edit(true)} disabled={home.saving} aria-label="Изменить цель недели">
            <PencilLine size={16} />
          </button>
        }
      />
      {!prefs.goal ? (
        <GuideBody guide={guide} shifts={shifts} onEdit={() => edit(true)} />
      ) : <div className="goalbody">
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
        <button type="button" className="rGoalCaption" disabled={home.saving} onClick={() => edit(true)}>
          Личная цель · 7 дней
          <ChevronRight size={13} />
        </button>
      </div>}
      {editing && <GoalEditor home={home} previous={previous} guide={guide} close={() => edit(false)} />}
    </section>
  );
}

function formatPoints(left: number) {
  return new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(left) + " п.п.";
}
