import type { Dispatcher } from "undici";

// The send check of a Fansly request: it runs synchronously right before the
// request headers are written, for ONE physical request. The Sync Engine admits
// by its pacer and answers with the refusals below; the wire layer's own send
// composes the check onto its dispatcher (`composeFanslySendCheck`), so a second
// dispatch of one admission (a redirect hop, undici's hidden 421 re-send) is
// refused there and zero bytes reach the origin.

/** Who sent. A closed vocabulary, mirrored by the CHECK on
 *  `fansly_send_log.source` (migration 0225, widened by
 *  `*_fansly_public_lookup_egress.sql`): the journal keeps the rows of the
 *  deleted legacy senders. `onboarding` and `credentials_verify` (the identity
 *  check of a session without a page) and `public_lookup` (the session-less
 *  public account reader, arena "vanished chat" R5: `page_id` null, no
 *  session) are the ones still written. */
export const FANSLY_SEND_SOURCES = [
  "sync_stream",
  "ws_hint",
  "ai_accelerator",
  "targeted_backfill",
  "ai_fast_lane",
  "account_me_api",
  "account_me_cli",
  "endpoint_probe",
  "replay_probe",
  "alias_backfill",
  "onboarding",
  "credentials_verify",
  "media_download",
  "ws_connect",
  "binding_preflight",
  "ws_probe",
  "public_lookup",
] as const;
export type FanslySendSource = (typeof FANSLY_SEND_SOURCES)[number];

export const FANSLY_SEND_OUTCOMES = [
  "response",
  "transport_error",
  "timeout",
  "aborted_before_send",
  "confirmed_terminated",
] as const;
export type FanslySendOutcome = (typeof FANSLY_SEND_OUTCOMES)[number];

/** Why a send check refused a dispatch. The first three are every admission's;
 *  `pace` (closer than S × (1 + u) to the previous send) and `takeover_floor`
 *  (before the first-send floor after an ownership takeover) are the Sync
 *  Engine pacer's, which reuses this check contract (`composeFanslySendCheck`).
 *  The last four are a page browser's (Project Browser, plan §3.2, spec §6):
 *  `session_mismatch` — the site's live session is not the one the request
 *  was prepared for, `credentials_changed` — the page's stored credentials
 *  (its account, its proxy) changed since it was prepared, `generation_stale`
 *  — the browser serves a newer owner of the page, `transport_unavailable` —
 *  the browser could not take the request at all (no link, not ready).
 *  `write_not_sendable` — a write (wall posts PR 6) on a sender that sends
 *  none: the process's own HTTP client sends only GETs, a write goes through
 *  the page's browser alone. `write_refused` — a write the page's browser
 *  would not let go (off its open paths, without its permission, not the
 *  request fingerprinted), or one the engine no longer admitted at the
 *  browser's check (wall posts PR 7). `memo_stale` — a management write
 *  (page management, protocol minor 11) whose fresh read the page's browser no
 *  longer holds, or never saw: read the page again and derive it anew. Nothing
 *  left in any of them. */
export type FanslySendRefusalReason =
  | "lease_inactive"
  | "lease_used"
  | "send_deadline_passed"
  | "pace"
  | "takeover_floor"
  | "session_mismatch"
  | "credentials_changed"
  | "generation_stale"
  | "transport_unavailable"
  | "write_not_sendable"
  | "write_refused"
  | "memo_stale";

/** A dispatch the send check refused. Nothing was written to the
 *  socket for it. */
export class FanslySendRefusedError extends Error {
  constructor(readonly reason: FanslySendRefusalReason) {
    super(`Fansly send refused by the page send guard (${reason})`);
    this.name = "FanslySendRefusedError";
  }
}

/** The synchronous check run when the transport is about to write the request
 *  headers. Returns the refusal, or null when the request may go. */
export type FanslySendCheck = () => FanslySendRefusedError | null;

/**
 * Compose `check` onto `dispatcher`. `onRequestStart` is called by undici
 * immediately before the request headers are written, after the connection and
 * any proxy tunnel are up; aborting there writes nothing. Every physical
 * dispatch passes through here, including redirect hops and undici's internal
 * re-sends. The returned dispatcher is a view of `dispatcher` — closing it
 * closes the underlying one, so callers never close it.
 */
export function composeFanslySendCheck(dispatcher: Dispatcher, check: FanslySendCheck): Dispatcher {
  return dispatcher.compose((dispatch) => (options, handler) => dispatch(options, {
    onRequestStart(controller, context) {
      const refusal = check();
      if (refusal) {
        controller.abort(refusal);
        return;
      }
      handler.onRequestStart?.(controller, context);
    },
    onRequestUpgrade(controller, statusCode, headers, socket) {
      handler.onRequestUpgrade?.(controller, statusCode, headers, socket);
    },
    onResponseStart(controller, statusCode, headers, statusMessage) {
      handler.onResponseStart?.(controller, statusCode, headers, statusMessage);
    },
    onResponseData(controller, chunk) {
      handler.onResponseData?.(controller, chunk);
    },
    onResponseEnd(controller, trailers) {
      handler.onResponseEnd?.(controller, trailers);
    },
    onResponseError(controller, error) {
      handler.onResponseError?.(controller, error);
    },
  }));
}

/** Whether `error` (or anything in its cause chain) is a send-guard refusal.
 *  Matched by name, so a refusal from another copy of this module counts. */
export function findFanslySendRefusal(error: unknown): FanslySendRefusedError | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current instanceof Error && !seen.has(current)) {
    if (current.name === "FanslySendRefusedError" && "reason" in current) {
      return current as FanslySendRefusedError;
    }
    seen.add(current);
    current = current.cause;
  }
  return null;
}
