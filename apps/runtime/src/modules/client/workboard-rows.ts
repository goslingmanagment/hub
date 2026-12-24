import { routeSchemas, type WorkboardRowsResponse, type WorkboardStreamResponse } from "@agency_hub_core/contracts";
import type { WbScope } from "@agency_hub_core/shared";
import type { FastifyReply, FastifyRequest } from "fastify";

import { brotliAnswer } from "../../api/brotli.ts";
import { replyAbortSignal } from "../../services/analytics-budget.ts";
import { AppError, UnauthorizedError } from "../../services/errors.ts";
import { PREVIEW_HEADER, previewPrincipal } from "../../services/workboard-preview.ts";
import { readRowsAnswer } from "../../workboard/portions.ts";
import { wbReaderOf, type WbReader } from "../../workboard/reader.ts";
import { listenOnce, sessionKeyOf, type WbListenerAsk } from "../../workboard/stream.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";

/** A reader who takes nothing off the wire: they come back and go on from their cursor. */
const UNREAD_MAX = 1_000_000;
const NO_ROOM_RETRY_MS = 5_000;

/** Workboard's rows and their stream (contracts, routes-workboard-rows.ts). */
export function registerWorkboardRowRoutes(server: ApiServer, { appContext, auth, feed }: ApiModuleContext) {
  /** The same sign-in asked again while the stream lasts, as a request of this moment would be. */
  async function readerNow(request: FastifyRequest, ask: { scope: WbScope }): Promise<WbReader | "refused" | "signed_out"> {
    const chatter = request.headers[PREVIEW_HEADER];
    try {
      const signedIn = await auth.requirePrincipal({ headers: request.headers, cookies: request.cookies });
      return await wbReaderOf(appContext, chatter === undefined ? signedIn : await previewPrincipal(appContext, signedIn, Number(chatter)), ask);
    } catch (error) {
      if (error instanceof UnauthorizedError) return "signed_out";
      if (error instanceof AppError && error.statusCode < 500) return "refused";
      throw error;
    }
  }

  server.get("/api/v1/workboard/rows", {
    schema: routeSchemas.workboardRows, onSend: brotliAnswer,
  }, async (request): Promise<WorkboardRowsResponse> => {
    const reader = await wbReaderOf(appContext, await auth.requirePrincipal(request), request.query);
    return readRowsAnswer(appContext, reader, request.query, feed.build, new Date());
  });

  // Open for as long as a tab is, and opened anew after every break: a line of the log each would drown the rest.
  server.get("/api/v1/workboard/stream", {
    schema: routeSchemas.workboardStream, logLevel: "warn",
  }, async (request, reply): Promise<WorkboardStreamResponse> => {
    const principal = await auth.requirePrincipal(request);
    const { wait, ...from } = request.query;
    const session = sessionKeyOf(principal);
    const ask: Omit<WbListenerAsk, "tell" | "end" | "brief"> = {
      session, from, reader: await wbReaderOf(appContext, principal, from), check: () => readerNow(request, from),
      logins: [principal.user.id, ...(principal.previewOwnerId === undefined ? [] : [principal.previewOwnerId])],
    };
    const streams = request.method === "GET" && request.headers.accept?.includes("text/event-stream") === true;
    const room = (!streams && wait === 0) || feed.hasRoom(session);
    if (streams && room) {
      const sink = eventStream(reply);
      const leave = await feed.join({ ...ask, ...sink, brief: false });
      reply.raw.on("close", leave);
      if (reply.raw.destroyed) leave();
      return reply as never;
    }
    const closed = replyAbortSignal(reply);
    try {
      const { events, cursor } = await listenOnce(feed, ask, room ? wait * 1_000 : 0, closed.signal);
      // Too many of one session, or of everybody: they come back later, not at once.
      return { events: cursor === null ? events : [...events, feed.beat(cursor), ...(room ? [] : [{ t: "bye" as const, retryMs: NO_ROOM_RETRY_MS }])] };
    } finally {
      closed.dispose();
    }
  });
}

/** Frames as `text/event-stream`. The answer begins with the first of them: until then a refusal is an ordinary one. */
function eventStream(reply: FastifyReply): Pick<WbListenerAsk, "tell" | "end"> {
  const { raw } = reply;
  let cursor = "";
  return {
    tell(event) {
      if (raw.destroyed) return;
      if (!raw.headersSent) {
        reply.hijack();
        raw.writeHead(200, {
          ...reply.getHeaders() as Record<string, string>,
          "content-type": "text/event-stream; charset=utf-8", "cache-control": "private, no-store, no-transform", "x-accel-buffering": "no",
        });
      }
      if (raw.writableLength > UNREAD_MAX) {
        raw.destroy();
        return;
      }
      if ("cursor" in event) cursor = event.cursor;
      raw.write(`${cursor === "" ? "" : `id: ${cursor}\n`}event: ${event.t}\ndata: ${JSON.stringify(event)}\n\n`);
    },
    end: () => { raw.end(); },
  };
}
