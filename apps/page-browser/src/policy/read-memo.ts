// The Read Memo (page management, protocol minor 11; docs/plans/2026-12-10-page-management): what this operator
// itself saw Fansly answer to Hub's reads of the page, a moment ago, kept in memory only. A management write's body
// is checked against it (policy/manage-checks.ts): a tier's prices and plans, a profile's avatar, a rule's price —
// whatever the write must not change — must be what Fansly answered, not what the engine says Fansly answered.
//
// What goes in: only a whole network answer (`source` network, its first bytes through the operator's own gate,
// status 200, Fansly's envelope `success: true`) to one of Hub's reads of the routes below, on the API host, with the
// route's exact path and query, under the live session and the account it is confirmed as. Kept by (session, account,
// route, key) — the key is the route's entity: the page for its collections, a post for `posts.by_ids` of exactly one
// id and for `account.walls` of one post (`correlationPostIds`). A newer answer replaces an older one. Nothing on disk, at most `maxEntries`.
//
// What it is good for: `ttlMs` from the moment the read left the gate, and only once — a write released under it
// takes the read away (`invalidate` of the routes the write changes), so the next write reads the page again. The
// operator clears it all when the session changes, at a login by hand, at a restart (it is memory).

import type { ResponseSource } from "../rpc/protocol.ts";
import { API_BASE, API_HOST } from "./operations.ts";

export const MEMO_ROUTES = [
  "account.me",
  "settings.account",
  "discovery.tags",
  "message.automated",
  "subscriptions.tiers",
  "account.walls",
  "posts.by_ids",
] as const;
export type MemoRoute = (typeof MEMO_ROUTES)[number];

export function isMemoRoute(route: string): route is MemoRoute {
  return (MEMO_ROUTES as readonly string[]).includes(route);
}

/** The path of each route under `API_BASE`. */
const PATHS: Readonly<Record<MemoRoute, string>> = {
  "account.me": "/account/me",
  "settings.account": "/account/settings",
  "discovery.tags": "/contentdiscovery/tags",
  "message.automated": "/message/automated",
  "subscriptions.tiers": "/subscriptions/tiers",
  "account.walls": "/account/walls",
  "posts.by_ids": "/post",
};

const DIGITS = /^[0-9]{1,30}$/;
/** A body this large is not read (the biggest page read, a tier list or a post, is far under it). */
export const MEMO_BODY_MAX = 2 * 1024 * 1024;
export const MEMO_ENTRIES_MAX = 64;

export interface MemoEntry {
  route: MemoRoute;
  key: string;
  sessionFingerprint: string;
  accountId: string;
  /** When the read left the operator's gate (CLOCK_MONOTONIC ms). */
  atMono: number;
  /** The envelope's `response`. */
  response: unknown;
}

export interface MemoObservation {
  route: string;
  url: string;
  sessionFingerprint: string;
  accountId: string | null;
  status: number;
  source: ResponseSource;
  gateSentMono: number | null;
  body: Buffer;
}

export type MemoLookup = { ok: true; entry: MemoEntry } | { ok: false; why: string };

/** The entity key of a read, from its route and its exact query; null: not a read the memo keeps. */
export function memoKeyOf(route: MemoRoute, url: URL): string | null {
  if (url.protocol !== "https:" || url.hostname !== API_HOST || url.port !== "" || url.username !== "" || url.hash !== "") return null;
  if (url.pathname !== `${API_BASE}${PATHS[route]}`) return null;
  const query = [...url.searchParams.entries()];
  const rest = query.filter(([name]) => name !== "ngsw-bypass");
  switch (route) {
    case "account.walls":
      // Every wall (`correlationPostIds` empty), or the walls of one post (page management).
      if (rest.length !== 1 || rest[0]![0] !== "correlationPostIds") return null;
      if (rest[0]![1] === "") return "page";
      return DIGITS.test(rest[0]![1]) ? `post_walls:${rest[0]![1]}` : null;
    case "posts.by_ids":
      return rest.length === 1 && rest[0]![0] === "ids" && DIGITS.test(rest[0]![1]) ? `post:${rest[0]![1]}` : null;
    default:
      return rest.length === 0 ? "page" : null;
  }
}

