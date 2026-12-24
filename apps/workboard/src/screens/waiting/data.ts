import { queryOptions } from "@tanstack/react-query";
import type { ClientSendCustodyListResponse } from "@agency_hub_core/contracts";
import {
  heldSendsBuilder, mattersWaitingBuilder, offPlatformPendingBuilder, saleDecisionsUnlinkedBuilder, saleNobodyBuilder, type WbBuilder,
} from "@agency_hub_core/shared";
import { waitingQuery } from "@agency_hub_core/ui/place";
import { kernel } from "@/shared/hub";
import { useLivePollInterval } from "@/shared/live";
import { answerTarget } from "@/shared/prefetch";
import { useAnswer } from "@/shared/rows/useBuilt";

/**
 * What the team's «Ждут вас» and its windows read beside the list itself (shared/myMatters.ts): each made of the rows of this
 * tab where they are served, else asked of Hub as before. The chargebacks are asked of Hub on both roads: what a deduction
 * comes to is the ledger's live word, and no row has it.
 */

const MINUTE = 60_000;
const ALL = {};

const countsQuery = waitingQuery(kernel);

/** «Ждут вас» by its groups, the count the menu's number is: the custom orders have no matters and are a line here too. */
export function useWaitingCounts() {
  const poll = useLivePollInterval(MINUTE);
  return useAnswer(mattersWaitingBuilder, ALL, { ...countsQuery, refetchInterval: poll });
}

const HELD = { limit: 100, offset: 0 };
const heldSends: WbBuilder<typeof HELD, ClientSendCustodyListResponse> = heldSendsBuilder;
const heldQuery = queryOptions({
  queryKey: ["decisions", "held", HELD] as const,
  queryFn: ({ signal }) => kernel.clientSendCustodyList({ query: { state: "held", ...HELD } }, { signal }),
  staleTime: 30_000,
});

/** The held sends of the chat extension the list's lines speak of: read only while it has such a line. */
export function useHeldSends(enabled: boolean) {
  const poll = useLivePollInterval(MINUTE);
  return useAnswer(heldSends, enabled ? HELD : null, { ...heldQuery, refetchInterval: poll });
}

export const waitingCountsTarget = answerTarget(mattersWaitingBuilder, ALL, countsQuery);
export const heldSendsTarget = answerTarget(heldSends, HELD, heldQuery);

/**
 * The chargebacks that wait for the owner's decision, drawn as cards inside the list. Asked of Hub: a card says what the
 * deduction comes to in pay and whether its day is paid, which is Ledger's answer and no row's.
 */
export const pendingChargebacksQuery = queryOptions({
  queryKey: ["reversal-deductions", "pending"] as const,
  queryFn: ({ signal }) => kernel.reversalDeductionsQueue({ query: { state: "pending" } }, { signal }),
});

/** A report's «мимо площадки» the owner has not answered. */
export function useOffPlatform(shiftId: number) {
  return useAnswer(offPlatformPendingBuilder, { shiftId }, {
    queryKey: ["sale-claims", "off-platform", shiftId], queryFn: ({ signal }) => kernel.offPlatformPending({ query: { shiftId } }, { signal }),
  });
}

/** `week` changes nothing in the answer: every open one, whatever its week. */
export function useNobodySales(week: string | undefined) {
  return useAnswer(saleNobodyBuilder, ALL, {
    queryKey: ["sale-claims", "nobody", week ?? "all"], queryFn: ({ signal }) => kernel.saleNobody({ query: week ? { week } : {} }, { signal }),
  });
}

export function useUnlinkedDecisions() {
  return useAnswer(saleDecisionsUnlinkedBuilder, ALL, {
    queryKey: ["sale-claims", "unlinked"], queryFn: ({ signal }) => kernel.saleDecisionsUnlinked({ signal }),
  });
}
