import { sql, type SQL } from "drizzle-orm";

// The cut of the fixed sale facts (review 2026-12): a leaf, read by the rule's facts (`sale-homes.ts`, runtime
// `saleHomeRowOf`), the last writer before a sale (`chatter-activity.ts`, `shift-handins.ts`) and a shift's sale facts
// (`shift-reports.ts`) alike. It imports nothing of the repositories, so none of them import each other through it.

/**
 * First Moscow day whose sales take the fixed facts: a share's report day is the report whose line counts the sale
 * (runtime `saleHomeRowOf`), and the last writer before a sale is read by the message's own time (`sendBeforeSale`).
 * Sales before it keep their days and writers as they were computed.
 */
export const SALE_FACTS_FIX_FROM = "2026-12-10";

/** The cut's first instant, Moscow midnight. */
export const SALE_FACTS_FIX_FROM_ISO = `${SALE_FACTS_FIX_FROM}T00:00:00+03:00`;

/**
 * A send `a` (`client_send_attributions`) to a sale's fan before the sale `s` (`page_id`, `fan_ref`, `at`), within
 * `window`, for a lateral read: `from` joins the message's archived row `m`, `sentAt` is the moment to order by. From
 * `SALE_FACTS_FIX_FROM` the moment is the message's own time in the archive (else the client's clock, searched 5 minutes
 * wider: a client's clock runs a minute or so off); before that day the client's clock alone, as it was computed, and the
 * archive is not read at all.
 */
export function sendBeforeSale(window: SQL): { from: SQL; where: SQL; sentAt: SQL } {
  const fixed = sql`s.at >= ${SALE_FACTS_FIX_FROM_ISO}::timestamptz`;
  const slack = sql`(case when ${fixed} then interval '5 minutes' else interval '0' end)`;
  const sentAt = sql`(case when ${fixed} then coalesce(m.occurred_at, a.observed_at) else a.observed_at end)`;
  return {
    from: sql`client_send_attributions a
      left join message_archive m on ${fixed} and m.account_id = a.page_id and m.platform = a.platform and m.message_ref = a.platform_message_id`,
    where: sql`a.page_id = s.page_id and a.fan_ref = s.fan_ref
      and a.observed_at <= s.at + ${slack} and a.observed_at > s.at - ${window} - ${slack}
      and ${sentAt} <= s.at and ${sentAt} > s.at - ${window}`,
    sentAt,
  };
}
