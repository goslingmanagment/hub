import type { WorkboardLiveQuery, WorkboardLiveResponse } from "@agency_hub_core/contracts";
import { readWbKinds } from "@agency_hub_core/db";
import { topicsOfKinds, WB_TOPICS, WB_TOPICS_OF, type WbCursor, type WbEvent } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import type { HumanAuthPrincipal } from "../services/auth.ts";
import { RowsNotReadyError, ServiceUnavailableError } from "../services/errors.ts";
import { wbRightsOf } from "./reader.ts";
import { WB_KINDS } from "./registry.ts";
import { filled } from "./rows-read.ts";
import { listenOnce, sessionKeyOf, type WbListenerAsk, type WorkboardFeed } from "./stream.ts";
import { wbViewerOf } from "./viewer.ts";

/**
 * «What changed» (`workboardLive`, `shiftReportLive`) for a page from before the stream and the released extension: the
 * topics of the kinds whose rows changed for THIS reader since their cursor, from the same rows the reads behind it are
 * given from. The tab itself listens to the rows (`workboardStream`).
 */

/** `r~<epoch>~<rights>~<cursor of the rows>`: one of another shape, or of other rights, reads as «everything changed». */
const LIVE_CURSOR = /^r~([\w.-]+)~([0-9a-f]+)~(c:\d+\.w:\d+)$/;

/** The two doors' one handler. */
export async function readWorkboardLive(
  app: AppContext, feed: WorkboardFeed, principal: HumanAuthPrincipal, query: WorkboardLiveQuery, signal: AbortSignal,
): Promise<WorkboardLiveResponse> {
  // The browser's own figure of its first numbers: one line of the log, nobody named.
  if (query.open !== undefined) app.logger.info({ openMs: query.open }, "Workboard opened");
  // The first number may be a side read. Keep time to the actual shift rows separate, only for chatters.
  if (query.journal !== undefined && query.journalMs !== undefined && principal.authMethod === "session"
    && principal.user.role === "chatter" && principal.previewOwnerId === undefined) {
    app.logger.info({ journal: query.journal, journalMs: query.journalMs }, "Workboard chatter journal painted");
  }

  const [states, viewer] = await Promise.all([readWbKinds(app.db), wbViewerOf(app, principal)]);
  if (!WB_KINDS.every(({ kind }) => WB_TOPICS_OF[kind].length === 0 || filled(states, kind))) throw new RowsNotReadyError();
  const session = sessionKeyOf(principal);
  const rights = wbRightsOf(viewer, []);
  const reader = { viewer, only: null };
  const listen = (from: WbListenerAsk["from"], waitMs: number) => listenOnce(feed, {
    session, logins: [principal.user.id], reader, from,
    // As of the request: it lasts for seconds, and the next one asks for the rights again.
    check: () => Promise.resolve(reader),
  }, waitMs, signal);
  const answer = (epoch: string, cursor: WbCursor, changed: WorkboardLiveResponse["changed"]): WorkboardLiveResponse =>
    ({ cursor: `r~${epoch}~${rights}~${cursor}`, changed, build: feed.build });

  const known = query.since === undefined ? null : LIVE_CURSOR.exec(query.since);
  if (known !== null && known[2] === rights) {
    const heard = await listen({ epoch: known[1], cursor: known[3] }, feed.hasRoom(session) ? query.wait * 1_000 : 0);
    if (heard.cursor !== null) return answer(known[1]!, heard.cursor, topicsOfKinds(heard.events.flatMap((event) => (event.t === "rows" ? event.changes.map((change) => change.k) : []))));
    // The process is leaving: they ask the next one from where they are.
    if (heard.events.at(-1)?.t === "bye") return { cursor: query.since!, changed: [], build: feed.build };
  }
  const { events, cursor } = await listen({}, 0);
  const hello = events.find((event): event is Extract<WbEvent, { t: "hello" }> => event.t === "hello");
  if (hello === undefined || cursor === null) throw new ServiceUnavailableError("What changed is not known right now", { reason: "live_unavailable" });
  return answer(hello.epoch, cursor, query.since === undefined ? [] : [...WB_TOPICS]);
}
