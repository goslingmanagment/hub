import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { isOwnerLogin } from "./chatter-activity.ts";
import { listOnlyfansUnlockMatches } from "./onlyfans-unlocks.ts";
import { saleWallSql } from "./purchase-target.ts";
import { STANDING_SALE, lastSentBefore, salesReportedBetween, sendsBeforeSales } from "./sale-facts-cut.ts";
import type { SaleHomeShareRow } from "./sale-homes.ts";

// The sales of a shift and their facts (Chat Memory week 4). The draft shift
// report's own tables of 0311 and 0318 (`shift_reports`, `shift_report_lines`,
// `shift_report_marks`, `shift_report_resolutions`, `shift_report_credits`) have
// no reader or writer left: a shift's report is its hand-in (`shift-handins.ts`),
// whose a sale is — the owner's decisions (`sale-claims.ts`). They stay in the
// database, empty. Hub lists and counts.

export interface ShiftSale {
  transactionId: number;
  pageId: number;
  pageLabel: string;
  platform: string;
  fanId: number | null;
  fanRef: string | null;
  fanName: string | null;
  kind: string;
  grossMills: number;
  netMills: number;
  occurredAt: Date;
}

/** Sales on the pages (every page: "all") in [from, to) (of `fanIds` only, when given): money a fan paid (no refund, chargeback or reversal), oldest first. */
export async function listShiftSales(db: Database, input: ShiftSalesInput): Promise<ShiftSale[]> {
  return (await readShiftSales(db, input, false)).map(shiftSaleOf);
}

/** Where `sale_homes` holds a sale, as it is stored. */
export interface StoredSaleHome {
  occurredAt: Date;
  home: string;
  reason: string;
  shares: SaleHomeShareRow[];
}

/** `listShiftSales`, each with its stored home (null — none yet). */
export async function listShiftSalesWithHomes(db: Database, input: ShiftSalesInput): Promise<Array<ShiftSale & { home: StoredSaleHome | null }>> {
  return (await readShiftSales(db, input, true)).map((row) => ({
    ...shiftSaleOf(row),
    home: row.home == null ? null : { occurredAt: new Date(row.home_at!), home: row.home, reason: row.reason!, shares: row.shares! },
  }));
}

export interface ShiftSalesInput {
  pageIds: "all" | readonly number[];
  from: Date;
  to: Date;
  fanIds?: readonly number[];
}

interface ShiftSaleRow extends Record<string, unknown> {
  id: string | number; page_id: string | number; label: string; platform: string; fan_id: string | number | null;
  fan_ref: string | null; fan_name: string | null; kind: string; gross: string | number; net: string | number; occurred_at: Date | string;
  home?: string | null; reason?: string | null; home_at?: Date | string | null; shares?: SaleHomeShareRow[] | null;
}

async function readShiftSales(db: Database, input: ShiftSalesInput, withHomes: boolean): Promise<ShiftSaleRow[]> {
  if ((input.pageIds !== "all" && input.pageIds.length === 0) || input.fanIds?.length === 0) return [];
  const pages = input.pageIds === "all" ? sql`true` : sql`t.platform_account_id = any(${sql.param(input.pageIds.map(String))}::bigint[])`;
  const fans = input.fanIds === undefined ? sql`` : sql`and t.fan_id = any(${sql.param(input.fanIds.map(String))}::bigint[])`;
  const result = await db.execute<ShiftSaleRow>(sql`
    select t.id, t.platform_account_id as page_id, p.label, p.platform, t.fan_id, f.platform_user_id as fan_ref,
      coalesce(f.display_name, f.username) as fan_name, t.canonical_type::text as kind, t.gross_amount_mills as gross, t.creator_net_amount_mills as net, t.occurred_at${
      withHomes ? sql`,
      h.home, h.reason, h.occurred_at as home_at, h.shares` : sql``}
    from transactions t
    join pages p on p.id = t.platform_account_id
    left join fans f on f.id = t.fan_id${withHomes ? sql`
    left join sale_homes h on h.transaction_id = t.id` : sql``}
    where ${pages}
      and t.is_active and t.gross_amount_mills > 0
      and t.canonical_type in ('subscription', 'tip', 'message_purchase', 'post_purchase', 'stream_tip')
      and t.occurred_at >= ${input.from.toISOString()}::timestamptz and t.occurred_at < ${input.to.toISOString()}::timestamptz
      ${fans}
    order by t.occurred_at, t.id`);
  return result.rows;
}

