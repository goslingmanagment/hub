import { useLayoutEffect } from "react";
import type { createBrowserRouter } from "react-router";
import type { WorkboardLiveQuery } from "@agency_hub_core/contracts";

type Journal = NonNullable<WorkboardLiveQuery["journal"]>;
type Paint = { journal: Journal; journalMs: number };
let report: ((journal: Journal) => void) | undefined;
let pending: Paint | undefined;

/**
 * One measurement per document, from navigation. The home redirect and restoring the saved period replace
 * the initial address. A later visit to the journal in the same tab cannot be timed from this navigation.
 */
export function watchJournalPaint(router: ReturnType<typeof createBrowserRouter>): void {
  if (document.visibilityState !== "visible") return;
  let first = router.state.location;
  const unsubscribe = router.subscribe(({ location, historyAction }) => {
    if (location.key === first.key) return;
    const home = first.pathname.replace(/\/$/, "") === router.basename;
    if (historyAction === "REPLACE" && (home || location.pathname === first.pathname)) first = location;
    else stop();
  });
  function stop() {
    report = undefined;
    unsubscribe();
    document.removeEventListener("visibilitychange", stop);
  }
  document.addEventListener("visibilitychange", stop);
  report = (journal) => {
    stop();
    if (document.visibilityState === "visible") pending = { journal, journalMs: Math.min(600_000, Math.round(performance.now())) };
  };
}

/** The screen has committed the rows of the requested period. Let a frame pass with them still mounted. */
export function useJournalPaint(journal: Journal, ready: boolean): void {
  useLayoutEffect(() => {
    if (!ready || !report) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => report?.(journal));
    });
    return () => cancelAnimationFrame(frame);
  }, [journal, ready]);
}

/** Piggyback on the next live read, once. Retrying a failed poll must not count this load twice. */
export function takeJournalPaint(): Paint | undefined {
  const paint = pending;
  pending = undefined;
  return paint;
}
