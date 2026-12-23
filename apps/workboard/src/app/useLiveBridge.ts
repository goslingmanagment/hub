import type { Query } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { consumeBootLive } from "@/shared/bootFetch";
import { kernel, queryClient } from "@/shared/hub";
import { takeJournalPaint } from "@/shared/journalPaint";
import { createBuildWatch, createTopicRefresher, isScreenRead, reloadForBuild, setLiveActive, setStaleBuild, startLivePoll, useStaleBuild } from "@/shared/live";

// Of the page load, whichever screens come and go: the figure of its first numbers (said once) and the build it met first.
let openMs: number | undefined;
let openTaken = false;
const buildOf = createBuildWatch();

/** The moment the first screen's numbers are painted, from the navigation; a page opened in the background has none. */
function watchFirstNumbers(): () => void {
  if (openTaken) return () => undefined;
  const cache = queryClient.getQueryCache();
  const ready = (query: Query) => query.state.data !== undefined && query.isActive() && isScreenRead(query.queryKey);
  const take = () => {
    if (openTaken) return;
    openTaken = true;
    stop();
    if (document.visibilityState !== "visible") return;
    // The frame after the one React draws the answer in.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      openMs = Math.min(600_000, Math.max(0, Math.round(performance.now())));
    }));
  };
  const stop = cache.subscribe((event) => {
    if ((event.type === "updated" || event.type === "observerAdded") && ready(event.query)) take();
  });
  if (cache.getAll().some(ready)) take();
  return stop;
}

/** Nothing a reload would take away: no window open, nothing typed, no write on its way. */
function nothingUnsaved(): boolean {
  if (queryClient.isMutating() > 0 || document.querySelector('[role="dialog"]') !== null) return false;
  const fields = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('textarea, input[type="text"], input[type="number"], input:not([type])');
  return [...fields].every((field) => field.value.trim() === "");
}

/**
 * The live channel of a Workboard page: mounted once, in its frame (Shell.tsx), never in the extension's. `screenKey` —
 * which screen is open: Hub's new build is loaded when another one opens, not under the person's hands.
 */
export function useLiveBridge(screenKey: string): void {
  useEffect(() => {
    const refresher = createTopicRefresher(queryClient, { hidden: () => document.visibilityState === "hidden" });
    const seen = () => { if (document.visibilityState === "visible") refresher.refresh([]); };
    // What changed while the tab was hidden is read at once, before the channel's next answer.
    document.addEventListener("visibilitychange", seen);
    const stopNumbers = watchFirstNumbers();
    const stopPoll = startLivePoll({
      ask: async (query, signal) => {
        const paint = takeJournalPaint();
        const answer = await kernel.workboardLive({ query: paint ? { ...query, ...paint } : query }, { signal });
        if (query.open !== undefined) openMs = undefined;
        return answer;
      },
      page: {
        hidden: () => document.visibilityState === "hidden",
        onVisible: (callback) => {
          const listen = () => { if (document.visibilityState === "visible") callback(); };
          document.addEventListener("visibilitychange", listen);
          return () => document.removeEventListener("visibilitychange", listen);
        },
      },
      onAnswer: (answer) => {
        setStaleBuild(buildOf(answer.build));
        refresher.refresh(answer.changed);
      },
      onActive: setLiveActive,
      openMs: () => openMs,
      initial: consumeBootLive(),
    });
    return () => {
      stopPoll();
      stopNumbers();
      document.removeEventListener("visibilitychange", seen);
    };
  }, []);

  const build = useStaleBuild();
  const shown = useRef(screenKey);
  useEffect(() => {
    if (shown.current === screenKey) return;
    shown.current = screenKey;
    if (build !== null && nothingUnsaved()) reloadForBuild(window, build);
  }, [screenKey, build]);
}
