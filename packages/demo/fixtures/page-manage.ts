import type { KernelOperationResponse, PageChangeDesired } from "@agency_hub_core/contracts";

import { daysAgo, demoError, hashString, hoursAgo, iso, isDemoReply as isReply, queryNumber, queryString, type DemoHandlers, type DemoReply, type DemoRequest } from "../core.ts";
import { demoPage, type DemoPage } from "../world.ts";
import { ownerOnly } from "./settings-common.ts";
import { forbiddenWordCount } from "./settings-forbidden-words.ts";

/**
 * «Управление страницей» (page management): what Hub knows of a Fansly page's face, its switches and its change sets.
 * Every Fansly page of the demo has the same face, written in its model's words; mia-1 is on and has three sets
 * (a draft of an agent, a stopped one with a change to resolve, an applied one to undo), mia-2 is stopped by a 429,
 * the others are off. The demo keeps every write until the page reloads; it compiles a change roughly, as Hub does.
 */

type ManageState = KernelOperationResponse<"adminPageManageState">;
type Facts = ManageState["state"];
type SetWire = KernelOperationResponse<"adminPageChangeShow">;
type ChangeWire = SetWire["changes"][number];
type StepWire = ChangeWire["steps"][number];
type Actor = SetWire["preparedBy"];

interface Store {
  manageEnabled: boolean;
  autostop: string | null;
  facts: Facts;
  readAt: ManageState["readAt"];
  writesLastDay: number;
  sets: SetWire[];
  nextSetId: number;
  nextChangeId: number;
  nextStepId: number;
  /** Idempotency key → the set it prepared. */
  keys: Map<string, number>;
}

const stores = new Map<string, Store>();
const OWNER: Actor = { kind: "owner", name: "owner" };
const AGENT: Actor = { kind: "agent", name: "content-agent" };

const WELCOME_WARNING = "Автосообщение уходит фанам сразу после записи: уже отправленные не отзываются.";
const NEW_RULE_WARNING = "Новое автосообщение Hub не удаляет: откат только выключит его.";
const NEW_WALL_WARNING = "Новую стену Hub не удаляет: откат только скроет её.";

const ABOUT: Record<string, string> = {
  "mia-hart": "Your favorite girl next door 💋 22, Texas, gym & coffee addict.\nDaily posts, chatting is always me 🥰\nCustoms open — DM me!",
  "nova-lane": "Nova ✨ 24 · cosplay, lingerie & late-night streams\nTop 1% creator · new sets every Friday",
  "ivy-rose": "Ivy 🌹 just a shy redhead from Oregon\nhiking, books & tiny bikinis",
};

const TAGS: Record<string, string[]> = {
  "mia-hart": ["gfe", "fitness", "girlnextdoor", "texas", "lingerie"],
  "nova-lane": ["cosplay", "lingerie", "streamer", "gamergirl"],
  "ivy-rose": ["redhead", "shy", "hiking", "bikini"],
};

/** A Fansly-looking id of 18 digits: the page, what it is, its number. */
function ref(page: DemoPage, what: number, n: number): string {
  return `7${String(page.id).padStart(3, "0")}${String(what).padStart(2, "0")}${String(n).padStart(12, "0")}`;
}

const sha = (seed: string) => hashString(seed).toString(16).padStart(8, "0").repeat(8);

