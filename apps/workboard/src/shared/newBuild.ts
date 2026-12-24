import { useEffect, useRef } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { toast } from "@agency_hub_core/ui";
import { queryClient } from "./hub.js";

/**
 * Hub was deployed while the tab was open. A build that reads the same rows is no reason to load the page anew: the files of
 * this one stay for a week, and the next opening brings the new. One that reads others is loaded when another screen is
 * opened, never under the person's hands: what they typed stays, and they are told.
 */

/** Hub keeps the files of a replaced build for a week. */
const FILES_LAST_MS = 6 * 24 * 60 * 60_000;
const loadedAt = Date.now();

let newBuild: string | null = null;
/** Hub's rows are of this build now, and this page does not read them. */
export const setNewBuild = (build: string): void => { newBuild = build; };

/** No window is open, and nothing is typed. */
export function nothingTyped(): boolean {
  if (document.querySelector('[role="dialog"]') !== null) return false;
  const fields = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('textarea, input[type="text"], input[type="number"], input:not([type])');
  return [...fields].every((field) => field.value.trim() === "");
}

/** Nothing a reload would take away, a write on its way included. */
export const nothingUnsaved = (client: QueryClient): boolean => client.isMutating() === 0 && nothingTyped();

/** The part of `window` used here (a fake one in tests). */
export interface BuildWindow {
  history: Pick<History, "state" | "replaceState">;
  location: Pick<Location, "reload">;
}

/**
 * Loads the page anew for `build`, once per place in the history: the build is written there first, so a reload that did
 * not bring it (a cache on the way) is not tried again. Returns whether it reloads.
 */
export function reloadForBuild(win: BuildWindow, build: string): boolean {
  const kept = win.history.state as { wbBuild?: unknown } | null;
  if (kept?.wbBuild === build) return false;
  win.history.replaceState({ ...kept, wbBuild: build }, "");
  win.location.reload();
  return true;
}

/** `screenKey` — which screen is open. */
export function useNewBuild(screenKey: string): void {
  const shown = useRef(screenKey);
  useEffect(() => {
    if (shown.current === screenKey) return;
    shown.current = screenKey;
    if (newBuild === null && Date.now() - loadedAt < FILES_LAST_MS) return;
    if (nothingUnsaved(queryClient)) reloadForBuild(window, newBuild ?? "aged");
    else toast("Вышла новая версия", { id: "new-build", duration: Infinity, action: { label: "Обновить", onClick: () => window.location.reload() } });
  }, [screenKey]);
}
