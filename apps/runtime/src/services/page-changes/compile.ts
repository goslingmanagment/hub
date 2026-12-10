// A change of a page's face compiled (page management, docs/plans/2026-12-10-page-management): pure. From what Hub
// knows of the page (state.ts, with its own changes applied since its last reads laid over) and the state wanted, the
// change's `before`, its diff, what an undo cannot take back, the texts the model's forbidden words check, and the
// steps — one write each, in order, each with what the page should show right before it. A collection (tags, pins,
// an order) is named whole, as it should be; the steps are the fewest writes that make it so.

import { createHash } from "node:crypto";

import type { PageChangeDesired } from "@agency_hub_core/contracts";
import { PAGE_MANAGE_LIMITS, type PageChangeKind } from "@agency_hub_core/shared";

import { nextPinMove, type RuleWanted, type StepIntent } from "../../sync/fansly/manage/derive.ts";
import { pinsOnWall, type ManagedPin, type PageManageFacts } from "./state.ts";

/** A change refused at the prepare (nothing written): its machine reason and its words. */
export class PageChangeRefusal extends Error {
  constructor(readonly reason: string, message: string) {
    super(message);
    this.name = "PageChangeRefusal";
  }
}

const refuse = (reason: string, message: string): never => {
  throw new PageChangeRefusal(reason, message);
};

export interface DiffLine { field: string; before: unknown; after: unknown }

export interface CompiledChange {
  kind: PageChangeKind;
  entityKey: string;
  entityRef: string | null;
  /** The entity as Hub knows it now. */
  before: unknown;
  desired: PageChangeDesired;
  desiredSha256: string;
  diff: DiffLine[];
  warnings: string[];
  /** The texts a fan reads that this change writes (the forbidden words check them; never the ones it removes). */
  texts: string[];
  steps: StepIntent[];
}

/** JSON with its keys sorted: one text for one value. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const lower = (values: readonly string[]) => values.map((value) => value.toLowerCase());
const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((value, i) => value === b[i]);
const byPos = <T extends { id: string; pos: number | null }>(items: readonly T[]) =>
  items.map((item, index) => ({ item, index }))
    .sort((a, b) => (a.item.pos ?? Number.MAX_SAFE_INTEGER) - (b.item.pos ?? Number.MAX_SAFE_INTEGER) || a.index - b.index)
    .map(({ item }) => item.id);
const distinctPositions = (items: ReadonlyArray<{ pos: number | null }>) => items.every((item) => item.pos !== null) && new Set(items.map((item) => item.pos)).size === items.length;

function permutationOf(sent: readonly string[], known: readonly string[], what: string): void {
  if (sent.length !== known.length || new Set(sent).size !== sent.length || sent.some((id) => !known.includes(id))) {
    refuse(`not_every_${what}`, `The order must name every ${what} of the page once (${known.length})`);
  }
}

const NEW_RULE_WARNING = "Новое автосообщение Hub не удаляет: откат только выключит его.";
const WELCOME_WARNING = "Автосообщение уходит фанам сразу после записи: уже отправленные не отзываются.";
const ATTACHMENTS_KEPT_WARNING = "Вложения правила сохраняются как есть и не меняются.";
const NEW_WALL_WARNING = "Новую стену Hub не удаляет: откат только скроет её.";

function ruleWanted(desired: Extract<PageChangeDesired, { kind: "automated_message" }>): RuleWanted {
  if (desired.tierId !== null && desired.triggerType !== 15) refuse("tier_on_wrong_trigger", "A tier filter goes only with the new subscriber trigger (15)");
  return {
    triggerType: desired.triggerType,
    tierId: desired.triggerType === 15 ? desired.tierId : null,
    delayMs: desired.delaySeconds * 1000,
    cooldownMs: desired.cooldownSeconds * 1000,
    content: desired.content,
  };
}

function ruleDiff(before: RuleWanted | null, wanted: RuleWanted): DiffLine[] {
  const fields: Array<[string, unknown, unknown]> = [
    ["triggerType", before?.triggerType ?? null, wanted.triggerType],
    ["tierId", before?.tierId ?? null, wanted.tierId],
    ["delaySeconds", before === null ? null : before.delayMs / 1000, wanted.delayMs / 1000],
    ["cooldownSeconds", before === null ? null : before.cooldownMs / 1000, wanted.cooldownMs / 1000],
    ["content", before?.content ?? null, wanted.content],
  ];
  return fields.filter(([, a, b]) => a !== b).map(([field, a, b]) => ({ field, before: a, after: b }));
}

/** The pins of a wall after removals and additions, top first (a new pin goes on top: `pos` 0, the latest). */
function pinsAfter(before: readonly string[], removes: readonly string[], adds: readonly string[]): string[] {
  let order = before.filter((postId) => !removes.includes(postId));
  for (const postId of adds) order = [postId, ...order];
  return order;
}

