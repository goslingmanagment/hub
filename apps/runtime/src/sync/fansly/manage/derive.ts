import type { FanslyManageParams, FanslyManageWireId, FanslyWireId } from "@agency_hub_core/fansly";

import { displayNameOfSettings } from "../../../services/page-changes/state.ts";

// A page change's step as the page's actor carries it out (page management, docs/plans/2026-12-10-page-management):
// pure. Before its write a step reads the page fresh — the reads the page's browser needs in its memo too — and
// derives its request from those reads and its intent; after the write it reads again and says whether the page
// shows what was wanted. What a step reads it keeps only as the facts it decides by: the page's own face, never a
// fan's data, never the whole answer (the answer itself is journaled in `observations`, as every read).
//
// Before a write, in this order (plan §1.3, step 3):
//   - a closed form (a profile with socials, a rule with attachments or a price, a plan with promotions, the main
//     wall) refuses: nothing is sent;
//   - the page already shows what is wanted: the step is done without a write (`matched`);
//   - the page moved since the change was prepared (another hand on Fansly): `stale`, nothing is sent and the set
//     stops;
//   - else the request, of the fresh read and the intent alone.

export type ManageReadKey =
  | "account.me" | "settings.account" | "discovery.tags" | "message.automated" | "subscriptions.tiers" | "account.walls"
  | `post:${string}`;

/** One read of a step: its wire route and parameters. */
export function readRequestOf(key: ManageReadKey): { spec: FanslyWireId; params: unknown } {
  if (key.startsWith("post:")) return { spec: "posts.by_ids", params: { ids: [key.slice("post:".length)] } };
  if (key === "account.walls") return { spec: "account.walls", params: {} };
  return { spec: key as FanslyWireId, params: {} };
}

/** The read routes a step may send (the registry entry's operations, beside the writes). */
export const MANAGE_READ_OPERATIONS: readonly FanslyWireId[] = [
  "account.me", "settings.account", "discovery.tags", "message.automated", "subscriptions.tiers", "account.walls", "posts.by_ids",
];

// ── a step's intent (compiled at the prepare, frozen at the approval) ────────

export interface TierWords { name: string; color: string; benefits: string[] }
export interface RuleWanted { triggerType: 0 | 3 | 15; tierId: string | null; delayMs: number; cooldownMs: number; content: string }

export type StepIntent =
  | { route: "manage.display_name"; displayName: string; before: string | null }
  | { route: "manage.profile_bio"; about: string; before: string | null }
  /** `expected`: the profile's tags (lower case, sorted) right before this step, as the change foresees them. */
  | { route: "manage.tag_add"; tag: string; expected: string[] }
  | { route: "manage.tag_delete"; tag: string; expected: string[] }
  | { route: "manage.automated_create"; delayMs: number; content: string; ruleIdsBefore: string[] }
  /** `ruleId` null: the rule this change's create step made (its seq no). `before` null: as the create left it. */
  | { route: "manage.automated_edit"; ruleId: string | null; createdBy: number | null; wanted: RuleWanted; before: RuleWanted | null }
  | { route: "manage.tier_edit"; tierId: string; wanted: TierWords; before: TierWords }
  | { route: "manage.tier_order"; tierIds: string[] }
  | { route: "manage.wall_save"; wallId: string | null; name: string; hidden: boolean; before: { name: string; hidden: boolean } | null; wallIdsBefore: string[] }
  | { route: "manage.wall_order"; wallIds: string[] }
  /** `expected`: the posts pinned on the wall right before this step (sorted), as the change foresees them. */
  | { route: "manage.pin_remove"; postId: string; wallId: string; expected: string[] }
  | { route: "manage.pin_add"; postId: string; wallId: string; expected: string[] }
  /** One move toward `order` (the wall's pins top first, as wanted): which pin and where, decided of the fresh read. */
  | { route: "manage.pin_move"; wallId: string; order: string[] };

/** The reads a step needs fresh before its write (the browser's memo needs the same ones). */
export function preReadsOf(intent: StepIntent): ManageReadKey[] {
  switch (intent.route) {
    case "manage.display_name":
      return ["settings.account"];
    case "manage.profile_bio":
      return ["account.me"];
    case "manage.tag_add":
    case "manage.tag_delete":
      return ["discovery.tags"];
    case "manage.automated_create":
      return ["message.automated"];
    case "manage.automated_edit":
      return intent.wanted.triggerType === 15 && intent.wanted.tierId !== null ? ["message.automated", "subscriptions.tiers"] : ["message.automated"];
    case "manage.tier_edit":
    case "manage.tier_order":
      return ["subscriptions.tiers"];
    case "manage.wall_save":
    case "manage.wall_order":
      return ["account.walls"];
    case "manage.pin_add":
      return ["account.me", "account.walls", `post:${intent.postId}`];
    case "manage.pin_move":
    case "manage.pin_remove":
      return ["account.me"];
  }
}

