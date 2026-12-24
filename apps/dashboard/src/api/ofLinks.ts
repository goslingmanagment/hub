import { keepPreviousData, useQuery } from "@tanstack/react-query";

import { isHubBeta } from "@/lib/hubEdition";
import { kernel } from "./sdk.js";

/** «Ссылки OnlyFans»: a local read of the link series (no vendor call). The
 * series is written four times a day, so the table refreshes every five
 * minutes and on the screen's button — never on a short poll. */
export const OF_LINKS_REFRESH_MS = 5 * 60 * 1000;

/** Every page's links, or one page's (`pageId`): the page's card asks for its own. */
export function useOfLinks(pageId?: number | undefined, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: pageId === undefined ? ["admin", "of-links"] : ["admin", "of-links", pageId],
    queryFn: ({ signal }) => kernel.ofLinksGet({ query: pageId === undefined ? {} : { pageId } }, { signal }),
    enabled: options.enabled ?? true,
    refetchInterval: OF_LINKS_REFRESH_MS,
    ...(isHubBeta ? {} : { placeholderData: keepPreviousData }),
    meta: { suppressGlobalError: true },
  });
}

/** Link totals by channel (source) over Moscow days `from`…`to` (both left out:
 * all the series has), with every segment's days when `days` is set, what was
 * paid to the contractors when `paid` is set (the ledger is asked), and the
 * journal's rows of one channel (`channelKey`) when `payments` is set. */
export function useOfLinkChannels(
  range: { pageId?: number; from?: string; to?: string; days?: boolean; paid?: boolean; payments?: boolean; channelKey?: string },
  options: { enabled?: boolean } = {},
) {
  const query = {
    ...(range.pageId === undefined ? {} : { pageId: range.pageId }),
    ...(range.from === undefined ? {} : { from: range.from }),
    ...(range.to === undefined ? {} : { to: range.to }),
    ...(range.days ? { days: true } : {}),
    ...(range.paid ? { paid: true } : {}),
    ...(range.payments ? { payments: true } : {}),
    ...(range.channelKey === undefined ? {} : { channelKey: range.channelKey }),
  };
  return useQuery({
    queryKey: ["admin", "of-links", "channels", query],
    queryFn: ({ signal }) => kernel.ofLinksChannelsGet({ query }, { signal }),
    enabled: options.enabled ?? true,
    refetchInterval: OF_LINKS_REFRESH_MS,
    ...(isHubBeta ? {} : { placeholderData: keepPreviousData }),
    meta: { suppressGlobalError: true },
  });
}

/** One link's business days over Moscow days `from`…`to` (the page of one link). */
export function useOfLinkHistory(query: { pageId: number; linkKind: "tracking" | "trial"; linkRef: string; from: string; to: string }, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: ["admin", "of-links", "history", query],
    queryFn: ({ signal }) => kernel.ofLinksHistoryGet({ query }, { signal }),
    enabled: options.enabled ?? true,
    refetchInterval: OF_LINKS_REFRESH_MS,
    ...(isHubBeta ? {} : { placeholderData: keepPreviousData }),
    meta: { suppressGlobalError: true },
  });
}
