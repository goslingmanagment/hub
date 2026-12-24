import type { EarlyFrame } from "../screens/report/transport.js";

/** The last reload for a lost chunk, a time alone (`Date.now()`). */
export const LOST_CHUNK_KEY = "workboard:lost-chunk-reload";
/** A chunk lost again this soon after the reload is not a deploy's: no second reload, the screen says it failed. */
export const LOST_CHUNK_QUIET_MS = 60_000;

/** The part of `window` used here (a fake one in tests). */
export interface LostChunkWindow {
  addEventListener(type: "vite:preloadError", listener: (event?: { payload?: unknown }) => void): void;
  location: Pick<Location, "pathname" | "search" | "reload">;
  history: Pick<History, "replaceState" | "state">;
  sessionStorage: Pick<Storage, "getItem" | "setItem">;
  __wbFrame?: EarlyFrame;
}

/** The failures of loads nobody waits for: Vite says a lost chunk to the whole window, whoever asked for it. */
const nobodys = new WeakSet<object>();
let ahead = 0;

/** Code fetched before it is needed (screenCode.ts): null when it did not come, and the page is not reloaded for it. */
export async function loadAhead<T>(load: () => Promise<T>): Promise<T | null> {
  ahead += 1;
  try {
    return await load();
  } catch (error) {
    if (typeof error === "object" && error !== null) nobodys.add(error);
    return null;
  } finally {
    ahead -= 1;
  }
}

/** The extension offers its port to the reloaded frame with the same key: the frame needs it in its address again. */
export function keepFrameKey(win: Pick<LostChunkWindow, "history" | "__wbFrame"> & { location: Pick<Location, "pathname" | "search"> }): void {
  const hash = win.__wbFrame?.hash;
  if (hash !== undefined) win.history.replaceState(win.history.state, "", `${win.location.pathname}${win.location.search}#${hash}`);
}

/**
 * A chunk of a screen that did not load (`vite:preloadError`: the tab is of a build long replaced): the page is loaded
 * again once, with the build that is there now. With the storage blocked there is no way to know it was tried: no
 * reload, so never a loop.
 */
export function reloadOnLostChunk(win: LostChunkWindow): void {
  const reload = () => {
    try {
      if (Date.now() - Number(win.sessionStorage.getItem(LOST_CHUNK_KEY) ?? 0) < LOST_CHUNK_QUIET_MS) return;
      win.sessionStorage.setItem(LOST_CHUNK_KEY, String(Date.now()));
    } catch {
      return;
    }
    keepFrameKey(win);
    win.location.reload();
  };
  win.addEventListener("vite:preloadError", (event) => {
    if (ahead === 0) return reload();
    // The very error reaches whoever asked right after this event: by the next task `loadAhead` has taken its own.
    const lost = event?.payload;
    setTimeout(() => {
      if (typeof lost !== "object" || lost === null || !nobodys.has(lost)) reload();
    });
  });
}