/** The reads that show a step's result. */
export function verifyReadsOf(intent: StepIntent): ManageReadKey[] {
  switch (intent.route) {
    case "manage.display_name":
      return ["settings.account"];
    case "manage.profile_bio":
    case "manage.pin_add":
    case "manage.pin_move":
    case "manage.pin_remove":
      return ["account.me"];
    case "manage.tag_add":
    case "manage.tag_delete":
      return ["discovery.tags"];
    case "manage.automated_create":
    case "manage.automated_edit":
      return ["message.automated"];
    case "manage.tier_edit":
    case "manage.tier_order":
      return ["subscriptions.tiers"];
    case "manage.wall_save":
    case "manage.wall_order":
      return ["account.walls"];
  }
}

// ── what a read keeps ────────────────────────────────────────────────────────

type Json = Record<string, unknown>;
const rec = (value: unknown): Json => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown): string | null => (typeof value === "string" ? value : typeof value === "number" ? String(value) : null);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

export interface MePin { postId: string; wallId: string; pos: number | null; createdAt: number | null }
export interface MeFacts { accountId: string | null; about: string | null; location: string; avatarId: string; bannerId: string; socials: number; badges: number; pins: MePin[] }
export interface SettingsFacts { accountId: string | null; displayName: string | null }
export interface TagFacts { tags: Array<{ id: string; tag: string }> }
export interface RuleAttachmentFacts { contentId: string; contentType: number }
export interface RuleFacts {
  id: string; accountId: string | null; triggerType: number | null; tierId: string | null; metadata: "none" | "any_tier" | "tier" | "other";
  delayMs: number | null; cooldownMs: number | null; templateType: number | null; content: string | null; attachments: RuleAttachmentFacts[]; paid: boolean;
}
export interface PlanFacts { id: string; status: number; billingCycle: number; price: number; useAmounts: number; promos: number }
export interface TierFacts {
  id: string; accountId: string | null; name: string | null; color: string | null; price: number | null; pos: number | null;
  maxSubscribers: number | null; benefits: string[]; includedTierIds: string[]; options: number; plans: PlanFacts[];
}
export interface WallFacts { id: string; accountId: string | null; name: string | null; pos: number | null; private: boolean; main: boolean; default: boolean; description: string; metadata: string }
export interface PostFacts { postId: string; accountId: string | null; found: boolean }

