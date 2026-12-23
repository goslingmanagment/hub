import type { FanSourceBoard } from "@agency_hub_core/contracts";
import { SYNC_STREAM_POLICY, type ReviewedLink, type SourceSync, type SourceTimers } from "@agency_hub_core/db";
import { getDescriptor, parseChatExtensionHostBindings, validateConfigOverride, type WbSourceSyncDoc } from "@agency_hub_core/shared";

import { chatAccount } from "./fan-source-work.ts";

type Freshness = FanSourceBoard["roster"];

function freshness(stream: "dm_conversations" | "fan_identities", at: Date | null, running: boolean, now: number,
  reconcileMinutes = 0): Freshness {
  const policy = SYNC_STREAM_POLICY[stream];
  // A reconciliation may fall on the first scheduler tick after the configured interval.
  const cadenceSeconds = Math.max(policy.cadenceSeconds, Math.ceil(reconcileMinutes * 60));
  const tolerance = policy.queueDelayThresholdMs + (reconcileMinutes ? policy.cadenceSeconds * 1000 : 0);
  const late = at && now - at.getTime() > cadenceSeconds * 1000 + tolerance;
  return { cadenceSeconds, state: late ? "late" : running ? "waiting" : at ? "ready" : "unknown" };
}

/** How fresh a source's list is: the walk of its subscribers, and the check of the page's conversations. Pure. */
export function sourceFreshness(sync: SourceSync, now: Date, reconcileMinutes?: number): Pick<FanSourceBoard, "walkedAt" | "roster" | "dialogs"> {
  return {
    walkedAt: sync.complete?.toISOString() ?? null,
    roster: freshness("fan_identities", sync.complete, sync.pending, now.getTime()),
    dialogs: { ...freshness("dm_conversations", sync.conversations, sync.checking, now.getTime(), reconcileMinutes),
      at: sync.conversations?.toISOString() ?? null },
  };
}

/** A stored setting as the running Hub takes it: one that no longer passes its check is left out for the default. */
function settingOf(key: "ofapiDmReconcileIntervalMinutes" | "chatExtensionHostBindings", stored: unknown): unknown {
  const checked = stored === null ? null : validateConfigOverride(key, stored);
  return checked?.ok === true ? checked.value : getDescriptor(key)!.default;
}

/** All of a source that is read by timer, for its row in Workboard. The settings are the stored ones and the code's: what
 * the process's own environment says of them is not known to the rows. Pure. */
export function sourceSyncOf(link: ReviewedLink, { sync, online, reconcileMinutes, chat }: SourceTimers, now: Date): WbSourceSyncDoc {
  const hosts = parseChatExtensionHostBindings(String(settingOf("chatExtensionHostBindings", chat?.hostBindings ?? null)));
  return {
    chatReady: chat !== null && hosts.ok && chatAccount(link.pageLabel, chat.report, hosts.value, now.getTime()) !== null,
    ...sourceFreshness(sync, now, Number(settingOf("ofapiDmReconcileIntervalMinutes", reconcileMinutes))),
    online: Object.fromEntries([...online].map(([member, at]) => [member, at.toISOString()])),
  };
}