function pinMoves(start: readonly string[], wanted: readonly string[]): number {
  const order = [...start];
  let moves = 0;
  for (;;) {
    const move = nextPinMove(order, wanted);
    if (move === null || moves > PAGE_MANAGE_LIMITS.stepsPerChangeMax) return moves;
    const at = order.indexOf(move.postId);
    [order[at - 1], order[at]] = [order[at]!, order[at - 1]!];
    moves += 1;
  }
}

/** One wanted state compiled against what Hub knows of the page. Throws `PageChangeRefusal`. */
export function compilePageChange(facts: PageManageFacts, desired: PageChangeDesired): CompiledChange {
  const desiredSha256 = sha256(canonicalJson(desired));
  const out = (change: Omit<CompiledChange, "desired" | "desiredSha256">): CompiledChange => {
    if (change.steps.length === 0) refuse("nothing_to_change", `The page shows this already (${change.kind})`);
    if (change.steps.length > PAGE_MANAGE_LIMITS.stepsPerChangeMax) refuse("too_many_steps", `This change takes ${change.steps.length} writes, over ${PAGE_MANAGE_LIMITS.stepsPerChangeMax}`);
    return { ...change, desired, desiredSha256 };
  };
  switch (desired.kind) {
    case "display_name": {
      const before = facts.displayName;
      return out({
        kind: "display_name", entityKey: "display_name", entityRef: null, before,
        diff: [{ field: "displayName", before, after: desired.displayName }],
        warnings: before === null ? [] : [],
        texts: [desired.displayName],
        steps: before === desired.displayName ? [] : [{ route: "manage.display_name", displayName: desired.displayName, before }],
      });
    }
    case "bio": {
      if (facts.socials > 0 || facts.badges > 0) refuse("profile_has_socials_or_badges", "The profile has socials or badges: Hub does not write such a profile (not captured)");
      const before = facts.about ?? "";
      return out({
        kind: "bio", entityKey: "bio", entityRef: null, before,
        diff: [{ field: "about", before, after: desired.about }],
        warnings: [],
        texts: desired.about.trim() === "" ? [] : [desired.about],
        steps: before === desired.about ? [] : [{ route: "manage.profile_bio", about: desired.about, before: facts.about }],
      });
    }
    case "tags": {
      const wanted = lower(desired.tags);
      if (new Set(wanted).size !== wanted.length) refuse("duplicate_tag", "A tag is named twice");
      const before = facts.tags.map((tag) => tag.tag);
      const have = lower(before);
      const removes = facts.tags.filter((tag) => !wanted.includes(tag.tag.toLowerCase()));
      const adds = desired.tags.filter((tag) => !have.includes(tag.toLowerCase()));
      const steps: StepIntent[] = [];
      let expected = [...have].sort();
      for (const tag of removes) {
        steps.push({ route: "manage.tag_delete", tag: tag.tag, expected });
        expected = expected.filter((item) => item !== tag.tag.toLowerCase());
      }
      for (const tag of adds) {
        steps.push({ route: "manage.tag_add", tag, expected });
        expected = [...expected, tag.toLowerCase()].sort();
      }
      return out({
        kind: "tags", entityKey: "tags", entityRef: null, before,
        diff: [{ field: "tags", before, after: desired.tags }],
        warnings: [],
        texts: adds,
        steps,
      });
    }
    case "automated_message": {
      const wanted = ruleWanted(desired);
      const warnings: string[] = [];
      if (wanted.triggerType === 15 && wanted.tierId !== null) {
        const tier = facts.tiers.find((item) => item.id === wanted.tierId);
        if (tier === undefined) refuse("unknown_tier", `No tier ${wanted.tierId} on the page`);
        if (!tier!.active) refuse("tier_has_no_active_plan", `Tier ${wanted.tierId} has no active plan`);
      }
      if (wanted.triggerType !== 0) warnings.push(WELCOME_WARNING);
      if (desired.ruleId === null) {
        const entityKey = `automated:new:${desiredSha256.slice(0, 12)}`;
        const steps: StepIntent[] = [{ route: "manage.automated_create", delayMs: wanted.delayMs, content: wanted.content, ruleIdsBefore: facts.rules.map((rule) => rule.id).sort() }];
        if (wanted.triggerType !== 0 || wanted.cooldownMs !== 0) steps.push({ route: "manage.automated_edit", ruleId: null, createdBy: 1, wanted, before: null });
        return out({ kind: "automated_message", entityKey, entityRef: null, before: null, diff: ruleDiff(null, wanted), warnings: [NEW_RULE_WARNING, ...warnings], texts: [wanted.content], steps });
      }
      const rule = facts.rules.find((item) => item.id === desired.ruleId);
      if (rule === undefined) return refuse("unknown_rule", `No automated message ${desired.ruleId} on the page`);
      if (rule.attachments > 0) warnings.push(ATTACHMENTS_KEPT_WARNING);
      if (rule.triggerType === null || ![0, 3, 15].includes(rule.triggerType)) refuse("rule_trigger_not_managed", `The automated message's trigger ${String(rule.triggerType)} is not one Hub edits`);
      const before: RuleWanted = {
        triggerType: rule.triggerType as 0 | 3 | 15,
        tierId: rule.triggerType === 15 ? rule.tierId : null,
        delayMs: rule.delayMs ?? 0,
        cooldownMs: rule.cooldownMs ?? 0,
        content: rule.content ?? "",
      };
      const diff = ruleDiff(before, wanted);
      return out({
        kind: "automated_message", entityKey: `automated:${rule.id}`, entityRef: rule.id, before,
        diff, warnings, texts: [wanted.content],
        steps: diff.length === 0 ? [] : [{ route: "manage.automated_edit", ruleId: rule.id, createdBy: null, wanted, before }],
      });
    }
    case "tier": {
      const tier = facts.tiers.find((item) => item.id === desired.tierId);
      if (tier === undefined) return refuse("unknown_tier", `No tier ${desired.tierId} on the page`);
      if (tier.promos) refuse("tier_has_promotions", "The tier's plans have promotions: Hub does not write such a tier (not captured)");
      if (!tier.active) refuse("tier_has_no_active_plan", "The tier has no active plan: a disabled tier is left as it is");
      const before = { name: tier.name ?? "", color: tier.color ?? "", benefits: tier.benefits };
      const wanted = { name: desired.name, color: desired.color, benefits: desired.benefits };
      const same = before.name === wanted.name && before.color.toLowerCase() === wanted.color.toLowerCase() && sameList(before.benefits, wanted.benefits);
      return out({
        kind: "tier", entityKey: `tier:${tier.id}`, entityRef: tier.id, before,
        diff: (["name", "color", "benefits"] as const).filter((field) => JSON.stringify(before[field]) !== JSON.stringify(wanted[field])).map((field) => ({ field, before: before[field], after: wanted[field] })),
        warnings: [],
        texts: [desired.name, ...desired.benefits],
        steps: same ? [] : [{ route: "manage.tier_edit", tierId: tier.id, wanted, before }],
      });
    }
    case "tier_order": {
      const ids = facts.tiers.map((tier) => tier.id);
      permutationOf(desired.tierIds, ids, "tier");
      const before = byPos(facts.tiers);
      const same = distinctPositions(facts.tiers) && sameList(before, desired.tierIds);
      return out({
        kind: "tier_order", entityKey: "tier_order", entityRef: null, before,
        diff: [{ field: "order", before, after: desired.tierIds }], warnings: [], texts: [],
        steps: same ? [] : [{ route: "manage.tier_order", tierIds: desired.tierIds }],
      });
    }
    case "wall": {
      const wallIdsBefore = facts.walls.map((wall) => wall.id).sort();
      if (desired.wallId === null) {
        if (facts.walls.some((wall) => (wall.name ?? "").toLowerCase() === desired.name.toLowerCase())) refuse("wall_name_taken", `The page has a wall named ${desired.name} already`);
        if (facts.walls.length >= 30) refuse("too_many_walls", "The page has 30 walls already");
        return out({
          kind: "wall", entityKey: `wall:new:${desired.name.toLowerCase()}`, entityRef: null, before: null,
          diff: [{ field: "name", before: null, after: desired.name }, { field: "hidden", before: null, after: desired.hidden }],
          warnings: [NEW_WALL_WARNING], texts: [desired.name],
          steps: [{ route: "manage.wall_save", wallId: null, name: desired.name, hidden: desired.hidden, before: null, wallIdsBefore }],
        });
      }
      const wall = facts.walls.find((item) => item.id === desired.wallId);
      if (wall === undefined) return refuse("unknown_wall", `No wall ${desired.wallId} on the page`);
      if (wall.main || wall.default) refuse("main_or_default_wall", "The main or default wall is not Hub's to edit");
      if (facts.walls.some((item) => item.id !== wall.id && (item.name ?? "").toLowerCase() === desired.name.toLowerCase())) refuse("wall_name_taken", `The page has another wall named ${desired.name}`);
      const before = { name: wall.name ?? "", hidden: wall.hidden };
      const same = before.name === desired.name && before.hidden === desired.hidden;
      return out({
        kind: "wall", entityKey: `wall:${wall.id}`, entityRef: wall.id, before,
        diff: [{ field: "name", before: before.name, after: desired.name }, { field: "hidden", before: before.hidden, after: desired.hidden }].filter((line) => line.before !== line.after),
        warnings: [], texts: [desired.name],
        steps: same ? [] : [{ route: "manage.wall_save", wallId: wall.id, name: desired.name, hidden: desired.hidden, before, wallIdsBefore }],
      });
    }
    case "wall_order": {
      const ids = facts.walls.map((wall) => wall.id);
      permutationOf(desired.wallIds, ids, "wall");
      const main = facts.walls.find((wall) => wall.main);
      if (main !== undefined && desired.wallIds[0] !== main.id) refuse("main_wall_not_first", "The main wall stays first");
      const before = byPos(facts.walls);
      const same = distinctPositions(facts.walls) && sameList(before, desired.wallIds);
      return out({
        kind: "wall_order", entityKey: "wall_order", entityRef: null, before,
        diff: [{ field: "order", before, after: desired.wallIds }], warnings: [], texts: [],
        steps: same ? [] : [{ route: "manage.wall_order", wallIds: desired.wallIds }],
      });
    }
    case "pins": {
      if (!facts.walls.some((wall) => wall.id === desired.wallId)) refuse("unknown_wall", `No wall ${desired.wallId} on the page`);
      if (new Set(desired.postIds).size !== desired.postIds.length) refuse("duplicate_post", "A post is named twice");
      const before = pinsOnWall(facts.pins, desired.wallId);
      const removes = before.filter((postId) => !desired.postIds.includes(postId));
      // Added from the bottom of the wanted order up: each new pin goes on top.
      const adds = desired.postIds.filter((postId) => !before.includes(postId)).reverse();
      const steps: StepIntent[] = [];
      let expected = [...before].sort();
      for (const postId of removes) {
        steps.push({ route: "manage.pin_remove", postId, wallId: desired.wallId, expected });
        expected = expected.filter((item) => item !== postId);
      }
      for (const postId of adds) {
        steps.push({ route: "manage.pin_add", postId, wallId: desired.wallId, expected });
        expected = [...expected, postId].sort();
      }
      const moves = pinMoves(pinsAfter(before, removes, adds), desired.postIds);
      for (let i = 0; i < moves; i += 1) steps.push({ route: "manage.pin_move", wallId: desired.wallId, order: desired.postIds });
      return out({
        kind: "pins", entityKey: `pins:${desired.wallId}`, entityRef: desired.wallId, before,
        diff: [{ field: "pins", before, after: desired.postIds }], warnings: [], texts: [],
        steps,
      });
    }
  }
}

