import { useSyncExternalStore } from "react";
import { useScreenShown } from "./screenRoot.js";

/**
 * The page's one half-minute clock. Every relative time on a screen («5 мин назад») reads the same `now` and is drawn
 * anew by the same timer, however many rows there are; with nobody to tell, no timer runs.
 */

const TICK_MS = 30_000;

let now = Date.now();
let timer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

function tick() {
  now = Date.now();
  for (const listener of [...listeners]) listener();
}

export function subscribeHalfMinute(listener: () => void): () => void {
  listeners.add(listener);
  timer ??= setInterval(tick, TICK_MS);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0 || timer === null) return;
    clearInterval(timer);
    timer = null;
  };
}

/** The clock's reading. While it stands (nobody listens) an old reading is taken anew, so a first draw is never late. */
export function halfMinuteNow(): number {
  if (timer === null && Math.abs(Date.now() - now) >= TICK_MS) now = Date.now();
  return now;
}

const nothing = () => () => undefined;

/** `now`, refreshed every half minute; `enabled: false` neither listens nor is drawn anew. */
export function useHalfMinute(enabled: boolean): number {
  const shown = useScreenShown();
  return useSyncExternalStore(enabled && shown ? subscribeHalfMinute : nothing, enabled ? halfMinuteNow : zero, enabled ? halfMinuteNow : zero);
}

function zero(): number {
  return 0;
}
