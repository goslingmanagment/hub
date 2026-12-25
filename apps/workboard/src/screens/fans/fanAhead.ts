import type { LinkIntent } from "@agency_hub_core/ui/components/intent";
import { pageFanDetailQuery } from "@/shared/fanReads";
import { queryClient } from "@/shared/hub";
import { spenderDetailQuery } from "./data.js";
import { spenderPeriodOf } from "./fanWords.js";

/** How long the pointer rests on a row before its fan is asked for: a sweep over the list asks for nobody. */
const REST_MS = 150;

let resting: ReturnType<typeof setTimeout> | undefined;

/** The two reads of a fan's money on one page: all time, and the screen's period. */
export const fanMoneyQueries = (platform: string, platformUserId: string, pageLabel: string, period: string) => ({
  ofAllTime: spenderDetailQuery(platform, platformUserId, { scope: "page", pageLabel, period: "lifetime" }),
  ofPeriod: spenderDetailQuery(platform, platformUserId, { scope: "page", pageLabel, period: spenderPeriodOf(period) }),
});

/** The handlers of a row that opens a fan's card: who he is and his money are asked for before the press. */
export function fanAhead(pageLabel: string, platform: string, platformUserId: string, period?: string): Omit<LinkIntent, "onClickCapture"> {
  const come = () => {
    clearTimeout(resting);
    resting = setTimeout(() => {
      const money = fanMoneyQueries(platform, platformUserId, pageLabel, period ?? "all");
      void queryClient.prefetchQuery(pageFanDetailQuery(pageLabel, platformUserId));
      void queryClient.prefetchQuery(money.ofAllTime);
      if (period !== undefined) void queryClient.prefetchQuery(money.ofPeriod);
    }, REST_MS);
  };
  const leave = () => clearTimeout(resting);
  return { onMouseEnter: come, onMouseLeave: leave, onFocus: come, onBlur: leave };
}