function factsOf(page: DemoPage): Facts {
  const tier = (n: number) => ref(page, 3, n);
  const wall = (n: number) => ref(page, 4, n);
  const post = (n: number) => ref(page, 5, n);
  return {
    displayName: page.displayName,
    about: ABOUT[page.modelSlug] ?? "",
    tags: (TAGS[page.modelSlug] ?? []).map((tag, index) => ({ id: ref(page, 1, index + 1), tag })),
    automatedMessages: [
      { id: ref(page, 2, 1), triggerType: 3, tierId: null, delaySeconds: 60, cooldownSeconds: 0, content: "Hey you 💕 thanks for the follow! My VIP wall is where the fun is 😘", attachments: 0 },
      { id: ref(page, 2, 2), triggerType: 15, tierId: null, delaySeconds: 120, cooldownSeconds: 86_400, content: "Welcome babe 🥰 so happy you're here. What made you subscribe?", attachments: 1 },
      { id: ref(page, 2, 3), triggerType: 15, tierId: tier(2), delaySeconds: 30, cooldownSeconds: 0, content: "A VIP! 🔥 Check your DMs, a little gift is waiting for you", attachments: 0 },
      { id: ref(page, 2, 4), triggerType: 0, tierId: null, delaySeconds: 0, cooldownSeconds: 0, content: "Miss you! New set is up 🔥", attachments: 0 },
    ],
    tiers: [
      { id: tier(1), name: "Fan", color: "#2699F7", pos: 1, benefits: ["Daily posts", "Chat with me"], active: true },
      { id: tier(2), name: "VIP", color: "#E25C9C", pos: 2, benefits: ["Full-length videos", "Priority DMs", "A custom discount every month"], active: true },
      { id: tier(3), name: "Founders", color: "#8E6CEF", pos: 3, benefits: ["Everything in VIP"], active: false },
    ],
    walls: [
      { id: wall(1), name: "Posts", pos: 1, hidden: false, main: true },
      { id: wall(2), name: "VIP only 🔒", pos: 2, hidden: false, main: false },
      { id: wall(3), name: "Behind the scenes", pos: 3, hidden: false, main: false },
      { id: wall(4), name: "Archive 2025", pos: 4, hidden: true, main: false },
    ],
    pins: [
      { postId: post(1), wallId: wall(1), pos: 0 },
      { postId: post(3), wallId: wall(1), pos: 1 },
      { postId: post(2), wallId: wall(2), pos: 0 },
    ],
  };
}

const pageOn = (store: Store) => store.manageEnabled && store.autostop === null;

function allowedActions(store: Store, set: SetWire): SetWire["allowedActions"] {
  const actions: SetWire["allowedActions"] = [];
  const notBegun = set.changes.every((change) => change.status === "draft" || change.status === "approved");
  if (set.status === "draft" && pageOn(store)) actions.push("approve");
  if (set.status === "draft" || (set.status === "approved" && notBegun)) actions.push("discard");
  if (set.changes.some((change) => change.status === "unknown" || change.status === "held")) actions.push("resolve");
  if ((set.status === "applied" || set.status === "stopped") && set.changes.some((change) => change.status === "applied" && change.statusReason !== "already_matched")) actions.push("undo");
  return actions;
}

/** The set as the wire shows it now: its actions follow the page's switches. */
const shown = (store: Store, set: SetWire): SetWire => ({ ...set, allowedActions: allowedActions(store, set) });

function step(store: Store, seqNo: number, route: string, intent: Record<string, unknown>, state: StepWire["state"] = "pending", extra: Partial<StepWire> = {}): StepWire {
  return { id: store.nextStepId++, seqNo, route, intent: { route, ...intent }, state, stateReason: null, notBefore: null, finishedAt: null, ...extra };
}

interface Compiled { kind: ChangeWire["kind"]; entityKey: string; before: unknown; diff: ChangeWire["diff"]; warnings: string[]; texts: string[]; steps: Array<[string, Record<string, unknown>]> }

class Refusal {
  constructor(readonly reason: string, readonly message: string) {}
}

