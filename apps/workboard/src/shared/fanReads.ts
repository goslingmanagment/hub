import { queryOptions, useQuery } from "@tanstack/react-query";
import { kernel } from "./hub";

/** What is read of one fan of a page: «Фаны» and the custom orders ask for it. */

export const pageFanDetailQuery = (pageLabel: string, platformUserId: string) => queryOptions({
  queryKey: ["pageFanDetail", pageLabel, platformUserId] as const,
  queryFn: ({ signal }) =>
    kernel.pageFanDetail({ params: { pageLabel, platformUserId } }, { signal }),
  enabled: !!platformUserId,
});

export function usePageFanDetail(pageLabel: string, platformUserId: string) {
  return useQuery(pageFanDetailQuery(pageLabel, platformUserId));
}

/** Only a finding already opened in the site asks for messages. */
export function usePageFanChatPreview(pageLabel: string, platformUserId: string | null) {
  return useQuery({
    queryKey: ["pageFanChatPreview", pageLabel, platformUserId],
    queryFn: ({ signal }) => kernel.pageFanChatPreview({
      params: { pageLabel, platformUserId: platformUserId! }, query: { limit: 6 },
    }, { signal }),
    enabled: !!platformUserId,
  });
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
