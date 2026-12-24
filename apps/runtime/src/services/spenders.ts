import type { z } from "zod";
import type {
  FansSearchQuery,
  FansSearchResponse,
  PageSpenderAutoListDetailResponse,
  pageSpenderAutoListQuerySchema,
  PageSpenderAutoListsResponse,
  SpenderBatchBody,
  SpenderBatchResponse,
  SpenderDetailQuery,
  SpenderDetailResponse,
  SpenderListQuery,
  SpenderListResponse,
  SpenderSeriesQuery,
  SpenderSeriesResponse,
} from "@agency_hub_core/contracts";
import {
  fanAccountState,
  findPageSummaryByLabel,
  findVisibleFanByIdentity,
  findVisibleFansByPlatformUserIds,
  countPageFansByLifetimeGrossBuckets,
  countPageFansByWindowGrossBuckets,
  countPagePayers,
  getEarliestSpenderBusinessDateForFan,
  getScopedLifetimeTotalsForFan,
  getSpenderDailySeriesRows,
  getSpenderLifetimeMetrics,
  getSpenderMoneyAsOf,
  getSpenderRevenueDiagnosticsForScope,
  getSpenderTypeBreakdown,
  getSpenderTypeBreakdownBatch,
  getSpenderWindowMetrics,
  getVisibleFanPageMemberships,
  listPageFansByLifetimeGrossBucket,
  listPageFansByWindowGrossBucket,
  listRankedSpenders,
  listRevenueScopePages,
  searchFansInScope,
  type RankedSpenderRow,
  type SpenderSortBy,
  type SpenderWindowMetricRow,
} from "@agency_hub_core/db";
import {
  classifyRetention,
  millsToNumber,
  nextBusinessDate,
  parseBusinessDate,
  previousBusinessDate,
  resolveAutoSpenderSeriesGranularity,
  resolveBusinessTimeZone,
  resolveSpenderBusinessDateRangeForPlatform,
  resolveSpenderComparisonPeriodBoundsForPlatform,
  SPENDER_AUTO_LIST_BUCKETS,
  toBusinessDate,
  type Platform,
  type SpenderPeriod,
} from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import {
  canAccessPage,
  requireHumanPrincipal,
  type AuthPrincipal,
} from "./auth.ts";
import { chargebackRiskScopeOf, getPersonChargebackRisk } from "./chargeback-risk.ts";
import { BadRequestError, ForbiddenError, NotFoundError } from "./errors.ts";
import { pageScopeFor, platformRollupScopeFor } from "./page-scope.ts";

// Keep the service's subsets aligned with the validated request contracts.
type ScopeFields = Pick<SpenderListQuery, "scope" | "pageLabel" | "modelSlug" | "platform">;
type PeriodFields = Pick<SpenderBatchBody, "period" | "from" | "to">;

type ResolvedScope = {
  platform: Platform;
  pageIds: number[];
  visiblePlatformPageIds: number[];
  responseScope: SpenderListResponse["scope"];
};

type WindowMetricLike = {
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
};

type LifetimeMetricLike = {
  grossAmountMills: bigint;
  creatorNetAmountMills: bigint;
};

type SerializedWindowMetrics = NonNullable<SpenderListResponse["items"][number]["metrics"]["window"]>;
type SerializedSpenderConversation = SpenderListResponse["items"][number]["conversation"];
type SerializedSpenderLastTransaction = SpenderListResponse["items"][number]["lastTransaction"];
type SerializedSpenderTypeBreakdown =
  SpenderDetailResponse["typeBreakdown"][number];

type FanLike = {
  platform: Platform;
  platformUserId: string;
  pageAlias?: string | null;
  username: string | null;
  displayName: string | null;
  createdAtExternal: Date | null;
};

function serializeTimestamp(value: Date | string | null | undefined) {
  if (!value) {
    return null;
  }

  return new Date(value).toISOString();
}

function serializeFan(input: FanLike) {
  return {
    platform: input.platform,
    platformUserId: input.platformUserId,
    pageAlias: input.pageAlias ?? null,
    username: input.username,
    displayName: input.displayName,
    createdAtExternal: serializeTimestamp(input.createdAtExternal),
  };
}

/**
 * The page's own "can't see this fan" mark (arena "vanished chat" R6): the
 * time of the page's latest account answer — a Fansly lookup, or the OnlyFans
 * account check (ofapi-fan-account-check.ts) — when that answer did not
 * return the fan (page_fans.account_probe_resolved = false). Only this page's
 * row is read, so the same fan shows normally on a page that sees him. A
 * returned account, no answer, or a multi-page list (the row carries no page
 * answer) gives null. It does not filter or move money: the shared deleted
 * mark (`fans.deleted_detected_at`) keeps its own handling in the queries.
 */
function serializeAccountLookupMiss(row: {
  accountProbeAt: Date | string | null;
  accountProbeResolved: boolean | null;
}): string | null {
  return row.accountProbeResolved === false ? serializeTimestamp(row.accountProbeAt) : null;
}

function serializeSpenderConversation(row: RankedSpenderRow): SerializedSpenderConversation {
  return {
    platformConversationId: row.conversationPlatformConversationId,
    unreadCount: row.conversationUnreadCount,
    lastMessageAt: serializeTimestamp(row.conversationLastMessageAt),
    lastFanMessageAt: serializeTimestamp(row.conversationLastFanMessageAt),
    lastModelMessageAt: serializeTimestamp(row.conversationLastModelMessageAt),
    lastMessagePreview: row.conversationLastMessagePreview,
    storedMessageCount: row.conversationStoredMessageCount,
    messageCoverageStatus: row.conversationMessageCoverageStatus,
    messageBackfillComplete: row.conversationMessageBackfillComplete,
  };
}

function serializeSpenderLastTransaction(row: RankedSpenderRow): SerializedSpenderLastTransaction {
  if (!row.lastTransactionOccurredAt || !row.lastTransactionCanonicalType || !row.lastTransactionState) {
    return null;
  }

  return {
    canonicalType: row.lastTransactionCanonicalType,
    transactionState: row.lastTransactionState,
    grossAmountMills: millsToNumber(row.lastTransactionGrossAmountMills ?? 0n),
    creatorNetAmountMills: millsToNumber(row.lastTransactionCreatorNetAmountMills ?? 0n),
    occurredAt: row.lastTransactionOccurredAt.toISOString(),
  };
}

