import type { WorkboardLiveResponse } from "@agency_hub_core/contracts";

/**
 * The first answers that come inside the page (Hub's api/workboard-document.ts; `window.__wb` in index.html keeps them):
 * the client's `fetch` takes each once, in place of the request. One still on its way is waited for until the page ends;
 * one that did not come, or came as an error, is asked for as always. A page without them has nothing to wait for.
 */

const LIVE = "/api/v1/workboard/live?wait=0";
const ME = "/api/v1/auth/me";

/** An answer nobody took by then is old news: the screen that wants it later asks anew. */
const KEPT_MS = 15_000;
/** Hub ends the page in a second and a half; a connection that hangs longer than this is not waited for. */
const WAIT_MS = 3_000;

interface BootEntry {
  status: number;
  body: unknown;
  /** `Date.now()` when it came. */
  at: number;
}

interface BootWindow {
  __wb?: { got: Record<string, BootEntry> };
  /** The page is still coming, with answers in it. Set by Hub's stream alone. */
  __wbBootOpen?: boolean;
  /** The addresses whose answers are in the page or on their way. */
  __wbExpect?: string[];
}

const boot = globalThis as BootWindow;

// A restored period or a quick navigation may leave large, unused answers behind.
if (boot.__wbBootOpen !== undefined) {
  const release = () => setTimeout(() => {
    if (boot.__wb) boot.__wb.got = {};
    boot.__wbExpect = [];
  }, KEPT_MS);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", release, { once: true });
  else release();
}

/** Something was written: an answer read before it may miss it. */
let outdated = false;

const coming = () => boot.__wbBootOpen === true && document.readyState === "loading";

function take(url: string): BootEntry | undefined {
  const got = boot.__wb?.got;
  const entry = got?.[url];
  if (entry !== undefined) delete got![url];
  return entry;
}

/** Until the answer is here, or no more will come. */
function arrival(url: string, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      window.removeEventListener("wb:boot", look);
      document.removeEventListener("DOMContentLoaded", look);
      signal?.removeEventListener("abort", cut);
      clearTimeout(timer);
    };
    const done = () => {
      stop();
      resolve();
    };
    const look = () => {
      if (boot.__wb?.got[url] !== undefined || !coming()) done();
    };
    const cut = () => {
      stop();
      reject(signal!.reason as Error);
    };
    const timer = setTimeout(done, WAIT_MS);
    window.addEventListener("wb:boot", look);
    document.addEventListener("DOMContentLoaded", look);
    signal?.addEventListener("abort", cut);
  });
}

async function booted(url: string, signal: AbortSignal | null | undefined): Promise<Response | null> {
  const place = boot.__wbExpect?.indexOf(url) ?? -1;
  if (place < 0) return null;
  // Whoever asks first gets it; the same read again is a new one.
  boot.__wbExpect!.splice(place, 1);
  signal?.throwIfAborted();
  if (boot.__wb?.got[url] === undefined && coming()) await arrival(url, signal);
  const entry = take(url);
  if (entry === undefined || outdated || Date.now() - entry.at > KEPT_MS) return null;
  // Signed out is said at once; any other refusal the request hears itself.
  if (entry.status !== 200 && !(entry.status === 401 && url === ME)) return null;
  return new Response(JSON.stringify(entry.body), { status: entry.status, headers: { "content-type": "application/json" } });
}

/** `fetch` that takes the page's own answers first. */
export function bootFetch(next: typeof fetch): typeof fetch {
  return async (input, init) => {
    if ((init?.method ?? "GET").toUpperCase() !== "GET") outdated = true;
    else if (typeof input === "string") {
      const answer = await booted(input, init?.signal);
      if (answer !== null) return answer;
    }
    return next(input, init);
  };
}

/** The cursor of «what changed» the page came with, once: taken before its data, so nothing between is lost. */
export function consumeBootLive(): WorkboardLiveResponse | null {
  const entry = take(LIVE);
  return entry?.status === 200 ? entry.body as WorkboardLiveResponse : null;
}

/** For the developer: an answer nobody asked for is a row of packages/shared/src/workboard-boot.ts that drifted from its screen. */
export function warnOfUnusedBoot(): void {
  if (boot.__wbBootOpen === undefined) return;
  setTimeout(() => {
    const unused = Object.keys(boot.__wb?.got ?? {});
    if (unused.length > 0) console.warn("Workboard: the page came with answers nobody asked for", unused);
  }, 10_000);
}