/** Purchases outside a screen's ordinary read, named in a current report or a decision delivery of its days. */
export async function listReportSalesOutside(
  db: Database,
  input: { pageIds: "all" | readonly number[]; since: Date; from: Date; to: Date; now: Date; fromDay: string; toDay: string; users?: readonly number[] | undefined },
): Promise<ShiftSale[]> {
  if ((input.from <= input.since && input.to >= input.now) || input.pageIds.length === 0) return [];
  const pages = input.pageIds === "all" ? sql`true` : sql`t.platform_account_id = any(${sql.param(input.pageIds.map(String))}::bigint[])`;
  const result = await db.execute<ShiftSaleRow>(sql`
    select t.id, t.platform_account_id as page_id, p.label, p.platform, t.fan_id, f.platform_user_id as fan_ref,
      coalesce(f.display_name, f.username) as fan_name, t.canonical_type::text as kind, t.gross_amount_mills as gross,
      t.creator_net_amount_mills as net, t.occurred_at
    from transactions t
    join pages p on p.id = t.platform_account_id
    left join fans f on f.id = t.fan_id
    where ${pages} and ${STANDING_SALE}
      and t.occurred_at >= ${input.since.toISOString()}::timestamptz and t.occurred_at < ${input.now.toISOString()}::timestamptz
      and (t.occurred_at < ${input.from.toISOString()}::timestamptz or t.occurred_at >= ${input.to.toISOString()}::timestamptz)
      and t.id in (${salesReportedBetween(input.fromDay, input.toDay, input.users)})
    order by t.occurred_at, t.id`);
  return result.rows.map(shiftSaleOf);
}

const shiftSaleOf = (row: ShiftSaleRow): ShiftSale => ({
  transactionId: Number(row.id),
  pageId: Number(row.page_id),
  pageLabel: row.label,
  platform: row.platform,
  fanId: row.fan_id === null ? null : Number(row.fan_id),
  fanRef: row.fan_ref,
  fanName: row.fan_name,
  kind: row.kind,
  grossMills: Number(row.gross),
  netMills: Number(row.net),
  occurredAt: new Date(row.occurred_at),
});

export interface SaleFacts {
  transactionId: number;
  /** Who sent the PPV the fan bought, when Hub can tell (its message has an author). */
  ppvSender: { userId: number; username: string } | null;
  /** The PPV message was found but has no author (sent from a phone, another browser, an old client). */
  ppvWithoutAuthor: boolean;
  /** When the PPV message the fan bought was sent; null — not a PPV, or its message not found. */
  ppvSentAt: Date | null;
  /** That PPV message's platform id; null — not a PPV, or its message not found. */
  ppvMessageRef: string | null;
  /** A tip under a wall post (Fansly: `creator_post_tips` by the tip's id), not in a chat. */
  postTip: boolean;
  /** An OnlyFans tip that is a contribution to the page's Campaign: the fan's message «… $X to your Campaign» with it. */
  campaign: boolean;
  /** Who wrote to the fan on the page in the 48 hours before the sale, most messages first. */
  writers: Array<{ userId: number; username: string; messages: number }>;
  /** The last of them to write, the owner passed over (`listSaleLastWriters` of the same 48 hours); null — nobody. */
  lastWriter: number | null;
  /** What the purchase bought (only when asked, `withPurchaseTarget`); null — not a purchase of content. */
  purchaseTarget?: SalePurchaseTarget | null;
}

