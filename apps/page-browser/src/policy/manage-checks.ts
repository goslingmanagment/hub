// The checks of Hub's management writes (page management, protocol minor 11; docs/plans/2026-12-10-page-management):
// the operator's own word on each body, against what Fansly answered a moment ago (its Read Memo,
// policy/read-memo.ts). The engine derived the body from its own fresh read; this is the second contour, in the
// page's browser, which does not take the engine's word for what Fansly said.
//
// Closed by default. A body passes only when:
//   - it is UTF-8 JSON byte for byte as JSON.stringify writes it (no whitespace, no escape a parse would fold, no
//     repeated key): the bytes that go are the bytes read here;
//   - its keys are exactly its route's, in the site's order (fansly-manage-contract.md), nested ones too — the JSON
//     text inside `/account/settings`' input as well;
//   - what it must not change is what the fresh read says: a tier's id, account, price, position, cap, included
//     tiers and every plan (id, status, cycle, price, amounts, no promotions); a profile's avatar, banner and
//     location, no socials and no badges; a rule's price-free template, its type, its attachments; a wall's
//     description and metadata; the account's own id wherever it is named; the ids it names exist on the page.
// A read missing, from another session or account, or too old ends `memo_stale` (read the page again and derive
// anew); anything else ends `write_refused`.
//
// Not opened here, on purpose: a published post's edit and walls (not captured on a post with a wall, a pin and a
// reply restriction), an automated message with attachments (its edit body not captured), a tier plan with
// promotions, a profile with socials or badges, a wall that is the main or default one.

import { isDeepStrictEqual } from "node:util";

import type { MemoRoute, ReadMemo } from "./read-memo.ts";

export type ManageVerdict =
  | { ok: true; note: string; invalidates: readonly MemoRoute[] }
  | { ok: false; refusal: "memo_stale" | "write_refused"; why: string };

export interface ManageCheckInput {
  route: string;
  /** The write's real URL (its path's id, if any). */
  url: URL;
  body: string;
  memo: ReadMemo;
  sessionFingerprint: string;
  /** The account the live session is confirmed as. */
  accountId: string | null;
  /** How much of a read's term must be left (the request's own limit at `send`, 0 at its release). */
  marginMs: number;
}

const DIGITS = /^[0-9]{1,30}$/;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** Fansly's profile tag content type (a tag of the account itself). */
const PROFILE_TAG = 12000;
const TRIGGERS: ReadonlySet<number> = new Set([0, 3, 15]);
const DELAY_MAX_MS = 1_800_000;
const COOLDOWN_MAX_MS = 604_800_000;
const RULES_MAX = 50;
const WALLS_MAX = 30;

class Refused extends Error {
  readonly refusal: "memo_stale" | "write_refused";

  constructor(refusal: "memo_stale" | "write_refused", why: string) {
    super(why);
    this.refusal = refusal;
  }
}

const refuse = (why: string): never => {
  throw new Refused("write_refused", why);
};

type Json = Record<string, unknown>;

function obj(value: unknown, name: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) refuse(`${name} is no object`);
  return value as Json;
}

function arr(value: unknown, name: string): unknown[] {
  if (!Array.isArray(value)) refuse(`${name} is no list`);
  return value as unknown[];
}

function keys(value: Json, expected: readonly string[], name: string): void {
  const actual = Object.keys(value);
  if (actual.length !== expected.length || actual.some((key, i) => key !== expected[i])) refuse(`${name} has keys ${actual.join(",")}, not ${expected.join(",")}`);
}

function digits(value: unknown, name: string): string {
  if (typeof value !== "string" || !DIGITS.test(value)) refuse(`${name} is no id of digits`);
  return value as string;
}

function textOf(value: unknown, name: string, max: number, blank = false): string {
  if (typeof value !== "string") refuse(`${name} is no text`);
  const text = value as string;
  if (!blank && text.trim() === "") refuse(`${name} is blank`);
  if ([...text].length > max) refuse(`${name} is over ${max} characters`);
  return text;
}

function intIn(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) refuse(`${name} is not an integer in ${min}..${max}`);
  return value as number;
}

function same(a: unknown, b: unknown, name: string): void {
  if (!isDeepStrictEqual(a, b)) refuse(`${name} is not what the fresh read says`);
}

/** The body as JSON, only when it is byte for byte what JSON.stringify writes of it. */
function canonical(body: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(UTF8.decode(Buffer.from(body, "utf8")));
  } catch {
    return refuse("a body that is no JSON");
  }
  if (JSON.stringify(parsed) !== body) refuse("a body not as JSON.stringify writes it (whitespace, an escape or a repeated key)");
  return parsed;
}

