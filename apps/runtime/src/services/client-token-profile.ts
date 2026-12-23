import { CLIENT_TOKEN_PROFILES, type ClientTokenProfile } from "@agency_hub_core/contracts";

/**
 * How the captures of a client's own device token are journaled. The profile is read off the token row into
 * `HumanAuthPrincipal.clientProfile`; the request never names it.
 */

/** The capture kinds a token of this profile may send; anything else refuses the whole batch. */
export function clientTokenIngestKinds(profile: ClientTokenProfile): readonly string[] {
  return CLIENT_TOKEN_PROFILES[profile].ingestKinds;
}

// The header a profile's client names its version with, as the capture lane's
// producer rule spells it: H-12a's `ingestProducerForClientVersion` maps the
// same /^chat-extension\/(.+)$/ to `chat-extension@$1` for a full token.
const PROFILE_CLIENT_VERSION: Record<ClientTokenProfile, RegExp> = {
  "chat-extension": /^chat-extension\/(.+)$/,
};

/**
 * The producer such a token's captures journal under: decided by the
 * profile, not by the header. `<profile>@<v>` for an `x-client-version` of
 * `<profile>/<v>` (v as sent, any length), otherwise `<profile>@unknown`.
 * On a `chat-extension/<v>` header this is exactly the stamp H-12a gives a full
 * token (branch client/ingest-producer-chat-extension), so one client's facts
 * never split across two producers. tests/client-token-scopes.test.ts holds the
 * two equal as soon as both are on main, in either merge order; the second to
 * land then makes this delegate to that rule, leaving one implementation.
 */
export function clientTokenIngestProducer(profile: ClientTokenProfile, clientVersion: string | null): string {
  const version = clientVersion === null ? undefined : PROFILE_CLIENT_VERSION[profile].exec(clientVersion)?.[1];
  return version === undefined ? `${profile}@unknown` : `${profile}@${version}`;
}