/** A wanted state against what the demo knows of the page: roughly what Hub's compile does. */
function compile(facts: Facts, desired: PageChangeDesired): Compiled {
  switch (desired.kind) {
    case "display_name": {
      const before = facts.displayName;
      return { kind: "display_name", entityKey: "display_name", before, diff: [{ field: "displayName", before, after: desired.displayName }], warnings: [], texts: [desired.displayName], steps: before === desired.displayName ? [] : [["manage.display_name", { displayName: desired.displayName, before }]] };
    }
    case "bio": {
      const before = facts.about ?? "";
      return { kind: "bio", entityKey: "bio", before, diff: [{ field: "about", before, after: desired.about }], warnings: [], texts: [desired.about], steps: before === desired.about ? [] : [["manage.profile_bio", { about: desired.about, before }]] };
    }
    case "tags": {
      const before = facts.tags.map((tag) => tag.tag);
      const wanted = desired.tags.map((tag) => tag.toLowerCase());
      if (new Set(wanted).size !== wanted.length) throw new Refusal("duplicate_tag", "A tag is named twice");
      const removes = before.filter((tag) => !wanted.includes(tag.toLowerCase()));
      const adds = desired.tags.filter((tag) => !before.some((item) => item.toLowerCase() === tag.toLowerCase()));
      return {
        kind: "tags", entityKey: "tags", before, diff: [{ field: "tags", before, after: desired.tags }], warnings: [], texts: adds,
        steps: [...removes.map((tag): [string, Record<string, unknown>] => ["manage.tag_delete", { tag }]), ...adds.map((tag): [string, Record<string, unknown>] => ["manage.tag_add", { tag }])],
      };
    }
    case "automated_message": {
      if (desired.tierId !== null && desired.triggerType !== 15) throw new Refusal("tier_on_wrong_trigger", "A tier filter goes only with the new subscriber trigger (15)");
      const wanted = { triggerType: desired.triggerType, tierId: desired.tierId, delaySeconds: desired.delaySeconds, cooldownSeconds: desired.cooldownSeconds, content: desired.content };
      const warnings = desired.triggerType !== 0 ? [WELCOME_WARNING] : [];
      if (desired.ruleId === null) {
        return {
          kind: "automated_message", entityKey: `automated:new:${sha(JSON.stringify(desired)).slice(0, 12)}`, before: null,
          diff: Object.entries(wanted).map(([field, after]) => ({ field, before: null, after })), warnings: [NEW_RULE_WARNING, ...warnings], texts: [desired.content],
          steps: [["manage.automated_create", { delayMs: desired.delaySeconds * 1000, content: desired.content }], ["manage.automated_edit", { ruleId: null, createdBy: 1 }]],
        };
      }
      const rule = facts.automatedMessages.find((item) => item.id === desired.ruleId);
      if (!rule) throw new Refusal("unknown_rule", `No automated message ${desired.ruleId} on the page`);
      if (rule.attachments > 0) throw new Refusal("rule_has_attachments", "The automated message has attachments: Hub does not edit such a rule yet (not captured)");
      const before = { triggerType: rule.triggerType, tierId: rule.tierId, delaySeconds: rule.delaySeconds ?? 0, cooldownSeconds: rule.cooldownSeconds ?? 0, content: rule.content ?? "" };
      const diff = (Object.keys(wanted) as Array<keyof typeof wanted>).filter((field) => before[field] !== wanted[field]).map((field) => ({ field, before: before[field], after: wanted[field] }));
      return { kind: "automated_message", entityKey: `automated:${rule.id}`, before, diff, warnings, texts: [desired.content], steps: diff.length === 0 ? [] : [["manage.automated_edit", { ruleId: rule.id }]] };
    }
    case "tier": {
      const tier = facts.tiers.find((item) => item.id === desired.tierId);
      if (!tier) throw new Refusal("unknown_tier", `No tier ${desired.tierId} on the page`);
      if (!tier.active) throw new Refusal("tier_has_no_active_plan", "The tier has no active plan: a disabled tier is left as it is");
      const before = { name: tier.name ?? "", color: tier.color ?? "", benefits: tier.benefits };
      const wanted = { name: desired.name, color: desired.color, benefits: desired.benefits };
      const diff = (["name", "color", "benefits"] as const).filter((field) => JSON.stringify(before[field]).toLowerCase() !== JSON.stringify(wanted[field]).toLowerCase()).map((field) => ({ field, before: before[field], after: wanted[field] }));
      return { kind: "tier", entityKey: `tier:${tier.id}`, before, diff, warnings: [], texts: [desired.name, ...desired.benefits], steps: diff.length === 0 ? [] : [["manage.tier_edit", { tierId: tier.id }]] };
    }
    case "tier_order": {
      const before = [...facts.tiers].sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0)).map((tier) => tier.id);
      if (desired.tierIds.length !== before.length || desired.tierIds.some((id) => !before.includes(id))) throw new Refusal("not_every_tier", `The order must name every tier of the page once (${before.length})`);
      const same = before.every((id, index) => desired.tierIds[index] === id);
      return { kind: "tier_order", entityKey: "tier_order", before, diff: [{ field: "order", before, after: desired.tierIds }], warnings: [], texts: [], steps: same ? [] : [["manage.tier_order", { tierIds: desired.tierIds }]] };
    }
    case "wall": {
      if (desired.wallId === null) {
        if (facts.walls.some((wall) => (wall.name ?? "").toLowerCase() === desired.name.toLowerCase())) throw new Refusal("wall_name_taken", `The page has a wall named ${desired.name} already`);
        return {
          kind: "wall", entityKey: `wall:new:${desired.name.toLowerCase()}`, before: null,
          diff: [{ field: "name", before: null, after: desired.name }, { field: "hidden", before: null, after: desired.hidden }],
          warnings: [NEW_WALL_WARNING], texts: [desired.name], steps: [["manage.wall_save", { wallId: null, name: desired.name, hidden: desired.hidden }]],
        };
      }
      const wall = facts.walls.find((item) => item.id === desired.wallId);
      if (!wall) throw new Refusal("unknown_wall", `No wall ${desired.wallId} on the page`);
      if (wall.main) throw new Refusal("main_or_default_wall", "The main or default wall is not Hub's to edit");
      const before = { name: wall.name ?? "", hidden: wall.hidden };
      const diff = [{ field: "name", before: before.name, after: desired.name }, { field: "hidden", before: before.hidden, after: desired.hidden }].filter((line) => line.before !== line.after);
      return { kind: "wall", entityKey: `wall:${wall.id}`, before, diff, warnings: [], texts: [desired.name], steps: diff.length === 0 ? [] : [["manage.wall_save", { wallId: wall.id, name: desired.name, hidden: desired.hidden }]] };
    }
    case "wall_order": {
      const before = [...facts.walls].sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0)).map((wall) => wall.id);
      if (desired.wallIds.length !== before.length || desired.wallIds.some((id) => !before.includes(id))) throw new Refusal("not_every_wall", `The order must name every wall of the page once (${before.length})`);
      const main = facts.walls.find((wall) => wall.main);
      if (main && desired.wallIds[0] !== main.id) throw new Refusal("main_wall_not_first", "The main wall stays first");
      const same = before.every((id, index) => desired.wallIds[index] === id);
      return { kind: "wall_order", entityKey: "wall_order", before, diff: [{ field: "order", before, after: desired.wallIds }], warnings: [], texts: [], steps: same ? [] : [["manage.wall_order", { wallIds: desired.wallIds }]] };
    }
    case "pins": {
      if (!facts.walls.some((wall) => wall.id === desired.wallId)) throw new Refusal("unknown_wall", `No wall ${desired.wallId} on the page`);
      if (new Set(desired.postIds).size !== desired.postIds.length) throw new Refusal("duplicate_post", "A post is named twice");
      const before = facts.pins.filter((pin) => pin.wallId === desired.wallId).sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0)).map((pin) => pin.postId);
      const removes = before.filter((postId) => !desired.postIds.includes(postId));
      const adds = desired.postIds.filter((postId) => !before.includes(postId)).reverse();
      const kept = before.filter((postId) => desired.postIds.includes(postId));
      const moved = kept.some((postId, index) => desired.postIds.filter((id) => kept.includes(id))[index] !== postId);
      return {
        kind: "pins", entityKey: `pins:${desired.wallId}`, before, diff: [{ field: "pins", before, after: desired.postIds }], warnings: [], texts: [],
        steps: [
          ...removes.map((postId): [string, Record<string, unknown>] => ["manage.pin_remove", { postId, wallId: desired.wallId }]),
          ...adds.map((postId): [string, Record<string, unknown>] => ["manage.pin_add", { postId, wallId: desired.wallId }]),
          ...(moved ? [["manage.pin_move", { wallId: desired.wallId, order: desired.postIds }] as [string, Record<string, unknown>]] : []),
        ],
      };
    }
  }
}

