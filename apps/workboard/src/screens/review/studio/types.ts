import type { ShiftTotals } from "../contract.js";
export type Range = [number, number] | null;
export type ShiftSale = {
  ref: string;
  chatKey: string | null;
  at: string;
  netMills: number;
  grossShare?: number;
  pageLabel: string;
  kind: string;
};
export type Shift = {
  id: number;
  personName: string;
  reportDate: string;
  startedAt: string;
  endedAt: string;
  ongoing: boolean;
  workedMinutes: number;
  salesNetMills: number;
  pages: string[];
  sales: ShiftSale[];
};
export type Minute = [
  pace: number,
  median: number | null,
  replies: number,
  queue: number,
  pending: number,
  overdue: number,
  sent: number,
  greetings: number,
  received: number,
  activity: number,
  tails: number,
  inherited: number,
  tailQueue: number,
  hiPace: number,
];
export type Pulse = {
  id: number;
  asOf: string;
  start: number;
  end: number;
  ongoing: boolean;
  workedMinutes: number;
  salesNetMills: number;
  pauses: { from: number; to: number }[];
  pages: { pageLabel: string; messages: number; worked: boolean }[];
  points: Minute[];
  /** Derived locally from this shift’s transcript, never from a median of medians. */
  exact: number[][];
  pageSummaries?: { pageLabel: string; sent: number; hi: number; replies: number; median: number | null }[];
  silences: { from: number; to: number; minutes: number; pauseMinutes: number }[];
  unarchived: number;
  deleted: number;
  totals: ShiftTotals;
};
export type Tab = "pulse" | "chats" | "sales" | "report" | "quality";
