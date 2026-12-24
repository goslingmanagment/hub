import { afterEach, describe, expect, it, vi } from "vitest";
import { KernelApiError } from "@agency_hub_core/ui/hubClient";
import { queryClient } from "../apps/dashboard/src/lib/queryClient.ts";

vi.mock("../apps/dashboard/src/lib/hubEdition.ts", () => ({ isHubBeta: true }));

const gateway = new KernelApiError("Bad Gateway", "server", 502, null, null);
const queryKey = ["overviewRevenue", "7d"];

afterEach(() => {
  queryClient.clear();
  vi.useRealTimers();
});

describe("beta revenue during API replacement", () => {
  it("recovers a cold report after a seven-second outage and shares the read", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const queryFn = vi.fn(async () => {
      if (Date.now() - start < 7_000) throw gateway;
      return { pages: [] };
    });
    const first = queryClient.fetchQuery({ queryKey, queryFn });
    const second = queryClient.fetchQuery({ queryKey, queryFn });
    const result = expect(Promise.all([first, second])).resolves.toEqual([{ pages: [] }, { pages: [] }]);
    await vi.advanceTimersByTimeAsync(10_000);
    await result;
    expect(queryFn).toHaveBeenCalledTimes(4);
  });

  it("stops a failed daily series and keeps the original error for manual retry", async () => {
    vi.useFakeTimers();
    const queryFn = vi.fn().mockRejectedValue(gateway);
    const chart = { queryKey: ["revenueChart", "agency", "7d"], queryFn };
    const request = queryClient.fetchQuery(chart);
    const result = expect(request).rejects.toBe(gateway);
    await vi.advanceTimersByTimeAsync(20_000);
    await result;
    expect(queryFn).toHaveBeenCalledTimes(4);
    queryFn.mockResolvedValueOnce({ series: [] });
    await expect(queryClient.fetchQuery(chart)).resolves.toEqual({ series: [] });
  });

  it("cancels the pending retry when the session is cleared", async () => {
    vi.useFakeTimers();
    const queryFn = vi.fn().mockRejectedValue(gateway);
    const result = expect(queryClient.fetchQuery({ queryKey, queryFn })).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(500);
    queryClient.clear();
    await vi.advanceTimersByTimeAsync(20_000);
    await result;
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryState(queryKey)).toBeUndefined();
  });

  it("stops immediately on a session error, including one after a gateway failure", async () => {
    vi.useFakeTimers();
    const denied = new KernelApiError("Forbidden", "auth", 403, null, null);
    const queryFn = vi.fn().mockRejectedValueOnce(gateway).mockRejectedValue(denied);
    const result = expect(queryClient.fetchQuery({ queryKey, queryFn })).rejects.toBe(denied);
    await vi.advanceTimersByTimeAsync(20_000);
    await result;
    expect(queryFn).toHaveBeenCalledTimes(2);
  });
});
