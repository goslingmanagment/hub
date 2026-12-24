import { isHubBeta } from "@/lib/hubEdition";
import { Circle, CircleDot, Check } from "lucide-react";

export type ConnectStepState = "done" | "current" | "locked";

const STEPS = ["Прокси", "Браузер на сервере", "Выходной IP", "Вход", "Страница"] as const;

/**
 * The five steps of connecting a Fansly page, the same strip on both screens: a
 * check for a done one, a number for the current one and quiet future steps.
 */
export function ConnectSteps({ states }: { states: readonly ConnectStepState[] }) {
  if (!isHubBeta) return (
    <ol className="connect-steps" aria-label="Шаги подключения">
      {STEPS.map((label, index) => {
        const state = states[index] ?? "locked";
        const Icon = state === "done" ? Check : state === "current" ? CircleDot : Circle;
        return (
          <li key={label} className={`connect-step connect-step-${state}`} aria-current={state === "current" ? "step" : undefined}>
            <Icon size={16} aria-hidden="true" />
            <span>{index + 1}. {label}</span>
          </li>
        );
      })}
    </ol>
  );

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