/**
 * What a purchase of content bought: a chat's PPV (the `ppv` match of `listSaleFacts`, its author's login and user —
 * the user stays in Hub, a door gives the login), a wall post (purchase-target.ts), or Hub cannot tell. A PPV whose
 * content was on the wall by then too is still the chat's (`alsoOnWall`; its post may be unknown).
 */
export type SalePurchaseTarget =
  | {
    kind: "dm_offer";
    messageRef: string;
    sentAt: Date | null;
    senderUserId: number | null;
    senderUsername: string | null;
    alsoOnWall: boolean;
    wallPostRef: string | null;
  }
  | {
    kind: "wall_post";
    postRef: string | null;
    publishedAt: Date | null;
    source: "creator_posts" | "media_offer_locations" | "post_purchase";
  }
  | {
    kind: "unknown";
    /** `no_correlation` — the platform named no content; `offer_not_captured` — it did, and Hub holds neither its chat message nor its wall post. */
    reason: "no_correlation" | "offer_not_captured";
  };

interface SaleWall {
  postRef: string | null;
  publishedAt: string | null;
  source: "creator_posts" | "media_offer_locations" | "post_purchase";
}

function purchaseTargetOf(row: {
  kind: string; correlated: boolean; wall: SaleWall | null; ppv_message_ref: string | null; ppv_sent_at: Date | string | null;
  ppv_user_id: string | number | null; ppv_username: string | null;
}): SalePurchaseTarget | null {
  if (row.kind !== "message_purchase" && row.kind !== "post_purchase") return null;
  const wall = row.wall;
  if (row.ppv_message_ref !== null) {
    return {
      kind: "dm_offer",
      messageRef: row.ppv_message_ref,
      sentAt: row.ppv_sent_at === null ? null : new Date(row.ppv_sent_at),
      senderUserId: row.ppv_user_id === null ? null : Number(row.ppv_user_id),
      senderUsername: row.ppv_user_id === null ? null : row.ppv_username,
      alsoOnWall: wall !== null,
      wallPostRef: wall?.postRef ?? null,
    };
  }
  if (wall !== null) {
    return { kind: "wall_post", postRef: wall.postRef, publishedAt: wall.publishedAt === null ? null : new Date(wall.publishedAt), source: wall.source };
  }
  return { kind: "unknown", reason: row.correlated ? "offer_not_captured" : "no_correlation" };
}

/**
 * The facts of each sale. The PPV a purchase paid for: on Fansly the page's
 * message that carried the bought media or bundle to that fan (the latest
 * before the purchase); on OnlyFans the unlock paired with the purchase one to
 * one (onlyfans-unlocks.ts: two purchases never share a message). Its author
 * is week 1's (client_send_attributions). A tip under a wall post is the post's
 * (`creator_post_tips`); an OnlyFans Campaign contribution is a tip whose fan
 * wrote «… to your Campaign» within CAMPAIGN_TEXT_MINUTES of it. What a purchase bought (`purchaseTarget`: the PPV
 * above, else the wall, purchase-target.ts) only when asked: the sale rule's hot path does not read the wall.
 * The writers are read 48 hours back, as the runtime's SALE_LAST_WRITER_HOURS is.
 * `originsOnly` — of who wrote before the sale the last alone (`lastWriter`), `writers` left empty: the rule asks no more.
 */
const CAMPAIGN_TEXT_MINUTES = 2;

