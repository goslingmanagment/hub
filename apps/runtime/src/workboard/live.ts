import type { WorkboardLiveResponse } from "@agency_hub_core/contracts";
import { readWbKinds } from "@agency_hub_core/db";
import { topicsOfKinds, WB_TOPICS, WB_TOPICS_OF, type WbCursor, type WbEvent } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import type { HumanAuthPrincipal } from "../services/auth.ts";
import { ServiceUnavailableError } from "../services/errors.ts";
import { wbRightsOf } from "./reader.ts";
import { WB_KINDS } from "./registry.ts";
import { filled, servedFromRows } from "./rows-read.ts";
import { listenOnce, type WbListenerAsk, type WorkboardFeed } from "./stream.ts";
import { wbViewerOf } from "./viewer.ts";

/**
 * «What changed» (services/workboard-live.ts) said by the rows, for a page from before the stream and the released
 * extension: the topics of the kinds whose rows changed for THIS reader since their cursor. It answers what the print of
 * the database does, by the same waits, and from the same rows the reads behind it are given from.
 */

/** `r~<epoch>~<rights>~<cursor of the rows>`: one of another shape, or of other rights, reads as «everything changed». */
const LIVE_CURSOR = /^r~([\w.-]+)~([0-9a-f]+)~(c:\d+\.w:\d+)$/;

export interface LiveAsk {
  /** Whose waits are counted together. */
  session: string;
  since: string | undefined;
  waitMs: number;
  signal: AbortSignal;
}

/** Null — the reader is not answered from the rows, or a kind that says something here is not computed yet. */
export async function liveFromRows(app: AppContext, feed: WorkboardFeed, principal: HumanAuthPrincipal, ask: LiveAsk): Promise<WorkboardLiveResponse | null> {
  if (!await servedFromRows(app, principal)) return null;
  const [states, viewer] = await Promise.all([readWbKinds(app.db), wbViewerOf(app, principal)]);
  if (!WB_KINDS.every(({ kind }) => WB_TOPICS_OF[kind].length === 0 || filled(states, { kind }))) return null;

  const rights = wbRightsOf(viewer, []);
  const reader = { viewer, only: null };
  const listen = (from: WbListenerAsk["from"], waitMs: number) => listenOnce(feed, {
    session: ask.session, logins: [principal.user.id], reader, from,
    // As of the request: it lasts for seconds, and the next one asks for the rights again.
    check: () => Promise.resolve(reader),
  }, waitMs, ask.signal);
  const answer = (epoch: string, cursor: WbCursor, changed: WorkboardLiveResponse["changed"]): WorkboardLiveResponse =>
    ({ cursor: `r~${epoch}~${rights}~${cursor}`, changed, build: feed.build });

  const known = ask.since === undefined ? null : LIVE_CURSOR.exec(ask.since);
  if (known !== null && known[2] === rights) {
    const heard = await listen({ epoch: known[1], cursor: known[3] }, feed.hasRoom(ask.session) ? ask.waitMs : 0);
    if (heard.cursor !== null) return answer(known[1]!, heard.cursor, topicsOfKinds(heard.events.flatMap((event) => (event.t === "rows" ? event.changes.map((change) => change.k) : []))));
    // The process is leaving: they ask the next one from where they are.
    if (heard.events.at(-1)?.t === "bye") return { cursor: ask.since!, changed: [], build: feed.build };
  }
  const { events, cursor } = await listen({}, 0);
  const hello = events.find((event): event is Extract<WbEvent, { t: "hello" }> => event.t === "hello");
  if (hello === undefined || cursor === null) throw new ServiceUnavailableError("What changed is not known right now", { reason: "live_unavailable" });
  return answer(hello.epoch, cursor, ask.since === undefined ? [] : [...WB_TOPICS]);
}