/** A read's facts as a step keeps them (`accountId`: the page's own account, for its profile tags). */
export function factsOfRead(key: ManageReadKey, response: unknown, accountId: string | null): unknown {
  if (key.startsWith("post:")) {
    const postId = key.slice("post:".length);
    const post = list(rec(response).posts).map(rec).find((item) => str(item.id) === postId);
    return { postId, accountId: str(post?.accountId), found: post !== undefined } satisfies PostFacts;
  }
  switch (key) {
    case "account.me": {
      const account = rec(rec(response).account);
      return {
        accountId: str(account.id),
        about: str(account.about),
        location: str(account.location) ?? "",
        avatarId: str(rec(account.avatar).id) ?? "",
        bannerId: str(rec(account.banner).id) ?? "",
        socials: list(account.profileSocials).length,
        badges: list(account.profileBadges).length,
        pins: list(account.pinnedPosts).map(rec).map((pin) => ({
          postId: str(pin.postId) ?? "",
          wallId: str(pin.wallId) ?? "",
          pos: num(pin.pos),
          createdAt: num(pin.createdAt),
        })).filter((pin) => pin.postId !== "" && pin.wallId !== ""),
      } satisfies MeFacts;
    }
    case "settings.account":
      return { accountId: str(rec(response).accountId), displayName: displayNameOfSettings(response) } satisfies SettingsFacts;
    case "discovery.tags":
      return {
        tags: list(response).map(rec)
          .filter((tag) => Number(tag.contentType) === 12000 && (accountId === null || str(tag.contentId) === accountId) && typeof tag.tag === "string")
          .map((tag) => ({ id: str(tag.id) ?? "", tag: String(tag.tag) })),
      } satisfies TagFacts;
    case "message.automated":
      return list(response).map(rec).map((rule): RuleFacts => {
        const template = rec(rule.messageTemplate);
        const metadata = rule.triggerMetadata;
        let tierId: string | null = null;
        let kind: RuleFacts["metadata"] = "other";
        if (metadata === "" || metadata === undefined) kind = "none";
        else if (metadata === null) kind = "any_tier";
        else if (typeof metadata === "string") {
          try {
            tierId = str(rec(JSON.parse(metadata)).subscriptionTierId);
            kind = tierId === null ? "other" : "tier";
          } catch {
            kind = "other";
          }
        } else if (typeof metadata === "object") {
          tierId = str(rec(metadata).subscriptionTierId);
          kind = tierId === null ? "other" : "tier";
        }
        const price = template.price;
        return {
          id: str(rule.id) ?? "",
          accountId: str(rule.accountId),
          triggerType: num(rule.triggerType),
          tierId,
          metadata: kind,
          delayMs: num(rule.delay),
          cooldownMs: num(rule.cooldown),
          templateType: num(template.type),
          content: str(template.content),
          attachments: list(template.attachments).map((item) => {
            const att = rec(item);
            return { contentId: str(att.contentId) ?? "", contentType: num(att.contentType) ?? -1 };
          }),
          paid: price !== undefined && price !== null && price !== 0,
        };
      });
    case "subscriptions.tiers":
      return list(response).map(rec).map((tier): TierFacts => ({
        id: str(tier.id) ?? "",
        accountId: str(tier.accountId),
        name: str(tier.name),
        color: str(tier.color),
        price: num(tier.price),
        pos: num(tier.pos),
        maxSubscribers: num(tier.maxSubscribers),
        benefits: list(tier.subscriptionBenefits).filter((item): item is string => typeof item === "string"),
        includedTierIds: list(tier.includedTierIds).map((item) => str(item) ?? ""),
        options: list(tier.options).length,
        plans: list(tier.plans).map(rec).map((plan) => ({
          id: str(plan.id) ?? "",
          status: num(plan.status) ?? -1,
          billingCycle: num(plan.billingCycle) ?? -1,
          price: num(plan.price) ?? -1,
          useAmounts: num(plan.useAmounts) ?? -1,
          promos: list(plan.promos).length,
        })),
      }));
    case "account.walls":
      return list(response).map(rec).map((wall): WallFacts => ({
        id: str(wall.id) ?? "",
        accountId: str(wall.accountId),
        name: str(wall.name),
        pos: num(wall.pos),
        private: wall.private === 1 || wall.private === true,
        main: wall.mainWall === true,
        default: wall.defaultWall === true,
        description: str(wall.description) ?? "",
        metadata: str(wall.metadata) ?? "",
      }));
  }
  return null;
}

// ── orders as the page shows them ────────────────────────────────────────────

/** A wall's pins top first: the lowest `pos`, the latest pinned first among equal ones. */
export function pinOrder(pins: readonly MePin[], wallId: string): string[] {
  return pins.filter((pin) => pin.wallId === wallId)
    .sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0) || (b.createdAt ?? 0) - (a.createdAt ?? 0))
    .map((pin) => pin.postId);
}

/** Items by `pos` (null last), the read's own order among equal ones. */
function byPos<T extends { id: string; pos: number | null }>(items: readonly T[]): string[] {
  return items.map((item, index) => ({ item, index }))
    .sort((a, b) => (a.item.pos ?? Number.MAX_SAFE_INTEGER) - (b.item.pos ?? Number.MAX_SAFE_INTEGER) || a.index - b.index)
    .map(({ item }) => item.id);
}

const sorted = (values: readonly string[]) => [...values].sort();
const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((value, i) => value === b[i]);
const sameAttachments = (a: readonly RuleAttachmentFacts[], b: readonly RuleAttachmentFacts[]) =>
  a.length === b.length && a.every((item, i) => item.contentId === b[i]?.contentId && item.contentType === b[i]?.contentType);
const validAttachments = (items: unknown): items is readonly RuleAttachmentFacts[] =>
  Array.isArray(items) && items.every((item) =>
    typeof item === "object" && item !== null
    && typeof (item as RuleAttachmentFacts).contentId === "string" && /^[0-9]{1,30}$/.test((item as RuleAttachmentFacts).contentId)
    && Number.isInteger((item as RuleAttachmentFacts).contentType) && (item as RuleAttachmentFacts).contentType >= 1 && (item as RuleAttachmentFacts).contentType <= 1_000_000);
