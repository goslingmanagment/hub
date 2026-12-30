import { and, asc, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

import {
  SPENDER_RETENTION_ACTIVE_DAYS,
  SPENDER_RETENTION_INACTIVE_DAYS,
  SPENDER_RETENTION_NEEDS_REACTIVATION_LIFETIME_NET_MILLS,
  BUSINESS_TIME_ZONE,
  businessDateToUtcStart,
  spenderAnalyticsTransactionTypes,
  toBusinessDate,
  type Platform,
  type SpenderRetentionStatus,
  type TransactionState,
  type TransactionType,
} from "@agency_hub_core/shared";
import { BUSINESS_TZ } from "../business-day.ts";
import type { Database } from "../client.ts";
import {
  dailyRevenue,
  fanPages,
  fans,
  models,
  pageDmConversations,
  pageSubscriptions,
  pages,
  spenderDailyFacts,
  spenderLifetimePage,
  spenderProjectionWatermarks,
  transactions,
} from "../schema.ts";
import { settledTransactionState, settledTransactionStateSql } from "./transaction-settled-state.ts";
import {
  buildContainsSearchPattern,
  ilikeEscaped,
  pageAliasHistoryMatchSql,
  pageAliasHistoryMatchedValueSql,
  pageAliasMatchSql,
  pageAliasMatchedValueSql,
} from "./search.ts";
import { getOfapiMoneyStreamStates } from "./ofapi.ts";

function qualifiedSubqueryColumn<T>(subqueryAlias: string, columnName: string) {
  return sql<T>`${sql.raw(`"${subqueryAlias}"."${columnName}"`)}`;
}

function transactionTypeListSql(transactionTypes: TransactionType[]) {
  return sql.join(
    transactionTypes.map((transactionType) => sql`${transactionType}::transaction_type`),
    sql`, `,
  );
}

const spenderTransactionTypeSql = transactionTypeListSql(spenderAnalyticsTransactionTypes);

// The rollup rebuilds below apply a DIFF, not a DELETE + INSERT of the whole
// window. Every transactions page a sync applies rebuilds its window, and most
// of those rebuilds change nothing (the 15-minute insurance walk, the hourly
// rescan): a delete-and-reinsert still wrote a new heap tuple and an entry in
// every index for each row, and left as many dead ones for vacuum. The final
// rows are the same either way. Only the rows whose numbers moved are written,
// and the rows the window no longer produces are deleted; `updated_at` moves
// only with them (nothing reads it as a rebuild clock — the watermark is
// projection_watermarks).
export async function rebuildSpenderDailyFacts(
  db: Database,
  platformAccountId: number,
  from?: Date | null,
) {
  const affectedFrom = from
    ? businessDateToUtcStart(toBusinessDate(from, BUSINESS_TIME_ZONE), BUSINESS_TIME_ZONE)
    : null;
  const fromClause = affectedFrom
    ? sql`and t.occurred_at >= ${affectedFrom}`
    : sql``;
  const staleWindowClause = affectedFrom
    ? sql`and d.business_date >= ${toBusinessDate(affectedFrom, BUSINESS_TIME_ZONE)}::date`
    : sql``;

  // One statement: `fresh` is referenced twice, so it is computed once, and
  // the upsert and the delete touch disjoint rows (in `fresh` / not in it).
  await db.execute(sql`
    with fresh as (
      select t.platform_account_id,
             t.fan_id,
             (timezone(${BUSINESS_TZ}, t.occurred_at)::date) as business_date,
             t.canonical_type,
             ${settledTransactionStateSql("t")} as transaction_state,
             count(*)::int as transaction_count,
             coalesce(sum(t.gross_amount_mills), 0)::bigint as gross_amount_mills,
             coalesce(sum(t.creator_net_amount_mills), 0)::bigint as creator_net_amount_mills,
             max(t.occurred_at) as last_transaction_at
      from transactions t
      where t.platform_account_id = ${platformAccountId}
        and t.is_active = true
        and t.fan_id is not null
        and t.canonical_type in (${spenderTransactionTypeSql})
        ${fromClause}
      group by 1, 2, 3, 4, 5
    ),
    written as (
      insert into fan_spend_daily (
        platform_account_id,
        fan_id,
        business_date,
        canonical_type,
        transaction_state,
        transaction_count,
        gross_amount_mills,
        creator_net_amount_mills,
        last_transaction_at,
        updated_at
      )
      select f.platform_account_id,
             f.fan_id,
             f.business_date,
             f.canonical_type,
             f.transaction_state,
             f.transaction_count,
             f.gross_amount_mills,
             f.creator_net_amount_mills,
             f.last_transaction_at,
             now()
      from fresh f
      on conflict (platform_account_id, fan_id, business_date, canonical_type, transaction_state)
      do update set
        transaction_count = excluded.transaction_count,
        gross_amount_mills = excluded.gross_amount_mills,
        creator_net_amount_mills = excluded.creator_net_amount_mills,
        last_transaction_at = excluded.last_transaction_at,
        updated_at = excluded.updated_at
      where (
        fan_spend_daily.transaction_count,
        fan_spend_daily.gross_amount_mills,
        fan_spend_daily.creator_net_amount_mills,
        fan_spend_daily.last_transaction_at
      ) is distinct from (
        excluded.transaction_count,
        excluded.gross_amount_mills,
        excluded.creator_net_amount_mills,
        excluded.last_transaction_at
      )
    )
    delete from fan_spend_daily d
    where d.platform_account_id = ${platformAccountId}
      ${staleWindowClause}
      and not exists (
        select 1 from fresh f
        where f.fan_id = d.fan_id
          and f.business_date = d.business_date
          and f.canonical_type = d.canonical_type
          and f.transaction_state = d.transaction_state
      )
  `);
}

/** `and <alias>.fan_id = any(<fanIds>)` as ONE bound array, or nothing for
 *  all fans: a page's affected fans can run to tens of thousands, past the
 *  65 535 bind parameters of one statement if each were its own parameter. */
function fanFilter(alias: "sdf" | "l" | "pf", fanIds: readonly number[] | null) {
  return fanIds === null
    ? sql``
    : sql`and ${sql.raw(alias)}.fan_id = any(${sql.param([...fanIds])}::bigint[])`;
}

/** Diff-applies fan_spend_lifetime for one page from fan_spend_daily: all of
 *  the page's fans, or only `fanIds`. Same contract as rebuildSpenderDailyFacts. */
async function applySpenderLifetimeRows(
  db: Database,
  platformAccountId: number,
  fanIds: readonly number[] | null,
) {
  await db.execute(sql`
    with fresh as (
      select sdf.platform_account_id,
             sdf.fan_id,
             coalesce(sum(sdf.gross_amount_mills), 0)::bigint as gross_amount_mills,
             coalesce(sum(sdf.creator_net_amount_mills), 0)::bigint as creator_net_amount_mills,
             max(sdf.last_transaction_at) as last_transaction_at
      from fan_spend_daily sdf
      where sdf.platform_account_id = ${platformAccountId}
        ${fanFilter("sdf", fanIds)}
      group by 1, 2
    ),
    written as (
      insert into fan_spend_lifetime (
        platform_account_id,
        fan_id,
        gross_amount_mills,
        creator_net_amount_mills,
        last_transaction_at,
        updated_at
      )
      select f.platform_account_id,
             f.fan_id,
             f.gross_amount_mills,
             f.creator_net_amount_mills,
             f.last_transaction_at,
             now()
      from fresh f
      on conflict (platform_account_id, fan_id) do update set
        gross_amount_mills = excluded.gross_amount_mills,
        creator_net_amount_mills = excluded.creator_net_amount_mills,
        last_transaction_at = excluded.last_transaction_at,
        updated_at = excluded.updated_at
      where (
        fan_spend_lifetime.gross_amount_mills,
        fan_spend_lifetime.creator_net_amount_mills,
        fan_spend_lifetime.last_transaction_at
      ) is distinct from (
        excluded.gross_amount_mills,
        excluded.creator_net_amount_mills,
        excluded.last_transaction_at
      )
    )
    delete from fan_spend_lifetime l
    where l.platform_account_id = ${platformAccountId}
      ${fanFilter("l", fanIds)}
      and not exists (select 1 from fresh f where f.fan_id = l.fan_id)
  `);
}

/** page_fans.total_creator_net_mills from fan_spend_lifetime, written only
 *  where it differs (all of the page's fans, or only `fanIds`). */
async function applyPageFanLifetimeTotals(
  db: Database,
  platformAccountId: number,
  fanIds: readonly number[] | null,
) {
  await db.execute(sql`
    update page_fans fp
    set total_creator_net_mills = totals.total_creator_net_mills
    from (
      select pf.id,
             coalesce(slp.creator_net_amount_mills, 0)::bigint as total_creator_net_mills
      from page_fans pf
      left join fan_spend_lifetime slp
        on slp.platform_account_id = pf.platform_account_id
       and slp.fan_id = pf.fan_id
      where pf.platform_account_id = ${platformAccountId}
        ${fanFilter("pf", fanIds)}
    ) totals
    where fp.id = totals.id
      and fp.total_creator_net_mills is distinct from totals.total_creator_net_mills
  `);
}

async function rebuildSpenderLifetimePage(
  db: Database,
  platformAccountId: number,
  from?: Date | null,
) {
  if (!from) {
    await applySpenderLifetimeRows(db, platformAccountId, null);
    return;
  }

  const affectedFrom = businessDateToUtcStart(toBusinessDate(from, BUSINESS_TIME_ZONE), BUSINESS_TIME_ZONE);
  const affectedFanRows = await db.selectDistinct({
    fanId: transactions.fanId,
  }).from(transactions)
    .where(and(
      eq(transactions.platformAccountId, platformAccountId),
      gte(transactions.occurredAt, affectedFrom),
      sql`${transactions.fanId} is not null`,
    ));
  const affectedFanIds = affectedFanRows
    .map((row) => row.fanId)
    .filter((fanId): fanId is number => fanId !== null);

  if (affectedFanIds.length === 0) {
    return;
  }

  await applySpenderLifetimeRows(db, platformAccountId, affectedFanIds);
  await applyPageFanLifetimeTotals(db, platformAccountId, affectedFanIds);
}

async function upsertSpenderProjectionWatermark(
  db: Database,
  platformAccountId: number,
  lastRebuiltAt = new Date(),
) {
  const [watermark] = await db
    .insert(spenderProjectionWatermarks)
    .values({
      platformAccountId,
      lastRebuiltAt,
      updatedAt: lastRebuiltAt,
    })
    .onConflictDoUpdate({
      target: spenderProjectionWatermarks.platformAccountId,
      set: {
        lastRebuiltAt,
        updatedAt: lastRebuiltAt,
      },
    })
    .returning();

  return watermark;
}

export async function rebuildSpenderProjections(
  db: Database,
  platformAccountId: number,
  from?: Date | null,
  rebuiltAt = new Date(),
) {
  await db.transaction(async (tx) => {
    const dbTx = tx as Database;
    await rebuildSpenderDailyFacts(dbTx, platformAccountId, from);
    await rebuildSpenderLifetimePage(dbTx, platformAccountId, from);
    if (!from) {
      await applyPageFanLifetimeTotals(dbTx, platformAccountId, null);
    }
    await upsertSpenderProjectionWatermark(dbTx, platformAccountId, rebuiltAt);
  });
}

export async function getScopedLifetimeTotalsForFan(
  db: Database,
  input: {
    fanId: number;
    platform: Platform;
    pageIds?: number[];
  },
) {
  const clauses = [
    eq(spenderLifetimePage.fanId, input.fanId),
    eq(pages.platform, input.platform),
  ];

  if (input.pageIds !== undefined) {
    if (input.pageIds.length === 0) {
      return {
        grossAmountMills: 0n,
        creatorNetAmountMills: 0n,
        lastTransactionAt: null,
      };
    }

    clauses.push(inArray(spenderLifetimePage.platformAccountId, input.pageIds));
  }

  const [row] = await db.select({
    grossAmountMills: sql<bigint>`coalesce(sum(${spenderLifetimePage.grossAmountMills}), 0)::bigint`,
    creatorNetAmountMills: sql<bigint>`coalesce(sum(${spenderLifetimePage.creatorNetAmountMills}), 0)::bigint`,
    lastTransactionAt: sql<Date | null>`max(${spenderLifetimePage.lastTransactionAt})`,
  }).from(spenderLifetimePage)
    .innerJoin(pages, eq(pages.id, spenderLifetimePage.platformAccountId))
    .where(and(...clauses));

  return {
    grossAmountMills: row?.grossAmountMills ?? 0n,
    creatorNetAmountMills: row?.creatorNetAmountMills ?? 0n,
    lastTransactionAt: row?.lastTransactionAt ?? null,
  };
}

/**
 * The oldest spender-projection rebuild among the pages: when the projection
 * last CHANGED, not how current it is. A quiet page keeps an old watermark
 * while the hub keeps hearing from it — use getSpenderMoneyAsOf for the
 * stamp a reader sees. This stays the key of caches that must turn over
 * exactly when the numbers can have changed (client spender stats).
 */
export async function getSpenderProjectionAsOf(
  db: Database,
  input: {
    pageIds: number[];
    platform?: Platform;
  },
) {
  if (input.pageIds.length === 0) {
    return null;
  }

  const clauses = [inArray(spenderProjectionWatermarks.platformAccountId, input.pageIds)];
  if (input.platform) {
    clauses.push(eq(pages.platform, input.platform));
  }

  const [row] = await db.select({
    asOf: sql<Date | null>`min(${spenderProjectionWatermarks.lastRebuiltAt})`,
  }).from(spenderProjectionWatermarks)
    .innerJoin(pages, eq(pages.id, spenderProjectionWatermarks.platformAccountId))
    .where(and(...clauses));

  if (!row?.asOf) {
    return null;
  }

  const asOfDate = row.asOf instanceof Date ? row.asOf : new Date(row.asOf as unknown as string);
  if (Number.isNaN(asOfDate.getTime()) || asOfDate.getTime() <= 0) {
    return null;
  }

  return asOfDate;
}

function laterOf(a: Date, b: Date | null) {
  return b !== null && b.getTime() > a.getTime() ? b : a;
}

/**
 * "Money complete as of": the latest instant up to which the hub had heard
 * from the platform for every page in scope AND had every money event it
 * received by then in the spender numbers. The minimum over the scope's
 * pages; null when no page has a watermark row or any page was never rebuilt
 * (the epoch placeholder), exactly as getSpenderProjectionAsOf.
 *
 * Per page, starting from its last rebuild W (never earlier than W):
 * - An OnlyFans page whose transaction truth is written from its OFAPI
 *   webhooks (active, writer 'ofapi', an account claimed, and
 *   `ofapiWebhookMoney` — both the spend projection and the truth ingest on):
 *   if a transactions.new delivery received after W is not in the numbers
 *   yet, the stamp is that delivery's arrival (everything received before it
 *   is in); otherwise it is the newest delivery of ANY type for the page
 *   within the last day, since a stream that keeps talking without money is
 *   proof that no money came (a page silent for a day vouches for nothing
 *   past W). Deliveries received up to W are taken as in, as before.
 * - Every other page (Fansly, an unassigned or non-OFAPI writer, the ingest
 *   off): W itself. Fansly rebuilds after every transactions poll that reads
 *   rows, so its watermark already follows the polls.
 */
export async function getSpenderMoneyAsOf(
  db: Database,
  input: {
    pageIds: number[];
    platform?: Platform;
    ofapiWebhookMoney: boolean;
  },
) {
  if (input.pageIds.length === 0) {
    return null;
  }

  const clauses = [inArray(spenderProjectionWatermarks.platformAccountId, input.pageIds)];
  if (input.platform) {
    clauses.push(eq(pages.platform, input.platform));
  }

  const rows = await db.select({
    pageId: spenderProjectionWatermarks.platformAccountId,
    lastRebuiltAt: spenderProjectionWatermarks.lastRebuiltAt,
    status: pages.status,
    transactionsWriter: pages.transactionsWriter,
    ofapiAccountId: pages.ofapiAccountId,
  }).from(spenderProjectionWatermarks)
    .innerJoin(pages, eq(pages.id, spenderProjectionWatermarks.platformAccountId))
    .where(and(...clauses));

  if (rows.length === 0) {
    return null;
  }

  // Writer 'ofapi' with a claimed account is an OnlyFans page by construction.
  const webhookFed = input.ofapiWebhookMoney
    ? rows.flatMap((row) =>
      row.status === "active" &&
        row.transactionsWriter === "ofapi" &&
        row.ofapiAccountId !== null &&
        row.lastRebuiltAt.getTime() > 0
        ? [{ pageId: row.pageId, ofapiAccountId: row.ofapiAccountId, after: row.lastRebuiltAt }]
        : []
    )
    : [];
  const streams = await getOfapiMoneyStreamStates(db, webhookFed);

  let asOf: Date | null = null;
  for (const row of rows) {
    const stream = streams.get(row.pageId);
    const pageAsOf = stream === undefined
      ? row.lastRebuiltAt
      : laterOf(row.lastRebuiltAt, stream.unappliedSince ?? stream.lastHeardAt);
    if (asOf === null || pageAsOf.getTime() < asOf.getTime()) {
      asOf = pageAsOf;
    }
  }

  if (asOf === null || Number.isNaN(asOf.getTime()) || asOf.getTime() <= 0) {
    return null;
  }
  return asOf;
}

/** W7.2 (A33): spender/revenue scope resolution reads ALL
 * pages — a retired page's fans keep their lifetime spend in Top Spenders
 * and the agency rollups. */
export async function listRevenueScopePages(
  db: Database,
  input: {
    platform: Platform;
    pageIds?: number[];
    modelSlug?: string;
  },
) {
  if (input.pageIds !== undefined && input.pageIds.length === 0) {
    return [];
  }

  const clauses = [eq(pages.platform, input.platform)];
  if (input.pageIds !== undefined) {
    clauses.push(inArray(pages.id, input.pageIds));
  }
  if (input.modelSlug) {
    clauses.push(eq(models.slug, input.modelSlug));
  }

  return db.select({
    id: pages.id,
    label: pages.label,
    platform: pages.platform,
    status: pages.status,
    modelSlug: models.slug,
    modelName: models.name,
    username: pages.username,
    displayName: pages.displayName,
  }).from(pages)
    .innerJoin(models, eq(models.id, pages.modelId))
    .where(and(...clauses))
    .orderBy(models.slug, pages.label);
}

export async function findVisibleFanByIdentity(
  db: Database,
  input: {
    platform: Platform;
    platformUserId: string;
    pageIds: number[];
  },
) {
  if (input.pageIds.length === 0) {
    return null;
  }

  const pageAliasSelect = input.pageIds.length === 1
    ? fanPages.pageAlias
    : sql<string | null>`null`;

  const [row] = await db.select({
    fanId: fans.id,
    platform: fans.platform,
    platformUserId: fans.platformUserId,
    pageAlias: pageAliasSelect,
    username: fans.username,
    displayName: fans.displayName,
    createdAtExternal: fans.createdAtExternal,
  }).from(fanPages)
    .innerJoin(fans, eq(fans.id, fanPages.fanId))
    .where(and(
      eq(fans.platform, input.platform),
      eq(fans.platformUserId, input.platformUserId),
      sql`${fans.deletedDetectedAt} is null`,
      inArray(fanPages.platformAccountId, input.pageIds),
    ))
    .limit(1);

  return row ?? null;
}

export interface SpenderWindowMetricRow {
  fanId: number;
  grossAmountMills: bigint;
  creatorNetAmountMills: bigint;
  postedGrossAmountMills: bigint;
  pendingGrossAmountMills: bigint;
  unknownGrossAmountMills: bigint;
  postedCreatorNetAmountMills: bigint;
  pendingCreatorNetAmountMills: bigint;
  unknownCreatorNetAmountMills: bigint;
  transactionCount: number;
  lastTransactionAt: Date | null;
}

export type SpenderSortBy =
  | "grossAmountMills"
  | "creatorNetAmountMills"
  | "postedGrossAmountMills"
  | "pendingGrossAmountMills"
  | "postedCreatorNetAmountMills"
  | "pendingCreatorNetAmountMills"
  | "lifetimeGrossAmountMills"
  | "lifetimeCreatorNetAmountMills"
  | "lastTransactionAt"
  | "platformUserId"
  | "username"
  | "displayName";

export interface RankedSpenderRow {
  fanId: number;
  platform: Platform;
  platformUserId: string;
  pageAlias: string | null;
  username: string | null;
  displayName: string | null;
  createdAtExternal: Date | null;
  grossAmountMills: bigint;
  creatorNetAmountMills: bigint;
  postedGrossAmountMills: bigint;
  pendingGrossAmountMills: bigint;
  unknownGrossAmountMills: bigint;
  postedCreatorNetAmountMills: bigint;
  pendingCreatorNetAmountMills: bigint;
  unknownCreatorNetAmountMills: bigint;
  transactionCount: number;
  lastTransactionAt: Date | null;
  lastFanMessageAt: Date | null;
  conversationPlatformConversationId: string | null;
  conversationUnreadCount: number;
  conversationLastMessageAt: Date | null;
  conversationLastFanMessageAt: Date | null;
  conversationLastModelMessageAt: Date | null;
  conversationLastMessagePreview: string | null;
  conversationStoredMessageCount: number;
  conversationMessageCoverageStatus: "pending_backfill" | "partial_window" | "complete";
  conversationMessageBackfillComplete: boolean;
  lastTransactionCanonicalType: TransactionType | null;
  lastTransactionState: TransactionState | null;
  lastTransactionGrossAmountMills: bigint | null;
  lastTransactionCreatorNetAmountMills: bigint | null;
  lastTransactionOccurredAt: Date | null;
  lifetimeGrossAmountMills: bigint;
  lifetimeCreatorNetAmountMills: bigint;
  lifetimeLastTransactionAt: Date | null;
  /** The page's latest Fansly account answer for the fan
   *  (page_fans.account_probe_at / account_probe_resolved), read only when the
   *  ranking covers a single page; null on a multi-page ranking. */
  accountProbeAt: Date | null;
  accountProbeResolved: boolean | null;
  /** What the page's account state is read from beside that answer
   *  (`fanAccountState`, 0374): the start of its «not seen» streak, the
   *  OnlyFans contactability and the fan's public check — single page only,
   *  like the answer. */
  accountMissSince: Date | string | null;
  accountContactability: string | null;
  publicFound: boolean | null;
  publicCheckedAt: Date | string | null;
}

/** A fan none of the scope's pages can reach: every page link of his in scope
 * carries the page's "not seen" answer (account_probe_resolved = false) or an
 * OnlyFans closed chat (account_contactability = 'unavailable'). A fan with
 * no answer on some page, or no link at all, stays reachable. The awaiting-reply
 * queue (spender-stats.ts) leaves him out by the same rule. */
export function unreachableInScopeSql(fanId: SQLWrapper, pageIds: number[]): SQL {
  // Its own alias: the ranking joins page_fans itself on a single-page list.
  return sql`coalesce((
    select bool_and(reach.account_probe_resolved is false
                    or reach.account_contactability is not distinct from 'unavailable')
    from page_fans reach
    where reach.fan_id = ${fanId} and reach.platform_account_id in ${pageIds}
  ), false)`;
}

function buildRetentionFilterSql(
  retentionStatus: SpenderRetentionStatus | undefined,
  lifetimeLastTransactionAt: SQLWrapper,
  lifetimeCreatorNetAmountMills: SQLWrapper,
  now: Date,
  scope: { fanId: SQLWrapper; pageIds: number[] },
): SQL | undefined {
  if (!retentionStatus || retentionStatus === "all") return undefined;

  const activeCutoff = new Date(now.getTime() - SPENDER_RETENTION_ACTIVE_DAYS * 86_400_000);
  const inactiveCutoff = new Date(now.getTime() - SPENDER_RETENTION_INACTIVE_DAYS * 86_400_000);
  const needsReactivationMills = SPENDER_RETENTION_NEEDS_REACTIVATION_LIFETIME_NET_MILLS;

  if (retentionStatus === "active") {
    return sql`${lifetimeLastTransactionAt} >= ${activeCutoff}`;
  }
  if (retentionStatus === "cooling") {
    return sql`${lifetimeLastTransactionAt} >= ${inactiveCutoff} and ${lifetimeLastTransactionAt} < ${activeCutoff}`;
  }
  if (retentionStatus === "inactive") {
    return sql`(${lifetimeLastTransactionAt} is null or ${lifetimeLastTransactionAt} < ${inactiveCutoff}) and coalesce(${lifetimeCreatorNetAmountMills}, 0::bigint) < ${needsReactivationMills}::bigint`;
  }
  // needs_reactivation: only fans a page can still message (owner 2026-10-22).
  // The other lists and every money figure keep the unreachable ones.
  return sql`(${lifetimeLastTransactionAt} is null or ${lifetimeLastTransactionAt} < ${inactiveCutoff}) and coalesce(${lifetimeCreatorNetAmountMills}, 0::bigint) >= ${needsReactivationMills}::bigint
    and not ${unreachableInScopeSql(scope.fanId, scope.pageIds)}`;
}

export interface SpenderAutoListBucketInput {
  key: string;
  minAmountMills: bigint;
  maxAmountMillsExclusive: bigint | null;
}

/** How many fans' sums fall into each bucket: one reading of the fans, not one per bucket. */
function bucketCountColumns(buckets: readonly SpenderAutoListBucketInput[], grossAmountMills: SQLWrapper) {
  const amount = sql`greatest(coalesce(${grossAmountMills}, 0::bigint), 0::bigint)`;
  return Object.fromEntries(buckets.map((bucket) => [bucket.key, sql<number>`(count(*) filter (where ${amount} >= ${bucket.minAmountMills}${
    bucket.maxAmountMillsExclusive === null ? sql`` : sql` and ${amount} < ${bucket.maxAmountMillsExclusive}`
  }))::int`]));
}

export async function countPageFansByLifetimeGrossBuckets(
  db: Database,
  input: {
    pageId: number;
    buckets: readonly SpenderAutoListBucketInput[];
  },
) {
  const [row] = await db.select(bucketCountColumns(input.buckets, spenderLifetimePage.grossAmountMills)).from(fanPages)
    .innerJoin(fans, eq(fans.id, fanPages.fanId))
    .leftJoin(spenderLifetimePage, and(
      eq(spenderLifetimePage.platformAccountId, fanPages.platformAccountId),
      eq(spenderLifetimePage.fanId, fanPages.fanId),
    ))
    .where(and(
      eq(fanPages.platformAccountId, input.pageId),
      sql`${fans.deletedDetectedAt} is null`,
    ));

  return input.buckets.map(({ key }) => ({ key, entryCount: row?.[key] ?? 0 }));
}

export async function countPageFansByWindowGrossBuckets(
  db: Database,
  input: {
    pageId: number;
    fromBusinessDate: string;
    toBusinessDateExclusive: string;
    buckets: readonly SpenderAutoListBucketInput[];
  },
) {
  const windowMetrics = db.select({
    fanId: spenderDailyFacts.fanId,
    grossAmountMills: sql<bigint>`coalesce(sum(${spenderDailyFacts.grossAmountMills}), 0)::bigint`.as("gross_amount_mills"),
  }).from(spenderDailyFacts)
    .where(and(
      eq(spenderDailyFacts.platformAccountId, input.pageId),
      gte(spenderDailyFacts.businessDate, input.fromBusinessDate),
      lt(spenderDailyFacts.businessDate, input.toBusinessDateExclusive),
    ))
    .groupBy(spenderDailyFacts.fanId)
    .as("auto_list_window_metrics");

  const [row] = await db.select(bucketCountColumns(
    input.buckets,
    qualifiedSubqueryColumn<bigint>("auto_list_window_metrics", "gross_amount_mills"),
  )).from(windowMetrics)
    .innerJoin(fanPages, and(
      eq(fanPages.platformAccountId, input.pageId),
      eq(fanPages.fanId, windowMetrics.fanId),
    ))
    .innerJoin(fans, eq(fans.id, windowMetrics.fanId))
    .where(sql`${fans.deletedDetectedAt} is null`);

  return input.buckets.map(({ key }) => ({ key, entryCount: row?.[key] ?? 0 }));
}

export interface PageSpenderAutoListFanRow {
  fanId: number;
  platform: Platform;
  platformUserId: string;
  pageAlias: string | null;
  username: string | null;
  displayName: string | null;
  createdAtExternal: Date | null;
  isFollower: boolean;
  isSubscriber: boolean;
  subscriptionStatus: "active" | "expired" | "never";
  subscriptionExpiresAt: Date | null;
  lastSubscriptionEndedAt: Date | null;
  grossAmountMills: bigint;
  creatorNetAmountMills: bigint;
  lifetimeGrossAmountMills: bigint;
  lifetimeCreatorNetAmountMills: bigint;
  lastTransactionAt: Date | null;
  /** The page's latest Fansly account answer for the fan (page_fans). */
  accountProbeAt: Date | null;
  accountProbeResolved: boolean | null;
  /** The rest of the page's account state (`fanAccountState`, 0374). */
  accountMissSince: Date | string | null;
  accountContactability: string | null;
  publicFound: boolean | null;
  publicCheckedAt: Date | string | null;
}

// The fan's session-less public check (0259): raw columns, as `fans` maps
// none of the reader's own (a query that joins `fans` itself reads them).
const fanPublicFoundSql = sql<boolean | null>`${fans}.public_found`;
const fanPublicCheckedAtSql = sql<Date | string | null>`${fans}.public_checked_at`;

function lastSubscriptionEndedAtSql(pageId: number) {
  return sql<Date | null>`(
    select max(${pageSubscriptions.endsAt})
    from ${pageSubscriptions}
    where ${pageSubscriptions.platformAccountId} = ${pageId}
      and ${pageSubscriptions.fanId} = ${fanPages.fanId}
  )`;
}

function subscriptionStatusSql(pageId: number) {
  return sql<"active" | "expired" | "never">`case
    when ${fanPages.isSubscriber} then 'active'
    when exists (
      select 1
      from ${pageSubscriptions}
      where ${pageSubscriptions.platformAccountId} = ${pageId}
        and ${pageSubscriptions.fanId} = ${fanPages.fanId}
    ) then 'expired'
    else 'never'
  end`;
}

export async function getSpenderWindowMetrics(
  db: Database,
  input: {
    pageIds: number[];
    fromBusinessDate: string;
    toBusinessDateExclusive: string;
    fanIds?: number[];
  },
) {
  if (input.pageIds.length === 0) {
    return [] as SpenderWindowMetricRow[];
  }

  const clauses = [
    inArray(spenderDailyFacts.platformAccountId, input.pageIds),
    gte(spenderDailyFacts.businessDate, input.fromBusinessDate),
    lt(spenderDailyFacts.businessDate, input.toBusinessDateExclusive),
  ];

  if (input.fanIds !== undefined) {
    if (input.fanIds.length === 0) {
      return [] as SpenderWindowMetricRow[];
    }
    clauses.push(inArray(spenderDailyFacts.fanId, input.fanIds));
  }

  return db.select({
    fanId: spenderDailyFacts.fanId,
    grossAmountMills: sql<bigint>`coalesce(sum(${spenderDailyFacts.grossAmountMills}), 0)::bigint`,
    creatorNetAmountMills: sql<bigint>`coalesce(sum(${spenderDailyFacts.creatorNetAmountMills}), 0)::bigint`,
    postedGrossAmountMills: sql<bigint>`coalesce(sum(case when ${spenderDailyFacts.transactionState} = 'posted'::transaction_state then ${spenderDailyFacts.grossAmountMills} else 0 end), 0)::bigint`,
    pendingGrossAmountMills: sql<bigint>`coalesce(sum(case when ${spenderDailyFacts.transactionState} = 'pending'::transaction_state then ${spenderDailyFacts.grossAmountMills} else 0 end), 0)::bigint`,
    unknownGrossAmountMills: sql<bigint>`coalesce(sum(case when ${spenderDailyFacts.transactionState} = 'unknown'::transaction_state then ${spenderDailyFacts.grossAmountMills} else 0 end), 0)::bigint`,
    postedCreatorNetAmountMills: sql<bigint>`coalesce(sum(case when ${spenderDailyFacts.transactionState} = 'posted'::transaction_state then ${spenderDailyFacts.creatorNetAmountMills} else 0 end), 0)::bigint`,
    pendingCreatorNetAmountMills: sql<bigint>`coalesce(sum(case when ${spenderDailyFacts.transactionState} = 'pending'::transaction_state then ${spenderDailyFacts.creatorNetAmountMills} else 0 end), 0)::bigint`,
    unknownCreatorNetAmountMills: sql<bigint>`coalesce(sum(case when ${spenderDailyFacts.transactionState} = 'unknown'::transaction_state then ${spenderDailyFacts.creatorNetAmountMills} else 0 end), 0)::bigint`,
    transactionCount: sql<number>`coalesce(sum(${spenderDailyFacts.transactionCount}), 0)::int`,
    lastTransactionAt: sql<Date | null>`max(${spenderDailyFacts.lastTransactionAt})`,
  }).from(spenderDailyFacts)
    .where(and(...clauses))
    .groupBy(spenderDailyFacts.fanId);
}

export async function getSpenderTypeBreakdown(
  db: Database,
  input: {
    fanId: number;
    pageIds: number[];
    fromBusinessDate?: string;
    toBusinessDateExclusive?: string;
  },
) {
  if (input.pageIds.length === 0) {
    return [] as Array<{
      canonicalType: TransactionType;
      grossAmountMills: bigint;
      creatorNetAmountMills: bigint;
      transactionCount: number;
    }>;
  }

  const clauses = [
    eq(spenderDailyFacts.fanId, input.fanId),
    inArray(spenderDailyFacts.platformAccountId, input.pageIds),
  ];

  if (input.fromBusinessDate) {
    clauses.push(gte(spenderDailyFacts.businessDate, input.fromBusinessDate));
  }
  if (input.toBusinessDateExclusive) {
    clauses.push(lt(spenderDailyFacts.businessDate, input.toBusinessDateExclusive));
  }

  const rows = await db.select({
    canonicalType: spenderDailyFacts.canonicalType,
    grossAmountMills: sql<bigint>`coalesce(sum(${spenderDailyFacts.grossAmountMills}), 0)::bigint`,
    creatorNetAmountMills: sql<bigint>`coalesce(sum(${spenderDailyFacts.creatorNetAmountMills}), 0)::bigint`,
    transactionCount: sql<number>`coalesce(sum(${spenderDailyFacts.transactionCount}), 0)::int`,
  }).from(spenderDailyFacts)
    .where(and(...clauses))
    .groupBy(spenderDailyFacts.canonicalType);

  return rows
    .filter((row) =>
      row.grossAmountMills !== 0n ||
      row.creatorNetAmountMills !== 0n ||
      row.transactionCount !== 0
    )
    .sort((left, right) => {
      if (left.grossAmountMills === right.grossAmountMills) {
        return left.canonicalType.localeCompare(right.canonicalType);
      }

      return left.grossAmountMills > right.grossAmountMills ? -1 : 1;
    });
}

export async function getSpenderTypeBreakdownBatch(
  db: Database,
  input: {
    fanIds: number[];
    pageIds: number[];
    fromBusinessDate?: string;
    toBusinessDateExclusive?: string;
  },
) {
  if (input.pageIds.length === 0 || input.fanIds.length === 0) {
    return [] as Array<{
      fanId: number;
      canonicalType: TransactionType;
      grossAmountMills: bigint;
      creatorNetAmountMills: bigint;
      transactionCount: number;
    }>;
  }

  const clauses = [
    inArray(spenderDailyFacts.fanId, input.fanIds),
    inArray(spenderDailyFacts.platformAccountId, input.pageIds),
  ];

  if (input.fromBusinessDate) {
    clauses.push(gte(spenderDailyFacts.businessDate, input.fromBusinessDate));
  }
  if (input.toBusinessDateExclusive) {
    clauses.push(lt(spenderDailyFacts.businessDate, input.toBusinessDateExclusive));
  }

  const rows = await db.select({
    fanId: spenderDailyFacts.fanId,
    canonicalType: spenderDailyFacts.canonicalType,
    grossAmountMills: sql<bigint>`coalesce(sum(${spenderDailyFacts.grossAmountMills}), 0)::bigint`,
    creatorNetAmountMills: sql<bigint>`coalesce(sum(${spenderDailyFacts.creatorNetAmountMills}), 0)::bigint`,
    transactionCount: sql<number>`coalesce(sum(${spenderDailyFacts.transactionCount}), 0)::int`,
  }).from(spenderDailyFacts)
    .where(and(...clauses))
    .groupBy(spenderDailyFacts.fanId, spenderDailyFacts.canonicalType);

  return rows.filter((row) =>
    row.grossAmountMills !== 0n ||
    row.creatorNetAmountMills !== 0n ||
    row.transactionCount !== 0
  );
}

function buildSpenderQueryClause(
  query: string | undefined,
  input: {
    platform: Platform;
    pageIds: number[];
  },
) {
  const pattern = buildContainsSearchPattern(query);
  if (!pattern) {
    return and(
      eq(fans.platform, input.platform),
      sql`${fans.deletedDetectedAt} is null`,
    )!;
  }

  const singlePageId = input.pageIds.length === 1 ? input.pageIds[0]! : null;

  const aliasMatchSql = sql`exists (
    select 1
    from fan_username_aliases fua
    where fua.fan_id = ${fans.id}
      and fua.username ilike ${pattern} escape '\\'
  )`;

  const matchConditions = [
    ilikeEscaped(fans.platformUserId, pattern),
    ilikeEscaped(sql`coalesce(${fans.username}, '')`, pattern),
    ilikeEscaped(sql`coalesce(${fans.displayName}, '')`, pattern),
    aliasMatchSql,
  ];

  if (singlePageId !== null) {
    matchConditions.splice(1, 0,
      pageAliasMatchSql({
        fanId: fans.id,
        platformAccountId: sql`${singlePageId}`,
        pattern,
      }),
      pageAliasHistoryMatchSql({
        fanId: fans.id,
        platformAccountId: sql`${singlePageId}`,
        pattern,
      }),
    );
  }

  return and(
    eq(fans.platform, input.platform),
    sql`${fans.deletedDetectedAt} is null`,
    or(...matchConditions)!,
  )!;
}

export async function listPageFansByLifetimeGrossBucket(
  db: Database,
  input: {
    pageId: number;
    platform: Platform;
    minAmountMills: bigint;
    maxAmountMillsExclusive: bigint | null;
    query?: string;
    excludeNonFollowers?: boolean;
    limit: number;
    offset: number;
  },
) {
  const amountSql = sql<bigint>`greatest(coalesce(${spenderLifetimePage.grossAmountMills}, 0::bigint), 0::bigint)::bigint`;
  const creatorNetAmountSql = sql<bigint>`coalesce(${spenderLifetimePage.creatorNetAmountMills}, 0::bigint)::bigint`;
  const clauses = [
    eq(fanPages.platformAccountId, input.pageId),
    sql`${fans.deletedDetectedAt} is null`,
    buildSpenderQueryClause(input.query, {
      platform: input.platform,
      pageIds: [input.pageId],
    }),
    sql`${amountSql} >= ${input.minAmountMills}`,
  ];

  if (input.maxAmountMillsExclusive !== null) {
    clauses.push(sql`${amountSql} < ${input.maxAmountMillsExclusive}`);
  }
  if (input.excludeNonFollowers) {
    clauses.push(eq(fanPages.isFollower, true));
  }

  const rows = await db.select({
    total: sql<number>`count(*) over()::int`,
    fanId: fans.id,
    platform: fans.platform,
    platformUserId: fans.platformUserId,
    pageAlias: fanPages.pageAlias,
    username: fans.username,
    displayName: fans.displayName,
    createdAtExternal: fans.createdAtExternal,
    isFollower: fanPages.isFollower,
    isSubscriber: fanPages.isSubscriber,
    subscriptionStatus: subscriptionStatusSql(input.pageId),
    subscriptionExpiresAt: fanPages.subscriptionExpiresAt,
    lastSubscriptionEndedAt: lastSubscriptionEndedAtSql(input.pageId),
    grossAmountMills: amountSql,
    creatorNetAmountMills: creatorNetAmountSql,
    lifetimeGrossAmountMills: amountSql,
    lifetimeCreatorNetAmountMills: creatorNetAmountSql,
    lastTransactionAt: spenderLifetimePage.lastTransactionAt,
    accountProbeAt: fanPages.accountProbeAt,
    accountProbeResolved: fanPages.accountProbeResolved,
    accountMissSince: fanPages.accountMissSince,
    accountContactability: fanPages.accountContactability,
    publicFound: fanPublicFoundSql,
    publicCheckedAt: fanPublicCheckedAtSql,
  }).from(fanPages)
    .innerJoin(fans, eq(fans.id, fanPages.fanId))
    .leftJoin(spenderLifetimePage, and(
      eq(spenderLifetimePage.platformAccountId, fanPages.platformAccountId),
      eq(spenderLifetimePage.fanId, fanPages.fanId),
    ))
    .where(and(...clauses))
    .orderBy(desc(amountSql), asc(fans.platformUserId), asc(fans.id))
    .limit(input.limit)
    .offset(input.offset);

  const total = await resolvePagedTotal(input, rows, async () => {
    const [countRow] = await db.select({
      total: sql<number>`count(*)::int`,
    }).from(fanPages)
      .innerJoin(fans, eq(fans.id, fanPages.fanId))
      .leftJoin(spenderLifetimePage, and(
        eq(spenderLifetimePage.platformAccountId, fanPages.platformAccountId),
        eq(spenderLifetimePage.fanId, fanPages.fanId),
      ))
      .where(and(...clauses));

    return countRow?.total ?? 0;
  });

  return {
    total,
    items: rows.map(({ total: _total, ...item }) => item satisfies PageSpenderAutoListFanRow),
  };
}

export async function listPageFansByWindowGrossBucket(
  db: Database,
  input: {
    pageId: number;
    platform: Platform;
    fromBusinessDate: string;
    toBusinessDateExclusive: string;
    minAmountMills: bigint;
    maxAmountMillsExclusive: bigint | null;
    query?: string;
    excludeNonFollowers?: boolean;
    limit: number;
    offset: number;
  },
) {
  const windowMetrics = db.select({
    fanId: spenderDailyFacts.fanId,
    grossAmountMills: sql<bigint>`coalesce(sum(${spenderDailyFacts.grossAmountMills}), 0)::bigint`.as("gross_amount_mills"),
    creatorNetAmountMills: sql<bigint>`coalesce(sum(${spenderDailyFacts.creatorNetAmountMills}), 0)::bigint`.as("creator_net_amount_mills"),
    lastTransactionAt: sql<Date | null>`max(${spenderDailyFacts.lastTransactionAt})`.as("last_transaction_at"),
  }).from(spenderDailyFacts)
    .where(and(
      eq(spenderDailyFacts.platformAccountId, input.pageId),
      gte(spenderDailyFacts.businessDate, input.fromBusinessDate),
      lt(spenderDailyFacts.businessDate, input.toBusinessDateExclusive),
    ))
    .groupBy(spenderDailyFacts.fanId)
    .as("auto_list_window_metrics");
  const amountSql = sql<bigint>`greatest(coalesce(${qualifiedSubqueryColumn<bigint>("auto_list_window_metrics", "gross_amount_mills")}, 0::bigint), 0::bigint)::bigint`;
  const creatorNetAmountSql = sql<bigint>`coalesce(${qualifiedSubqueryColumn<bigint>("auto_list_window_metrics", "creator_net_amount_mills")}, 0::bigint)::bigint`;
  const lastTransactionAtSql = qualifiedSubqueryColumn<Date | null>("auto_list_window_metrics", "last_transaction_at");
  const lifetimeGrossAmountSql = sql<bigint>`coalesce(${spenderLifetimePage.grossAmountMills}, 0::bigint)::bigint`;
  const lifetimeCreatorNetAmountSql = sql<bigint>`coalesce(${spenderLifetimePage.creatorNetAmountMills}, 0::bigint)::bigint`;
  const clauses = [
    eq(fanPages.platformAccountId, input.pageId),
    sql`${fans.deletedDetectedAt} is null`,
    buildSpenderQueryClause(input.query, {
      platform: input.platform,
      pageIds: [input.pageId],
    }),
    sql`${amountSql} >= ${input.minAmountMills}`,
  ];

  if (input.maxAmountMillsExclusive !== null) {
    clauses.push(sql`${amountSql} < ${input.maxAmountMillsExclusive}`);
  }
  if (input.excludeNonFollowers) {
    clauses.push(eq(fanPages.isFollower, true));
  }

  const rows = await db.select({
    total: sql<number>`count(*) over()::int`,
    fanId: fans.id,
    platform: fans.platform,
    platformUserId: fans.platformUserId,
    pageAlias: fanPages.pageAlias,
    username: fans.username,
    displayName: fans.displayName,
    createdAtExternal: fans.createdAtExternal,
    isFollower: fanPages.isFollower,
    isSubscriber: fanPages.isSubscriber,
    subscriptionStatus: subscriptionStatusSql(input.pageId),
    subscriptionExpiresAt: fanPages.subscriptionExpiresAt,
    lastSubscriptionEndedAt: lastSubscriptionEndedAtSql(input.pageId),
    grossAmountMills: amountSql,
    creatorNetAmountMills: creatorNetAmountSql,
    lifetimeGrossAmountMills: lifetimeGrossAmountSql,
    lifetimeCreatorNetAmountMills: lifetimeCreatorNetAmountSql,
    lastTransactionAt: lastTransactionAtSql,
    accountProbeAt: fanPages.accountProbeAt,
    accountProbeResolved: fanPages.accountProbeResolved,
    accountMissSince: fanPages.accountMissSince,
    accountContactability: fanPages.accountContactability,
    publicFound: fanPublicFoundSql,
    publicCheckedAt: fanPublicCheckedAtSql,
  }).from(windowMetrics)
    .innerJoin(fanPages, and(
      eq(fanPages.platformAccountId, input.pageId),
      eq(fanPages.fanId, windowMetrics.fanId),
    ))
    .innerJoin(fans, eq(fans.id, windowMetrics.fanId))
    .leftJoin(spenderLifetimePage, and(
      eq(spenderLifetimePage.platformAccountId, fanPages.platformAccountId),
      eq(spenderLifetimePage.fanId, fanPages.fanId),
    ))
    .where(and(...clauses))
    .orderBy(desc(amountSql), asc(fans.platformUserId), asc(fans.id))
    .limit(input.limit)
    .offset(input.offset);

  const total = await resolvePagedTotal(input, rows, async () => {
    const [countRow] = await db.select({
      total: sql<number>`count(*)::int`,
    }).from(windowMetrics)
      .innerJoin(fanPages, and(
        eq(fanPages.platformAccountId, input.pageId),
        eq(fanPages.fanId, windowMetrics.fanId),
      ))
      .innerJoin(fans, eq(fans.id, windowMetrics.fanId))
      .where(and(...clauses));

    return countRow?.total ?? 0;
  });

  return {
    total,
    items: rows.map(({ total: _total, ...item }) => item satisfies PageSpenderAutoListFanRow),
  };
}

async function resolvePagedTotal(
  input: {
    offset: number;
  },
  rows: Array<{ total: number }>,
  loadTotal: () => Promise<number>,
) {
  const [firstRow] = rows;
  if (firstRow !== undefined) {
    return firstRow.total;
  }

  if (input.offset === 0) {
    return 0;
  }

  return loadTotal();
}

/** The order in which one of the fan's chats with the page is «his chat»: the newest first. */
const newestChatFirst = [
  sql`${pageDmConversations.lastMessageAt} desc nulls last`,
  desc(pageDmConversations.platformConversationId),
];

/** The fan's newest purchase on the pages. */
function newestPurchaseOf(db: Database, fanId: SQLWrapper, pageIds: number[]) {
  return db.select({
    canonicalType: transactions.canonicalType,
    transactionState: settledTransactionState().as("transaction_state"),
    grossAmountMills: transactions.grossAmountMills,
    creatorNetAmountMills: transactions.creatorNetAmountMills,
    occurredAt: transactions.occurredAt,
  }).from(transactions)
    .where(and(
      eq(transactions.fanId, fanId),
      inArray(transactions.platformAccountId, pageIds),
      eq(transactions.isActive, true),
      inArray(
        transactions.canonicalType,
        spenderAnalyticsTransactionTypes as Array<typeof transactions.$inferSelect.canonicalType>,
      ),
    ))
    .orderBy(desc(transactions.occurredAt), desc(transactions.id))
    .limit(1);
}

/** Resolve a finding in one read. Keep a member with no visible conversation distinct from
 * a missing or deleted fan. The same choice among several chats as readFanChatAndPurchase. */
export async function findFanChatOnPage(db: Database, input: { pageId: number; platform: Platform; platformUserId: string }) {
  const [row] = await db.select({
    fanId: fans.id,
    conversationRef: pageDmConversations.platformConversationId,
  }).from(fans)
    .innerJoin(fanPages, and(eq(fanPages.fanId, fans.id), eq(fanPages.platformAccountId, input.pageId)))
    .leftJoin(pageDmConversations, and(
      eq(pageDmConversations.fanId, fans.id),
      eq(pageDmConversations.platformAccountId, input.pageId),
      eq(pageDmConversations.isVisible, true),
    ))
    .where(and(
      eq(fans.platform, input.platform),
      eq(fans.platformUserId, input.platformUserId),
      sql`${fans.deletedDetectedAt} is null`,
    ))
    .orderBy(...newestChatFirst)
    .limit(1);
  return row ?? null;
}

/** One fan's newest visible chat with the page and his newest purchase there, as his row of the payers' list says them. */
export async function readFanChatAndPurchase(db: Database, input: { pageId: number; fanId: number }) {
  const [[chat], [purchase]] = await Promise.all([
    db.select({ conversationRef: pageDmConversations.platformConversationId }).from(pageDmConversations)
      .where(and(
        eq(pageDmConversations.fanId, input.fanId),
        eq(pageDmConversations.platformAccountId, input.pageId),
        eq(pageDmConversations.isVisible, true),
      ))
      .orderBy(...newestChatFirst)
      .limit(1),
    newestPurchaseOf(db, sql`${input.fanId}`, [input.pageId]),
  ]);
  return { conversationRef: chat?.conversationRef ?? null, purchase: purchase ?? null };
}

/** The fan wrote last in his newest visible chat with the page. A mass message counts as an answer. */
function awaitingReplySql(db: Database, fanId: SQLWrapper, pageIds: number[]): SQL {
  const wroteLast = db.select({
    awaiting: sql<boolean>`${pageDmConversations.lastFanMessageAt} is not null
      and (${pageDmConversations.lastModelMessageAt} is null
           or ${pageDmConversations.lastFanMessageAt} > ${pageDmConversations.lastModelMessageAt})`,
  }).from(pageDmConversations)
    .where(and(
      eq(pageDmConversations.fanId, fanId),
      inArray(pageDmConversations.platformAccountId, pageIds),
      eq(pageDmConversations.isVisible, true),
    ))
    .orderBy(...newestChatFirst)
    .limit(1);
  return sql`(${wroteLast})`;
}

/** The page's latest account answer did not return the fan (`accountLookupMissAt`). */
function accountLookupMissedSql(fanId: SQLWrapper, pageIds: number[]): SQL {
  // Its own alias, as in `unreachableInScopeSql`.
  return sql`exists (
    select 1 from page_fans missed
    where missed.fan_id = ${fanId} and missed.platform_account_id in ${pageIds}
      and missed.account_probe_resolved is false and missed.account_probe_at is not null
  )`;
}

/** Every payer of the page: the total of `listRankedSpenders` over the lifetime, nothing filtered. */
export async function countPagePayers(db: Database, input: { platform: Platform; pageId: number }) {
  const [row] = await db.select({
    total: sql<number>`count(*)::int`,
  }).from(spenderLifetimePage)
    .innerJoin(fans, eq(fans.id, spenderLifetimePage.fanId))
    .where(and(eq(spenderLifetimePage.platformAccountId, input.pageId), buildSpenderQueryClause(undefined, { platform: input.platform, pageIds: [input.pageId] })));
  return row?.total ?? 0;
}

export async function listRankedSpenders(
  db: Database,
  input: {
    platform: Platform;
    pageIds: number[];
    period: "window" | "lifetime";
    fromBusinessDate?: string;
    toBusinessDateExclusive?: string;
    query?: string;
    sortBy: SpenderSortBy;
    sortDir: "asc" | "desc";
    limit: number;
    offset: number;
    retentionStatus?: SpenderRetentionStatus;
    awaitingReply?: boolean;
    accountLookupMissed?: boolean;
    now?: Date;
  },
) {
  if (input.pageIds.length === 0) {
    return {
      total: 0,
      items: [] as RankedSpenderRow[],
    };
  }

  const now = input.now ?? new Date();

  const lifetimeMetrics = db.select({
    fanId: spenderLifetimePage.fanId,
    grossAmountMills: sql<bigint>`coalesce(sum(${spenderLifetimePage.grossAmountMills}), 0)::bigint`.as("lifetime_gross_amount_mills"),
    creatorNetAmountMills: sql<bigint>`coalesce(sum(${spenderLifetimePage.creatorNetAmountMills}), 0)::bigint`.as("lifetime_creator_net_amount_mills"),
    lastTransactionAt: sql<Date | null>`max(${spenderLifetimePage.lastTransactionAt})`.as("lifetime_last_transaction_at"),
  }).from(spenderLifetimePage)
    .where(inArray(spenderLifetimePage.platformAccountId, input.pageIds))
    .groupBy(spenderLifetimePage.fanId)
    .as("lifetime_metrics");
  const lifetimeMetricFields = {
    grossAmountMills: qualifiedSubqueryColumn<bigint>("lifetime_metrics", "lifetime_gross_amount_mills"),
    creatorNetAmountMills: qualifiedSubqueryColumn<bigint>("lifetime_metrics", "lifetime_creator_net_amount_mills"),
    lastTransactionAt: qualifiedSubqueryColumn<Date | null>("lifetime_metrics", "lifetime_last_transaction_at"),
  };

  const baseQueryClause = buildSpenderQueryClause(input.query, input);
  const retentionClause = buildRetentionFilterSql(
    input.retentionStatus,
    lifetimeMetricFields.lastTransactionAt,
    lifetimeMetricFields.creatorNetAmountMills,
    now,
    { fanId: fans.id, pageIds: input.pageIds },
  );
  const whereClause = and(
    baseQueryClause,
    retentionClause,
    input.awaitingReply ? awaitingReplySql(db, fans.id, input.pageIds) : undefined,
    input.accountLookupMissed ? accountLookupMissedSql(fans.id, input.pageIds) : undefined,
  )!;
  const singlePageId = input.pageIds.length === 1 ? input.pageIds[0]! : null;

  // The ranking runs over the metrics and `fans` only: filter, sort and cut the
  // page there, then look up the newest thread, the newest transaction and the
  // page link for the returned fans alone (A12-06). Every sort key comes from
  // the metrics or `fans`, and the last key (fans.id) is unique, so the cut
  // and the order are the same as when the lookups were joined first.
  const rankedSelection = (
    metrics: {
      grossAmountMills: SQL<bigint>;
      creatorNetAmountMills: SQL<bigint>;
      postedGrossAmountMills: SQL<bigint>;
      pendingGrossAmountMills: SQL<bigint>;
      unknownGrossAmountMills: SQL<bigint>;
      postedCreatorNetAmountMills: SQL<bigint>;
      pendingCreatorNetAmountMills: SQL<bigint>;
      unknownCreatorNetAmountMills: SQL<bigint>;
      transactionCount: SQL<number>;
      lastTransactionAt: SQL<Date | null>;
      lifetimeGrossAmountMills: SQL<bigint>;
      lifetimeCreatorNetAmountMills: SQL<bigint>;
      lifetimeLastTransactionAt: SQL<Date | null>;
    },
    sortField: SQLWrapper,
  ) => ({
    total: sql<number>`count(*) over()::int`.as("ranked_total"),
    fanId: fans.id,
    platform: fans.platform,
    platformUserId: fans.platformUserId,
    username: fans.username,
    displayName: fans.displayName,
    createdAtExternal: fans.createdAtExternal,
    grossAmountMills: sql<bigint>`${metrics.grossAmountMills}`.as("ranked_gross_amount_mills"),
    creatorNetAmountMills: sql<bigint>`${metrics.creatorNetAmountMills}`.as("ranked_creator_net_amount_mills"),
    postedGrossAmountMills: sql<bigint>`${metrics.postedGrossAmountMills}`.as("ranked_posted_gross_amount_mills"),
    pendingGrossAmountMills: sql<bigint>`${metrics.pendingGrossAmountMills}`.as("ranked_pending_gross_amount_mills"),
    unknownGrossAmountMills: sql<bigint>`${metrics.unknownGrossAmountMills}`.as("ranked_unknown_gross_amount_mills"),
    postedCreatorNetAmountMills: sql<bigint>`${metrics.postedCreatorNetAmountMills}`.as("ranked_posted_creator_net_amount_mills"),
    pendingCreatorNetAmountMills: sql<bigint>`${metrics.pendingCreatorNetAmountMills}`.as("ranked_pending_creator_net_amount_mills"),
    unknownCreatorNetAmountMills: sql<bigint>`${metrics.unknownCreatorNetAmountMills}`.as("ranked_unknown_creator_net_amount_mills"),
    transactionCount: sql<number>`${metrics.transactionCount}`.as("ranked_transaction_count"),
    lastTransactionAt: sql<Date | null>`${metrics.lastTransactionAt}`.as("ranked_last_transaction_at"),
    lifetimeGrossAmountMills: sql<bigint>`${metrics.lifetimeGrossAmountMills}`.as("ranked_lifetime_gross_amount_mills"),
    lifetimeCreatorNetAmountMills: sql<bigint>`${metrics.lifetimeCreatorNetAmountMills}`.as("ranked_lifetime_creator_net_amount_mills"),
    lifetimeLastTransactionAt: sql<Date | null>`${metrics.lifetimeLastTransactionAt}`.as("ranked_lifetime_last_transaction_at"),
    sortKey: sql`${sortField}`.as("ranked_sort_key"),
  });
  const orderByField = (field: SQLWrapper) => input.sortDir === "asc" ? asc(field) : desc(field);

  let ranked;
  let loadTotal: () => Promise<number>;
  if (input.period === "lifetime") {
    const sortFieldMap = {
      grossAmountMills: lifetimeMetricFields.grossAmountMills,
      creatorNetAmountMills: lifetimeMetricFields.creatorNetAmountMills,
      postedGrossAmountMills: lifetimeMetricFields.grossAmountMills,
      pendingGrossAmountMills: lifetimeMetricFields.grossAmountMills,
      postedCreatorNetAmountMills: lifetimeMetricFields.creatorNetAmountMills,
      pendingCreatorNetAmountMills: lifetimeMetricFields.creatorNetAmountMills,
      lifetimeGrossAmountMills: lifetimeMetricFields.grossAmountMills,
      lifetimeCreatorNetAmountMills: lifetimeMetricFields.creatorNetAmountMills,
      lastTransactionAt: lifetimeMetricFields.lastTransactionAt,
      platformUserId: fans.platformUserId,
      username: fans.username,
      displayName: fans.displayName,
    } satisfies Record<SpenderSortBy, SQLWrapper>;
    const sortField = sortFieldMap[input.sortBy];

    ranked = db.select(rankedSelection({
      grossAmountMills: sql<bigint>`0::bigint`,
      creatorNetAmountMills: sql<bigint>`0::bigint`,
      postedGrossAmountMills: sql<bigint>`0::bigint`,
      pendingGrossAmountMills: sql<bigint>`0::bigint`,
      unknownGrossAmountMills: sql<bigint>`0::bigint`,
      postedCreatorNetAmountMills: sql<bigint>`0::bigint`,
      pendingCreatorNetAmountMills: sql<bigint>`0::bigint`,
      unknownCreatorNetAmountMills: sql<bigint>`0::bigint`,
      transactionCount: sql<number>`0::int`,
      lastTransactionAt: lifetimeMetricFields.lastTransactionAt,
      lifetimeGrossAmountMills: lifetimeMetricFields.grossAmountMills,
      lifetimeCreatorNetAmountMills: lifetimeMetricFields.creatorNetAmountMills,
      lifetimeLastTransactionAt: lifetimeMetricFields.lastTransactionAt,
    }, sortField)).from(lifetimeMetrics)
      .innerJoin(fans, eq(fans.id, lifetimeMetrics.fanId))
      .where(whereClause)
      .orderBy(orderByField(sortField), asc(fans.platformUserId), asc(fans.id))
      .limit(input.limit)
      .offset(input.offset)
      .as("ranked");
    loadTotal = async () => {
      const [countRow] = await db.select({
        total: sql<number>`count(*)::int`,
      }).from(lifetimeMetrics)
        .innerJoin(fans, eq(fans.id, lifetimeMetrics.fanId))
        .where(whereClause);

      return countRow?.total ?? 0;
    };
  } else {
    if (!input.fromBusinessDate || !input.toBusinessDateExclusive) {
      throw new Error("Window spender ranking requires from/to business dates");
    }

    const currentMetrics = db.select({
      fanId: spenderDailyFacts.fanId,
      grossAmountMills: sql<bigint>`coalesce(sum(${spenderDailyFacts.grossAmountMills}), 0)::bigint`.as("gross_amount_mills"),
      creatorNetAmountMills: sql<bigint>`coalesce(sum(${spenderDailyFacts.creatorNetAmountMills}), 0)::bigint`.as("creator_net_amount_mills"),
      postedGrossAmountMills: sql<bigint>`coalesce(sum(case when ${spenderDailyFacts.transactionState} = 'posted'::transaction_state then ${spenderDailyFacts.grossAmountMills} else 0 end), 0)::bigint`.as("posted_gross_amount_mills"),
      pendingGrossAmountMills: sql<bigint>`coalesce(sum(case when ${spenderDailyFacts.transactionState} = 'pending'::transaction_state then ${spenderDailyFacts.grossAmountMills} else 0 end), 0)::bigint`.as("pending_gross_amount_mills"),
      unknownGrossAmountMills: sql<bigint>`coalesce(sum(case when ${spenderDailyFacts.transactionState} = 'unknown'::transaction_state then ${spenderDailyFacts.grossAmountMills} else 0 end), 0)::bigint`.as("unknown_gross_amount_mills"),
      postedCreatorNetAmountMills: sql<bigint>`coalesce(sum(case when ${spenderDailyFacts.transactionState} = 'posted'::transaction_state then ${spenderDailyFacts.creatorNetAmountMills} else 0 end), 0)::bigint`.as("posted_creator_net_amount_mills"),
      pendingCreatorNetAmountMills: sql<bigint>`coalesce(sum(case when ${spenderDailyFacts.transactionState} = 'pending'::transaction_state then ${spenderDailyFacts.creatorNetAmountMills} else 0 end), 0)::bigint`.as("pending_creator_net_amount_mills"),
      unknownCreatorNetAmountMills: sql<bigint>`coalesce(sum(case when ${spenderDailyFacts.transactionState} = 'unknown'::transaction_state then ${spenderDailyFacts.creatorNetAmountMills} else 0 end), 0)::bigint`.as("unknown_creator_net_amount_mills"),
      transactionCount: sql<number>`coalesce(sum(${spenderDailyFacts.transactionCount}), 0)::int`.as("transaction_count"),
      lastTransactionAt: sql<Date | null>`max(${spenderDailyFacts.lastTransactionAt})`.as("last_transaction_at"),
    }).from(spenderDailyFacts)
      .where(and(
        inArray(spenderDailyFacts.platformAccountId, input.pageIds),
        gte(spenderDailyFacts.businessDate, input.fromBusinessDate),
        lt(spenderDailyFacts.businessDate, input.toBusinessDateExclusive),
      ))
      .groupBy(spenderDailyFacts.fanId)
      .as("current_metrics");
    const currentMetricFields = {
      grossAmountMills: qualifiedSubqueryColumn<bigint>("current_metrics", "gross_amount_mills"),
      creatorNetAmountMills: qualifiedSubqueryColumn<bigint>("current_metrics", "creator_net_amount_mills"),
      postedGrossAmountMills: qualifiedSubqueryColumn<bigint>("current_metrics", "posted_gross_amount_mills"),
      pendingGrossAmountMills: qualifiedSubqueryColumn<bigint>("current_metrics", "pending_gross_amount_mills"),
      unknownGrossAmountMills: qualifiedSubqueryColumn<bigint>("current_metrics", "unknown_gross_amount_mills"),
      postedCreatorNetAmountMills: qualifiedSubqueryColumn<bigint>("current_metrics", "posted_creator_net_amount_mills"),
      pendingCreatorNetAmountMills: qualifiedSubqueryColumn<bigint>("current_metrics", "pending_creator_net_amount_mills"),
      unknownCreatorNetAmountMills: qualifiedSubqueryColumn<bigint>("current_metrics", "unknown_creator_net_amount_mills"),
      transactionCount: qualifiedSubqueryColumn<number>("current_metrics", "transaction_count"),
      lastTransactionAt: qualifiedSubqueryColumn<Date | null>("current_metrics", "last_transaction_at"),
    };
    const sortFieldMap = {
      grossAmountMills: currentMetricFields.grossAmountMills,
      creatorNetAmountMills: currentMetricFields.creatorNetAmountMills,
      postedGrossAmountMills: currentMetricFields.postedGrossAmountMills,
      pendingGrossAmountMills: currentMetricFields.pendingGrossAmountMills,
      postedCreatorNetAmountMills: currentMetricFields.postedCreatorNetAmountMills,
      pendingCreatorNetAmountMills: currentMetricFields.pendingCreatorNetAmountMills,
      lifetimeGrossAmountMills: lifetimeMetricFields.grossAmountMills,
      lifetimeCreatorNetAmountMills: lifetimeMetricFields.creatorNetAmountMills,
      lastTransactionAt: currentMetricFields.lastTransactionAt,
      platformUserId: fans.platformUserId,
      username: fans.username,
      displayName: fans.displayName,
    } satisfies Record<SpenderSortBy, SQLWrapper>;
    const sortField = sortFieldMap[input.sortBy];

    ranked = db.select(rankedSelection({
      ...currentMetricFields,
      lifetimeGrossAmountMills: sql<bigint>`coalesce(${lifetimeMetricFields.grossAmountMills}, 0)::bigint`,
      lifetimeCreatorNetAmountMills: sql<bigint>`coalesce(${lifetimeMetricFields.creatorNetAmountMills}, 0)::bigint`,
      lifetimeLastTransactionAt: lifetimeMetricFields.lastTransactionAt,
    }, sortField)).from(currentMetrics)
      .innerJoin(fans, eq(fans.id, currentMetrics.fanId))
      .leftJoin(lifetimeMetrics, eq(lifetimeMetrics.fanId, currentMetrics.fanId))
      .where(whereClause)
      .orderBy(orderByField(sortField), asc(fans.platformUserId), asc(fans.id))
      .limit(input.limit)
      .offset(input.offset)
      .as("ranked");
    loadTotal = async () => {
      const [countRow] = await db.select({
        total: sql<number>`count(*)::int`,
      }).from(currentMetrics)
        .innerJoin(fans, eq(fans.id, currentMetrics.fanId))
        .leftJoin(lifetimeMetrics, eq(lifetimeMetrics.fanId, currentMetrics.fanId))
        .where(whereClause);

      return countRow?.total ?? 0;
    };
  }

  const primaryConversation = db.select({
    platformConversationId: pageDmConversations.platformConversationId,
    unreadCount: pageDmConversations.unreadCount,
    lastMessageAt: pageDmConversations.lastMessageAt,
    lastFanMessageAt: pageDmConversations.lastFanMessageAt,
    lastModelMessageAt: pageDmConversations.lastModelMessageAt,
    lastMessagePreview: pageDmConversations.lastMessagePreview,
    storedMessageCount: pageDmConversations.storedMessageCount,
    messageCoverageStatus: pageDmConversations.messageCoverageStatus,
    messageBackfillComplete: pageDmConversations.messageBackfillComplete,
  }).from(pageDmConversations)
    .where(and(
      eq(pageDmConversations.fanId, ranked.fanId),
      inArray(pageDmConversations.platformAccountId, input.pageIds),
      eq(pageDmConversations.isVisible, true),
    ))
    .orderBy(...newestChatFirst)
    .limit(1)
    .as("primary_conversations");
  const latestTransaction = newestPurchaseOf(db, ranked.fanId, input.pageIds).as("latest_transactions");

  const rows = await db.select({
    total: ranked.total,
    fanId: ranked.fanId,
    platform: ranked.platform,
    platformUserId: ranked.platformUserId,
    pageAlias: singlePageId === null ? sql<string | null>`null` : fanPages.pageAlias,
    username: ranked.username,
    displayName: ranked.displayName,
    createdAtExternal: ranked.createdAtExternal,
    grossAmountMills: ranked.grossAmountMills,
    creatorNetAmountMills: ranked.creatorNetAmountMills,
    postedGrossAmountMills: ranked.postedGrossAmountMills,
    pendingGrossAmountMills: ranked.pendingGrossAmountMills,
    unknownGrossAmountMills: ranked.unknownGrossAmountMills,
    postedCreatorNetAmountMills: ranked.postedCreatorNetAmountMills,
    pendingCreatorNetAmountMills: ranked.pendingCreatorNetAmountMills,
    unknownCreatorNetAmountMills: ranked.unknownCreatorNetAmountMills,
    transactionCount: ranked.transactionCount,
    lastTransactionAt: ranked.lastTransactionAt,
    lastFanMessageAt: primaryConversation.lastFanMessageAt,
    conversationPlatformConversationId: primaryConversation.platformConversationId,
    conversationUnreadCount: sql<number>`coalesce(${primaryConversation.unreadCount}, 0)::int`,
    conversationLastMessageAt: primaryConversation.lastMessageAt,
    conversationLastFanMessageAt: primaryConversation.lastFanMessageAt,
    conversationLastModelMessageAt: primaryConversation.lastModelMessageAt,
    conversationLastMessagePreview: primaryConversation.lastMessagePreview,
    conversationStoredMessageCount: sql<number>`coalesce(${primaryConversation.storedMessageCount}, 0)::int`,
    conversationMessageCoverageStatus: sql<"pending_backfill" | "partial_window" | "complete">`coalesce(${primaryConversation.messageCoverageStatus}, 'pending_backfill'::dm_message_coverage_status)`,
    conversationMessageBackfillComplete: sql<boolean>`coalesce(${primaryConversation.messageBackfillComplete}, false)`,
    lastTransactionCanonicalType: latestTransaction.canonicalType,
    lastTransactionState: latestTransaction.transactionState,
    lastTransactionGrossAmountMills: latestTransaction.grossAmountMills,
    lastTransactionCreatorNetAmountMills: latestTransaction.creatorNetAmountMills,
    lastTransactionOccurredAt: latestTransaction.occurredAt,
    lifetimeGrossAmountMills: ranked.lifetimeGrossAmountMills,
    lifetimeCreatorNetAmountMills: ranked.lifetimeCreatorNetAmountMills,
    lifetimeLastTransactionAt: ranked.lifetimeLastTransactionAt,
    accountProbeAt: singlePageId === null ? sql<Date | null>`null` : fanPages.accountProbeAt,
    accountProbeResolved: singlePageId === null ? sql<boolean | null>`null` : fanPages.accountProbeResolved,
    accountMissSince: singlePageId === null ? sql<Date | null>`null` : fanPages.accountMissSince,
    accountContactability: singlePageId === null ? sql<string | null>`null` : fanPages.accountContactability,
    publicFound: singlePageId === null
      ? sql<boolean | null>`null`
      : sql<boolean | null>`(select pub.public_found from fans pub where pub.id = ${ranked.fanId})`,
    publicCheckedAt: singlePageId === null
      ? sql<Date | string | null>`null`
      : sql<Date | string | null>`(select pub.public_checked_at from fans pub where pub.id = ${ranked.fanId})`,
  }).from(ranked)
    .leftJoinLateral(primaryConversation, sql`true`)
    .leftJoinLateral(latestTransaction, sql`true`)
    .leftJoin(fanPages, singlePageId === null
      ? sql`false`
      : and(
        eq(fanPages.platformAccountId, singlePageId),
        eq(fanPages.fanId, ranked.fanId),
      ))
    .orderBy(orderByField(ranked.sortKey), asc(ranked.platformUserId), asc(ranked.fanId));

  const total = await resolvePagedTotal(input, rows, loadTotal);

  return {
    total,
    items: rows.map(({ total: _total, ...item }) => item),
  };
}

export async function getSpenderLifetimeMetrics(
  db: Database,
  input: {
    pageIds: number[];
    fanIds?: number[];
  },
) {
  if (input.pageIds.length === 0) {
    return [];
  }

  const clauses = [inArray(spenderLifetimePage.platformAccountId, input.pageIds)];
  if (input.fanIds !== undefined) {
    if (input.fanIds.length === 0) {
      return [];
    }
    clauses.push(inArray(spenderLifetimePage.fanId, input.fanIds));
  }

  return db.select({
    fanId: spenderLifetimePage.fanId,
    grossAmountMills: sql<bigint>`coalesce(sum(${spenderLifetimePage.grossAmountMills}), 0)::bigint`,
    creatorNetAmountMills: sql<bigint>`coalesce(sum(${spenderLifetimePage.creatorNetAmountMills}), 0)::bigint`,
    lastTransactionAt: sql<Date | null>`max(${spenderLifetimePage.lastTransactionAt})`,
  }).from(spenderLifetimePage)
    .where(and(...clauses))
    .groupBy(spenderLifetimePage.fanId);
}

export async function findVisibleFansByPlatformUserIds(
  db: Database,
  input: {
    platform: Platform;
    platformUserIds: string[];
    pageIds: number[];
  },
) {
  if (input.platformUserIds.length === 0 || input.pageIds.length === 0) {
    return [];
  }

  return db.select({
    fanId: fans.id,
    platform: fans.platform,
    platformUserId: fans.platformUserId,
    pageAlias: input.pageIds.length === 1
      ? sql<string | null>`max(${fanPages.pageAlias})`
      : sql<string | null>`null`,
    username: fans.username,
    displayName: fans.displayName,
    createdAtExternal: fans.createdAtExternal,
  }).from(fanPages)
    .innerJoin(fans, eq(fans.id, fanPages.fanId))
    .where(and(
      eq(fans.platform, input.platform),
      sql`${fans.deletedDetectedAt} is null`,
      inArray(fans.platformUserId, input.platformUserIds),
      inArray(fanPages.platformAccountId, input.pageIds),
    ))
    .groupBy(
      fans.id,
      fans.platform,
      fans.platformUserId,
      fans.username,
      fans.displayName,
      fans.createdAtExternal,
    )
    .orderBy(asc(fans.platformUserId), asc(fans.id));
}

export async function getEarliestSpenderBusinessDateForFan(
  db: Database,
  input: {
    fanId: number;
    pageIds: number[];
  },
) {
  if (input.pageIds.length === 0) {
    return null;
  }

  const [row] = await db.select({
    businessDate: sql<string | null>`min(${spenderDailyFacts.businessDate})`,
  }).from(spenderDailyFacts)
    .where(and(
      eq(spenderDailyFacts.fanId, input.fanId),
      inArray(spenderDailyFacts.platformAccountId, input.pageIds),
    ));

  return row?.businessDate ?? null;
}

export async function getSpenderDailySeriesRows(
  db: Database,
  input: {
    fanId: number;
    pageIds: number[];
    fromBusinessDate: string;
    toBusinessDateExclusive: string;
  },
) {
  if (input.pageIds.length === 0) {
    return [] as Array<{
      businessDate: string;
      grossAmountMills: bigint;
      creatorNetAmountMills: bigint;
      postedGrossAmountMills: bigint;
      pendingGrossAmountMills: bigint;
      unknownGrossAmountMills: bigint;
      postedCreatorNetAmountMills: bigint;
      pendingCreatorNetAmountMills: bigint;
      unknownCreatorNetAmountMills: bigint;
      transactionCount: number;
      lastTransactionAt: Date | null;
    }>;
  }

  return db.select({
    businessDate: spenderDailyFacts.businessDate,
    grossAmountMills: sql<bigint>`coalesce(sum(${spenderDailyFacts.grossAmountMills}), 0)::bigint`,
    creatorNetAmountMills: sql<bigint>`coalesce(sum(${spenderDailyFacts.creatorNetAmountMills}), 0)::bigint`,
    postedGrossAmountMills: sql<bigint>`coalesce(sum(case when ${spenderDailyFacts.transactionState} = 'posted'::transaction_state then ${spenderDailyFacts.grossAmountMills} else 0 end), 0)::bigint`,
    pendingGrossAmountMills: sql<bigint>`coalesce(sum(case when ${spenderDailyFacts.transactionState} = 'pending'::transaction_state then ${spenderDailyFacts.grossAmountMills} else 0 end), 0)::bigint`,
    unknownGrossAmountMills: sql<bigint>`coalesce(sum(case when ${spenderDailyFacts.transactionState} = 'unknown'::transaction_state then ${spenderDailyFacts.grossAmountMills} else 0 end), 0)::bigint`,
    postedCreatorNetAmountMills: sql<bigint>`coalesce(sum(case when ${spenderDailyFacts.transactionState} = 'posted'::transaction_state then ${spenderDailyFacts.creatorNetAmountMills} else 0 end), 0)::bigint`,
    pendingCreatorNetAmountMills: sql<bigint>`coalesce(sum(case when ${spenderDailyFacts.transactionState} = 'pending'::transaction_state then ${spenderDailyFacts.creatorNetAmountMills} else 0 end), 0)::bigint`,
    unknownCreatorNetAmountMills: sql<bigint>`coalesce(sum(case when ${spenderDailyFacts.transactionState} = 'unknown'::transaction_state then ${spenderDailyFacts.creatorNetAmountMills} else 0 end), 0)::bigint`,
    transactionCount: sql<number>`coalesce(sum(${spenderDailyFacts.transactionCount}), 0)::int`,
    lastTransactionAt: sql<Date | null>`max(${spenderDailyFacts.lastTransactionAt})`,
  }).from(spenderDailyFacts)
    .where(and(
      eq(spenderDailyFacts.fanId, input.fanId),
      inArray(spenderDailyFacts.platformAccountId, input.pageIds),
      gte(spenderDailyFacts.businessDate, input.fromBusinessDate),
      lt(spenderDailyFacts.businessDate, input.toBusinessDateExclusive),
    ))
    .groupBy(spenderDailyFacts.businessDate)
    .orderBy(asc(spenderDailyFacts.businessDate));
}

export async function getVisibleFanPageMemberships(
  db: Database,
  input: {
    fanIds: number[];
    pageIds: number[];
  },
) {
  if (input.fanIds.length === 0 || input.pageIds.length === 0) {
    return [];
  }

  return db.select({
    fanId: fanPages.fanId,
    pageId: pages.id,
    pageLabel: pages.label,
    modelSlug: models.slug,
    modelName: models.name,
    platform: pages.platform,
    isFollower: fanPages.isFollower,
    followerSince: fanPages.followerSince,
    isSubscriber: fanPages.isSubscriber,
    subscriberSince: fanPages.subscriberSince,
    subscriptionExpiresAt: fanPages.subscriptionExpiresAt,
    autoRenew: fanPages.autoRenew,
    autoRenewOffDetectedAt: fanPages.autoRenewOffDetectedAt,
    subscriptionStatus: sql<"active" | "expired" | "never">`case
      when ${fanPages.isSubscriber} then 'active'
      when exists (
        select 1
        from ${pageSubscriptions}
        where ${pageSubscriptions.platformAccountId} = ${fanPages.platformAccountId}
          and ${pageSubscriptions.fanId} = ${fanPages.fanId}
      ) then 'expired'
      else 'never'
    end`,
    grossAmountMills: sql<bigint>`coalesce(${spenderLifetimePage.grossAmountMills}, 0)::bigint`,
    creatorNetAmountMills: sql<bigint>`coalesce(${spenderLifetimePage.creatorNetAmountMills}, 0)::bigint`,
    lastTransactionAt: spenderLifetimePage.lastTransactionAt,
  }).from(fanPages)
    .innerJoin(pages, eq(pages.id, fanPages.platformAccountId))
    .innerJoin(models, eq(models.id, pages.modelId))
    .leftJoin(spenderLifetimePage, and(
      eq(spenderLifetimePage.platformAccountId, fanPages.platformAccountId),
      eq(spenderLifetimePage.fanId, fanPages.fanId),
    ))
    .where(and(
      inArray(fanPages.fanId, input.fanIds),
      inArray(fanPages.platformAccountId, input.pageIds),
    ))
    .orderBy(models.slug, pages.label);
}

export async function searchFansInScope(
  db: Database,
  input: {
    platform: Platform;
    pageIds: number[];
    query: string;
    limit: number;
    offset: number;
  },
) {
  if (input.pageIds.length === 0) {
    return {
      total: 0,
      items: [] as Array<{
        fanId: number;
        platform: Platform;
        platformUserId: string;
        pageAlias: string | null;
        username: string | null;
        displayName: string | null;
        createdAtExternal: Date | null;
        matchKind: "platformUserId" | "username" | "alias" | "displayName";
        matchedValue: string | null;
      }>,
    };
  }

  const pattern = buildContainsSearchPattern(input.query);
  if (!pattern) {
    return {
      total: 0,
      items: [] as Array<{
        fanId: number;
        platform: Platform;
        platformUserId: string;
        pageAlias: string | null;
        username: string | null;
        displayName: string | null;
        createdAtExternal: Date | null;
        matchKind: "platformUserId" | "username" | "alias" | "displayName";
        matchedValue: string | null;
      }>,
    };
  }
  const singlePageId = input.pageIds.length === 1 ? input.pageIds[0]! : null;
  const aliasMatchSql = sql`(
    select fua.username
    from fan_username_aliases fua
    where fua.fan_id = ${fans.id}
      and fua.username ilike ${pattern} escape '\\'
    order by fua.last_seen_at desc, fua.username asc
    limit 1
  )`;
  const currentPageAliasMatchedValueSql = singlePageId === null
    ? null
    : pageAliasMatchedValueSql({
      fanId: fans.id,
      platformAccountId: sql`${singlePageId}`,
      pattern,
    });
  const pageAliasHistoryMatchedValue = singlePageId === null
    ? null
    : pageAliasHistoryMatchedValueSql({
      fanId: fans.id,
      platformAccountId: sql`${singlePageId}`,
      pattern,
    });

  const matchConditions = [
    ilikeEscaped(fans.platformUserId, pattern),
    ilikeEscaped(sql`coalesce(${fans.username}, '')`, pattern),
    sql`${aliasMatchSql} is not null`,
    ilikeEscaped(sql`coalesce(${fans.displayName}, '')`, pattern),
  ];
  if (currentPageAliasMatchedValueSql && pageAliasHistoryMatchedValue) {
    matchConditions.splice(1, 0,
      sql`${currentPageAliasMatchedValueSql} is not null`,
      sql`${pageAliasHistoryMatchedValue} is not null`,
    );
  }
  const matchClauses = or(...matchConditions)!;
  const matchRankSql = singlePageId === null
    ? sql<number>`
      case
        when ${fans.platformUserId} ilike ${pattern} escape '\\' then 0
        when coalesce(${fans.username}, '') ilike ${pattern} escape '\\' then 1
        when ${aliasMatchSql} is not null then 2
        else 3
      end
    `
    : sql<number>`
      case
        when ${fans.platformUserId} ilike ${pattern} escape '\\' then 0
        when ${currentPageAliasMatchedValueSql} is not null then 1
        when ${pageAliasHistoryMatchedValue} is not null then 2
        when coalesce(${fans.username}, '') ilike ${pattern} escape '\\' then 3
        when ${aliasMatchSql} is not null then 4
        else 5
      end
    `;

  const [countRow] = await db.select({
    total: sql<number>`count(distinct ${fans.id})::int`,
  }).from(fanPages)
    .innerJoin(fans, eq(fans.id, fanPages.fanId))
    .where(and(
      eq(fans.platform, input.platform),
      sql`${fans.deletedDetectedAt} is null`,
      inArray(fanPages.platformAccountId, input.pageIds),
      matchClauses,
    ));

  const items = await db.select({
    fanId: fans.id,
    platform: fans.platform,
    platformUserId: fans.platformUserId,
    pageAlias: singlePageId === null ? sql<string | null>`null` : sql<string | null>`max(${fanPages.pageAlias})`,
    username: fans.username,
    displayName: fans.displayName,
    createdAtExternal: fans.createdAtExternal,
    matchKind: sql<"platformUserId" | "username" | "alias" | "displayName">`
      case
        when ${fans.platformUserId} ilike ${pattern} escape '\\' then 'platformUserId'
        when ${currentPageAliasMatchedValueSql ?? sql`null`} is not null then 'alias'
        when ${pageAliasHistoryMatchedValue ?? sql`null`} is not null then 'alias'
        when coalesce(${fans.username}, '') ilike ${pattern} escape '\\' then 'username'
        when ${aliasMatchSql} is not null then 'alias'
        else 'displayName'
      end
    `,
    matchedValue: sql<string | null>`
      case
        when ${fans.platformUserId} ilike ${pattern} escape '\\' then ${fans.platformUserId}
        when ${currentPageAliasMatchedValueSql ?? sql`null`} is not null then ${currentPageAliasMatchedValueSql ?? sql`null`}
        when ${pageAliasHistoryMatchedValue ?? sql`null`} is not null then ${pageAliasHistoryMatchedValue ?? sql`null`}
        when coalesce(${fans.username}, '') ilike ${pattern} escape '\\' then ${fans.username}
        when ${aliasMatchSql} is not null then ${aliasMatchSql}
        else ${fans.displayName}
      end
    `,
  }).from(fanPages)
    .innerJoin(fans, eq(fans.id, fanPages.fanId))
    .where(and(
      eq(fans.platform, input.platform),
      sql`${fans.deletedDetectedAt} is null`,
      inArray(fanPages.platformAccountId, input.pageIds),
      matchClauses,
    ))
    .groupBy(
      fans.id,
      fans.platform,
      fans.platformUserId,
      fans.username,
      fans.displayName,
      fans.createdAtExternal,
    )
    .orderBy(matchRankSql, asc(fans.platformUserId), asc(fans.id))
    .limit(input.limit)
    .offset(input.offset);

  return {
    total: countRow?.total ?? 0,
    items,
  };
}

export async function getSpenderRevenueDiagnosticsForScope(
  db: Database,
  input: {
    pageIds: number[];
    fromBusinessDate?: string | null;
    toBusinessDateExclusive?: string | null;
  },
) {
  if (input.pageIds.length === 0) {
    return {
      totalGrossAmountMills: 0n,
      totalCreatorNetAmountMills: 0n,
      attributedGrossAmountMills: 0n,
      attributedCreatorNetAmountMills: 0n,
      unattributedGrossAmountMills: 0n,
      unattributedCreatorNetAmountMills: 0n,
    };
  }

  const revenueClauses = [inArray(dailyRevenue.platformAccountId, input.pageIds)];
  const attributedClauses = [inArray(spenderDailyFacts.platformAccountId, input.pageIds)];
  revenueClauses.push(inArray(
    dailyRevenue.canonicalType,
    spenderAnalyticsTransactionTypes as Array<typeof dailyRevenue.$inferSelect.canonicalType>,
  ));

  if (input.fromBusinessDate) {
    revenueClauses.push(gte(dailyRevenue.businessDate, input.fromBusinessDate));
    attributedClauses.push(gte(spenderDailyFacts.businessDate, input.fromBusinessDate));
  }
  if (input.toBusinessDateExclusive) {
    revenueClauses.push(lt(dailyRevenue.businessDate, input.toBusinessDateExclusive));
    attributedClauses.push(lt(spenderDailyFacts.businessDate, input.toBusinessDateExclusive));
  }

  const [revenueRow] = await db.select({
    grossAmountMills: sql<bigint>`coalesce(sum(${dailyRevenue.grossAmountMills}), 0)::bigint`,
    creatorNetAmountMills: sql<bigint>`coalesce(sum(${dailyRevenue.creatorNetAmountMills}), 0)::bigint`,
  }).from(dailyRevenue)
    .where(and(...revenueClauses));

  const [attributedRow] = await db.select({
    grossAmountMills: sql<bigint>`coalesce(sum(${spenderDailyFacts.grossAmountMills}), 0)::bigint`,
    creatorNetAmountMills: sql<bigint>`coalesce(sum(${spenderDailyFacts.creatorNetAmountMills}), 0)::bigint`,
  }).from(spenderDailyFacts)
    .where(and(...attributedClauses));

  const totalGrossAmountMills = revenueRow?.grossAmountMills ?? 0n;
  const totalCreatorNetAmountMills = revenueRow?.creatorNetAmountMills ?? 0n;
  const attributedGrossAmountMills = attributedRow?.grossAmountMills ?? 0n;
  const attributedCreatorNetAmountMills = attributedRow?.creatorNetAmountMills ?? 0n;

  return {
    totalGrossAmountMills,
    totalCreatorNetAmountMills,
    attributedGrossAmountMills,
    attributedCreatorNetAmountMills,
    unattributedGrossAmountMills: totalGrossAmountMills - attributedGrossAmountMills,
    unattributedCreatorNetAmountMills: totalCreatorNetAmountMills - attributedCreatorNetAmountMills,
  };
}
