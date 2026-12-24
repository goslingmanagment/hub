import type { OverviewRevenueResponse } from "@agency_hub_core/contracts";
import { millsFromDollars, millsToNumber } from "@agency_hub_core/shared";
import type { PeriodOption } from "@/stores/periodStore";
import type { PageSort } from "@/lib/overviewNavigation";

/** Shared home view settings for both editions. Pages sort within each model. */
const NEXT_SORT: Record<PageSort, PageSort> = { source: "decline", decline: "growth", growth: "source" };

const SORT_TEXT: Record<PageSort, string> = { source: "без сортировки", decline: "сначала падение", growth: "сначала рост" };

type Report = OverviewRevenueResponse;

function compareMode(period: PeriodOption): "none" | "yesterday" | "full" {
  return period === "all" ? "none" : period === "today" ? "yesterday" : "full";
}

const AGENCY_DAY_GOAL = { mills: millsToNumber(millsFromDollars(1_000)), label: "$1 000" };

/** Only the platforms of this model’s pages belong in its chart. */
function modelWindows(report: Report, modelSlug: string) {
  return report.platformWindows.filter((window) => report.pages.some((page) => page.modelSlug === modelSlug && page.platform === window.platform));
}

/** These models remain available in the manual chart selector. */
const HOME_CHART_HIDDEN_MODELS: ReadonlySet<string> = new Set(["Lilly"]);

export { NEXT_SORT, SORT_TEXT, AGENCY_DAY_GOAL, HOME_CHART_HIDDEN_MODELS, compareMode, modelWindows };