export async function listSaleFacts(
  db: Database,
  input: { transactionIds: readonly number[]; withPurchaseTarget?: boolean; originsOnly?: boolean },
): Promise<SaleFacts[]> {
  if (input.transactionIds.length === 0) return [];
  const ofPurchases = await db.execute<{ id: string | number; page_id: string | number; fan_ref: string; occurred_at: Date | string }>(sql`
    select t.id, t.platform_account_id as page_id, f.platform_user_id as fan_ref, t.occurred_at
    from transactions t
    join pages p on p.id = t.platform_account_id and p.platform = 'onlyfans'
    join fans f on f.id = t.fan_id
    where t.id = any(${sql.param(input.transactionIds.map(String))}::bigint[]) and t.canonical_type = 'message_purchase'`);
  const ofTimes = ofPurchases.rows.map((row) => new Date(row.occurred_at).getTime());
  const unlocks = ofPurchases.rows.length === 0 ? [] : await listOnlyfansUnlockMatches(db, {
    chats: ofPurchases.rows.map((row) => ({ pageId: Number(row.page_id), fanRef: row.fan_ref })),
    from: new Date(Math.min(...ofTimes)),
    to: new Date(Math.max(...ofTimes)),
  });
  const ofLinks = unlocks.filter((match) => input.transactionIds.includes(match.transactionId));
  const result = await db.execute<{
    id: string | number; ppv_user_id: string | number | null; ppv_username: string | null; ppv_message_ref: string | null;
    ppv_sent_at: Date | string | null; post_tip: boolean; campaign: boolean;
    writers: Array<{ user_id: number; username: string; messages: number }> | null; last_writer: string | number | null;
    kind: string; correlated: boolean; wall: SaleWall | null;
  }>(sql`
    with of_links as (
      select * from unnest(${sql.param(ofLinks.map((link) => String(link.transactionId)))}::bigint[],
        ${sql.param(ofLinks.map((link) => link.messageRef))}::text[]) as l(id, ref)
    ),
    sales as (
      select t.id, t.platform_account_id as page_id, p.platform, t.canonical_type::text as kind, t.correlation_id, t.raw_type,
        t.occurred_at, t.occurred_at as at, t.gross_amount_mills as gross, f.platform_user_id as fan_ref, t.fan_id
      from transactions t
      join pages p on p.id = t.platform_account_id
      left join fans f on f.id = t.fan_id
      where t.id = any(${sql.param(input.transactionIds.map(String))}::bigint[])
    ),
    chats as (
      select s.id, coalesce(
        array_agg(th.platform_conversation_id) filter (where th.platform_conversation_id is not null),
        array[]::text[]
      ) || case when s.platform = 'onlyfans' and s.fan_ref is not null then array[s.fan_ref] else array[]::text[] end as refs
      from sales s
      left join page_dm_threads th on th.platform_account_id = s.page_id and th.fan_id = s.fan_id
      group by s.id, s.platform, s.fan_ref
    ),
    ppv as (
      select s.id,
        case
          when s.kind <> 'message_purchase' then null
          -- Fansly: the page's message that carried the bought media or bundle to
          -- the fan. Before the purchase the projection files the offer under the
          -- model's id, not the buyer's: the fan's chat finds it then. By the
          -- offer's media id (indexed) first; a bundle's id is its media id too in
          -- every row so far, so the bundle look-up (no index: the page's offers
          -- one by one, ~40k) runs only when the first finds nothing.
          when s.platform = 'fansly' then coalesce(
            (select mo.message_ref from message_media_offers mo
              where mo.page_id = s.page_id and mo.media_offer_ref = s.correlation_id
                and (mo.fan_platform_user_id = s.fan_ref or mo.conversation_ref = any(c.refs))
                and coalesce(mo.message_created_at, s.occurred_at) <= s.occurred_at
              order by (mo.fan_platform_user_id = s.fan_ref) desc, mo.message_created_at desc nulls last limit 1),
            (select mo.message_ref from message_media_offers mo
              where mo.page_id = s.page_id and mo.bundle_ref = s.correlation_id
                and (mo.fan_platform_user_id = s.fan_ref or mo.conversation_ref = any(c.refs))
                and coalesce(mo.message_created_at, s.occurred_at) <= s.occurred_at
              order by (mo.fan_platform_user_id = s.fan_ref) desc, mo.message_created_at desc nulls last limit 1))
          -- OnlyFans: the unlock paired with this purchase, one to one.
          else (select l.ref from of_links l where l.id = s.id)
        end as message_ref
      from sales s
      join chats c on c.id = s.id
    ),
    -- Who wrote before the sale, by the moment the rule reads its last writer by: the writer the rule names is among them.
    ${sendsBeforeSales(sql`interval '48 hours'`)},
    wrote as (
      ${input.originsOnly === true ? sql`select null::bigint as sale_id, null::json as writers where false` : sql`
      select w.sale_id, json_agg(json_build_object('user_id', w.user_id, 'username', wu.username, 'messages', w.messages) order by w.messages desc, w.user_id) as writers
      from (select sale_id, user_id, count(*)::int as messages from sent_before group by 1, 2) w join users wu on wu.id = w.user_id
      group by 1`}
    ),
    wrote_last as (
      select distinct on (w.sale_id) w.sale_id, w.user_id from sent_before w where not ${isOwnerLogin(sql`w.user_id`)} order by ${lastSentBefore()}
    )
    select s.id, a.user_id as ppv_user_id, u.username as ppv_username, ppv.message_ref as ppv_message_ref,
      (select pm.occurred_at from message_archive pm
        where pm.account_id = s.page_id and pm.platform = s.platform and pm.message_ref = ppv.message_ref) as ppv_sent_at,
      (s.kind = 'tip' and s.correlation_id is not null and exists (select 1 from creator_post_tips pt
        where pt.account_id = s.page_id and pt.platform_tip_id = s.correlation_id)) as post_tip,
      (s.kind = 'tip' and s.platform = 'onlyfans' and exists (select 1 from message_archive m, chats c
        where c.id = s.id and m.account_id = s.page_id and m.conversation_ref = any(c.refs) and not m.is_sent_by_me
          and m.occurred_at between s.occurred_at - make_interval(mins => ${CAMPAIGN_TEXT_MINUTES})
            and s.occurred_at + make_interval(mins => ${CAMPAIGN_TEXT_MINUTES})
          and m.text_plain ~* '\\mto your campaign\\M')) as campaign,
      wrote.writers, wrote_last.user_id as last_writer,
      s.kind, s.correlation_id is not null as correlated,
      ${input.withPurchaseTarget === true
        ? saleWallSql({ pageId: "s.page_id", platform: "s.platform", kind: "s.kind", correlationId: "s.correlation_id", rawType: "s.raw_type", occurredAt: "s.occurred_at" })
        : sql`null::jsonb`} as wall
    from sales s
    left join ppv on ppv.id = s.id
    left join client_send_attributions a on a.page_id = s.page_id and a.platform = s.platform and a.platform_message_id = ppv.message_ref
    left join users u on u.id = a.user_id
    left join wrote on wrote.sale_id = s.id
    left join wrote_last on wrote_last.sale_id = s.id`);
  return result.rows.map((row) => ({
    transactionId: Number(row.id),
    ppvSender: row.ppv_user_id === null ? null : { userId: Number(row.ppv_user_id), username: row.ppv_username ?? "" },
    ppvWithoutAuthor: row.ppv_message_ref !== null && row.ppv_user_id === null,
    ppvSentAt: row.ppv_sent_at === null ? null : new Date(row.ppv_sent_at),
    ppvMessageRef: row.ppv_message_ref,
    postTip: row.post_tip === true,
    campaign: row.campaign === true,
    writers: (row.writers ?? []).map((writer) => ({ userId: Number(writer.user_id), username: writer.username, messages: Number(writer.messages) })),
    lastWriter: row.last_writer === null ? null : Number(row.last_writer),
    ...(input.withPurchaseTarget === true ? { purchaseTarget: purchaseTargetOf(row) } : {}),
  }));
}

/** The role of each of these people: the owner's chatter login too is the owner's (`isOwnerLogin`). */
export async function listUserRoles(db: Database, userIds: readonly number[]): Promise<Map<number, string>> {
  if (userIds.length === 0) return new Map();
  const result = await db.execute<{ id: string | number; role: string }>(sql`
    select u.id, case when ${isOwnerLogin(sql`u.id`)} then 'owner' else u.role::text end as role
    from users u where u.id = any(${sql.param(userIds.map(String))}::bigint[])`);
  return new Map(result.rows.map((row) => [Number(row.id), row.role]));
}
