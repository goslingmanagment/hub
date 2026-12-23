import { sql } from "drizzle-orm";

import {
  appendDomainEventsInTransaction,
  applyMessageEventsToArchive,
  listDomainEventsByDedupKeys,
  markFanslyWsHotDeletion,
  writeThreadSummaryAfterDeletion,
  type Database,
  type DomainEventInput,
} from "@agency_hub_core/db";

import type { ApplyResult, LocalApplyInput, ResourceModule } from "../../engine/resource.ts";

// `dm-live.deletions` (design §5.5, §6.3 step 4, D24; step-3 design §3.3 item
// 4): the socket said a message was deleted. The overlay's sticky mark is
// already written by the step-1 apply in the transaction that acked the frame;
// this work carries the deletion to the hot table and the archive WITHOUT a
// request, on the actor's next lap after the ack — before its HTTP gate, so no
// page hold or pacer slot delays it (ruling 9) — outside the ack transaction
// so the lock order holds (hot tables before `domain_event_seq`).
//
// A `local` step (`applyLocal`, in the commit's generation-fenced
// transaction). Per deleted overlay row of the work's ids: the page's hot rows
// of the message are marked (`markFanslyWsHotDeletion`, sticky — also when a
// row was marked before, as the retired receipt reconcile did until step 4
// S4-11; the engine inserts no hot row since step 4 S4-13, so the rows are the
// ones legacy stored, and their frozen copy never shows a deleted message as
// live); one deliverable
// `message.deleted` per message (dedup `msg-deleted:fansly:<id>`) carrying
// what the socket showed of the message — its chat, and from the create frame
// its sender, side and send time — and the archive tombstone from the stored
// events (tombstone-first, sticky: a message the archive does not hold yet
// gets a stub with that chat, side and send time and no text; a later REST
// copy fills the stub and keeps the tombstone). Then the stored
// window of every thread whose archive holds one of the messages is recounted
// from the archive (`writeThreadSummaryAfterDeletion`, the only engine writer
// of those columns besides the read's, I9/E7; step 4 S4-08: the page's
// readers read the archive); its head stays the conversation list's, its
// chain is not touched.
//
// Lock order: sync_pages → page_dm_threads (FOR UPDATE, id order) →
// page_dm_messages → domain_event_seq → message_archive → sync_work (the
// recount updates thread rows locked at the start).

/** Overlay rows one overflowed step carries at most; a full batch that
 *  carried something keeps the work open for the rest. */
export const DM_LIVE_DELETIONS_OVERFLOW_BATCH = 1_000;

interface DeletedOverlayRow {
  messageId: string;
  groupId: string | null;
  /** The sender, when the socket showed the message before deleting it. */
  senderRef: string | null;
  /** The side from the create frame; null when the socket did not show the
   *  create or the page's own id was unknown. */
  sentByPage: boolean | null;
  /** The send time from the create frame; null when the socket did not show it. */
  createdAt: Date | null;
  deletedAt: Date;
  observationId: number;
}

interface HotRow {
  id: number;
  conversationId: number;
  marked: boolean;
}