function changeOf(store: Store, seqNo: number, compiled: Compiled, desired: PageChangeDesired, status: ChangeWire["status"] = "draft"): ChangeWire {
  return {
    id: store.nextChangeId++, seqNo, kind: compiled.kind, entityKey: compiled.entityKey, status, statusReason: null,
    before: compiled.before, desired, desiredSha256: sha(JSON.stringify(desired)), diff: compiled.diff, warnings: compiled.warnings,
    liveBefore: null, after: null, undoOfChangeId: null,
    steps: compiled.steps.map(([route, intent], index) => step(store, index + 1, route, intent)),
  };
}

function newSet(store: Store, page: DemoPage, input: { title: string | null; source: SetWire["source"]; reason: string; preparedBy: Actor; createdAt: Date; changes: ChangeWire[]; parent?: number }): SetWire {
  const id = store.nextSetId++;
  return {
    id, pageLabel: page.label, title: input.title, source: input.source, parentChangeSetId: input.parent ?? null,
    status: "draft", statusReason: null, reason: input.reason, setSha256: sha(`${page.label}:set:${id}:${input.changes.map((change) => change.desiredSha256).join(",")}`),
    preparedBy: input.preparedBy, approvedBy: null, createdAt: iso(input.createdAt), approvedAt: null, finishedAt: null,
    changes: input.changes, allowedActions: [],
  };
}

