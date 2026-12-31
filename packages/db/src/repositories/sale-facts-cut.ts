import { sql, type SQL } from "drizzle-orm";

// The cut of the fixed sale facts (review 2026-12): a leaf, read by the rule's facts (`sale-homes.ts`, runtime
// `saleHomeRowOf`), the last writer before a sale (`chatter-activity.ts`, `shift-handins.ts`) and a shift's sale facts
// (`shift-reports.ts`) alike. It imports nothing of the repositories, so none of them import each other through it.

/** A row `t` of `transactions` that is a sale and stands: what the reports and the claims speak of. */
export const STANDING_SALE = sql`t.is_active and t.gross_amount_mills > 0
      and t.canonical_type in ('subscription', 'tip', 'message_purchase', 'post_purchase', 'stream_tip')`;

/**
 * First Moscow day whose sales take the fixed facts: a share's report day is the report whose line counts the sale
 * (runtime `saleHomeRowOf`), and the last writer before a sale is read by the message's own time (`sendsBeforeSales`).
 * Sales before it keep their days and writers as they were computed.
 */
export const SALE_FACTS_FIX_FROM = "2026-12-10";

/** The cut's first instant, Moscow midnight. */
export const SALE_FACTS_FIX_FROM_ISO = `${SALE_FACTS_FIX_FROM}T00:00:00+03:00`;

/** First Moscow sale day on which a client report needs a matching outgoing message and a timely receipt. */
export const SALE_SEND_ARCHIVED_FROM = "2026-12-17";
export const SALE_SEND_ARCHIVED_FROM_ISO = `${SALE_SEND_ARCHIVED_FROM}T00:00:00+03:00`;
export const SALE_SEND_REPORT_LAG_MINUTES = 30;
export const SALE_SEND_REPORT_LEAD_MINUTES = 5;

/**
 * The CTEs `sent_before (sale_id, user_id, sent_at, observed_at, platform_message_id)`: the reported sends to the fan of each
 * sale within `window` before it. They come after a CTE `sales` with the columns id, page_id, fan_ref, at. The cuts follow the
 * sale's time, so earlier sales keep their writers. The first era uses the client's clock alone, the second prefers the
 * archive with a client fallback. From SALE_SEND_ARCHIVED_FROM only the archive sets the moment. The wider observed_at range
 * is an index prefilter.
 *
 * A sale of that last era finds its sends from the conversation: the fan's chat over the stretch its sales take (sales of a
 * fan within `window` of each other share one), read once by its index, is held against the reports of the same fan and
 * stretch. Looking each report up in the archive, sale by sale, took three times as long.
 */
