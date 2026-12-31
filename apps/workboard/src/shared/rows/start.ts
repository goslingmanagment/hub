import { streamWorkboard } from "@kernel/sdk";
import type { WorkboardSnapshot } from "@agency_hub_core/contracts";
import { frameDocument, previewId } from "@/app/document";
import { goSignIn, kernel, onWritten, queryClient, streamOptions } from "../hub.js";
import { homeKeyOf, NAV_KEY } from "../nav.js";
import { setNewBuild } from "../newBuild.js";
import { ME_KEY } from "../useMe.js";
import { takeRest, takeSnapshot } from "./boot.js";
import type { FeedPage, FeedPort } from "./feed.js";
import { RowsKeeper } from "./keep.js";
import { createRereader, watchReader } from "./signals.js";
import { RowsTab } from "./tab.js";
import { setRowsTab } from "./useBuilt.js";

/** Workboard's rows on Hub's client: started once, before the first drawing (main.tsx). */

const port: FeedPort = {
  stream: (at, onEvent, signal) => streamWorkboard(streamOptions, { query: { ...at, scope: "all", journal: "1" }, onEvent, signal }).done,
  poll: async (at, wait, signal) => (await kernel.workboardStream({ query: { ...at, wait, journal: "1" } }, { signal })).events,
};

const listen = (target: EventTarget, type: string, then: () => void) => {
  target.addEventListener(type, then);
  return () => target.removeEventListener(type, then);
};

const page: FeedPage = {
  hidden: () => document.visibilityState === "hidden",
  onReturn(back) {
    const stops = [listen(document, "visibilitychange", () => { if (!page.hidden()) back(); }), listen(window, "online", back), listen(window, "pageshow", back)];
    return () => stops.forEach((stop) => stop());
  },
  onHidden: (gone) => listen(document, "visibilitychange", () => { if (page.hidden()) gone(); }),
};

/** Nobody needs the machine: Safari does not say when, a second is long enough. A tab that is left does not wait. */
const whenIdle = (then: () => void) => {
  if (page.hidden()) then();
  else if (typeof requestIdleCallback === "function") requestIdleCallback(then, { timeout: 10_000 });
  else setTimeout(then, 1_000);
};

/** Who opened a page that came with its rows, their menu, and the build of both. */
export type WholePage = Pick<Extract<WorkboardSnapshot, { rows: unknown }>, "me" | "nav" | "build">;

/**
 * The rows into this tab: the page's, or asked for at once when it came without them (null). The extension's frame of every
 * screen gets its own from the port (framed.ts), the frames of version 2 have none.
 */
export function startRows(): WholePage | null {
  if (frameDocument) return null;
  const snapshot = takeSnapshot(document, previewId);
  if (snapshot?.me === null) {
    goSignIn();
    return null;
  }
  const rereader = createRereader(queryClient, { hidden: page.hidden });
  const painted = new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  const tab = new RowsTab({
    // A stalled portion must release its hold on eviction. RowLoader retries failed reads.
    ask: (query) => kernel.workboardRows({ query: { ...query, journal: "1" } }, { signal: AbortSignal.timeout(120_000) }),
    port, page,
    // Keep the large background read behind the screen's own code even on a cache miss.
    onceDrawn: (then) => void painted.then(() => setTimeout(then, 200)),
    kept: previewId === null && "caches" in window ? new RowsKeeper(caches, whenIdle, painted) : undefined,
    onChanges: rereader.hear,
    onOtherBuild: setNewBuild,
    onSignedOut() {
      if (previewId === null) goSignIn();
      else void queryClient.invalidateQueries({ queryKey: ME_KEY });
    },
  });
  watchReader(tab.store, () => [{ client: queryClient }]);
  // What changed while the tab was hidden is asked for at once, before the stream's next word.
  page.onReturn(() => rereader.hear([]));
  onWritten((cursor, pending) => tab.wrote(cursor, pending));
  if (snapshot !== null) {
    queryClient.setQueryData(ME_KEY, snapshot.me);
    queryClient.setQueryData(NAV_KEY, snapshot.nav);
    if (snapshot.home) queryClient.setQueryData(homeKeyOf(snapshot.home.userId, previewId), snapshot.home);
  }
  tab.start(snapshot, takeRest());
  setRowsTab(tab);
  return snapshot;
}
