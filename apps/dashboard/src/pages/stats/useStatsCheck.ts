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
 * disagree, the word and the refunds. `stats`: the page's answer, not a
 * placeholder of another period (the check waits for its own). `shown`: what is
 * on screen, a placeholder too: while a new period loads, the old one's money
 * stays (dimmed with the rest), never a flash of «—».
 */
export function useStatsCheck(pageLabel: string, stats: CreatorStats | undefined, shown: CreatorStats | undefined = stats): StatsCheckView {
  const range = stats ? reconciledRange(stats) : null;
  const shownRange = shown === stats ? range : shown ? reconciledRange(shown) : null;
  const window = range ? { fromDay: range.fromDay, toDay: range.toDay } : null;
  const hub = useHubRevenueWindow(pageLabel, window);
  const hubDays = useHubRevenueDays(pageLabel, window, salesDiffer(stats, hub.data));
  return {
    range,
    money: shown ? fanslyMoney(shown, shownRange) : null,
    hub,
    hubDays,
    check: stats ? checkState(stats, hub, hubDays, new Date()) : { kind: "waiting" },
    refunds: stats ? refundState(stats, range) : null,
  };
}
