// Fansly Sync Engine, step 1 "Оверлей" (plan §7.1–7.3, §7.7, §15 step 1).
//
// A captured socket frame (observation + pending decode receipt, committed by
// the B0 receiver) is applied here in ONE transaction: the overlay rows of
// `dm_live_messages`, one deliverable `message.live_observed` domain event per
// newly visible message (NOTIFY `domain_events_appended` fires at commit, so
// SSE v2 delivers it), and the receipt's ack (`live_state`). The ack never
// commits without the overlay and the event, and neither commits without the
// ack. One function drives every path — right after capture, at start and on
// the worker timer — and it is idempotent per receipt (only `pending` receipts
// are taken, `for update skip locked`) and per message (the overlay keys on
// the Fansly message id; the event dedups on `ws-msg:v1:<id>`). A transient
// failure leaves the receipt pending for the next path; a frame the database
// refuses the same way on every retry (a data error) is acked as debt, so no
// receipt stays pending forever.
//
// Step 1 boundaries: apply creates no work and makes no HTTP request; it
// writes no legacy store and no money (plan §7.3, owner decision №7). The
// event is NOT a `message_archive` projection input (MESSAGE_EVENT_TYPES does
// not list it), so the archive stays REST-confirmed only. A deletion is a
// sticky mark on the overlay row in the same transaction; nothing clears it.
//
// The Sync Engine routes a receipt's demand through the optional post-ack
// hook (`afterAck`, design §6.3, I18): it runs in the apply's outer
// transaction right after the ack, on every path that acks, so the demand
// commits exactly when the ack does and is routed exactly once, whichever
// driver wins the receipt. A path that does not ack (`not_pending`) never
// runs it. A hook that throws rolls the whole apply back: the receipt stays
// pending for the next driver.

import { sql, type SQL } from "drizzle-orm";
import {
  decodeFanslyWsCapture,
  decodeFanslyWsLiveFrame,
  FANSLY_DM_MESSAGE_SYNC_EXCLUDED_REASON_KEY,
  FANSLY_WS_CAPTURE_KIND,
  FANSLY_WS_LIVE_DECODER_VERSION,
  FANSLY_WS_LIVE_FIELD,
  normalizeDmMessageText,
  wsObject,
  type FanslyWsLiveMessage,
} from "@agency_hub_core/shared";

import type { Database } from "../../client.ts";
import { capturePayloadRefFromColumns, type CapturePayloadRef } from "../capture-payloads.ts";
import { appendDomainEventsInTransaction, type DomainEventInput } from "../domain-events.ts";
import { openChatUnavailabilitySql } from "./chat-unavailability.ts";
import type { SyncPageMode } from "./pages.ts";

/** Deliverable (SSE v2), never projection-only, never an archive input. */
export const FANSLY_WS_LIVE_OBSERVED_EVENT = "message.live_observed";
export const FANSLY_WS_LIVE_EVENT_SCHEMA_VERSION = 1;

export type FanslyWsLiveState = "applied" | "debt" | "skipped";

export interface FanslyWsLiveApplyCounts {
  /** Messages this apply made visible (not a repeat, not already deleted). */
  created: number;
  /** Deletion marks this apply set (sticky; a repeated mark counts once). */
  deleted: number;
  /** Message items without a required field, past the decoder bound, or (on
   * a `dataError`) in a frame the database refused. */
  invalid: number;
  /** `message.live_observed` events appended (dedup hits excluded). */
  events: number;
}

export type FanslyWsLiveApplyResult =
  | ({ status: FanslyWsLiveState } & FanslyWsLiveApplyCounts)
  /** The database refused the frame's writes with an error every retry would
   * hit (`dataError` is its SQLSTATE): they are rolled back and the receipt is
   * acked as debt, so it never stays pending and never wedges the replay. */
  | ({ status: "debt"; dataError: string } & FanslyWsLiveApplyCounts)
  /** Already acked, or another applier holds the receipt right now. */
  | { status: "not_pending" };

export interface FanslyWsLivePayloadSource {
  payload: unknown;
  payloadRef: CapturePayloadRef | null;
}

/** Reads a receipt's raw observation body through the caller's payload seam,
 * on the apply transaction. Returns null when the body is permanently gone
 * (the receipt becomes debt); throws on a transient failure, which rolls the
 * attempt back and leaves the receipt pending. */
export type FanslyWsLivePayloadResolver = (
  db: Database,
  observationId: number,
  source: FanslyWsLivePayloadSource,
) => Promise<unknown>;

/** What the post-ack hook learns about the receipt it was called for. */
export interface FanslyWsLiveAckedReceipt {
  pageId: number;
  observationId: number;
  receivedAt: Date;
  /** The page's own Fansly account id the frame was captured under. */
  ownRef: string | null;
  /** The raw frame; null when the raw was unreachable (nothing to route). */
  frame: string | null;
  liveState: FanslyWsLiveState;
}

/** Runs in the apply's outer transaction right after the ack (see the module
 * header). It must not commit, roll back or touch the receipt. */
export type FanslyWsLiveAfterAck = (tx: Database, receipt: FanslyWsLiveAckedReceipt) => Promise<void>;

/** Lock waits (the account's event counter, an overlay row) end the attempt
 * instead of holding a pool connection; the receipt stays pending. */
const APPLY_STATEMENT_TIMEOUT = "5s";

/** Parity's first look, 30 s after the row became visible; REST polling is
 * minutes, so most rows are confirmed on a later look. */
const CONFIRM_FIRST_CHECK = "30 seconds";

type LiveOperation =
  | { kind: "create"; messageId: string; message: FanslyWsLiveMessage }
  | { kind: "delete"; messageId: string; groupId: string | null };

function emptyCounts(): FanslyWsLiveApplyCounts {
  return { created: 0, deleted: 0, invalid: 0, events: 0 };
}

/** The SQLSTATE of an error the same frame would hit on every retry: a data
 * exception (class 22: an escape jsonb refuses, a NUL in text, a value past a
 * column's range) or a check violation. Anything else (a statement timeout,
 * a lock, a lost connection, an injected failure) is transient: null. The
 * driver error sits under the query wrapper's `cause`. */
function deterministicDataError(error: unknown): string | null {
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
      return code.startsWith("22") || code === "23514" ? code : null;
    }
    current = current.cause;
  }
  return null;
}

/**
 * Apply one captured frame to the live overlay. See the module header for the
 * contract. `resolvePayload` is the runtime payload seam; without it only an
 * inline body is read.
 */
