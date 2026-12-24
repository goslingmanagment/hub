import { sql, type SQL } from "drizzle-orm";

// The SQL rules the shift reads share — «Разбор смены» (shift-review.ts), the
// numbers of «Смены» (chatter-numbers.ts), «Что продаёт» (team-sales.ts) — so
// all count one chat and one PPV alike.

function tableOf(alias: string): SQL {
  if (!/^[a-z_][a-z0-9_]*$/.test(alias)) throw new Error(`Invalid SQL alias: ${alias}`);
  return sql.raw(alias);
}

/**
 * The chat (its page, platform and conversation ref) is not one with another
 * page of this hub (e.g., two creator pages of the same agency forwarding media
 * to each other): that side is ours, not a fan — every message of the chat,
 * the page's too. On OnlyFans the conversation ref names the other account; on
 * Fansly the chat's thread names its partner, and the fan's messages carry its
 * id (`fan`: the row's other side, when it names it). Known account ids are
 * unique among a platform's pages (pages_platform_external_id_uniq).
 */
export function notOwnAccountChatSql(columns: { pageId: string; platform: string; conv: string; fan: string }): SQL {
  const [pageId, platform, conv, fan] = [columns.pageId, columns.platform, columns.conv, columns.fan].map(columnOf);
  // Our pages and the threads with them are sets read once a query (hashed subplans), not a lookup for every row:
  // thousands of rows a shift. A row with no conversation ref (an OnlyFans send) is no thread's.
  const ours = sql`(select own.platform, own.external_page_id from pages own)`;
  return sql`(coalesce((${platform}, ${conv}) not in ${ours}, true) and coalesce((${platform}, ${fan}) not in ${ours}, true)
    and coalesce((${pageId}, ${conv}) not in (
    select t.platform_account_id, t.platform_conversation_id
    from page_dm_threads t
    join pages p on p.id = t.platform_account_id
    join pages own on own.platform = p.platform and own.external_page_id = t.partner_platform_user_id
  ), true))`;
}

/** The message_archive row aliased `alias` is not of a chat with another page of this hub (`notOwnAccountChatSql`). */
export function notOwnAccountMessageSql(alias: string): SQL {
  tableOf(alias);
  return notOwnAccountChatSql({ pageId: `${alias}.account_id`, platform: `${alias}.platform`, conv: `${alias}.conversation_ref`, fan: `${alias}.fan_native_id` });
}

/**
 * The message_archive row aliased `alias` was there for the other side to see: not deleted, or deleted `unseenSeconds`
 * after it was sent or later (owner, 2026-11-08). One deleted sooner most likely nobody saw: a fan's starts no wait, a
 * page's answers none and is not the chatter's message. A Fansly deletion keeps the text (`deleted_at` alone). A
 * deletion that came before the message's content (a content_pending stub, no text) goes by the same rule: Fansly's
 * socket names the send time, and most such stubs are sends recalled within seconds (production, 2026-11-08).
 */
export function seenMessageSql(alias: string, unseenSeconds: number): SQL {
  const m = tableOf(alias);
  return sql`(${m}.deleted_at is null or ${m}.deleted_at >= ${m}.occurred_at + make_interval(secs => ${unseenSeconds}))`;
}

/**
 * The chatter's send (client_send_attributions `send`, with its row of message_archive `message`, left-joined) went to a fan
 * who could see it (`seenMessageSql`), not to another page of ours (`notOwnAccountChatSql`). A fan is written to by such a
 * message alone, wherever that is counted: a shift's numbers, a person's statistics, Workboard's rows of kind `shift`.
 */
export function wroteToFanSql(send: string, message: string, unseenSeconds: number): SQL {
  return sql`(${seenMessageSql(message, unseenSeconds)}
    and ${notOwnAccountChatSql({ pageId: `${send}.page_id`, platform: `${send}.platform`, conv: `${send}.conversation_ref`, fan: `${send}.fan_ref` })})`;
}

/**
 * The files of a message (`message_archive.media_metadata`, a qualified column) as one key: their platform ids, sorted;
 * '' — none. Two sends of one file set carry one key (a Fansly or OnlyFans media id is the file's, not the message's).
 */
export function mediaKeySql(column: string): SQL {
  const files = columnOf(column);
  return sql`(case when jsonb_typeof(${files}) = 'array' and jsonb_array_length(${files}) > 0
    then coalesce((select string_agg(e->>'id', ',' order by e->>'id') from jsonb_array_elements(${files}) e), '')
    else '' end)`;
}

/** `mediaKeySql` of the page's message_archive row aliased `alias`; '' for a fan's. */
export function sentMediaKeySql(alias: string): SQL {
  return sql`(case when ${tableOf(alias)}.is_sent_by_me then ${mediaKeySql(`${alias}.media_metadata`)} else '' end)`;
}

/**
 * A broadcast with names (owner, 2026-11-08): one file set at one price (none — 0) from one sender (the reported
 * author; no author — one unknown sender) to `minChats` chats of a page or more within an hour is a mass message, the
 * texts and names in it different or not. A message of it stays personal when it carries a live answer: `ownWords`
 * words or more of its own beyond the broadcast's template — words no other message of the broadcast within an hour
 * of it has (letters and digits, two or more). A Fansly mass message (type 2) is one already; a Hi greeting (`hi`)
 * never is.
 *
 * Produces broadcast_refs (page_id, ref) from a source with one row per send and a non-null
 * conversation. Use the reported author_id the messages already carry. Unknown authors belong to the same batch.
 *
 * One hour opens at each send. A send at t contributes its chat to starts in (t - 1h, t].
 * Clip that interval at the preceding send to the same chat: a chat contributes at most once.
 * At each timestamp the probes see the running count BEFORE both boundary changes (open left,
 * closed right). Peers at the same timestamp see the same count. The last qualifying start
 * at or before a send tells whether any qualifying hour covers it. This avoids comparing
 * every send to every other send on pages with thousands of identical deliveries.
 *
 * Only batches with a possible live reply need tokenising. A copy of the exact text less than
 * an hour away leaves no words of its own. In a batch that does need the check, ALL sends
 * participate, including copies and sends outside a qualifying hour.
 */
