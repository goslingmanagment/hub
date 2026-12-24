import { potDetailBuilder, potsListBuilder } from "@agency_hub_core/shared";
import { kernel } from "@/shared/hub";
import { useAnswer, useAnswerOrAsk } from "@/shared/rows/useBuilt";

/** «Деньги → Общаки»: the list and one pot, the owner's. */

const ALL = {};

export const usePots = (enabled: boolean) => useAnswer(potsListBuilder, enabled ? ALL : null);

/** Hub is asked for a day nothing can be posted for: whose money it was no row says. */
export function usePot(potId: number, day: string) {
  return useAnswerOrAsk(potDetailBuilder, { potId, day }, {
    queryKey: ["pot", potId, day], queryFn: ({ signal }) => kernel.potDetail({ params: { potId }, query: { day } }, { signal }),
  });
}
