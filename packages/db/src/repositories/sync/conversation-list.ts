import { sql } from "drizzle-orm";

import { FANSLY_DM_MESSAGE_SYNC_EXCLUDED_REASON_KEY } from "@agency_hub_core/shared";

import type { Database } from "../../client.ts";
import type { DmSenderRole } from "../page-dm.ts";
import { jsonParam, textArrayParam, timestampParam, toDate, toRequiredDate } from "./values.ts";

// The Fansly Sync Engine's conversation list (plan §6.2 "Список чатов пишет
// только свои поля", design §5.3): the thread state its resource reads and
// the one writer it writes through.
//
// The list writer owns the list's fields of `page_dm_threads` — the partner
// and its fan, flags, unread count, tier, the `last_message_*` head block,
// visibility, the membership generation, the seen times — and the two list
// keys of `metadata` (`unresolvedIdentity`, `messageSyncExcludedReason`). It
// NEVER writes the stored window (`stored_*`, newest/oldest stored ids, last
// fan/model times), the coverage verdict, `last_message_sync_at` or the chain
// columns: those belong to the message reads (I9), so the legacy sweep's
// stale-snapshot write-back cannot happen here. It never nulls a partner or
// a fan it bound before: a pass that did not resolve the partner keeps them
// (dm map §14.2 item 3).

export interface PageDmThreadListState {
  id: number;
  platformConversationId: string;
  fanId: number | null;
  partnerPlatformUserId: string | null;
  partnerUsername: string | null;
  partnerDisplayName: string | null;
  conversationFlags: number;
  unreadCount: number;
  subscriptionTierId: string | null;
  lastMessageId: string | null;
  lastUnreadMessageId: string | null;
  lastMessageAt: Date | null;
  lastMessageSenderId: string | null;
  lastMessageSenderRole: DmSenderRole;
  lastMessagePreview: string | null;
  isVisible: boolean;
  lastSeenGeneration: number | null;
  metadata: Record<string, unknown>;
  /** The message reads' own position (read-only here): what a list head is
   *  compared with to decide whether the chat needs a read. */
  newestStoredMessageId: string | null;
  headConfirmedId: string | null;
  /** The receipt of the newest head read the chain joined (`writeThreadChain`,
   *  `head_confirmed_at`); read-only here: a list head above the chain that
   *  such a read, received late enough, did not show asks for no read. */
  headConfirmedAt: Date | null;
  /** The list writer's last write of the row (`last_seen_at`): what a skip
   *  of an unchanged chat is bounded by (`listRowWriteNeeded`). */
  lastSeenAt: Date | null;
  updatedAt: Date;
}

type ListStateSqlRow = {
  id: string;
  platformConversationId: string;
  fanId: string | null;
  partnerPlatformUserId: string | null;
  partnerUsername: string | null;
  partnerDisplayName: string | null;
  conversationFlags: number;
  unreadCount: number;
  subscriptionTierId: string | null;
  lastMessageId: string | null;
  lastUnreadMessageId: string | null;
  lastMessageAt: Date | string | null;
  lastMessageSenderId: string | null;
  lastMessageSenderRole: DmSenderRole;
  lastMessagePreview: string | null;
  isVisible: boolean;
  lastSeenGeneration: string | null;
  metadata: Record<string, unknown> | null;
  newestStoredMessageId: string | null;
  headConfirmedId: string | null;
  headConfirmedAt: Date | string | null;
  lastSeenAt: Date | string | null;
  updatedAt: Date | string;
};

const listStateColumns = sql`
  t.id::text as id,
  t.platform_conversation_id as "platformConversationId",
  t.fan_id::text as "fanId",
  t.partner_platform_user_id as "partnerPlatformUserId",
  t.partner_username as "partnerUsername",
  t.partner_display_name as "partnerDisplayName",
  t.conversation_flags as "conversationFlags",
  t.unread_count as "unreadCount",
  t.subscription_tier_id as "subscriptionTierId",
  t.last_message_id as "lastMessageId",
  t.last_unread_message_id as "lastUnreadMessageId",
  t.last_message_at as "lastMessageAt",
  t.last_message_sender_id as "lastMessageSenderId",
  t.last_message_sender_role::text as "lastMessageSenderRole",
  t.last_message_preview as "lastMessagePreview",
  t.is_visible as "isVisible",
  t.last_seen_generation::text as "lastSeenGeneration",
  t.metadata,
  t.newest_stored_message_id as "newestStoredMessageId",
  t.head_confirmed_id as "headConfirmedId",
  t.head_confirmed_at as "headConfirmedAt",
  t.last_seen_at as "lastSeenAt",
  t.updated_at as "updatedAt"
`;