const sameSet = (a: readonly string[], b: readonly string[]) => sameList(sorted(a), sorted(b));
const sameWords = (a: TierWords, b: { name: string | null; color: string | null; benefits: readonly string[] }) =>
  a.name === b.name && a.color.toLowerCase() === (b.color ?? "").toLowerCase() && sameList(a.benefits, b.benefits);

/** The one move that brings a wall's pins one step closer to `order`: the first pin out of place, one up. */
export function nextPinMove(live: readonly string[], order: readonly string[]): { postId: string; direction: 1 | 2 } | null {
  const wanted = order.filter((postId) => live.includes(postId));
  for (let i = 0; i < wanted.length; i += 1) {
    if (live[i] === wanted[i]) continue;
    const at = live.indexOf(wanted[i]!);
    if (at > i) return { postId: wanted[i]!, direction: 1 };
  }
  return null;
}

// ── a step's request ─────────────────────────────────────────────────────────

export type StepDerivation =
  | { kind: "matched"; after?: Record<string, unknown> }
  | { kind: "stale"; reason: string }
  | { kind: "refuse"; reason: string }
  | { kind: "write"; params: FanslyManageParams[FanslyManageWireId]; liveBefore: unknown };

export interface DeriveInput {
  intent: StepIntent;
  /** The fresh reads, by key. */
  reads: Readonly<Record<string, unknown>>;
  /** The page's own account id. */
  accountId: string;
  /** What earlier steps of the change left (a created rule's id, by the step's seq no). */
  earlier: ReadonlyMap<number, Record<string, unknown> | null>;
}

const missing = (key: string): StepDerivation => ({ kind: "refuse", reason: `read_missing:${key}` });

function ruleMatches(rule: RuleFacts, wanted: RuleWanted): boolean {
  const metadataOk = wanted.triggerType === 15
    ? (wanted.tierId === null ? rule.metadata === "any_tier" : rule.metadata === "tier" && rule.tierId === wanted.tierId)
    : rule.metadata === "none";
  return rule.triggerType === wanted.triggerType && metadataOk && rule.delayMs === wanted.delayMs
    && (rule.cooldownMs ?? 0) === wanted.cooldownMs && rule.content === wanted.content;
}

function ruleIs(rule: RuleFacts, was: RuleWanted): boolean {
  // `before` is what Hub's projection read: a tier filter by id, the delay and cooldown in ms, the text.
  return rule.triggerType === was.triggerType && (was.triggerType !== 15 || (rule.tierId ?? null) === was.tierId)
    && rule.delayMs === was.delayMs && (rule.cooldownMs ?? 0) === was.cooldownMs && rule.content === was.content;
}

