import { FANSLY_VERIFIED_WRITE_ROUTES } from "./publish.ts";
import type { FanslyContractResult, FanslyWireSpecFor } from "./types.ts";

// The page management routes (docs/plans/2026-12-10-page-management): what Hub sends to change the face of a page —
// its display name and bio, its profile tags, its automated messages, its tiers' words and order, its walls and their
// order, its pins. Each is a POST of a JSON body built of parameters Hub decides, exactly as the site's own form sends
// it: the paths, bodies and key order were captured live on the agency's test model through the site's buttons
// (fansly-manage-contract.md, 2026-12-10); the synthetic golden bodies are tests/fixtures/fansly-manage/golden.json.
//
// Every route here goes under the page's third permission, `manage` (the page's browser, protocol minor 11), and the
// page's browser lets one go only when its body agrees with the fresh read it saw itself (its Read Memo): a tier's
// prices and plans, a profile's avatar, a rule's price — whatever the route must not change — are what Fansly
// answered a moment before. A route is sent only once listed in `FANSLY_VERIFIED_WRITE_ROUTES` (publish.ts).
//
// Not here, on purpose: a published post's edit and its walls (`/post/{id}/edit`, `/wall/postedit`) — not captured
// on a post with a wall, a pin and a reply restriction, so closed by their absence; deletions of walls, tiers and
// automated messages; prices, plans, promotions; the username, avatar, banner, socials.

/** A display name at most, in characters (Hub's own bound; the site's form sets none we saw). */
export const FANSLY_DISPLAY_NAME_MAX = 64;
/** A bio at most, in characters (Hub's own bound). */
export const FANSLY_ABOUT_MAX = 2000;
/** A profile tag at most, in characters (Hub's own bound). */
export const FANSLY_TAG_MAX = 64;
/** A wall's name at most (the site cuts a new FYP wall's name at 32). */
export const FANSLY_WALL_NAME_MAX = 32;
/** A tier's name at most, in characters (Hub's own bound). */
export const FANSLY_TIER_NAME_MAX = 120;
/** A tier's benefit at most, and how many (Hub's own bounds). */
export const FANSLY_TIER_BENEFIT_MAX = 300;
export const FANSLY_TIER_BENEFITS_MAX = 20;
/** An automated message's text at most, in characters (Hub's own bound). */
export const FANSLY_AUTOMATED_CONTENT_MAX = 5000;
/** An automated message's delay at most: 30 minutes (Hub's own bound), in milliseconds — the wire's unit. */
export const FANSLY_AUTOMATED_DELAY_MAX_MS = 1_800_000;
/** An automated message's cooldown at most: 7 days (Hub's own bound), in milliseconds. */
export const FANSLY_AUTOMATED_COOLDOWN_MAX_MS = 604_800_000;
/** The triggers Hub sets (the contract §2.4): 0 — off, 3 — a new follower, 15 — a new subscriber. */
export const FANSLY_MANAGED_TRIGGERS = [0, 3, 15] as const;
export type FanslyManagedTrigger = (typeof FANSLY_MANAGED_TRIGGERS)[number];
/** A profile tag's content type (the contract §2.3): a tag of the account itself. */
export const FANSLY_PROFILE_TAG_CONTENT_TYPE = 12000;
/** A pin's move (the contract §2.7): 1 — up, 2 — down. */
export const FANSLY_PIN_DIRECTION = { up: 1, down: 2 } as const;

/** An id of a Fansly object in a path or a body: digits only (a snowflake). */
export const FANSLY_ID = /^[0-9]{1,30}$/;

export type FanslyManageWireId =
  | "manage.display_name"
  | "manage.profile_bio"
  | "manage.tag_add"
  | "manage.tag_delete"
  | "manage.automated_create"
  | "manage.automated_edit"
  | "manage.tier_edit"
  | "manage.tier_order"
  | "manage.wall_save"
  | "manage.wall_order"
  | "manage.pin_add"
  | "manage.pin_move"
  | "manage.pin_remove";

export const FANSLY_MANAGE_WIRE_IDS: readonly FanslyManageWireId[] = [
  "manage.display_name",
  "manage.profile_bio",
  "manage.tag_add",
  "manage.tag_delete",
  "manage.automated_create",
  "manage.automated_edit",
  "manage.tier_edit",
  "manage.tier_order",
  "manage.wall_save",
  "manage.wall_order",
  "manage.pin_add",
  "manage.pin_move",
  "manage.pin_remove",
];

export function isFanslyManageWireId(id: string): id is FanslyManageWireId {
  return (FANSLY_MANAGE_WIRE_IDS as readonly string[]).includes(id);
}

/** An attachment of an automated message as Fansly reads it back (`{contentType, contentId}`). */
export interface FanslyTemplateAttachment {
  contentType: number;
  contentId: string;
}