function normalizeListState(row: ListStateSqlRow): PageDmThreadListState {
  return {
    id: Number(row.id),
    platformConversationId: row.platformConversationId,
    fanId: row.fanId === null ? null : Number(row.fanId),
    partnerPlatformUserId: row.partnerPlatformUserId,
    partnerUsername: row.partnerUsername,
    partnerDisplayName: row.partnerDisplayName,
    conversationFlags: Number(row.conversationFlags),
    unreadCount: Number(row.unreadCount),
    subscriptionTierId: row.subscriptionTierId,
    lastMessageId: row.lastMessageId,
    lastUnreadMessageId: row.lastUnreadMessageId,
    lastMessageAt: toDate(row.lastMessageAt),
    lastMessageSenderId: row.lastMessageSenderId,
    lastMessageSenderRole: row.lastMessageSenderRole,
    lastMessagePreview: row.lastMessagePreview,
    isVisible: row.isVisible,
    lastSeenGeneration: row.lastSeenGeneration === null ? null : Number(row.lastSeenGeneration),
    metadata: row.metadata ?? {},
    newestStoredMessageId: row.newestStoredMessageId,
    headConfirmedId: row.headConfirmedId,
    headConfirmedAt: toDate(row.headConfirmedAt),
    lastSeenAt: toDate(row.lastSeenAt),
    updatedAt: toDate(row.updatedAt)!,
  };
}

/** The list state of the page's threads among these group ids. */
export async function listPageDmThreadListStates(
  db: Database,
  input: { platformAccountId: number; platformConversationIds: readonly string[] },
): Promise<PageDmThreadListState[]> {
  const ids = [...new Set(input.platformConversationIds)];
  if (ids.length === 0) return [];
  const result = await db.execute<ListStateSqlRow>(sql`
    select ${listStateColumns}
      from page_dm_threads t
     where t.platform_account_id = ${input.platformAccountId}
       and t.platform_conversation_id = any(${textArrayParam(ids)})
     order by t.id
  `);
  return result.rows.map(normalizeListState);
}

export interface PageDmConversationListFieldsInput {
  platformAccountId: number;
  platformConversationId: string;
  /** Null keeps the fan the row is bound to (never unbinds). */
  fanId: number | null;
  /** Null keeps the stored partner (never unbinds). */
  partnerPlatformUserId: string | null;
  partnerUsername: string | null;
  partnerDisplayName: string | null;
  /** The list row's own fields; absent (a group detail) keeps the stored ones. */
  list?: {
    conversationFlags: number;
    unreadCount: number;
    subscriptionTierId: string | null;
    lastUnreadMessageId: string | null;
  };
  /** The head block as the row should hold it; absent keeps the stored one. */
  head?: {
    lastMessageId: string | null;
    lastMessageAt: Date | null;
    lastMessageSenderId: string | null;
    lastMessageSenderRole: DmSenderRole;
    lastMessagePreview: string | null;
  };
  /** A full walk's membership generation; null keeps the stamp (monotonic). */
  lastSeenGeneration: number | null;
  /** The list's two metadata keys; every other key is kept. */
  unresolvedIdentity: boolean;
  messageSyncExcludedReason: string | null;
}

export interface PageDmConversationListFieldsResult {
  id: number;
  fanId: number | null;
  partnerPlatformUserId: string | null;
  metadata: Record<string, unknown>;
  /** The row did not exist before this write. */
  inserted: boolean;
}

/**
 * The conversation list's writer (design §5.3): insert the thread, or update
 * only the list's fields of it. A listed thread is visible. See the header of
 * this file for what it never writes.
 */
