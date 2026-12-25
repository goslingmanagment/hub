import { useState } from "react";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import { Modal } from "@agency_hub_core/ui";
import { currentWeek, stepWeek, type PeriodSpec } from "@agency_hub_core/ui/period";
import { addDays } from "@agency_hub_core/look/moscow";
import { PageFilter } from "@/shared/PageFilter";
import { SHIFT_READS_MAX_DAYS } from "@/shared/shiftsWindow";
import { changeEnd, lengthOf, type DayRange } from "./salesDays";
import { span } from "@/shared/format";
import { Seg } from "@/shared/ui/ui";

function DateDialog({
  range,
  maxDays,
  today,
  apply,
  close,
}: {
  range: DayRange;
  maxDays: number;
  today: string;
  apply: (v: DayRange) => void;
  close: () => void;
}) {
  const [from, setFrom] = useState(range.from);
  const [to, setTo] = useState(range.to);
  const error =
    !from || !to
      ? "Выберите обе даты"
      : from > to
        ? "Начало периода должно быть раньше окончания или совпадать с ним."
        : to > today
          ? "Последняя дата не может быть позже сегодняшней."
          : lengthOf({ from, to }) > maxDays
            ? "Максимум " + maxDays + " дн."
            : "";
  return (
    <Modal title="Свой период" onClose={close}>
      <div className="wb-studio">
        <div className="dailyDialogBody">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!error) apply({ from, to });
            }}
          >
            <div className="dailyDates">
              <label>
                С
                <input type="date" required max={today} value={from} onChange={(e) => setFrom(e.target.value)} />
              </label>
              <label>
                По
                <input type="date" required min={from} max={today} value={to} onChange={(e) => setTo(e.target.value)} />
              </label>
            </div>
            {error && <p role="alert">{error}</p>}
            <div className="dailyActions">
              <button type="button" className="btn quiet" onClick={close}>
                Отмена
              </button>
              <button type="submit" className="btn primary" disabled={!!error}>
                Применить
              </button>
            </div>
          </form>
        </div>
      </div>
    </Modal>
  );
}

const presets = [
  ["week", "Неделя"],
  ["7", "7 дней"],
  ["14", "14 дней"],
  ["30", "30 дней"],
  ["range", "Свой период"],
] as const;

export function SalesFilters({
  spec,
  range,
  today,
  change,
}: {
  spec: PeriodSpec;
  range: DayRange;
  today: string;
  change: (value: PeriodSpec) => void;
}) {
  const [dialog, open] = useState(false);
  const n = lengthOf(range);
  const mode = spec.kind === "week" ? "week" : (n === 7 || n === 14 || n === 30) && range.to === today ? String(n) : "range";
  const select = (v: DayRange) => {
    change({ kind: "range", ...v });
    open(false);
  };
  const step = (sign: -1 | 1) => {
    if (spec.kind === "week") return change(stepWeek(spec, sign, today));
    const end = addDays(range.to, n * sign);
    select(changeEnd(end > today ? today : end, n));
  };
  return (
    <div className="dailyFilters">
      <div className="dailyStepper">
        <button aria-label="Предыдущий период" onClick={() => step(-1)}>
          <ChevronLeft size={16} />
        </button>
        <button aria-label={"Изменить даты · " + span(range.from, range.to)} onClick={() => open(true)}>
          <CalendarDays size={15} />
          {span(range.from, range.to)}
        </button>
        <button aria-label="Следующий период" disabled={range.to >= today} onClick={() => step(1)}>
          <ChevronRight size={16} />
        </button>
      </div>
      <Seg<string>
        value={mode}
        opts={presets}
        label="Период продаж"
        onChange={(v) => {
          if (v === "range") open(true);
          else if (v === "week") change(currentWeek(today));
          else if (v === "7") select(changeEnd(today, 7));
          else change({ kind: "days", days: v === "14" ? 14 : 30 });
        }}
      />
      <div className="wb-native">
        <PageFilter />
      </div>
      {dialog && (
        <DateDialog range={range} maxDays={SHIFT_READS_MAX_DAYS} today={today} apply={select} close={() => open(false)} />
      )}
    </div>
  );
}
