import { Check } from "lucide-react";

export type ConnectStepState = "done" | "current" | "locked";

const STEPS = ["Прокси", "Браузер на сервере", "Выходной IP", "Вход", "Страница"] as const;

/**
 * The five steps of connecting a Fansly page, the same strip on both screens: a
 * check for a done one, a number for the current one and quiet future steps.
 */
export function ConnectSteps({ states }: { states: readonly ConnectStepState[] }) {
  return (
    <ol className="connect-steps" aria-label="Шаги подключения">
      {STEPS.map((label, index) => {
        const state = states[index] ?? "locked";
        return (
          <li key={label} className={`connect-step connect-step-${state}`} aria-current={state === "current" ? "step" : undefined}>
            <span className="connect-order">
              {state === "done" ? <><Check size={15} aria-hidden /><span className="sr-only">Готово</span></> : index + 1}
            </span>
            <span>{label}</span>
          </li>
        );
      })}
    </ol>
  );
}
