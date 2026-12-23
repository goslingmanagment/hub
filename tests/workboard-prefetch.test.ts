import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "../apps/workboard/node_modules/@tanstack/react-query/build/modern/index.js";
import { createPrefetcher, type PrefetchTarget } from "../apps/workboard/src/shared/prefetch.ts";

// Reading a screen under the pointer: a pass asks nothing, two requests at most, a link left is a request aborted.

interface Asked { signal: AbortSignal; answer: (data: unknown) => void }

function reads() {
  const asked = new Map<string, Asked>();
  const target = (name: string): PrefetchTarget => ({
    queryKey: ["review", name],
    query: () => ({
      queryKey: ["review", name],
      queryFn: ({ signal }: { signal: AbortSignal }) => new Promise((resolve, reject) => {
        asked.set(name, { signal, answer: resolve });
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    }),
  });
  return { asked, target };
}

/** The timers and every promise they start. */
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("the prefetch under the pointer", () => {
  let client: QueryClient;
  beforeEach(() => {
    vi.useFakeTimers();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });
  afterEach(() => {
    client.clear();
    vi.useRealTimers();
  });

  it("waits 60 ms by default and respects a longer rest on costly links", async () => {
    const { asked, target } = reads();
    const prefetcher = createPrefetcher(client);
    prefetcher.start(target("a"));
    await pass(59);
    expect(asked.size).toBe(0);
    await pass(1);
    expect([...asked.keys()]).toEqual(["a"]);

    prefetcher.start({ ...target("b"), delayMs: 250 });
    await pass(200);
    prefetcher.stop(target("b"));
    prefetcher.start({ ...target("c"), delayMs: 250 });
    await pass(249);
    expect([...asked.keys()]).toEqual(["a"]);
    await pass(1);
    expect([...asked.keys()]).toEqual(["a", "c"]);
    expect(asked.has("b")).toBe(false);
  });

  it("has two requests on their way at most; the third waits for a free place while the pointer is there", async () => {
    const { asked, target } = reads();
    const prefetcher = createPrefetcher(client);
    for (const name of ["a", "b", "c", "d"]) prefetcher.start(target(name));
    await pass(500);
    expect([...asked.keys()]).toEqual(["a", "b"]);

    // «c» is left while it waits: the free place goes to «d».
    prefetcher.stop(target("c"));
    asked.get("a")!.answer({ ok: true });
    await pass(0);
    expect([...asked.keys()]).toEqual(["a", "b", "d"]);
    expect(client.getQueryData(["review", "a"])).toEqual({ ok: true });
  });

  it("aborts the request of a link left, frees its place and asks again on the next visit", async () => {
    const { asked, target } = reads();
    const prefetcher = createPrefetcher(client, { max: 1 });
    prefetcher.start(target("a"));
    prefetcher.start(target("b"));
    await pass(60);
    const first = asked.get("a")!;
    prefetcher.stop(target("a"));
    await pass(0);
    expect(first.signal.aborted).toBe(true);
    expect([...asked.keys()]).toEqual(["a", "b"]);

    asked.get("b")!.answer(1);
    prefetcher.start(target("a"));
    await pass(60);
    expect(asked.get("a")).not.toBe(first);
    expect(asked.get("a")!.signal.aborted).toBe(false);
  });

  it("does not abort what is followed, nor what a screen reads", async () => {
    const { asked, target } = reads();
    const prefetcher = createPrefetcher(client);
    prefetcher.start(target("followed"));
    prefetcher.start(target("read"));
    await pass(60);
    prefetcher.commit(target("followed"));
    prefetcher.stop(target("followed"));
    const leave = new QueryObserver(client, await target("read").query() as never).subscribe(() => undefined);
    prefetcher.stop(target("read"));
    await pass(0);
    expect(asked.get("followed")!.signal.aborted).toBe(false);
    expect(asked.get("read")!.signal.aborted).toBe(false);
    leave();
  });

  it("asks nothing when the link is followed before the wait is over: the screen asks itself", async () => {
    const { asked, target } = reads();
    const prefetcher = createPrefetcher(client);
    prefetcher.start(target("a"));
    await pass(30);
    prefetcher.commit(target("a"));
    await pass(1000);
    expect(asked.size).toBe(0);
  });

  it("does not hold the place of a screen whose code did not load or has nothing to read", async () => {
    const { asked, target } = reads();
    const prefetcher = createPrefetcher(client, { max: 1 });
    prefetcher.start({ queryKey: ["broken"], query: () => Promise.reject(new Error("chunk")) });
    prefetcher.start({ queryKey: ["empty"], query: () => null });
    prefetcher.start(target("a"));
    await pass(60);
    expect([...asked.keys()]).toEqual(["a"]);
  });
});