/** mia-1's history: an applied welcome edit, a stopped pins change waiting for the owner, an agent's draft. */
function seedSets(store: Store, page: DemoPage, now: Date): void {
  const facts = store.facts;
  const welcome = facts.automatedMessages[0]!;
  const welcomeWanted: PageChangeDesired = { kind: "automated_message", ruleId: welcome.id, triggerType: 3, tierId: null, delaySeconds: 30, cooldownSeconds: 0, content: "Hey you 💕 thanks for the follow! Say hi and I'll send you something sweet 😘" };
  const appliedAt = daysAgo(now, 3, 11);
  const applied = changeOf(store, 1, compile(facts, welcomeWanted), welcomeWanted, "applied");
  applied.steps = applied.steps.map((item) => ({ ...item, state: "applied", finishedAt: iso(new Date(appliedAt.getTime() + 41_000)) }));
  const first = newSet(store, page, { title: null, source: "owner_ui", reason: "Приветствие короче и с призывом написать", preparedBy: OWNER, createdAt: new Date(appliedAt.getTime() - 20 * 60_000), changes: [applied] });
  Object.assign(first, { status: "applied", approvedBy: OWNER, approvedAt: iso(new Date(appliedAt.getTime() - 5 * 60_000)), finishedAt: iso(new Date(appliedAt.getTime() + 41_000)) });
  // What Hub wrote is what it knows since: the rule as the change left it.
  facts.automatedMessages[0] = { ...welcome, delaySeconds: 30, content: (welcomeWanted as { content: string }).content };

  const mainWall = facts.walls[0]!.id;
  const pinsWanted: PageChangeDesired = { kind: "pins", wallId: mainWall, postIds: [ref(page, 5, 7), ref(page, 5, 1)] };
  const stoppedAt = hoursAgo(now, 20);
  const pins = changeOf(store, 1, compile(facts, pinsWanted), pinsWanted, "unknown");
  pins.statusReason = "step_unknown:no_answer";
  pins.steps = pins.steps.map((item, index) => (index === 0
    ? { ...item, state: "applied", finishedAt: iso(new Date(stoppedAt.getTime() - 50_000)) }
    : { ...item, state: "unknown", stateReason: "no_answer", finishedAt: iso(stoppedAt) }));
  const second = newSet(store, page, { title: "Закрепить новый пост на главной", source: "owner_ui", reason: "Новый пост с распродажей наверх, старый открепить", preparedBy: OWNER, createdAt: hoursAgo(now, 21), changes: [pins] });
  Object.assign(second, { status: "stopped", statusReason: "unknown_step", approvedBy: OWNER, approvedAt: iso(hoursAgo(now, 20.5)), finishedAt: iso(stoppedAt) });

  const nameWanted: PageChangeDesired = { kind: "display_name", displayName: `${page.displayName} 🎄` };
  const tagsWanted: PageChangeDesired = { kind: "tags", tags: [...facts.tags.map((tag) => tag.tag).filter((tag) => tag !== "texas"), "christmas", "cozy"] };
  const third = newSet(store, page, {
    title: null, source: "agent_key", reason: "К праздникам: ёлка в имени и зимние теги под новые посты", preparedBy: AGENT, createdAt: hoursAgo(now, 1.5),
    changes: [changeOf(store, 1, compile(facts, nameWanted), nameWanted), changeOf(store, 2, compile(facts, tagsWanted), tagsWanted)],
  });
  store.sets = [third, second, first];
}

