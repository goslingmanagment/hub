import { useMemo, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { addDays, moscowToday } from "@agency_hub_core/look/moscow";
import { FindField } from "@/components/ui/FindField";
import { datesFor } from "./report";
import type { Account, Navigation } from "./directory";

const DURATIONS = [
  { value: "1", label: "Сегодня" }, { value: "yesterday", label: "Вчера" },
  { value: "7", label: "7 дней" }, { value: "14", label: "14 дней" }, { value: "28", label: "28 дней" },
] as const;
const VIEWS = [
  ["sources", "Источники"], ["days", "По дням"], ["partners", "Подрядчики"],
] as const;

export interface PageProps extends Navigation { account: Account }
export const clearFilters = {
  q: null, point: null, bucket: null, day: null, cell: null, partner: null, pane: null, open: null, focus: null,
  quiet: null, asc: null,
};

export function usePeriod({ params, account, update }: PageProps) {
  const utc = account.platform === "fansly";
  const today = utc ? new Date().toISOString().slice(0, 10) : moscowToday();
  const span = DURATIONS.some((one) => one.value === params.get("span") && one.value !== "yesterday")
    ? Number(params.get("span")) : 7;
  const max = utc ? Math.floor((span === 1 ? 89 : 89 - span) / span) : 20;
  const offset = Math.min(max, Math.max(0, Math.floor(Number(params.get("back")) || 0)));
  const dates = useMemo(() => datesFor(today, span, offset), [today, span, offset]);
  const range = (n: number, back: number) => update({ span: n, point: null, back: back || null, day: null, cell: null });
  const views = VIEWS.filter(([id]) => !utc || id !== "partners");
  const view = views.find(([id]) => params.get("view") === id)?.[0] ?? "sources";
  return { utc, span, max, offset, dates, range, views, view, update };
}

export function Period({ period, floor }: {
  period: ReturnType<typeof usePeriod>; floor?: string | null;
}) {
  const { span, offset, max, range, dates, utc, views, view, update } = period;
  const previous = addDays(dates.from, -span);
  const preset = !offset ? String(span) : span === 1 && offset === 1 ? "yesterday" : "past";
  const duration = DURATIONS.find((one) => one.value === preset)?.label ?? (span === 1 ? "1 день" : span + " дней");
  return (
    <div className="tf-toolbar">
      <div className="tf-views" role="group" aria-label="Отчёты страницы">
        {views.map(([key, title]) => (
          <button type="button" key={key} aria-pressed={key === view}
            onClick={() => {
              if (key !== view) update({ ...clearFilters, view: key === "sources" ? null : key });
            }}>{title}</button>
        ))}
      </div>
      <div className="tf-dates">
        <button type="button" aria-label="Предыдущий период" disabled={offset >= max || (!!floor && previous < floor)}
          onClick={() => range(span, offset + 1)}><ChevronLeft size={16} /></button>
        <label title={utc ? "По времени UTC" : "По московскому времени"}>
          <b>{duration}</b><span>{dates.range}</span><ChevronDown size={14} aria-hidden />
          <select aria-label="Период трафика" value={preset} onChange={(event) => {
            const value = event.target.value;
            if (value === "yesterday") range(1, 1);
            else range(Number(value), 0);
          }}>
            {preset === "past" && <option value="past" disabled>{dates.range}</option>}
            {DURATIONS.map(({ value, label }) => <option value={value} key={value}>{label}</option>)}
          </select>
        </label>
        <button type="button" aria-label="Следующий период" disabled={!offset}
          onClick={() => range(span, offset - 1)}><ChevronRight size={16} /></button>
      </div>
    </div>
  );
}

export function Search({ initial, label, onChange }: { initial: string; label: string; onChange: (q: string) => void }) {
  const [value, setValue] = useState(initial);
  const [prev, setPrev] = useState(initial);
  if (initial !== prev) { setPrev(initial); setValue(initial); }
  return <FindField label={label} value={value} onChange={(text) => { setValue(text); onChange(text); }} />;
}
