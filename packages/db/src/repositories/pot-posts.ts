import { millsFromDollars, millsFromInteger, type MillsLike } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { tryAcquireDmArchiveWriterFenceLock } from "./erasure-fence.ts";
import { findPotByCode, lockWorkboardPots, readPotsSwitch } from "./pots.ts";
import { enqueueSaleHomeRefreshDays } from "./sale-homes.ts";

export interface PotPost {
  pageLabel: string;
  postRef: string;
}

/** Owner CLI. A post has one destination. Repeating the command cannot move its cutoff or reassign it. */
export async function bindPotPosts(db: Database, code: string, posts: readonly PotPost[]): Promise<void> {
  if (!posts.length) throw new Error("Specify at least one post");
  await db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    await lockWorkboardPots(tx);
    const pot = await findPotByCode(tx, code);
    const { potsFrom } = await readPotsSwitch(tx);
    if (!pot || pot.isTest || pot.state !== "open" || pot.code === "obshak" || !pot.autoPost || pot.intakeReasons.length ||
      potsFrom === null || pot.opensOn < potsFrom) throw new Error("Expected an open, automatic, dedicated Workboard pot");
    // Protect the post lookup through insertion. A day refresh takes the page fence before the pot lock, so never wait here.
    for (const pageId of pot.pageIds) {
      if (!await tryAcquireDmArchiveWriterFenceLock(tx, pageId)) throw new Error("Page erasure in progress, retry later");
    }
    const rows = await tx.execute<{ page_id: bigint; ref: string; day: string; bound: bigint | null }>(sql`
      select distinct pg.id as page_id, cp.platform_post_id as ref,
        to_char(statement_timestamp() at time zone 'Europe/Moscow', 'YYYY-MM-DD') as day, b.pot_id as bound
      from jsonb_to_recordset(${JSON.stringify(posts)}::jsonb) i("pageLabel" text, "postRef" text)
      join pages pg on pg.label = i."pageLabel" and pg.model_id = ${pot.modelId} and pg.status = 'active'
      join creator_posts cp on cp.account_id = pg.id and cp.platform_post_id = i."postRef" and cp.platform = pg.platform
      left join pot_post_bindings b on b.page_id = pg.id and b.platform_post_id = cp.platform_post_id
      where pg.id = any(${sql.param(pot.pageIds.map(String))}::bigint[])`);
    if (rows.rows.length !== posts.length) throw new Error("Duplicate, unknown or out-of-scope post");
    if (rows.rows.some((r) => r.bound !== null && r.bound !== BigInt(pot.id))) throw new Error("Post already bound to another pot");
    const fresh = rows.rows.filter((r) => r.bound === null);
    if (!fresh.length) return;
    if (pot.closesOn !== null && pot.closesOn < fresh[0]!.day) throw new Error("Pot has ended");
    await tx.execute(sql`
      insert into pot_post_bindings (page_id, platform_post_id, pot_id)
      values ${sql.join(fresh.map((r) => sql`(${String(r.page_id)}, ${r.ref}, ${pot.id})`), sql`, `)}`);
    await enqueueSaleHomeRefreshDays(tx, [fresh[0]!.day]);
  });
}

