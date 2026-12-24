import type { QueryClient } from "@tanstack/react-query";
import type { MattersListResponse } from "@agency_hub_core/contracts";
import { mattersListBuilder, type WbMatterLine } from "@agency_hub_core/shared";
import { kernel } from "./hub.js";
import { useLivePollInterval } from "./live.js";
import { answerTarget } from "./prefetch.js";
import { builtNow, useAnswer } from "./rows/useBuilt.js";

/**
 * The person's open matters, the longest waiting first (the owner's every one): the strip «Ждут вас» above «Мои
 * смены» and the team's list read it. Apart from the count by groups (screens/waiting/data.ts),
 * the team's read: the chatter's screens import only this.
 */

export type OpenMatter = WbMatterLine;

/** Every one the viewer reads, or their own list: without the possible customs nobody confirmed. */
type View = "all" | "inbox";
const LIMIT = 500;
const ASKED = { all: { limit: LIMIT }, inbox: { view: "inbox", limit: LIMIT } } as const;

const listQuery = (view: View) => ({
  queryKey: ["matters", "list", "open", view === "inbox" ? view : ""] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => kernel.mattersList({ query: { state: "open", ...ASKED[view] } }, { signal }),
  staleTime: 30_000,
});

export function useMatters(view: View) {
  const poll = useLivePollInterval(60_000);
  return useAnswer(mattersListBuilder, ASKED[view], { ...listQuery(view), refetchInterval: poll });
}

export const mattersTarget = (view: View) => answerTarget(mattersListBuilder, ASKED[view], listQuery(view));

/** What is known of the list without asking for it; undefined — nothing yet. */
export function mattersKnown(client: QueryClient): readonly Pick<OpenMatter, "kind">[] | undefined {
  const built = builtNow(mattersListBuilder, ASKED.all);
  return built.state === "here" ? built.value.matters : client.getQueryData<MattersListResponse>(listQuery("all").queryKey)?.matters;
}
