import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { pairUnlocksWithPurchases, type PurchaseCandidate, type UnlockCandidate } from "./onlyfans-unlocks.ts";
import { notOwnAccountChatSql } from "./shift-sql.ts";

// The reads of Workboard's five live numbers of a going shift (`accountShiftLive`, apps/runtime services/shift-live.ts)
// beside the review's own reads (shift-review.ts): the fans who paid in the shift, the page's sends the archive lacks
// yet, whether a fan is online, the fans' names, and the pages whose event stream stopped. Read-only, database only.
// No read here names an amount or who sold: the live numbers say that a fan paid and waits, never for how much or whose
// the sale is.

/** A page of a going shift: its platform, and whether it is a stand-in (0435) that reads no live chats. */
export interface ShiftLivePageRow {
  id: number;
  label: string;
  platform: string;
  standIn: boolean;
}

export async function listShiftLivePages(db: Database, pageIds: readonly number[]): Promise<ShiftLivePageRow[]> {
  if (pageIds.length === 0) return [];
  const result = await db.execute<{ id: string | number; label: string; platform: string; stand_in: boolean }>(sql`
    select p.id, p.label, p.platform, p.stands_in_for_page_id is not null as stand_in
    from pages p
    where p.id = any(${sql.param(pageIds.map(String))}::bigint[])
    order by p.id`);
  return result.rows.map((row) => ({ id: Number(row.id), label: row.label, platform: row.platform, standIn: row.stand_in === true }));
}

/** A fan's payment in a chat of the shift: what it was and when, never how much or whose. */
export interface ShiftPaidEventRow {
  pageId: number;
  platform: string;
  conv: string;
  /** `ppv` — a message purchase; `tip` — a tip in the chat or a stream's. */
  kind: "ppv" | "tip";
  /** When the fan paid (the platform's time). */
  occurredAt: Date;
  /**
   * When Hub could know it: OnlyFans' purchases come by a webhook that may be late (the later of the platform's time and
   * the row's), Fansly's at the platform's time.
   */
  knownAt: Date;
  /** The exact PPV message bought when known (Fansly offer/bundle or OnlyFans unlock), else null. */
  messageRef: string | null;
}

const UNLOCK_READ_MARGIN_MS = 10 * 60_000;

/**
 * The fans' message purchases, chat tips and stream tips on these pages in [from, to): active, with money, a post's tip
 * (`creator_post_tips`) left out, each in the fan's chat on the page (for a Fansly purchase, its offer's thread first —
 * matched by buyer id or any thread of the fan on the page because the projection files offers under the model's id
 * before purchase — else the visible thread with the newest message; on OnlyFans the fan is the chat, by the fan's
 * native id when the row has no fan of Hub's). A chat with another page of ours is no fan's. Oldest first. No amount
 * and no seller is read out.
 *
 * A post's tip is told by its `receiver_transaction_ref` or (for tips alone) its `platform_tip_id = t.correlation_id`,
 * else by sender and time within 2 s when no exact tip id disagrees or already claimed that post tip. OnlyFans message
 * purchases are paired one-to-one with unlocked messages via `pairUnlocksWithPurchases`.
 */
