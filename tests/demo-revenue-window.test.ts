import { describe, expect, it } from "vitest";
import { toBusinessDate } from "@agency_hub_core/shared";
import { isDemoReply, type DemoReply, type DemoRequest } from "../packages/demo/core.ts";
import { revenueHandlers } from "../packages/demo/fixtures/money-revenue.ts";
import { pageHandlers } from "../packages/demo/fixtures/page.ts";
import { adminOfapiCreditsDaily, adminOfapiCreditsLedger } from "../packages/demo/fixtures/costs-attention-ofapi.ts";
import { DEMO_OFAPI_OFF_AT } from "../packages/demo/world.ts";

function success<T>(answer: T | DemoReply): T {
  if (isDemoReply(answer)) throw new Error(`Fixture failed with ${answer.status}`);
  return answer;
}

describe("demo revenue windows", () => {
  it.each(["2026-12-23T20:50:00Z", "2026-12-23T21:10:00Z"])("keeps charts, totals and operations together at %s", (at) => {
    const now = new Date(at);
    for (const [period, length] of [["today", 1], ["7d", 7], ["30d", 30]] as const) {
      const request: DemoRequest = { now, role: "owner", query: { period }, params: {}, body: null };
      const overview = success(revenueHandlers.overviewRevenue!(request));
      expect(Date.parse(overview.to!) - Date.parse(overview.from!)).toBe(length * 86_400_000);
      for (const win of overview.platformWindows) {
        expect([win.from, win.to]).toEqual([overview.from, overview.to]);
      }
      for (const window of [overview, overview.comparison!]) {
        const scope = { from: window.from!, to: window.to!, reportableOnly: "true" };
        const operations = success(revenueHandlers.crossPageTransactions!({ ...request, query: scope }));
        expect(operations.summary?.netAmountMills).toBe(window.netEarningsMills);
      }
      expect(overview.comparison?.sources?.length).toBeGreaterThan(0);
      for (const source of overview.comparison!.sources ?? []) {
        const scope = { type: source.canonicalType, reportableOnly: "true" };
        const current = success(revenueHandlers.crossPageTransactions!({
          ...request, query: { ...scope, from: overview.from!, to: overview.to! },
        }));
        const previous = success(revenueHandlers.crossPageTransactions!({
          ...request, query: { ...scope, from: overview.comparison!.from, to: overview.comparison!.to },
        }));
        expect(current.summary?.netAmountMills).toBe(source.currentNetMills);
        expect(previous.summary?.netAmountMills).toBe(source.previousNetMills);
      }
      const daily = success(revenueHandlers.overviewRevenueDaily!(request));
      expect(daily.series.every((day) => day.businessDate >= toBusinessDate(new Date(overview.from!)) && day.businessDate <= toBusinessDate(now))).toBe(true);
      expect(daily.series.reduce((sum, item) => sum + item.netAmountMills, 0)).toBe(overview.netEarningsMills);
      for (const { pageLabel, netEarningsMills } of overview.pages) {
        const page = success(pageHandlers.pageRevenue!({ ...request, params: { pageLabel } }));
        const list = success(revenueHandlers.crossPageTransactions!({
          ...request, query: { pageLabel, from: overview.from!, to: overview.to!, reportableOnly: "true" },
        }));
        expect(page.netEarningsMills).toBe(netEarningsMills);
        expect(list.summary?.netAmountMills).toBe(netEarningsMills);
      }
    }
  });

  it("stops provider readings and credits when the demo account is disconnected", () => {
    const now = new Date(DEMO_OFAPI_OFF_AT + 50 * 86_400_000);
    const request: DemoRequest = { now, role: "owner", query: { days: "90" }, params: {}, body: null };
    const history = adminOfapiCreditsDaily(request);
    const ledger = success(adminOfapiCreditsLedger(request));
    expect(ledger.rows.length).toBeGreaterThan(0);
    expect(history.balance.at(-1)?.at).toBe(new Date(DEMO_OFAPI_OFF_AT).toISOString());
    expect(history.refills.every(({ at }) => Date.parse(at) <= DEMO_OFAPI_OFF_AT)).toBe(true);
    expect(ledger.rows.every(({ occurredAt }) => Date.parse(occurredAt) <= DEMO_OFAPI_OFF_AT)).toBe(true);
  });
});