export class ReadMemo {
  readonly #entries = new Map<string, MemoEntry>();
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #now: () => number;

  constructor(options: { ttlMs: number; maxEntries?: number; now: () => number }) {
    this.#ttlMs = options.ttlMs;
    this.#maxEntries = options.maxEntries ?? MEMO_ENTRIES_MAX;
    this.#now = options.now;
  }

  get ttlMs(): number {
    return this.#ttlMs;
  }

  get size(): number {
    return this.#entries.size;
  }

  /** Takes an answer in, or says why not (for the journal; never more of the body). */
  observe(o: MemoObservation): { kept: true; route: MemoRoute; key: string } | { kept: false; why: string } {
    if (!isMemoRoute(o.route)) return { kept: false, why: "not a route the memo keeps" };
    let url: URL;
    try {
      url = new URL(o.url);
    } catch {
      return { kept: false, why: "its URL does not parse" };
    }
    const key = memoKeyOf(o.route, url);
    if (key === null) return { kept: false, why: "not the route's exact path and query" };
    if (o.status !== 200) return { kept: false, why: `status ${o.status}` };
    if (o.source !== "network") return { kept: false, why: `not from the network (${o.source})` };
    if (o.gateSentMono === null) return { kept: false, why: "not through the operator's gate" };
    if (o.accountId === null) return { kept: false, why: "the session's account is not confirmed" };
    if (o.body.length === 0 || o.body.length > MEMO_BODY_MAX) return { kept: false, why: `a body of ${o.body.length} bytes` };
    let parsed: unknown;
    try {
      parsed = JSON.parse(o.body.toString("utf8"));
    } catch {
      return { kept: false, why: "a body that is no JSON" };
    }
    if (typeof parsed !== "object" || parsed === null || (parsed as { success?: unknown }).success !== true || !("response" in parsed)) {
      return { kept: false, why: "not Fansly's envelope with success" };
    }
    const id = `${o.route}|${key}`;
    const before = this.#entries.get(id);
    if (before !== undefined && before.sessionFingerprint === o.sessionFingerprint && before.atMono > o.gateSentMono) {
      return { kept: false, why: "an older read than the one held" };
    }
    this.#entries.delete(id);
    this.#entries.set(id, {
      route: o.route,
      key,
      sessionFingerprint: o.sessionFingerprint,
      accountId: o.accountId,
      atMono: o.gateSentMono,
      response: (parsed as { response: unknown }).response,
    });
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
    return { kept: true, route: o.route, key };
  }

  /** A read that stands for a write now, with `marginMs` of its term left at least. */
  lookup(route: MemoRoute, key: string, ctx: { sessionFingerprint: string; accountId: string; marginMs: number }): MemoLookup {
    const entry = this.#entries.get(`${route}|${key}`);
    if (entry === undefined) return { ok: false, why: `no fresh read of ${route} (${key})` };
    if (entry.sessionFingerprint !== ctx.sessionFingerprint) return { ok: false, why: `the read of ${route} was under another session` };
    if (entry.accountId !== ctx.accountId) return { ok: false, why: `the read of ${route} was of another account` };
    const age = this.#now() - entry.atMono;
    if (age + ctx.marginMs > this.#ttlMs) return { ok: false, why: `the read of ${route} is ${Math.round(age / 1000)} s old` };
    return { ok: true, entry };
  }

  /** The reads a write changes: gone, so the next write reads the page again. */
  invalidate(routes: readonly MemoRoute[]): void {
    for (const [id, entry] of [...this.#entries]) if (routes.includes(entry.route)) this.#entries.delete(id);
  }

  clear(): void {
    this.#entries.clear();
  }
}
