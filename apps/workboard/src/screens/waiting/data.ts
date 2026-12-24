import { queryOptions } from "@tanstack/react-query";
import type { ClientSendCustodyListResponse } from "@agency_hub_core/contracts";
import {
  heldSendsBuilder, mattersWaitingBuilder, offPlatformPendingBuilder, saleDecisionsUnlinkedBuilder, saleNobodyBuilder, type WbBuilder,
} from "@agency_hub_core/shared";
import { kernel } from "@/shared/hub";
import { useAnswer } from "@/shared/rows/useBuilt";

/**
 * What the team's «Ждут вас» and its windows read beside the list itself (shared/myMatters.ts): each made of the rows of this
 * tab but the chargebacks. What a deduction comes to is the ledger's live word, and no row has it: Hub is asked.
 */

const ALL = {};

/** «Ждут вас» by its groups, the count the menu's number is: the custom orders have no matters and are a line here too. */
export const useWaitingCounts = () => useAnswer(mattersWaitingBuilder, ALL);

const HELD = { limit: 100, offset: 0 };
const heldSends: WbBuilder<typeof HELD, ClientSendCustodyListResponse> = heldSendsBuilder;

/** The held sends of the chat extension the list's lines speak of: read only while it has such a line. */
export const useHeldSends = (enabled: boolean) => useAnswer(heldSends, enabled ? HELD : null);

/**
 * The chargebacks that wait for the owner's decision, drawn as cards inside the list. Asked of Hub: a card says what the
 * deduction comes to in pay and whether its day is paid, which is Ledger's answer and no row's.
 */
export const pendingChargebacksQuery = queryOptions({
  queryKey: ["reversal-deductions", "pending"] as const,
  queryFn: ({ signal }) => kernel.reversalDeductionsQueue({ query: { state: "pending" } }, { signal }),
});

/** A report's «мимо площадки» the owner has not answered. */
export const useOffPlatform = (shiftId: number) => useAnswer(offPlatformPendingBuilder, { shiftId });

/** Every open one, whatever its week. */
export const useNobodySales = () => useAnswer(saleNobodyBuilder, ALL);

export const useUnlinkedDecisions = () => useAnswer(saleDecisionsUnlinkedBuilder, ALL);
