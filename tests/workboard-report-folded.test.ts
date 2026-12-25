import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The extension keeps the report's frame loaded while folded, and the browser calls it visible: the board's timers stop
// with the frame's own watcher (shared/frame/frame.tsx `watchFrameSeen`) and go on when it is shown.

/** The browser as the frame's code meets it, there before TanStack loads: without a window it runs no timer at all. */
const page = vi.hoisted(() => {
  const window = Object.assign(new EventTarget(), { innerWidth: 400, innerHeight: 700, location: { pathname: "/workboard/frame/report" } });
  const seen = { tell: (_onScreen: boolean) => {} };
  Object.assign(globalThis, {
    window,
    document: Object.assign(new EventTarget(), { visibilityState: "visible", documentElement: {} }),
    IntersectionObserver: class {
      constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) { seen.tell = (isIntersecting) => callback([{ isIntersecting }]); }
      observe() {}
      disconnect() {}
    },
  });
  return { window, seen };
});
// Workboard's client, which the frame's module can point at the extension's port: not used here.
vi.mock("../apps/workboard/src/shared/hub.ts", () => ({ setFrameClient: () => {} }));

import { quietWhileFolded } from "../apps/workboard/src/shared/frame/live.ts";
import { focusManager, QueryClient, QueryObserver } from "../apps/workboard/node_modules/@tanstack/react-query/build/modern/index.js";

interface Place { seen: () => boolean; shown: () => void; stop: () => void }
// By a path the root typecheck does not follow: the module is Workboard's, checked with it.
const FRAME = "../apps/workboard/src/shared/frame/frame.tsx";
const { watchFrameSeen } = await import(FRAME) as { watchFrameSeen: (onChange?: (seen: boolean) => void) => Place };
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let place: Place;
let client: QueryClient;
beforeEach(() => {
  vi.useFakeTimers();
  page.window.innerWidth = 400;
  client = new QueryClient();
  place = quietWhileFolded(watchFrameSeen);
});
afterEach(() => {
  place.stop();
  client.clear();
  vi.useRealTimers();
});

it("folded, the board's timer stops and a read asked for is not cut; shown, the timer goes on", async () => {
  const read = vi.fn(async () => "board");
  const stop = new QueryObserver(client, { queryKey: ["report", 7], queryFn: read, refetchInterval: 1_000 }).subscribe(() => {});
  await tick(2_000);
  expect(read).toHaveBeenCalledTimes(3);
  page.seen.tell(false);
  await tick(60_000);
  expect(read).toHaveBeenCalledTimes(3);
  await client.refetchQueries({ queryKey: ["report", 7] });
  expect(read).toHaveBeenCalledTimes(4);
  place.shown();
  await tick(1_000);
  expect(read).toHaveBeenCalledTimes(5);
  stop();
});

it("a fold without an event (Firefox gives the frame no size) is noticed, and a frame that goes leaves the timers as they were", async () => {
  page.window.innerWidth = 0;
  await tick(5_000);
  expect([place.seen(), focusManager.isFocused()]).toEqual([false, false]);
  place.stop();
  expect(focusManager.isFocused()).toBe(true);
});
