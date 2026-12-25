import { readWbUnanswered } from "@agency_hub_core/db";
import { wbCursorOf, type WbCursor, type WbLane } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { isAgentPrincipal, isOwnerAgentPrincipal, type AuthPrincipal, type HumanAuthPrincipal } from "../services/auth.ts";
import { WB_KINDS } from "./registry.ts";
import { sessionKeyOf, type WorkboardFeed } from "./stream.ts";

/** The answer of a write waits this long for the rows it changed; the projector gathers marks for 150 ms at most. */
const WAIT_MS = 300;
/** A frame that holds no rows cannot mark what is not there yet: it is waited for longer. */
const NO_ROWS_WAIT_MS = 1_000;
/** Between two looks when no lane says anything: the last marks may change no row. */
const LOOK_MS = 40;
/** The database's clock and this process's. */
const CLOCKS_MS = 50;

/** The tables whose marks a lane takes at once. Others gather for seconds, or move no row at all: no answer waits for them. */
const AT_ONCE = WB_KINDS.flatMap((kind) => kind.inputs.flatMap((input) => (input.table !== undefined && (input.coalesceMs ?? 0) === 0 ? [{ lane: kind.lane, src: input.table }] : [])));

/** Reads, though a POST keeps their words out of the address; and how long the screens took, which no row is made of. */
const READS = new Set(["/api/v2/spenders:batch", "/api/v1/team/shift-review/search", "/api/v1/auth/sso/check", "/api/v1/workboard/speed"]);

/**
 * Whether this answer waits for the rows: something is written, or refused because the thing has changed meanwhile — the
 * person is told «обновилось», and what they see next is to be the new one. Pure.
 */
export function waitsForRows({ method, statusCode, url }: { method: string; statusCode: number; url: string }): boolean {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  return statusCode === 409 || (statusCode >= 200 && statusCode < 300 && !READS.has(url.split("?")[0]!));
}

/**
 * A ChatGoose with a frame for every screen (to 3.34.3) holds no rows and hears no stream, yet its screens are answered from
 * the rows, and are read again right after a press. Goes with the last of them, as `shared/frame/live.ts` in Workboard does.
 */
export const holdsNoRows = (feed: Pick<WorkboardFeed, "hears">, principal: HumanAuthPrincipal): boolean =>
  principal.authMethod !== "session" && !feed.hears(sessionKeyOf(principal));

/**
 * Whoever writes from Workboard sees their own write: the answer leaves once the rows it changed are computed, and says up
 * to which cursor they are. `pending` — they are not yet: the tab marks what it wrote until its own cursor comes there.
 *
 * What the request wrote is not asked of its transactions: every mark made since it began is waited for, its own among them.
 * A few of somebody else's cost milliseconds; a handler that had to say what it wrote could forget to. The sales of a day
 * are computed apart and take longer than an answer may wait: until then the rows made of them say so themselves.
 *
 * Null — nobody waits: a ChatGoose without the rows, but for a step of a custom order (its report is read from the tables).
 */
export async function awaitOwnWrite(
  app: AppContext, feed: Pick<WorkboardFeed, "changed" | "hears">, principal: AuthPrincipal | null | undefined, { url, tookMs }: { url: string; tookMs: number },
): Promise<{ cursor: WbCursor; pending: boolean } | null> {
  if (!principal || isAgentPrincipal(principal) || isOwnerAgentPrincipal(principal)) return null;
  const noRows = holdsNoRows(feed, principal);
  if (noRows && !url.startsWith("/api/v1/custom-orders")) return null;
  const until = Date.now() + (noRows ? NO_ROWS_WAIT_MS : WAIT_MS);
  let left = await readWbUnanswered(app.db, { since: new Date(Date.now() - tookMs - CLOCKS_MS), of: AT_ONCE });
  while (left.marks.length > 0 && Date.now() < until) {
    await feed.changed(Math.min(LOOK_MS, until - Date.now()));
    left = await readWbUnanswered(app.db, { ids: left.marks.map((mark) => mark.id) });
  }
  // The rows still to come are of the next revision of their lane, at the soonest.
  const behind = (lane: WbLane) => (left.marks.some((mark) => mark.lane === lane) ? 1 : 0);
  return { cursor: wbCursorOf({ chat: left.revs.chat + behind("chat"), work: left.revs.work + behind("work") }), pending: left.marks.length > 0 };
}
