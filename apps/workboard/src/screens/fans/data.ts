import { useEffect } from "react";
import { hashKey, mutationOptions, queryOptions, useMutation, useQuery, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { SpenderBatchBody, SpenderBatchResponse } from "@agency_hub_core/contracts";

import { kernel } from "@/shared/hub";

type QueryOptions = { enabled?: boolean; windowAt?: string };

/**
 * The reads of «Фаны» (products package M: moved from the console with its screens). Hub answers each by the
 * viewer's teams (services/fan-reads.ts).
 *
 * A list holds the rows of its answer before (`placeholderData`) while it is searched, sorted or turned over, and the
 * screen draws them pale (`useKept`, listParts.tsx). Never the rows of another page, platform or period: they are of the scope.
 */
const rowsBefore = (key: QueryKey, scopeOf: (key: QueryKey) => QueryKey) => <Answer>(before: Answer | undefined, asked: { queryKey: QueryKey } | undefined) =>
  asked !== undefined && hashKey(scopeOf(asked.queryKey)) === hashKey(scopeOf(key)) ? before : undefined;

/** A list of one page: its key is the read, the page, the rest. */
const pageScope = (key: QueryKey) => [key[0], key[1]];
/** One fan's purchases. */
const fanScope = (key: QueryKey) => [key[0], key[1], key[2]];
/** Who spent about as much, on one page over one period. */
function bucketScope(key: QueryKey) {
  const { period, from, to } = key[3] as { period?: string; from?: string; to?: string };
  return [key[0], key[1], key[2], period ?? null, from ?? null, to ?? null];
}
/** The payers over one period: of one page, or of one platform's pages together. */
function spendersScope(key: QueryKey) {
  const { scope, pageLabel, platform, period } = key[1] as { scope: string; pageLabel?: string; platform?: string; period?: string };
  return [key[0], scope, pageLabel ?? null, platform ?? null, period ?? null];
}

// `| undefined` per key: callers pass literals where undefined means "not
// filtered", which exactOptionalPropertyTypes otherwise rejects.
interface PageSubscribersParams {
  limit?: number | undefined;
  offset?: number | undefined;
  query?: string | undefined;
  expiringWithinDays?: number | undefined;
  startedWithinHours?: number | undefined;
  autoRenew?: boolean | undefined;
  paid?: boolean | undefined;
}

export const pageSubscribersKey = (pageLabel: string, params: PageSubscribersParams) => ["pageSubscribers", pageLabel, params] as const;

export function usePageSubscribers(
  pageLabel: string,
  params: PageSubscribersParams = {},
  options: QueryOptions & { suppressGlobalError?: boolean } = {},
) {
  const queryKey = pageSubscribersKey(pageLabel, params);
  return useQuery({
    queryKey,
    placeholderData: rowsBefore(queryKey, pageScope),
    queryFn: ({ signal }) =>
      kernel.pageSubscribers({ params: { pageLabel }, query: params }, { signal }),
    enabled: options.enabled ?? true,
    meta: { suppressGlobalError: options.suppressGlobalError ?? false },
  });
}

export function usePageFollowers(
  pageLabel: string,
  params: {
    limit?: number;
    offset?: number;
    query?: string;
    followedWithinHours?: number;
    subscriber?: boolean;
    dmStatus?: "none" | "has_dm";
    activeWithinMinutes?: number;
  } = {},
) {
  const queryKey = ["pageFollowers", pageLabel, params] as const;
  return useQuery({
    queryKey,
    placeholderData: rowsBefore(queryKey, pageScope),
    queryFn: ({ signal }) =>
      kernel.pageFollowers({ params: { pageLabel }, query: params }, { signal }),
  });
}

export function usePageSpenderAutoLists(
  pageLabel: string,
  params: {
    period?: string;
    from?: string;
    to?: string;
  } = {},
  options: QueryOptions = {},
) {
  return useQuery({
    queryKey: ["pageSpenderAutoLists", pageLabel, params],
    queryFn: ({ signal }) =>
      kernel.pageSpenderAutoLists({
        params: { pageLabel },
        query: params as Parameters<typeof kernel.pageSpenderAutoLists>[0]["query"],
      }, { signal }),
    enabled: options.enabled ?? true,
  });
}

export function usePageSpenderAutoList(
  pageLabel: string,
  bucketKey: string,
  params: {
    limit?: number;
    offset?: number;
    query?: string;
    excludeNonFollowers?: boolean;
    period?: string;
    from?: string;
    to?: string;
  } = {},
  options: QueryOptions = {},
) {
  const queryKey = ["pageSpenderAutoList", pageLabel, bucketKey, params] as const;
  return useQuery({
    queryKey,
    placeholderData: rowsBefore(queryKey, bucketScope),
    queryFn: ({ signal }) =>
      kernel.pageSpenderAutoListDetail({
        params: { pageLabel, bucketKey } as Parameters<typeof kernel.pageSpenderAutoListDetail>[0]["params"],
        query: params as Parameters<typeof kernel.pageSpenderAutoListDetail>[0]["query"],
      }, { signal }),
    enabled: options.enabled ?? true,
  });
}

export function usePageDeletedFans(
  pageLabel: string,
  params: {
    limit?: number;
    offset?: number;
  } = {},
  options: QueryOptions = {},
) {
  const queryKey = ["pageDeletedFans", pageLabel, params] as const;
  return useQuery({
    queryKey,
    placeholderData: rowsBefore(queryKey, pageScope),
    queryFn: ({ signal }) =>
      kernel.pageDeletedFans({ params: { pageLabel }, query: params }, { signal }),
    enabled: options.enabled ?? true,
  });
}

export function usePageFanTransactions(
  pageLabel: string,
  platformUserId: string,
  params: { limit?: number; offset?: number } = {},
) {
  const queryKey = ["pageFanTransactions", pageLabel, platformUserId, params] as const;
  return useQuery({
    queryKey,
    placeholderData: rowsBefore(queryKey, fanScope),
    queryFn: ({ signal }) =>
      kernel.pageFanTransactions({
        params: { pageLabel, platformUserId },
        query: params,
      }, { signal }),
    enabled: !!platformUserId,
  });
}

export const pageFanDetailQuery = (pageLabel: string, platformUserId: string) => queryOptions({
  queryKey: ["pageFanDetail", pageLabel, platformUserId] as const,
  queryFn: ({ signal }) =>
    kernel.pageFanDetail({ params: { pageLabel, platformUserId } }, { signal }),
  enabled: !!platformUserId,
});

export function usePageFanDetail(pageLabel: string, platformUserId: string) {
  return useQuery(pageFanDetailQuery(pageLabel, platformUserId));
}

export function usePageFanProfile(
  pageLabel: string,
  platformUserId: string,
  options: { enabled?: boolean } = {},
) {
  return useQuery({
    queryKey: ["pageFanProfile", pageLabel, platformUserId],
    queryFn: ({ signal }) =>
      kernel.pageFanProfile({ params: { pageLabel, platformUserId } }, { signal }),
    enabled: !!platformUserId && (options.enabled ?? true),
  });
}

export function usePageFanProfileVersions(
  pageLabel: string,
  platformUserId: string,
  options: { enabled?: boolean } = {},
) {
  return useQuery({
    queryKey: ["pageFanProfileVersions", pageLabel, platformUserId],
    queryFn: ({ signal }) =>
      kernel.pageFanProfileVersions({ params: { pageLabel, platformUserId } }, { signal }),
    enabled: !!platformUserId && (options.enabled ?? true),
  });
}

export function usePageFanProfileVersion(
  pageLabel: string,
  platformUserId: string,
  version: number | null,
  options: { enabled?: boolean } = {},
) {
  return useQuery({
    queryKey: ["pageFanProfileVersion", pageLabel, platformUserId, version],
    queryFn: ({ signal }) =>
      kernel.pageFanProfileVersion({
        params: { pageLabel, platformUserId, version: version! },
      }, { signal }),
    enabled: !!platformUserId && version !== null && (options.enabled ?? true),
  });
}

export function createFanNoteMutationOptions(qc: QueryClient) {
  return mutationOptions({
    meta: { suppressGlobalError: true },
    mutationFn: ({ pageLabel, platformUserId, ...body }: { readonly pageLabel: string; readonly platformUserId: string; readonly body: string }) =>
      kernel.createFanNote({ params: { pageLabel, platformUserId }, body }),
    onSuccess: (_result, { pageLabel, platformUserId }) => {
      qc.invalidateQueries({ queryKey: ["pageFanDetail", pageLabel, platformUserId] });
    },
  });
}

export function useCreateFanNote() {
  return useMutation(createFanNoteMutationOptions(useQueryClient()));
}

export function useSpenders(params: {
  scope: string;
  pageLabel?: string;
  period?: string;
  platform?: string;
  limit?: number;
  offset?: number;
  sortBy?: string;
  sortDir?: string;
  query?: string;
  retentionStatus?: string;
}, options: QueryOptions = {}) {
  const queryKey = ["spenders", params] as const;
  return useQuery({
    queryKey,
    placeholderData: rowsBefore(queryKey, spendersScope),
    queryFn: ({ signal }) => kernel.spenders({
      query: params as Parameters<typeof kernel.spenders>[0]["query"],
    }, { signal }),
    enabled: options.enabled ?? true,
  });
}

type SpenderDetailParams = { scope: string; pageLabel?: string; platform?: string; period?: string };

export const spenderDetailQuery = (platform: string, platformUserId: string, params: SpenderDetailParams) => queryOptions({
  queryKey: ["spenderDetail", platform, platformUserId, params] as const,
  queryFn: ({ signal }) =>
    kernel.spenderDetail({
      params: { platform, platformUserId } as Parameters<typeof kernel.spenderDetail>[0]["params"],
      query: params as Parameters<typeof kernel.spenderDetail>[0]["query"],
    }, { signal }),
  enabled: !!platformUserId,
});

export function useSpenderDetail(platform: string, platformUserId: string, params: SpenderDetailParams) {
  return useQuery(spenderDetailQuery(platform, platformUserId, params));
}

export function useSpenderSeries(
  platform: string,
  platformUserId: string,
  params: { scope: string; pageLabel?: string; period: string; granularity?: string },
  options: QueryOptions = {},
) {
  return useQuery({
    queryKey: ["spenderSeries", platform, platformUserId, params],
    queryFn: ({ signal }) =>
      kernel.spenderSeries({
        params: { platform, platformUserId } as Parameters<typeof kernel.spenderSeries>[0]["params"],
        query: params as Parameters<typeof kernel.spenderSeries>[0]["query"],
      }, { signal }),
    enabled: (options.enabled ?? true) && !!platformUserId,
  });
}

export function useSpenderBatch(body: SpenderBatchBody | null) {
  const qc = useQueryClient();
  const requestFingerprint = body !== null && body.fans.length > 0
    ? JSON.stringify(body)
    : null;
  const queryKey = ["spenderBatch", requestFingerprint] as const;
  const query = useQuery({
    queryKey,
    queryFn: () => kernel.spenderBatch({ body: body! }),
    enabled: false,
    retry: false,
  });

  useEffect(() => {
    if (requestFingerprint === null) {
      return;
    }

    if (qc.getQueryState<SpenderBatchResponse>(queryKey)?.fetchStatus === "fetching") {
      return;
    }

    if (qc.getQueryData<SpenderBatchResponse>(queryKey) !== undefined) {
      return;
    }

    void query.refetch();
  }, [qc, query.refetch, requestFingerprint]);

  return query;
}

export function usePageConversationPreview(
  pageLabel: string,
  platformConversationId: string | null,
  params: { limit?: number } = {},
) {
  return useQuery({
    queryKey: ["pageConversationPreview", pageLabel, platformConversationId, params],
    queryFn: ({ signal }) =>
      kernel.pageConversationPreview({
        params: { pageLabel, platformConversationId: platformConversationId! },
        query: params,
      }, { signal }),
    enabled: !!platformConversationId,
  });
}
