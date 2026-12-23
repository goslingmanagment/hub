import { queryOptions } from "@tanstack/react-query";
import { waitingQuery } from "@agency_hub_core/ui/place";
import { heldSendsQuery, saleQuestionsQuery } from "@/shared/decisions";
import { kernel, queryClient } from "@/shared/hub";
import { mattersListQuery, personalMattersQuery } from "@/shared/myMatters";
import type { Viewer } from "@/shared/useMe";
import { teamQuestionsQuery } from "./myQuestions";

/**
 * The reads of «Ждут вас», asked for beside its code and not after it (app/routes.tsx): the list, and with it what its
 * lines need beyond their matters, so a line does not grow when its words come later. All of them only read. Never
 * imported by entry.tsx: a session opened from the extension has the first two alone.
 */

/** The held sends the list's lines speak of. */
export const waitingSendsQuery = heldSendsQuery({ limit: 100, offset: 0 });

/** The chargebacks that wait for the owner's decision, drawn as cards inside the list. */
export const pendingChargebacksQuery = queryOptions({
  queryKey: ["reversal-deductions", "pending"] as const,
  queryFn: ({ signal }) => kernel.reversalDeductionsQueue({ query: { state: "pending" } }, { signal }),
});

/** Hub shows the held sends to these two only: a chatter who leads by the records is refused them. */
export const readsHeldSends = ({ role }: Pick<Viewer, "role">) => role === "owner" || role === "team_lead";

export function readWaitingAhead(viewer: Viewer): void {
  void queryClient.prefetchQuery(teamQuestionsQuery);
  if (!viewer.leadsTeam) {
    void queryClient.prefetchQuery(personalMattersQuery);
    return;
  }
  const listed = queryClient.getQueryData(mattersListQuery.queryKey)?.matters;
  void queryClient.prefetchQuery(mattersListQuery);
  void queryClient.prefetchQuery(waitingQuery(kernel));
  // Without a list yet nobody knows whether it has such a line: at most one spare read of each.
  const wanted = (kind: string) => listed === undefined || listed.some((matter) => matter.kind === kind);
  if (viewer.isOwner && wanted("ledger.sale_question")) void queryClient.prefetchQuery(saleQuestionsQuery);
  if (readsHeldSends(viewer) && wanted("send.held")) void queryClient.prefetchQuery(waitingSendsQuery);
  if (viewer.fullOwner && wanted("chargeback.review")) void queryClient.prefetchQuery(pendingChargebacksQuery);
}