export async function applyFanslyWsLiveReceipt(
  db: Database,
  input: {
    observationId: number;
    resolvePayload?: FanslyWsLivePayloadResolver;
    afterAck?: FanslyWsLiveAfterAck;
  },
): Promise<FanslyWsLiveApplyResult> {
  return db.transaction(async (tx): Promise<FanslyWsLiveApplyResult> => {
    const database = tx as unknown as Database;
    await database.execute(sql`select set_config('statement_timeout', ${APPLY_STATEMENT_TIMEOUT}, true)`);
    const locked = await database.execute<{
      page_id: string;
      received_at: Date | string;
      found: boolean;
      native_account_ref: string | null;
      payload: unknown;
      bucket: string | null;
      object_id: string | null;
    }>(sql`
      select r.page_id::text as page_id, r.received_at, o.id is not null as found,
        o.native_account_ref, o.payload, to_char(o.payload_bucket_month, 'YYYY-MM-DD') as bucket,
        o.payload_object_id::text as object_id
      from fansly_ws_decode_receipts r
      left join observations o on o.id = r.observation_id and o.received_at = r.received_at
      where r.observation_id = ${input.observationId} and r.live_state = 'pending'
      for update of r skip locked
    `);
    const row = locked.rows[0];
    if (!row) return { status: "not_pending" };
    const pageId = Number(row.page_id);
    const receivedAt = new Date(row.received_at);
    const acked = async (frame: string | null, liveState: FanslyWsLiveState) => {
      if (input.afterAck === undefined) return;
      await input.afterAck(database, {
        pageId, observationId: input.observationId, receivedAt, ownRef: row.native_account_ref, frame, liveState,
      });
    };

    let frame: string | null = null;
    if (row.found) {
      const source = { payload: row.payload, payloadRef: capturePayloadRefFromColumns(row.bucket, row.object_id) };
      const payload = input.resolvePayload
        ? await input.resolvePayload(database, input.observationId, source)
        : source.payload;
      const envelope = wsObject(payload);
      frame = envelope?.codec === FANSLY_WS_CAPTURE_KIND && typeof envelope.frame === "string" ? envelope.frame : null;
    }
    if (frame === null) {
      // Tiered or otherwise unreachable raw: nothing to apply ever.
      await ackReceipt(database, input.observationId, "debt", null);
      await acked(null, "debt");
      return { status: "debt", ...emptyCounts() };
    }

    const live = decodeFanslyWsLiveFrame(frame);
    let invalid = 0;
    const operations: LiveOperation[] = [];
    for (const item of live.items) {
      if (item.kind === "invalid" || item.kind === "limit") invalid += 1;
      else if (item.kind === "message_created") {
        operations.push({ kind: "create", messageId: item.message.id, message: item.message });
      } else if (item.kind === "message_deleted") {
        operations.push({ kind: "delete", messageId: item.messageId, groupId: item.groupId });
      }
    }
    // One lock order for every applier: by message id, then a deletion before
    // a create of the same message (a message deleted in the very frame that
    // creates it was never visible, so it is no news). Two batch frames naming
    // the same messages in different orders cannot deadlock.
    operations.sort((a, b) => a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1
      : a.kind === b.kind ? 0 : a.kind === "delete" ? -1 : 1);
    const nodes = decodeFanslyWsCapture(frame);

    let result: FanslyWsLiveApplyResult;
    try {
      // The frame's writes and its ack run in a savepoint (`tx` is already a
      // transaction), so a refusal that every retry would hit rolls back only
      // them: the receipt, still locked, is then acked as debt below instead
      // of staying pending forever and holding the replay's head.
      result = await tx.transaction((savepoint) => applyOperations(savepoint as unknown as Database, {
        observationId: input.observationId, pageId, receivedAt, ownRef: row.native_account_ref,
        decoderVersion: live.decoderVersion, operations, invalid, nodes,
      }));
    } catch (error) {
      const dataError = deterministicDataError(error);
      if (dataError === null) throw error;
      // No overlay row and no event of this frame survive; the ack does.
      await ackReceipt(database, input.observationId, "debt", nodes);
      await acked(frame, "debt");
      return { status: "debt", ...emptyCounts(), invalid: invalid + operations.length, dataError };
    }
    // The savepoint acked the receipt; the hook runs after it, outside the
    // savepoint, so the demand commits with the ack.
    if (result.status === "applied" || result.status === "skipped" || result.status === "debt") {
      await acked(frame, result.status);
    }
    return result;
  });
}

/** The frame's overlay rows, events and ack (the savepoint body above). */
async function applyOperations(database: Database, input: {
  observationId: number;
  pageId: number;
  receivedAt: Date;
  ownRef: string | null;
  decoderVersion: number;
  operations: readonly LiveOperation[];
  invalid: number;
  nodes: ReturnType<typeof decodeFanslyWsCapture>;
}): Promise<FanslyWsLiveApplyResult> {
  const { pageId, receivedAt } = input;
  const counts = { ...emptyCounts(), invalid: input.invalid };
  const events: DomainEventInput[] = [];
  for (const operation of input.operations) {
    if (operation.kind === "create") {
      const message = operation.message;
      const createdAt = new Date(message.createdAtMs);
      const sentByPage = input.ownRef ? message.senderId === input.ownRef : null;
      const visible = await upsertCreated(database, {
        pageId, observationId: input.observationId, receivedAt, message, sentByPage,
      });
      // Nothing new (a repeated frame), or a stub filled under a deletion
      // that already arrived: neither is news for SSE.
      if (!visible || visible.deleted) continue;
      counts.created += 1;
      events.push({
        type: FANSLY_WS_LIVE_OBSERVED_EVENT,
        occurredAt: receivedAt,
        fanIdentityRef: sentByPage === true ? null : message.senderId,
        conversationRef: message.groupId,
        messageRef: message.id,
        data: {
          text: message.content,
          senderRef: message.senderId,
          sentByPage,
          createdAt: createdAt.toISOString(),
          inReplyToRef: message.inReplyTo,
          inReplyToRootRef: message.inReplyToRoot,
          attachments: message.attachments.map((attachment) => ({
            contentType: attachment.contentType,
            contentRef: attachment.contentId,
          })),
          messageType: message.type,
          decoderVersion: input.decoderVersion,
          confirmed: false,
        },
        schemaVersion: FANSLY_WS_LIVE_EVENT_SCHEMA_VERSION,
        observationId: input.observationId,
        dedupKey: `ws-msg:v1:${message.id}`,
      });
    } else if (await markDeleted(database, {
      pageId, observationId: input.observationId, receivedAt,
      messageId: operation.messageId, groupId: operation.groupId,
    })) {
      counts.deleted += 1;
    }
  }
  if (events.length > 0) {
    counts.events = (await appendDomainEventsInTransaction(database, pageId, events)).appended;
  }
  const state: FanslyWsLiveState = counts.invalid > 0 ? "debt" : input.operations.length > 0 ? "applied" : "skipped";
  await ackReceipt(database, input.observationId, state, input.nodes);
  return { status: state, ...counts };
}

/** Insert a visible message, or fill a deletion stub (no sender yet). A row
 * that already carries a create is never overwritten, and `deleted_at` is
 * never in the SET list. Returns null when nothing became visible. */