function normalizePeriodInput(input: PeriodFields) {
  const period = input.period ?? "lifetime";

  // The route schemas already reject these combinations with a 400; this guard
  // keeps a schema regression (audit B5) or direct service misuse from reaching
  // the period resolver, which throws a plain Error and would surface as a 500.
  if (period === "custom") {
    if (!input.from || !input.to) {
      throw new BadRequestError("`from` and `to` are required when `period=custom`");
    }
    if (input.from > input.to) {
      throw new BadRequestError("`from` must be on or before `to`");
    }
  }

  return {
    period,
    custom: period === "custom" && input.from && input.to
      ? { from: input.from, to: input.to }
      : undefined,
  };
}

function zeroWindowMetrics(): SerializedWindowMetrics {
  return {
    grossAmountMills: 0,
    creatorNetAmountMills: 0,
    postedGrossAmountMills: 0,
    pendingGrossAmountMills: 0,
    unknownGrossAmountMills: 0,
    postedCreatorNetAmountMills: 0,
    pendingCreatorNetAmountMills: 0,
    unknownCreatorNetAmountMills: 0,
    transactionCount: 0,
    lastTransactionAt: null,
  };
}

function serializeWindowMetrics(
  metrics?: WindowMetricLike | null,
): SerializedWindowMetrics {
  if (!metrics) {
    return zeroWindowMetrics();
  }

  return {
    grossAmountMills: millsToNumber(metrics.grossAmountMills),
    creatorNetAmountMills: millsToNumber(metrics.creatorNetAmountMills),
    postedGrossAmountMills: millsToNumber(metrics.postedGrossAmountMills),
    pendingGrossAmountMills: millsToNumber(metrics.pendingGrossAmountMills),
    unknownGrossAmountMills: millsToNumber(metrics.unknownGrossAmountMills),
    postedCreatorNetAmountMills: millsToNumber(metrics.postedCreatorNetAmountMills),
    pendingCreatorNetAmountMills: millsToNumber(metrics.pendingCreatorNetAmountMills),
    unknownCreatorNetAmountMills: millsToNumber(metrics.unknownCreatorNetAmountMills),
    transactionCount: metrics.transactionCount,
    lastTransactionAt: serializeTimestamp(metrics.lastTransactionAt),
  };
}

function serializeLifetimeMetrics(
  scopeMetrics?: LifetimeMetricLike | null,
  platformMetrics?: LifetimeMetricLike | null,
): SpenderListResponse["items"][number]["metrics"]["lifetime"] {
  return {
    scopeGrossAmountMills: millsToNumber(scopeMetrics?.grossAmountMills ?? 0n),
    scopeCreatorNetAmountMills: millsToNumber(scopeMetrics?.creatorNetAmountMills ?? 0n),
    platformGrossAmountMills: millsToNumber(platformMetrics?.grossAmountMills ?? 0n),
    platformCreatorNetAmountMills: millsToNumber(platformMetrics?.creatorNetAmountMills ?? 0n),
  };
}

function serializeComparison(
  currentMetrics?: WindowMetricLike | null,
  previousMetrics?: WindowMetricLike | null,
): SpenderListResponse["items"][number]["metrics"]["comparison"] {
  if (!currentMetrics || !previousMetrics) {
    return null;
  }

  const deltaGrossAmountMills = currentMetrics.grossAmountMills - previousMetrics.grossAmountMills;
  const deltaCreatorNetAmountMills =
    currentMetrics.creatorNetAmountMills - previousMetrics.creatorNetAmountMills;

  return {
    previousGrossAmountMills: millsToNumber(previousMetrics.grossAmountMills),
    previousCreatorNetAmountMills: millsToNumber(previousMetrics.creatorNetAmountMills),
    deltaGrossAmountMills: millsToNumber(deltaGrossAmountMills),
    deltaCreatorNetAmountMills: millsToNumber(deltaCreatorNetAmountMills),
    deltaPct: previousMetrics.grossAmountMills === 0n
      ? null
      : (Number(deltaGrossAmountMills) / Number(previousMetrics.grossAmountMills < 0n ? -previousMetrics.grossAmountMills : previousMetrics.grossAmountMills)) * 100,
  };
}

function serializeTypeBreakdownItem(input: {
  canonicalType: SerializedSpenderTypeBreakdown["canonicalType"];
  grossAmountMills: bigint;
  creatorNetAmountMills: bigint;
  transactionCount: number;
}): SerializedSpenderTypeBreakdown {
  return {
    canonicalType: input.canonicalType,
    grossAmountMills: millsToNumber(input.grossAmountMills),
    creatorNetAmountMills: millsToNumber(input.creatorNetAmountMills),
    transactionCount: input.transactionCount,
  };
}

function toPeriodMetadata(
  platform: Platform,
  period: SpenderPeriod,
  custom: { from: string; to: string } | undefined,
  asOf: Date | null,
) {
  const resolved = resolveSpenderBusinessDateRangeForPlatform(
    platform,
    period,
    new Date(),
    custom,
  );

  return {
    timeZone: resolved.timeZone,
    fromBusinessDate: resolved.fromBusinessDate,
    toBusinessDateInclusive: resolved.toBusinessDateInclusive,
    asOf: serializeTimestamp(asOf),
  };
}

type BusinessDateRange = { fromBusinessDate: string; toBusinessDateExclusive: string };

/** The days a period covers; null: the lifetime. */
function businessDateRangeOf(
  platform: Platform,
  period: SpenderPeriod,
  custom: { from: string; to: string } | undefined,
  now: Date,
): BusinessDateRange | null {
  const { fromBusinessDate, toBusinessDateInclusive } = resolveSpenderBusinessDateRangeForPlatform(platform, period, now, custom);
  return fromBusinessDate && toBusinessDateInclusive
    ? { fromBusinessDate, toBusinessDateExclusive: nextBusinessDate(toBusinessDateInclusive) }
    : null;
}

function resolveComparisonRange(
  platform: Platform,
  period: SpenderPeriod,
  custom: { from: string; to: string } | undefined,
) {
  const timeZone = resolveBusinessTimeZone(platform);
  const bounds = resolveSpenderComparisonPeriodBoundsForPlatform(
    platform,
    period,
    new Date(),
    custom,
  );

  if (!bounds?.from || !bounds.to) {
    return null;
  }

  return {
    fromBusinessDate: toBusinessDate(bounds.from, timeZone),
    toBusinessDateExclusive: toBusinessDate(bounds.to, timeZone),
  };
}

