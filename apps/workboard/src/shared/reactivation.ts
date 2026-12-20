import { useQuery } from "@tanstack/react-query";
import { kernel } from "./hub.js";

export function useSourceLinks(user: number | undefined, enabled: boolean, active = false) {
  return useQuery({
    queryKey: ["fanSources", user], queryFn: () => kernel.fanSources(), enabled: !!user && enabled,
    gcTime: 0, retry: false, staleTime: active ? 0 : 5 * 60_000,
    refetchOnWindowFocus: active ? "always" : true, refetchOnReconnect: "always",
    refetchInterval: active ? 60_000 : 5 * 60_000,
  });
}

export function usePulsePages(user: number | undefined, enabled: boolean, active = false) {
  return useQuery({
    queryKey: ["fanPulsePages", user], queryFn: ({ signal }) => kernel.fanPulsePages({ signal }),
    enabled: !!user && enabled, gcTime: 0, retry: false, staleTime: active ? 0 : 5 * 60_000,
    refetchOnWindowFocus: active ? "always" : true, refetchOnReconnect: "always",
    refetchInterval: active ? 60_000 : 5 * 60_000,
  });
}
