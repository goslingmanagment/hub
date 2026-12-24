import { QueryClient, type Query } from "@tanstack/react-query";
import type { KernelClient } from "@agency_hub_core/ui/hubClient";
import { cacheConfig, withClient } from "../shared/hub.js";

/** What is changed of a read's options and a write's; the rest of them is TanStack's own matter. */
interface Read {
  _defaulted?: boolean;
  queryFn?: unknown;
  refetchInterval?: number | false | ((query: Query) => number | false | undefined);
  refetchOnReconnect?: unknown;
}
interface Write {
  _defaulted?: boolean;
  mutationFn?: unknown;
}

export interface ScreenCache {
  client: QueryClient;
  /** The screen is out of sight, or back. */
  fold: (folded: boolean) => void;
}

/**
 * The reads and the writes of one screen in a frame that keeps several. They go to Hub by this screen's client, whichever is
 * shown; and while it is not shown its timers stand. A request on its way, a write above all, goes on.
 */
export function screenCache(hub: KernelClient): ScreenCache {
  const client = new QueryClient(cacheConfig());
  let folded = false;
  /** Every request of a read or a write leaves within this one call. */
  const byHub = (ask: unknown) => (typeof ask === "function"
    ? (...asked: unknown[]): unknown => withClient(hub, () => (ask as (...asked: unknown[]) => unknown)(...asked)) : ask);

  const readOf = client.defaultQueryOptions.bind(client) as unknown as (options: Read) => Read;
  client.defaultQueryOptions = ((options: Read): Read => {
    if (options._defaulted === true) return options;
    const read = readOf(options);
    const every = read.refetchInterval;
    return {
      ...read, queryFn: byHub(read.queryFn), refetchOnReconnect: () => !folded,
      refetchInterval: (query) => (folded ? false : typeof every === "function" ? every(query) : every),
    };
  }) as unknown as QueryClient["defaultQueryOptions"];

  const writeOf = client.defaultMutationOptions.bind(client) as (options?: Write) => Write;
  client.defaultMutationOptions = ((options?: Write): Write => {
    if (options?._defaulted === true) return options;
    const write = writeOf(options);
    return { ...write, mutationFn: byHub(write.mutationFn) };
  }) as unknown as QueryClient["defaultMutationOptions"];

  return {
    client,
    fold(next) {
      if (folded === next) return;
      folded = next;
      // Said the same options again, a read looks at its timer anew.
      for (const { observers } of client.getQueryCache().getAll()) for (const observer of [...observers]) observer.setOptions(observer.options);
    },
  };
}
