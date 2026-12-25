import { useSyncExternalStore } from "react";
import { frameDocument } from "@/app/document";

/**
 * The timers of the extension's frames of version 2, which have no rows and ask Hub. In the one frame of every screen the
 * rows' stream says what changed, and they are a safety net; a page of the site has none. All of it goes with the last
 * ChatGoose on version 2.
 */

const SAFETY_MS = 5 * 60_000;
let told = false;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const isTold = () => told;

/** Something says what changed: the timers are a safety net. */
export function setFrameTold(next: boolean): void {
  if (told === next) return;
  told = next;
  for (const listener of [...listeners]) listener();
}

/** `refetchInterval` of a frame's read. */
export function useFramePoll(ms: number): number | false {
  const safe = useSyncExternalStore(subscribe, isTold, isTold);
  if (!frameDocument) return false;
  return safe ? Math.max(SAFETY_MS, ms) : ms;
}