async function resolveSpenderScope(
  app: AppContext,
  principal: AuthPrincipal,
  input: ScopeFields,
) {
  // Money reads are a human surface: every scope rule below is written in terms
  // of cookie-session-vs-bearer, a distinction an agent key does not have. It is
  // refused here rather than silently sorted into the bearer branch.
  requireHumanPrincipal(principal);
  const scopedPageIds = pageScopeFor(principal);

  // Bearer principals never get cross-page aggregates. This used to test
  // `authMethod === "api_key"`, which let a DEVICE TOKEN through: device tokens
  // authenticate any session-capable role including owner (`auth.ts:1467-1496`),
  // and `pageScopeFor` hands an owner principal `undefined` — unrestricted scope
  // (`api/request-auth.ts:35-37`). An owner-role device token was therefore an
  // unbounded cross-page reader on every v2 spender route.
  //
  // The intent was always "cookie sessions only", so test for that directly
  // instead of enumerating bearer kinds: any future bearer kind inherits the
  // restriction by construction rather than needing this line remembered.
  if (principal.authMethod !== "session" && input.scope !== "page") {
    throw new ForbiddenError("Bearer spender routes require page scope");
  }

  if (input.scope === "page") {
    const page = await findPageSummaryByLabel(app.db, input.pageLabel!);
    if (!page) {
      throw new NotFoundError(`Page "${input.pageLabel}" not found`);
    }
    if (!canAccessPage(principal, page.id)) {
      throw new ForbiddenError("Page access denied");
    }

    const platformPageIds = platformRollupScopeFor(principal, [page.id]);
    const visiblePlatformPages = await listRevenueScopePages(app.db, {
      platform: page.platform,
      // A bearer principal gets platform rollups over the requested page only;
      // a cookie session keeps the full visible-platform view.
      ...(platformPageIds === undefined ? {} : { pageIds: platformPageIds }),
    });

    return {
      platform: page.platform,
      pageIds: [page.id],
      visiblePlatformPageIds: visiblePlatformPages.map((row) => row.id),
      responseScope: {
        kind: "page" as const,
        platform: page.platform,
        pageCount: 1,
        page: {
          id: page.id,
          label: page.label,
          platform: page.platform,
          modelSlug: page.modelSlug,
          modelName: page.modelName,
        },
        model: null,
      },
    } satisfies ResolvedScope;
  }

  if (input.scope === "model") {
    const platform = input.platform!;
    const pages = await listRevenueScopePages(app.db, {
      platform,
      ...(scopedPageIds === undefined ? {} : { pageIds: scopedPageIds }),
      ...(input.modelSlug === undefined ? {} : { modelSlug: input.modelSlug }),
    });

    if (pages.length === 0) {
      throw new NotFoundError(
        `Model "${input.modelSlug}" has no visible ${platform} pages`,
      );
    }

    const visiblePlatformPages = await listRevenueScopePages(app.db, {
      platform,
      ...(scopedPageIds === undefined ? {} : { pageIds: scopedPageIds }),
    });

    return {
      platform,
      pageIds: pages.map((row) => row.id),
      visiblePlatformPageIds: visiblePlatformPages.map((row) => row.id),
      responseScope: {
        kind: "model" as const,
        platform,
        pageCount: pages.length,
        page: null,
        model: {
          slug: pages[0]!.modelSlug,
          name: pages[0]!.modelName,
        },
      },
    } satisfies ResolvedScope;
  }

  const platform = input.platform!;
  const visiblePlatformPages = await listRevenueScopePages(app.db, {
    platform,
    ...(scopedPageIds === undefined ? {} : { pageIds: scopedPageIds }),
  });

  return {
    platform,
    pageIds: visiblePlatformPages.map((row) => row.id),
    visiblePlatformPageIds: visiblePlatformPages.map((row) => row.id),
    responseScope: {
      kind: "agency" as const,
      platform,
      pageCount: visiblePlatformPages.length,
      page: null,
      model: null,
    },
  } satisfies ResolvedScope;
}

/**
 * The stamp every Spenders read reports as `asOf`: money data complete as of
 * (getSpenderMoneyAsOf). OFAPI webhooks feed an OnlyFans page's transaction
 * truth, so they vouch for it.
 */
function resolveMoneyAsOf(app: AppContext, input: { pageIds: number[]; platform: Platform }) {
  return getSpenderMoneyAsOf(app.db, {
    pageIds: input.pageIds,
    platform: input.platform,
    ofapiWebhookMoney: true,
  });
}

async function resolveAsOf(app: AppContext, scope: ResolvedScope) {
  return resolveMoneyAsOf(app, {
    pageIds: scope.pageIds,
    platform: scope.platform,
  });
}

function getSpenderAutoListBucket(bucketKey: string) {
  return SPENDER_AUTO_LIST_BUCKETS.find((bucket) => bucket.key === bucketKey) ?? null;
}

function serializeSpenderAutoListBucket(
  bucket: typeof SPENDER_AUTO_LIST_BUCKETS[number],
  entryCount: number,
) {
  return {
    key: bucket.key,
    label: bucket.label,
    minAmountMills: millsToNumber(bucket.minAmountMills),
    maxAmountMillsExclusive: bucket.maxAmountMillsExclusive === null
      ? null
      : millsToNumber(bucket.maxAmountMillsExclusive),
    entryCount,
  };
}