export async function listShiftPaidEvents(
  db: Database,
  input: { pageIds: readonly number[]; from: Date; to: Date },
): Promise<ShiftPaidEventRow[]> {
  if (input.pageIds.length === 0) return [];
  const fromIso = input.from.toISOString();
  const toIso = input.to.toISOString();
  const result = await db.execute<{
    id: string | number; page_id: string | number; platform: string; conv: string; type: string;
    occurred_at: Date | string; known_at: Date | string; message_ref: string | null;
  }>(sql`
    with paid as (
      select t.id, t.platform_account_id as page_id, p.platform, t.canonical_type::text as type, t.occurred_at, t.created_at,
        coalesce(offer_media.conversation_ref, offer_bundle.conversation_ref, th.conv,
          case when p.platform = 'onlyfans' then coalesce(f.platform_user_id, t.sender_id) end) as conv,
        coalesce(f.platform_user_id, t.sender_id) as fan_ref,
        coalesce(offer_media.message_ref, offer_bundle.message_ref) as message_ref
      from transactions t
      join pages p on p.id = t.platform_account_id
      left join fans f on f.id = t.fan_id
      left join lateral (
        select
          (array_agg(h.platform_conversation_id order by h.is_visible desc, h.last_message_at desc nulls last, h.platform_conversation_id desc))[1] as conv,
          coalesce(array_agg(h.platform_conversation_id), array[]::text[]) as refs
        from (
          select h.platform_conversation_id, h.is_visible, h.last_message_at
          from page_dm_threads h
          where t.fan_id is not null and h.platform_account_id = t.platform_account_id and h.fan_id = t.fan_id
          union
          select h.platform_conversation_id, h.is_visible, h.last_message_at
          from page_dm_threads h
          where coalesce(f.platform_user_id, t.sender_id) is not null
            and h.platform_account_id = t.platform_account_id
            and h.partner_platform_user_id = coalesce(f.platform_user_id, t.sender_id)
        ) h
      ) th on true
      left join lateral (
        select mo.conversation_ref, mo.message_ref from message_media_offers mo
        where p.platform = 'fansly' and t.canonical_type = 'message_purchase' and t.correlation_id is not null
          and mo.page_id = t.platform_account_id
          and mo.media_offer_ref = t.correlation_id
          and (
            mo.fan_platform_user_id = coalesce(f.platform_user_id, t.sender_id)
            or mo.conversation_ref = any(th.refs)
          )
          and coalesce(mo.message_created_at, t.occurred_at) <= t.occurred_at
        order by coalesce(mo.fan_platform_user_id = coalesce(f.platform_user_id, t.sender_id), false) desc,
          mo.message_created_at desc nulls last, mo.message_ref desc
        limit 1
      ) offer_media on true
      left join lateral (
        select mo.conversation_ref, mo.message_ref from message_media_offers mo
        where p.platform = 'fansly' and t.canonical_type = 'message_purchase' and t.correlation_id is not null
          and offer_media.message_ref is null
          and mo.page_id = t.platform_account_id
          and mo.bundle_ref = t.correlation_id
          and (
            mo.fan_platform_user_id = coalesce(f.platform_user_id, t.sender_id)
            or mo.conversation_ref = any(th.refs)
          )
          and coalesce(mo.message_created_at, t.occurred_at) <= t.occurred_at
        order by coalesce(mo.fan_platform_user_id = coalesce(f.platform_user_id, t.sender_id), false) desc,
          mo.message_created_at desc nulls last, mo.message_ref desc
        limit 1
      ) offer_bundle on true
      where t.platform_account_id = any(${sql.param(input.pageIds.map(String))}::bigint[])
        and t.is_active and t.gross_amount_mills > 0
        and t.canonical_type in ('message_purchase', 'tip', 'stream_tip')
        and t.occurred_at >= ${fromIso}::timestamptz and t.occurred_at < ${toIso}::timestamptz
        and not exists (
          select 1 from creator_post_tips c
          where c.account_id = t.platform_account_id and c.receiver_transaction_ref = t.transaction_id)
        and not (
          t.canonical_type = 'tip' and t.correlation_id is not null
          and exists (
            select 1 from creator_post_tips c
            where c.account_id = t.platform_account_id and c.platform_tip_id = t.correlation_id))
        and not (
          t.canonical_type = 'tip'
          and exists (
            select 1 from creator_post_tips c
            where c.account_id = t.platform_account_id
              and c.tip_sender_platform_user_id = coalesce(f.platform_user_id, t.sender_id)
              and c.receiver_transaction_ref is null
              and (t.correlation_id is null or c.platform_tip_id is null)
              and c.occurred_at between t.occurred_at - interval '2 seconds' and t.occurred_at + interval '2 seconds'
              and not (
                c.platform_tip_id is not null
                and exists (
                  select 1 from transactions t2
                  where t2.platform_account_id = c.account_id
                    and t2.canonical_type = 'tip' and t2.is_active
                    and t2.correlation_id = c.platform_tip_id
                    and t2.occurred_at between c.occurred_at - interval '2 seconds' and c.occurred_at + interval '2 seconds'))))
    )
    select q.id, q.page_id, q.platform, q.conv, q.type, q.occurred_at,
      case when q.platform = 'onlyfans' then greatest(q.occurred_at, q.created_at) else q.occurred_at end as known_at,
      q.message_ref
    from paid q
    where q.conv is not null
      and ${notOwnAccountChatSql({ pageId: "q.page_id", platform: "q.platform", conv: "q.conv", fan: "q.fan_ref" })}
    order by q.occurred_at, q.page_id, q.conv`);

  const ofChats = [...new Map(
    result.rows
      .filter((row) => row.platform === "onlyfans" && row.type === "message_purchase")
      .map((row) => [`${Number(row.page_id)}:${row.conv}`, { pageId: Number(row.page_id), fanRef: row.conv }]),
  ).values()];
  const ofMessageRefByTxId = ofChats.length === 0
    ? new Map<number, string>()
    : await pairOnlyfansShiftPurchases(db, { chats: ofChats, from: input.from, to: input.to });

  return result.rows.map((row) => ({
    pageId: Number(row.page_id),
    platform: row.platform,
    conv: row.conv,
    kind: row.type === "message_purchase" ? "ppv" : "tip",
    occurredAt: new Date(row.occurred_at),
    knownAt: new Date(row.known_at),
    messageRef: row.platform === "onlyfans" && row.type === "message_purchase"
      ? (ofMessageRefByTxId.get(Number(row.id)) ?? null)
      : row.message_ref,
  }));
}

