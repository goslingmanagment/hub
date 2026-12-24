import { saleQuestionsQuery } from "@/shared/decisions";
import { queryClient } from "@/shared/hub";
import { mattersKnown, mattersTarget } from "@/shared/myMatters";
import { readAhead } from "@/shared/prefetch";
import type { Viewer } from "@/shared/useMe";
import { heldSendsTarget, pendingChargebacksQuery, waitingCountsTarget } from "./data";
import { teamQuestionsTarget } from "./myQuestions";

/**
 * The reads of «Ждут вас», asked for beside its code and not after it (app/routes.tsx): the list, and with it what its
 * lines need beyond their matters, so a line does not grow when its words come later. All of them only read, and what the
 * rows of this tab answer is not asked for. Never imported by entry.tsx: a session opened from the extension has the first
 * two alone.
 */

/** Hub shows the held sends to these two only: a chatter who leads by the records is refused them. */
export const readsHeldSends = ({ role }: Pick<Viewer, "role">) => role === "owner" || role === "team_lead";

export function readWaitingAhead(viewer: Viewer): void {
  void readAhead(queryClient, teamQuestionsTarget);
  if (!viewer.leadsTeam) {
    void readAhead(queryClient, mattersTarget("inbox"));
    return;
  }
  const listed = mattersKnown(queryClient);
  void readAhead(queryClient, mattersTarget("all"));
  void readAhead(queryClient, waitingCountsTarget);
  // Without a list yet nobody knows whether it has such a line: at most one spare read of each.
  const wanted = (kind: string) => listed === undefined || listed.some((matter) => matter.kind === kind);
  if (viewer.isOwner && wanted("ledger.sale_question")) void queryClient.prefetchQuery(saleQuestionsQuery);
  if (readsHeldSends(viewer) && wanted("send.held")) void readAhead(queryClient, heldSendsTarget);
  if (viewer.isOwner && wanted("chargeback.review")) void queryClient.prefetchQuery(pendingChargebacksQuery);
}
