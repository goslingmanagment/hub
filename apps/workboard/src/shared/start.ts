import { queryOptions } from "@tanstack/react-query";
import type { AccountStartResponse } from "@agency_hub_core/contracts";
import { accountStartBuilder, type WbBuilder } from "@agency_hub_core/shared";
import { previewId } from "@/app/document";
import { kernel } from "./hub.js";
import type { WorkboardNav } from "./nav.js";
import { useAnswerOrAsk } from "./rows/useBuilt.js";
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

/**
 * Where the person is paid is in no row: a session that is told the words (`words`) asks Hub, as Hub itself reads it for them
 * (modules/people). The rest are told of them only that they are written.
 */
const start: WbBuilder<{ words: boolean }, AccountStartResponse | null> = {
  ...accountStartBuilder,
  build: (rows, { words }, viewer, now) => (words ? null : accountStartBuilder.build(rows, {}, viewer, now)),
};
const startQuery = queryOptions({
  queryKey: START_KEY,
  queryFn: ({ signal }) => kernel.accountStart({ signal }),
  staleTime: 30_000,
});

export function useAccountStart() {
  const { narrow } = useMe();
  return useAnswerOrAsk(start, { words: !narrow && previewId === null }, startQuery);
}