// ── Hub's own changes over its last reads ────────────────────────────────────

/** An applied change of the page, as the overlay needs it. */
export interface AppliedChange {
  desired: PageChangeDesired;
  finishedAt: Date;
  /** What its steps left (a created rule's or wall's id). */
  stepAfters: ReadonlyArray<Record<string, unknown> | null>;
}

const PART: Record<PageChangeKind, keyof PageManageFacts["readAt"]> = {
  display_name: "settings",
  bio: "profile",
  tags: "tags",
  automated_message: "automatedMessages",
  tier: "tiers",
  tier_order: "tiers",
  wall: "walls",
  wall_order: "walls",
  pins: "profile",
};

/**
 * What Hub knows of the page: its last reads, and over them the changes it applied after those reads (the page's own
 * polls read it daily; an undo or a second change of the day is compiled against what Hub wrote, not what it read
 * the day before). Pure.
 */
export function overlayAppliedChanges(facts: PageManageFacts, applied: readonly AppliedChange[]): PageManageFacts {
  const next: PageManageFacts = {
    ...facts,
    tags: [...facts.tags],
    rules: facts.rules.map((rule) => ({ ...rule })),
    tiers: facts.tiers.map((tier) => ({ ...tier })),
    walls: facts.walls.map((wall) => ({ ...wall })),
    pins: [...facts.pins],
  };
  for (const change of [...applied].sort((a, b) => a.finishedAt.getTime() - b.finishedAt.getTime())) {
    const readAt = facts.readAt[PART[change.desired.kind]];
    if (readAt !== null && readAt >= change.finishedAt) continue;
    const desired = change.desired;
    const created = (key: string) => change.stepAfters.map((after) => after?.[key]).find((value): value is string => typeof value === "string") ?? null;
    switch (desired.kind) {
      case "display_name":
        next.displayName = desired.displayName;
        break;
      case "bio":
        next.about = desired.about;
        break;
      case "tags":
        next.tags = desired.tags.map((tag) => next.tags.find((item) => item.tag.toLowerCase() === tag.toLowerCase()) ?? { id: "", tag });
        break;
      case "automated_message": {
        const id = desired.ruleId ?? created("ruleId");
        if (id === null) break;
        const fields = { triggerType: desired.triggerType, tierId: desired.triggerType === 15 ? desired.tierId : null, delayMs: desired.delaySeconds * 1000, cooldownMs: desired.cooldownSeconds * 1000, content: desired.content };
        const rule = next.rules.find((item) => item.id === id);
        if (rule !== undefined) Object.assign(rule, fields);
        else next.rules.push({ id, attachments: 0, ...fields });
        break;
      }
      case "tier": {
        const tier = next.tiers.find((item) => item.id === desired.tierId);
        if (tier !== undefined) Object.assign(tier, { name: desired.name, color: desired.color, benefits: desired.benefits });
        break;
      }
      case "tier_order":
        for (const tier of next.tiers) tier.pos = desired.tierIds.indexOf(tier.id);
        break;
      case "wall": {
        const id = desired.wallId ?? created("wallId");
        if (id === null) break;
        const wall = next.walls.find((item) => item.id === id);
        if (wall !== undefined) Object.assign(wall, { name: desired.name, hidden: desired.hidden });
        else next.walls.push({ id, name: desired.name, pos: null, hidden: desired.hidden, main: false, default: false });
        break;
      }
      case "wall_order":
        for (const wall of next.walls) wall.pos = desired.wallIds.indexOf(wall.id);
        break;
      case "pins": {
        const others: ManagedPin[] = next.pins.filter((pin) => pin.wallId !== desired.wallId);
        next.pins = [...others, ...desired.postIds.map((postId, pos) => ({ postId, wallId: desired.wallId, pos, pinnedAtMs: null }))];
        break;
      }
    }
  }
  return next;
}

