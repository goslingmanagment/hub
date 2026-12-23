/**
 * The Hub API client of a web app: the generated SDK (typed operations,
 * responses validated at run time) on the app's cookie session, same origin.
 * Each app says what an expired session means for it (the console reloads into
 * its sign-in, Workboard goes to the console's sign-in and back).
 */
import { KernelApiError, createClient, type KernelClient } from "@kernel/sdk";

/**
 * Operations whose 401 means "these credentials are wrong", not "your session
 * expired": both are answered inside a form the person is looking at.
 */
export const AUTH_FORM_OPERATIONS: ReadonlySet<string> = new Set(["login", "authChangePassword"]);

/** The reads of a person's own and their team's numbers: of now, never the browser's cache's. */
const NO_STORE_READS = /^\/api\/v1\/(account|team|workboard)\//;

function pathOf(input: RequestInfo | URL): string {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  try {
    return new URL(url, "http://hub.invalid").pathname;
  } catch {
    return url;
  }
}

/**
 * `fetch` with the browser's HTTP cache out of the way for the statistics' reads: two tabs asking the same address at
 * once otherwise wait one for the other at the cache (Chromium lets one request write an entry at a time), and Hub
 * never wants them kept anyway (`Cache-Control: private, no-store`). Every other request goes as it was.
 */
export const hubFetch: typeof fetch = (input, init) => {
  const method = (init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();
  if (method === "GET" && NO_STORE_READS.test(pathOf(input))) return globalThis.fetch(input, { ...init, cache: "no-store" });
  return globalThis.fetch(input, init);
};

/** `fetch`: an app's own around `hubFetch` (Workboard's takes the answers its page came with). */
export function createHubClient(options: { onSessionExpired: () => void; fetch?: typeof fetch }): KernelClient {
  return createClient({
    baseUrl: "",
    auth: { mode: "cookie" },
    fetch: options.fetch ?? hubFetch,
    onAuthError: (error, operation) => {
      // A failed login is a normal form error, not an expired session. So is a
      // mistyped current password in the cabinet: the kernel answers 401 there
      // too, and bouncing the person to /login would lose the form instead of
      // telling them the password did not match.
      if (error.status === 401 && !AUTH_FORM_OPERATIONS.has(operation ?? "")) {
        options.onSessionExpired();
      }
    },
  });
}

/** An answer of Hub that is an error: `status` is null when Hub did not answer at all. */
export function hubErrorStatus(error: unknown): number | null {
  return error instanceof KernelApiError ? error.status ?? null : null;
}

export { KernelApiError };
export type { KernelClient };