export function sendsBeforeSales(window: SQL): SQL {
  const fixed = sql`s.at >= ${SALE_FACTS_FIX_FROM_ISO}::timestamptz`;
  const archived = sql`s.at >= ${SALE_SEND_ARCHIVED_FROM_ISO}::timestamptz`;
  const slack = sql`(case when ${fixed} then interval '5 minutes' else interval '0' end)`;
  const sentAt = sql`(case when ${fixed} then coalesce(m.occurred_at, a.observed_at) else a.observed_at end)`;
  const lag = sql`make_interval(mins => ${SALE_SEND_REPORT_LAG_MINUTES})`;
  return sql`
    buyers as (
      select b.page_id, b.fan_ref, min(b.at) as first, max(b.at) as last,
        -- Outgoing Fansly messages have no fan_native_id. Only the page's thread can tie their conversation to the fan.
        array(select th.platform_conversation_id from page_dm_threads th
          where th.platform_account_id = b.page_id and th.partner_platform_user_id = b.fan_ref) as threads
      from (
        select x.*, count(*) filter (where x.apart) over (partition by x.page_id, x.fan_ref order by x.at, x.id) as stretch
        from (
          select s.id, s.page_id, s.fan_ref, s.at,
            s.at - ${window} > lag(s.at) over (partition by s.page_id, s.fan_ref order by s.at, s.id) as apart
          from sales s where s.fan_ref is not null and ${archived}
        ) x
      ) b
      group by b.page_id, b.fan_ref, b.stretch
    ),
    buyer_messages as materialized (
      select b.page_id, b.fan_ref, b.first, m.*, m.conversation_ref = any(b.threads) as in_thread
      from buyers b cross join lateral (
        select m.platform, m.message_ref, m.conversation_ref, m.fan_native_id, m.occurred_at
        from message_archive m
        where m.account_id = b.page_id and m.occurred_at > b.first - ${window} and m.occurred_at <= b.last
          and (m.conversation_ref = any(b.threads || b.fan_ref) or m.fan_native_id = b.fan_ref)
          and m.is_sent_by_me is true and m.content_pending is not true and coalesce(m.message_type, 1) <> 2
        offset 0) m
    ),
    buyer_reports as materialized (
      select b.first, a.*
      from buyers b cross join lateral (
        select a.page_id, a.fan_ref, a.platform, a.platform_message_id, a.conversation_ref, a.user_id, a.observed_at, a.recorded_at
        from client_send_attributions a
        where a.page_id = b.page_id and a.fan_ref = b.fan_ref
          and a.observed_at > b.first - ${window} - ${lag} and a.observed_at <= b.last + ${lag}
        offset 0) a
    ),
    sent_before as materialized (
      select s.id as sale_id, a.user_id, m.occurred_at as sent_at, a.observed_at, a.platform_message_id
      from buyer_messages m
      join buyer_reports a on a.page_id = m.page_id and a.fan_ref = m.fan_ref and a.first = m.first
        and a.platform = m.platform and a.platform_message_id = m.message_ref
      join sales s on s.page_id = a.page_id and s.fan_ref = a.fan_ref and ${archived}
      where (m.fan_native_id = a.fan_ref or (m.fan_native_id is null and (
          (a.platform = 'onlyfans' and m.conversation_ref = a.fan_ref)
          or (a.platform = 'fansly' and m.conversation_ref = a.conversation_ref and m.in_thread))))
        and a.recorded_at <= m.occurred_at + ${lag}
        and a.recorded_at >= m.occurred_at - make_interval(mins => ${SALE_SEND_REPORT_LEAD_MINUTES})
        and a.observed_at <= s.at + ${lag} and a.observed_at > s.at - ${window} - ${lag}
        and m.occurred_at <= s.at and m.occurred_at > s.at - ${window}
      union all
      select s.id, w.*
      from sales s cross join lateral (
        select a.user_id, ${sentAt} as sent_at, a.observed_at, a.platform_message_id
        from client_send_attributions a
        left join message_archive m on ${fixed} and m.account_id = a.page_id and m.platform = a.platform and m.message_ref = a.platform_message_id
        where a.page_id = s.page_id and a.fan_ref = s.fan_ref
          and a.observed_at <= s.at + ${slack} and a.observed_at > s.at - ${window} - ${slack}
          and ${sentAt} <= s.at and ${sentAt} > s.at - ${window}
        offset 0) w
      where not ${archived}
    )`;
}

/** Of `sent_before`, the last of each sale: of two sends of one moment the later the client saw, then the later id (a stable answer, read after read). */
export const lastSentBefore = (): SQL => sql`w.sale_id, w.sent_at desc, w.observed_at desc, w.platform_message_id desc`;

/** Candidate purchases by credit day, before shareDayOf chooses the person's actual credit. Read current lines
 * and active deliveries directly: the purchase's stored home can predate the latest hand-in. */
export function salesReportedBetween(from: string, to: string, users?: readonly number[]): SQL {
  const who = users === undefined ? null : sql`${sql.param(users.map(String))}::bigint[]`;
  return sql`
    select (line->>'transactionId')::bigint
    from shift_handins h
    join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version
    cross join lateral jsonb_array_elements(v.lines) as line
    where h.state = 'submitted' and h.report_date between ${from}::date and ${to}::date
      ${who === null ? sql`` : sql`and h.user_id = any(${who})`}
      and line->>'transactionId' is not null and line->>'alreadyIn' is null and (line->>'amountMills')::bigint > 0
    union all
    select d.transaction_id
    from sale_decision_deliveries x join sale_owner_decisions d on d.id = x.decision_id
    left join shifts s on s.id = x.shift_id
    where d.state = 'active' and d.transaction_id is not null
      ${who === null ? sql`` : sql`and x.recipient_user_id = any(${who})`}
      and (case when x.state = 'applied' then x.report_date
                when x.state = 'pending' then s.report_date
           end) between ${from}::date and ${to}::date`;
}