function storeOf(page: DemoPage, now: Date): Store {
  let store = stores.get(page.label);
  if (store) return store;
  const fresh = hoursAgo(now, 0.7);
  const daily = hoursAgo(now, 5.2);
  store = {
    manageEnabled: page.label === "mia-1",
    autostop: page.label === "mia-2" ? "Fansly ответил 429 на запись тегов" : null,
    facts: factsOf(page),
    readAt: { profile: iso(fresh), settings: iso(daily), tags: iso(daily), automatedMessages: iso(daily), tiers: iso(daily), walls: iso(fresh) },
    writesLastDay: page.label === "mia-1" ? 3 : 0,
    sets: [],
    nextSetId: 1,
    nextChangeId: 1,
    nextStepId: 1,
    keys: new Map(),
  };
  if (page.label === "mia-1") seedSets(store, page, now);
  stores.set(page.label, store);
  return store;
}

/** The page of a request: a Fansly page of the demo and the owner's eyes only. */
function pageOf(request: DemoRequest): { page: DemoPage; store: Store } | DemoReply {
  const refused = ownerOnly(request);
  if (refused) return refused;
  const page = demoPage(String(request.params.pageLabel ?? ""));
  if (!page) return demoError(404, "Not Found", "Page not found");
  if (page.platform !== "fansly") return demoError(400, "Bad Request", "Page management is Fansly's only", { reason: "not_fansly" });
  return { page, store: storeOf(page, request.now) };
}

function setOf(store: Store, request: DemoRequest): SetWire | DemoReply {
  const set = store.sets.find((item) => item.id === Number(request.params.id));
  return set ?? demoError(404, "Not Found", "Change set not found");
}

function stateOf(page: DemoPage, store: Store): ManageState {
  return {
    pageLabel: page.label,
    platform: "fansly",
    globalEnabled: true,
    manageEnabled: store.manageEnabled,
    manageAutostopReason: store.autostop,
    writesLastDay: store.writesLastDay,
    dailyLimit: 20,
    browserTakesManage: null,
    forbiddenWords: forbiddenWordCount(page.modelSlug),
    state: store.facts,
    readAt: store.readAt,
    open: store.sets.filter((set) => set.status === "draft" || set.status === "approved" || set.status === "running").map((set) => shown(store, set)),
  };
}

const OPEN_CHANGE: readonly ChangeWire["status"][] = ["draft", "approved", "pre_reading", "waiting_think_time", "writing", "verifying", "unknown", "held"];

function prepare(store: Store, page: DemoPage, request: DemoRequest, input: { changes: PageChangeDesired[]; title: string | null; reason: string; key: string; source: SetWire["source"]; parent?: number }): SetWire | DemoReply {
  const known = store.keys.get(input.key);
  if (known !== undefined) {
    const set = store.sets.find((item) => item.id === known);
    if (set) return shown(store, set);
  }
  const compiled: Compiled[] = [];
  for (const desired of input.changes) {
    try {
      const change = compile(store.facts, desired);
      if (change.steps.length === 0) return demoError(400, "Bad Request", `The page shows this already (${change.kind})`, { reason: "nothing_to_change" });
      const blocking = change.texts.filter((text) => page.modelSlug === "mia-hart" && /\b(teen|young|schoolgirl|daddy)\b/i.test(text));
      if (blocking.length > 0) return demoError(400, "Bad Request", `The model's forbidden words in ${change.kind}`, { reason: "forbidden_word" });
      const busy = store.sets.flatMap((set) => set.changes).find((open) => open.entityKey === change.entityKey && OPEN_CHANGE.includes(open.status));
      if (busy) return demoError(409, "Conflict", `An open change of ${change.entityKey} exists (#${busy.id}, ${busy.status})`, { reason: "entity_busy" });
      compiled.push(change);
    } catch (error) {
      if (error instanceof Refusal) return demoError(400, "Bad Request", error.message, { reason: error.reason });
      throw error;
    }
  }
  const set = newSet(store, page, {
    title: input.title, source: input.source, reason: input.reason, preparedBy: OWNER, createdAt: request.now,
    changes: compiled.map((change, index) => changeOf(store, index + 1, change, input.changes[index]!)),
    ...(input.parent === undefined ? {} : { parent: input.parent }),
  });
  store.sets = [set, ...store.sets];
  store.keys.set(input.key, set.id);
  return shown(store, set);
}