/**
 * One-to-one pairing of OnlyFans message purchases with unlocked messages (`pairUnlocksWithPurchases`) for the chats
 * that had a purchase in `[from, to)`, by native chat id (`platform_conversation_id`) so transactions with only
 * `sender_id` (no `fan_id`) and unlocks of messages older than 72 h pair identically to `onlyfans-unlocks.ts`.
 */
async function pairOnlyfansShiftPurchases(
  db: Database,
  input: { chats: ReadonlyArray<{ pageId: number; fanRef: string }>; from: Date; to: Date },
): Promise<Map<number, string>> {
  const chatKeys = new Set(input.chats.map((chat) => `${chat.pageId}:${chat.fanRef}`));
  const ofPageIds = [...new Set(input.chats.map((chat) => chat.pageId))];
  const pages = sql`${sql.param(input.chats.map((chat) => String(chat.pageId)))}::bigint[]`;
  const fans = sql`${sql.param(input.chats.map((chat) => chat.fanRef))}::text[]`;
  const marginFrom = sql`${new Date(input.from.getTime() - UNLOCK_READ_MARGIN_MS).toISOString()}::timestamptz`;
  const marginTo = sql`${new Date(input.to.getTime() + UNLOCK_READ_MARGIN_MS).toISOString()}::timestamptz`;
  const [unlocks, purchases] = await Promise.all([
    db.execute<{ page_id: string | number; fan_ref: string; message_ref: string; at: Date | string; price_mills: string | number | null }>(sql`
      select th.platform_account_id as page_id, th.platform_conversation_id as fan_ref,
        d.platform_message_id as message_ref, d.purchased_at as at, ma.price_mills
      from unnest(${pages}, ${fans}) as c(page_id, fan_ref)
      join page_dm_threads th on th.platform_account_id = c.page_id and th.platform_conversation_id = c.fan_ref
      join page_dm_messages d on d.conversation_id = th.id
      left join message_archive ma on ma.account_id = th.platform_account_id and ma.platform = 'onlyfans' and ma.message_ref = d.platform_message_id
      where d.purchased_at >= ${marginFrom} and d.purchased_at <= ${marginTo}`),
    db.execute<{ page_id: string | number; fan_ref: string | null; id: string | number; at: Date | string; gross: string | number }>(sql`
      select t.platform_account_id as page_id,
        coalesce(th.platform_conversation_id, f.platform_user_id, t.sender_id) as fan_ref,
        t.id, t.occurred_at as at, t.gross_amount_mills as gross
      from transactions t
      left join fans f on f.id = t.fan_id
      left join lateral (
        select h.platform_conversation_id from page_dm_threads h
        where h.platform_account_id = t.platform_account_id and h.fan_id = t.fan_id
        order by h.is_visible desc, h.last_message_at desc nulls last, h.platform_conversation_id desc
        limit 1
      ) th on t.fan_id is not null
      where t.platform_account_id = any(${sql.param(ofPageIds.map(String))}::bigint[])
        and t.canonical_type = 'message_purchase' and t.is_active and t.gross_amount_mills > 0
        and t.occurred_at >= ${marginFrom} and t.occurred_at <= ${marginTo}`),
  ]);
  const byChat = new Map<string, { unlocks: UnlockCandidate[]; purchases: PurchaseCandidate[] }>();
  const chatOf = (key: string) => {
    const known = byChat.get(key) ?? { unlocks: [], purchases: [] };
    byChat.set(key, known);
    return known;
  };
  for (const row of unlocks.rows) {
    chatOf(`${Number(row.page_id)}:${row.fan_ref}`).unlocks.push({
      messageRef: row.message_ref,
      at: new Date(row.at).getTime(),
      priceMills: row.price_mills === null ? null : Number(row.price_mills),
    });
  }
  for (const row of purchases.rows) {
    if (row.fan_ref === null) continue;
    const key = `${Number(row.page_id)}:${row.fan_ref}`;
    if (!chatKeys.has(key)) continue;
    chatOf(key).purchases.push({
      transactionId: Number(row.id),
      at: new Date(row.at).getTime(),
      grossMills: Number(row.gross),
      netMills: 0,
    });
  }
  const matched = new Map<number, string>();
  for (const chat of byChat.values()) {
    for (const { unlock, purchase } of pairUnlocksWithPurchases(chat.unlocks, chat.purchases)) {
      matched.set(purchase.transactionId, unlock.messageRef);
    }
  }
  return matched;
}

