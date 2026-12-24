import { clearAvatars, observeAvatar, observeAvatars, type Database } from "@agency_hub_core/db";

import { isOnlyFansAvatarUrl } from "../egress/avatar-download.ts";
import { asRecord } from "../ofapi-payloads.ts";

// What OnlyFans' answers say of avatars: whose picture is at which address now. Nothing is asked of OnlyFans here: the
// answers come for other reasons (the fans' account check, the accounts' roster), and the worker downloads the pictures.

/** The address a picture is known by, as OnlyFans names it; null — not one Hub may ask for. */
export function onlyFansAvatarRef(value: unknown): string | null {
  const url = typeof value === "string" ? URL.parse(value.trim()) : null;
  return url !== null && isOnlyFansAvatarUrl(url) ? url.href : null;
}

/**
 * A profile's picture: its address, `none` — the profile says there is no picture, or null — it says nothing. A deleted or
 * blocked account's stub and a profile without its name are no word about the picture; neither is a missing field.
 */
export function onlyFansProfileAvatar(profile: Record<string, unknown>): { ref: string } | "none" | null {
  const thumb = asRecord(profile.avatarThumbs)?.c144;
  const ref = onlyFansAvatarRef(thumb) ?? onlyFansAvatarRef(profile.avatar);
  if (ref !== null) return { ref };
  const whole = profile.isDeleted !== true && profile.isBlocked !== true
    && typeof profile.username === "string" && profile.username.trim() !== "";
  return whole && isNothing(profile.avatar) && (thumb === undefined || isNothing(thumb)) ? "none" : null;
}

const isNothing = (value: unknown) => value === null || value === "";

/** The faces of the fans whose profiles one answer returned, by its own keys. A fan it left out is not among them. */
export async function takeOnlyFansFanAvatars(
  db: Database, input: { fans: readonly { fanId: number; profile: Record<string, unknown> }[]; answeredAt: Date },
): Promise<{ observed: number; cleared: number }> {
  const said = input.fans.map(({ fanId, profile }) => ({ fanId, avatar: onlyFansProfileAvatar(profile) }));
  const observed = await observeAvatars(db, said.flatMap(({ fanId, avatar }) =>
    (avatar === null || avatar === "none" ? [] : [{ fanId, sourceRef: avatar.ref, observedAt: input.answeredAt }])));
  const cleared = await clearAvatars(db, said.flatMap(({ fanId, avatar }) => (avatar === "none" ? [{ fanId, observedAt: input.answeredAt }] : [])));
  return { observed: observed.length, cleared };
}

/** A page's own picture, as the roster or its metadata has it. No address, or one Hub may not ask for: nothing changes. */
export async function takeOnlyFansPageAvatar(db: Database, input: { pageId: number; avatarUrl: unknown; seenAt: Date }): Promise<boolean> {
  const sourceRef = onlyFansAvatarRef(input.avatarUrl);
  if (sourceRef === null) return false;
  return await observeAvatar(db, { pageId: input.pageId, sourceRef, observedAt: input.seenAt }) !== null;
}