export async function upsertPageDmConversationListFields(
  db: Database,
  input: PageDmConversationListFieldsInput,
): Promise<PageDmConversationListFieldsResult> {
  const listMetadata: Record<string, unknown> = {};
  if (input.unresolvedIdentity) listMetadata.unresolvedIdentity = true;
  if (input.messageSyncExcludedReason !== null) {
    listMetadata[FANSLY_DM_MESSAGE_SYNC_EXCLUDED_REASON_KEY] = input.messageSyncExcludedReason;
  }
  const list = input.list;
  const head = input.head;
  const listSet = list === undefined
    ? sql``
    : sql`,
           conversation_flags = excluded.conversation_flags,
           unread_count = excluded.unread_count,
           subscription_tier_id = excluded.subscription_tier_id,
           last_unread_message_id = excluded.last_unread_message_id`;
  const headSet = head === undefined
    ? sql``
    : sql`,
           last_message_id = excluded.last_message_id,
           last_message_at = excluded.last_message_at,
           last_message_sender_id = excluded.last_message_sender_id,
           last_message_sender_role = excluded.last_message_sender_role,
           last_message_preview = excluded.last_message_preview`;
  const result = await db.execute<{
    id: string;
    fanId: string | null;
    partnerPlatformUserId: string | null;
    metadata: Record<string, unknown> | null;
    inserted: boolean;
  }>(sql`
    insert into page_dm_threads as t (
      platform_account_id, platform_conversation_id, fan_id,
      partner_platform_user_id, partner_username, partner_display_name,
      conversation_flags, unread_count, subscription_tier_id, last_unread_message_id,
      last_message_id, last_message_at, last_message_sender_id, last_message_sender_role, last_message_preview,
      is_visible, last_seen_generation, metadata, last_seen_at, updated_at
    ) values (
      ${input.platformAccountId}, ${input.platformConversationId}, ${input.fanId}::bigint,
      ${input.partnerPlatformUserId}::text, ${input.partnerUsername}::text, ${input.partnerDisplayName}::text,
      ${list?.conversationFlags ?? 0}::int, ${list?.unreadCount ?? 0}::int, ${list?.subscriptionTierId ?? null}::text,
      ${list?.lastUnreadMessageId ?? null}::text,
      ${head?.lastMessageId ?? null}::text, ${timestampParam(head?.lastMessageAt)}, ${head?.lastMessageSenderId ?? null}::text,
      ${head?.lastMessageSenderRole ?? "unknown"}::dm_sender_role, ${head?.lastMessagePreview ?? null}::text,
      true, ${input.lastSeenGeneration}::bigint, ${jsonParam(listMetadata)}, clock_timestamp(), clock_timestamp()
    )
    on conflict (platform_account_id, platform_conversation_id) do update
       set fan_id = coalesce(excluded.fan_id, t.fan_id),
           partner_platform_user_id = coalesce(excluded.partner_platform_user_id, t.partner_platform_user_id),
           partner_username = coalesce(excluded.partner_username, t.partner_username),
           partner_display_name = coalesce(excluded.partner_display_name, t.partner_display_name)${listSet}${headSet},
           is_visible = true,
           last_seen_generation = case
             when excluded.last_seen_generation is null then t.last_seen_generation
             when t.last_seen_generation is null then excluded.last_seen_generation
             else greatest(t.last_seen_generation, excluded.last_seen_generation) end,
           metadata = (coalesce(t.metadata, '{}'::jsonb) - 'unresolvedIdentity' - ${FANSLY_DM_MESSAGE_SYNC_EXCLUDED_REASON_KEY}::text)
             || excluded.metadata,
           last_seen_at = clock_timestamp(),
           updated_at = clock_timestamp()
    returning t.id::text as id, t.fan_id::text as "fanId", t.partner_platform_user_id as "partnerPlatformUserId",
              t.metadata, (t.xmax = 0) as inserted
  `);
  const row = result.rows[0];
  if (!row) throw new Error(`The conversation list writer returned no row for ${input.platformConversationId}`);
  return {
    id: Number(row.id),
    fanId: row.fanId === null ? null : Number(row.fanId),
    partnerPlatformUserId: row.partnerPlatformUserId,
    metadata: row.metadata ?? {},
    inserted: row.inserted,
  };
}

/** The epoch ms of a timestamp column's value (null stays null). */
function instantOf(value: Date | null): number | null {
  return value === null ? null : value.getTime();
}

/** Whether a stored list metadata key holds what the writer would leave: the
 *  writer drops the key and merges it back only when it has a value, so a key
 *  present with any other value, or present at all when the input has none,
 *  is a change. */
function listMetadataKeyMatches(metadata: Record<string, unknown>, key: string, wanted: unknown): boolean {
  const present = Object.prototype.hasOwnProperty.call(metadata, key);
  return wanted === undefined ? !present : present && metadata[key] === wanted;
}

/**
 * Whether `upsertPageDmConversationListFields(input)` would change a stored
 * column of the row `existing` (the list's own fields; `last_seen_at` and
 * `updated_at`, which every write stamps, aside): one comparison per
 * expression of its `DO UPDATE SET`, in its order. A false answer means the
 * write would only stamp the two times. Pure; the caller decides what a
 * skipped stamp costs (the freshness floor, the open finds).
 */
