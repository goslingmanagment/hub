import { streamWorkboard } from "@kernel/sdk";
import type { WorkboardLiveTopic } from "@agency_hub_core/contracts";
import { frameDocument, previewId } from "@/app/document";
import { goSignIn, kernel, onWritten, queryClient, streamOptions } from "../hub.js";
import { setLiveActive, setStaleBuild } from "../live.js";
import { NAV_KEY } from "../nav.js";
import { ME_KEY } from "../useMe.js";
import { takeSnapshot } from "./boot.js";
import type { FeedPage, FeedPort } from "./feed.js";
import { rereadObjects, topicsOf } from "./signals.js";
import { RowsTab } from "./tab.js";
import { rowsTab, setRowsTab } from "./useBuilt.js";

/** Workboard's rows on Hub's client: started once, before the first drawing (main.tsx). */

const port: FeedPort = {
  stream: (at, onEvent, signal) => streamWorkboard(streamOptions, { query: { ...at, scope: "all" }, onEvent, signal }).done,
  poll: async (at, wait, signal) => (await kernel.workboardStream({ query: { ...at, wait } }, { signal })).events,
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

const topicListeners = new Set<(topics: readonly WorkboardLiveTopic[]) => void>();
/** What changed, for the reads that ask Hub on the spot; none — a word of Hub with nothing in it. */
export function onTopics(listener: (topics: readonly WorkboardLiveTopic[]) => void): () => void {
  topicListeners.add(listener);
  return () => { topicListeners.delete(listener); };
}

/** The screen's own code goes first: two hundred milliseconds after the first drawing the network is likely free. */
const onceDrawn = (then: () => void) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(then, 200)));

/** The page's rows into this tab; a page without them, and the extension's frames, read as they always did. */
export function startRows(): void {
  if (frameDocument) return;
  const snapshot = takeSnapshot();
  if (snapshot?.me === null) return goSignIn();
  // «Глазами чаттера» has rows of its own: the page's are the owner's. Whether there are any only Hub says.
  if (snapshot === null && previewId === null) return;
  const tab = new RowsTab({
    ask: (query) => kernel.workboardRows({ query }), port, page, onceDrawn,
    onChanges(changes) {
      const topics = topicsOf(changes);
      for (const listener of [...topicListeners]) listener(topics);
      if (changes !== "all") rereadObjects(queryClient, changes);
    },
    onLink: (state) => setLiveActive(state !== "down"),
    onOff(build) {
      setLiveActive(false);
      if (build !== undefined) setStaleBuild(build);
      setRowsTab(null);
    },
    onSignedOut() {
      if (previewId === null) goSignIn();
      else void queryClient.invalidateQueries({ queryKey: ME_KEY });
    },
  });
  onWritten(async (cursor, pending) => { if (rowsTab() === tab) await tab.wrote(cursor, pending); });
  if (snapshot !== null && previewId === null) {
    queryClient.setQueryData(ME_KEY, snapshot.me);
    queryClient.setQueryData(NAV_KEY, snapshot.nav);
    tab.start(snapshot);
  } else {
    tab.start(null);
  }
  setRowsTab(tab);
}
