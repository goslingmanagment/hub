import { useState, useSyncExternalStore } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { formatDayRange, formatWeekdayDay } from "@agency_hub_core/ui/format";
import type { GridColumn } from "./data";

const pocket = "(max-width: 720px)";
const narrow = "(max-width: 1100px)";
const size = () => window.matchMedia(pocket).matches ? 1 : window.matchMedia(narrow).matches ? 4 : 7;
function subscribe(resize: () => void) {
  window.addEventListener("resize", resize);
  return () => window.removeEventListener("resize", resize);
}

/** Page through individual dates, keeping the complete period's totals and comparison alongside. */
export function useHomeDays(columns: readonly GridColumn[], home: boolean) {
  const count = useSyncExternalStore(home ? subscribe : () => () => {}, home ? size : () => 7);
  const [picked, pick] = useState("");
  if (!home || columns.length <= count) return { shown: columns, pager: null };
  const last = columns.length - 1;
  const requested = columns.findIndex((column) => column.key === picked);
  const latest = columns.findLastIndex((column) => !column.future);
  const end = Math.min(last, Math.max(count - 1, requested < 0 ? latest : requested));
  const start = end - count + 1;
  const shown = columns.slice(start, end + 1);
  const step = (direction: number) => pick(columns[Math.max(count - 1, Math.min(last, end + direction * count))]!.key);
  return {
    shown,
    pager: (
      <div className="wb-days">
        <button type="button" aria-label="Раньше" disabled={start === 0} onClick={() => step(-1)}><ChevronLeft size={16} /></button>
        <label>
          {formatDayRange(shown[0]!.from, shown.at(-1)!.to)}
          <select aria-label="Показать день" value={columns[end]!.key} onChange={(event) => pick(event.target.value)}>
            {columns.slice(count - 1).map((day) => <option key={day.key} value={day.key}>{formatWeekdayDay(day.to)}</option>)}
          </select>
        </label>
        <button type="button" aria-label="Позже" disabled={end === last} onClick={() => step(1)}><ChevronRight size={16} /></button>
      </div>
    ),
  };
}