/** The wanted state that takes an applied change back, as Hub's `undoOf`. */
function undoOf(change: ChangeWire): PageChangeDesired | null {
  const desired = change.desired as PageChangeDesired;
  const before = change.before;
  switch (desired.kind) {
    case "display_name": return typeof before === "string" && before !== "" ? { kind: "display_name", displayName: before } : null;
    case "bio": return { kind: "bio", about: typeof before === "string" ? before : "" };
    case "tags": return { kind: "tags", tags: Array.isArray(before) ? before.filter((tag): tag is string => typeof tag === "string") : [] };
    case "automated_message": {
      const was = before as { triggerType: 0 | 3 | 15; tierId: string | null; delaySeconds: number; cooldownSeconds: number; content: string } | null;
      if (desired.ruleId === null || was === null) return null;
      return { kind: "automated_message", ruleId: desired.ruleId, triggerType: was.triggerType, tierId: was.tierId, delaySeconds: was.delaySeconds, cooldownSeconds: was.cooldownSeconds, content: was.content };
    }
    case "tier": {
      const was = before as { name: string; color: string; benefits: string[] } | null;
      return was === null ? null : { kind: "tier", tierId: desired.tierId, name: was.name, color: was.color, benefits: was.benefits };
    }
    case "tier_order": return Array.isArray(before) ? { kind: "tier_order", tierIds: before as string[] } : null;
    case "wall": {
      const was = before as { name: string; hidden: boolean } | null;
      return was === null || desired.wallId === null ? null : { kind: "wall", wallId: desired.wallId, name: was.name, hidden: was.hidden };
    }
    case "wall_order": return Array.isArray(before) ? { kind: "wall_order", wallIds: before as string[] } : null;
    case "pins": return Array.isArray(before) ? { kind: "pins", wallId: desired.wallId, postIds: before as string[] } : null;
  }
}