async function upsertCreated(database: Database, input: {
  pageId: number;
  observationId: number;
  receivedAt: Date;
  message: FanslyWsLiveMessage;
  sentByPage: boolean | null;
}): Promise<{ deleted: boolean } | null> {
  const message = input.message;
  const result = await database.execute<{ deleted: boolean }>(sql`
    insert into dm_live_messages as m (
      page_id, platform_message_id, platform_conversation_id, sender_platform_user_id, is_sent_by_page,
      created_at, content, in_reply_to_message_id, in_reply_to_root_message_id, attachments, message_type,
      correlation_id, field_mask, decoder_version, source_observation_id, source_received_at,
      first_visible_at, confirm_due_at, updated_at
    ) values (
      ${input.pageId}, ${message.id}, ${message.groupId}, ${message.senderId}, ${input.sentByPage},
      ${new Date(message.createdAtMs)}, ${message.content}, ${message.inReplyTo}, ${message.inReplyToRoot},
      ${JSON.stringify(message.attachments)}::jsonb, ${message.type}, ${message.correlationId},
      ${message.fieldMask}, ${FANSLY_WS_LIVE_DECODER_VERSION}, ${input.observationId}, ${input.receivedAt},
      clock_timestamp(), clock_timestamp() + ${CONFIRM_FIRST_CHECK}::interval, clock_timestamp()
    )
    on conflict (page_id, platform_message_id) do update set
      platform_conversation_id = coalesce(m.platform_conversation_id, excluded.platform_conversation_id),
      sender_platform_user_id = excluded.sender_platform_user_id,
      is_sent_by_page = excluded.is_sent_by_page,
      created_at = excluded.created_at,
      content = excluded.content,
      in_reply_to_message_id = excluded.in_reply_to_message_id,
      in_reply_to_root_message_id = excluded.in_reply_to_root_message_id,
      attachments = excluded.attachments,
      message_type = excluded.message_type,
      correlation_id = excluded.correlation_id,
      field_mask = excluded.field_mask,
      decoder_version = excluded.decoder_version,
      source_observation_id = excluded.source_observation_id,
      source_received_at = excluded.source_received_at,
      first_visible_at = excluded.first_visible_at,
      confirm_due_at = excluded.confirm_due_at,
      updated_at = excluded.updated_at
    where m.sender_platform_user_id is null
    returning m.deleted_at is not null as deleted
  `);
  const row = result.rows[0];
  return row ? { deleted: row.deleted === true } : null;
}

/** Sticky deletion: a stub when the create has not been seen yet, otherwise a
 * mark on the existing row. A later create fills the stub and keeps the mark.
 * Returns true when this call set the mark. */
async function markDeleted(database: Database, input: {
  pageId: number;
  observationId: number;
  receivedAt: Date;
  messageId: string;
  groupId: string | null;
}): Promise<boolean> {
  const result = await database.execute(sql`
    insert into dm_live_messages as m (
      page_id, platform_message_id, platform_conversation_id, decoder_version,
      deleted_at, delete_observation_id, updated_at
    ) values (
      ${input.pageId}, ${input.messageId}, ${input.groupId}, ${FANSLY_WS_LIVE_DECODER_VERSION},
      ${input.receivedAt}, ${input.observationId}, clock_timestamp()
    )
    on conflict (page_id, platform_message_id) do update set
      deleted_at = excluded.deleted_at,
      delete_observation_id = excluded.delete_observation_id,
      platform_conversation_id = coalesce(m.platform_conversation_id, excluded.platform_conversation_id),
      updated_at = excluded.updated_at
    where m.deleted_at is null
    returning 1
  `);
  return result.rows.length > 0;
}

/** The ack, in the apply transaction. The legacy metadata receipt is settled
 * here too (only while still pending), so no second writer touches the row.
 * The decoded nodes decide the receipt's state and are not stored: nothing
 * reads them, and they are decodeFanslyWsCapture(frame) of the journaled
 * observation, rebuilt on demand (storage audit 2026-10-16). */
async function ackReceipt(
  database: Database,
  observationId: number,
  state: FanslyWsLiveState,
  nodes: ReturnType<typeof decodeFanslyWsCapture> | null,
) {
  const metadataState = nodes === null ? null : nodes.some((node) => node.state !== "retained") ? "debt" : "retained";
  await database.execute(sql`
    update fansly_ws_decode_receipts set
      live_state = ${state},
      live_decoder_version = ${FANSLY_WS_LIVE_DECODER_VERSION},
      live_applied_at = clock_timestamp(),
      decoded_at = case when state = 'pending' and ${metadataState}::text is not null
        then clock_timestamp() else decoded_at end,
      state = case when state = 'pending' and ${metadataState}::text is not null
        then ${metadataState}::text else state end
    where observation_id = ${observationId} and live_state = 'pending'
  `);
}

/** Pending live receipts, oldest first: the start-up and timer replay input.
 * `afterObservationId` continues a walk past the previous batch, so receipts
 * that keep failing never hide the ones behind them. `receivedBefore` keeps
 * the timer from racing a frame the live applier is about to take; the
 * receipt lock settles any race anyway. */
export async function listPendingFanslyWsLiveReceipts(
  db: Database,
  input: { limit: number; pageId?: number; afterObservationId?: number; receivedBefore?: Date },
): Promise<number[]> {
  const result = await db.execute<{ observation_id: string }>(sql`
    select observation_id::text as observation_id
    from fansly_ws_decode_receipts
    where live_state = 'pending'
      ${input.pageId === undefined ? sql`` : sql`and page_id = ${input.pageId}`}
      ${input.afterObservationId === undefined ? sql`` : sql`and observation_id > ${input.afterObservationId}`}
      ${input.receivedBefore === undefined ? sql`` : sql`and received_at <= ${input.receivedBefore}`}
    order by fansly_ws_decode_receipts.observation_id
    limit ${input.limit}
  `);
  return result.rows.map((row) => Number(row.observation_id));
}

// ---------------------------------------------------------------------------
// Passive parity (plan §15 step 1): no HTTP, no work. Each visible overlay row
// is compared with its REST copy in message_archive once it appears, field by
// field. A row of a chat excluded from message sync is `excluded` once the
// window has passed (reported apart).
//
// A row without a REST copy when the window passes gets no verdict: the
// window is not evidence that the message is gone (a chat Fansly stopped
// serving to the page answers every read with an error, so no copy ever
// comes). The pass defers it instead: `confirm_wait_reason =
// 'age_without_rest'`, no next look (`confirm_due_at` null, so it leaves the
// partial index), still unconfirmed, still shown by the readers. Only a REST
// read settles it later: a read that returns it confirms it, a read that
// covers its place without it writes `not_found` (the DM apply, below). That
// apply is the one writer of `not_found`. The reason is `chat_unavailable`
// when the chat has an open chat-unavailability episode (Fansly refuses the
// chat's head to the page, `chat-unavailability.ts`), else
// `age_without_rest`.

/** Socket createdAt is fractional seconds; REST normalizes to whole seconds. */
const CONFIRM_TIME_TOLERANCE_MS = 1_000;
export const DM_LIVE_CONFIRM_WINDOW_MS = 24 * 60 * 60_000;

export type DmLiveConfirmOutcome = "match" | "mismatch" | "not_found" | "excluded";
export type DmLiveMismatchField = "text" | "sender" | "time" | "group" | "reply";

/**
 * Why an unconfirmed overlay row is no longer awaited (`confirm_wait_reason`,
 * migration `*_dm_live_confirm_wait_reason.sql`): `age_without_rest` — the
 * parity window passed without a REST copy; `chat_unavailable` — Fansly does
 * not serve the chat to the page (the chat has an open chat-unavailability
 * episode when the window passes, or its episode is established:
 * `deferChatUnavailableLiveMessages`). A deferred row is still unconfirmed and still shown; a
 * REST read that reaches it settles it and clears the reason. The reason means
 * nothing on a row with `confirmed_at` (the image before this column confirms
 * without clearing it).
 */
export const DM_LIVE_CONFIRM_WAIT_REASONS = ["age_without_rest", "chat_unavailable"] as const;
export type DmLiveConfirmWaitReason = (typeof DM_LIVE_CONFIRM_WAIT_REASONS)[number];

export interface DmLiveConfirmCounts {
  checked: number;
  match: number;
  mismatch: number;
  excluded: number;
  /** Rows whose window passed without a REST copy: deferred, no verdict. */
  deferred: number;
  rescheduled: number;
}