function dateOf(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

/** The deleted overlay rows of the work's ids. */
async function deletedOverlayRows(tx: Database, pageId: number, ids: readonly string[]): Promise<DeletedOverlayRow[]> {
  if (ids.length === 0) return [];
  const result = await tx.execute<{
    platform_message_id: string;
    platform_conversation_id: string | null;
    sender_platform_user_id: string | null;
    is_sent_by_page: boolean | null;
    created_at: Date | string | null;
    deleted_at: Date | string;
    delete_observation_id: string;
  }>(sql`
    select platform_message_id, platform_conversation_id, sender_platform_user_id, is_sent_by_page, created_at,
           deleted_at, delete_observation_id::text
      from dm_live_messages
     where page_id = ${pageId}
       and platform_message_id = any(${sql.param([...new Set(ids)])}::text[])
       and deleted_at is not null
     order by platform_message_id
  `);
  return result.rows.map((row) => ({
    messageId: row.platform_message_id,
    groupId: row.platform_conversation_id,
    senderRef: row.sender_platform_user_id,
    sentByPage: row.is_sent_by_page,
    createdAt: row.created_at === null ? null : dateOf(row.created_at),
    deletedAt: dateOf(row.deleted_at),
    observationId: Number(row.delete_observation_id),
  }));
}

/**
 * An overflowed work (more ids than the demand keeps): the subject chat's
 * deleted overlay rows (a frame without a chat: the rows without one) whose
 * deletion has not reached the archive (the store the page's readers read)
 * or the event ledger yet.
 */
async function overflowMessageIds(tx: Database, pageId: number, subject: string): Promise<string[]> {
  const chat = subject === ""
    ? sql`m.platform_conversation_id is null`
    : sql`m.platform_conversation_id = ${subject}`;
  const result = await tx.execute<{ id: string }>(sql`
    select m.platform_message_id as id
      from dm_live_messages m
     where m.page_id = ${pageId}
       and m.deleted_at is not null
       and ${chat}
       and (exists (select 1 from message_archive a
                     where a.account_id = m.page_id
                       and a.platform = 'fansly'
                       and a.message_ref = m.platform_message_id
                       and a.deleted_at is null)
            or not exists (select 1 from domain_event_keys k
                            where k.account_id = m.page_id
                              and k.dedup_key = 'msg-deleted:fansly:' || m.platform_message_id))
     order by m.platform_message_id
     limit ${DM_LIVE_DELETIONS_OVERFLOW_BATCH}
  `);
  return result.rows.map((row) => row.id);
}

/** The page's hot rows of the messages, to mark: the rows legacy stored before
 *  the page went live (frozen since step 4 S4-13), so their snapshot never
 *  shows a deleted message as live. */
async function hotRowsOf(tx: Database, pageId: number, messageIds: readonly string[]): Promise<Map<string, HotRow[]>> {
  const rows = new Map<string, HotRow[]>();
  if (messageIds.length === 0) return rows;
  const result = await tx.execute<{ id: string; conversation_id: string; platform_message_id: string; marked: boolean }>(sql`
    select id::text, conversation_id::text, platform_message_id, deleted_at is not null as marked
      from page_dm_messages
     where platform_account_id = ${pageId}
       and platform_message_id = any(${sql.param([...new Set(messageIds)])}::text[])
     order by id
  `);
  for (const row of result.rows) {
    const list = rows.get(row.platform_message_id) ?? [];
    list.push({ id: Number(row.id), conversationId: Number(row.conversation_id), marked: row.marked });
    rows.set(row.platform_message_id, list);
  }
  return rows;
}

/** The threads whose archive holds one of the messages (in any state: the
 *  recount after the tombstones decides what is still stored), in id order. */
async function archiveThreadIdsOf(tx: Database, pageId: number, messageIds: readonly string[]): Promise<number[]> {
  if (messageIds.length === 0) return [];
  const result = await tx.execute<{ id: string }>(sql`
    select distinct t.id
      from message_archive a
      join page_dm_threads t
        on t.platform_account_id = a.account_id and t.platform_conversation_id = a.conversation_ref
     where a.account_id = ${pageId}
       and a.platform = 'fansly'
       and a.message_ref = any(${sql.param([...new Set(messageIds)])}::text[])
     order by t.id
  `);
  return result.rows.map((row) => Number(row.id));
}

/** Carry the work's deletions to the hot table, the event ledger and the
 *  archive (see the module header). */
export async function applyDmLiveDeletions(tx: Database, input: LocalApplyInput): Promise<ApplyResult> {
  const { pageId, work } = input;
  const overflow = work.demand.overflow === true;
  const ids = overflow ? await overflowMessageIds(tx, pageId, work.subject) : work.demand.messageIds;
  const deleted = await deletedOverlayRows(tx, pageId, ids);
  const counters: Record<string, number> = {};
  const bump = (name: string, by = 1) => {
    counters[name] = (counters[name] ?? 0) + by;
  };
  if (deleted.length < new Set(ids).size) bump("not_deleted_in_overlay", new Set(ids).size - deleted.length);

  const deletedIds = deleted.map((row) => row.messageId);
  const hot = await hotRowsOf(tx, pageId, deletedIds);
  const summaryThreadIds = await archiveThreadIdsOf(tx, pageId, deletedIds);
  const threadIds = [...new Set([...[...hot.values()].flat().map((row) => row.conversationId), ...summaryThreadIds])]
    .sort((a, b) => a - b);
  if (threadIds.length > 0) {
    // The DM apply holds a chat before its messages: so does this.
    await tx.execute(sql`
      select id from page_dm_threads where id = any(${sql.param(threadIds)}::bigint[]) order by id for update
    `);
  }
  for (const row of deleted) {
    for (const target of hot.get(row.messageId) ?? []) {
      if (target.marked) {
        bump("hot_already_marked");
        continue;
      }
      if (await markFanslyWsHotDeletion(tx, { id: target.id, deletedAt: row.deletedAt })) bump("hot_marked");
    }
  }

  if (deleted.length > 0) {
    // The event is dated by the deletion; what the socket showed of the
    // message is its data (the names of `message.live_observed`). The sender
    // is the fan only on a fan's message: with the side unknown it may be the
    // page itself.
    const events: DomainEventInput[] = deleted.map((row) => ({
      type: "message.deleted",
      occurredAt: row.deletedAt,
      fanIdentityRef: row.sentByPage === false ? row.senderRef : null,
      conversationRef: row.groupId,
      messageRef: row.messageId,
      data: {
        source: "fansly_ws",
        senderRef: row.senderRef,
        sentByPage: row.sentByPage,
        createdAt: row.createdAt?.toISOString() ?? null,
      },
      schemaVersion: 1,
      observationId: row.observationId,
      dedupKey: `msg-deleted:fansly:${row.messageId}`,
    }));
    const appended = await appendDomainEventsInTransaction(tx, pageId, events);
    bump("events_appended", appended.appended);
    // The stored rows of the keys, whoever appended them (a re-run, or the
    // same deletion carried before): tombstone-first and sticky.
    const stored = await listDomainEventsByDedupKeys(tx, pageId, events.map((event) => event.dedupKey));
    const archived = await applyMessageEventsToArchive(tx, { accountId: pageId, platform: "fansly", events: stored });
    bump("archive_tombstoned", archived.tombstoned);
  }
  // After the tombstones: the windows count what the archive still stores.
  for (const threadId of summaryThreadIds) await writeThreadSummaryAfterDeletion(tx, threadId);
  bump("windows_recomputed", summaryThreadIds.length);

  const more = overflow && ids.length >= DM_LIVE_DELETIONS_OVERFLOW_BATCH && deleted.length > 0;
  return {
    work: more
      ? { satisfiesRevision: false, nextDueAt: input.now }
      : { satisfiesRevision: true, close: "done", closeReason: "ws_deletions_applied" },
    followups: [],
    counters,
  };
}

export const dmLiveDeletionsModule: ResourceModule = {
  async plan() {
    return { kind: "local", reason: "ws_deletion" };
  },
  applyLocal: applyDmLiveDeletions,
  async apply() {
    throw new Error("dm-live.deletions makes no request: there is no answer to apply");
  },
};
