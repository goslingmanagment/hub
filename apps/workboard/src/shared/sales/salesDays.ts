import { formatDuration } from "@agency_hub_core/look/format";
import { addDays, moscowDayOf } from "@agency_hub_core/look/moscow";
import { ruPlural } from "@agency_hub_core/look/plural";
import { day, money, span } from "@/shared/format";
import type { ShiftQuality } from "@/shared/metrics";
import type { PlacedNote } from "@/shared/reportNotes";
import { manyUnanswered, muchAi, slowReply, type TeamNorms } from "@/shared/shiftNorms";
import { hasSalesOrShift, type LoginRow } from "./byPerson";

export type JournalItem = {
  key: string;
  rowKey: string;
  userId: number;
  personName: string;
  date: string;
  startedAt: string;
  endedAt: string;
  workedMinutes: number;
  ongoing: boolean;
  pages: string[];
  pace?: number | null;
  paceSeries?: readonly number[];
  ppv?: { bought: number; sent: number };
  quality: ShiftQuality | null;
  salesNetMills: number;
  perHourMills: number | null;
  note?: PlacedNote;
  pause?: string | null;
};
export function qualityFlags(q: ShiftQuality | null, usual: TeamNorms) {
  const reply = !!q && slowReply(q, usual);
  const waiting = !!q && manyUnanswered(q, usual);
  const ai = !!q && muchAi(q, usual);
  return { reply, waiting, ai, any: reply || waiting || ai };
}
export type SalesDay = {
  salesNetMills: number;
  shiftMills: number;
  shifts: number;
  workedMinutes: number;
};
export type DayRange = { from: string; to: string };
export type SalesColumn = DayRange & { label: string; sub: string; today: boolean; future?: boolean; unknown?: boolean };
export type Summary = SalesDay & { perHourMills: number | null };
export type Row = {
  key: string;
  personName: string | null;
  live: boolean;
  total: Summary;
  /** Available in the team's table for the person's overview. */
  daily?: LoginRow["daily"];
  cells: Summary[];
  previous: Pick<Summary, "salesNetMills" | "perHourMills"> | null;
};
export const lengthOf = ({ from, to }: DayRange) => 1 + (Date.parse(to) - Date.parse(from)) / 86400000;
export const contains = ({ from, to }: DayRange, date: string) => date >= from && date <= to;
export const changeEnd = (to: string, days: number) => ({ from: addDays(to, 1 - days), to });
export const shiftsWord = (n: number) => n + " " + ruPlural(n, "смена", "смены", "смен");
export const rowCaption = (v: SalesDay) => shiftsWord(v.shifts) + (v.shifts ? " · " + formatDuration(v.workedMinutes) : "");
export const dayCaption = (r: DayRange) => (r.from === r.to ? day(r.from, true) : span(r.from, r.to));
export const present = hasSalesOrShift;
export const hasOverview = (row: Row) => !!row.key && !!row.daily?.some(present);
export const displayAmount = (v: SalesDay) => (present(v) ? money(v.salesNetMills) : "—");

// Keep Hub's report day in the grid, but label a night by the actual dates it covered.
export function journalDates(s: JournalItem) {
  const first = moscowDayOf(s.startedAt);
  const last = moscowDayOf(Math.max(Date.parse(s.startedAt), Date.parse(s.endedAt) - 1));
  if (first === last) return day(first, true);
  const range = span(first, last);
  return first.slice(0, 7) === last.slice(0, 7) ? weekday.format(Date.parse(first)) + ", " + range : range;
}

const weekday = new Intl.DateTimeFormat("ru-RU", { weekday: "short", timeZone: "UTC" });
export function salesColumn(column: Omit<SalesColumn, "label" | "sub">): SalesColumn {
  const { from, to, today } = column;
  const single = from === to;
  return {
    ...column,
    label: single ? weekday.format(Date.parse(from)) : span(from, to),
    sub: single ? (today ? "сегодня" : day(from)) : today ? "по сегодня" : lengthOf(column) + " дн.",
  };
}

export function columnsFor(r: DayRange, today: string) {
  const size = lengthOf(r) <= 8 ? 1 : 7;
  const columns: SalesColumn[] = [];
  for (let to = r.to; to >= r.from; to = addDays(to, -size)) {
    const start = addDays(to, 1 - size);
    const from = start < r.from ? r.from : start;
    columns.unshift(salesColumn({ from, to, today: to === today }));
  }
  return columns;
}