export type DmLiveParityRow = {
  page_id: string;
  platform_message_id: string;
  platform_conversation_id: string | null;
  sender_platform_user_id: string | null;
  is_sent_by_page: boolean | null;
  created_at: Date | string | null;
  content: string | null;
  in_reply_to_message_id: string | null;
  field_mask: number;
  age_ms: string;
  arc_found: boolean;
  arc_text: string | null;
  arc_sent_by_me: boolean | null;
  arc_occurred_at: Date | string | null;
  arc_reply: string | null;
  arc_group: string | null;
  arc_content_pending: boolean | null;
  excluded: boolean;
  /** The chat has an open chat-unavailability episode (absent: no). */
  chat_unavailable?: boolean;
};

const instant = (value: Date | string | null) => value === null ? null : new Date(value).getTime();

function timeDiffers(a: Date | string | null, b: Date | string | null) {
  const left = instant(a);
  const right = instant(b);
  return left !== null && right !== null && Math.abs(left - right) > CONFIRM_TIME_TOLERANCE_MS;
}

/** The parity verdict for one row; exported for unit tests. Only fields the
 * socket carried (field mask) and the store holds are compared. Past the
 * window a row without a copy gets no verdict but a wait reason (deferred):
 * `chat_unavailable` while its chat has an open chat-unavailability episode,
 * else `age_without_rest` — unless its chat is excluded from message sync. */
export function judgeDmLiveParity(row: DmLiveParityRow, windowMs: number): {
  outcome: DmLiveConfirmOutcome | null;
  source: "message_archive" | null;
  fields: DmLiveMismatchField[];
  waitReason: DmLiveConfirmWaitReason | null;
} {
  const fields: DmLiveMismatchField[] = [];
  const hasContent = (row.field_mask & FANSLY_WS_LIVE_FIELD.content) !== 0;
  const hasReply = (row.field_mask & FANSLY_WS_LIVE_FIELD.inReplyTo) !== 0;
  if (row.arc_found) {
    if (hasContent && row.arc_content_pending !== true
      && normalizeDmMessageText(row.content) !== (row.arc_text ?? "")) fields.push("text");
    if (row.is_sent_by_page !== null && row.arc_sent_by_me !== null
      && row.is_sent_by_page !== row.arc_sent_by_me) fields.push("sender");
    if (timeDiffers(row.created_at, row.arc_occurred_at)) fields.push("time");
    if (row.arc_group !== null && row.platform_conversation_id !== row.arc_group) fields.push("group");
    if (hasReply && row.arc_reply !== null && row.in_reply_to_message_id !== row.arc_reply) fields.push("reply");
    return { outcome: fields.length ? "mismatch" : "match", source: "message_archive", fields, waitReason: null };
  }
  if (Number(row.age_ms) >= windowMs) {
    if (row.excluded) return { outcome: "excluded", source: null, fields, waitReason: null };
    return { outcome: null, source: null, fields, waitReason: row.chat_unavailable === true ? "chat_unavailable" : "age_without_rest" };
  }
  return { outcome: null, source: null, fields, waitReason: null };
}

/** Next look for a row without a REST copy yet: often while fresh, then rarely. */
function retrySeconds(ageMs: number) {
  if (ageMs < 10 * 60_000) return 30;
  if (ageMs < 60 * 60_000) return 120;
  return 600;
}

/**
 * One bounded parity pass over due, unconfirmed overlay rows (`skip locked`,
 * so concurrent passes split the work). Reads only Hub's own store: the
 * archive copy decides (the engine's live pages read the archive, step 4
 * S4-08). It never writes `not_found`: a row whose window passes without a
 * copy is deferred (see the section header).
 */
export async function confirmDmLiveMessages(
  db: Database,
  input: { limit: number; windowMs?: number },
): Promise<DmLiveConfirmCounts> {
  const windowMs = input.windowMs ?? DM_LIVE_CONFIRM_WINDOW_MS;
  const counts: DmLiveConfirmCounts = { checked: 0, match: 0, mismatch: 0, excluded: 0, deferred: 0, rescheduled: 0 };
  return db.transaction(async (tx) => {
    const database = tx as unknown as Database;
    await database.execute(sql`select set_config('statement_timeout', '15s', true)`);
    const due = await database.execute<DmLiveParityRow>(sql`
      select m.page_id::text as page_id, m.platform_message_id, m.platform_conversation_id,
        m.sender_platform_user_id, m.is_sent_by_page, m.created_at, m.content, m.in_reply_to_message_id,
        m.field_mask, (extract(epoch from (clock_timestamp() - m.first_visible_at)) * 1000)::bigint::text as age_ms,
        arc.id is not null as arc_found, arc.text_plain as arc_text, arc.is_sent_by_me as arc_sent_by_me,
        arc.occurred_at as arc_occurred_at, arc.in_reply_to_ref as arc_reply, arc.conversation_ref as arc_group,
        arc.content_pending as arc_content_pending,
        coalesce(th.excluded, false) as excluded,
        ${openChatUnavailabilitySql({ pageId: sql`m.page_id`, groupId: sql`m.platform_conversation_id` })} as chat_unavailable
      from dm_live_messages m
      left join lateral (
        select a.id, a.text_plain, a.is_sent_by_me, a.occurred_at, a.in_reply_to_ref, a.conversation_ref,
          a.content_pending
        from message_archive a
        where a.account_id = m.page_id and a.platform = 'fansly' and a.message_ref = m.platform_message_id
        limit 1
      ) arc on true
      left join lateral (
        select bool_or(t.metadata ->> ${FANSLY_DM_MESSAGE_SYNC_EXCLUDED_REASON_KEY} is not null) as excluded
        from page_dm_threads t
        where t.platform_account_id = m.page_id and t.platform_conversation_id = m.platform_conversation_id
      ) th on true
      where m.confirmed_at is null and m.confirm_due_at <= clock_timestamp()
      order by m.confirm_due_at
      limit ${input.limit}
      for update of m skip locked
    `);
    if (due.rows.length === 0) return counts;
    const verdicts = due.rows.map((row) => {
      const verdict = judgeDmLiveParity(row, windowMs);
      counts.checked += 1;
      if (verdict.outcome === "match") counts.match += 1;
      else if (verdict.outcome === "mismatch") counts.mismatch += 1;
      else if (verdict.outcome === "excluded") counts.excluded += 1;
      else if (verdict.waitReason !== null) counts.deferred += 1;
      else counts.rescheduled += 1;
      return {
        page_id: Number(row.page_id),
        message_id: row.platform_message_id,
        outcome: verdict.outcome,
        source: verdict.source,
        fields: verdict.fields.join(","),
        wait_reason: verdict.waitReason,
        retry_s: retrySeconds(Number(row.age_ms)),
      };
    });
    // A verdict settles the row; a wait reason defers it (no next look); a
    // row with neither is looked at again later.
    await database.execute(sql`
      update dm_live_messages m set
        confirmed_at = case when v.outcome is null then null else clock_timestamp() end,
        confirm_source = v.source,
        confirm_outcome = v.outcome,
        mismatch_fields = case when v.fields = '' then null else string_to_array(v.fields, ',') end,
        confirm_wait_reason = case when v.outcome is null then v.wait_reason end,
        confirm_due_at = case when v.outcome is not null then m.confirm_due_at
          when v.wait_reason is not null then null
          else clock_timestamp() + make_interval(secs => v.retry_s) end,
        updated_at = clock_timestamp()
      from jsonb_to_recordset(${JSON.stringify(verdicts)}::jsonb)
        as v(page_id bigint, message_id text, outcome text, source text, fields text, wait_reason text, retry_s integer)
      where m.page_id = v.page_id and m.platform_message_id = v.message_id
    `);
    return counts;
  });
}

