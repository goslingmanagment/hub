import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { WorkboardLiveTopic } from "@agency_hub_core/contracts";
import { kernel } from "@/shared/hub";
import { setLiveActive, startLivePoll } from "@/shared/live";
import { onTopics } from "@/shared/rows/start";
import { useRowsTab } from "@/shared/rows/useBuilt";
import { rereadOnChange, rereadOnReturn } from "./reread";

/**
 * The live channel of the board in a Workboard tab, which is outside Workboard's frame (Shell.tsx) and its channel: the
 * stream of the rows, or the same long poll while the board is open, and the board alone is read when something of it changed. A hidden tab reads
 * nothing until it is seen. The extension's frame has a loop of its own (frameLive.ts) and never this one.
 *
 * The cursor the page came with stays for Workboard's frame, which knows by it the build this tab was opened with.
 */
export function useTabLive(shiftId: number | null): void {
  const queryClient = useQueryClient();
  const rows = useRowsTab() !== null;
  useEffect(() => {
    const hidden = () => document.visibilityState === "hidden";
    const onSeen = (seen: () => void) => {
      const listen = () => { if (!hidden()) seen(); };
      document.addEventListener("visibilitychange", listen);
      return () => document.removeEventListener("visibilitychange", listen);
    };
    /** What changed while the tab was hidden. */
    let owed: WorkboardLiveTopic[] = [];
    const offSeen = onSeen(() => {
      const topics = owed;
      owed = [];
      rereadOnReturn(queryClient, shiftId, topics);
    });
    const hear = (changed: readonly WorkboardLiveTopic[]) => {
      if (hidden()) owed.push(...changed);
      else rereadOnChange(queryClient, shiftId, changed);
    };
    const stop = rows ? onTopics(hear) : startLivePoll({
      ask: (query, signal) => kernel.workboardLive({ query }, { signal }),
      page: { hidden, onVisible: onSeen },
      onAnswer: ({ changed }) => hear(changed),
      onActive: setLiveActive,
    });
    return () => {
      offSeen();
      stop();
    };
  }, [queryClient, shiftId, rows]);
}
