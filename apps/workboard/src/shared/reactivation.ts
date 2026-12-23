import { useQuery } from "@tanstack/react-query";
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

export function usePulsePages(user: number | undefined, enabled: boolean, active = false) {
  const poll = useLivePollInterval(active ? 60_000 : 5 * 60_000);
  return useQuery({
    queryKey: ["fanPulsePages", user], queryFn: ({ signal }) => kernel.fanPulsePages({ signal }),
    enabled: !!user && enabled, retry: false, staleTime: active ? 0 : 5 * 60_000,
    refetchOnWindowFocus: active ? "always" : true, refetchOnReconnect: "always",
    refetchInterval: poll,
  });
}