export interface DmLiveInTransactionConfirmCounts {
  /** Unconfirmed overlay rows among the ids. */
  checked: number;
  match: number;
  mismatch: number;
  notFound: number;
  /** Mismatches by field (`ws_rest_mismatch{field}`). */
  mismatchFields: Partial<Record<DmLiveMismatchField, number>>;
}

/** The overlay rows a DM apply settles (`claimDmLiveMessagesForConfirm`). */
export interface DmLiveConfirmClaim {
  pageId: number;
  /** The unconfirmed overlay rows of the ids, row-locked by the apply's
   *  transaction, in id order. */
  messageIds: readonly string[];
  /** Ids the reads covered without returning them. */
  notFoundMessageIds: ReadonlySet<string>;
}

/**
 * The first half of the Fansly Sync Engine's confirmation of the overlay rows
 * its DM apply just read (design §5.4 step 7, §14 F3): lock the still
 * unconfirmed overlay rows of the ids, in the apply's transaction BEFORE its
 * event appends (lock order: `dm_live_messages` before `domain_event_seq`).
 * The verdict waits for the archive feed (`confirmDmLiveMessagesInTransaction`).
 *
 * `messageIds`: ids the read returned. `notFoundMessageIds`: ids the reads
 * covered without returning them (a deleted message, or one never shown).
 * A deferred row (`confirm_wait_reason`) is still unconfirmed: it is claimed
 * like any other.
 */
export async function claimDmLiveMessagesForConfirm(
  tx: Database,
  input: { pageId: number; messageIds: readonly string[]; notFoundMessageIds?: readonly string[] },
): Promise<DmLiveConfirmClaim> {
  const notFound = new Set(input.notFoundMessageIds ?? []);
  const ids = [...new Set([...input.messageIds, ...notFound])].filter((id) => /^[0-9]{1,32}$/.test(id)).sort();
  if (ids.length === 0) return { pageId: input.pageId, messageIds: [], notFoundMessageIds: notFound };
  const rows = await tx.execute<{ platform_message_id: string }>(sql`
    select m.platform_message_id
    from dm_live_messages m
    where m.page_id = ${input.pageId}
      and m.platform_message_id = any(${sql.param(ids)}::text[])
      and m.confirmed_at is null
    order by m.platform_message_id
    for update of m
  `);
  return { pageId: input.pageId, messageIds: rows.rows.map((row) => row.platform_message_id), notFoundMessageIds: notFound };
}

/**
 * The second half, after the apply fed `message_archive` (step 4, design
 * S4-08: the engine's pages read the archive): the same `judgeDmLiveParity`
 * verdict as the passive pass, against the archive rows of the claimed overlay
 * rows (`confirm_source = 'message_archive'`). Only the claimed rows are
 * touched — their locks are this transaction's — so the passive pass
 * (`skip locked`, same rule) and this writer never both settle a row. A
 * covered id without an archive copy is settled `not_found` — the only writer
 * of that verdict (`notFound` is its counter); a returned id without one (its
 * draft fenced, its canonicalization refused) stays for the passive pass, or
 * stays deferred. A verdict clears the row's wait reason.
 */
export async function confirmDmLiveMessagesInTransaction(
  tx: Database,
  claim: DmLiveConfirmClaim,
): Promise<DmLiveInTransactionConfirmCounts> {
  const counts: DmLiveInTransactionConfirmCounts = { checked: 0, match: 0, mismatch: 0, notFound: 0, mismatchFields: {} };
  if (claim.messageIds.length === 0) return counts;
  const rows = await tx.execute<DmLiveParityRow>(sql`
    select m.page_id::text as page_id, m.platform_message_id, m.platform_conversation_id,
      m.sender_platform_user_id, m.is_sent_by_page, m.created_at, m.content, m.in_reply_to_message_id,
      m.field_mask, (extract(epoch from (clock_timestamp() - m.first_visible_at)) * 1000)::bigint::text as age_ms,
      arc.id is not null as arc_found, arc.text_plain as arc_text, arc.is_sent_by_me as arc_sent_by_me,
      arc.occurred_at as arc_occurred_at, arc.in_reply_to_ref as arc_reply, arc.conversation_ref as arc_group,
      arc.content_pending as arc_content_pending, false as excluded
    from dm_live_messages m
    left join lateral (
      select a.id, a.text_plain, a.is_sent_by_me, a.occurred_at, a.in_reply_to_ref, a.conversation_ref,
        a.content_pending
      from message_archive a
      where a.account_id = m.page_id and a.platform = 'fansly' and a.message_ref = m.platform_message_id
      limit 1
    ) arc on true
    where m.page_id = ${claim.pageId}
      and m.platform_message_id = any(${sql.param([...claim.messageIds])}::text[])
      and m.confirmed_at is null
    order by m.platform_message_id
  `);
  const verdicts: Array<{ message_id: string; outcome: DmLiveConfirmOutcome; source: string | null; fields: string }> = [];
  for (const row of rows.rows) {
    counts.checked += 1;
    // The archive copy decides; without one only a covered id is `not_found`
    // (the window never elapses here: the passive pass owns the window).
    const verdict = judgeDmLiveParity(row, Number.POSITIVE_INFINITY);
    if (verdict.outcome === "match" || verdict.outcome === "mismatch") {
      counts[verdict.outcome] += 1;
      for (const field of verdict.fields) counts.mismatchFields[field] = (counts.mismatchFields[field] ?? 0) + 1;
      verdicts.push({ message_id: row.platform_message_id, outcome: verdict.outcome, source: verdict.source, fields: verdict.fields.join(",") });
    } else if (claim.notFoundMessageIds.has(row.platform_message_id)) {
      counts.notFound += 1;
      verdicts.push({ message_id: row.platform_message_id, outcome: "not_found", source: null, fields: "" });
    }
  }
  if (verdicts.length === 0) return counts;
  await tx.execute(sql`
    update dm_live_messages m set
      confirmed_at = clock_timestamp(),
      confirm_source = v.source,
      confirm_outcome = v.outcome,
      mismatch_fields = case when v.fields = '' then null else string_to_array(v.fields, ',') end,
      confirm_wait_reason = null,
      updated_at = clock_timestamp()
    from jsonb_to_recordset(${JSON.stringify(verdicts)}::jsonb)
      as v(message_id text, outcome text, source text, fields text)
    where m.page_id = ${claim.pageId} and m.platform_message_id = v.message_id and m.confirmed_at is null
  `);
  return counts;
}

/**
 * Whether the socket showed one of these messages in this chat and nothing
 * has settled it yet: an overlay row of the page, in this chat, not deleted,
 * still unconfirmed, and not one of the page's own messages of type
 * `ownContainerType` (its mass-message container, never a chat). The Sync
 * Engine's `dm-messages.head` asks for a chat it has no thread row for only
 * on this evidence (design §5.3 D5, step 3 import I.3b).
 */
export async function hasUnconfirmedDmLiveChatMessage(
  db: Database,
  input: { pageId: number; groupId: string; messageIds: readonly string[]; ownContainerType: number },
): Promise<boolean> {
  const ids = [...new Set(input.messageIds)].filter((id) => /^[0-9]{1,32}$/.test(id));
  if (ids.length === 0) return false;
  const result = await db.execute<{ found: boolean }>(sql`
    select exists (
      select 1 from dm_live_messages m
       where m.page_id = ${input.pageId}
         and m.platform_message_id = any(${sql.param(ids)}::text[])
         and m.platform_conversation_id = ${input.groupId}
         and m.deleted_at is null
         and m.confirmed_at is null
         and not (coalesce(m.is_sent_by_page, false) and m.message_type is not distinct from ${input.ownContainerType}::int)
    ) as found
  `);
  return result.rows[0]?.found === true;
}

