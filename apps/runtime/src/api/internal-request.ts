import { randomBytes, timingSafeEqual } from "node:crypto";

/**
 * A request the process makes to itself (`server.inject`: Workboard's page that comes with its first answers) carries this
 * header with a secret born with the process: it is on nobody's machine and in no log. It buys one thing — no two lines
 * of the request log for each part; what the request may read is decided by its cookie, as for any other.
 */
export const INTERNAL_REQUEST_HEADER = "x-hub-internal";
const secret = randomBytes(24).toString("hex");

export const internalRequestHeaders = (): Record<string, string> => ({ [INTERNAL_REQUEST_HEADER]: secret });

export function isInternalRequest(headers: Record<string, string | string[] | undefined>): boolean {
  const given = headers[INTERNAL_REQUEST_HEADER];
  return typeof given === "string" && given.length === secret.length && timingSafeEqual(Buffer.from(given), Buffer.from(secret));
}