/** A plan of a tier as Fansly reads it back; Hub sends it as it is, with `uses: 0` (the contract §2.5). */
export interface FanslyTierPlan {
  id: string;
  status: number;
  billingCycle: number;
  price: number;
  useAmounts: number;
  promos: readonly unknown[];
}

/** A tier as Hub sends it back: every field from the fresh read, only the words and the colour Hub's. */
export interface FanslyManagedTier {
  accountId: string;
  name: string;
  color: string;
  price: number;
  pos: number;
  maxSubscribers: number;
  subscriptionBenefits: readonly string[];
  includedTierIds: readonly string[];
  plans: readonly FanslyTierPlan[];
}

export interface FanslyManageParams {
  "manage.display_name": { accountId: string; displayName: string };
  /** The bio of a profile with no socials and no badges (the contract §2.2): the rest from the fresh read. */
  "manage.profile_bio": { avatarId: string; bannerId: string; about: string; location: string };
  "manage.tag_add": { accountId: string; tag: string };
  "manage.tag_delete": { tagId: string };
  /** A rule is created off (`triggerType` 0) and switched on by an edit (the contract §2.4). */
  "manage.automated_create": { delayMs: number; content: string };
  "manage.automated_edit": {
    id: string;
    accountId: string;
    triggerType: FanslyManagedTrigger;
    /** "" — no filter (as read back), null — any tier, or one tier's id (trigger 15 only). */
    triggerMetadata: { kind: "none" } | { kind: "any_tier" } | { kind: "tier"; tierId: string };
    delayMs: number;
    cooldownMs: number;
    templateType: number;
    attachments: readonly FanslyTemplateAttachment[];
    content: string;
  };
  "manage.tier_edit": { tierId: string; tier: FanslyManagedTier };
  "manage.tier_order": { tierIds: readonly string[] };
  /** A wall created (`wallId` null) or edited: its description and metadata as read, verbatim. */
  "manage.wall_save": { wallId: string | null; accountId: string; name: string; description: string; metadata: string; private: 0 | 1 };
  "manage.wall_order": { wallIds: readonly string[] };
  "manage.pin_add": { postId: string; wallId: string };
  "manage.pin_move": { postId: string; wallId: string; direction: 1 | 2 };
  "manage.pin_remove": { postId: string; wallId: string };
}

function fail(name: string, why: string): never {
  throw new RangeError(`Fansly page management parameter ${name} ${why}`);
}

function id(name: string, value: string): string {
  if (typeof value !== "string" || !FANSLY_ID.test(value)) fail(name, "is not an id of digits");
  return value;
}

function ids(name: string, values: readonly string[]): string[] {
  if (!Array.isArray(values) || values.length === 0) fail(name, "takes at least one id");
  const out = values.map((value, index) => id(`${name}[${index}]`, value));
  if (new Set(out).size !== out.length) fail(name, "names an id twice");
  return out;
}

function text(name: string, value: string, max: number, options: { blank?: boolean } = {}): string {
  if (typeof value !== "string") fail(name, "is not text");
  if (!options.blank && value.trim().length === 0) fail(name, "is blank");
  if ([...value].length > max) fail(name, `is over ${max} characters`);
  return value;
}

function int(name: string, value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(name, `is not an integer in ${min}..${max} (got ${value})`);
  return value;
}

function trigger(value: number): FanslyManagedTrigger {
  if (!(FANSLY_MANAGED_TRIGGERS as readonly number[]).includes(value)) fail("triggerType", `is not one Hub sets (got ${value})`);
  return value as FanslyManagedTrigger;
}

/** `triggerMetadata` as the site writes it: "" (no filter), null (any tier), or the JSON text of one tier's id. */
export function fanslyTriggerMetadata(trigger: FanslyManagedTrigger, metadata: FanslyManageParams["manage.automated_edit"]["triggerMetadata"]): string | null {
  switch (metadata.kind) {
    case "none":
      return "";
    case "any_tier":
      if (trigger !== 15) fail("triggerMetadata", "names tiers on a trigger other than a new subscriber");
      return null;
    case "tier":
      if (trigger !== 15) fail("triggerMetadata", "names a tier on a trigger other than a new subscriber");
      return JSON.stringify({ subscriptionTierId: id("triggerMetadata.tierId", metadata.tierId) });
  }
}

function journalFirst(response: unknown): FanslyContractResult<unknown> {
  return { ok: true, value: response };
}

const noQuery = () => ({});