// ---------------------------------------------------------------------------
// Golden-signal gauges (services/golden-signals.ts samples them minutely).

export interface FanslyWsLiveGauges {
  /** first_visible_at − created_at of messages made visible in the window. */
  visibleLagP50Ms: number | null;
  visibleLagP95Ms: number | null;
  /** match / (match + mismatch) of verdicts in the last hour, basis points. */
  parityBasisPoints: number | null;
  /** Receipts acked as `debt` in the last 24 hours. */
  decodeDebt24h: number;
  /** Age of the oldest pending live receipt; 0 when none waits. */
  pendingAgeMs: number;
}

export async function readFanslyWsLiveGauges(
  db: Database,
  input: { windowMinutes: number },
): Promise<FanslyWsLiveGauges> {
  const lag = await db.execute<{ p50: string | null; p95: string | null }>(sql`
    select
      percentile_cont(0.5) within group (order by extract(epoch from (first_visible_at - created_at)) * 1000) as p50,
      percentile_cont(0.95) within group (order by extract(epoch from (first_visible_at - created_at)) * 1000) as p95
    from dm_live_messages
    where first_visible_at > now() - make_interval(mins => ${input.windowMinutes}) and created_at is not null
  `);
  const parity = await db.execute<{ matched: string; mismatched: string }>(sql`
    select count(*) filter (where confirm_outcome = 'match')::text as matched,
      count(*) filter (where confirm_outcome = 'mismatch')::text as mismatched
    from dm_live_messages
    where confirmed_at > now() - interval '1 hour'
  `);
  const debt = await db.execute<{ n: string }>(sql`
    select count(*)::text as n from fansly_ws_decode_receipts
    where live_state = 'debt' and live_applied_at > now() - interval '24 hours'
  `);
  const pending = await db.execute<{ age_ms: string | null }>(sql`
    select coalesce(extract(epoch from (now() - min(received_at))) * 1000, 0) as age_ms
    from fansly_ws_decode_receipts where live_state = 'pending'
  `);
  const number = (value: string | null | undefined) => value === null || value === undefined ? null : Number(value);
  const matched = Number(parity.rows[0]?.matched ?? 0);
  const judged = matched + Number(parity.rows[0]?.mismatched ?? 0);
  return {
    visibleLagP50Ms: number(lag.rows[0]?.p50),
    visibleLagP95Ms: number(lag.rows[0]?.p95),
    parityBasisPoints: judged === 0 ? null : Math.floor((matched * 10_000) / judged),
    decodeDebt24h: Number(debt.rows[0]?.n ?? 0),
    pendingAgeMs: Math.max(0, Number(pending.rows[0]?.age_ms ?? 0)),
  };
}

// ---------------------------------------------------------------------------
// Readers (plan §7.11, §15 step 1 «показ читателям»). The chatter routes and
// the AI kernel context of a Fansly page read "REST store ∪ unconfirmed
// overlay" through readDmLiveUnion, and nothing else reads the overlay: Agent
// Read, the archive routes, search and timelines stay REST-confirmed on every
// page.
//
// An overlay row is shown while the store the reader already reads holds no
// row with its Fansly message id (in any state: a REST tombstone is a REST
// copy too, so a deleted message never comes back from the socket). That is
// what "unconfirmed" means per reader: a parity verdict found in the OTHER
// store does not hide the row, or a message would blink out between the two
// stores' arrivals (the archive trails page_dm_messages by its projection
// minute). A
// `not_found` verdict hides it: a REST read covered its place without it, and
// REST wins (plan §7.4). A row the parity window passed without a REST copy
// (`confirm_wait_reason`) stays visible: no read has shown it gone, and a chat
// Fansly stopped serving would otherwise lose every socket message after a
// day. Chats excluded from REST message sync never get a
// copy; their socket rows stay visible, marked `apiUnavailable` (plan §7.9a).
// A chat Hub has no thread row for stays invisible (plan §7.6). A socket
// deletion hides the store's copy of that message as well (tombstone
// dominance), ahead of the engine's `dm-live.deletions` mark. Money is REST-only
// (owner decision №7): an overlay row carries no tip, price or purchase.

/** The REST store a reader already reads; the overlay dedups against it. */
export type DmLiveReaderStore = "page_dm_messages" | "message_archive";

/**
 * The store the DM readers serve a page from (step 4, design S4-08, owner
 * decision №11): `message_archive` on a page the Fansly Sync Engine runs live,
 * `page_dm_messages` on every other page (OnlyFans, which writes it, and a
 * Fansly page off the engine, where legacy writes it). Chosen by the page's
 * data, never by its platform.
 */
export function dmReaderStoreOf(mode: SyncPageMode | null | undefined): DmLiveReaderStore {
  return mode === "live" ? "message_archive" : "page_dm_messages";
}

/** `dmReaderStoreOf` for a page by id (no sync_pages row: `page_dm_messages`). */
export async function readDmReaderStore(db: Database, pageId: number): Promise<DmLiveReaderStore> {
  const result = await db.execute<{ mode: SyncPageMode }>(sql`
    select mode from sync_pages where page_id = ${pageId}
  `);
  return dmReaderStoreOf(result.rows[0]?.mode);
}

/**
 * R20 HF-7д0: Fansly's automation markers of one message, the same shape from
 * both stores a transcript reads — the archive (`ArchiveMessageRow.markers`)
 * and the live overlay (`DmLiveReaderMessage.markers`). `type` and
 * `correlationId` are the vendor's values (null when unusable); `*Observed`
 * says whether the captured message carried the key at all. Not observed is
 * UNKNOWN, never "no marker": an archive row from before the markers, an
 * OnlyFans row, a socket frame without the key. Only data: no reader labels
 * a message from them yet (that is HF-7д).
 */
export interface FanslyMessageMarkers {
  type: number | null;
  typeObserved: boolean;
  correlationId: string | null;
  correlationIdObserved: boolean;
}

/** The markers from a store's columns: the value pair and a presence mask in
 * `FANSLY_WS_LIVE_FIELD` bits (the overlay's `field_mask`, the archive's
 * `marker_field_mask`; null = nothing observed). */
export function fanslyMessageMarkers(input: {
  type: number | null;
  correlationId: string | null;
  fieldMask: number | null;
}): FanslyMessageMarkers {
  const mask = input.fieldMask ?? 0;
  const typeObserved = (mask & FANSLY_WS_LIVE_FIELD.type) !== 0;
  const correlationIdObserved = (mask & FANSLY_WS_LIVE_FIELD.correlationId) !== 0;
  return {
    type: typeObserved ? input.type : null,
    typeObserved,
    correlationId: correlationIdObserved ? input.correlationId : null,
    correlationIdObserved,
  };
}

/**
 * R20 HF-7д: the socket overlay's markers of messages a reader served from
 * its REST store, by message id, for the ones the overlay saw with at least
 * one of the two markers. The union serves a message both stores hold from
 * REST (with REST's markers); an archive row written before HF-7д0 has none,
 * while the socket may have seen the same message with them. Deleted overlay
 * rows count too: a deletion does not change what the message was. One range
 * of the overlay's primary key.
 */
