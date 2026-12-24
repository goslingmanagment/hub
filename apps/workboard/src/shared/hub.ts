import { MutationCache, QueryClient, type QueryClientConfig } from "@tanstack/react-query";
import { createClient, type KernelClientOptions } from "@kernel/sdk";
import { parseWbCursor, WB_CURSOR_HEADER, WB_PENDING_HEADER, type WbCursor } from "@agency_hub_core/shared";
import { createHubClient, hubErrorStatus, hubFetch, type KernelClient } from "@agency_hub_core/ui/hubClient";
import { toast } from "@agency_hub_core/ui";
import { previewId } from "@/app/document";
import { eraseKeptRows } from "./rows/keep.js";
import { steady } from "./steady.js";

/**
 * Workboard's Hub client and query cache: the generated SDK on the console's
 * cookie session, same origin. Every read and write of Workboard goes through
 * `kernel` (typed operations, answers checked against the contract). A read outlasts a deploy (`steady`).
 */

/** The console's sign-in, on this host, with the way back here. Only a path: never another origin. */
export function signInHref(returnTo: string = `${window.location.pathname}${window.location.search}${window.location.hash}`): string {
  const safe = returnTo.startsWith("/") && !returnTo.startsWith("//") ? returnTo : import.meta.env.BASE_URL;
  return `/login?${new URLSearchParams({ next: safe }).toString()}`;
}

let leaving = false;

/** An expired session: forget what was read, go to sign in, come back to the same place. */
export function goSignIn() {
  if (leaving) return;
  leaving = true;
  queryClient.clear();
  eraseKeptRows();
  window.location.assign(signInHref());
}

type Written = (cursor: WbCursor, pending: boolean) => Promise<void>;
let written: Written = async () => undefined;
/**
 * Hears of every write of this tab: the rows of the screens have it from this cursor on (`pending` — or later, or never: it
 * may move none). Whoever wrote gets their answer when the listener is done: by then the rows have it.
 */
export const onWritten = (listener: Written): void => { written = listener; };

const heard = (send: typeof fetch): typeof fetch => async (input, init) => {
  const response = await send(input, init);
  const cursor = response.headers.get(WB_CURSOR_HEADER);
  if (cursor !== null && parseWbCursor(cursor) !== null) await written(cursor as WbCursor, response.headers.has(WB_PENDING_HEADER));
  return response;
};
const sessionClient = createHubClient({ onSessionExpired: goSignIn, fetch: heard(steady(hubFetch)) });

/** The selector is the only owner read available to the preview's chrome. Never hand this client to a screen. */
export const previewChatters = (signal?: AbortSignal) => sessionClient.workboardPreviewChatters({ signal });

const previewFetch: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (previewId === null || request.method !== "GET" || url.origin !== window.location.origin || !url.pathname.startsWith("/api/")) {
    toast.error("Только просмотр. Действия от имени чаттера недоступны.");
    throw new Error("Read-only Workboard preview");
  }
  const header = "x-workboard-preview";
  request.headers.set(header, String(previewId));
  const response = await fetch(request, { cache: "no-store", redirect: "error", mode: "same-origin" });
  if (response.ok && response.headers.get(header) !== String(previewId)) throw new Error("Unconfirmed Workboard preview");
  return response;
};

/** The reader's own way to Hub, for what is not one answer (the stream of the rows). */
export const streamOptions: KernelClientOptions = {
  baseUrl: "",
  auth: { mode: "cookie" },
  fetch: previewId === null ? hubFetch : previewFetch,
  onAuthError: (error) => { if (error.status === 401) goSignIn(); },
};

let current: KernelClient = previewId === null ? sessionClient : createClient({ ...streamOptions, fetch: steady(previewFetch) });

/**
 * Workboard's one client. In the extension's frame (`setFrameClient`, products package R5: «Записать кастом» and
 * «Спросить» over the site) every request goes over the extension's port instead — no cookie, never a sign-in — so a
 * frame screen is the screen itself, never a copy of it.
 */
export const kernel: KernelClient = new Proxy({} as KernelClient, {
  get(_target, key) {
    const value = (current as unknown as Record<PropertyKey, unknown>)[key];
    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(current) : value;
  },
});

let framed = false;
let frameCopy: ((text: string) => Promise<boolean>) | null = null;

/** A client over the extension's port. */
export const frameClient = (send: typeof fetch): KernelClient => createClient({ baseUrl: "", fetch: heard(send) });

/**
 * The extension's frame: the client of every screen sends its requests with this `fetch` (the port's); `copy` — the
 * port's way to the clipboard (a framed page may be refused it).
 */
export const setFrameClient = (send: typeof fetch, copy?: (text: string) => Promise<boolean>): void => showFrameClient(frameClient(send), copy);

/** In a frame of several screens: the client of the one that is shown. */
export function showFrameClient(client: KernelClient, copy?: (text: string) => Promise<boolean>): void {
  current = client;
  framed = true;
  frameCopy = copy ?? null;
}

/** What `run` asks of Hub at once goes by this client: a read of a screen that is not the one shown is still its own. */
export function withClient<T>(client: KernelClient, run: () => T): T {
  const before = current;
  current = client;
  try {
    return run();
  } finally {
    current = before;
  }
}

/** Text to the clipboard: in the extension's frame through the extension (`copy` over the port), else the browser's. */
export async function copyText(text: string): Promise<boolean> {
  if (frameCopy !== null) return frameCopy(text);
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether this page is a screen in the extension's frame (`setFrameClient`): its requests run with the extension's
 * device token, which Hub reads as a narrow session (no password), and a sign-in never happens inside it.
 */
export function inExtensionFrame(): boolean {
  return framed;
}

declare module "@tanstack/react-query" {
  interface Register {
    mutationMeta: {
      /** The screen says it itself (inside a window, under a button): no toast. */
      suppressGlobalError?: boolean;
    };
  }
}

/**
 * A write's fallback, when its screen says nothing itself; a read has none: the
 * screen shows «Hub не ответил» in its place. Never Hub's English. A screen that
 * says some failures itself (`suppressGlobalError`) says the rest with this.
 */
export function writeFailed(error: unknown, meta?: { suppressGlobalError?: boolean }) {
  if (meta?.suppressGlobalError || previewId !== null) return;
  const status = hubErrorStatus(error);
  if (status === 401) return;
  toast.error(status === null || status >= 500 ? "Hub не ответил: неизвестно, сохранилось ли." : "Не получилось. Hub вернул ошибку.");
}

/** A cache of one's own: the document's, or a screen's in the frame that keeps several. */
export const cacheConfig = (): QueryClientConfig => ({
  mutationCache: new MutationCache({ onError: (error, _variables, _context, mutation) => writeFailed(error, mutation.meta) }),
  defaultOptions: {
    queries: {
      // Hub away for a moment is waited out below it, by the client.
      retry: false,
      staleTime: 30_000,
      // «←» from a long review finds its list as it was; what changed meanwhile is read again under it. The heaviest
      // answers say `gcTime: 0` themselves.
      gcTime: 45 * 60_000,
      refetchOnWindowFocus: false,
      // Polls stop while the tab is hidden (TanStack's default, said out loud).
      refetchIntervalInBackground: false,
    },
    mutations: {
      // One press, one request: a write is never repeated by itself.
      retry: false,
    },
  },
});

export const queryClient = new QueryClient(cacheConfig());
