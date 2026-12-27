import { useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { CalendarDays } from "@agency_hub_core/ui/icons";
import { Button, Field, Modal, Segmented, TextInput } from "@agency_hub_core/ui";
import { currentWeek, stepWeek, type PeriodSpec } from "@agency_hub_core/ui/period";
import { addDays } from "@agency_hub_core/look/moscow";
import { PageFilter } from "@/shared/PageFilter";
import { SHIFT_READS_MAX_DAYS } from "@/shared/shiftsWindow";
import { changeEnd, lengthOf, type DayRange } from "./salesDays";
import { span } from "@/shared/format";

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
    <Modal
      title="Свой период"
      onClose={close}
      actions={
        <>
          <Button variant="ghost" onClick={close}>Отмена</Button>
          <Button variant="primary" type="submit" form="wb-sales-dates" disabled={!!error}>Применить</Button>
        </>
      }
    >
      <form
        id="wb-sales-dates"
        className="flex flex-wrap gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!error) apply({ from, to });
        }}
      >
        <Field label="С" className="flex-1">
          {(control) => <TextInput {...control} type="date" required max={today} value={from} onChange={(e) => setFrom(e.target.value)} />}
        </Field>
        <Field label="По" className="flex-1">
          {(control) => <TextInput {...control} type="date" required min={from} max={today} value={to} onChange={(e) => setTo(e.target.value)} />}
        </Field>
      </form>
      {error && <p role="alert" className="mt-3 text-14 text-ink-2">{error}</p>}
    </Modal>
  );
}

const presets = [
  { value: "week", label: "Неделя" },
  { value: "7", label: "7 дней" },
  { value: "14", label: "14 дней" },
  { value: "30", label: "30 дней" },
  { value: "range", label: "Свой период" },
];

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
      <Segmented
        size="sm"
        value={mode}
        options={presets}
        reselect={presets.map((preset) => preset.value)}
        label="Период продаж"
        onChange={(v) => {
          if (v === "range") open(true);
          else if (v === "week") change(currentWeek(today));
          else if (v === "7") select(changeEnd(today, 7));
          else change({ kind: "days", days: v === "14" ? 14 : 30 });
        }}
      />
      <PageFilter />
      {dialog && (
        <DateDialog range={range} maxDays={SHIFT_READS_MAX_DAYS} today={today} apply={select} close={() => open(false)} />
      )}
    </div>
  );
}
