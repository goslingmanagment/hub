import type { FanslyWriteCommandRecord, FanslyWriteStep, SyncAttemptRow } from "@agency_hub_core/db";
import { fanslyWritePermission, type FanslyWireId, type FanslyWritePermission } from "@agency_hub_core/fansly";

import type { OutcomeClass, OutcomeDecision } from "../../engine/errors.ts";

// The state machine of one Fansly write command (wall posts PR 6, spec §8.2):
//
//   queued ──admission (tx 1: attempt + fingerprint)──► sending
//   sending ──2xx the apply reads──────────────────────► answered
//   sending ──4xx carrying Fansly's own error──────────► rejected
//   sending ──anything else: no answer, a 5xx, a proxy's page, a crash
//             after the admission, an answer without the ids──► unknown
//   sending ──its attempt provably never left (aborted before the send)──► queued
//   queued ──a guard says no (a switch, the approval, the window), or its
//            transport can never build the request──► refused
//
// One attempt: a command is sent only from `queued`, and leaves `queued` only
// in the admission transaction of that one attempt. After a restart its
// attempt is closed `unknown` by the engine's recovery, and the command
// follows it to `unknown` — it is never planned again. A person decides an
// unknown one (spec §8.2).

/** The wire route of each step of a publication's chain (spec §5). */
export const FANSLY_WRITE_STEP_ROUTES: Readonly<Record<FanslyWriteStep, FanslyWireId>> = {
  upload_create: "publish.upload_create",
  upload_part: "publish.upload_part",
  upload_complete: "publish.upload_complete",
  upload_status: "publish.upload_status",
  account_media: "publish.account_media",
  account_media_bundle: "publish.account_media_bundle",
  post: "publish.post",
  story: "publish.story",
  post_cancel: "publish.post_cancel",
  post_delete: "publish.post_delete",
  album_create: "publish.vault_album_create",
  album_media: "publish.vault_album_media",
  album_rename: "publish.vault_album_rename",
  // A vault album read back once its media are added (0352, audit
  // 2026-11-04): the catalog's own read of an album's page, through the
  // page's browser as every read — no write, no new route.
  album_read: "vault.media",
  // An agent's new title of a page's vault album (0451): no publication.
  album_edit: "publish.vault_album_edit",
  // An agent's removal of cards from a page's vault album, and its delete of
  // an album (0477): no publication.
  album_media_remove: "publish.vault_album_media_remove",
  album_delete: "publish.vault_album_delete",
  // A page change's step (0463, page management): run by `manage.background`, never by the publications' module.
  manage_display_name: "manage.display_name",
  manage_profile_bio: "manage.profile_bio",
  manage_tag_add: "manage.tag_add",
  manage_tag_delete: "manage.tag_delete",
  manage_automated_create: "manage.automated_create",
  manage_automated_edit: "manage.automated_edit",
  manage_tier_edit: "manage.tier_edit",
  manage_tier_order: "manage.tier_order",
  manage_wall_save: "manage.wall_save",
  manage_wall_order: "manage.wall_order",
  manage_pin_add: "manage.pin_add",
  manage_pin_move: "manage.pin_move",
  manage_pin_remove: "manage.pin_remove",
};

/** Every route a write command sends: the registry entries' operations. */
export const FANSLY_WRITE_OPERATIONS: readonly FanslyWireId[] = Object.entries(FANSLY_WRITE_STEP_ROUTES)
  .filter(([step]) => !step.startsWith("manage_"))
  .map(([, route]) => route);

/** The routes a page change's steps send (0463): `manage.background`'s operations, never a publication's. */
export const FANSLY_MANAGE_STEP_OPERATIONS: readonly FanslyWireId[] = Object.entries(FANSLY_WRITE_STEP_ROUTES)
  .filter(([step]) => step.startsWith("manage_"))
  .map(([, route]) => route);

/** Whether a command's route may go at all: a write's once the stand verified
 *  its contract (`isSendable`); a vault album's read back is a read the
 *  engine already sends. */
export function fanslyStepSendable(step: FanslyWriteStep, isSendable: (spec: FanslyWireId) => boolean): boolean {
  return step === "album_read" || isSendable(FANSLY_WRITE_STEP_ROUTES[step]);
}

/** The page permission a step's request needs at its browser: a vault album's
 *  read back goes under the `create` it belongs to (as before page management);
 *  every write route — by `fanslyWritePermission`. */
export function fanslyStepPermission(step: FanslyWriteStep): FanslyWritePermission {
  return step === "album_read" ? "create" : fanslyWritePermission(FANSLY_WRITE_STEP_ROUTES[step]);
}

/** The steps that take back what Hub put on Fansly — a scheduled post off
 *  the schedule, a published post off the wall (0305): allowed while
 *  publishing is off (spec §8.4), never while the page is stopped. */
export const FANSLY_WITHDRAW_STEPS: readonly FanslyWriteStep[] = ["post_cancel", "post_delete"];

/** The publication's status while a step that takes a post back may go: a
 *  cancel's post is still in the schedule, a delete's out on the wall. */
export const FANSLY_WITHDRAW_STEP_STATUS: Readonly<Partial<Record<FanslyWriteStep, "scheduled" | "published">>> = {
  post_cancel: "scheduled",
  post_delete: "published",
};

/** The dispatch a step is a request of (0298, 0305). */
export function fanslyDispatchKindOfStep(step: FanslyWriteStep): "create" | "withdraw" | "delete" {
  if (step === "post_cancel") return "withdraw";
  if (step === "post_delete") return "delete";
  return "create";
}

