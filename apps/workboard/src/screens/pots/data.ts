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

export function usePot(potId: number, day: string) {
  return useAnswer(potDetailBuilder, { potId, day }, {
    queryKey: ["pot", potId, day], queryFn: ({ signal }) => kernel.potDetail({ params: { potId }, query: { day } }, { signal }),
  });
}
