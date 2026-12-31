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
import { createRereader } from "./signals.js";
import { RowsTab } from "./tab.js";
import { setRowsTab } from "./useBuilt.js";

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
  const snapshot = takeSnapshot();
  if (snapshot?.me === null) {
    goSignIn();
    return null;
  }
  const rereader = createRereader(queryClient, { hidden: page.hidden });
  const painted = new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  const tab = new RowsTab({
    // A stalled portion must release its hold on eviction. RowLoader retries failed reads.
    ask: (query) => kernel.workboardRows({ query }, { signal: AbortSignal.timeout(120_000) }),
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
  // A finding can survive losing the right to see its fan. Forget both cached links
  // and messages on a change of reader, including a revoke while a preview is in flight.
  let rights: string | undefined;
  tab.store.watch({
    kinds: () => new Set(),
    wake() {
      const was = rights;
      rights = tab.store.base?.rights;
      if (was !== undefined && was !== rights) {
        for (const key of ["pageFanChatPreview", "pageConversationPreview", "pageFanDetail", "pageFollowers"]) {
          void queryClient.resetQueries({ queryKey: [key] });
        }
      }
    },
  });
  // What changed while the tab was hidden is asked for at once, before the stream's next word.
  page.onReturn(() => rereader.hear([]));
  onWritten((cursor, pending) => tab.wrote(cursor, pending));
  // «Глазами чаттера» has rows of its own: the page's are the owner's.
  const whole = previewId === null ? snapshot : null;
  if (whole !== null) {
    queryClient.setQueryData(ME_KEY, whole.me);
    queryClient.setQueryData(NAV_KEY, whole.nav);
    if (whole.home) queryClient.setQueryData(homeKeyOf(whole.home.userId, null), whole.home);
  }
  tab.start(whole, takeRest());
  setRowsTab(tab);
  return whole;
}