export const pageManageHandlers: DemoHandlers = {
  adminPageManageState: (request) => {
    const found = pageOf(request);
    return isReply(found) ? found : stateOf(found.page, found.store);
  },

  adminPageManageSwitch: (request) => {
    const found = pageOf(request);
    if (isReply(found)) return found;
    const { page, store } = found;
    const body = request.body as { enabled?: boolean; clearAutostop?: boolean };
    if (body.enabled === true && store.autostop !== null && body.clearAutostop !== true) {
      return demoError(409, "Conflict", `The page's management is stopped (${store.autostop}): clear the stop to turn it on`, { reason: "page_manage_stopped" });
    }
    store.manageEnabled = body.enabled === true;
    if (body.clearAutostop === true) store.autostop = null;
    return stateOf(page, store);
  },

  adminPageChangeList: (request) => {
    const found = pageOf(request);
    if (isReply(found)) return found;
    const all = queryString(request, "status") === "all";
    const limit = queryNumber(request, "limit", 20);
    const sets = found.store.sets.filter((set) => all || set.status === "draft" || set.status === "approved" || set.status === "running");
    return { sets: sets.slice(0, limit).map((set) => shown(found.store, set)) };
  },

  adminPageChangeShow: (request) => {
    const found = pageOf(request);
    if (isReply(found)) return found;
    const set = setOf(found.store, request);
    return isReply(set) ? set : shown(found.store, set);
  },

  adminPageChangePrepare: (request) => {
    const found = pageOf(request);
    if (isReply(found)) return found;
    const { page, store } = found;
    if (!pageOn(store)) {
      return demoError(409, "Conflict", store.autostop === null ? "The page's management is off" : `The page's management is stopped: ${store.autostop}`, { reason: "page_manage_off" });
    }
    const body = request.body as { changes: PageChangeDesired[]; title?: string; reason: string; idempotencyKey: string };
    return prepare(store, page, request, { changes: body.changes, title: body.title ?? null, reason: body.reason.trim(), key: body.idempotencyKey, source: "owner_ui" });
  },

  adminPageChangeApprove: (request) => {
    const found = pageOf(request);
    if (isReply(found)) return found;
    const { store } = found;
    const set = setOf(store, request);
    if (isReply(set)) return set;
    if (set.status !== "draft") return demoError(409, "Conflict", `The set is ${set.status}, not a draft`, { reason: "not_draft" });
    if (!pageOn(store)) return demoError(409, "Conflict", "The page's management is off", { reason: "page_manage_off" });
    const body = request.body as { setSha256: string };
    if (body.setSha256 !== set.setSha256) return demoError(409, "Conflict", "The set is not as shown (its sha256 moved)", { reason: "set_changed" });
    Object.assign(set, {
      status: "approved", approvedBy: OWNER, approvedAt: iso(request.now),
      changes: set.changes.map((change, index) => ({
        ...change, status: "approved",
        steps: change.steps.map((item, at) => (index === 0 && at === 0 ? { ...item, notBefore: iso(new Date(request.now.getTime() + 25_000)) } : item)),
      })),
    });
    return shown(store, set);
  },

  adminPageChangeDiscard: (request) => {
    const found = pageOf(request);
    if (isReply(found)) return found;
    const { store } = found;
    const set = setOf(store, request);
    if (isReply(set)) return set;
    if (!allowedActions(store, set).includes("discard")) return demoError(409, "Conflict", `A ${set.status} set is not discarded: turn the page's management off to stop it`, { reason: "not_discardable" });
    const reason = String((request.body as { reason?: string }).reason ?? "").trim();
    Object.assign(set, {
      status: "discarded", statusReason: reason, finishedAt: iso(request.now),
      changes: set.changes.map((change) => ({ ...change, status: "discarded", statusReason: reason, steps: change.steps.map((item) => ({ ...item, state: "skipped", stateReason: "discarded", finishedAt: iso(request.now) })) })),
    });
    return shown(store, set);
  },

  adminPageChangeResolve: (request) => {
    const found = pageOf(request);
    if (isReply(found)) return found;
    const { store } = found;
    const set = setOf(store, request);
    if (isReply(set)) return set;
    const body = request.body as { changeId: number; outcome: "applied" | "not_applied"; reason: string };
    const change = set.changes.find((item) => item.id === body.changeId);
    if (!change) return demoError(404, "Not Found", "Change not found");
    if (change.status !== "unknown" && change.status !== "held") return demoError(409, "Conflict", `The change is ${change.status}: only an unknown or held one is resolved`, { reason: "not_resolvable" });
    change.status = body.outcome === "applied" ? "applied" : "refused";
    change.statusReason = `resolved:${body.reason.trim()}`;
    if (body.outcome === "applied" && change.kind === "pins") {
      const desired = change.desired as Extract<PageChangeDesired, { kind: "pins" }>;
      store.facts.pins = [...store.facts.pins.filter((pin) => pin.wallId !== desired.wallId), ...desired.postIds.map((postId, pos) => ({ postId, wallId: desired.wallId, pos }))];
    }
    return shown(store, set);
  },

  adminPageChangeUndo: (request) => {
    const found = pageOf(request);
    if (isReply(found)) return found;
    const { page, store } = found;
    const set = setOf(store, request);
    if (isReply(set)) return set;
    if (set.status !== "applied" && set.status !== "stopped") return demoError(409, "Conflict", `A ${set.status} set has nothing to undo`, { reason: "not_undoable" });
    const back = set.changes.filter((change) => change.status === "applied" && change.statusReason !== "already_matched").map(undoOf);
    if (back.length === 0 || back.some((desired) => desired === null)) return demoError(409, "Conflict", "Nothing of this set can be undone", { reason: "not_undoable" });
    const body = request.body as { reason: string; idempotencyKey: string };
    return prepare(store, page, request, { changes: back as PageChangeDesired[], title: `Откат #${set.id}`, reason: body.reason.trim(), key: body.idempotencyKey, source: "rollback", parent: set.id });
  },
};
