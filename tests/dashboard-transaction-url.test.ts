import { describe, expect, it } from "vitest";

import { inclusiveTransactionWindow, matchesTransactionScope, parseTransactionUrl } from "../apps/dashboard/src/lib/transactionNavigation.ts";

// The one piece of «Операции» a sum depends on (design/screens/home-money.md §12.2):
// the list must add up to the number that was clicked on Главная.
const NOW = new Date("2026-11-04T10:00:00Z");
const query = (search: string, ctx: Partial<Parameters<typeof parseTransactionUrl>[1]> = {}) =>
  parseTransactionUrl(new URLSearchParams(search), { pageLabel: null, platform: "fansly", period: "7d", now: NOW, ...ctx });

describe("parseTransactionUrl", () => {
  it("turns the period into the platform's window, as the server counts it", () => {
    const fansly = query("", { pageLabel: "mia-1" });
    const onlyfans = query("", { pageLabel: "mia-of", platform: "onlyfans" });
    // 7 Moscow days: 29 Oct 00:00 MSK to 5 Nov 00:00 MSK.
    expect(fansly.success && fansly.data).toMatchObject({ pageLabel: "mia-1", from: "2026-10-28T21:00:00.000Z", to: "2026-11-04T21:00:00.000Z", reportableOnly: true, limit: 50 });
    // OnlyFans counts the same days.
    expect(onlyfans.success && onlyfans.data).toMatchObject({ from: "2026-10-28T21:00:00.000Z", to: "2026-11-04T21:00:00.000Z" });
  });

  it("keeps the exact window of a clicked sum over the period", () => {
    const parsed = query("from=2026-10-20T00:00:00.000Z&to=2026-10-27T00:00:00.000Z&type=tip", { period: "30d" });
    expect(parsed.success && parsed.data).toMatchObject({ from: "2026-10-20T00:00:00.000Z", to: "2026-10-27T00:00:00.000Z", type: "tip" });
  });

  it("asks for the whole history for all time", () => {
    const parsed = query("", { period: "all" });
    expect(parsed.success && parsed.data.from).toBeUndefined();
    expect(parsed.success && parsed.data.to).toBeUndefined();
  });

  it("counts only reportable operations unless the address says otherwise", () => {
    expect(query("").success && query("").data?.reportableOnly).toBe(true);
    const all = query("reportableOnly=false");
    expect(all.success && all.data.reportableOnly).toBe(false);
  });

  it("refuses a link with half a window", () => {
    expect(query("from=2026-10-20T00:00:00.000Z").success).toBe(false);
  });

  it("never sends the page filter's reserved value", () => {
    const parsed = query("page=all", { pageLabel: null });
    expect(parsed.success && parsed.data.pageLabel).toBeUndefined();
  });
});

describe("inclusiveTransactionWindow", () => {
  it("keeps a single Moscow day and carries the last day across month boundaries", () => {
    expect(inclusiveTransactionWindow("2026-12-31", "2026-12-31")).toEqual({
      from: "2026-12-30T21:00:00.000Z",
      to: "2026-12-31T21:00:00.000Z",
    });
    const dates = inclusiveTransactionWindow("2024-02-28", "2024-02-29");
    expect(query(new URLSearchParams(dates).toString(), { platform: "onlyfans" })).toMatchObject({
      success: true,
      data: { from: "2024-02-27T21:00:00.000Z", to: "2024-02-29T21:00:00.000Z" },
    });
  });
});

describe("matchesTransactionScope", () => {
  // The screen prints a sum and rows only for an answer that passes this: never another period's or filter's money.
  const asked = query("type=tip", { pageLabel: "mia-1" }).data!;
  const scope = { pageLabel: "mia-1", from: asked.from!, to: asked.to!, type: "tip" as const, state: null, reportableOnly: true };
  const answer = (changed: Partial<typeof scope> = {}): Parameters<typeof matchesTransactionScope>[0] => ({
    items: [], total: 0, limit: 50, offset: 0,
    scope: { ...scope, ...changed },
    summary: { netAmountMills: 0, currency: "USD", readAt: NOW.toISOString() },
  });

  it("takes the answer of exactly the asked page, window and filters", () => {
    expect(matchesTransactionScope(answer(), asked)).toBe(true);
  });

  it("refuses another page, window or filter, and an old server that does not say what it counted", () => {
    expect(matchesTransactionScope(answer({ pageLabel: "mia-2" }), asked)).toBe(false);
    expect(matchesTransactionScope(answer({ from: "2026-10-05T21:00:00.000Z" }), asked)).toBe(false);
    expect(matchesTransactionScope(answer({ reportableOnly: false }), asked)).toBe(false);
    expect(matchesTransactionScope({ ...answer(), scope: undefined }, asked)).toBe(false);
  });
});
