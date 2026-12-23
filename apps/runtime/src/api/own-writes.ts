/**
 * Which answers say that this process wrote something Workboard may show: the api's memory (services/read-memo.ts) is
 * dropped before such an answer leaves, so whoever wrote reads their own write next. Everything a person or an agent
 * changes is one, whatever it is: a list of «which write touches which screen» would be wrong one day. Left out is what
 * comes every few seconds from machines — a screen notices those by the database's fingerprint, within two seconds — and
 * reads that are a POST only to keep their words out of the address.
 */
const MACHINES = ["/api/v1/client/", "/api/v1/ingest/", "/api/v1/ofapi/", "/api/v1/ai/gateway/", "/api/v1/diag/"];
const READS = new Set(["/api/v2/spenders:batch", "/api/v1/team/shift-review/search", "/api/v1/auth/sso/check"]);

export function isOwnWrite(input: { method: string; statusCode: number; url: string }): boolean {
  if (input.method === "GET" || input.method === "HEAD" || input.method === "OPTIONS") return false;
  if (input.statusCode < 200 || input.statusCode >= 300) return false;
  const path = input.url.split("?")[0] ?? "";
  return path.startsWith("/api/") && !READS.has(path) && !MACHINES.some((prefix) => path.startsWith(prefix));
}
