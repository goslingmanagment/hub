import type { Dispatcher } from "undici";

import { fetchWithEgress } from "./fetch.ts";

// The avatars of OnlyFans fans and pages (services/avatars): public pictures of two hosts, one request each, through a
// page's exit. Apart from the describer's download on purpose (./media-download.ts): that one takes signed links of the
// media CDNs and follows redirects, this one takes exactly the addresses OnlyFans names an avatar by and nothing else.
//
// Rules: https on 443; no credentials, cookies, query or fragment; no redirect; 5 MiB and 10 seconds at most. Nothing
// here writes a log line with the address.

export const AVATAR_DOWNLOAD_MAX_BYTES = 5 * 1024 * 1024;
export const AVATAR_DOWNLOAD_TIMEOUT_MS = 10_000;

const ALLOWED_PATHS: ReadonlyMap<string, string> = new Map([
  ["thumbs.onlyfans.com", "/public/files/thumbs/"],
  ["public.onlyfans.com", "/files/"],
]);

/** An address OnlyFans serves a public avatar from. */
export function isOnlyFansAvatarUrl(url: URL): boolean {
  const prefix = ALLOWED_PATHS.get(url.hostname);
  return prefix !== undefined
    && url.protocol === "https:"
    && url.port === ""
    && url.username === "" && url.password === ""
    && url.search === "" && url.hash === ""
    && url.pathname.startsWith(prefix) && url.pathname.length > prefix.length;
}

export type AvatarDownload =
  | { ok: true; bytes: Buffer }
  | { ok: false; reason: "url_not_allowed" | "http_status" | "too_large" | "timeout" | "transport"; httpStatus: number | null };

export async function downloadOnlyFansAvatar(input: {
  url: string; dispatcher: Dispatcher; fetchImpl?: typeof fetch;
}): Promise<AvatarDownload> {
  const refuse = (reason: Extract<AvatarDownload, { ok: false }>["reason"], httpStatus: number | null = null): AvatarDownload => ({ ok: false, reason, httpStatus });
  const url = URL.parse(input.url);
  if (url === null || !isOnlyFansAvatarUrl(url)) return refuse("url_not_allowed");
  try {
    const response = await fetchWithEgress(input.dispatcher, url, {
      method: "GET",
      // A redirect is an answer that is not the picture.
      redirect: "manual",
      credentials: "omit",
      signal: AbortSignal.timeout(AVATAR_DOWNLOAD_TIMEOUT_MS),
      headers: { accept: "image/webp,image/jpeg,image/png,image/*;q=0.8" },
    }, input.fetchImpl);
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return refuse("http_status", response.status);
    }
    const declared = Number(response.headers.get("content-length") ?? "NaN");
    if (declared > AVATAR_DOWNLOAD_MAX_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      return refuse("too_large", 200);
    }
    const bytes = await readAtMost(response, AVATAR_DOWNLOAD_MAX_BYTES);
    return bytes === null ? refuse("too_large", 200) : { ok: true, bytes };
  } catch (error) {
    return refuse(error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ? "timeout" : "transport");
  }
}

async function readAtMost(response: Response, max: number): Promise<Buffer | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  if (reader === undefined) return Buffer.alloc(0);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks, total);
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
}
