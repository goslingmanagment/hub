import { useEffect, useRef } from "react";
import type { WorkboardLiveTopic } from "@agency_hub_core/contracts";
import { toast } from "@agency_hub_core/ui";
import { consumeBootLive } from "@/shared/bootFetch";
import { kernel, queryClient } from "@/shared/hub";
import { takeJournalPaint } from "@/shared/journalPaint";
import { createBuildWatch, createTopicRefresher, reloadForBuild, setLiveActive, setStaleBuild, startLivePoll, useStaleBuild } from "@/shared/live";
import { measuredOpen, openSaid, watchFirstNumbers } from "@/shared/openMs";
import { onTopics } from "@/shared/rows/start";
import { useRowsTab } from "@/shared/rows/useBuilt";

// Of the page load, whichever screens come and go: the build it met first.
const buildOf = createBuildWatch();
const loadedAt = Date.now();
/** Hub keeps the files of a replaced build for a week. */
const FILES_LAST_MS = 6 * 24 * 60 * 60_000;
/** By then the first numbers are drawn, whatever the connection. */
const SAY_OPEN_MS = 10_000;

/** Nothing a reload would take away: no window open, nothing typed, no write on its way. */
function nothingUnsaved(): boolean {
  if (queryClient.isMutating() > 0 || document.querySelector('[role="dialog"]') !== null) return false;
  const fields = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('textarea, input[type="text"], input[type="number"], input:not([type])');
  return [...fields].every((field) => field.value.trim() === "");
}

/** The long poll of what changed, for whoever has no rows. */
function pollTopics(refresh: (changed: readonly WorkboardLiveTopic[]) => void): () => void {
  return startLivePoll({
    ask: async (query, signal) => {
      const paint = takeJournalPaint();
      const answer = await kernel.workboardLive({ query: paint ? { ...query, ...paint } : query }, { signal });
      if (query.open !== undefined) openSaid();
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
      refresh(answer.changed);
    },
    onActive: setLiveActive,
    openMs: measuredOpen,
    initial: consumeBootLive(),
  });
}

/** Hub counts how long a page took to open by the poll's first question; a page with rows asks that one question alone. */
function sayOpen(): void {
  const open = measuredOpen();
  const paint = takeJournalPaint();
  if (open === undefined && paint === undefined) return;
  openSaid();
  void kernel.workboardLive({ query: { wait: 0, ...(open === undefined ? {} : { open }), ...paint } }).catch(() => undefined);
}

/**
 * What changed, for the screens that ask Hub on the spot: mounted once, in Workboard's frame (Shell.tsx), never in the
 * extension's. The stream of the rows says it where they are served, else a long poll of its own. `screenKey` — which screen
 * is open: Hub's new build is loaded when another one opens, not under the person's hands.
 */
export function useLiveBridge(screenKey: string): void {
  const rows = useRowsTab() !== null;
  useEffect(() => {
    const refresher = createTopicRefresher(queryClient, { hidden: () => document.visibilityState === "hidden" });
    const seen = () => { if (document.visibilityState === "visible") refresher.refresh([]); };
    // What changed while the tab was hidden is read at once, before the channel's next answer.
    document.addEventListener("visibilitychange", seen);
    const stopNumbers = watchFirstNumbers(queryClient);
    const stopLive = rows ? onTopics((topics) => refresher.refresh(topics)) : pollTopics((topics) => refresher.refresh(topics));
    const said = rows ? window.setTimeout(sayOpen, SAY_OPEN_MS) : 0;
    return () => {
      stopLive();
      stopNumbers();
      window.clearTimeout(said);
      document.removeEventListener("visibilitychange", seen);
    };
  }, [rows]);

  const build = useStaleBuild();
  const shown = useRef(screenKey);
  const hadRows = useRef(rows);
  if (rows) hadRows.current = true;
  useEffect(() => {
    if (shown.current === screenKey) return;
    shown.current = screenKey;
    // A build that reads the same rows needs no reload: the files of this one are there for days more.
    if (build === null && (!rows || Date.now() - loadedAt < FILES_LAST_MS)) return;
    if (nothingUnsaved()) reloadForBuild(window, build ?? "aged");
    else if (hadRows.current) {
      toast("Вышла новая версия", { id: "new-build", duration: Infinity, action: { label: "Обновить", onClick: () => window.location.reload() } });
    }
  }, [screenKey, build, rows]);
}