export async function listDmLiveMessageMarkers(
  db: Database,
  input: { pageId: number; messageIds: readonly string[] },
): Promise<Map<string, FanslyMessageMarkers>> {
  const markers = new Map<string, FanslyMessageMarkers>();
  if (input.messageIds.length === 0) {
    return markers;
  }
  const result = await db.execute<{
    platform_message_id: string;
    message_type: number | null;
    correlation_id: string | null;
    field_mask: number;
  }>(sql`
    select platform_message_id, message_type, correlation_id, field_mask
      from dm_live_messages
     where page_id = ${input.pageId}
       and platform_message_id = any(${sql`${sql.param([...input.messageIds])}::text[]`})
       and field_mask & ${FANSLY_WS_LIVE_FIELD.type | FANSLY_WS_LIVE_FIELD.correlationId} <> 0
  `);
  for (const row of result.rows) {
    markers.set(String(row.platform_message_id), fanslyMessageMarkers({
      type: row.message_type == null ? null : Number(row.message_type),
      correlationId: row.correlation_id ?? null,
      fieldMask: Number(row.field_mask),
    }));
  }
  return markers;
}

/** A provisional message as a reader shows it: socket fields only. */
export interface DmLiveReaderMessage {
  platformMessageId: string;
  platformConversationId: string;
  senderPlatformUserId: string;
  /** The REST rule (resolveDmSenderRole): `model` when the page sent it,
   * `fan` when the chat's partner did, otherwise `unknown`. */
  senderRole: "fan" | "model" | "unknown";
  createdAt: Date;
  content: string;
  inReplyToMessageId: string | null;
  /** The chat is excluded from REST message sync, so no REST copy will ever
   * confirm this message: «API недоступен» (plan §7.9a). */
  apiUnavailable: boolean;
  /** R20 HF-7д0: the frame's `type` and `correlationId` with their presence. */
  markers: FanslyMessageMarkers;
  /** R20 HF-7а: the frame's attachments in the message's order (content type
   * and id only: the socket names no file); empty when it named none. */
  attachments: Array<{ contentType: number; contentId: string }>;
}

export type DmLiveUnionItem<Row> =
  | { source: "rest"; row: Row }
  | { source: "live"; message: DmLiveReaderMessage };

/** SQL predicate a store reader ANDs into its filter: true unless a socket
 * deletion tombstones the message whose id is in `messageIdColumn` (qualify
 * the column; the predicate's own subquery has one of the same name). */
export type DmLiveTombstoneFilter = (messageIdColumn: SQL) => SQL;

