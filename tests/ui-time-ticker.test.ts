import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { halfMinuteNow, subscribeHalfMinute } from "../packages/ui/src/components/ticker.ts";
import { TimeMsk } from "../packages/ui/src/components/TimeMsk.tsx";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-20T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());

it("tells every row by one timer, and has none once the last row is gone", () => {
  const rows = Array.from({ length: 200 }, () => vi.fn());
  const leave = rows.map((row) => subscribeHalfMinute(row));
  expect(vi.getTimerCount()).toBe(1);

  vi.advanceTimersByTime(30_000);
  expect(rows.every((row) => row.mock.calls.length === 1)).toBe(true);
  expect(halfMinuteNow()).toBe(Date.parse("2026-12-20T12:00:30Z"));
  // Between the ticks the reading stands: rows drawn at different moments agree.
  vi.advanceTimersByTime(20_000);
  expect(halfMinuteNow()).toBe(Date.parse("2026-12-20T12:00:30Z"));

  leave.slice(1).forEach((stop) => stop());
  expect(vi.getTimerCount()).toBe(1);
  leave[0]!();
  leave[0]!();
  expect(vi.getTimerCount()).toBe(0);

  const again = subscribeHalfMinute(() => undefined);
  expect(vi.getTimerCount()).toBe(1);
  again();
});

it("reads the time anew when nobody listened for long: a first draw is never hours late", () => {
  halfMinuteNow();
  vi.setSystemTime(new Date("2026-12-20T15:00:00Z"));
  expect(renderToStaticMarkup(createElement(TimeMsk, { at: "2026-12-20T14:55:00Z", show: "ago" }))).toContain("5 мин назад");
  expect(renderToStaticMarkup(createElement(TimeMsk, { at: "2026-12-20T14:55:00Z", show: "time" }))).toContain("17:55");
});