export function listRowWriteNeeded(existing: PageDmThreadListState, input: PageDmConversationListFieldsInput): boolean {
  // coalesce(excluded.x, t.x): a non-null input that differs.
  if (input.fanId !== null && input.fanId !== existing.fanId) return true;
  if (input.partnerPlatformUserId !== null && input.partnerPlatformUserId !== existing.partnerPlatformUserId) return true;
  if (input.partnerUsername !== null && input.partnerUsername !== existing.partnerUsername) return true;
  if (input.partnerDisplayName !== null && input.partnerDisplayName !== existing.partnerDisplayName) return true;
  const list = input.list;
  if (list !== undefined) {
    if (list.conversationFlags !== existing.conversationFlags) return true;
    if (list.unreadCount !== existing.unreadCount) return true;
    if (list.subscriptionTierId !== existing.subscriptionTierId) return true;
    if (list.lastUnreadMessageId !== existing.lastUnreadMessageId) return true;
  }
  const head = input.head;
  if (head !== undefined) {
    if (head.lastMessageId !== existing.lastMessageId) return true;
    if (instantOf(head.lastMessageAt) !== instantOf(existing.lastMessageAt)) return true;
    if (head.lastMessageSenderId !== existing.lastMessageSenderId) return true;
    if (head.lastMessageSenderRole !== existing.lastMessageSenderRole) return true;
    if (head.lastMessagePreview !== existing.lastMessagePreview) return true;
  }
  // is_visible = true
  if (existing.isVisible !== true) return true;
  // last_seen_generation: monotonic, null keeps the stamp.
  if (input.lastSeenGeneration !== null
    && (existing.lastSeenGeneration === null || input.lastSeenGeneration > existing.lastSeenGeneration)) return true;
  // metadata: the two list keys dropped, then merged from the input; every
  // other key kept.
  if (!listMetadataKeyMatches(existing.metadata, "unresolvedIdentity", input.unresolvedIdentity ? true : undefined)) return true;
  if (!listMetadataKeyMatches(
    existing.metadata,
    FANSLY_DM_MESSAGE_SYNC_EXCLUDED_REASON_KEY,
    input.messageSyncExcludedReason ?? undefined,
  )) return true;
  return false;
}

/** What a page's reads of the conversation list since one `.find`'s first
 *  demand tell it about its chat (step 3b, the shared list-head read). */
export interface DmFindSharedRead {
  /** The chat's thread was written by the list's writer (a list page or a
   *  group detail applied: `last_seen_at`) since the find's first demand — a
   *  read served the chat. */
  found: boolean;
  /** The first read of the list head (offset 0) by one of the list's keys
   *  admitted since the find's first demand whose answer was applied; null
   *  while there is none. An admission without its applied answer proves
   *  nothing. */
  headRead: { attemptId: number; resource: string; subject: string; admittedAt: Date } | null;
}

/**
 * The shared list-head read of one `dm-conversations.find` row (`workId`):
 * by the database clock, from the attempt journal and the thread row — a read
 * admitted before the find's first demand may have been served before the
 * chat existed, so only the later ones count as its head read.
 */
export async function readDmFindSharedRead(
  db: Database,
  input: {
    workId: number;
    pageId: number;
    platformConversationId: string;
    /** The list's operation (`messaging.groups`). */
    listOperation: string;
    /** The keys whose list reads write the threads they serve. */
    listKeys: readonly string[];
  },
): Promise<DmFindSharedRead> {
  const result = await db.execute<{
    found: boolean;
    attemptId: string | null;
    resource: string | null;
    subject: string | null;
    admittedAt: Date | string | null;
  }>(sql`
    with demand as (
      select w.first_demand_at from sync_work w where w.id = ${input.workId}
    )
    select exists (
             select 1
               from page_dm_threads t
              where t.platform_account_id = ${input.pageId}
                and t.platform_conversation_id = ${input.platformConversationId}
                and t.last_seen_at >= d.first_demand_at
           ) as found,
           r.id::text as "attemptId", r.resource, r.subject, r.admitted_at as "admittedAt"
      from demand d
      left join lateral (
        select a.id, a.resource, a.subject, a.admitted_at
          from sync_attempts a
         where a.page_id = ${input.pageId}
           and not a.shadow
           and a.admitted_at >= d.first_demand_at
           and a.operation = ${input.listOperation}
           and a.resource = any(${textArrayParam(input.listKeys)})
           and a.request -> 'params' ->> 'offset' = '0'
           and a.apply_state = 'applied'
         order by a.admitted_at, a.id
         limit 1
      ) r on true
  `);
  const row = result.rows[0];
  if (row === undefined) return { found: false, headRead: null };
  const read = row.attemptId === null || row.resource === null || row.admittedAt === null
    ? null
    : { attemptId: Number(row.attemptId), resource: row.resource, subject: row.subject ?? "", admittedAt: toRequiredDate(row.admittedAt) };
  return { found: row.found === true, headRead: read };
}