export function deriveStep(input: DeriveInput): StepDerivation {
  const { intent, reads, accountId } = input;
  switch (intent.route) {
    case "manage.display_name": {
      const settings = reads["settings.account"] as SettingsFacts | undefined;
      if (settings === undefined) return missing("settings.account");
      if (settings.accountId !== null && settings.accountId !== accountId) return { kind: "refuse", reason: "settings_of_another_account" };
      if (settings.displayName === intent.displayName) return { kind: "matched" };
      if ((settings.displayName ?? null) !== intent.before) return { kind: "stale", reason: "display_name_changed" };
      return { kind: "write", params: { accountId, displayName: intent.displayName }, liveBefore: { displayName: settings.displayName } };
    }
    case "manage.profile_bio": {
      const me = reads["account.me"] as MeFacts | undefined;
      if (me === undefined) return missing("account.me");
      if (me.accountId !== accountId) return { kind: "refuse", reason: "profile_of_another_account" };
      if (me.socials > 0 || me.badges > 0) return { kind: "refuse", reason: "profile_has_socials_or_badges" };
      if ((me.about ?? "") === intent.about) return { kind: "matched" };
      if ((me.about ?? "") !== (intent.before ?? "")) return { kind: "stale", reason: "bio_changed" };
      return { kind: "write", params: { avatarId: me.avatarId, bannerId: me.bannerId, about: intent.about, location: me.location }, liveBefore: { about: me.about } };
    }
    case "manage.tag_add":
    case "manage.tag_delete": {
      const facts = reads["discovery.tags"] as TagFacts | undefined;
      if (facts === undefined) return missing("discovery.tags");
      const live = facts.tags.map((tag) => tag.tag.toLowerCase());
      const word = intent.tag.toLowerCase();
      const after = intent.route === "manage.tag_add" ? [...intent.expected, word] : intent.expected.filter((tag) => tag !== word);
      if (sameSet(live, after)) return { kind: "matched" };
      if (!sameSet(live, intent.expected)) return { kind: "stale", reason: "tags_changed" };
      if (intent.route === "manage.tag_add") return { kind: "write", params: { accountId, tag: intent.tag }, liveBefore: { tags: sorted(live) } };
      const tag = facts.tags.find((item) => item.tag.toLowerCase() === word);
      if (tag === undefined || tag.id === "") return { kind: "stale", reason: "tag_gone" };
      return { kind: "write", params: { tagId: tag.id }, liveBefore: { tags: sorted(live) } };
    }
    case "manage.automated_create": {
      const rules = reads["message.automated"] as RuleFacts[] | undefined;
      if (rules === undefined) return missing("message.automated");
      const made = rules.find((rule) => !intent.ruleIdsBefore.includes(rule.id) && rule.content === intent.content && rule.triggerType === 0);
      if (made !== undefined) return { kind: "matched", after: { ruleId: made.id } };
      if (!sameSet(rules.map((rule) => rule.id), intent.ruleIdsBefore)) return { kind: "stale", reason: "rules_changed" };
      return { kind: "write", params: { delayMs: intent.delayMs, content: intent.content }, liveBefore: { ruleIds: sorted(rules.map((rule) => rule.id)) } };
    }
    case "manage.automated_edit": {
      const rules = reads["message.automated"] as RuleFacts[] | undefined;
      if (rules === undefined) return missing("message.automated");
      const ruleId = intent.ruleId ?? str(input.earlier.get(intent.createdBy ?? -1)?.ruleId);
      if (ruleId === null) return { kind: "refuse", reason: "created_rule_unknown" };
      const rule = rules.find((item) => item.id === ruleId);
      if (rule === undefined) return { kind: "stale", reason: "rule_gone" };
      if (rule.accountId !== null && rule.accountId !== accountId) return { kind: "refuse", reason: "rule_of_another_account" };
      if (!validAttachments(rule.attachments)) return { kind: "refuse", reason: "rule_attachments_unread" };
      if (rule.paid) return { kind: "refuse", reason: "rule_is_paid" };
      if (rule.triggerType === null || ![0, 3, 15].includes(rule.triggerType) || rule.metadata === "other") return { kind: "refuse", reason: "rule_trigger_not_managed" };
      // A rule freshly created via POST /message/automated has no `type` until its first edit (site composer sets type = 1).
      const templateType = rule.templateType ?? 1;
      if (!Number.isInteger(templateType) || templateType < 1 || templateType > 1_000) return { kind: "refuse", reason: "rule_template_unread" };
      if (ruleMatches(rule, intent.wanted)) return { kind: "matched" };
      const before = intent.before ?? { triggerType: 0, tierId: null, delayMs: intent.wanted.delayMs, cooldownMs: 0, content: intent.wanted.content };
      if (!ruleIs(rule, before)) return { kind: "stale", reason: "rule_changed" };
      if (intent.wanted.triggerType === 15 && intent.wanted.tierId !== null) {
        const tiers = reads["subscriptions.tiers"] as TierFacts[] | undefined;
        if (tiers === undefined) return missing("subscriptions.tiers");
        const tier = tiers.find((item) => item.id === intent.wanted.tierId);
        if (tier === undefined) return { kind: "stale", reason: "tier_gone" };
        if (!tier.plans.some((plan) => plan.status === 1)) return { kind: "refuse", reason: "tier_has_no_active_plan" };
      }
      const metadata = intent.wanted.triggerType !== 15 ? { kind: "none" as const }
        : intent.wanted.tierId === null ? { kind: "any_tier" as const } : { kind: "tier" as const, tierId: intent.wanted.tierId };
      return {
        kind: "write",
        params: {
          id: ruleId,
          accountId,
          triggerType: intent.wanted.triggerType,
          triggerMetadata: metadata,
          delayMs: intent.wanted.delayMs,
          cooldownMs: intent.wanted.cooldownMs,
          templateType,
          attachments: rule.attachments.map((item) => ({ contentId: item.contentId, contentType: item.contentType })),
          content: intent.wanted.content,
        },
        liveBefore: { ruleId, triggerType: rule.triggerType, tierId: rule.tierId, delayMs: rule.delayMs, cooldownMs: rule.cooldownMs, content: rule.content, attachments: rule.attachments },
      };
    }
    case "manage.tier_edit": {
      const tiers = reads["subscriptions.tiers"] as TierFacts[] | undefined;
      if (tiers === undefined) return missing("subscriptions.tiers");
      const tier = tiers.find((item) => item.id === intent.tierId);
      if (tier === undefined) return { kind: "stale", reason: "tier_gone" };
      if (tier.accountId !== accountId) return { kind: "refuse", reason: "tier_of_another_account" };
      if (tier.options > 0) return { kind: "refuse", reason: "tier_has_options" };
      if (tier.plans.some((plan) => plan.promos > 0)) return { kind: "refuse", reason: "tier_has_promotions" };
      if (!tier.plans.some((plan) => plan.status === 1)) return { kind: "refuse", reason: "tier_has_no_active_plan" };
      if (tier.price === null || tier.pos === null || tier.maxSubscribers === null || tier.plans.length === 0) return { kind: "refuse", reason: "tier_unread" };
      if (sameWords(intent.wanted, tier)) return { kind: "matched" };
      if (!sameWords(intent.before, tier)) return { kind: "stale", reason: "tier_changed" };
      return {
        kind: "write",
        params: {
          tierId: tier.id,
          tier: {
            accountId,
            name: intent.wanted.name,
            color: intent.wanted.color,
            price: tier.price,
            pos: tier.pos,
            maxSubscribers: tier.maxSubscribers,
            subscriptionBenefits: intent.wanted.benefits,
            includedTierIds: tier.includedTierIds,
            plans: tier.plans.map((plan) => ({ id: plan.id, status: plan.status, billingCycle: plan.billingCycle, price: plan.price, useAmounts: plan.useAmounts, promos: [] })),
          },
        },
        liveBefore: { tierId: tier.id, name: tier.name, color: tier.color, benefits: tier.benefits, price: tier.price, plans: tier.plans },
      };
    }
    case "manage.tier_order": {
      const tiers = reads["subscriptions.tiers"] as TierFacts[] | undefined;
      if (tiers === undefined) return missing("subscriptions.tiers");
      const ids = tiers.map((tier) => tier.id);
      if (!sameSet(ids, intent.tierIds)) return { kind: "stale", reason: "tiers_changed" };
      const live = byPos(tiers);
      // Positions all equal (never ordered yet): the site's order is unknown — written, never "already so".
      const ordered = new Set(tiers.map((tier) => tier.pos)).size === tiers.length;
      if (ordered && sameList(live, intent.tierIds)) return { kind: "matched" };
      return { kind: "write", params: { tierIds: intent.tierIds }, liveBefore: { order: live } };
    }
    case "manage.wall_save": {
      const walls = reads["account.walls"] as WallFacts[] | undefined;
      if (walls === undefined) return missing("account.walls");
      if (intent.wallId === null) {
        const named = walls.filter((wall) => wall.name === intent.name);
        const made = named.find((wall) => !intent.wallIdsBefore.includes(wall.id));
        if (made !== undefined && made.private === intent.hidden) return { kind: "matched", after: { wallId: made.id } };
        if (named.length > 0) return { kind: "stale", reason: "wall_name_taken" };
        if (!sameSet(walls.map((wall) => wall.id), intent.wallIdsBefore)) return { kind: "stale", reason: "walls_changed" };
        return { kind: "write", params: { wallId: null, accountId, name: intent.name, description: "", metadata: "", private: intent.hidden ? 1 : 0 }, liveBefore: { wallIds: sorted(walls.map((wall) => wall.id)) } };
      }
      const wall = walls.find((item) => item.id === intent.wallId);
      if (wall === undefined) return { kind: "stale", reason: "wall_gone" };
      if (wall.main || wall.default) return { kind: "refuse", reason: "main_or_default_wall" };
      if (wall.accountId !== null && wall.accountId !== accountId) return { kind: "refuse", reason: "wall_of_another_account" };
      if (wall.name === intent.name && wall.private === intent.hidden) return { kind: "matched" };
      if (intent.before !== null && (wall.name !== intent.before.name || wall.private !== intent.before.hidden)) return { kind: "stale", reason: "wall_changed" };
      return {
        kind: "write",
        params: { wallId: wall.id, accountId, name: intent.name, description: wall.description, metadata: wall.metadata, private: intent.hidden ? 1 : 0 },
        liveBefore: { wallId: wall.id, name: wall.name, hidden: wall.private },
      };
    }
    case "manage.wall_order": {
      const walls = reads["account.walls"] as WallFacts[] | undefined;
      if (walls === undefined) return missing("account.walls");
      if (!sameSet(walls.map((wall) => wall.id), intent.wallIds)) return { kind: "stale", reason: "walls_changed" };
      const main = walls.find((wall) => wall.main);
      if (main !== undefined && intent.wallIds[0] !== main.id) return { kind: "refuse", reason: "main_wall_not_first" };
      const live = byPos(walls);
      const ordered = walls.every((wall) => wall.pos !== null) && new Set(walls.map((wall) => wall.pos)).size === walls.length;
      if (ordered && sameList(live, intent.wallIds)) return { kind: "matched" };
      return { kind: "write", params: { wallIds: intent.wallIds }, liveBefore: { order: live } };
    }
    case "manage.pin_add":
    case "manage.pin_remove": {
      const me = reads["account.me"] as MeFacts | undefined;
      if (me === undefined) return missing("account.me");
      if (me.accountId !== accountId) return { kind: "refuse", reason: "profile_of_another_account" };
      const live = me.pins.filter((pin) => pin.wallId === intent.wallId).map((pin) => pin.postId);
      const after = intent.route === "manage.pin_add" ? [...intent.expected, intent.postId] : intent.expected.filter((postId) => postId !== intent.postId);
      if (sameSet(live, after)) return { kind: "matched" };
      if (!sameSet(live, intent.expected)) return { kind: "stale", reason: "pins_changed" };
      if (intent.route === "manage.pin_add") {
        const walls = reads["account.walls"] as WallFacts[] | undefined;
        const post = reads[`post:${intent.postId}`] as PostFacts | undefined;
        if (walls === undefined) return missing("account.walls");
        if (post === undefined) return missing(`post:${intent.postId}`);
        if (!walls.some((wall) => wall.id === intent.wallId)) return { kind: "stale", reason: "wall_gone" };
        if (!post.found || post.accountId !== accountId) return { kind: "stale", reason: "post_gone" };
      }
      return { kind: "write", params: { postId: intent.postId, wallId: intent.wallId }, liveBefore: { pins: pinOrder(me.pins, intent.wallId) } };
    }
    case "manage.pin_move": {
      const me = reads["account.me"] as MeFacts | undefined;
      if (me === undefined) return missing("account.me");
      if (me.accountId !== accountId) return { kind: "refuse", reason: "profile_of_another_account" };
      const live = pinOrder(me.pins, intent.wallId);
      if (!sameSet(live, intent.order)) return { kind: "stale", reason: "pins_changed" };
      const move = nextPinMove(live, intent.order);
      if (move === null) return { kind: "matched" };
      return { kind: "write", params: { postId: move.postId, wallId: intent.wallId, direction: move.direction }, liveBefore: { pins: live } };
    }
  }
}