/** Numeric-aware: Fansly ids are digit strings; other refs compare as text. */
export function compareMessageIds(left: string, right: string) {
  if (/^[0-9]+$/.test(left) && /^[0-9]+$/.test(right) && left.length !== right.length) {
    return left.length - right.length;
  }
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * The live union of one chat for one reader (see the section header): the
 * reader's own REST rows minus those a socket deletion tombstones, plus the
 * overlay rows its store does not hold yet, newest first, at most `limit`.
 * `readStore` is the reader's own query: newest first, at most `limit` rows,
 * with the given tombstone predicate in its filter; `storeKey` names a row's
 * message id and instant for the merge (each list keeps its own order). The
 * overlay is read first, so a REST copy committing in between shows up in
 * both reads and the REST row wins; it can never be missed by both.
 */
export async function readDmLiveUnion<Row>(
  db: Database,
  input: {
    pageId: number;
    platformConversationId: string;
    store: DmLiveReaderStore;
    limit: number;
    readStore: (notTombstoned: DmLiveTombstoneFilter) => Promise<Row[]>;
    storeKey: (row: Row) => { messageId: string; at: Date | null };
  },
): Promise<DmLiveUnionItem<Row>[]> {
  const live = await listDmLiveReaderMessages(db, input);
  const notTombstoned: DmLiveTombstoneFilter = (messageIdColumn) => sql`not exists (
    select 1 from dm_live_messages tombstone
    where tombstone.page_id = ${input.pageId}
      and tombstone.platform_message_id = ${messageIdColumn}
      and tombstone.deleted_at is not null
  )`;
  const rest = await input.readStore(notTombstoned);
  const restIds = new Set(rest.map((row) => input.storeKey(row).messageId));
  const pending = live.filter((message) => !restIds.has(message.platformMessageId));

  const merged: DmLiveUnionItem<Row>[] = [];
  let restIndex = 0;
  let liveIndex = 0;
  while (merged.length < input.limit && (restIndex < rest.length || liveIndex < pending.length)) {
    const restRow = rest[restIndex];
    const liveRow = pending[liveIndex];
    if (restRow !== undefined && (liveRow === undefined || !liveIsNewer(liveRow, input.storeKey(restRow)))) {
      merged.push({ source: "rest", row: restRow });
      restIndex += 1;
    } else if (liveRow !== undefined) {
      merged.push({ source: "live", message: liveRow });
      liveIndex += 1;
    }
  }
  return merged;
}

/** Newest-first merge order: instant, then message id; a REST row with no
 * instant sorts last (the archive's `nulls last`); a full tie keeps REST first. */
function liveIsNewer(live: DmLiveReaderMessage, rest: { messageId: string; at: Date | null }) {
  if (rest.at === null) return true;
  const difference = live.createdAt.getTime() - rest.at.getTime();
  if (difference !== 0) return difference > 0;
  return compareMessageIds(live.platformMessageId, rest.messageId) > 0;
}

/** A deletion stub alone has neither an author nor a message. */
const capturedLive = (m: SQL) => sql`${m}.sender_platform_user_id is not null and ${m}.created_at is not null and ${m}.content is not null`;
const shownLive = (m: SQL) => sql`${capturedLive(m)} and ${m}.deleted_at is null and ${m}.confirm_outcome is distinct from 'not_found'`;

const heldByArchive = (m: SQL) => sql`exists (
        select 1 from message_archive held
        where held.account_id = ${m}.page_id and held.platform = 'fansly' and held.message_ref = ${m}.platform_message_id
      )`;

/** Visible socket rows that can still contribute to a thread outside the archive. */
const unsettledLive = (m: SQL) => sql`(${m}.confirmed_at is null or ${m}.confirm_outcome = 'excluded') and ${shownLive(m)}`;
export const dmLiveAheadSql = (m: SQL) => sql`${unsettledLive(m)} and not ${heldByArchive(m)}`;

/** The overlay arm of readDmLiveUnion: visible, unconfirmed (for this
 * reader's store) overlay rows of one known chat, newest first. */
async function listDmLiveReaderMessages(
  db: Database,
  input: { pageId: number; platformConversationId: string; store: DmLiveReaderStore; limit: number },
): Promise<DmLiveReaderMessage[]> {
  const heldByStore = input.store === "page_dm_messages"
    ? sql`exists (
        select 1 from page_dm_messages held
        where held.platform_account_id = m.page_id and held.platform_message_id = m.platform_message_id
      )`
    : heldByArchive(sql`m`);
  // A row the parity check settled against the archive is held there (both
  // writers set `message_archive` only after reading its archive row, and no
  // path deletes an archive row), so skip it before the per-row archive probe:
  // the busiest chats carry thousands of such rows. Null-safe on purpose: an
  // `excluded` verdict has no source and must stay visible.
  const settledByStore = input.store === "message_archive"
    ? sql`and (m.confirmed_at is null or m.confirm_source is distinct from 'message_archive')`
    : sql``;
  const result = await db.execute<{
    platform_message_id: string;
    platform_conversation_id: string;
    sender_platform_user_id: string;
    sender_role: "fan" | "model" | "unknown";
    created_at: Date | string;
    content: string;
    in_reply_to_message_id: string | null;
    api_unavailable: boolean;
    message_type: number | null;
    correlation_id: string | null;
    field_mask: number;
    attachments: unknown;
  }>(sql`
    select m.platform_message_id, m.platform_conversation_id, m.sender_platform_user_id,
      case when m.is_sent_by_page then 'model'
        when t.partner_platform_user_id = m.sender_platform_user_id then 'fan'
        else 'unknown' end as sender_role,
      m.created_at, m.content, m.in_reply_to_message_id,
      coalesce(btrim(t.metadata ->> ${FANSLY_DM_MESSAGE_SYNC_EXCLUDED_REASON_KEY}), '') <> '' as api_unavailable,
      m.message_type, m.correlation_id, m.field_mask, m.attachments
    from dm_live_messages m
    join page_dm_threads t
      on t.platform_account_id = m.page_id and t.platform_conversation_id = m.platform_conversation_id
    where m.page_id = ${input.pageId}
      and m.platform_conversation_id = ${input.platformConversationId}
      and ${shownLive(sql`m`)}
      ${settledByStore}
      and not ${heldByStore}
    order by m.created_at desc, m.platform_message_id desc
    limit ${input.limit}
  `);
  return result.rows.map((row) => ({
    platformMessageId: row.platform_message_id,
    platformConversationId: row.platform_conversation_id,
    senderPlatformUserId: row.sender_platform_user_id,
    senderRole: row.sender_role,
    createdAt: new Date(row.created_at),
    content: row.content,
    inReplyToMessageId: row.in_reply_to_message_id,
    apiUnavailable: row.api_unavailable === true,
    markers: fanslyMessageMarkers({
      type: row.message_type, correlationId: row.correlation_id, fieldMask: row.field_mask,
    }),
    attachments: liveAttachments(row.attachments),
  }));
}

/** A socket's message in the archive's words, for a reader of many chats at once (`readDmLiveAhead`). */
export interface DmLiveLine {
  conversation: string;
  ref: string;
  /** The archive's times are whole seconds: the same message has the same one before and after it gets there. */
  at: string;
  sent: boolean;
  role: "fan" | "model" | "unknown";
  type: number | null;
  text: string;
  tip: boolean;
  media: number;
}

/** What the socket knows and the archive does not yet: messages, and archived ones deleted since, by their ids. */
export interface DmLiveAhead {
  lines: readonly DmLiveLine[];
  gone: readonly string[];
}

/** A tip travels as an attachment of its own kind. */
const TIP_CONTENT_TYPE = 7;

/**
 * The overlay of a Fansly page ahead of the message archive: of these chats, or the page's candidates for text-based mailings.
 * The rule is readDmLiveUnion's (a REST row wins, a socket deletion hides it), for readers that take the archive in their
 * own SQL. A row parity settled is in the archive, whatever store it was settled by; `excluded` was settled by none. What the
 * page sent needs no chat of a known fan, as in the archive: a mailing is counted by it.
 */
export async function readDmLiveLines(
  db: Pick<Database, "execute">, pageId: number,
  of: { conversations: readonly string[]; showDeleted?: boolean } | { burstSpans: readonly { from: Date; to: Date }[] },
): Promise<DmLiveLine[]> {
  const chats = "conversations" in of;
  if ((chats ? of.conversations : of.burstSpans).length === 0) return [];
  const theirs = (m: SQL) => (chats
    ? sql`${m}.platform_conversation_id = any(${sql.param([...of.conversations])}::text[])`
    : sql`${m}.is_sent_by_page and exists (
        select from unnest(${sql.param(of.burstSpans.map(({ from }) => from.toISOString()))}::timestamptz[], ${sql.param(of.burstSpans.map(({ to }) => to.toISOString()))}::timestamptz[]) s(from_at, to_at)
        where ${m}.created_at >= s.from_at and ${m}.created_at < s.to_at)`);
  // A fast deletion can leave the socket as the only copy. The transcript can request it, still marked by `gone`.
  const visible = unsettledLive(sql`m`);
  const include = chats && of.showDeleted
    ? sql`((${visible}) or (m.deleted_at is not null and ${capturedLive(sql`m`)}))` : visible;
  const lines = await db.execute<{
    conversation: string; ref: string; at: Date | string; sent: boolean; role: DmLiveLine["role"]; type: number | null; content: string; attachments: unknown;
  }>(sql`
    select m.platform_conversation_id as conversation, m.platform_message_id as ref, m.created_at as at, m.is_sent_by_page as sent,
      ${chats ? sql`case when m.is_sent_by_page then 'model' when t.partner_platform_user_id = m.sender_platform_user_id then 'fan' else 'unknown' end` : sql`'model'`} as role,
      m.message_type as type, m.content, m.attachments
    from dm_live_messages m
    ${chats ? sql`join page_dm_threads t on t.platform_account_id = m.page_id and t.platform_conversation_id = m.platform_conversation_id` : sql``}
    where m.page_id = ${pageId} and ${theirs(sql`m`)} and ${include} and not ${heldByArchive(sql`m`)}
      ${chats ? sql`` : sql`and m.message_type is distinct from 2`}`);
  return lines.rows.map(({ conversation, ref, at, sent, role, type, content, attachments }) => {
    const files = liveAttachments(attachments);
    return {
      conversation, ref, sent, role, type, at: new Date(Math.floor(new Date(at).getTime() / 1000) * 1000).toISOString(),
      text: normalizeDmMessageText(content), tip: files.some((file) => file.contentType === TIP_CONTENT_TYPE), media: files.length,
    };
  });
}

/** Transcripts also need the ids already deleted on the socket. A deletion can arrive before
 * the create, with neither a chat nor a timestamp. Resolve those stubs by their archive id. */
export async function readDmLiveAhead(
  db: Pick<Database, "execute">, pageId: number, of: { conversations: readonly string[]; showDeleted?: boolean },
): Promise<DmLiveAhead> {
  if (!of.conversations.length) return { lines: [], gone: [] };
  const lines = await readDmLiveLines(db, pageId, of);
  const chats = sql`${sql.param([...of.conversations])}::text[]`;
  const gone = await db.execute<{ ref: string }>(sql`
    select m.platform_message_id as ref from dm_live_messages m
    where m.page_id=${pageId} and m.deleted_at is not null and m.platform_conversation_id=any(${chats})
    union all select m.platform_message_id from dm_live_messages m
      where m.page_id=${pageId} and m.deleted_at is not null and m.platform_conversation_id is null and exists (
        select from message_archive a where a.account_id=m.page_id and a.platform='fansly'
          and a.message_ref=m.platform_message_id and a.conversation_ref=any(${chats}))`);
  return { lines, gone: gone.rows.map((row) => row.ref) };
}

/** The stored attachments as the live decoder wrote them (`{contentType,
 * contentId}`); anything else in the column is skipped, never guessed. */
function liveAttachments(value: unknown): DmLiveReaderMessage["attachments"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    if (typeof item !== "object" || item === null) return [];
    const { contentType, contentId } = item as Record<string, unknown>;
    return typeof contentType === "number" && Number.isInteger(contentType)
      && typeof contentId === "string" && contentId.length > 0
      ? [{ contentType, contentId }]
      : [];
  });
}
