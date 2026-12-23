/**
 * The clients a device token may be issued to. A client may ask, at password sign-in, for a token bound to its profile;
 * the token stores the profile's NAME (`device_tokens.client_profile`, immutable).
 *
 * What such a token may do is its person's ordinary rights, an owner's as a chatter's (`withoutPassword`,
 * apps/runtime/src/services/auth.ts): it signs in without a password from then on. The capture lane accepts only
 * `ingestKinds` from it, under the profile's own producer.
 */
export const CLIENT_TOKEN_PROFILES = {
  "chat-extension": {
    // `client_health` (H-11b) is never journaled: the capture lane folds it
    // into hourly rollups that hold no user.
    ingestKinds: ["ai_acceptance", "client_health"] as const,
  },
} as const;

export type ClientTokenProfile = keyof typeof CLIENT_TOKEN_PROFILES;

/** The profile names, as the sign-in body and the database CHECK spell them. */
export const CLIENT_TOKEN_PROFILE_NAMES = Object.keys(CLIENT_TOKEN_PROFILES) as readonly ClientTokenProfile[];

export function isClientTokenProfile(value: unknown): value is ClientTokenProfile {
  return typeof value === "string" && Object.hasOwn(CLIENT_TOKEN_PROFILES, value);
}
