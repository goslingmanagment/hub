import { PERIOD_LABELS } from "../screenPeriod.js";
import { useScreenPeriod } from "../useScreenPeriod.js";
import { Segmented } from "./Segmented.js";

/** The period of a screen that names its own values in screens.ts («7 дней», «30 дней», «Всё время»): segments in its header. */
export function ScreenPeriodControl({ className }: { className?: string }) {
  const { period, key, select, forced } = useScreenPeriod();
  if (!period) return null;
  return (
    <Segmented
      className={className}
      label="Период"
      value={key}
      onChange={select}
      options={period.options.map((option) => ({
        value: option,
        label: PERIOD_LABELS[option],
        disabled: forced !== null && option !== forced.key,
        title: forced !== null && option !== forced.key ? forced.title : undefined,
      }))}
    />
  );
}

/** Beside the dates: the screen says out loud that it could not show what was asked. Null when it did. */
export function usePeriodMissing(): string | null {
  const { missing, key, forced } = useScreenPeriod();
  if (forced) return `${forced.note}. `;
  return missing ? `${PERIOD_LABELS[missing]} здесь нет, показано: ${PERIOD_LABELS[key].toLowerCase()}. ` : null;
}