/** The ids of a path's id segment (`/subscriptions/tiers/{tierId}`). */
function lastSegment(url: URL): string {
  return url.pathname.split("/").pop() ?? "";
}

interface Ctx {
  memo: ReadMemo;
  sessionFingerprint: string;
  accountId: string;
  marginMs: number;
}

function read(ctx: Ctx, route: MemoRoute, key = "page"): unknown {
  const found = ctx.memo.lookup(route, key, ctx);
  if (!found.ok) throw new Refused("memo_stale", found.why);
  return found.entry.response;
}

function meAccount(ctx: Ctx): Json {
  const me = obj(read(ctx, "account.me"), "account.me");
  const account = obj(me.account, "account.me account");
  if (account.id !== ctx.accountId) refuse("account.me is of another account");
  return account;
}

function listOf(ctx: Ctx, route: MemoRoute): Json[] {
  return arr(read(ctx, route), route).map((item, i) => obj(item, `${route}[${i}]`));
}

function pinsOf(account: Json): Json[] {
  return arr(account.pinnedPosts ?? [], "account.me pinnedPosts").map((item, i) => obj(item, `pinnedPosts[${i}]`));
}

function permutation(sent: unknown[], known: readonly string[], name: string): void {
  const ids = sent.map((id, i) => digits(id, `${name}[${i}]`));
  if (ids.length !== known.length || new Set(ids).size !== ids.length || ids.some((id) => !known.includes(id))) refuse(`${name} is not an order of exactly the page's ${known.length} ids`);
}

type Check = (body: unknown, ctx: Ctx, url: URL) => { note: string; invalidates: readonly MemoRoute[] };