export async function getPageSpenderAutoLists(
  app: AppContext,
  pageLabel: string,
  query: PeriodFields = {},
): Promise<PageSpenderAutoListsResponse> {
  const page = await findPageSummaryByLabel(app.db, pageLabel);
  if (!page) {
    throw new NotFoundError(`Page "${pageLabel}" not found`);
  }

  const { period, custom } = normalizePeriodInput(query);
  const isLifetime = period === "lifetime";
  const { fromBusinessDate, toBusinessDateInclusive } = resolveSpenderBusinessDateRangeForPlatform(
    page.platform,
    period,
    new Date(),
    custom,
  );
  const [counts, asOf] = await Promise.all([
    isLifetime
      ? countPageFansByLifetimeGrossBuckets(app.db, {
        pageId: page.id,
        buckets: SPENDER_AUTO_LIST_BUCKETS,
      })
      : countPageFansByWindowGrossBuckets(app.db, {
        pageId: page.id,
        fromBusinessDate: fromBusinessDate!,
        toBusinessDateExclusive: nextBusinessDate(toBusinessDateInclusive!),
        buckets: SPENDER_AUTO_LIST_BUCKETS,
      }),
    resolveMoneyAsOf(app, {
      pageIds: [page.id],
      platform: page.platform,
    }),
  ]);
  const periodMeta = toPeriodMetadata(page.platform, period, custom, asOf);
  const countsByKey = new Map(counts.map((row) => [row.key, row.entryCount]));
  const lists = SPENDER_AUTO_LIST_BUCKETS.map((bucket) =>
    serializeSpenderAutoListBucket(bucket, countsByKey.get(bucket.key) ?? 0)
  );

  return {
    page: {
      id: page.id,
      label: page.label,
      platform: page.platform,
      modelSlug: page.modelSlug,
      modelName: page.modelName,
    },
    currency: "USD",
    metric: isLifetime ? "lifetimeGrossAmountMills" : "grossAmountMills",
    period: periodMeta,
    asOf: serializeTimestamp(asOf),
    totalEntries: lists.reduce((total, item) => total + item.entryCount, 0),
    lists,
  };
}

export async function getPageSpenderAutoListDetail(
  app: AppContext,
  pageLabel: string,
  bucketKey: string,
  query: z.infer<typeof pageSpenderAutoListQuerySchema>,
): Promise<PageSpenderAutoListDetailResponse> {
  const page = await findPageSummaryByLabel(app.db, pageLabel);
  if (!page) {
    throw new NotFoundError(`Page "${pageLabel}" not found`);
  }

  const bucket = getSpenderAutoListBucket(bucketKey);
  if (!bucket) {
    throw new NotFoundError(`Spender auto-list "${bucketKey}" not found`);
  }

  const { period, custom } = normalizePeriodInput(query);
  const isLifetime = period === "lifetime";
  const { fromBusinessDate, toBusinessDateInclusive } = resolveSpenderBusinessDateRangeForPlatform(
    page.platform,
    period,
    new Date(),
    custom,
  );
  const [result, asOf] = await Promise.all([
    isLifetime
      ? listPageFansByLifetimeGrossBucket(app.db, {
        pageId: page.id,
        platform: page.platform,
        minAmountMills: bucket.minAmountMills,
        maxAmountMillsExclusive: bucket.maxAmountMillsExclusive,
        ...(query.query === undefined ? {} : { query: query.query }),
        ...(query.excludeNonFollowers === undefined ? {} : { excludeNonFollowers: query.excludeNonFollowers }),
        limit: query.limit,
        offset: query.offset,
      })
      : listPageFansByWindowGrossBucket(app.db, {
        pageId: page.id,
        platform: page.platform,
        fromBusinessDate: fromBusinessDate!,
        toBusinessDateExclusive: nextBusinessDate(toBusinessDateInclusive!),
        minAmountMills: bucket.minAmountMills,
        maxAmountMillsExclusive: bucket.maxAmountMillsExclusive,
        ...(query.query === undefined ? {} : { query: query.query }),
        ...(query.excludeNonFollowers === undefined ? {} : { excludeNonFollowers: query.excludeNonFollowers }),
        limit: query.limit,
        offset: query.offset,
      }),
    resolveMoneyAsOf(app, {
      pageIds: [page.id],
      platform: page.platform,
    }),
  ]);

  return {
    page: {
      id: page.id,
      label: page.label,
      platform: page.platform,
      modelSlug: page.modelSlug,
      modelName: page.modelName,
    },
    currency: "USD",
    metric: isLifetime ? "lifetimeGrossAmountMills" : "grossAmountMills",
    period: toPeriodMetadata(page.platform, period, custom, asOf),
    bucket: serializeSpenderAutoListBucket(bucket, result.total),
    items: result.items.map((item) => ({
      fan: serializeFan(item),
      isFollower: item.isFollower,
      isSubscriber: item.isSubscriber,
      subscriptionStatus: item.subscriptionStatus,
      subscriptionExpiresAt: serializeTimestamp(item.subscriptionExpiresAt),
      lastSubscriptionEndedAt: serializeTimestamp(item.lastSubscriptionEndedAt),
      grossAmountMills: millsToNumber(item.grossAmountMills),
      creatorNetAmountMills: millsToNumber(item.creatorNetAmountMills),
      lifetimeGrossAmountMills: millsToNumber(item.lifetimeGrossAmountMills),
      lifetimeCreatorNetAmountMills: millsToNumber(item.lifetimeCreatorNetAmountMills),
      lastTransactionAt: serializeTimestamp(item.lastTransactionAt),
      accountLookupMissAt: serializeAccountLookupMiss(item),
      // The page's account state (`fanAccountState`, 0374), from the same row: null on a multi-page list.
      accountState: fanAccountState(item),
    })),
    limit: query.limit,
    offset: query.offset,
    total: result.total,
  };
}

function normalizeSortBy(
  period: SpenderPeriod,
  sortBy: SpenderSortBy | undefined,
  sortDir: "asc" | "desc" | undefined,
) {
  return {
    sortBy: sortBy ?? (period === "lifetime" ? "lifetimeGrossAmountMills" : "grossAmountMills"),
    sortDir: sortDir ?? "desc",
  } as const;
}

