import { sql, type SQL } from "drizzle-orm";

// The cut of the fixed sale facts (review 2026-12): a leaf, read by the rule's facts (`sale-homes.ts`, runtime
// `saleHomeRowOf`), the last writer before a sale (`chatter-activity.ts`, `shift-handins.ts`) and a shift's sale facts
// (`shift-reports.ts`) alike. It imports nothing of the repositories, so none of them import each other through it.

/** A row `t` of `transactions` that is a sale and stands: what the reports and the claims speak of. */
export const STANDING_SALE = sql`t.is_active and t.gross_amount_mills > 0
      and t.canonical_type in ('subscription', 'tip', 'message_purchase', 'post_purchase', 'stream_tip')`;

/**
 * First Moscow day whose sales take the fixed facts: a share's report day is the report whose line counts the sale
 * (runtime `saleHomeRowOf`), and the last writer before a sale is read by the message's own time (`sendBeforeSale`).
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
 * A send `a` to the fan of sale `s` within `window`. Both cuts follow the sale's time, so earlier sales keep their
 * writers. The first era uses the client's clock alone, the second prefers the archive with a client fallback.
 * From SALE_SEND_ARCHIVED_FROM only the archive sets the moment. The wider observed_at range is an index prefilter.
 */
export function sendBeforeSale(window: SQL): { from: SQL; where: SQL; sentAt: SQL } {
  const fixed = sql`s.at >= ${SALE_FACTS_FIX_FROM_ISO}::timestamptz`;
  const archived = sql`s.at >= ${SALE_SEND_ARCHIVED_FROM_ISO}::timestamptz`;
  const slack = sql`(case when ${archived} then make_interval(mins => ${SALE_SEND_REPORT_LAG_MINUTES})
    when ${fixed} then interval '5 minutes' else interval '0' end)`;
  const sentAt = sql`(case when ${archived} then m.occurred_at
    when ${fixed} then coalesce(m.occurred_at, a.observed_at) else a.observed_at end)`;
  // Outgoing Fansly messages have no fan_native_id. Only the page's thread can tie their conversation to the fan.
  const fanMatchesArchive = sql`(
    m.fan_native_id = a.fan_ref
    or (m.fan_native_id is null and m.conversation_ref is not null and (
      (a.platform = 'onlyfans' and m.conversation_ref = a.fan_ref)
      or (a.platform = 'fansly' and a.conversation_ref = m.conversation_ref and exists (
        select 1 from page_dm_threads th
        where th.platform_account_id = m.account_id
          and th.platform_conversation_id = m.conversation_ref
          and th.partner_platform_user_id = a.fan_ref
      ))
    ))
  )`;
  return {
    from: sql`client_send_attributions a
      left join message_archive m on ${fixed} and m.account_id = a.page_id and m.platform = a.platform and m.message_ref = a.platform_message_id`,
    where: sql`a.page_id = s.page_id and a.fan_ref = s.fan_ref
      and a.observed_at <= s.at + ${slack} and a.observed_at > s.at - ${window} - ${slack}
      and (not ${archived} or (
        m.id is not null and m.content_pending is not true and m.is_sent_by_me is true
        and m.occurred_at is not null and coalesce(m.message_type, 1) <> 2
        and ${fanMatchesArchive}
        and a.recorded_at <= m.occurred_at + make_interval(mins => ${SALE_SEND_REPORT_LAG_MINUTES})
        and a.recorded_at >= m.occurred_at - make_interval(mins => ${SALE_SEND_REPORT_LEAD_MINUTES})
      ))
      and ${sentAt} <= s.at and ${sentAt} > s.at - ${window}`,
    sentAt,
  };
}
