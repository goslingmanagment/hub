import type { UseQueryResult } from "@tanstack/react-query";

import { useHubRevenueDays, useHubRevenueWindow } from "@/api/creator-stats";
import {
  checkState,
  fanslyMoney,
  reconciledRange,
  refundState,
  salesDiffer,
  type StatsCheckView,
} from "@/components/creator-stats/creator-stats-money";
import type { CreatorStats } from "@/components/creator-stats/creator-stats-model";

/**
 * One check for «Главное» and «Доход Fansly»: the days Hub has read of Fansly's
 * money, Hub's operations over exactly those days, its days only when the sums
 * disagree, the word and the refunds. While a new period loads, `stats` holds the
 * old one's answer as a placeholder: its money stays (dimmed with the rest), never
 * a flash of «—», and the check waits for its own.
 */
export function useStatsCheck(
  pageLabel: string,
  stats: Pick<UseQueryResult<CreatorStats>, "data" | "isError" | "isPlaceholderData" | "refetch">,
): StatsCheckView {
  const shown = stats.data;
  const own = stats.isPlaceholderData ? undefined : shown;
  const range = own ? reconciledRange(own) : null;
  const window = range ? { fromDay: range.fromDay, toDay: range.toDay } : null;
  const hub = useHubRevenueWindow(pageLabel, window);
  const hubDays = useHubRevenueDays(pageLabel, window, salesDiffer(own, hub.data));
  return {
    range,
    money: shown ? fanslyMoney(shown, own ? range : reconciledRange(shown)) : null,
    hub,
    hubDays,
    check: checkState({ data: own, isError: stats.isError }, hub, hubDays),
    retry: () => {
      if (stats.isError) void stats.refetch();
      if (hub.isError) void hub.refetch();
    },
    refunds: own ? refundState(own, range) : null,
  };
}
