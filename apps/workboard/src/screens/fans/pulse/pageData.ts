import { queryOptions } from "@tanstack/react-query";
import { kernel } from "@/shared/hub";

/** The selector and the work queue subscribe to the same page. Nothing stays once the viewer leaves. */
export function pageQuery(user: number, pageLabel: string) {
  return queryOptions({
    queryKey: ["fanPulseList", user, pageLabel],
    queryFn: ({ signal }) => kernel.fanPulseList({ params: { pageLabel }, query: {} }, { signal }),
    gcTime: 0,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: true,
    refetchInterval: 3 * 60_000,
    refetchOnReconnect: "always",
  });
}
