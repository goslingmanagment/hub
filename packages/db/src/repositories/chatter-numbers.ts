import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { notOwnAccountChatSql, seenMessageSql } from "./shift-sql.ts";

// The fans of one chatter's shift for «Смены» (Chat Memory week 5, 0305/0306,
// docs/plans/2026-10-24-chat-memory/week-5.md §1): whom the chatter wrote to,
// and who of them paid. Only messages with this chatter as their author
// (client_send_attributions) count, and only ones the fan could see (a message
// deleted within `deletedUnseenSeconds` of being sent nobody saw). A chat with
// another page of ours is no fan's (`notOwnAccountChatSql`). The shift's other
// numbers — messages, replies, the fans left without an answer, PPV — are the
// review's (apps/runtime services/chatter-numbers.ts). Database only.

export interface ShiftFansRow {
  /** The fans the chatter wrote to, as `<page id>:<fan ref>` (a week counts each once). */
  writtenFans: string[];
  /** Of them: paid on the page after the chatter's first message to them in the shift, before its end. */
  paidFans: string[];
}

export interface ShiftReviewSendRow {
  pageId: number;
  platform: string;
  ref: string;
  /** The chat: Fansly's group; null on OnlyFans, whose chat is the fan (`fanRef`, the archive's conversation_ref there). */
  conversationRef: string | null;
  fanRef: string;
  composedWith: string | null;
  edited: boolean | null;
  observedAt: Date;
  inArchive: boolean;
  /** The page's socket saw it (Fansly; deleted there or not). */
  inSocket: boolean;
  /** In the archive, deleted after it was sent. */
  deleted: boolean;
}

interface ShiftSendsWindow {
  userId: number;
  pageIds: readonly number[];
  from: Date;
  to: Date;
}

/** The review and the live panel need the sends alone. */
export async function listShiftReviewSends(db: Database, input: ShiftSendsWindow): Promise<ShiftReviewSendRow[]> {
  return (await readSends(db, input)).sends;
}

/** The same sends for shift numbers, their fans counted from the very same archive matches. */
export function readShiftSendsAndFans(db: Database, input: ShiftSendsWindow & { deletedUnseenSeconds: number }) {
  return readSends(db, input, input.deletedUnseenSeconds);
}

async function readSends(
  db: Database,
  input: ShiftSendsWindow,
  deletedUnseenSeconds?: number,
): Promise<{ sends: ShiftReviewSendRow[]; fans: ShiftFansRow }> {
  if (input.pageIds.length === 0) return { sends: [], fans: { writtenFans: [], paidFans: [] } };
  const pages = sql`${sql.param(input.pageIds.map(String))}::bigint[]`;
  const from = sql`${input.from.toISOString()}::timestamptz`;
  const to = sql`${input.to.toISOString()}::timestamptz`;
  // A payment after the first visible send exists iff the last payment is at or after a visible send.
  // Read just the shift's payments once. Compare in Postgres, keeping sub-millisecond boundaries intact.
  const paid = deletedUnseenSeconds === undefined ? sql`` : sql`
    left join (
      select t.platform_account_id as page_id, fp.platform_user_id as fan_ref, max(t.occurred_at) as last_at
      from transactions t join fans fp on fp.id = t.fan_id
      where t.platform_account_id = any(${pages}) and t.occurred_at >= ${from} and t.occurred_at < ${to}
        and t.is_active and t.gross_amount_mills > 0
        and t.canonical_type in ('subscription', 'tip', 'message_purchase', 'post_purchase', 'stream_tip')
      group by 1, 2
    ) paid on paid.page_id = a.page_id and paid.fan_ref = a.fan_ref`;
  const flags = deletedUnseenSeconds === undefined ? sql`` : sql`,
      a.fan_ref is not null and ${seenMessageSql("m", deletedUnseenSeconds)}
        and ${notOwnAccountChatSql({ pageId: "a.page_id", platform: "a.platform", conv: "a.conversation_ref", fan: "a.fan_ref" })} as written,
      paid.last_at >= a.observed_at as paid`;
  const result = await db.execute<{
    page_id: string | number; platform: string; ref: string; conversation_ref: string | null; fan_ref: string; composed_with: string | null;
    edited: boolean | null; observed_at: Date | string; in_archive: boolean; in_socket: boolean; deleted: boolean;
    written?: boolean; paid?: boolean | null;
  }>(sql`
    select a.page_id, a.platform, a.platform_message_id as ref, a.conversation_ref, a.fan_ref, a.composed_with, a.edited, a.observed_at,
      m.message_ref is not null as in_archive,
      a.platform = 'fansly' and exists (
        select 1 from dm_live_messages l where l.page_id = a.page_id and l.platform_message_id = a.platform_message_id) as in_socket,
      m.deleted_at is not null as deleted${flags}
    from client_send_attributions a
    left join message_archive m on m.account_id = a.page_id and m.platform = a.platform and m.message_ref = a.platform_message_id
    ${paid}
    where a.user_id = ${input.userId} and a.page_id = any(${pages})
      and a.observed_at >= ${from} and a.observed_at < ${to}`);
  const sends = result.rows.map((row) => ({
    pageId: Number(row.page_id),
    platform: row.platform,
    ref: row.ref,
    conversationRef: row.conversation_ref,
    fanRef: row.fan_ref,
    composedWith: row.composed_with,
    edited: row.edited,
    observedAt: new Date(row.observed_at),
    inArchive: row.in_archive,
    inSocket: row.in_socket,
    deleted: row.deleted,
  }));
  const writtenFans = new Set<string>();
  const paidFans = new Set<string>();
  if (deletedUnseenSeconds !== undefined) {
    for (const row of result.rows) {
      if (!row.written) continue;
      const key = `${row.page_id}:${row.fan_ref}`;
      writtenFans.add(key);
      if (row.paid) paidFans.add(key);
    }
  }
  return { sends, fans: { writtenFans: [...writtenFans], paidFans: [...paidFans] } };
}