/**
 * The chats' fans: their thread's, else (OnlyFans alone, where the fan is the chat) the fan of that id. A Fansly chat is
 * a group whose id is no user's.
 */
const chatFanSql = (pageIds: readonly number[], convs: readonly string[]) => sql`
  select w.page_id, w.conv, coalesce(t.fan_id, fo.id) as fan_id, t.partner_display_name, t.partner_username
  from unnest(${sql.param(pageIds.map(String))}::bigint[], ${sql.param([...convs])}::text[]) as w(page_id, conv)
  join pages p on p.id = w.page_id
  left join lateral (
    select h.fan_id, h.partner_display_name, h.partner_username from page_dm_threads h
    where h.platform_account_id = w.page_id and h.platform_conversation_id = w.conv
    order by h.fan_id is null, h.last_message_at desc nulls last
    limit 1
  ) t on true
  left join fans fo on t.fan_id is null and p.platform = 'onlyfans' and fo.platform = p.platform and fo.platform_user_id = w.conv`;

/**
 * Of these chats, the ones whose fan Hub saw online since `since` (`page_fans.external_presence_at`), by the page's fan
 * row: one probe of `page_fans_fan_account_uniq` a chat. The chats' fans are materialized and the probe is fenced
 * ("offset 0"): else the planner starts from the page's fans online (`page_fans_external_presence_idx`, which it takes
 * for one row) and walks every chat for each. By `<page id>:<conversation ref>`.
 */
export async function listFanPresence(
  db: Database,
  input: { chats: ReadonlyArray<{ pageId: number; conv: string }>; since: Date },
): Promise<Set<string>> {
  if (input.chats.length === 0) return new Set();
  const result = await db.execute<{ page_id: string | number; conv: string }>(sql`
    with chat_fans as materialized (${chatFanSql(input.chats.map((chat) => chat.pageId), input.chats.map((chat) => chat.conv))})
    select c.page_id, c.conv
    from chat_fans c
    cross join lateral (
      select pf.external_presence_at from page_fans pf
      where pf.fan_id = c.fan_id and pf.platform_account_id = c.page_id
      offset 0
    ) pf
    where c.fan_id is not null and pf.external_presence_at >= ${input.since.toISOString()}::timestamptz`);
  return new Set(result.rows.map((row) => `${row.page_id}:${row.conv}`));
}