export function broadcastCtesSql(source: string, input: { minChats: number; ownWords: number }): SQL {
  const pm = tableOf(source);
  return sql`
    broadcast_sends as (
      select pm.page_id, pm.conv, pm.ref, pm.at, pm.text_plain,
        dense_rank() over (order by pm.page_id, pm.media_key, coalesce(pm.price_mills, 0), pm.author_id) as batch
      from ${pm} pm
      where pm.sent and not pm.hi and pm.media_key <> '' and coalesce(pm.message_type, 1) <> 2
    ),
    broadcast_intervals as (
      select s.*, greatest(at - interval '1 hour', lag(at) over (partition by batch, conv order by at)) as since
      from broadcast_sends s
    ),
    broadcast_counts as (
      select s.page_id, s.batch, s.ref, s.at, case when e.probe then s.text_plain end as body, e.probe,
        sum(e.delta) over (partition by s.batch order by e.tick, e.probe desc) as chats
      from broadcast_intervals s
      cross join lateral (values (s.at, true, 0), (s.since, false, 1), (s.at, false, -1)) e(tick, probe, delta)
    ),
    broadcast_windows as (
      select page_id, batch, ref, at, body,
        max(at) filter (where chats >= ${input.minChats}) over (partition by batch order by at) as opened,
        lag(at) over same_text as prev_copy, lead(at) over same_text as next_copy
      from broadcast_counts where probe
      window same_text as (partition by batch, body order by at)
    ),
    broadcast_flags as materialized (
      select *, at < opened + interval '1 hour' as held from broadcast_windows
    ),
    broadcast_words as (
      select o.page_id, o.ref, o.at,
        lag(o.at) over same_word as before, lead(o.at) over same_word as after
      from broadcast_flags o
      cross join lateral (
        select distinct w from regexp_split_to_table(lower(coalesce(o.body, '')), '[^[:alnum:]]+') w where length(w) >= 2
      ) words
      where o.batch in (
        select batch from broadcast_flags where held
          and (prev_copy is null or prev_copy <= at - interval '1 hour')
          and (next_copy is null or next_copy >= at + interval '1 hour'))
      window same_word as (partition by o.batch, words.w order by o.at)
    ),
    broadcast_live as materialized (
      select page_id, ref
      from broadcast_words
      where not coalesce(before > at - interval '1 hour', false) and not coalesce(after < at + interval '1 hour', false)
      group by page_id, ref
      having count(*) >= ${input.ownWords}
    ),
    broadcast_refs as materialized (
      select s.page_id, s.ref
      from broadcast_flags s
      where s.held and not exists (select 1 from broadcast_live l where l.page_id = s.page_id and l.ref = s.ref)
    )`;
}

/** A qualified column (`alias.column`) put into a SQL builder's text; anything else throws. */
export function columnOf(column: string): SQL {
  if (!/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/.test(column)) throw new Error(`Invalid SQL column: ${column}`);
  return sql.raw(column);
}

/**
 * A priced page message bought — the one rule of «Разбор смены», the numbers of «Смены», «Что продаёт» and the coverage
 * of mass messages; the columns name the message's page, platform, ref, chat and time. Fansly: its offer purchased, an
 * order of it, or — the offer's state stuck at 'unknown' — a purchase of its media or bundle by this chat's fan after it,
 * with no later message of the chat carrying the same offer before the purchase (an offer is sent to many fans, and again
 * to one). OnlyFans: the message unlocked.
 */
export function ppvBoughtSql(columns: { pageId: string; platform: string; ref: string; conv: string; at: string }): SQL {
  const [pageId, platform, ref, conv, at] = [columns.pageId, columns.platform, columns.ref, columns.conv, columns.at].map(columnOf);
  return sql`(case ${platform}
    when 'fansly' then
      exists (select 1 from message_media_offers mo where mo.page_id = ${pageId} and mo.message_ref = ${ref} and mo.purchase_state = 'purchased')
      or exists (select 1 from media_orders o where o.page_id = ${pageId} and o.message_ref = ${ref})
      or exists (
        select 1 from message_media_offers mo
        join page_dm_threads th on th.platform_account_id = mo.page_id and th.platform_conversation_id = ${conv}
        join transactions t on t.platform_account_id = mo.page_id and t.fan_id = th.fan_id
        where mo.page_id = ${pageId} and mo.message_ref = ${ref}
          and t.canonical_type = 'message_purchase' and t.is_active and t.occurred_at >= ${at}
          and t.correlation_id in (mo.media_offer_ref, mo.bundle_ref)
          and not exists (
            select 1 from message_archive later
            join message_media_offers lo on lo.page_id = later.account_id and lo.message_ref = later.message_ref
            where later.account_id = ${pageId} and later.conversation_ref = ${conv} and later.is_sent_by_me
              and later.occurred_at > ${at} and later.occurred_at <= t.occurred_at
              and (lo.media_offer_ref = t.correlation_id or lo.bundle_ref = t.correlation_id)))
    when 'onlyfans' then exists (
      select 1 from page_dm_messages d where d.platform_account_id = ${pageId} and d.platform_message_id = ${ref} and d.purchased_at is not null)
    else false
  end)`;
}
