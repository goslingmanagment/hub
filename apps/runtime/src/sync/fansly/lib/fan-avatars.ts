import { clearAvatars, observeAvatars, upsertDemand, type AvatarOwner, type Database } from "@agency_hub_core/db";

import { cloudFrontExpiry } from "../../../services/ai-media-describe/fansly-source.ts";
import { demandToUpsert, type ApplyInput } from "../../engine/resource.ts";
import { fanslyResourceSpec } from "../registry.ts";
import { AVATAR_FETCH_KEY, avatarSubject } from "../resources/avatar.ts";
import { isMediaLookImageUrl } from "../resources/media-look.ts";
import { recordOf } from "./values.ts";

// Whose picture a Fansly profile shows, and where it can be fetched right now. The address is signed and lives a week; it
// is read from the answer in memory only: the journal keeps the profile without signatures
// (./cdn-tokens.ts), so an answer applied from the journal names the picture and asks for nothing. The next read of the
// profile does.

/** Fansly's blurred copy of a picture. */
const BLURRED_VARIANT_TYPE = "3";
/** The size Hub keeps (services/avatars/image.ts). */
const WANTED_EDGE_PX = 128;
/** The request waits for the page's turn: an address about to expire is not worth one. */
const EXPIRY_MARGIN_MS = 60 * 60_000;
const SIGNATURE_KEYS = ["Expires", "Key-Pair-Id", "Policy", "Signature"] as const;

/**
 * The avatar a full profile shows: Fansly's id of it, `none` — the profile has no avatar, or null — it cannot be told (a
 * shape Hub does not know).
 */
export function fanslyAvatarRef(account: unknown): string | null {
  const avatar = recordOf(account).avatar;
  if (avatar === undefined || avatar === null) return "none";
  const id = recordOf(avatar).id;
  return typeof id === "string" && /^[0-9]{1,32}$/.test(id) ? id : null;
}

/**
 * The address to fetch: the smallest picture that covers 128 px, else the largest one, else the original; never the
 * blurred copy, a video or a playlist, an unsigned address or one that expires within the hour. Null — none of them.
 */
export function pickFanslyAvatarUrl(avatar: unknown, now: Date): string | null {
  const original = recordOf(avatar);
  const variants = (Array.isArray(original.variants) ? original.variants : []).map(recordOf)
    .filter((variant) => String(variant.type) !== BLURRED_VARIANT_TYPE)
    .flatMap((variant) => {
      const url = imageUrl(variant, now);
      return url === null ? [] : [{ url, edge: Math.min(edgeOf(variant.width), edgeOf(variant.height)) }];
    })
    .sort((left, right) => left.edge - right.edge);
  return (variants.find(({ edge }) => edge >= WANTED_EDGE_PX) ?? variants.at(-1))?.url ?? imageUrl(original, now);
}

const edgeOf = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** A picture's own signed address, good for a while yet. */
function imageUrl(node: Record<string, unknown>, now: Date): string | null {
  if (typeof node.mimetype !== "string" || !node.mimetype.startsWith("image/")) return null;
  const location = recordOf(Array.isArray(node.locations) ? node.locations[0] : null);
  const url = typeof location.location === "string" ? URL.parse(location.location) : null;
  if (url === null || !isMediaLookImageUrl(url)) return null;
  // The signature stands in the address, or beside it. It is added as it is: `URLSearchParams` would write the address anew.
  const metadata = recordOf(location.metadata);
  const beside = SIGNATURE_KEYS.flatMap((key) => {
    const value = metadata[key];
    return url.searchParams.has(key) || (typeof value !== "string" && typeof value !== "number") ? [] : [`${key}=${encodeURIComponent(value)}`];
  });
  if (beside.length > 0) url.search = [url.search.slice(1), ...beside].filter((part) => part !== "").join("&");
  if (!url.searchParams.has("Signature") || !url.searchParams.has("Key-Pair-Id")) return null;
  const expiry = cloudFrontExpiry(url.href);
  return expiry === null || expiry.getTime() - EXPIRY_MARGIN_MS <= now.getTime() ? null : url.href;
}

/**
 * The faces of the accounts one answer returned: kept as the platform's word of now, and what Hub has no picture of is
 * asked for. Only whole profiles come here, and only the accounts returned: an account left out says nothing.
 */
export async function takeFanslyAvatars(
  tx: Database,
  input: Pick<ApplyInput, "pageId" | "now" | "page" | "secrets" | "observation"> & { resource: string },
  accounts: readonly { owner: AvatarOwner; account: unknown }[],
): Promise<{ asked: number }> {
  const observedAt = input.observation.receivedAt;
  const said = accounts.map((one) => ({ ...one, ref: fanslyAvatarRef(one.account) }));
  await clearAvatars(tx, said.flatMap(({ owner, ref }) => (ref === "none" ? [{ ...owner, observedAt }] : [])));
  const observed = await observeAvatars(tx, said.flatMap(({ owner, ref }) =>
    (ref === null || ref === "none" ? [] : [{ ...owner, sourceRef: ref, observedAt }])));

  let asked = 0;
  const spec = fanslyResourceSpec(AVATAR_FETCH_KEY);
  if (spec === null || input.secrets == null) return { asked };
  const accountOf = new Map(said.map(({ owner, account }) => [owner.fanId ?? `page:${owner.pageId}`, account]));
  for (const { id, fanId, pageId, sourceRef, wanted } of observed) {
    if (!wanted) continue;
    const url = pickFanslyAvatarUrl(recordOf(accountOf.get(fanId ?? `page:${pageId}`)).avatar, input.now);
    if (url === null) continue;
    const upsert = demandToUpsert(
      { resource: AVATAR_FETCH_KEY, subject: avatarSubject({ avatarId: id, sourceRef }), demand: { reason: `apply:${input.resource}` } },
      spec, { pageId: input.pageId, now: input.now, page: input.page },
    );
    // Switched off for the page.
    if (upsert === null) return { asked };
    const queued = await upsertDemand(tx, { ...upsert, secretParams: input.secrets.seal({ url }), createOnly: true });
    if (queued.created) asked += 1;
  }
  return { asked };
}
