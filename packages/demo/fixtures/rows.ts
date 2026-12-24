import type { KernelOperationKey, KernelOperationResponse } from "@agency_hub_core/contracts";
import type { WbKindName, WireRow } from "@agency_hub_core/shared";

import { isDemoReply, type DemoHandlers, type DemoRequest } from "../core.ts";
import { DEMO_PAGES } from "../world.ts";

/** The rows of some kinds, as this reader has them (workboard-rows.ts puts the areas' together). */
export type DemoRows = { [Kind in WbKindName]?: (request: DemoRequest) => Omit<WireRow<Kind>, "k" | "r">[] };

/**
 * What the demo already answers this reader: the rows are made of it, so a screen shows one agency on both roads and there is
 * no second copy of it to keep. Null — refused, as Hub refuses the reader: they have no such rows.
 */
export function answerOf<Key extends KernelOperationKey>(
  handlers: DemoHandlers, operation: Key, request: DemoRequest, query: Record<string, string> = {}, params: Record<string, string> = {},
): KernelOperationResponse<Key> | null {
  const answer = handlers[operation]?.({ ...request, params, query, body: null });
  if (answer === undefined) throw new Error(`demo: the rows are made of ${operation}, and it has no answer`);
  return isDemoReply(answer) ? null : answer as KernelOperationResponse<Key>;
}

export const pageIdOf = (label: string): number => DEMO_PAGES.find((page) => page.label === label)!.id;
