import { useCallback, useState } from "react";
import { queryOptions, useMutation, useQueries, type UseQueryResult } from "@tanstack/react-query";
import type {
  ClientSendCustodyListItem, ClientSendCustodyListResponse, ClientSendCustodyResolveBody, KernelOperationResponse,
} from "@agency_hub_core/contracts";
import {
  heldSendsBuilder, mattersWaitingBuilder, offPlatformPendingBuilder, saleDecisionsUnlinkedBuilder, saleNobodyBuilder, type WbBuilder,
} from "@agency_hub_core/shared";
import { heldAttemptOf, type FanRefOnPage, type KnownFan } from "@agency_hub_core/ui/waiting/WaitingList";
import { kernel } from "@/shared/hub";
import { hideRows, useAnswer } from "@/shared/rows/useBuilt";

/**
 * What the team's «Ждут вас» and its windows read beside the list itself (shared/myMatters.ts): each made of the rows of this
 * tab but the chargebacks. What a deduction comes to is the ledger's live word, and no row has it: Hub is asked.
 */

const ALL = {};

/** «Ждут вас» by its groups, the count the menu's number is: the custom orders have no matters and are a line here too. */
export const useWaitingCounts = () => useAnswer(mattersWaitingBuilder, ALL);

export type HeldSend = ClientSendCustodyListItem;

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

const fanKey = (fan: FanRefOnPage) => `${fan.pageLabel}\u0000${fan.fanRef}`;

/** A fan's reference Hub can look up: the platform's user number. */
const isPlatformFanRef = (fan: FanRefOnPage): boolean => /^[1-9]\d{0,29}$/u.test(fan.fanRef);

/** Each fan's name by `fanKey`: a plain object, so an answer with nothing new in it draws nothing. */
type Names = Readonly<Record<string, KnownFan>>;

/**
 * The names of a few fans (`pageFanCard`, one read each, long cached): a held send carries the number only, a question
 * sometimes. A fan Hub does not know, or a read that failed, stays «фан ·4821» — never the 18 digits. The names come
 * together, once the last read has answered: the list is drawn again once, not once for each.
 */
export function useFanNames(fans: readonly FanRefOnPage[]): (fan: FanRefOnPage) => KnownFan | undefined {
  // Only a platform's fan number can be looked up. A question from the ledger may name its fan by a username or a
  // label («общак …»): that row shows the name it came with, and no read is sent for it.
  const unique = [...new Map(fans.filter(isPlatformFanRef).map((fan) => [fanKey(fan), fan])).values()];
  // What stands on the screen while one more fan is read: names already shown never go back to numbers.
  const [shown] = useState<{ names: Names }>(() => ({ names: {} }));
  const together = useCallback((results: UseQueryResult<(KnownFan & { key: string }) | null>[]): Names => {
    if (!results.some((result) => result.isLoading)) {
      shown.names = Object.fromEntries(results.flatMap(({ data }) => (data ? [[data.key, { name: data.name, username: data.username }]] : [])));
    }
    return shown.names;
  }, [shown]);
  const known = useQueries({
    queries: unique.map((fan) => ({
      queryKey: ["decisions", "fan", fan.pageLabel, fan.fanRef] as const,
      queryFn: ({ signal }) => kernel.pageFanCard({ params: { pageLabel: fan.pageLabel, platformUserId: fan.fanRef } }, { signal }),
      staleTime: 30 * 60_000,
      select: (card: KernelOperationResponse<"pageFanCard">): (KnownFan & { key: string }) | null => {
        const account = card.accounts.find((one) => one.fanRef === fan.fanRef) ?? card.accounts[0];
        return account ? { key: fanKey(fan), name: account.displayName ?? null, username: account.username ?? null } : null;
      },
    })),
    combine: together,
  });
  return (fan) => known[fanKey(fan)];
}

/**
 * A held send's resolve (HeldSends.tsx): it says its refusals itself (no global toast) and never repeats by itself. Its
 * matter leaves the lists at once: Hub takes it off only in its next pass, a minute later.
 */
export function useResolveHeldSend() {
  return useMutation({
    meta: { suppressGlobalError: true },
    mutationFn: (input: { pageLabel: string; attemptId: string; body: ClientSendCustodyResolveBody }) =>
      kernel.clientSendCustodyResolve({ params: { pageLabel: input.pageLabel, attemptId: input.attemptId }, body: input.body }),
    onSuccess: (_answer, { attemptId }) => hideRows("matter", (row) => row.x.kind === "send.held" && heldAttemptOf(row.x) === attemptId),
  });
}
