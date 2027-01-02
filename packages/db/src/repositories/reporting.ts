import { and, asc, desc, eq, gt, gte, inArray, lt, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";

import {
  millsFromInteger,
  getTransactionClassification,
  reportableTransactionTypes,
  resolveBusinessTimeZone,
  toBusinessDate,
  type PeriodBounds,
  type Platform,
  SYNCED_PLATFORMS,
} from "@agency_hub_core/shared";
import type { Database } from "../client.ts";
import {
  dailyRevenue,
  dailyFollowers,
  dailySubscribers,
  fanPageAliases,
  fanPages,
  fans,
  fanUsernameAliases,
  models,
  pageDmConversations,
  pageFollows,
  pageSubscriptions,
  pageSyncStates,
  pages,
  pageCredentials,
  egressEndpoints,
  spenderLifetimePage,
  transactions,
} from "../schema.ts";
import {
  buildContainsSearchPattern,
  ilikeEscaped,
  pageAliasHistoryMatchSql,
  pageAliasMatchSql,
} from "./search.ts";
import { egressKeySql } from "./egress.ts";
import { settledTransactionState } from "./transaction-settled-state.ts";

/** The page scope of a read: the pages named, or (none named) every page. */
function applyPageScope<T>(clauses: T[], pageIds?: number[]) {
  if (pageIds !== undefined) {
    if (pageIds.length === 0) {
      return { scoped: true, clauses };
    }
    clauses.push(inArray(pages.id, pageIds) as T);
  }

  return { scoped: false, clauses };
}

/** Page labels by id, for display. */
export async function listPagesByIds(db: Database, ids: readonly number[]) {
  return db.select({ id: pages.id, label: pages.label }).from(pages)
    .where(inArray(pages.id, [...ids]));
}

export async function findPageSummaryByLabel(db: Database, label: string) {
  const [row] = await db.select({
    id: pages.id,
    label: pages.label,
    platform: pages.platform,
    modelId: pages.modelId,
    username: pages.username,
    displayName: pages.displayName,
    followerCount: pages.followerCount,
    subscriberCount: pages.subscriberCount,
    lastLightSyncAt: pages.lastLightSyncAt,
    lastFollowerSyncAt: pages.lastFollowerSyncAt,
    modelSlug: models.slug,
    modelName: models.name,
    hasCredentials: sql<boolean>`${pageCredentials.id} is not null`,
  }).from(pages)
    .innerJoin(models, eq(models.id, pages.modelId))
    .leftJoin(pageCredentials, eq(pageCredentials.platformAccountId, pages.id))
    .where(and(eq(pages.label, label), eq(pages.status, "active")));

  return row ?? null;
}

export async function listVisiblePages(db: Database, pageIds?: number[]) {
  const clauses: Array<SQL> = [eq(pages.status, "active")];
  const { scoped } = applyPageScope(clauses, pageIds);
  if (scoped && pageIds?.length === 0) {
    return [];
  }

  return db.select({
    id: pages.id,
    label: pages.label,
    platform: pages.platform,
    username: pages.username,
    displayName: pages.displayName,
    followerCount: pages.followerCount,
    subscriberCount: pages.subscriberCount,
    lastLightSyncAt: pages.lastLightSyncAt,
    lastFollowerSyncAt: pages.lastFollowerSyncAt,
    ofapiAccountId: pages.ofapiAccountId,
    ofapiAuthStatus: pages.ofapiAuthStatus,
    ofapiAuthChangedAt: pages.ofapiAuthChangedAt,
    modelSlug: models.slug,
    modelName: models.name,
    hasCredentials: sql<boolean>`${pageCredentials.id} is not null`,
    proxyUrl: egressEndpoints.url,
    egressKey: egressKeySql(egressEndpoints.rateLimitScopeKey, egressEndpoints.url),
    proxyHasAuth: sql<boolean>`${egressEndpoints.encryptedAuth} is not null`,
  }).from(pages)
    .innerJoin(models, eq(models.id, pages.modelId))
    .leftJoin(pageCredentials, eq(pageCredentials.platformAccountId, pages.id))
    .leftJoin(egressEndpoints, eq(egressEndpoints.platformAccountId, pages.id))
    .where(and(...clauses))
    .orderBy(models.sortOrder, models.slug, pages.label);
}

/** The pages of `listVisiblePages` as the sales of a day name them, in the same order: nothing of their sync, sign-in or proxy. */
export async function listSalePages(db: Database): Promise<Array<{ id: number; label: string; modelSlug: string }>> {
  const result = await db.execute<{ id: string | number; label: string; slug: string }>(sql`
    select p.id, p.label, m.slug from pages p join models m on m.id = p.model_id where p.status = 'active' order by m.sort_order, m.slug, p.label`);
  return result.rows.map((row) => ({ id: Number(row.id), label: row.label, modelSlug: row.slug }));
}

/** W7.2 (A33): revenue ATTRIBUTION reads all pages — a
 * tombstoned page keeps its historical revenue in every rollup. Navigation
 * surfaces stay on listVisiblePages (active-only). Same shape as
 * listVisiblePages plus `status` (minus the proxy columns no revenue caller
 * reads), so call sites can swap without reshaping. */
// The revenue reads list the pages of the platforms the hub syncs: a Telegram
// page has no revenue (platform-sync.ts `none`) and stays out of every
// revenue view (chat-extension Telegram spec §5.3).
function revenuePlatformClause(): SQL {
  return inArray(pages.platform, [...SYNCED_PLATFORMS]);
}

export async function listRevenuePages(db: Database, pageIds?: number[]) {
  const clauses: Array<SQL> = [revenuePlatformClause()];
  const { scoped } = applyPageScope(clauses, pageIds);
  if (scoped && pageIds?.length === 0) {
    return [];
  }

  return db.select({
    id: pages.id,
    label: pages.label,
    platform: pages.platform,
    status: pages.status,
    username: pages.username,
    displayName: pages.displayName,
    followerCount: pages.followerCount,
    subscriberCount: pages.subscriberCount,
    lastLightSyncAt: pages.lastLightSyncAt,
    lastFollowerSyncAt: pages.lastFollowerSyncAt,
    ofapiAccountId: pages.ofapiAccountId,
    ofapiAuthStatus: pages.ofapiAuthStatus,
    ofapiAuthChangedAt: pages.ofapiAuthChangedAt,
    modelSlug: models.slug,
    modelName: models.name,
    hasCredentials: sql<boolean>`${pageCredentials.id} is not null`,
  }).from(pages)
    .innerJoin(models, eq(models.id, pages.modelId))
    .leftJoin(pageCredentials, eq(pageCredentials.platformAccountId, pages.id))
    .where(clauses.length > 0 ? and(...clauses) : undefined)
    .orderBy(models.sortOrder, models.slug, pages.label);
}

/** W7.2 (A33): revenue-model listing — a model keeps appearing in rollups
 * even when every page is tombstoned; `activePageCount` lets callers surface
 * a "retired" badge. */
export async function listRevenueModels(db: Database, pageIds?: number[]) {
  if (pageIds !== undefined && pageIds.length === 0) {
    return [];
  }

  const clauses: Array<SQL> = [revenuePlatformClause()];
  if (pageIds !== undefined) clauses.push(inArray(pages.id, pageIds));

  return db.select({
    id: models.id,
    slug: models.slug,
    name: models.name,
    pageCount: sql<number>`count(${pages.id})::int`,
    activePageCount: sql<number>`(count(${pages.id}) filter (where ${pages.status} = 'active'))::int`,
  }).from(models)
    .innerJoin(pages, eq(pages.modelId, models.id))
    .where(clauses.length > 0 ? and(...clauses) : undefined)
    .groupBy(models.id, models.slug, models.name)
    .orderBy(models.sortOrder, models.slug);
}

/** W7.2 (A33): model lookup for the revenue report — reachable even when all
 * its pages are tombstoned (the overview rollup still lists it). */
export async function findRevenueModel(db: Database, modelSlug: string, pageIds?: number[]) {
  if (pageIds !== undefined && pageIds.length === 0) {
    return null;
  }

  const clauses = [eq(models.slug, modelSlug), revenuePlatformClause()];
  if (pageIds !== undefined) clauses.push(inArray(pages.id, pageIds));

  const [row] = await db.select({
    id: models.id,
    slug: models.slug,
    name: models.name,
    pageCount: sql<number>`count(${pages.id})::int`,
    activePageCount: sql<number>`(count(${pages.id}) filter (where ${pages.status} = 'active'))::int`,
  }).from(models)
    .innerJoin(pages, eq(pages.modelId, models.id))
    .where(and(...clauses))
    .groupBy(models.id, models.slug, models.name);

  return row ?? null;
}

export async function listVisibleModels(db: Database, pageIds?: number[]) {
  if (pageIds !== undefined && pageIds.length === 0) {
    return [];
  }

  return db.select({
    id: models.id,
    slug: models.slug,
    name: models.name,
    pageCount: sql<number>`count(${pages.id})::int`,
  }).from(models)
    // Visible surface sees live pages only (tombstoned pages excluded);
    // the admin/catalog queries deliberately keep seeing them.
    .innerJoin(pages, and(eq(pages.modelId, models.id), eq(pages.status, "active")))
    .where(pageIds !== undefined ? inArray(pages.id, pageIds) : undefined)
    .groupBy(models.id, models.slug, models.name)
    .orderBy(models.sortOrder, models.slug);
}

function buildTransactionScopeClauses(
  input: {
    pageIds?: number[];
    period?: PeriodBounds;
    canonicalType?: string;
    transactionState?: string;
    excludeExcludedTypes?: boolean;
  },
) {
  const clauses = [eq(transactions.isActive, true)];

  if (input.excludeExcludedTypes) {
    clauses.push(
      inArray(
        transactions.canonicalType,
        reportableTransactionTypes as Array<typeof transactions.$inferSelect.canonicalType>,
      ),
    );
  }

  if (input.pageIds !== undefined) {
    if (input.pageIds.length === 0) {
      return null;
    }
    clauses.push(inArray(transactions.platformAccountId, input.pageIds));
  }

  if (input.period?.from) {
    clauses.push(gte(transactions.occurredAt, input.period.from));
  }
  if (input.period?.to) {
    clauses.push(lt(transactions.occurredAt, input.period.to));
  }
  if (input.canonicalType) {
    clauses.push(eq(transactions.canonicalType, input.canonicalType as typeof transactions.$inferSelect.canonicalType));
  }
  if (input.transactionState) {
    // The state readers count it in: a pending row OnlyFans' ledger settled since is posted.
    clauses.push(sql`${settledTransactionState()} = ${input.transactionState}::transaction_state`);
  }

  return clauses;
}

function buildRevenueRollupClauses(
  input: {
    pageIds?: number[];
    fromBusinessDate?: string | null;
    toBusinessDate?: string | null;
  },
) {
  const clauses = [
    inArray(
      dailyRevenue.canonicalType,
      reportableTransactionTypes as Array<typeof dailyRevenue.$inferSelect.canonicalType>,
    ),
  ];

  if (input.pageIds !== undefined) {
    if (input.pageIds.length === 0) {
      return null;
    }
    clauses.push(inArray(dailyRevenue.platformAccountId, input.pageIds));
  }

  if (input.fromBusinessDate) {
    clauses.push(gte(dailyRevenue.businessDate, input.fromBusinessDate));
  }
  if (input.toBusinessDate) {
    clauses.push(lt(dailyRevenue.businessDate, input.toBusinessDate));
  }

  return clauses;
}

export async function getRevenuePageTotals(
  db: Database,
  input: {
    platform: Platform;
    pageIds?: number[];
    period: PeriodBounds;
    modelSlug?: string;
  },
) {
  const timeZone = resolveBusinessTimeZone(input.platform);
  const clauses = buildRevenueRollupClauses({
    ...(input.pageIds === undefined ? {} : { pageIds: input.pageIds }),
    fromBusinessDate: input.period.from ? toBusinessDate(input.period.from, timeZone) : null,
    toBusinessDate: input.period.to ? toBusinessDate(input.period.to, timeZone) : null,
  });

  if (!clauses) {
    return [];
  }

  if (input.modelSlug) {
    clauses.push(eq(models.slug, input.modelSlug));
  }

  return db.select({
    pageId: pages.id,
    pageLabel: pages.label,
    modelId: models.id,
    modelSlug: models.slug,
    modelName: models.name,
    netEarningsMills: sql<bigint>`coalesce(sum(${dailyRevenue.creatorNetAmountMills}), 0)::bigint`,
  }).from(dailyRevenue)
    .innerJoin(pages, eq(pages.id, dailyRevenue.platformAccountId))
    .innerJoin(models, eq(models.id, pages.modelId))
    .where(and(...clauses))
    .groupBy(pages.id, pages.label, models.id, models.slug, models.name)
    .orderBy(models.slug, pages.label);
}

export async function getRevenuePageTotalsForExactPeriod(
  db: Database,
  input: {
    pageIds?: number[];
    period: PeriodBounds;
    modelSlug?: string;
  },
) {
  const clauses = buildTransactionScopeClauses({
    ...(input.pageIds === undefined ? {} : { pageIds: input.pageIds }),
    period: input.period,
    excludeExcludedTypes: true,
  });

  if (!clauses) {
    return [];
  }

  if (input.modelSlug) {
    clauses.push(eq(models.slug, input.modelSlug));
  }

  return db.select({
    pageId: pages.id,
    pageLabel: pages.label,
    modelId: models.id,
    modelSlug: models.slug,
    modelName: models.name,
    netEarningsMills: sql<bigint>`coalesce(sum(${transactions.creatorNetAmountMills}), 0)::bigint`,
  }).from(transactions)
    .innerJoin(pages, eq(pages.id, transactions.platformAccountId))
    .innerJoin(models, eq(models.id, pages.modelId))
    .where(and(...clauses))
    .groupBy(pages.id, pages.label, models.id, models.slug, models.name)
    .orderBy(models.slug, pages.label);
}

export async function getRevenueBreakdownForScope(
  db: Database,
  input: {
    platform: Platform;
    pageIds?: number[];
    period: PeriodBounds;
  },
) {
  const timeZone = resolveBusinessTimeZone(input.platform);
  const clauses = buildRevenueRollupClauses({
    ...(input.pageIds === undefined ? {} : { pageIds: input.pageIds }),
    fromBusinessDate: input.period.from ? toBusinessDate(input.period.from, timeZone) : null,
    toBusinessDate: input.period.to ? toBusinessDate(input.period.to, timeZone) : null,
  });

  if (!clauses) {
    return [];
  }

  const rows = await db.select({
    canonicalType: dailyRevenue.canonicalType,
    netAmountMills: sql<bigint>`coalesce(sum(${dailyRevenue.creatorNetAmountMills}), 0)::bigint`,
  }).from(dailyRevenue)
    .where(and(...clauses))
    .groupBy(dailyRevenue.canonicalType)
    .orderBy(dailyRevenue.canonicalType);

  return rows.map((row) => ({
    ...row,
    bucket: getTransactionClassification(row.canonicalType).bucket,
  }));
}

const expiresWithin = (days: number) => {
  const now = new Date();
  return and(gte(pageSubscriptions.endsAt, now), lt(pageSubscriptions.endsAt, new Date(now.getTime() + days * 86_400_000)))!;
};
const startedWithin = (hours: number) => gte(pageSubscriptions.sourceCreatedAt, new Date(Date.now() - hours * 60 * 60 * 1000));
const paidFor = (paid: boolean) => paid ? gt(pageSubscriptions.priceMills, 0n) : eq(pageSubscriptions.priceMills, 0n);

/** How many current subscriptions `listSubscribersForPage` lists under each filter of the screen, in one reading. */
export async function countSubscribersForPage(db: Database, pageId: number) {
  const where = (condition: SQL) => sql<number>`(count(*) filter (where ${condition}))::int`;
  const [row] = await db.select({
    // One lookup by (page, stream) even for an empty list. A fan's last update
    // from another source says nothing about the last subscriber sweep.
    syncDelayed: sql<boolean>`exists (
      select 1 from ${pageSyncStates}
      where ${pageSyncStates.pageId} = ${pageId} and ${pageSyncStates.stream} = 'subscribers'
        and ${pageSyncStates.status} <> 'paused' and ${pageSyncStates.consecutiveFailures} > 0
    )`,
    all: sql<number>`count(*)::int`,
    paid: where(paidFor(true)),
    free: where(paidFor(false)),
    expiring: where(expiresWithin(7)),
    started: where(startedWithin(24)),
    notRenewing: where(eq(pageSubscriptions.autoRenew, false)),
  }).from(pageSubscriptions)
    .innerJoin(fans, eq(fans.id, pageSubscriptions.fanId))
    .innerJoin(fanPages, and(
      eq(fanPages.platformAccountId, pageSubscriptions.platformAccountId),
      eq(fanPages.fanId, pageSubscriptions.fanId),
    ))
    .where(and(
      eq(pageSubscriptions.platformAccountId, pageId),
      eq(pageSubscriptions.isCurrent, true),
      sql`${fans.deletedDetectedAt} is null`,
    ));
  return row!;
}

export async function listSubscribersForPage(
  db: Database,
  input: {
    pageId: number;
    limit: number;
    offset: number;
    query?: string;
    expiringWithinDays?: number;
    startedWithinHours?: number;
    autoRenew?: boolean;
    paid?: boolean;
  },
) {
  const conditions = [
    eq(pageSubscriptions.platformAccountId, input.pageId),
    eq(pageSubscriptions.isCurrent, true),
    sql`${fans.deletedDetectedAt} is null`,
  ];

  if (input.query) {
    const pattern = buildContainsSearchPattern(input.query);
    if (pattern) {
      conditions.push(or(
        ilikeEscaped(fans.platformUserId, pattern),
        pageAliasMatchSql({
          fanId: fans.id,
          platformAccountId: pageSubscriptions.platformAccountId,
          pattern,
        }),
        pageAliasHistoryMatchSql({
          fanId: fans.id,
          platformAccountId: pageSubscriptions.platformAccountId,
          pattern,
        }),
        ilikeEscaped(sql`coalesce(${fans.username}, '')`, pattern),
        ilikeEscaped(sql`coalesce(${fans.displayName}, '')`, pattern),
        sql`exists (
          select 1
          from ${fanUsernameAliases} fua
          where fua.fan_id = ${fans.id}
            and fua.username ilike ${pattern} escape '\\'
        )`,
      )!);
    }
  }

  if (input.expiringWithinDays != null) conditions.push(expiresWithin(input.expiringWithinDays));
  if (input.startedWithinHours != null) conditions.push(startedWithin(input.startedWithinHours));
  if (input.autoRenew != null) conditions.push(eq(pageSubscriptions.autoRenew, input.autoRenew));
  if (input.paid != null) conditions.push(paidFor(input.paid));

  const clauses = and(...conditions);
  const rows = await db.select({
    total: sql<number>`count(*) over()::int`,
    platformSubscriptionId: pageSubscriptions.platformSubscriptionId,
    endsAt: pageSubscriptions.endsAt,
    autoRenew: pageSubscriptions.autoRenew,
    autoRenewOffDetectedAt: pageSubscriptions.autoRenewOffDetectedAt,
    subscriptionTierName: pageSubscriptions.subscriptionTierName,
    sourceCreatedAt: pageSubscriptions.sourceCreatedAt,
    platformUserId: fans.platformUserId,
    pageAlias: fanPages.pageAlias,
    username: fans.username,
    displayName: fans.displayName,
    totalCreatorNetAmountMills: sql<bigint>`coalesce(${spenderLifetimePage.creatorNetAmountMills}, 0)::bigint`,
    lastTransactionAt: spenderLifetimePage.lastTransactionAt,
  }).from(pageSubscriptions)
    .innerJoin(fans, eq(fans.id, pageSubscriptions.fanId))
    .innerJoin(fanPages, and(
      eq(fanPages.platformAccountId, pageSubscriptions.platformAccountId),
      eq(fanPages.fanId, pageSubscriptions.fanId),
    ))
    .leftJoin(spenderLifetimePage, and(
      eq(spenderLifetimePage.platformAccountId, pageSubscriptions.platformAccountId),
      eq(spenderLifetimePage.fanId, pageSubscriptions.fanId),
    ))
    .where(clauses)
    .orderBy(asc(pageSubscriptions.endsAt), asc(pageSubscriptions.id))
    .limit(input.limit)
    .offset(input.offset);

  return {
    total: rows[0]?.total ?? 0,
    items: rows.map(({ total: _total, ...item }) => item),
  };
}

/** Paid and free current subscriptions per page, as `listSubscribersForPage` lists them. */
export async function listCurrentSubscriptionCountsForPages(db: Database, pageIds: number[]) {
  if (pageIds.length === 0) {
    return [];
  }
  return db.select({
    pageId: pageSubscriptions.platformAccountId,
    paid: sql<number>`(count(*) filter (where ${pageSubscriptions.priceMills} > 0))::int`,
    free: sql<number>`(count(*) filter (where ${pageSubscriptions.priceMills} = 0))::int`,
  }).from(pageSubscriptions)
    .innerJoin(fans, eq(fans.id, pageSubscriptions.fanId))
    .where(and(
      inArray(pageSubscriptions.platformAccountId, pageIds),
      eq(pageSubscriptions.isCurrent, true),
      sql`${fans.deletedDetectedAt} is null`,
    ))
    .groupBy(pageSubscriptions.platformAccountId);
}

export async function listSubscriberTotalsForPages(
  db: Database,
  input: {
    pageIds: number[];
    fromBusinessDate?: string | null;
    toBusinessDate?: string | null;
  },
) {
  if (input.pageIds.length === 0) {
    return [];
  }

  const clauses = [inArray(dailySubscribers.platformAccountId, input.pageIds)];
  if (input.fromBusinessDate) {
    clauses.push(gte(dailySubscribers.businessDate, input.fromBusinessDate));
  }
  if (input.toBusinessDate) {
    clauses.push(lt(dailySubscribers.businessDate, input.toBusinessDate));
  }

  return db.select({
    pageId: dailySubscribers.platformAccountId,
    newSubscribers: sql<number>`coalesce(sum(${dailySubscribers.newSubscribers}), 0)::int`,
  }).from(dailySubscribers)
    .where(and(...clauses))
    .groupBy(dailySubscribers.platformAccountId);
}

export async function listFollowerTotalsForPages(
  db: Database,
  input: {
    pageIds: number[];
    fromBusinessDate?: string | null;
    toBusinessDate?: string | null;
  },
) {
  if (input.pageIds.length === 0) return [];
  const clauses = [inArray(dailyFollowers.platformAccountId, input.pageIds)];
  if (input.fromBusinessDate) clauses.push(gte(dailyFollowers.businessDate, input.fromBusinessDate));
  if (input.toBusinessDate) clauses.push(lt(dailyFollowers.businessDate, input.toBusinessDate));
  return db.select({
    pageId: dailyFollowers.platformAccountId,
    newFollowers: sql<number>`coalesce(sum(${dailyFollowers.newFollowers}), 0)::int`,
  }).from(dailyFollowers)
    .where(and(...clauses))
    .groupBy(dailyFollowers.platformAccountId);
}

export async function listFollowersForPage(
  db: Database,
  input: {
    pageId: number;
    limit: number;
    offset: number;
    query?: string;
    followedWithinHours?: number;
    subscriber?: boolean;
    dmStatus?: "none" | "has_dm";
    activeWithinMinutes?: number;
  },
) {
  const clauses = [
    sql`${pageFollows.platformAccountId} = ${input.pageId}`,
    sql`${pageFollows.isActive} = true`,
    sql`${fans.deletedDetectedAt} is null`,
  ];

  const search = input.query?.trim();
  if (search) {
    // All six matches are literal substrings. Fold both sides in the same DB locale as ILIKE.
    const contains = (field: SQLWrapper) => sql`strpos(lower(${field}), lower(${search})) > 0`;
    clauses.push(or(
      contains(fans.platformUserId),
      contains(fanPages.pageAlias),
      contains(fans.username),
      contains(fans.displayName),
      // A constant page allows hashing just this page's history for a broad search.
      // EXISTS keeps indexed lookups available when filters leave just a handful of fans.
      sql`exists (
        select 1 from ${fanPageAliases} fpa
        where fpa.fan_id = ${fans.id} and fpa.platform_account_id = ${input.pageId} and ${contains(sql`fpa.alias`)}
      )`,
      sql`exists (
        select 1 from ${fanUsernameAliases} fua
        where fua.fan_id = ${fans.id} and ${contains(sql`fua.username`)}
      )`,
    )!);
  }

  if (input.followedWithinHours != null) {
    const cutoff = new Date(Date.now() - input.followedWithinHours * 60 * 60 * 1000);
    clauses.push(sql`${pageFollows.followedAt} >= ${cutoff}`);
  }

  if (input.subscriber != null) {
    clauses.push(sql`${fanPages.isSubscriber} = ${input.subscriber}`);
  }

  if (input.dmStatus != null) {
    const hasDm = sql`exists (
      select 1 from ${pageDmConversations} c
      where c.platform_account_id = ${pageFollows.platformAccountId}
        and c.fan_id = ${pageFollows.fanId}
        and c.is_visible = true
    )`;
    clauses.push(input.dmStatus === "has_dm" ? hasDm : sql`not ${hasDm}`);
  }

  if (input.activeWithinMinutes != null) {
    const cutoff = new Date(Date.now() - input.activeWithinMinutes * 60 * 1000);
    clauses.push(sql`${fanPages.externalPresenceAt} >= ${cutoff}`);
  }

  const activeNowCutoff = new Date(Date.now() - 30 * 60 * 1000);
  const recentlyActiveCutoff = new Date(Date.now() - 120 * 60 * 1000);
  // Everything the filters and the order read is here: the page of the list is cut first, and what is looked up beside a
  // fan (his chat, his money) is looked up for the fans of that page alone.
  const matching = sql`
    from ${pageFollows}
    inner join ${fans} on ${fans.id} = ${pageFollows.fanId}
    inner join ${fanPages}
      on ${fanPages.platformAccountId} = ${pageFollows.platformAccountId}
     and ${fanPages.fanId} = ${pageFollows.fanId}
    where ${sql.join(clauses, sql` and `)}`;
  // A substring search must inspect all matches for the exact count. Share just the sort
  // keys in one snapshot. The unsearched list keeps its index-backed top N and independent count.
  const matches = sql`select ${pageFollows.id} as follow_id, ${pageFollows.followedAt} as followed_at ${matching}`;
  const listed = db.execute<{
    total?: number;
    platformUserId: string;
    pageAlias: string | null;
    username: string | null;
    displayName: string | null;
    followedAt: Date;
    isSubscriber: boolean;
    subscriberSince: Date | null;
    subscriptionExpiresAt: Date | null;
    autoRenew: boolean | null;
    autoRenewOffDetectedAt: Date | null;
    totalCreatorNetAmountMills: bigint;
    lastTransactionAt: Date | null;
    platformConversationId: string | null;
    unreadCount: number | null;
    lastMessageAt: Date | null;
    lastFanMessageAt: Date | null;
    lastModelMessageAt: Date | null;
    lastMessagePreview: string | null;
    presenceStatus: "active_now" | "recently_active" | "offline";
    externalPresenceAt: Date | null;
    externalPresenceObservedAt: Date | null;
  }>(sql`
    with ${search ? sql`matched as materialized (${matches}),` : sql``}
    listed as materialized (
      ${search ? sql`select follow_id from matched` : matches}
      order by followed_at desc, follow_id desc
      limit ${input.limit}
      offset ${input.offset}
    )
    select ${search ? sql`counted.total,` : sql``}
           ${fans.platformUserId} as "platformUserId",
           ${fanPages.pageAlias} as "pageAlias",
           ${fans.username} as "username",
           ${fans.displayName} as "displayName",
           ${pageFollows.followedAt} as "followedAt",
           ${fanPages.isSubscriber} as "isSubscriber",
           ${fanPages.subscriberSince} as "subscriberSince",
           ${fanPages.subscriptionExpiresAt} as "subscriptionExpiresAt",
           ${fanPages.autoRenew} as "autoRenew",
           ${fanPages.autoRenewOffDetectedAt} as "autoRenewOffDetectedAt",
           coalesce(${spenderLifetimePage.creatorNetAmountMills}, 0)::bigint as "totalCreatorNetAmountMills",
           ${spenderLifetimePage.lastTransactionAt} as "lastTransactionAt",
           dm.platform_conversation_id as "platformConversationId",
           dm.unread_count as "unreadCount",
           dm.last_message_at as "lastMessageAt",
           dm.last_fan_message_at as "lastFanMessageAt",
           dm.last_model_message_at as "lastModelMessageAt",
           dm.last_message_preview as "lastMessagePreview",
           case
             when ${fanPages.externalPresenceAt} >= ${activeNowCutoff} then 'active_now'
             when ${fanPages.externalPresenceAt} >= ${recentlyActiveCutoff} then 'recently_active'
             else 'offline'
           end as "presenceStatus",
           ${fanPages.externalPresenceAt} as "externalPresenceAt",
           ${fanPages.externalPresenceObservedAt} as "externalPresenceObservedAt"
    from listed
    inner join ${pageFollows} on ${pageFollows.id} = listed.follow_id
    inner join ${fans} on ${fans.id} = ${pageFollows.fanId}
    inner join ${fanPages}
      on ${fanPages.platformAccountId} = ${pageFollows.platformAccountId}
     and ${fanPages.fanId} = ${pageFollows.fanId}
    left join ${spenderLifetimePage}
      on ${spenderLifetimePage.platformAccountId} = ${pageFollows.platformAccountId}
     and ${spenderLifetimePage.fanId} = ${pageFollows.fanId}
    left join lateral (
      select c.platform_conversation_id,
             c.unread_count,
             c.last_message_at,
             c.last_fan_message_at,
             c.last_model_message_at,
             c.last_message_preview
      from ${pageDmConversations} c
      where c.platform_account_id = ${pageFollows.platformAccountId}
        and c.fan_id = ${pageFollows.fanId}
        and c.is_visible = true
      order by c.last_message_at desc nulls last, c.id desc
      limit 1
    ) dm on true
    ${search ? sql`right join (select count(*)::int as total from matched) counted on true` : sql``}
    order by ${pageFollows.followedAt} desc, ${pageFollows.id} desc
  `);
  if (search) {
    // The count survives even a past-the-end offset. Discard its null-extended row.
    const { rows } = await listed;
    const items = rows.filter((row) => row.platformUserId !== null).map(({ total: _total, ...item }) => item);
    return { total: rows[0]!.total!, items };
  }
  const [items, counted] = await Promise.all([
    listed,
    db.execute<{ total: number }>(sql`select count(*)::int as "total" ${matching}`),
  ]);

  return { total: counted.rows[0]?.total ?? 0, items: items.rows };
}

export async function listDeletedFansForPage(
  db: Database,
  input: {
    pageId: number;
    limit: number;
    offset: number;
  },
) {
  const rows = await db.select({
    total: sql<number>`count(*) over()::int`,
    platformUserId: fans.platformUserId,
    username: fans.username,
    displayName: fans.displayName,
    pageAlias: fanPages.pageAlias,
    latestHistoricalUsername: sql<string | null>`(
      select fua.username
      from ${fanUsernameAliases} fua
      where fua.fan_id = ${fans.id}
      order by fua.last_seen_at desc, fua.username asc
      limit 1
    )`,
    latestHistoricalPageAlias: sql<string | null>`(
      select fpa.alias
      from ${fanPageAliases} fpa
      where fpa.platform_account_id = ${input.pageId}
        and fpa.fan_id = ${fans.id}
      order by fpa.last_seen_at desc, fpa.alias asc
      limit 1
    )`,
    deletedDetectedAt: fans.deletedDetectedAt,
    deletedLastDetectedAt: fans.deletedLastDetectedAt,
    lastSeenAt: fans.lastSeenAt,
    totalCreatorNetMills: sql<bigint>`coalesce(${spenderLifetimePage.creatorNetAmountMills}, 0)::bigint`,
  }).from(fanPages)
    .innerJoin(fans, eq(fans.id, fanPages.fanId))
    .leftJoin(spenderLifetimePage, and(
      eq(spenderLifetimePage.platformAccountId, fanPages.platformAccountId),
      eq(spenderLifetimePage.fanId, fanPages.fanId),
    ))
    .where(and(
      eq(fanPages.platformAccountId, input.pageId),
      sql`${fans.deletedDetectedAt} is not null`,
    ))
    .orderBy(desc(fans.deletedDetectedAt), asc(fans.platformUserId))
    .limit(input.limit)
    .offset(input.offset);

  return {
    total: rows[0]?.total ?? 0,
    items: rows.map(({ total: _total, ...item }) => item),
  };
}

export async function findPlatformFan(
  db: Database,
  platform: Platform,
  platformUserId: string,
) {
  return db.query.fans.findFirst({
    where: and(
      eq(fans.platform, platform),
      eq(fans.platformUserId, platformUserId),
    ),
  });
}

export async function findFanOnPage(db: Database, pageId: number, platformUserId: string) {
  const [row] = await db.select({
    fanId: fans.id,
    platform: fans.platform,
    platformUserId: fans.platformUserId,
    pageAlias: fanPages.pageAlias,
    username: fans.username,
    displayName: fans.displayName,
    createdAtExternal: fans.createdAtExternal,
    pageId: pages.id,
    pageLabel: pages.label,
    modelSlug: models.slug,
    modelName: models.name,
    totalCreatorNetMills: sql<bigint>`coalesce(${spenderLifetimePage.creatorNetAmountMills}, 0)::bigint`,
    currency: fanPages.currency,
    isFollower: fanPages.isFollower,
    followerSince: fanPages.followerSince,
    isSubscriber: fanPages.isSubscriber,
    subscriberSince: fanPages.subscriberSince,
    subscriptionExpiresAt: fanPages.subscriptionExpiresAt,
    autoRenew: fanPages.autoRenew,
    autoRenewOffDetectedAt: fanPages.autoRenewOffDetectedAt,
    accountProbeAt: fanPages.accountProbeAt,
    accountProbeResolved: fanPages.accountProbeResolved,
    lastTransactionAt: spenderLifetimePage.lastTransactionAt,
  }).from(fanPages)
    .innerJoin(fans, eq(fans.id, fanPages.fanId))
    .innerJoin(pages, eq(pages.id, fanPages.platformAccountId))
    .innerJoin(models, eq(models.id, pages.modelId))
    .leftJoin(spenderLifetimePage, and(
      eq(spenderLifetimePage.platformAccountId, fanPages.platformAccountId),
      eq(spenderLifetimePage.fanId, fanPages.fanId),
    ))
    .where(and(
      eq(fanPages.platformAccountId, pageId),
      eq(fans.platformUserId, platformUserId),
      sql`${fans.deletedDetectedAt} is null`,
    ));

  return row ?? null;
}

export async function listFanPageContexts(
  db: Database,
  fanId: number,
  pageIds?: number[],
) {
  const clauses = [
    eq(fanPages.fanId, fanId),
    sql`${fans.deletedDetectedAt} is null`,
  ];
  if (pageIds !== undefined) {
    if (pageIds.length === 0) {
      return [];
    }
    clauses.push(inArray(fanPages.platformAccountId, pageIds));
  }

  return db.select({
    fanId: fans.id,
    platform: fans.platform,
    platformUserId: fans.platformUserId,
    username: fans.username,
    displayName: fans.displayName,
    createdAtExternal: fans.createdAtExternal,
    pageId: pages.id,
    pageLabel: pages.label,
    modelSlug: models.slug,
    modelName: models.name,
    totalCreatorNetMills: sql<bigint>`coalesce(${spenderLifetimePage.creatorNetAmountMills}, 0)::bigint`,
    currency: fanPages.currency,
    pageAlias: fanPages.pageAlias,
    isFollower: fanPages.isFollower,
    followerSince: fanPages.followerSince,
    isSubscriber: fanPages.isSubscriber,
    subscriberSince: fanPages.subscriberSince,
    subscriptionExpiresAt: fanPages.subscriptionExpiresAt,
    autoRenew: fanPages.autoRenew,
    autoRenewOffDetectedAt: fanPages.autoRenewOffDetectedAt,
    lastTransactionAt: spenderLifetimePage.lastTransactionAt,
  }).from(fanPages)
    .innerJoin(fans, eq(fans.id, fanPages.fanId))
    .innerJoin(pages, eq(pages.id, fanPages.platformAccountId))
    .innerJoin(models, eq(models.id, pages.modelId))
    .leftJoin(spenderLifetimePage, and(
      eq(spenderLifetimePage.platformAccountId, fanPages.platformAccountId),
      eq(spenderLifetimePage.fanId, fanPages.fanId),
    ))
    .where(and(...clauses))
    .orderBy(models.slug, pages.label);
}

export async function countDistinctFansForPages(db: Database, pageIds: number[]) {
  if (pageIds.length === 0) {
    return 0;
  }

  // The join to `fans` only ever existed to drop deleted fans, and paying for
  // it meant a seq scan of the whole `fans` heap on every /overview load. An
  // anti-join asks the far smaller question instead: which of these page_fans
  // rows point at a fan that IS marked deleted. This preserves the legacy
  // overview exclusion of deleted fans.
  const [row] = await db.select({
    count: sql<number>`count(distinct ${fanPages.fanId})::int`,
  }).from(fanPages)
    .where(and(
      inArray(fanPages.platformAccountId, pageIds),
      sql`not exists (
        select 1
        from ${fans}
        where ${fans.id} = ${fanPages.fanId}
          and ${fans.deletedDetectedAt} is not null
      )`,
    ));

  return row?.count ?? 0;
}

export async function listRevenueDailyForPages(
  db: Database,
  input: {
    pageIds?: number[];
    fromBusinessDate?: string | null;
    toBusinessDate?: string | null;
    groupByType?: boolean;
  },
) {
  const clauses = buildRevenueRollupClauses({
    ...(input.pageIds === undefined ? {} : { pageIds: input.pageIds }),
    ...(input.fromBusinessDate === undefined ? {} : { fromBusinessDate: input.fromBusinessDate }),
    ...(input.toBusinessDate === undefined ? {} : { toBusinessDate: input.toBusinessDate }),
  });

  if (!clauses) {
    return [];
  }

  if (input.groupByType) {
    return db.select({
      businessDate: dailyRevenue.businessDate,
      canonicalType: dailyRevenue.canonicalType,
      netAmountMills: sql<bigint>`coalesce(sum(${dailyRevenue.creatorNetAmountMills}), 0)::bigint`,
      transactionCount: sql<number>`coalesce(sum(${dailyRevenue.transactionCount}), 0)::int`,
    }).from(dailyRevenue)
      .where(and(...clauses))
      .groupBy(dailyRevenue.businessDate, dailyRevenue.canonicalType)
      .orderBy(dailyRevenue.businessDate, dailyRevenue.canonicalType);
  }

  return db.select({
    businessDate: dailyRevenue.businessDate,
    netAmountMills: sql<bigint>`coalesce(sum(${dailyRevenue.creatorNetAmountMills}), 0)::bigint`,
    transactionCount: sql<number>`coalesce(sum(${dailyRevenue.transactionCount}), 0)::int`,
  }).from(dailyRevenue)
    .where(and(...clauses))
    .groupBy(dailyRevenue.businessDate)
    .orderBy(dailyRevenue.businessDate);
}

/**
 * A reversal row beside a sale (`<sale>:reversal`, `<sale>:chargeback`, written by `recordReversal`): the same
 * predicate the reversal lane reads (`fansly-refunds.ts`, `payment-reversals.ts`). Sales are the rest.
 */
const REVERSAL_ROW = sql`${transactions.transactionId} ~ ':(reversal|chargeback)$'`;

/**
 * A scope's money by type over exact instants, read from the transactions — for
 * a window whose days are not Hub's business days (Fansly's UTC days, set beside
 * Fansly's statistics), which the Moscow-dated rollup cannot answer. Each type
 * says how much of it is reversal rows, so sales can be set beside Fansly's own.
 */
export async function getRevenueBreakdownForExactPeriod(
  db: Database,
  input: { pageIds?: number[]; period: PeriodBounds },
) {
  const clauses = buildTransactionScopeClauses({
    ...(input.pageIds === undefined ? {} : { pageIds: input.pageIds }),
    period: input.period,
    excludeExcludedTypes: true,
  });

  if (!clauses) {
    return [];
  }

  const rows = await db.select({
    canonicalType: transactions.canonicalType,
    netAmountMills: sql<bigint>`coalesce(sum(${transactions.creatorNetAmountMills}), 0)::bigint`,
    reversalNetMills: sql<bigint>`coalesce(sum(${transactions.creatorNetAmountMills}) filter (where ${REVERSAL_ROW}), 0)::bigint`,
    reversalCount: sql<number>`(count(*) filter (where ${REVERSAL_ROW}))::int`,
  }).from(transactions)
    .where(and(...clauses))
    .groupBy(transactions.canonicalType)
    .orderBy(transactions.canonicalType);

  return rows.map((row) => ({
    ...row,
    bucket: getTransactionClassification(row.canonicalType).bucket,
  }));
}

/** The same exact window's money per UTC day (and type), as `listRevenueDailyForPages` answers. */
export async function listRevenueUtcDailyForExactPeriod(
  db: Database,
  input: { pageIds?: number[]; period: PeriodBounds; groupByType?: boolean },
) {
  const clauses = buildTransactionScopeClauses({
    ...(input.pageIds === undefined ? {} : { pageIds: input.pageIds }),
    period: input.period,
    excludeExcludedTypes: true,
  });

  if (!clauses) {
    return [];
  }

  const day = sql<string>`(timezone('UTC', ${transactions.occurredAt})::date)::text`;
  const netAmountMills = sql<bigint>`coalesce(sum(${transactions.creatorNetAmountMills}), 0)::bigint`;
  const transactionCount = sql<number>`count(*)::int`;

  if (input.groupByType) {
    return db.select({
      businessDate: day,
      canonicalType: transactions.canonicalType,
      netAmountMills,
      transactionCount,
    }).from(transactions)
      .where(and(...clauses))
      .groupBy(day, transactions.canonicalType)
      .orderBy(day, transactions.canonicalType);
  }

  return db.select({
    businessDate: day,
    netAmountMills,
    transactionCount,
    reversalNetMills: sql<bigint>`coalesce(sum(${transactions.creatorNetAmountMills}) filter (where ${REVERSAL_ROW}), 0)::bigint`,
  }).from(transactions)
    .where(and(...clauses))
    .groupBy(day)
    .orderBy(day);
}

export async function listTransactionsForScope(
  db: Database,
  input: {
    pageIds?: number[];
    pageLabel?: string;
    period?: PeriodBounds;
    reportableOnly?: boolean;
    canonicalType?: string;
    transactionState?: string;
    sortBy?: "occurredAt" | "grossAmountMills" | "netAmountMills";
    sortDir?: "asc" | "desc";
    limit: number;
    offset: number;
  },
) {
  const clauses = buildTransactionScopeClauses({
    ...(input.pageIds === undefined ? {} : { pageIds: input.pageIds }),
    ...(input.canonicalType === undefined ? {} : { canonicalType: input.canonicalType }),
    ...(input.transactionState === undefined ? {} : { transactionState: input.transactionState }),
    excludeExcludedTypes: input.reportableOnly ?? false,
    ...(input.period === undefined ? {} : { period: input.period }),
  });

  if (!clauses) {
    return { total: 0, netAmountMills: 0n, readAt: new Date(), items: [] };
  }

  if (input.pageLabel) {
    clauses.push(eq(pages.label, input.pageLabel));
  }

  const sortColumn = input.sortBy === "grossAmountMills"
    ? transactions.grossAmountMills
    : input.sortBy === "netAmountMills"
      ? transactions.creatorNetAmountMills
      : transactions.occurredAt;
  const sortFn = input.sortDir === "asc" ? asc : desc;

  return db.transaction(async (tx) => {
    const [countRow] = await tx.select({
      total: sql<number>`count(*)::int`,
      netAmountMills: sql<bigint>`coalesce(sum(${transactions.creatorNetAmountMills}), 0)::bigint`,
      readAt: sql<Date>`transaction_timestamp()`,
    }).from(transactions)
      .innerJoin(pages, eq(pages.id, transactions.platformAccountId))
      .where(and(...clauses));

    const items = await tx.select({
      transactionId: transactions.transactionId,
      rawType: transactions.rawType,
      canonicalType: transactions.canonicalType,
      transactionState: settledTransactionState(),
      amountMills: transactions.grossAmountMills,
      destinationAmountMills: transactions.sourceDestinationAmountMills,
      netAmountMills: transactions.creatorNetAmountMills,
      walletId: transactions.walletId,
      correlationId: transactions.correlationId,
      correlationAccountId: transactions.correlationAccountId,
      occurredAt: transactions.occurredAt,
      sourceUpdatedAt: transactions.sourceUpdatedAt,
      fanPlatformUserId: sql<string | null>`case when ${fans.deletedDetectedAt} is null then ${fans.platformUserId} else null end`,
      fanUsername: sql<string | null>`case when ${fans.deletedDetectedAt} is null then ${fans.username} else null end`,
      fanDisplayName: sql<string | null>`case when ${fans.deletedDetectedAt} is null then ${fans.displayName} else null end`,
      pageLabel: pages.label,
      platform: pages.platform,
    }).from(transactions)
      .innerJoin(pages, eq(pages.id, transactions.platformAccountId))
      .leftJoin(fans, eq(fans.id, transactions.fanId))
      .where(and(...clauses))
      .orderBy(sortFn(sortColumn), desc(transactions.id))
      .limit(input.limit)
      .offset(input.offset);

    return {
      total: countRow?.total ?? 0,
      netAmountMills: millsFromInteger(countRow?.netAmountMills ?? 0),
      readAt: new Date(countRow!.readAt),
      items,
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function listFanTransactionsOnPage(
  db: Database,
  input: {
    pageId: number;
    fanId: number;
    limit: number;
    offset: number;
  },
) {
  const clauses = and(
    eq(transactions.isActive, true),
    eq(transactions.platformAccountId, input.pageId),
    eq(transactions.fanId, input.fanId),
  );

  const [countRow] = await db.select({
    total: sql<number>`count(*)::int`,
  }).from(transactions).where(clauses);

  const items = await db.select({
    transactionId: transactions.transactionId,
    rawType: transactions.rawType,
    canonicalType: transactions.canonicalType,
    transactionState: settledTransactionState(),
    amountMills: transactions.grossAmountMills,
    destinationAmountMills: transactions.sourceDestinationAmountMills,
    netAmountMills: transactions.creatorNetAmountMills,
    occurredAt: transactions.occurredAt,
    sourceUpdatedAt: transactions.sourceUpdatedAt,
  }).from(transactions)
    .where(clauses)
    .orderBy(desc(transactions.occurredAt), desc(transactions.id))
    .limit(input.limit)
    .offset(input.offset);

  return {
    total: countRow?.total ?? 0,
    items,
  };
}

export async function listFanTransactionsCrossPage(
  db: Database,
  input: {
    fanId: number;
    pageIds: number[];
    limit: number;
    offset: number;
  },
) {
  if (input.pageIds.length === 0) {
    return {
      total: 0,
      items: [],
    };
  }

  const clauses = [eq(transactions.isActive, true), eq(transactions.fanId, input.fanId)];
  clauses.push(inArray(transactions.platformAccountId, input.pageIds));

  const [countRow] = await db.select({
    total: sql<number>`count(*)::int`,
  }).from(transactions)
    .innerJoin(pages, eq(pages.id, transactions.platformAccountId))
    .where(and(...clauses));

  const items = await db.select({
    transactionId: transactions.transactionId,
    rawType: transactions.rawType,
    canonicalType: transactions.canonicalType,
    transactionState: settledTransactionState(),
    amountMills: transactions.grossAmountMills,
    destinationAmountMills: transactions.sourceDestinationAmountMills,
    netAmountMills: transactions.creatorNetAmountMills,
    occurredAt: transactions.occurredAt,
    sourceUpdatedAt: transactions.sourceUpdatedAt,
    pageLabel: pages.label,
    platform: pages.platform,
  }).from(transactions)
    .innerJoin(pages, eq(pages.id, transactions.platformAccountId))
    .where(and(...clauses))
    .orderBy(desc(transactions.occurredAt), desc(transactions.id))
    .limit(input.limit)
    .offset(input.offset);

  return {
    total: countRow?.total ?? 0,
    items,
  };
}

export async function getPlatformTotalSpendForFan(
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
      return 0n;
    }
    clauses.push(inArray(spenderLifetimePage.platformAccountId, input.pageIds));
  }

  const [row] = await db.select({
    total: sql<bigint>`coalesce(sum(${spenderLifetimePage.creatorNetAmountMills}), 0)::bigint`,
  }).from(spenderLifetimePage)
    .innerJoin(pages, eq(pages.id, spenderLifetimePage.platformAccountId))
    .where(and(...clauses));

  return row?.total ?? 0n;
}
