import { useQuery } from "@tanstack/react-query";
import type { AccountStartResponse } from "@agency_hub_core/contracts";
import { kernel } from "./hub.js";
import { useLivePollInterval } from "./live.js";
import type { WorkboardNav } from "./nav.js";
import { homePath, useMe, type Role } from "./useMe.js";

/**
 * «Начало», a newcomer's way to the first shift (`accountStart`: the session's
 * own person, never anyone else's). The screen and the account's payout card
 * read the same entry (the menu and the home address: `workboardNav`), a narrow session (from the
 * extension) too; of where payouts go it is told only that it is written and
 * when (Hub leaves the text out), and it does not write it
 * (`accountPayoutDetailsSet` needs the password).
 */

export const START_KEY = ["account", "start"] as const;
/** Its address in Workboard: /join lands the newcomer here, signed in. */
export const START_PATH = "/start";

/** The brand and the root address open the same screen. Wait for the newcomer's steps if still unknown. */
export function boardHome(role: Role | null, nav: Pick<WorkboardNav, "data" | "isPending">): string | null {
  if (role === "chatter" && nav.isPending) return null;
  return role === "chatter" && nav.data?.newcomer === true ? START_PATH : homePath(role);
}

/** `always`: read it for any session (the account's payout card, «Начало» itself); else a chatter's only (the menu). */
export function useAccountStart(always = false) {
  const { role } = useMe();
  const poll = useLivePollInterval(60_000);
  return useQuery({
    queryKey: START_KEY,
    queryFn: ({ signal }) => kernel.accountStart({ signal }),
    enabled: always || role === "chatter",
    staleTime: 30_000,
    // A step closes when Hub sees it: the screen reads again while it is open.
    refetchInterval: (query) => (startOpen(query.state.data) ? poll : false),
  });
}

/** «Начало» is in the menu and is the home: a newcomer with a step still open. */
export function startOpen(data: AccountStartResponse | undefined): boolean {
  const start = data?.start;
  return start !== null && start !== undefined && start.newcomer && start.done < start.total;
}