const CHECKS: Readonly<Record<string, Check>> = {
  "manage.display_name": (body, ctx) => {
    const top = obj(body, "body");
    keys(top, ["accountId", "categories"], "body");
    if (top.accountId !== ctx.accountId) refuse("accountId is not the page's");
    const categories = arr(top.categories, "categories");
    if (categories.length !== 1) refuse("not exactly one category");
    const category = obj(categories[0], "categories[0]");
    keys(category, ["name", "inputs"], "categories[0]");
    if (category.name !== "account") refuse("the category is not account");
    const inputs = arr(category.inputs, "inputs");
    if (inputs.length !== 1) refuse("not exactly one input");
    const input = obj(inputs[0], "inputs[0]");
    keys(input, ["type", "name", "data"], "inputs[0]");
    if (input.type !== 1 || input.name !== "displayName") refuse("the input is not the display name");
    const data = obj(canonical(textOf(input.data, "data", 1000)), "data");
    keys(data, ["key", "value"], "data");
    if (data.key !== "displayName") refuse("data names another key");
    textOf(data.value, "displayName", 64);
    const settings = obj(read(ctx, "settings.account"), "settings.account");
    if (settings.accountId !== ctx.accountId) refuse("settings.account is of another account");
    return { note: "the display name", invalidates: ["settings.account", "account.me"] };
  },

  "manage.profile_bio": (body, ctx) => {
    const top = obj(body, "body");
    keys(top, ["accountId", "avatarId", "bannerId", "about", "location", "socials", "badges"], "body");
    const account = meAccount(ctx);
    if (top.accountId !== "") refuse("accountId is not empty, as the site sends it");
    same(top.avatarId, (account.avatar as Json | null | undefined)?.id ?? "", "avatarId");
    same(top.bannerId, (account.banner as Json | null | undefined)?.id ?? "", "bannerId");
    same(top.location, account.location ?? "", "location");
    textOf(top.about, "about", 2000, true);
    if (arr(account.profileSocials ?? [], "profileSocials").length > 0 || arr(account.profileBadges ?? [], "profileBadges").length > 0) refuse("the profile has socials or badges: their form is not captured");
    same(top.socials, [], "socials");
    same(top.badges, [], "badges");
    return { note: "the bio", invalidates: ["account.me"] };
  },

  "manage.tag_add": (body, ctx) => {
    const top = obj(body, "body");
    keys(top, ["contentId", "contentType", "tag"], "body");
    if (top.contentId !== ctx.accountId || top.contentType !== PROFILE_TAG) refuse("not a tag of the page's own profile");
    const tag = textOf(top.tag, "tag", 64);
    if (tag !== tag.trim()) refuse("the tag is padded");
    const tags = listOf(ctx, "discovery.tags").filter((item) => item.contentType === PROFILE_TAG && item.contentId === ctx.accountId);
    if (tags.some((item) => typeof item.tag === "string" && item.tag.toLowerCase() === tag.toLowerCase())) refuse("the profile has this tag already");
    return { note: "a profile tag added", invalidates: ["discovery.tags"] };
  },

  "manage.tag_delete": (body, ctx) => {
    const top = obj(body, "body");
    keys(top, ["tagId"], "body");
    const tagId = digits(top.tagId, "tagId");
    const tag = listOf(ctx, "discovery.tags").find((item) => item.id === tagId);
    if (tag === undefined) refuse("no such tag in the fresh read");
    if (tag!.contentType !== PROFILE_TAG || tag!.contentId !== ctx.accountId) refuse("the tag is not one of the page's own profile");
    return { note: "a profile tag taken off", invalidates: ["discovery.tags"] };
  },

  "manage.automated_create": (body, ctx) => {
    const top = obj(body, "body");
    keys(top, ["id", "accountId", "delay", "triggerType", "messageTemplate"], "body");
    if (top.id !== null || top.accountId !== null) refuse("a create names an id or an account");
    intIn(top.delay, "delay", 0, DELAY_MAX_MS);
    if (top.triggerType !== 0) refuse("a rule is created off (trigger 0) only");
    const template = obj(top.messageTemplate, "messageTemplate");
    keys(template, ["content", "attachments"], "messageTemplate");
    textOf(template.content, "content", 5000);
    same(template.attachments, [], "attachments");
    if (listOf(ctx, "message.automated").length >= RULES_MAX) refuse(`the page has ${RULES_MAX} rules already`);
    return { note: "an automated message created, off", invalidates: ["message.automated"] };
  },

  "manage.automated_edit": (body, ctx) => {
    const top = obj(body, "body");
    keys(top, ["id", "accountId", "triggerType", "triggerMetadata", "delay", "cooldown", "messageTemplate"], "body");
    const id = digits(top.id, "id");
    if (top.accountId !== ctx.accountId) refuse("accountId is not the page's");
    const rule = listOf(ctx, "message.automated").find((item) => item.id === id);
    if (rule === undefined) refuse("no such rule in the fresh read");
    const before = rule!;
    if (before.accountId !== ctx.accountId) refuse("the rule is another account's");
    if (typeof before.triggerType !== "number" || !TRIGGERS.has(before.triggerType)) refuse(`the rule's trigger ${String(before.triggerType)} is not one Hub edits`);
    const trigger = intIn(top.triggerType, "triggerType", 0, 1_000_000);
    if (!TRIGGERS.has(trigger)) refuse(`trigger ${trigger} is not one Hub sets`);
    intIn(top.delay, "delay", 0, DELAY_MAX_MS);
    intIn(top.cooldown, "cooldown", 0, COOLDOWN_MAX_MS);
    const metadata = top.triggerMetadata;
    if (metadata === "" || metadata === null) {
      if (metadata === null && trigger !== 15) refuse("any tier on a trigger other than a new subscriber");
    } else {
      if (trigger !== 15) refuse("a tier filter on a trigger other than a new subscriber");
      const filter = obj(canonical(textOf(metadata, "triggerMetadata", 200)), "triggerMetadata");
      keys(filter, ["subscriptionTierId"], "triggerMetadata");
      const tierId = digits(filter.subscriptionTierId, "subscriptionTierId");
      const tier = listOf(ctx, "subscriptions.tiers").find((item) => item.id === tierId);
      if (tier === undefined) refuse("the tier is not one of the page's");
      if (!arr(tier!.plans ?? [], "plans").some((plan) => obj(plan, "plan").status === 1)) refuse("the tier has no active plan");
    }
    const template = obj(top.messageTemplate, "messageTemplate");
    keys(template, ["type", "attachments", "likes", "content"], "messageTemplate");
    const beforeTemplate = obj(before.messageTemplate, "the rule's messageTemplate");
    if (beforeTemplate.price !== undefined && beforeTemplate.price !== 0 && beforeTemplate.price !== null) refuse("the rule is paid: its price is not Hub's to keep");
    // A rule freshly made by POST /message/automated carries no `type` until its first edit, where the site's composer writes `type: 1`.
    const beforeType = beforeTemplate.type === undefined || beforeTemplate.type === null ? 1 : beforeTemplate.type;
    same(template.type, beforeType, "messageTemplate.type");
    const beforeAttachments = arr(beforeTemplate.attachments ?? [], "the rule's attachments");
    const sentAttachments = arr(template.attachments, "attachments");
    if (sentAttachments.length !== beforeAttachments.length) refuse("attachments cannot be added or removed");
    for (let i = 0; i < beforeAttachments.length; i += 1) {
      const beforeItem = obj(beforeAttachments[i], `the rule's attachment[${i}]`);
      const sentItem = obj(sentAttachments[i], `attachments[${i}]`);
      keys(sentItem, ["messageId", "pos", "contentId", "contentType"], `attachments[${i}]`);
      if (sentItem.messageId !== null) refuse(`attachments[${i}].messageId must be null`);
      if (sentItem.pos !== i) refuse(`attachments[${i}].pos does not match index`);
      same(digits(sentItem.contentId, `attachments[${i}].contentId`), digits(beforeItem.contentId, `the rule's attachment[${i}].contentId`), `attachments[${i}].contentId`);
      same(intIn(sentItem.contentType, `attachments[${i}].contentType`, 1, 1_000_000), intIn(beforeItem.contentType, `the rule's attachment[${i}].contentType`, 1, 1_000_000), `attachments[${i}].contentType`);
    }
    same(template.likes, [], "likes");
    textOf(template.content, "content", 5000);
    return { note: `an automated message edited (trigger ${trigger})`, invalidates: ["message.automated"] };
  },

  "manage.tier_edit": (body, ctx, url) => {
    const top = obj(body, "body");
    keys(top, ["id", "accountId", "name", "color", "price", "pos", "maxSubscribers", "maxSubscribersReached", "subscriptionBenefits", "includedTierIds", "options", "plans"], "body");
    const tierId = digits(lastSegment(url), "the path's tier");
    if (top.id !== tierId) refuse("the body's tier is not the path's");
    const tier = listOf(ctx, "subscriptions.tiers").find((item) => item.id === tierId);
    if (tier === undefined) refuse("no such tier in the fresh read");
    const before = tier!;
    if (top.accountId !== ctx.accountId || before.accountId !== ctx.accountId) refuse("the tier is not the page's");
    textOf(top.name, "name", 120);
    if (typeof top.color !== "string" || !/^#[0-9A-Fa-f]{6}$/.test(top.color)) refuse("color is not #RRGGBB");
    same(top.price, before.price, "price");
    same(top.pos, before.pos, "pos");
    same(top.maxSubscribers, before.maxSubscribers, "maxSubscribers");
    if (top.maxSubscribersReached !== false) refuse("maxSubscribersReached is not false, as the site sends it");
    same(top.includedTierIds, before.includedTierIds, "includedTierIds");
    same(top.options, [], "options");
    if (before.options !== undefined && !isDeepStrictEqual(before.options, [])) refuse("the tier has options: their form is not captured");
    const benefits = arr(top.subscriptionBenefits, "subscriptionBenefits");
    if (benefits.length > 20) refuse("over 20 benefits");
    benefits.forEach((item, i) => textOf(item, `subscriptionBenefits[${i}]`, 300));
    const plans = arr(top.plans, "plans");
    const beforePlans = arr(before.plans, "the tier's plans").map((plan, i) => obj(plan, `the tier's plans[${i}]`));
    if (plans.length !== beforePlans.length) refuse("not the tier's plans");
    if (!beforePlans.some((plan) => plan.status === 1)) refuse("the tier has no active plan");
    plans.forEach((plan, i) => {
      const sent = obj(plan, `plans[${i}]`);
      const was = beforePlans[i]!;
      keys(sent, ["id", "status", "billingCycle", "price", "useAmounts", "uses", "promos"], `plans[${i}]`);
      for (const key of ["id", "status", "billingCycle", "price", "useAmounts"] as const) same(sent[key], was[key], `plans[${i}].${key}`);
      same(sent.uses, was.uses ?? 0, `plans[${i}].uses`);
      if (!isDeepStrictEqual(was.promos ?? [], [])) refuse(`plans[${i}] has promotions: their form is not captured`);
      same(sent.promos, [], `plans[${i}].promos`);
    });
    return { note: "a tier's words and colour", invalidates: ["subscriptions.tiers", "account.me"] };
  },

  "manage.tier_order": (body, ctx) => {
    const ids = listOf(ctx, "subscriptions.tiers").map((tier, i) => digits(tier.id, `subscriptions.tiers[${i}].id`));
    permutation(arr(body, "body"), ids, "tier order");
    return { note: "the tiers' order", invalidates: ["subscriptions.tiers", "account.me"] };
  },

  "manage.wall_save": (body, ctx) => {
    const top = obj(body, "body");
    keys(top, ["id", "accountId", "name", "description", "metadata", "private"], "body");
    if (top.accountId !== ctx.accountId) refuse("accountId is not the page's");
    const name = textOf(top.name, "name", 32);
    if (name !== name.trim()) refuse("the name is padded");
    if (top.private !== 0 && top.private !== 1) refuse("private is not 0 or 1");
    const walls = listOf(ctx, "account.walls");
    if (top.id === null) {
      if (walls.length >= WALLS_MAX) refuse(`the page has ${WALLS_MAX} walls already`);
      same(top.description, "", "description");
      same(top.metadata, "", "metadata");
      return { note: "a wall created", invalidates: ["account.walls", "account.me"] };
    }
    const id = digits(top.id, "id");
    const wall = walls.find((item) => item.id === id);
    if (wall === undefined) refuse("no such wall in the fresh read");
    if (wall!.mainWall === true || wall!.defaultWall === true) refuse("the main or default wall is not Hub's to edit");
    if (wall!.accountId !== ctx.accountId) refuse("the wall is another account's");
    same(top.description, wall!.description ?? "", "description");
    same(top.metadata, wall!.metadata ?? "", "metadata");
    return { note: "a wall edited", invalidates: ["account.walls", "account.me"] };
  },

  "manage.wall_order": (body, ctx) => {
    const top = obj(body, "body");
    keys(top, ["wallOrder"], "body");
    const walls = listOf(ctx, "account.walls");
    const order = arr(top.wallOrder, "wallOrder");
    permutation(order, walls.map((wall, i) => digits(wall.id, `account.walls[${i}].id`)), "wall order");
    const main = walls.find((wall) => wall.mainWall === true);
    if (main !== undefined && order[0] !== main.id) refuse("the main wall is not first, as the site keeps it");
    return { note: "the walls' order", invalidates: ["account.walls", "account.me"] };
  },

  "manage.pin_add": (body, ctx) => {
    const top = obj(body, "body");
    keys(top, ["postId", "pos", "wallId"], "body");
    const postId = digits(top.postId, "postId");
    const wallId = digits(top.wallId, "wallId");
    if (top.pos !== 0) refuse("pos is not 0, as the site sends it");
    const account = meAccount(ctx);
    if (!listOf(ctx, "account.walls").some((wall) => wall.id === wallId)) refuse("the wall is not one of the page's");
    const posts = obj(read(ctx, "posts.by_ids", `post:${postId}`), "posts.by_ids");
    const post = arr(posts.posts, "posts").map((item, i) => obj(item, `posts[${i}]`)).find((item) => item.id === postId);
    if (post === undefined || post.accountId !== ctx.accountId) refuse("the post is not the page's");
    if (pinsOf(account).some((pin) => pin.postId === postId && pin.wallId === wallId)) refuse("the post is pinned on that wall already");
    return { note: "a post pinned", invalidates: ["account.me"] };
  },

  "manage.pin_move": (body, ctx) => {
    const top = obj(body, "body");
    keys(top, ["postId", "direction", "wallId"], "body");
    const postId = digits(top.postId, "postId");
    const wallId = digits(top.wallId, "wallId");
    if (top.direction !== 1 && top.direction !== 2) refuse("direction is not 1 or 2");
    if (!pinsOf(meAccount(ctx)).some((pin) => pin.postId === postId && pin.wallId === wallId)) refuse("no such pin in the fresh read");
    return { note: "a pin moved", invalidates: ["account.me"] };
  },

  "manage.pin_remove": (body, ctx) => {
    const top = obj(body, "body");
    keys(top, ["postId", "wallId"], "body");
    const postId = digits(top.postId, "postId");
    const wallId = digits(top.wallId, "wallId");
    if (!pinsOf(meAccount(ctx)).some((pin) => pin.postId === postId && pin.wallId === wallId)) refuse("no such pin in the fresh read");
    return { note: "a post unpinned", invalidates: ["account.me"] };
  },
};

/** The routes this operator checks (the tests hold them to `HUB_MANAGE_ROWS`). */
export const MANAGE_CHECKED_ROUTES: readonly string[] = Object.keys(CHECKS);

/** A management write's verdict (see the head of the file). */
export function checkManageWrite(input: ManageCheckInput): ManageVerdict {
  const check = CHECKS[input.route];
  if (check === undefined) return { ok: false, refusal: "write_refused", why: `no check of ${input.route}` };
  if (input.accountId === null) return { ok: false, refusal: "memo_stale", why: "the session's account is not confirmed" };
  try {
    const body = canonical(input.body);
    const verdict = check(body, { memo: input.memo, sessionFingerprint: input.sessionFingerprint, accountId: input.accountId, marginMs: input.marginMs }, input.url);
    return { ok: true, ...verdict };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, refusal: error.refusal, why: error.message };
    return { ok: false, refusal: "write_refused", why: `the check failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}