/** The name of each chat's fan as a screen says it (the display name, else the username); a chat without one is left out. By `<page id>:<conversation ref>`. */
export async function listLiveChatFans(
  db: Database,
  chats: ReadonlyArray<{ pageId: number; conv: string }>,
): Promise<Map<string, string>> {
  if (chats.length === 0) return new Map();
  const result = await db.execute<{ page_id: string | number; conv: string; name: string | null }>(sql`
    with chat_fans as (${chatFanSql(chats.map((chat) => chat.pageId), chats.map((chat) => chat.conv))})
    select c.page_id, c.conv,
      coalesce(nullif(f.display_name, ''), nullif(c.partner_display_name, ''), nullif(f.username, ''), nullif(c.partner_username, '')) as name
    from chat_fans c
    left join fans f on f.id = c.fan_id`);
  return new Map(result.rows.flatMap((row) => (row.name === null ? [] : [[`${row.page_id}:${row.conv}`, row.name] as const])));
}

/** A confirmed send on a page the archive and the socket do not hold yet (`listUnseenPageSends`). */
export interface UnseenPageSendRow {
  pageId: number;
  /** The chat: Fansly's group, the fan on OnlyFans. */
  conv: string;
  observedAt: Date;
}

/**
 * Anyone's confirmed sends on these pages in [from, to) that neither the archive nor the page's socket holds yet, a Hi
 * greeting left out: a word a paid fan already got before the archive caught up (OnlyFans' import is late by minutes),
 * whoever on the page sent it. By the sends' `(page_id, observed_at)` index.
 */
export async function listUnseenPageSends(
  db: Database,
  input: { pageIds: readonly number[]; from: Date; to: Date },
): Promise<UnseenPageSendRow[]> {
  if (input.pageIds.length === 0) return [];
  const result = await db.execute<{ page_id: string | number; conv: string; observed_at: Date | string }>(sql`
    select a.page_id, case when a.platform = 'onlyfans' then a.fan_ref else a.conversation_ref end as conv, a.observed_at
    from client_send_attributions a
    where a.page_id = any(${sql.param(input.pageIds.map(String))}::bigint[])
      and a.observed_at >= ${input.from.toISOString()}::timestamptz and a.observed_at < ${input.to.toISOString()}::timestamptz
      and a.composed_with is distinct from 'hi'
      and (case when a.platform = 'onlyfans' then a.fan_ref else a.conversation_ref end) is not null
      and not exists (
        select 1 from message_archive m where m.account_id = a.page_id and m.platform = a.platform and m.message_ref = a.platform_message_id)
      and not (a.platform = 'fansly' and exists (
        select 1 from dm_live_messages l where l.page_id = a.page_id and l.platform_message_id = a.platform_message_id))
    order by a.observed_at, a.page_id`);
  return result.rows.map((row) => ({ pageId: Number(row.page_id), conv: row.conv, observedAt: new Date(row.observed_at) }));
}

/** A page whose browser's event intake stopped: halted on a buffer it cannot take, or a loss not repaired yet. */
export interface BrowserIntakeStopRow {
  pageId: number;
  pageLabel: string;
  /** The earlier of the halt and the loss. */
  since: Date;
}

export async function listBrowserIntakeStops(db: Database, pageIds: readonly number[]): Promise<BrowserIntakeStopRow[]> {
  if (pageIds.length === 0) return [];
  const result = await db.execute<{ page_id: string | number; label: string; since: Date | string }>(sql`
    select b.page_id, p.label, min(least(b.events_halted_at, b.events_gap_since)) as since
    from page_browsers b
    join pages p on p.id = b.page_id
    where b.page_id = any(${sql.param(pageIds.map(String))}::bigint[])
      and (b.events_halted_at is not null or b.events_gap_since is not null)
    group by b.page_id, p.label
    order by b.page_id`);
  return result.rows.map((row) => ({ pageId: Number(row.page_id), pageLabel: row.label, since: new Date(row.since) }));
}
