/**
 * Messages without an author (`teamAuthorship`): a data check under the journal, asked of Hub.
 */
import { useQuery } from "@tanstack/react-query";
import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { moscowToday } from "@agency_hub_core/look/moscow";
import { kernel } from "@/shared/hub";

/** The longest window `teamAuthorship` reads (Moscow days). */
export const AUTHORSHIP_MAX_DAYS = 7;
/** The goal: no more than this share without an author of what left while the extension was open. */
export const AUTHORSHIP_GOAL_PERCENT = 5;

export type AuthorshipPage = KernelOperationResponse<"teamAuthorship">["pages"][number];
export type AuthorshipCounts = AuthorshipPage["total"];

export interface AuthorshipState {
  from: string;
  to: string;
  pages: AuthorshipPage[];
  total: AuthorshipCounts;
  /** Of what left while the extension was open, without an author, percent; null — nothing left then. */
  inShiftPercent: number | null;
  /** The pages above the goal. */
  above: AuthorshipPage[];
}

export function withoutAuthorPercent(counts: { inShift: number; inShiftAuthored: number }): number | null {
  return counts.inShift === 0 ? null : (100 * (counts.inShift - counts.inShiftAuthored)) / counts.inShift;
}

export function aboveGoal(counts: { inShift: number; inShiftAuthored: number }): boolean {
  const percent = withoutAuthorPercent(counts);
  return percent !== null && percent > AUTHORSHIP_GOAL_PERCENT;
}

/**
 * How many of the pages' personal messages left without an author
 * (`teamAuthorship`). Hub reads it only back from today, at most 7 days: the
 * screen shows it only while the period goes on, with its own dates.
 */
export function useAuthorship(days: number, page: string | null, enabled: boolean) {
  const query = useQuery({
    queryKey: ["shifts", "authorship", days, moscowToday()] as const,
    queryFn: ({ signal }) => kernel.teamAuthorship({ query: { days } }, { signal }),
    enabled,
    staleTime: 5 * 60_000,
  });
  let state: AuthorshipState | undefined;
  if (query.data) {
    const pages = query.data.pages.filter((one) => page === null || one.pageLabel === page);
    const total = pages.reduce<AuthorshipCounts>((sum, one) => ({
      personal: sum.personal + one.total.personal,
      authored: sum.authored + one.total.authored,
      inShift: sum.inShift + one.total.inShift,
      inShiftAuthored: sum.inShiftAuthored + one.total.inShiftAuthored,
    }), { personal: 0, authored: 0, inShift: 0, inShiftAuthored: 0 });
    state = {
      from: query.data.from,
      to: query.data.to,
      pages,
      total,
      inShiftPercent: withoutAuthorPercent(total),
      above: pages.filter((one) => aboveGoal(one.total)),
    };
  }
  return { state, query };
}