function bucketStartForWeek(value: string) {
  const date = new Date(Date.UTC(
    parseBusinessDate(value).year,
    parseBusinessDate(value).month - 1,
    parseBusinessDate(value).day,
  ));
  const day = date.getUTCDay();
  const distanceFromMonday = (day + 6) % 7;
  date.setUTCDate(date.getUTCDate() - distanceFromMonday);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

function bucketEndForWeek(value: string) {
  let current = bucketStartForWeek(value);
  for (let index = 0; index < 6; index += 1) {
    current = nextBusinessDate(current);
  }
  return current;
}

function bucketStartForMonth(value: string) {
  const { year, month } = parseBusinessDate(value);
  return `${year}-${String(month).padStart(2, "0")}-01`;
}

function bucketEndForMonth(value: string) {
  const { year, month } = parseBusinessDate(value);
  const nextMonth = month === 12
    ? { year: year + 1, month: 1 }
    : { year, month: month + 1 };
  return previousBusinessDate(`${nextMonth.year}-${String(nextMonth.month).padStart(2, "0")}-01`);
}

function maxBusinessDate(left: string, right: string) {
  return left > right ? left : right;
}

function minBusinessDate(left: string, right: string) {
  return left < right ? left : right;
}

function buildSeriesBuckets(
  fromBusinessDate: string,
  toBusinessDateInclusive: string,
  granularity: "day" | "week" | "month",
) {
  const buckets: Array<{ fromBusinessDate: string; toBusinessDateInclusive: string }> = [];
  let cursor = fromBusinessDate;

  while (cursor <= toBusinessDateInclusive) {
    if (granularity === "day") {
      buckets.push({
        fromBusinessDate: cursor,
        toBusinessDateInclusive: cursor,
      });
      cursor = nextBusinessDate(cursor);
      continue;
    }

    if (granularity === "week") {
      const start = maxBusinessDate(bucketStartForWeek(cursor), fromBusinessDate);
      const end = minBusinessDate(bucketEndForWeek(cursor), toBusinessDateInclusive);
      buckets.push({
        fromBusinessDate: start,
        toBusinessDateInclusive: end,
      });
      cursor = nextBusinessDate(end);
      continue;
    }

    const start = maxBusinessDate(bucketStartForMonth(cursor), fromBusinessDate);
    const end = minBusinessDate(bucketEndForMonth(cursor), toBusinessDateInclusive);
    buckets.push({
      fromBusinessDate: start,
      toBusinessDateInclusive: end,
    });
    cursor = nextBusinessDate(end);
  }

  return buckets;
}

function aggregateSeriesBucket(
  rowsByBusinessDate: Map<string, WindowMetricLike>,
  bucket: { fromBusinessDate: string; toBusinessDateInclusive: string },
) {
  let cursor = bucket.fromBusinessDate;
  let grossAmountMills = 0n;
  let creatorNetAmountMills = 0n;
  let postedGrossAmountMills = 0n;
  let pendingGrossAmountMills = 0n;
  let unknownGrossAmountMills = 0n;
  let postedCreatorNetAmountMills = 0n;
  let pendingCreatorNetAmountMills = 0n;
  let unknownCreatorNetAmountMills = 0n;
  let transactionCount = 0;
  let lastTransactionAt: Date | null = null;

  while (cursor <= bucket.toBusinessDateInclusive) {
    const row = rowsByBusinessDate.get(cursor);
    if (row) {
      grossAmountMills += row.grossAmountMills;
      creatorNetAmountMills += row.creatorNetAmountMills;
      postedGrossAmountMills += row.postedGrossAmountMills;
      pendingGrossAmountMills += row.pendingGrossAmountMills;
      unknownGrossAmountMills += row.unknownGrossAmountMills;
      postedCreatorNetAmountMills += row.postedCreatorNetAmountMills;
      pendingCreatorNetAmountMills += row.pendingCreatorNetAmountMills;
      unknownCreatorNetAmountMills += row.unknownCreatorNetAmountMills;
      transactionCount += row.transactionCount;

      if (!lastTransactionAt || (row.lastTransactionAt && row.lastTransactionAt > lastTransactionAt)) {
        lastTransactionAt = row.lastTransactionAt;
      }
    }

    cursor = nextBusinessDate(cursor);
  }

  return {
    metrics: serializeWindowMetrics({
      grossAmountMills,
      creatorNetAmountMills,
      postedGrossAmountMills,
      pendingGrossAmountMills,
      unknownGrossAmountMills,
      postedCreatorNetAmountMills,
      pendingCreatorNetAmountMills,
      unknownCreatorNetAmountMills,
      transactionCount,
      lastTransactionAt,
    }),
  };
}

/**
 * What the list and the batch say beside a fan's sums: his money by type over `range` (null: the lifetime), and his
 * subscription to the page. A scope wider than one page has no one subscription: there, his pages instead.
 */
async function readSpenderExtras(app: AppContext, input: { pageIds: number[]; fanIds: number[]; range: BusinessDateRange | null }) {
  const [breakdownRows, memberships] = await Promise.all([
    getSpenderTypeBreakdownBatch(app.db, { fanIds: input.fanIds, pageIds: input.pageIds, ...input.range }),
    getVisibleFanPageMemberships(app.db, { fanIds: input.fanIds, pageIds: input.pageIds }),
  ]);
  const typeBreakdownByFanId = new Map<number, SerializedSpenderTypeBreakdown[]>();
  for (const row of breakdownRows) {
    const existing = typeBreakdownByFanId.get(row.fanId) ?? [];
    existing.push(serializeTypeBreakdownItem(row));
    typeBreakdownByFanId.set(row.fanId, existing);
  }

  const wide = input.pageIds.length > 1;
  const subscriptionByFanId = new Map<number, NonNullable<SpenderBatchResponse["items"][number]["subscription"]>>();
  const pagesByFanId = new Map<number, Array<{ pageLabel: string; creatorNetAmountMills: number }>>();
  for (const m of memberships) {
    if (wide) {
      const pages = pagesByFanId.get(m.fanId) ?? [];
      pages.push({ pageLabel: m.pageLabel, creatorNetAmountMills: millsToNumber(m.creatorNetAmountMills) });
      pagesByFanId.set(m.fanId, pages);
    } else {
      subscriptionByFanId.set(m.fanId, {
        status: m.subscriptionStatus,
        expiresAt: serializeTimestamp(m.subscriptionExpiresAt),
        autoRenew: m.autoRenew,
        autoRenewOffDetectedAt: serializeTimestamp(m.autoRenewOffDetectedAt),
      });
    }
  }
  for (const pages of pagesByFanId.values()) pages.sort((a, b) => b.creatorNetAmountMills - a.creatorNetAmountMills);

  return (fanId: number) => ({
    typeBreakdown: typeBreakdownByFanId.get(fanId) ?? [],
    subscription: subscriptionByFanId.get(fanId) ?? null,
    ...(wide ? { pages: pagesByFanId.get(fanId) ?? [] } : {}),
  });
}

export async function getSpenderList(
  app: AppContext,
  principal: AuthPrincipal,
  query: SpenderListQuery,
): Promise<SpenderListResponse> {
  const scope = await resolveSpenderScope(app, principal, query);
  const { period, custom } = normalizePeriodInput(query);
  const { sortBy, sortDir } = normalizeSortBy(period, query.sortBy, query.sortDir);
  const now = new Date();
  const range = businessDateRangeOf(scope.platform, period, custom, now);
  // Who waits for an answer and whom the page does not see are picked from every payer of the page, not from those who
  // paid in the period: it then says only whose sums stand beside them.
  const ofEveryPayer = query.awaitingReply === true || query.accountLookupMissed === true;
  const [asOf, ranked, diagnostics, payerTotal] = await Promise.all([
    resolveAsOf(app, scope),
    listRankedSpenders(app.db, {
      platform: scope.platform,
      pageIds: scope.pageIds,
      period: period === "lifetime" || ofEveryPayer ? "lifetime" : "window",
      ...range,
      ...(query.query === undefined ? {} : { query: query.query }),
      sortBy,
      sortDir,
      limit: query.limit,
      offset: query.offset,
      retentionStatus: query.retentionStatus ?? "all",
      awaitingReply: query.awaitingReply === true,
      accountLookupMissed: query.accountLookupMissed === true,
      now,
    }),
    getSpenderRevenueDiagnosticsForScope(app.db, {
      pageIds: scope.pageIds,
      fromBusinessDate: range?.fromBusinessDate ?? null,
      toBusinessDateExclusive: range?.toBusinessDateExclusive ?? null,
    }),
    ofEveryPayer ? countPagePayers(app.db, { platform: scope.platform, pageId: scope.pageIds[0]! }) : undefined,
  ]);

  const fanIds = ranked.items.map((item) => item.fanId);
  const comparisonRange = period === "lifetime"
    ? null
    : resolveComparisonRange(scope.platform, period, custom);
  const [windowRows, comparisonRows, platformLifetimeRows, extrasOf] = await Promise.all([
    ofEveryPayer && range ? getSpenderWindowMetrics(app.db, { pageIds: scope.pageIds, ...range, fanIds }) : [],
    comparisonRange ? getSpenderWindowMetrics(app.db, { pageIds: scope.pageIds, ...comparisonRange, fanIds }) : [],
    getSpenderLifetimeMetrics(app.db, { pageIds: scope.visiblePlatformPageIds, fanIds }),
    readSpenderExtras(app, { pageIds: scope.pageIds, fanIds, range }),
  ]);
  const windowByFanId = new Map(windowRows.map((row) => [row.fanId, row]));
  const comparisonByFanId = new Map(comparisonRows.map((row) => [row.fanId, row]));
  const platformLifetimeByFanId = new Map(platformLifetimeRows.map((row) => [row.fanId, row]));

  return {
    scope: scope.responseScope,
    period: toPeriodMetadata(scope.platform, period, custom, asOf),
    diagnostics: {
      totalGrossAmountMills: millsToNumber(diagnostics.totalGrossAmountMills),
      totalCreatorNetAmountMills: millsToNumber(diagnostics.totalCreatorNetAmountMills),
      attributedGrossAmountMills: millsToNumber(diagnostics.attributedGrossAmountMills),
      attributedCreatorNetAmountMills: millsToNumber(diagnostics.attributedCreatorNetAmountMills),
      unattributedGrossAmountMills: millsToNumber(diagnostics.unattributedGrossAmountMills),
      unattributedCreatorNetAmountMills: millsToNumber(diagnostics.unattributedCreatorNetAmountMills),
    },
    items: ranked.items.map((item) => {
      const window = ofEveryPayer ? windowByFanId.get(item.fanId) : item;
      return {
        fan: serializeFan(item),
        metrics: {
          window: period === "lifetime" ? null : serializeWindowMetrics(window),
          lifetime: serializeLifetimeMetrics(
            {
              grossAmountMills: item.lifetimeGrossAmountMills,
              creatorNetAmountMills: item.lifetimeCreatorNetAmountMills,
            },
            platformLifetimeByFanId.get(item.fanId) ?? null,
          ),
          comparison: period === "lifetime"
            ? null
            : serializeComparison(window, comparisonByFanId.get(item.fanId)),
        },
        lifetimeLastTransactionAt: serializeTimestamp(item.lifetimeLastTransactionAt),
        lastFanMessageAt: serializeTimestamp(item.conversationLastFanMessageAt),
        conversation: serializeSpenderConversation(item),
        lastTransaction: serializeSpenderLastTransaction(item),
        retentionStatus: classifyRetention({
          lifetimeLastTransactionAt: item.lifetimeLastTransactionAt,
          lifetimeCreatorNetAmountMills: millsToNumber(item.lifetimeCreatorNetAmountMills),
          now,
        }),
        accountLookupMissAt: serializeAccountLookupMiss(item),
        // The page's account state (`fanAccountState`, 0374), from the same row: null on a multi-page list.
        accountState: fanAccountState(item),
        ...extrasOf(item.fanId),
      };
    }),
    limit: query.limit,
    offset: query.offset,
    total: ranked.total,
    ...(payerTotal === undefined ? {} : { payerTotal }),
  };
}

export async function getSpenderDetail(
  app: AppContext,
  principal: AuthPrincipal,
  identity: {
    platform: Platform;
    platformUserId: string;
  },
  query: SpenderDetailQuery,
): Promise<SpenderDetailResponse> {
  const scope = await resolveSpenderScope(app, principal, query);
  if (scope.platform !== identity.platform) {
    throw new BadRequestError("Spender identity platform must match the requested scope platform");
  }

  const fan = await findVisibleFanByIdentity(app.db, {
    platform: identity.platform,
    platformUserId: identity.platformUserId,
    pageIds: scope.pageIds,
  });
  if (!fan) {
    throw new NotFoundError(
      `Fan "${identity.platform}:${identity.platformUserId}" not visible in the requested scope`,
    );
  }

  const { period, custom } = normalizePeriodInput(query);
  const asOf = await resolveAsOf(app, scope);
  const periodMeta = toPeriodMetadata(scope.platform, period, custom, asOf);
  const scopeLifetimeRow = (
    await getSpenderLifetimeMetrics(app.db, {
      pageIds: scope.pageIds,
      fanIds: [fan.fanId],
    })
  )[0] ?? null;
  const platformLifetimeRow = await getScopedLifetimeTotalsForFan(app.db, {
    fanId: fan.fanId,
    platform: scope.platform,
    pageIds: scope.visiblePlatformPageIds,
  });

  let windowMetrics: SpenderDetailResponse["metrics"]["window"] = null;
  let comparison: SpenderDetailResponse["metrics"]["comparison"] = null;
  let typeBreakdown: SpenderDetailResponse["typeBreakdown"];

  if (period !== "lifetime") {
    const currentRange = resolveSpenderBusinessDateRangeForPlatform(
      scope.platform,
      period,
      new Date(),
      custom,
    );
    const currentRow = (
      await getSpenderWindowMetrics(app.db, {
        pageIds: scope.pageIds,
        fromBusinessDate: currentRange.fromBusinessDate!,
        toBusinessDateExclusive: nextBusinessDate(currentRange.toBusinessDateInclusive!),
        fanIds: [fan.fanId],
      })
    )[0] ?? null;
    const comparisonRange = resolveComparisonRange(scope.platform, period, custom);
    const comparisonRow = comparisonRange
      ? (
        await getSpenderWindowMetrics(app.db, {
          pageIds: scope.pageIds,
          fromBusinessDate: comparisonRange.fromBusinessDate,
          toBusinessDateExclusive: comparisonRange.toBusinessDateExclusive,
          fanIds: [fan.fanId],
        })
      )[0] ?? null
      : null;

    windowMetrics = serializeWindowMetrics(currentRow);
    comparison = serializeComparison(currentRow, comparisonRow);
    typeBreakdown = (
      await getSpenderTypeBreakdown(app.db, {
        fanId: fan.fanId,
        pageIds: scope.pageIds,
        fromBusinessDate: currentRange.fromBusinessDate!,
        toBusinessDateExclusive: nextBusinessDate(currentRange.toBusinessDateInclusive!),
      })
    ).map(serializeTypeBreakdownItem);
  } else {
    typeBreakdown = (
      await getSpenderTypeBreakdown(app.db, {
        fanId: fan.fanId,
        pageIds: scope.pageIds,
      })
    ).map(serializeTypeBreakdownItem);
  }

  const pageMemberships = await getVisibleFanPageMemberships(app.db, {
    fanIds: [fan.fanId],
    pageIds: scope.visiblePlatformPageIds,
  });
  // «Был чарджбэк» / «Был возврат» (0454): a session reads the pages it reaches, a device token every live page.
  const chargebackRisk = principal.kind === undefined
    ? await getPersonChargebackRisk(app.db, {
      fanId: fan.fanId,
      pageId: scope.pageIds.length === 1 ? scope.pageIds[0]! : null,
      ...chargebackRiskScopeOf(principal),
    })
    : null;

  return {
    scope: scope.responseScope,
    fan: serializeFan(fan),
    period: periodMeta,
    metrics: {
      window: windowMetrics,
      lifetime: serializeLifetimeMetrics(scopeLifetimeRow, platformLifetimeRow),
      comparison,
    },
    chargebackRisk,
    typeBreakdown,
    pages: pageMemberships.map((row) => ({
      pageId: row.pageId,
      pageLabel: row.pageLabel,
      modelSlug: row.modelSlug,
      modelName: row.modelName,
      inScope: scope.pageIds.includes(row.pageId),
      grossAmountMills: millsToNumber(row.grossAmountMills),
      creatorNetAmountMills: millsToNumber(row.creatorNetAmountMills),
      lastTransactionAt: serializeTimestamp(row.lastTransactionAt),
      isFollower: row.isFollower,
      followerSince: serializeTimestamp(row.followerSince),
      isSubscriber: row.isSubscriber,
      subscriberSince: serializeTimestamp(row.subscriberSince),
      subscriptionExpiresAt: serializeTimestamp(row.subscriptionExpiresAt),
      autoRenew: row.autoRenew,
      autoRenewOffDetectedAt: serializeTimestamp(row.autoRenewOffDetectedAt),
    })),
  };
}

export async function getSpenderSeries(
  app: AppContext,
  principal: AuthPrincipal,
  identity: {
    platform: Platform;
    platformUserId: string;
  },
  query: SpenderSeriesQuery,
): Promise<SpenderSeriesResponse> {
  const scope = await resolveSpenderScope(app, principal, query);
  if (scope.platform !== identity.platform) {
    throw new BadRequestError("Spender identity platform must match the requested scope platform");
  }

  const fan = await findVisibleFanByIdentity(app.db, {
    platform: identity.platform,
    platformUserId: identity.platformUserId,
    pageIds: scope.pageIds,
  });
  if (!fan) {
    throw new NotFoundError(
      `Fan "${identity.platform}:${identity.platformUserId}" not visible in the requested scope`,
    );
  }

  const { period, custom } = normalizePeriodInput(query);
  const timeZone = resolveBusinessTimeZone(scope.platform);
  const todayBusinessDate = toBusinessDate(new Date(), timeZone);
  let fromBusinessDate: string;
  let toBusinessDateInclusive: string;

  if (period === "lifetime") {
    fromBusinessDate = await getEarliestSpenderBusinessDateForFan(app.db, {
      fanId: fan.fanId,
      pageIds: scope.pageIds,
    }) ?? todayBusinessDate;
    toBusinessDateInclusive = todayBusinessDate;
  } else {
    const resolved = resolveSpenderBusinessDateRangeForPlatform(
      scope.platform,
      period,
      new Date(),
      custom,
    );
    fromBusinessDate = resolved.fromBusinessDate!;
    toBusinessDateInclusive = resolved.toBusinessDateInclusive!;
  }

  const granularity = query.granularity === "auto"
    ? resolveAutoSpenderSeriesGranularity(fromBusinessDate, toBusinessDateInclusive)
    : query.granularity;
  const rows = await getSpenderDailySeriesRows(app.db, {
    fanId: fan.fanId,
    pageIds: scope.pageIds,
    fromBusinessDate,
    toBusinessDateExclusive: nextBusinessDate(toBusinessDateInclusive),
  });
  const rowsByBusinessDate = new Map(rows.map((row) => [row.businessDate, row]));
  const buckets = buildSeriesBuckets(fromBusinessDate, toBusinessDateInclusive, granularity);

  return {
    scope: scope.responseScope,
    fan: serializeFan(fan),
    period: {
      timeZone,
      fromBusinessDate,
      toBusinessDateInclusive,
      asOf: serializeTimestamp(await resolveAsOf(app, scope)),
    },
    granularity,
    items: buckets.map((bucket) => ({
      fromBusinessDate: bucket.fromBusinessDate,
      toBusinessDateInclusive: bucket.toBusinessDateInclusive,
      ...aggregateSeriesBucket(rowsByBusinessDate, bucket),
    })),
  };
}

export async function getSpenderBatch(
  app: AppContext,
  principal: AuthPrincipal,
  body: SpenderBatchBody,
): Promise<SpenderBatchResponse> {
  const scope = await resolveSpenderScope(app, principal, body);
  const { period, custom } = normalizePeriodInput(body);

  for (const fan of body.fans) {
    if (fan.platform !== scope.platform) {
      throw new BadRequestError("Batch spender requests cannot mix platforms");
    }
  }

  const visibleFans = await findVisibleFansByPlatformUserIds(app.db, {
    platform: scope.platform,
    platformUserIds: Array.from(new Set(body.fans.map((fan) => fan.platformUserId))),
    pageIds: scope.pageIds,
  });
  const fansByPlatformUserId = new Map(visibleFans.map((fan) => [fan.platformUserId, fan]));
  const fanIds = visibleFans.map((fan) => fan.fanId);
  const scopeLifetimeRows = await getSpenderLifetimeMetrics(app.db, {
    pageIds: scope.pageIds,
    fanIds,
  });
  const platformLifetimeRows = await getSpenderLifetimeMetrics(app.db, {
    pageIds: scope.visiblePlatformPageIds,
    fanIds,
  });
  const scopeLifetimeByFanId = new Map(scopeLifetimeRows.map((row) => [row.fanId, row]));
  const platformLifetimeByFanId = new Map(platformLifetimeRows.map((row) => [row.fanId, row]));

  let currentWindowByFanId = new Map<number, SpenderWindowMetricRow>();
  let comparisonByFanId = new Map<number, SpenderWindowMetricRow>();
  const currentRange = businessDateRangeOf(scope.platform, period, custom, new Date());

  if (currentRange && fanIds.length > 0) {
    const currentRows = await getSpenderWindowMetrics(app.db, { pageIds: scope.pageIds, ...currentRange, fanIds });
    currentWindowByFanId = new Map(currentRows.map((row) => [row.fanId, row]));

    const comparisonRange = resolveComparisonRange(scope.platform, period, custom);
    if (comparisonRange) {
      const comparisonRows = await getSpenderWindowMetrics(app.db, { pageIds: scope.pageIds, ...comparisonRange, fanIds });
      comparisonByFanId = new Map(comparisonRows.map((row) => [row.fanId, row]));
    }
  }

  const extrasOf = await readSpenderExtras(app, { pageIds: scope.pageIds, fanIds, range: currentRange });

  return {
    scope: scope.responseScope,
    period: toPeriodMetadata(
      scope.platform,
      period,
      custom,
      await resolveAsOf(app, scope),
    ),
    items: body.fans.map((requestedFan) => {
      const fan = fansByPlatformUserId.get(requestedFan.platformUserId);
      if (!fan) {
        return {
          requestedFan,
          found: false,
          fan: null,
          metrics: null,
          typeBreakdown: null,
          lifetimeLastTransactionAt: null,
          subscription: null,
        };
      }

      const currentMetrics = currentWindowByFanId.get(fan.fanId) ?? null;
      const previousMetrics = comparisonByFanId.get(fan.fanId) ?? null;
      const scopeLifetime = scopeLifetimeByFanId.get(fan.fanId) ?? null;

      return {
        requestedFan,
        found: true,
        fan: serializeFan(fan),
        metrics: {
          window: period === "lifetime" ? null : serializeWindowMetrics(currentMetrics),
          lifetime: serializeLifetimeMetrics(
            scopeLifetime,
            platformLifetimeByFanId.get(fan.fanId) ?? null,
          ),
          comparison: period === "lifetime" ? null : serializeComparison(currentMetrics, previousMetrics),
        },
        lifetimeLastTransactionAt: serializeTimestamp(scopeLifetime?.lastTransactionAt),
        ...extrasOf(fan.fanId),
      };
    }),
  };
}

export async function searchVisibleFans(
  app: AppContext,
  principal: AuthPrincipal,
  query: FansSearchQuery,
): Promise<FansSearchResponse> {
  const searchQuery = query.query ?? query.q;
  if (!searchQuery) {
    throw new BadRequestError("`query` is required");
  }
  const scope = await resolveSpenderScope(app, principal, query);
  const results = await searchFansInScope(app.db, {
    platform: scope.platform,
    pageIds: scope.pageIds,
    query: searchQuery,
    limit: query.limit,
    offset: query.offset,
  });
  const memberships = await getVisibleFanPageMemberships(app.db, {
    fanIds: results.items.map((item) => item.fanId),
    pageIds: scope.pageIds,
  });
  const membershipsByFanId = new Map<number, typeof memberships>();

  for (const membership of memberships) {
    const current = membershipsByFanId.get(membership.fanId) ?? [];
    current.push(membership);
    membershipsByFanId.set(membership.fanId, current);
  }

  return {
    scope: scope.responseScope,
    items: results.items.map((item) => ({
      fan: serializeFan(item),
      matchKind: item.matchKind,
      matchedValue: item.matchedValue,
      pages: (membershipsByFanId.get(item.fanId) ?? []).map((membership) => ({
        pageId: membership.pageId,
        pageLabel: membership.pageLabel,
        modelSlug: membership.modelSlug,
        modelName: membership.modelName,
        isFollower: membership.isFollower,
        followerSince: serializeTimestamp(membership.followerSince),
        isSubscriber: membership.isSubscriber,
        subscriberSince: serializeTimestamp(membership.subscriberSince),
        subscriptionExpiresAt: serializeTimestamp(membership.subscriptionExpiresAt),
        autoRenew: membership.autoRenew,
        autoRenewOffDetectedAt: serializeTimestamp(membership.autoRenewOffDetectedAt),
      })),
    })),
    limit: query.limit,
    offset: query.offset,
    total: results.total,
  };
}