/** The wanted state that takes an applied change back (an undo), or null with the reason it cannot. */
export function undoOf(input: { desired: PageChangeDesired; before: unknown; stepAfters: ReadonlyArray<Record<string, unknown> | null> }): { desired: PageChangeDesired } | { reason: string } {
  const { desired, before } = input;
  const created = (key: string) => input.stepAfters.map((after) => after?.[key]).find((value): value is string => typeof value === "string") ?? null;
  switch (desired.kind) {
    case "display_name":
      return typeof before === "string" && before !== "" ? { desired: { kind: "display_name", displayName: before } } : { reason: "display_name_cannot_be_cleared" };
    case "bio":
      return { desired: { kind: "bio", about: typeof before === "string" ? before : "" } };
    case "tags":
      return { desired: { kind: "tags", tags: Array.isArray(before) ? before.filter((tag): tag is string => typeof tag === "string") : [] } };
    case "automated_message": {
      if (desired.ruleId === null) {
        const ruleId = created("ruleId");
        if (ruleId === null) return { reason: "created_rule_unknown" };
        return { desired: { kind: "automated_message", ruleId, triggerType: 0, tierId: null, delaySeconds: desired.delaySeconds, cooldownSeconds: 0, content: desired.content } };
      }
      const was = before as RuleWanted | null;
      if (was === null) return { reason: "before_unknown" };
      return { desired: { kind: "automated_message", ruleId: desired.ruleId, triggerType: was.triggerType, tierId: was.tierId, delaySeconds: Math.round(was.delayMs / 1000), cooldownSeconds: Math.round(was.cooldownMs / 1000), content: was.content } };
    }
    case "tier": {
      const was = before as { name: string; color: string; benefits: string[] } | null;
      if (was === null || was.name === "") return { reason: "before_unknown" };
      return { desired: { kind: "tier", tierId: desired.tierId, name: was.name, color: was.color, benefits: was.benefits } };
    }
    case "tier_order":
      return Array.isArray(before) ? { desired: { kind: "tier_order", tierIds: before as string[] } } : { reason: "before_unknown" };
    case "wall": {
      if (desired.wallId === null) {
        const wallId = created("wallId");
        if (wallId === null) return { reason: "created_wall_unknown" };
        return { desired: { kind: "wall", wallId, name: desired.name, hidden: true } };
      }
      const was = before as { name: string; hidden: boolean } | null;
      if (was === null) return { reason: "before_unknown" };
      return { desired: { kind: "wall", wallId: desired.wallId, name: was.name, hidden: was.hidden } };
    }
    case "wall_order":
      return Array.isArray(before) ? { desired: { kind: "wall_order", wallIds: before as string[] } } : { reason: "before_unknown" };
    case "pins":
      return Array.isArray(before) ? { desired: { kind: "pins", wallId: desired.wallId, postIds: before as string[] } } : { reason: "before_unknown" };
  }
}
