import { createHash } from "node:crypto";

import { getOfapiKeyDeclaration, type Database } from "@agency_hub_core/db";
import type { AppConfig, PublicationLock } from "@agency_hub_core/shared";

import { loadEffectiveConfig } from "./effective-config.ts";

// Why Hub sends no post or story to OnlyFans, in one place: the draft's check
// (publications.ts) refuses an approval by it, the minutely sender
// (publications-onlyfans.ts) writes it on what was approved before, the
// settings name it beside the page. A vault album has its own switch and key
// capability (publications-onlyfans-vault-hold.ts).

/** What the owner set for OnlyFans posts: the switches and the declared scope of Hub's OnlyFansAPI key. */
export interface OnlyfansSending {
  publishingEnabled: boolean;
  onlyfansEnabled: boolean;
  /** The key's declared capabilities; null: none declared, nothing refused (ofapi-vendor-usage.ts). */
  keyCapabilities: readonly string[] | null;
}

export async function readOnlyfansSending(app: { db: Database; config: AppConfig }): Promise<OnlyfansSending> {
  const config = await loadEffectiveConfig(app.db, app.config);
  const declaration = app.config.ofapiApiKey
    ? await getOfapiKeyDeclaration(app.db, createHash("sha256").update(app.config.ofapiApiKey).digest("hex"))
    : null;
  return {
    publishingEnabled: config.publishingEnabled === true,
    onlyfansEnabled: config.publishingOnlyfansEnabled === true,
    keyCapabilities: declaration?.capabilities ?? null,
  };
}

/**
 * The lock an OnlyFans post or story meets on any page, or null. The key needs
 * `commands` for the post itself and `uploads` for its new files, as every
 * request is checked before it leaves (ofapiAcceptedCapabilities).
 */
export function onlyfansPostLock(sending: OnlyfansSending, post: { newFiles: boolean }): PublicationLock | null {
  if (!sending.publishingEnabled) return "publishing_off";
  if (!sending.onlyfansEnabled) return "onlyfans_posts_off";
  if (sending.keyCapabilities === null) return null;
  if (!sending.keyCapabilities.includes("commands")) return "key_scope_no_posts";
  if (post.newFiles && !sending.keyCapabilities.includes("uploads")) return "key_scope_no_uploads";
  return null;
}

/** Why nothing approved of a page goes out now, or null: the platform's lock first, then the page's own switch. */
export function pagePublishingLock(
  page: { platform: string },
  settings: { enabled: boolean; autostoppedAt: Date | null },
  sending: OnlyfansSending,
): PublicationLock | null {
  const lock = page.platform === "onlyfans"
    ? onlyfansPostLock(sending, { newFiles: true })
    : sending.publishingEnabled ? null : "publishing_off";
  return lock ?? (settings.enabled && settings.autostoppedAt === null ? null : "page_publishing_off");
}
