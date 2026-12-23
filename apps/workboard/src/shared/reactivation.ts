import { queryOptions, useQuery } from "@tanstack/react-query";
import type { FanPulsePages } from "@agency_hub_core/contracts";
import { kernel } from "./hub.js";
import { useLivePollInterval } from "./live.js";

export function useSourceLinks(user: number | undefined, enabled: boolean, active = false) {
  const poll = useLivePollInterval(active ? 60_000 : 5 * 60_000);
  return useQuery({
    queryKey: ["fanSources", user], queryFn: ({ signal }) => kernel.fanSources({ signal }), enabled: !!user && enabled,
    retry: false, staleTime: active ? 0 : 5 * 60_000,
    refetchOnWindowFocus: active ? "always" : true, refetchOnReconnect: "always",
    refetchInterval: poll,
  });
}

/** The viewer's pages alone, nothing counted for them: for whoever opens one, or only asks which are theirs. */
export function pulsePagesQuery(user: number | undefined) {
  return queryOptions({
    queryKey: ["fanPulsePages", user, "list"], queryFn: ({ signal }) => kernel.fanPulsePages({ query: { counts: "0" } }, { signal }),
    retry: false,
  });
}

export function usePulsePages(user: number | undefined, enabled: boolean, active = false) {
  const poll = useLivePollInterval(active ? 60_000 : 5 * 60_000);
  return useQuery({
    ...pulsePagesQuery(user), enabled: !!user && enabled, staleTime: active ? 0 : 5 * 60_000,
    refetchOnWindowFocus: active ? "always" : true, refetchOnReconnect: "always",
    refetchInterval: poll,
  });
}

/** The pages with their figures, as the tab holds them. */
export interface PulseDirectory extends FanPulsePages {
  /** Hub had no figures of some page and is counting them: it is worth asking again soon. */
  counting: boolean;
}

/** Hub's answer over what the tab had: a page without new figures keeps its last ones, a number never goes blank. */
export function directoryOf({ pages }: FanPulsePages, before?: PulseDirectory): PulseDirectory {
  const had = new Map(before?.pages.map((page) => [page.pageLabel, page]));
  const missing = pages.filter(({ counts, standing }) => !counts || !standing);
  return {
    pages: pages.map((page) => {
      const last = missing.includes(page) ? had.get(page.pageLabel) : undefined;
      return last ? { ...page, counts: last.counts, standing: last.standing } : page;
    }),
    counting: missing.length > 0,
  };
}

/** Hub answers at once with the figures it has and counts the rest behind the answer. */
export function pulseDirectoryQuery(user: number | undefined) {
  const queryKey = ["fanPulsePages", user, "figures"] as const;
  return queryOptions({
    queryKey,
    queryFn: async ({ client, signal }) =>
      directoryOf(await kernel.fanPulsePages({ query: {} }, { signal }), client.getQueryData<PulseDirectory>(queryKey)),
    retry: false,
  });
}

/**
 * The pages of «Реактивация» for the address on screen. One page opened, or «Источники»: only which pages are the
 * viewer's, and Hub counts nobody. The directory: with the figures, and until its first answer the same quick list, so
 * every page can be opened at once.
 */
export function usePulseScreenPages(user: number | undefined, enabled: boolean, params: URLSearchParams) {
  const opened = params.has("pulsePage") || params.has("source") || params.get("mode") === "sources";
  const refetchInterval = useLivePollInterval(60_000);
  const counted = useQuery({
    ...pulseDirectoryQuery(user), enabled: !!user && enabled && !opened, staleTime: 0,
    refetchOnWindowFocus: "always", refetchOnReconnect: "always", refetchInterval,
  });
  const listOn = opened || counted.data === undefined;
  const listed = usePulsePages(user, enabled && listOn, true);
  const [own, other] = opened ? [listed, counted] : [counted, listed];
  return {
    pages: own.data === undefined && other.data !== undefined ? other : own,
    counted,
    refresh: () => {
      if (!opened) void counted.refetch();
      if (listOn) void listed.refetch();
    },
  };
}
export type PulseDirectoryRead = ReturnType<typeof usePulseScreenPages>["counted"];
