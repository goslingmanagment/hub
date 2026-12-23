import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FanPulseList, FanPulsePages } from "@agency_hub_core/contracts";
import { QueryClient, QueryClientProvider, type QueryFunction } from "../apps/workboard/node_modules/@tanstack/react-query/build/modern/index.js";
import { askWhileCounting, COUNTING, directoryFigures, figuresOf } from "../apps/workboard/src/screens/fans/pulse/figures.ts";

// The directory of «Реактивация»: its pages open before Hub has counted them, its figures come by asking the directory
// again, and one page opened by its address makes Hub count nobody.

const hub = vi.hoisted(() => ({ asked: [] as string[], answer: { pages: [] } as unknown }));
vi.mock("../apps/workboard/src/shared/hub.ts", async () => {
  const { createKernelClient } = await import("../packages/contracts/src/sdk-runtime.ts");
  const { kernelOperations } = await import("../packages/sdk/src/index.ts");
  return { kernel: createKernelClient(kernelOperations, {
    baseUrl: "",
    fetch: async (input) => {
      hub.asked.push(String(input));
      return new Response(JSON.stringify(hub.answer), { headers: { "content-type": "application/json" } });
    },
  }) };
});

interface Directory extends FanPulsePages { counting: boolean }
interface Read<T> { queryKey: readonly unknown[]; queryFn: QueryFunction<T> }
// By a name the compiler does not follow: this module's own types are Workboard's project's (`@/…`), not the tests'.
const reactivation: string = new URL("../apps/workboard/src/shared/reactivation.ts", import.meta.url).pathname;
const { directoryOf, pulseDirectoryQuery, pulsePagesQuery, usePulseScreenPages } = await import(reactivation) as {
  directoryOf(answer: FanPulsePages, before?: Directory): Directory;
  pulseDirectoryQuery(user: number): Read<Directory>;
  pulsePagesQuery(user: number): Read<FanPulsePages>;
  usePulseScreenPages(user: number, enabled: boolean, params: URLSearchParams): { pages: { data: FanPulsePages | undefined } };
};

const page = (pageLabel: string) => ({ pageLabel, model: "Mia", account: pageLabel, platform: "fansly" as const });
const standing = {
  asOf: "2026-12-23T00:00:00.000Z", total: 9, loaded: 9, legacy: 0, service: 0, awards: 0, zero: 0, legacyTotal: 0, tiers: [], fans: 9, chats: 8, visibleChats: 8,
};
const counted = (pageLabel: string, shift: number): FanPulsePages["pages"][number] => ({ ...page(pageLabel), counts: { shift, all: 9 }, standing });

let client: QueryClient;
beforeEach(() => {
  hub.asked = [];
  hub.answer = { pages: [] };
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  client.clear();
  vi.useRealTimers();
});

/** The screen's pages at an address, as it is first drawn. */
function drawnAt(search: string) {
  let read!: ReturnType<typeof usePulseScreenPages>;
  const Screen = () => {
    read = usePulseScreenPages(7, true, new URLSearchParams(search));
    return null;
  };
  renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Screen)));
  return read;
}

/** What it asks Hub for there: every read of it that is on, sent as the SDK sends it. */
async function askedAt(search: string): Promise<string[]> {
  drawnAt(search);
  hub.asked = [];
  for (const query of client.getQueryCache().getAll()) {
    if ((query.options as { enabled?: boolean }).enabled) await query.fetch(query.options);
  }
  return hub.asked.sort();
}

describe("the pages of «Реактивация»", () => {
  it("are asked for without a count for a page opened by its address and for «Источники», with figures for the directory", async () => {
    for (const search of ["pulsePage=mia-1", "pulsePage=mia-1&queue=risk&member=5&chat=1", "mode=sources", "source=4"]) {
      client.clear();
      expect([search, await askedAt(search)]).toEqual([search, ["/api/v1/fan-pulse?counts=0"]]);
    }
    client.clear();
    expect(await askedAt("")).toEqual(["/api/v1/fan-pulse", "/api/v1/fan-pulse?counts=0"]);
    expect(await askedAt("pulseModel=Mia")).toEqual(["/api/v1/fan-pulse"]);
  });

  it("are here from the first answer that comes, and stay when a page is opened and left", () => {
    const labels = (search: string) => drawnAt(search).pages.data?.pages.map((one) => one.pageLabel);
    expect(labels("")).toBeUndefined();
    // Hub is still counting (no memory): the quick list is on screen meanwhile.
    client.setQueryData(pulsePagesQuery(7).queryKey, { pages: [page("mia-1"), page("mia-2")] });
    expect(labels("")).toEqual(["mia-1", "mia-2"]);
    client.clear();
    client.setQueryData(pulseDirectoryQuery(7).queryKey, directoryOf({ pages: [counted("mia-1", 4), page("mia-2")] }));
    for (const search of ["", "pulsePage=mia-1"]) expect(labels(search)).toEqual(["mia-1", "mia-2"]);
  });
});

describe("the figures of the directory", () => {
  it("stay while Hub counts them again, and are asked of the directory alone until every page has its own", async () => {
    const read = async (pages: FanPulsePages["pages"]) => {
      hub.answer = { pages };
      const directory = await client.fetchQuery({ ...pulseDirectoryQuery(7), staleTime: 0 });
      return [directory.counting, directory.pages.map((one) => directoryFigures(one)?.counts.shift)];
    };
    expect(await read([page("mia-1"), page("mia-2")])).toEqual([true, [undefined, undefined]]);
    expect(await read([counted("mia-1", 4), page("mia-2")])).toEqual([true, [4, undefined]]);
    // The first page's figures were dropped meanwhile, the second's have come.
    expect(await read([page("mia-1"), counted("mia-2", 1)])).toEqual([true, [4, 1]]);
    expect(await read([counted("mia-1", 5), counted("mia-2", 1)])).toEqual([false, [5, 1]]);
    // A page no longer the viewer's goes with its figures.
    expect(await read([page("mia-2")])).toEqual([true, [1]]);
    expect(new Set(hub.asked)).toEqual(new Set(["/api/v1/fan-pulse"]));
  });

  it("are asked for every second and a half, twenty seconds at the most, and not once more when stopped", () => {
    vi.useFakeTimers();
    const [ask, late] = [vi.fn(), vi.fn()];
    askWhileCounting(ask, late);
    vi.advanceTimersByTime(COUNTING.everyMs - 1);
    expect(ask).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect([ask.mock.calls.length, late.mock.calls.length]).toEqual([13, 1]);

    const stop = askWhileCounting(ask, late);
    vi.advanceTimersByTime(COUNTING.everyMs);
    stop();
    vi.advanceTimersByTime(60_000);
    expect([ask.mock.calls.length, late.mock.calls.length]).toEqual([14, 1]);
  });

  it("hold no fan of the list they were taken from", () => {
    const list = { ...standing, page: page("mia-1"), counts: { all: 9 }, rows: [{ member: 1 }], calibration: { from: "x" } } as unknown as FanPulseList;
    expect(figuresOf(list)).toEqual({ ...standing, counts: { all: 9 } });
  });
});
