import type { MemoDrop } from "../services/read-memo.ts";

/**
 * What an answer of this process drops from the api's memory (services/read-memo.ts) before it leaves, so whoever wrote
 * reads their own write next. Everything a person or an agent changes drops all of it, whatever it is: a list of «which
 * write touches which screen» would be wrong one day, so a route nobody named here is `all`. Left out (`none`) is:
 *
 * - what comes every few seconds from machines: a screen notices those by the database's fingerprint, within two seconds;
 * - reads that are a POST only to keep their words out of the address: named here, or said by the route itself
 *   (`markReadOnlyRequest`: an agent's read, modules/agent-read/runtime.ts);
 * - an AI generation: it streams past Fastify's way out, and Workboard shows nothing of it.
 *
 * A reporter's list of routines or copies comes every few minutes all day and changes two things alone: what waits for a
 * person (a routine that failed is a matter) and the customs board's «Сверено» (custom-orders/board.ts).
 */
const MACHINES = [
  "/api/v1/client/", "/api/v1/ingest/", "/api/v1/ofapi/", "/api/v1/ai/gateway/", "/api/v1/ai/features/", "/api/v1/diag/",
];
const READS = new Set(["/api/v2/spenders:batch", "/api/v1/team/shift-review/search", "/api/v1/auth/sso/check"]);
const SYSTEM_STATE_DROPS: readonly MemoDrop[] = ["customs", "matters"];
const NARROW: ReadonlyMap<string, readonly MemoDrop[]> = new Map([
  ["PUT /api/v1/agent/system/routines", SYSTEM_STATE_DROPS],
  ["PUT /api/v1/agent/system/copies", SYSTEM_STATE_DROPS],
]);

export interface AnsweredRequest {
  method: string;
  statusCode: number;
  url: string;
  /** The route as it is registered (`request.routeOptions.url`); absent — the address itself. */
  routeUrl?: string | undefined;
  /** The route said it only reads (`isReadOnlyRequest`). */
  readOnly: boolean;
}

/** What the answer drops: nothing, everything, or these alone. Pure. */
export function ownWriteDrops(input: AnsweredRequest): "none" | "all" | readonly MemoDrop[] {
  if (input.method === "GET" || input.method === "HEAD" || input.method === "OPTIONS") return "none";
  if (input.statusCode < 200 || input.statusCode >= 300 || input.readOnly) return "none";
  const path = input.url.split("?")[0] ?? "";
  if (!path.startsWith("/api/") || READS.has(path) || MACHINES.some((prefix) => path.startsWith(prefix))) return "none";
  return NARROW.get(`${input.method} ${input.routeUrl ?? path}`) ?? "all";
}

/**
 * Refused because the thing has changed meanwhile: nothing is written, and the person is told «обновилось» — so their rows are
 * waited for as after a write of their own (workboard/own-write.ts). Pure.
 */
export const refusedAsChanged = ({ method, statusCode }: Pick<AnsweredRequest, "method" | "statusCode">): boolean => statusCode === 409 && method !== "GET";
