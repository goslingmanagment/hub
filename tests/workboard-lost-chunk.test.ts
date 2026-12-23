import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { LOST_CHUNK_QUIET_MS, loadAhead, reloadOnLostChunk, type LostChunkWindow } from "../apps/workboard/src/app/lostChunk.ts";

// A tab of a build long replaced loads itself again, once: a chunk that is really gone must not reload the page forever.

const stored = new Map<string, string>();
function page(early?: { hash: string }) {
  let lost: (event?: { payload?: unknown }) => void = () => {};
  const reload = vi.fn();
  const replaceState = vi.fn();
  const win = {
    addEventListener: (_type: string, listener: typeof lost) => {
      lost = listener;
    },
    location: { pathname: "/workboard/frame/report", search: "?shift=7", reload },
    history: { state: null, replaceState },
    sessionStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) },
    ...(early ? { __wbFrame: early } : {}),
  } as unknown as LostChunkWindow;
  reloadOnLostChunk(win);
  /** As Vite's own loader: the window is told, then whoever asked gets the very same error. */
  const load = async (error: Error): Promise<never> => {
    await Promise.resolve();
    lost({ payload: error });
    throw error;
  };
  return { win, reload, replaceState, lose: () => lost(), load };
}

beforeEach(() => {
  stored.clear();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

it("reloads once, not again while the reloaded page loses it too, and again for a later deploy", () => {
  const first = page();
  first.lose();
  first.lose();
  expect(first.reload).toHaveBeenCalledTimes(1);
  const second = page();
  second.lose();
  expect(second.reload).not.toHaveBeenCalled();
  vi.advanceTimersByTime(LOST_CHUNK_QUIET_MS + 1);
  second.lose();
  expect(second.reload).toHaveBeenCalledTimes(1);
});

it("never reloads when the storage cannot say it was tried", () => {
  const { win, reload, lose } = page();
  win.sessionStorage.setItem = () => {
    throw new Error("blocked");
  };
  lose();
  expect(reload).not.toHaveBeenCalled();
});

it("gives a frame its key back before the reload: the extension offers the port with the same one", () => {
  const { reload, replaceState, lose } = page({ hash: "k=abc&v=2" });
  lose();
  expect(replaceState).toHaveBeenCalledWith(null, "", "/workboard/frame/report?shift=7#k=abc&v=2");
  expect(replaceState.mock.invocationCallOrder[0]).toBeLessThan(reload.mock.invocationCallOrder[0]!);
});

it("does not reload for code fetched ahead, and still does for a screen lost beside it", async () => {
  const { reload, load } = page();
  expect(await loadAhead(() => load(new Error("ahead")))).toBeNull();
  vi.runAllTimers();
  expect(reload).not.toHaveBeenCalled();

  const [ahead, opened] = await Promise.allSettled([loadAhead(async () => { await load(new Error("ahead")); }), load(new Error("opened"))]);
  expect([ahead.status, opened.status]).toEqual(["fulfilled", "rejected"]);
  vi.runAllTimers();
  expect(reload).toHaveBeenCalledTimes(1);
  expect(await loadAhead(async () => "here")).toBe("here");
});