// ── the read after ───────────────────────────────────────────────────────────

export type StepVerdict = { ok: true; after: Record<string, unknown> } | { ok: false; reason: string };

/**
 * Whether the page shows the step's result (`reads`: the reads after the write; `params`: what was sent;
 * `liveBefore`: what the read before it found). A success answer proves nothing by itself (the contract §1).
 */
export function verifyStep(input: { intent: StepIntent; reads: Readonly<Record<string, unknown>>; params: Record<string, unknown>; liveBefore: unknown }): StepVerdict {
  const { intent, reads } = input;
  const no = (reason: string): StepVerdict => ({ ok: false, reason });
  switch (intent.route) {
    case "manage.display_name": {
      const settings = reads["settings.account"] as SettingsFacts | undefined;
      if (settings === undefined) return no("read_missing");
      return settings.displayName === intent.displayName ? { ok: true, after: { displayName: settings.displayName } } : no("display_name_not_changed");
    }
    case "manage.profile_bio": {
      const me = reads["account.me"] as MeFacts | undefined;
      if (me === undefined) return no("read_missing");
      return (me.about ?? "") === intent.about ? { ok: true, after: { about: me.about } } : no("bio_not_changed");
    }
    case "manage.tag_add":
    case "manage.tag_delete": {
      const facts = reads["discovery.tags"] as TagFacts | undefined;
      if (facts === undefined) return no("read_missing");
      const has = facts.tags.some((tag) => tag.tag.toLowerCase() === intent.tag.toLowerCase());
      const tags = sorted(facts.tags.map((tag) => tag.tag.toLowerCase()));
      return has === (intent.route === "manage.tag_add") ? { ok: true, after: { tags } } : no(intent.route === "manage.tag_add" ? "tag_not_added" : "tag_not_removed");
    }
    case "manage.automated_create": {
      const rules = reads["message.automated"] as RuleFacts[] | undefined;
      if (rules === undefined) return no("read_missing");
      const made = rules.filter((rule) => !intent.ruleIdsBefore.includes(rule.id) && rule.content === intent.content && rule.triggerType === 0);
      return made.length === 1 ? { ok: true, after: { ruleId: made[0]!.id } } : no(made.length === 0 ? "rule_not_created" : "rule_created_twice");
    }
    case "manage.automated_edit": {
      const rules = reads["message.automated"] as RuleFacts[] | undefined;
      if (rules === undefined) return no("read_missing");
      const rule = rules.find((item) => item.id === input.params.id);
      if (rule === undefined) return no("rule_gone");
      const before = input.liveBefore as { attachments?: RuleAttachmentFacts[] } | null;
      if (before?.attachments !== undefined && (!validAttachments(rule.attachments) || !sameAttachments(rule.attachments, before.attachments))) {
        return no("rule_attachments_moved");
      }
      return ruleMatches(rule, intent.wanted) ? { ok: true, after: { ruleId: rule.id } } : no("rule_not_changed");
    }
    case "manage.tier_edit": {
      const tiers = reads["subscriptions.tiers"] as TierFacts[] | undefined;
      if (tiers === undefined) return no("read_missing");
      const tier = tiers.find((item) => item.id === intent.tierId);
      if (tier === undefined) return no("tier_gone");
      const before = input.liveBefore as { price?: number | null; plans?: PlanFacts[] } | null;
      // The words are Hub's; the prices and plans must be what they were.
      if (before?.price !== tier.price || JSON.stringify(before?.plans ?? null) !== JSON.stringify(tier.plans)) return no("tier_prices_moved");
      return sameWords(intent.wanted, tier) ? { ok: true, after: { tierId: tier.id, name: tier.name, color: tier.color } } : no("tier_not_changed");
    }
    case "manage.tier_order": {
      const tiers = reads["subscriptions.tiers"] as TierFacts[] | undefined;
      if (tiers === undefined) return no("read_missing");
      const live = byPos(tiers);
      return sameList(live, intent.tierIds) ? { ok: true, after: { order: live } } : no("tier_order_not_changed");
    }
    case "manage.wall_save": {
      const walls = reads["account.walls"] as WallFacts[] | undefined;
      if (walls === undefined) return no("read_missing");
      if (intent.wallId === null) {
        const made = walls.filter((wall) => !intent.wallIdsBefore.includes(wall.id) && wall.name === intent.name);
        return made.length === 1 && made[0]!.private === intent.hidden ? { ok: true, after: { wallId: made[0]!.id } } : no(made.length === 0 ? "wall_not_created" : "wall_not_as_wanted");
      }
      const wall = walls.find((item) => item.id === intent.wallId);
      if (wall === undefined) return no("wall_gone");
      return wall.name === intent.name && wall.private === intent.hidden ? { ok: true, after: { wallId: wall.id } } : no("wall_not_changed");
    }
    case "manage.wall_order": {
      const walls = reads["account.walls"] as WallFacts[] | undefined;
      if (walls === undefined) return no("read_missing");
      const live = byPos(walls);
      return sameList(live, intent.wallIds) ? { ok: true, after: { order: live } } : no("wall_order_not_changed");
    }
    case "manage.pin_add":
    case "manage.pin_remove": {
      const me = reads["account.me"] as MeFacts | undefined;
      if (me === undefined) return no("read_missing");
      const has = me.pins.some((pin) => pin.postId === intent.postId && pin.wallId === intent.wallId);
      return has === (intent.route === "manage.pin_add") ? { ok: true, after: { pins: pinOrder(me.pins, intent.wallId) } } : no(intent.route === "manage.pin_add" ? "pin_not_added" : "pin_not_removed");
    }
    case "manage.pin_move": {
      const me = reads["account.me"] as MeFacts | undefined;
      if (me === undefined) return no("read_missing");
      const before = (input.liveBefore as { pins?: string[] } | null)?.pins ?? [];
      const live = pinOrder(me.pins, intent.wallId);
      const postId = String(input.params.postId);
      const was = before.indexOf(postId);
      const now = live.indexOf(postId);
      const moved = input.params.direction === 1 ? now >= 0 && now < was : now > was;
      return moved ? { ok: true, after: { pins: live } } : no("pin_not_moved");
    }
  }
}
