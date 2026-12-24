import { useRef } from "react";
import type { PotDetailResponse } from "@agency_hub_core/contracts";
import { potDetailBuilder, potsListBuilder } from "@agency_hub_core/shared";
import { kernel } from "@/shared/hub";
import { useAnswer } from "@/shared/rows/useBuilt";

/**
 * «Деньги → Общаки»: the list and one pot, the owner's. Made of the rows of this tab where they are served, else asked of
 * Hub as before; so is a pot on a day nothing can be posted for, whose participants no row has.
 */

const ALL = {};

export function usePots(enabled: boolean) {
  return useAnswer(potsListBuilder, enabled ? ALL : null, {
    queryKey: ["pots", "list"], queryFn: ({ signal }) => kernel.potsList({ signal }), staleTime: 30_000,
  });
}

/**
 * The money of a past day posted, the rows know its participants no more and Hub is asked for the pot: what was shown of the
 * same pot and day stays until Hub answers, as it does while a pot is read again.
 */
export function usePot(potId: number, day: string) {
  const shown = useRef<{ potId: number; day: string; pot: PotDetailResponse } | null>(null);
  const answer = useAnswer(potDetailBuilder, { potId, day }, {
    queryKey: ["pot", potId, day], queryFn: ({ signal }) => kernel.potDetail({ params: { potId }, query: { day } }, { signal }),
    placeholderData: () => (shown.current?.potId === potId && shown.current.day === day ? shown.current.pot : undefined),
  });
  if (answer.data !== undefined) shown.current = { potId, day, pot: answer.data };
  return answer;
}
