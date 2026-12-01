import { sql, type SQL } from "drizzle-orm";

import { columnOf } from "./shift-sql.ts";

/**
 * What a fan's purchase of content bought on the WALL rather than in a chat: one rule, read by the facts of a sale
 * (`listSaleFacts` with `withPurchaseTarget`, its `purchaseTarget`) and by the coverage of mass messages (`listBroadcasts`
 * of team-coverage.ts: a wall purchase at a broadcast's price is not the broadcast's). The columns name the purchase's
 * page, the bought content's id (`transactions.correlation_id`), its raw platform type and its time.
 *
 * Fansly sells the same media on the wall and in chats, and its transaction names only the content (2010/2110: one
 * media, 2016/2116: a bundle). The wall held it when
 *   1. a post of the page carries that content (`creator_posts.attachment_refs`, its GIN index), of the kind the raw type
 *      names (`contentType` 1: media, 2: bundle), published (or first seen) at most 5 minutes after the purchase; else
 *   2. a placement of the offer (`media_offer_locations`) by its media id (indexed) and, for a bundle purchase when that
 *      finds nothing, by its bundle id (no index), is on the wall (placement type 2001/2003, or its carrier is a post of
 *      the page), placed at most 5 minutes after the purchase. The post is the placement's carrier only
 *      (`correlation_ref`): a placement on the wall whose post Hub does not know is still the wall's, without a post.
 * A post placed later never takes back a purchase made before it. The two placement look-ups stay apart: one `or` over
 * both ids would lose the index.
 */
export interface WallPurchaseColumns {
  pageId: string;
  correlationId: string;
  rawType: string;
  occurredAt: string;
}

const BUNDLE_RAW_TYPES = sql`('2016', '2116')`;

function columnsOf(columns: WallPurchaseColumns) {
  return {
    pageId: columnOf(columns.pageId),
    ref: columnOf(columns.correlationId),
    rawType: columnOf(columns.rawType),
    at: columnOf(columns.occurredAt),
  };
}

/** `from … where …` of the page's posts carrying the bought content by the time of the purchase (alias `cp`). */
function postsCarryingSql(columns: WallPurchaseColumns): SQL {
  const { pageId, ref, rawType, at } = columnsOf(columns);
  return sql`creator_posts cp
    where cp.account_id = ${pageId} and cp.platform = 'fansly'
      and cp.attachment_refs @> case
        when ${rawType} in ('2010', '2110') then jsonb_build_array(jsonb_build_object('contentId', ${ref}, 'contentType', 1))
        when ${rawType} in ${BUNDLE_RAW_TYPES} then jsonb_build_array(jsonb_build_object('contentId', ${ref}, 'contentType', 2))
        else jsonb_build_array(jsonb_build_object('contentId', ${ref})) end
      and coalesce(cp.published_at, cp.first_observed_at) <= ${at} + interval '5 minutes'`;
}

/** `from … where …` of the offer's wall placements by its media or bundle id by the time of the purchase (aliases `mol`, `wp`). */
function wallPlacementsSql(columns: WallPurchaseColumns, by: "media_offer_ref" | "bundle_ref"): SQL {
  const { pageId, ref, at } = columnsOf(columns);
  return sql`media_offer_locations mol
    left join creator_posts wp on wp.account_id = mol.page_id and wp.platform_post_id = mol.correlation_ref
    where mol.page_id = ${pageId} and mol.platform = 'fansly' and mol.${sql.raw(by)} = ${ref}
      and (mol.media_offer_type in (2001, 2003) or wp.id is not null)
      and coalesce(mol.created_at_platform, mol.first_observed_at) <= ${at} + interval '5 minutes'`;
}

/** Whether a Fansly purchase of media or a bundle bought it on the wall (see the header): a boolean. */
export function wallPurchaseSql(columns: WallPurchaseColumns): SQL {
  const { ref, rawType } = columnsOf(columns);
  return sql`(${ref} is not null and (
    exists (select 1 from ${postsCarryingSql(columns)})
    or exists (select 1 from ${wallPlacementsSql(columns, "media_offer_ref")})
    or (${rawType} in ${BUNDLE_RAW_TYPES} and exists (select 1 from ${wallPlacementsSql(columns, "bundle_ref")}))))`;
}

/**
 * The wall post a sale bought, as one jsonb `{ postRef, publishedAt, source }`; null — not a purchase from the wall.
 * A post purchase (both platforms) is the wall's whatever Hub knows of its post (`source: "post_purchase"`, the post by
 * its id). A Fansly purchase of media or a bundle by the header's rule: the latest carrying post (`creator_posts`), else
 * the latest wall placement, one whose post Hub knows first (`media_offer_locations`); each look-up runs only when the
 * one before it found nothing.
 */
export function saleWallSql(columns: WallPurchaseColumns & { platform: string; kind: string }): SQL {
  const { pageId, ref, rawType } = columnsOf(columns);
  const [platform, kind] = [columns.platform, columns.kind].map(columnOf);
  const placement = (by: "media_offer_ref" | "bundle_ref") => sql`(
    select jsonb_build_object('postRef', mol.correlation_ref, 'publishedAt', coalesce(wp.published_at, mol.created_at_platform),
        'source', 'media_offer_locations')
      from ${wallPlacementsSql(columns, by)}
     order by (wp.id is not null) desc, coalesce(mol.created_at_platform, mol.first_observed_at) desc, mol.location_ref desc
     limit 1)`;
  return sql`(case
    when ${kind} = 'post_purchase' then coalesce(
      (select jsonb_build_object('postRef', pp.platform_post_id, 'publishedAt', pp.published_at, 'source', 'post_purchase')
         from creator_posts pp where pp.account_id = ${pageId} and pp.platform_post_id = ${ref}),
      jsonb_build_object('postRef', null, 'publishedAt', null, 'source', 'post_purchase'))
    when ${kind} = 'message_purchase' and ${platform} = 'fansly' and ${ref} is not null then coalesce(
      (select jsonb_build_object('postRef', cp.platform_post_id, 'publishedAt', cp.published_at, 'source', 'creator_posts')
         from ${postsCarryingSql(columns)}
        order by cp.published_at desc nulls last, cp.id desc
        limit 1),
      ${placement("media_offer_ref")},
      case when ${rawType} in ${BUNDLE_RAW_TYPES} then ${placement("bundle_ref")} end)
  end)`;
}