/** The platform's tip receipt links the paid post. A link in a neighbouring DM proves nothing. */
export function campaignPostRef(html: string | null, gross: MillsLike): string | null {
  if (!html || html.length > 1024) return null;
  const receipt = /^[^<>$]*\$([\d,]+(?:\.\d{1,2})?)\s+to your\s+<a\b[^<>]*?\shref=(['"])(?:https:\/\/onlyfans\.com)?\/(\d+)\/[\w.-]+\/?\2[^<>]*>\s*Campaign\s*<\/a>\.?\s*$/i.exec(html);
  if (!receipt || !/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(receipt[1]!)) return null;
  return millsFromDollars(receipt[1]!.replaceAll(",", "")) === millsFromInteger(gross) ? receipt[3]! : null;
}

/**
 * Only tips already identified by the sale rule as a post tip or Campaign can use a binding. OnlyFans
 * receipts do not name a transaction. Require one receipt and one sale of this amount in the same chat.
 * Never redirect a previous posting, a manual reversal or a contested sale on a later refresh.
 */
export async function listPostPotCodes(
  db: Database,
  transactionIds: readonly number[],
  claimed: readonly number[],
): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  if (!transactionIds.length) return result;
  const matches = await db.execute<{
    id: bigint; code: string; platform: string; post: string; gross: bigint; receipt: string | null;
  }>(sql`
    with candidates as (
      select t.id, t.platform_account_id as page_id, pg.platform, t.fan_id, f.platform_user_id as fan,
        t.correlation_id, t.occurred_at, t.gross_amount_mills as gross, b.platform_post_id as post, p.code
      from transactions t
      join pot_post_bindings b on b.page_id = t.platform_account_id and t.occurred_at >= b.starts_at
      join pots p on p.id = b.pot_id and b.page_id = any(p.page_ids)
      join pages pg on pg.id = b.page_id and pg.model_id = p.model_id
      join pots_switch sw on sw.id and sw.pots_from is not null
      left join fans f on f.id = t.fan_id
      left join sale_homes old on old.transaction_id = t.id
      where t.id = any(${sql.param(transactionIds.map(String))}::bigint[]) and t.is_active
        and t.canonical_type = 'tip' and t.currency = 'USD' and t.gross_amount_mills > 0
        and (t.occurred_at at time zone 'Europe/Moscow')::date
          between greatest(p.opens_on, sw.pots_from) and coalesce(p.closes_on, 'infinity'::date)
        and ((old.pot = p.code and old.reason in ('post_tip', 'campaign')) or (
          p.state = 'open'
          and t.id <> all(${sql.param(claimed.map(String))}::bigint[])
          and not exists (select 1 from pot_distribution_parts part where part.transaction_id = t.id)
          and not exists (select 1 from pot_charge_absorptions a where a.donor_transaction_id = t.id)
          and not exists (select 1 from sale_claims c where c.transaction_id = t.id)
          and not exists (select 1 from shift_handin_marks m where m.transaction_id = t.id)
        ))
    )
    select c.id, c.code, c.platform, c.post, c.gross, null::text as receipt from candidates c
    join creator_post_tips pt on pt.account_id = c.page_id and pt.platform_tip_id = c.correlation_id
    where c.platform = 'fansly' and pt.platform_post_id = c.post and pt.post_tip_amount_mills = c.gross
      and (c.fan is null or pt.tip_sender_platform_user_id = c.fan)
      and not exists (select 1 from creator_post_tips other where other.account_id = c.page_id
        and other.platform_tip_id = c.correlation_id and other.platform_post_id <> c.post)
    union all
    select c.id, c.code, c.platform, c.post, c.gross, m.text_html as receipt from candidates c
    join message_archive m on m.account_id = c.page_id and m.conversation_ref = c.fan
      and m.occurred_at between c.occurred_at - interval '3 seconds' and c.occurred_at + interval '3 seconds'
    where c.platform = 'onlyfans' and m.platform = c.platform and m.is_tip and not m.is_sent_by_me
      and m.deleted_at is null and not m.content_pending and m.sender_role = 'fan'
      and not exists (select 1 from message_archive other where other.account_id = c.page_id and other.conversation_ref = c.fan
        and other.is_tip and not other.is_sent_by_me and other.id <> m.id
        and other.occurred_at between c.occurred_at - interval '3 seconds' and c.occurred_at + interval '3 seconds')
      and not exists (select 1 from transactions other where other.fan_id = c.fan_id and other.platform_account_id = c.page_id
        and other.is_active and other.canonical_type = 'tip' and other.gross_amount_mills = c.gross
        and other.id <> c.id and other.occurred_at between m.occurred_at - interval '3 seconds' and m.occurred_at + interval '3 seconds')`);
  const ambiguous = new Set<number>();
  for (const row of matches.rows) {
    if (row.platform === "onlyfans" && campaignPostRef(row.receipt, row.gross) !== row.post) continue;
    const id = Number(row.id);
    if (result.has(id)) ambiguous.add(id);
    result.set(id, row.code);
  }
  for (const id of ambiguous) result.delete(id);
  return result;
}
