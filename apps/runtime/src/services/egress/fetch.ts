import type { Dispatcher } from "undici";

type DispatcherRequestInit = RequestInit & { dispatcher: Dispatcher };

/**
 * The only fetch seam for service-vendor traffic. A dispatcher is mandatory,
 * so ElevenLabs and Telegram cannot silently fall back to process-direct
 * egress. The global `fetch` is its default: a caller never touches it (ESLint
 * bans it outside services/egress) and names a `fetchImpl` for a test's alone.
 */
export function fetchWithEgress(
  dispatcher: Dispatcher,
  input: RequestInfo | URL,
  init: RequestInit,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  return fetchImpl(input, {
    ...init,
    dispatcher,
  } as DispatcherRequestInit);
}
