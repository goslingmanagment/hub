import type { ClientSendCustodyListItem } from "@agency_hub_core/contracts";
import type { ClientSendCustodyListRow } from "@agency_hub_core/db";

/** A send of the list as the screens get it. No text of a message: the custody tables hold none. */
export function heldSendItem(item: ClientSendCustodyListRow): ClientSendCustodyListItem {
  return {
    attemptId: item.attemptId,
    pageLabel: item.pageLabel,
    fanRef: item.fanRef,
    userId: item.userId,
    username: item.username,
    instanceId: item.instanceId,
    purpose: item.purpose,
    state: item.state,
    generationRef: item.generationRef,
    variant: item.variant,
    partIndex: item.partIndex,
    partCount: item.partCount,
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
    ticketExpiresAt: item.ticketExpiresAt?.toISOString() ?? null,
    greeting: {
      state: item.greeting ? "confirmed" : "none",
      at: item.greeting?.at.toISOString() ?? null,
      source: item.greeting?.source ?? null,
      firstPartIsThisAttempt: item.greeting?.firstPartIsThisAttempt ?? false,
    },
    resolution: item.resolution && {
      outcome: item.resolution.outcome,
      at: item.resolution.at.toISOString(),
      userId: item.resolution.userId,
      username: item.resolution.username,
      note: item.resolution.note,
      platformMessageId: item.resolution.platformMessageId,
    },
  };
}
