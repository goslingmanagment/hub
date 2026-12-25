import type { CustomOrdersBoardResponse } from "@agency_hub_core/contracts";
import { customOrdersBoardBuilder, type WbBuilder } from "@agency_hub_core/shared";
import { useFramePoll } from "./frame/poll";
import { kernel } from "./hub";
import { useAnswerOrAsk } from "./rows/useBuilt";

/** Every read of the board begins with it (screens/customs/data.ts). */
export const CUSTOMS_KEY = ["customOrders"] as const;

const ALL = {};
const board: WbBuilder<{ pageLabel?: string }, CustomOrdersBoardResponse | null> = customOrdersBoardBuilder;

/** The board of «Кастомы»: every live order the viewer sees. */
export function useCustomBoard() {
  return useAnswerOrAsk(board, ALL, {
    queryKey: [...CUSTOMS_KEY, "all"], queryFn: ({ signal }) => kernel.customOrdersBoard({ query: {} }, { signal }), refetchInterval: useFramePoll(60_000),
  });
}