/** The error class of an attempt refused as a write before it left
 *  (`not_sent:<refusal>`, engine/commit.ts) — with the write's confirmation's
 *  reason after it when Hub refused it at the check
 *  (`not_sent:write_refused:publishing_off`). */
export const WRITE_REFUSED_CLASS = "not_sent:write_refused";

function isWriteRefusedClass(errorClass: string | null): boolean {
  return errorClass === WRITE_REFUSED_CLASS || errorClass?.startsWith(`${WRITE_REFUSED_CLASS}:`) === true;
}

/** What comes next for a command, by its state and its one attempt. */
export type WriteCommandNext =
  /** Queued: the guard, then the request derived from the approval. */
  | { kind: "derive" }
  /** Its attempt never left: back to the queue — no send was made. */
  | { kind: "requeue"; reason: string }
  /** Its attempt never left because the page's browser would not let this
   *  very write go, or the engine no longer admitted it at the browser's
   *  check (`write_refused`, wall posts PR 7): the same request would be
   *  refused again — back to the queue and refused there, never sent. */
  | { kind: "refuse_not_sent"; reason: string }
  /** Its attempt may have reached Fansly and no answer will be read: never
   *  sent again. */
  | { kind: "settle_unknown"; reason: string }
  /** Its answer is captured and the apply is due (or was deferred). */
  | { kind: "await_apply" }
  /** Its attempt is still open (the engine's recovery closes it first). */
  | { kind: "await_attempt" }
  /** It is answered, rejected, unknown or refused: nothing more, ever. */
  | { kind: "closed" };

export function nextWriteStep(
  command: Pick<FanslyWriteCommandRecord, "state" | "attemptId">,
  attempt: Pick<SyncAttemptRow, "id" | "outcome" | "applyState" | "errorClass"> | null,
): WriteCommandNext {
  switch (command.state) {
    case "answered":
    case "rejected":
    case "unknown":
    case "refused":
      return { kind: "closed" };
    case "queued":
      return { kind: "derive" };
    case "sending":
      break;
  }
  if (attempt === null || command.attemptId === null || attempt.id !== command.attemptId) {
    // The attempt it was admitted under is not to be found: whether it left
    // cannot be known.
    return { kind: "settle_unknown", reason: "attempt_missing" };
  }
  switch (attempt.outcome) {
    case "admitted":
    case "sent":
      return { kind: "await_attempt" };
    case "aborted_before_send":
      if (isWriteRefusedClass(attempt.errorClass)) return { kind: "refuse_not_sent", reason: `not_sent:${attempt.errorClass}` };
      return { kind: "requeue", reason: `not_sent:${attempt.errorClass ?? "aborted_before_send"}` };
    case "response":
      if (attempt.applyState === "captured" || attempt.applyState === "deferred") return { kind: "await_apply" };
      // An applied answer settles the command in the same transaction; one
      // that was not applied (an error answer whose capture hook could not
      // settle it, a quarantined apply) is no answer Hub can read.
      return { kind: "settle_unknown", reason: `answer_not_applied:${attempt.applyState}` };
    default:
      // A transport error or a timeout after the send, an attempt the
      // recovery closed `unknown` (a crash between the admission and the
      // capture): it may have gone.
      return { kind: "settle_unknown", reason: `no_answer:${attempt.outcome}` };
  }
}

/** What an answer that is not a 2xx the apply reads makes of the command. */
export interface WriteAnswerVerdict {
  to: "rejected" | "unknown";
  reason: string;
  /** spec §8.3: a 401, 403 or 429 on a publishing request stops the page's
   *  publishing at once (the reason it is stopped with); null: it does not. */
  autostop: string | null;
}

const AUTOSTOP_STATUSES: ReadonlySet<number> = new Set([401, 403, 429]);

/**
 * The end of a write whose answer is not one to apply (spec §4, §8.2). Only a
 * client error that carries Fansly's own error envelope is Fansly's refusal
 * (`rejected`: nothing was created); a 5xx, a proxy's or a gateway's page, a
 * 2xx without the success envelope that is no Fansly error, and no answer at
 * all may hide a created post (`unknown`). Null: a 2xx the apply reads.
 */
export function writeAnswerVerdict(input: {
  errorClass: OutcomeClass;
  outcome: "response" | "transport_error" | "timeout";
  httpStatus: number | null;
  fanslyErrorEnvelope: boolean;
}): WriteAnswerVerdict | null {
  if (input.errorClass === "ok") return null;
  const status = input.httpStatus;
  const autostop = status !== null && AUTOSTOP_STATUSES.has(status) ? `fansly_http_${status}` : null;
  if (input.outcome !== "response" || status === null) return { to: "unknown", reason: `no_answer:${input.outcome}`, autostop: null };
  if (input.fanslyErrorEnvelope && status >= 400 && status <= 499) return { to: "rejected", reason: `fansly_http_${status}`, autostop };
  if (input.fanslyErrorEnvelope && status >= 200 && status <= 299) return { to: "rejected", reason: "fansly_unsuccessful", autostop };
  return { to: "unknown", reason: `answer_${input.errorClass}:${status}`, autostop };
}

/**
 * The engine's decision on a write's outcome, as a write needs it: a 2xx
 * goes to the apply; anything else never re-reads the row on a breaker's
 * ladder — the work is due again at once, and its next plan settles the
 * command from the attempt (unless the capture hook already did, and closed
 * it). The page's and the route's holds stay as decided: a 401 still holds
 * the page, a 429 its route.
 */
export function writeOutcomeDecision(decision: OutcomeDecision): OutcomeDecision {
  if (decision.work.action === "apply") return decision;
  return {
    ...decision,
    subjectBreaker: null,
    work: { action: "reopen", dueAt: null, waitingReason: null, waitingUntil: null },
  };
}