function spec<I extends FanslyManageWireId>(value: Omit<FanslyWireSpecFor<I>, "writeContract" | "credentials" | "host" | "method" | "legacyOperation" | "query" | "parse">): FanslyWireSpecFor<I> {
  return {
    credentials: "session",
    host: "api",
    method: "POST",
    legacyOperation: null,
    query: noQuery,
    parse: journalFirst,
    // THE switch (publish.ts): a route is sent only once listed verified.
    writeContract: (FANSLY_VERIFIED_WRITE_ROUTES as readonly string[]).includes(value.id) ? "verified" : "unverified",
    ...value,
  } as FanslyWireSpecFor<I>;
}

export const FANSLY_MANAGE_WIRE_SPECS: { readonly [I in FanslyManageWireId]: FanslyWireSpecFor<I> } = {
  // The contract §2.1: the account settings' one input, its data a JSON text inside the JSON.
  "manage.display_name": spec({
    id: "manage.display_name",
    kind: "manage_display_name",
    endpointTemplate: "/account/settings",
    path: () => "/account/settings",
    body: (p) => ({
      accountId: id("accountId", p.accountId),
      categories: [{
        name: "account",
        inputs: [{ type: 1, name: "displayName", data: JSON.stringify({ key: "displayName", value: text("displayName", p.displayName, FANSLY_DISPLAY_NAME_MAX) }) }],
      }],
    }),
  }),
  // The contract §2.2: the whole profile, `accountId` empty, nothing in socials and badges.
  "manage.profile_bio": spec({
    id: "manage.profile_bio",
    kind: "manage_profile",
    endpointTemplate: "/profile",
    path: () => "/profile",
    body: (p) => ({
      accountId: "",
      avatarId: p.avatarId === "" ? "" : id("avatarId", p.avatarId),
      bannerId: p.bannerId === "" ? "" : id("bannerId", p.bannerId),
      about: text("about", p.about, FANSLY_ABOUT_MAX, { blank: true }),
      location: text("location", p.location, 200, { blank: true }),
      socials: [],
      badges: [],
    }),
  }),
  // The contract §2.3.
  "manage.tag_add": spec({
    id: "manage.tag_add",
    kind: "manage_tag_add",
    endpointTemplate: "/contentdiscovery/tags",
    path: () => "/contentdiscovery/tags",
    body: (p) => {
      const tag = text("tag", p.tag, FANSLY_TAG_MAX);
      if (tag !== tag.trim()) fail("tag", "is padded");
      return { contentId: id("accountId", p.accountId), contentType: FANSLY_PROFILE_TAG_CONTENT_TYPE, tag };
    },
  }),
  "manage.tag_delete": spec({
    id: "manage.tag_delete",
    kind: "manage_tag_delete",
    endpointTemplate: "/contentdiscovery/tags/delete",
    path: () => "/contentdiscovery/tags/delete",
    body: (p) => ({ tagId: id("tagId", p.tagId) }),
  }),
  // The contract §2.4: created off, no cooldown, no filter; the answer names no id.
  "manage.automated_create": spec({
    id: "manage.automated_create",
    kind: "manage_automated_create",
    endpointTemplate: "/message/automated",
    path: () => "/message/automated",
    body: (p) => ({
      id: null,
      accountId: null,
      delay: int("delayMs", p.delayMs, 0, FANSLY_AUTOMATED_DELAY_MAX_MS),
      triggerType: 0,
      messageTemplate: { content: text("content", p.content, FANSLY_AUTOMATED_CONTENT_MAX), attachments: [] },
    }),
  }),
  "manage.automated_edit": spec({
    id: "manage.automated_edit",
    kind: "manage_automated_edit",
    endpointTemplate: "/message/automated/edit",
    path: () => "/message/automated/edit",
    body: (p) => {
      const triggerType = trigger(p.triggerType);
      const attachments = p.attachments.map((item, index) => ({
        messageId: null,
        pos: index,
        contentId: id(`attachments[${index}].contentId`, item.contentId),
        contentType: int(`attachments[${index}].contentType`, item.contentType, 1, 1_000_000),
      }));
      return {
        id: id("id", p.id),
        accountId: id("accountId", p.accountId),
        triggerType,
        triggerMetadata: fanslyTriggerMetadata(triggerType, p.triggerMetadata),
        delay: int("delayMs", p.delayMs, 0, FANSLY_AUTOMATED_DELAY_MAX_MS),
        cooldown: int("cooldownMs", p.cooldownMs, 0, FANSLY_AUTOMATED_COOLDOWN_MAX_MS),
        messageTemplate: {
          type: int("templateType", p.templateType, 1, 1_000),
          attachments,
          likes: [],
          content: text("content", p.content, FANSLY_AUTOMATED_CONTENT_MAX, { blank: attachments.length > 0 }),
        },
      };
    },
  }),
  // The contract §2.5: the whole tier as read, `maxSubscribersReached` false, `options` empty, each plan with `uses` 0.
  "manage.tier_edit": spec({
    id: "manage.tier_edit",
    kind: "manage_tier_edit",
    endpointTemplate: "/subscriptions/tiers/:tierId",
    path: (p) => `/subscriptions/tiers/${id("tierId", p.tierId)}`,
    body: (p) => {
      const t = p.tier;
      const benefits = t.subscriptionBenefits.map((item, index) => text(`subscriptionBenefits[${index}]`, item, FANSLY_TIER_BENEFIT_MAX));
      if (benefits.length > FANSLY_TIER_BENEFITS_MAX) fail("subscriptionBenefits", `has over ${FANSLY_TIER_BENEFITS_MAX} items`);
      if (!/^#[0-9A-Fa-f]{6}$/.test(t.color)) fail("color", "is not #RRGGBB");
      if (t.plans.length === 0) fail("plans", "is empty");
      return {
        id: id("tierId", p.tierId),
        accountId: id("accountId", t.accountId),
        name: text("name", t.name, FANSLY_TIER_NAME_MAX),
        color: t.color,
        price: int("price", t.price, 0, Number.MAX_SAFE_INTEGER),
        pos: int("pos", t.pos, 0, 1000),
        maxSubscribers: int("maxSubscribers", t.maxSubscribers, 0, Number.MAX_SAFE_INTEGER),
        maxSubscribersReached: false,
        subscriptionBenefits: benefits,
        includedTierIds: t.includedTierIds.map((item, index) => id(`includedTierIds[${index}]`, item)),
        options: [],
        plans: t.plans.map((plan, index) => {
          if (plan.promos.length > 0) fail(`plans[${index}].promos`, "is not empty: a plan with promotions is not captured");
          return {
            id: id(`plans[${index}].id`, plan.id),
            status: int(`plans[${index}].status`, plan.status, 0, 100),
            billingCycle: int(`plans[${index}].billingCycle`, plan.billingCycle, 1, 10_000),
            price: int(`plans[${index}].price`, plan.price, 0, Number.MAX_SAFE_INTEGER),
            useAmounts: int(`plans[${index}].useAmounts`, plan.useAmounts, 0, Number.MAX_SAFE_INTEGER),
            uses: 0,
            promos: [],
          };
        }),
      };
    },
  }),
  // The contract §2.5: a bare array of every tier's id in the new order.
  "manage.tier_order": spec({
    id: "manage.tier_order",
    kind: "manage_tier_order",
    endpointTemplate: "/subscriptions/tiers/order",
    path: () => "/subscriptions/tiers/order",
    body: (p) => ids("tierIds", p.tierIds),
  }),
  // The contract §2.6: a wall created (`id` null) or edited, by the same path.
  "manage.wall_save": spec({
    id: "manage.wall_save",
    kind: "manage_wall_save",
    endpointTemplate: "/wall/create",
    path: () => "/wall/create",
    body: (p) => {
      const name = text("name", p.name, FANSLY_WALL_NAME_MAX);
      if (name !== name.trim()) fail("name", "is padded");
      if (p.private !== 0 && p.private !== 1) fail("private", "is not 0 or 1");
      if (typeof p.description !== "string" || typeof p.metadata !== "string") fail("description", "or metadata is not text");
      return { id: p.wallId === null ? null : id("wallId", p.wallId), accountId: id("accountId", p.accountId), name, description: p.description, metadata: p.metadata, private: p.private };
    },
  }),
  "manage.wall_order": spec({
    id: "manage.wall_order",
    kind: "manage_wall_order",
    endpointTemplate: "/wall/editorder",
    path: () => "/wall/editorder",
    body: (p) => ({ wallOrder: ids("wallIds", p.wallIds) }),
  }),
  // The contract §2.7.
  "manage.pin_add": spec({
    id: "manage.pin_add",
    kind: "manage_pin_add",
    endpointTemplate: "/profile/pinned",
    path: () => "/profile/pinned",
    body: (p) => ({ postId: id("postId", p.postId), pos: 0, wallId: id("wallId", p.wallId) }),
  }),
  "manage.pin_move": spec({
    id: "manage.pin_move",
    kind: "manage_pin_move",
    endpointTemplate: "/profile/pinned/update",
    path: () => "/profile/pinned/update",
    body: (p) => {
      if (p.direction !== 1 && p.direction !== 2) fail("direction", "is not 1 or 2");
      return { postId: id("postId", p.postId), direction: p.direction, wallId: id("wallId", p.wallId) };
    },
  }),
  "manage.pin_remove": spec({
    id: "manage.pin_remove",
    kind: "manage_pin_remove",
    endpointTemplate: "/profile/pinned/remove",
    path: () => "/profile/pinned/remove",
    body: (p) => ({ postId: id("postId", p.postId), wallId: id("wallId", p.wallId) }),
  }),
};
