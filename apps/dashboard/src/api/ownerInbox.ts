import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { waitingQuery } from "@agency_hub_core/ui/place";
import { inboxCount, inboxItems, inView } from "@/lib/ownerInbox";
import { kernel } from "./sdk";

/** The menu, home and inbox share one snapshot and one definition of what needs the owner.
 * The product-wide total includes background checks and cannot be used as a decision count. */
export function useOwnerInbox({ poll = false } = {}) {
  // The frame stays mounted across navigation. Other views subscribe to
  // its cache and can refresh it without starting a second minute timer.
  const totalsOptions = waitingQuery(kernel);
  const refetchInterval = poll ? totalsOptions.refetchInterval : false;
  const list = useQuery({
    queryKey: ["matters", "list", "open"],
    queryFn: ({ signal }) => kernel.mattersList({ query: { state: "open", limit: 500 } }, { signal }),
    staleTime: totalsOptions.staleTime, refetchInterval, meta: { suppressGlobalError: true },
  });
  const totals = useQuery({ ...totalsOptions, refetchInterval, meta: { suppressGlobalError: true } });
  const now = list.data ? Date.parse(list.data.serverNow) : 0;
  const orders = totals.data?.customOrders ?? 0;
  const items = useMemo(() => inboxItems(list.data?.matters ?? [], orders, now), [list.data, now, orders]);
  const count = inboxCount(items.filter((item) => inView(item.section, "important")));
  const incomplete = list.data && list.data.kinds.reduce((total, kind) => total + kind.open, 0) > list.data.matters.length;
  const unchecked = list.data?.kinds.filter((kind) => kind.checked === "no").map((kind) => kind.kind) ?? [];
  const unknown = Boolean(incomplete || list.isError || totals.isError || unchecked.length || totals.data?.failed.length);
  const pending = list.isPending || totals.isPending;
  const badge = pending ? null : { value: count, unknown };
  return { list, totals, now, items, count, incomplete, unchecked, unknown, pending, badge };
}
