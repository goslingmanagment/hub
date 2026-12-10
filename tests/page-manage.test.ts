import { describe, expect, it } from "vitest";

import { compilePageChange, overlayAppliedChanges, PageChangeRefusal, undoOf } from "../apps/runtime/src/services/page-changes/compile.ts";
import type { PageManageFacts } from "../apps/runtime/src/services/page-changes/state.ts";
import { pagePublishingPermissions } from "../apps/runtime/src/sync/fansly/browser-publishing.ts";
import { deriveStep, factsOfRead, nextPinMove, verifyStep, type StepIntent, type TierFacts } from "../apps/runtime/src/sync/fansly/manage/derive.ts";
import { manageGuard, pageChangeMatterKey, pageManageBudgetAllows, pageManageDailyLimit } from "../apps/runtime/src/sync/fansly/manage/module.ts";

// Page management (docs/plans/2026-12-10-page-management): what a change compiles to, what a step writes of a fresh
// read, and what stops it. A write to a live page is never derived from anything but the read a moment before it.

const ACCOUNT = "900000000000000001";

function facts(over: Partial<PageManageFacts> = {}): PageManageFacts {
  return {
    pageId: 1,
    accountId: ACCOUNT,
    displayName: "Lily",
    about: "old bio",
    socials: 0,
    badges: 0,
    tags: [{ id: "11", tag: "young" }, { id: "12", tag: "squirt" }],
    rules: [{ id: "31", triggerType: 3, tierId: null, delayMs: 25_000, cooldownMs: 0, content: "hi", attachments: 0 }],
    tiers: [
      { id: "41", name: "Basic", color: "#444444", pos: 0, benefits: ["a"], active: true, promos: false },
      { id: "42", name: "VIP", color: "#ff0000", pos: 1, benefits: [], active: true, promos: false },
    ],
    walls: [
      { id: "51", name: "Posts", pos: 0, hidden: false, main: true, default: true },
      { id: "52", name: "Nude FYP", pos: 1, hidden: true, main: false, default: false },
    ],
    pins: [{ postId: "61", wallId: "51", pos: 0, pinnedAtMs: 1 }, { postId: "62", wallId: "51", pos: 1, pinnedAtMs: 2 }],
    readAt: { profile: new Date(0), settings: new Date(0), tags: new Date(0), automatedMessages: new Date(0), tiers: new Date(0), walls: new Date(0) },
    ...over,
  };
}

const refusal = (run: () => unknown) => {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof PageChangeRefusal ? error.reason : String(error);
  }
};

describe("a change compiled against what Hub knows", () => {
  it("a whole set of tags: the removals first, then the additions, each with the tags the page should show before it", () => {
    const change = compilePageChange(facts(), { kind: "tags", tags: ["squirt", "redhead"] });
    expect(change.steps).toEqual([
      { route: "manage.tag_delete", tag: "young", expected: ["squirt", "young"] },
      { route: "manage.tag_add", tag: "redhead", expected: ["squirt"] },
    ]);
    // Only the words it writes are checked against the dictionary, never the ones it takes off.
    expect(change.texts).toEqual(["redhead"]);
  });

  it("refuses what is so already, what Hub does not write, and an order that misses one", () => {
    expect(refusal(() => compilePageChange(facts(), { kind: "display_name", displayName: "Lily" }))).toBe("nothing_to_change");
    expect(refusal(() => compilePageChange(facts({ socials: 1 }), { kind: "bio", about: "x" }))).toBe("profile_has_socials_or_badges");
    expect(refusal(() => compilePageChange(facts(), { kind: "wall", wallId: "51", name: "All", hidden: false }))).toBe("main_or_default_wall");
    expect(compilePageChange(facts({ rules: [{ ...facts().rules[0]!, attachments: 2 }] }), { kind: "automated_message", ruleId: "31", triggerType: 3, tierId: null, delaySeconds: 25, cooldownSeconds: 0, content: "hey" }).warnings)
      .toContain("Вложения правила сохраняются как есть и не меняются.");
    expect(refusal(() => compilePageChange(facts({ tiers: [{ ...facts().tiers[0]!, promos: true }, facts().tiers[1]!] }), { kind: "tier", tierId: "41", name: "B", color: "#444444", benefits: [] }))).toBe("tier_has_promotions");
    expect(refusal(() => compilePageChange(facts(), { kind: "tier_order", tierIds: ["42"] }))).toBe("not_every_tier");
    expect(refusal(() => compilePageChange(facts(), { kind: "wall_order", wallIds: ["52"] }))).toBe("not_every_wall");
    expect(compilePageChange(facts(), { kind: "wall_order", wallIds: ["52", "51"] }).steps).toEqual([{ route: "manage.wall_order", wallIds: ["52", "51"] }]);
  });

  it("a new automated message is created off and switched on by its own edit of the rule the create made", () => {
    const change = compilePageChange(facts(), { kind: "automated_message", ruleId: null, triggerType: 3, tierId: null, delaySeconds: 30, cooldownSeconds: 0, content: "welcome" });
    expect(change.steps.map((step) => step.route)).toEqual(["manage.automated_create", "manage.automated_edit"]);
    expect(change.steps[1]).toMatchObject({ ruleId: null, createdBy: 1, wanted: { triggerType: 3, delayMs: 30_000 } });
    expect(change.warnings.length).toBeGreaterThan(0);
  });

  it("pins: the removals, the additions from the bottom of the wanted order up, then the moves it still needs", () => {
    const change = compilePageChange(facts(), { kind: "pins", wallId: "51", postIds: ["63", "62", "61"] });
    expect(change.steps.map((step) => step.route)).toEqual(["manage.pin_add", "manage.pin_move"]);
    expect(nextPinMove(["63", "61", "62"], ["63", "62", "61"])).toEqual({ postId: "62", direction: 1 });
    expect(nextPinMove(["63", "62", "61"], ["63", "62", "61"])).toBeNull();
  });

  it("is compiled against Hub's own applied changes laid over its older reads, and an undo goes back to what was before", () => {
    const known = overlayAppliedChanges(facts(), [{ desired: { kind: "display_name", displayName: "Lily B" }, finishedAt: new Date(1_000), stepAfters: [] }]);
    expect(known.displayName).toBe("Lily B");
    expect(undoOf({ desired: { kind: "display_name", displayName: "Lily B" }, before: "Lily", stepAfters: [] })).toEqual({ desired: { kind: "display_name", displayName: "Lily" } });
    // Fansly never clears a name: no undo to none.
    expect(undoOf({ desired: { kind: "display_name", displayName: "Lily" }, before: null, stepAfters: [] })).toEqual({ reason: "display_name_cannot_be_cleared" });
    expect(undoOf({ desired: { kind: "wall", wallId: null, name: "Ass", hidden: false }, before: null, stepAfters: [{ wallId: "55" }] }))
      .toEqual({ desired: { kind: "wall", wallId: "55", name: "Ass", hidden: true } });
  });
});

describe("a step's write, of the read a moment before it", () => {
  const tiersRead = (price: number) => factsOfRead("subscriptions.tiers", [{
    id: "41", accountId: ACCOUNT, name: "Basic", color: "#444444", price, pos: 0, maxSubscribers: 0, subscriptionBenefits: ["a"], includedTierIds: [], options: [],
    plans: [{ id: "71", status: 1, billingCycle: 30, price: 7990, useAmounts: 0, promos: [] }],
  }], ACCOUNT) as TierFacts[];

  it("writes only from the page as it is: already so is no write, another hand's change is stale", () => {
    const intent: StepIntent = { route: "manage.display_name", displayName: "Lily B", before: "Lily" };
    const read = (name: string) => ({ "settings.account": { accountId: ACCOUNT, displayName: name } });
    expect(deriveStep({ intent, reads: read("Lily B"), accountId: ACCOUNT, earlier: new Map() }).kind).toBe("matched");
    expect(deriveStep({ intent, reads: read("Someone"), accountId: ACCOUNT, earlier: new Map() })).toEqual({ kind: "stale", reason: "display_name_changed" });
    expect(deriveStep({ intent, reads: read("Lily"), accountId: ACCOUNT, earlier: new Map() })).toMatchObject({ kind: "write", params: { accountId: ACCOUNT, displayName: "Lily B" } });
    expect(deriveStep({ intent, reads: {}, accountId: ACCOUNT, earlier: new Map() })).toEqual({ kind: "refuse", reason: "read_missing:settings.account" });
  });

  it("a tier's words change, its prices and plans go back as read, and a readback that shows them moved holds", () => {
    const intent: StepIntent = { route: "manage.tier_edit", tierId: "41", wanted: { name: "Basic+", color: "#444444", benefits: ["a"] }, before: { name: "Basic", color: "#444444", benefits: ["a"] } };
    const derived = deriveStep({ intent, reads: { "subscriptions.tiers": tiersRead(5000) }, accountId: ACCOUNT, earlier: new Map() });
    expect(derived).toMatchObject({ kind: "write", params: { tierId: "41", tier: { name: "Basic+", price: 5000, plans: [{ id: "71", price: 7990, status: 1 }] } } });
    if (derived.kind !== "write") throw new Error("no write");
    const renamed = (price: number) => tiersRead(price).map((tier) => ({ ...tier, name: "Basic+" }));
    expect(verifyStep({ intent, reads: { "subscriptions.tiers": renamed(5000) }, params: derived.params as never, liveBefore: derived.liveBefore }).ok).toBe(true);
    expect(verifyStep({ intent, reads: { "subscriptions.tiers": renamed(6000) }, params: derived.params as never, liveBefore: derived.liveBefore }))
      .toEqual({ ok: false, reason: "tier_prices_moved" });
  });

  it("a success answer proves nothing: a name Fansly left as it was holds the change", () => {
    const intent: StepIntent = { route: "manage.display_name", displayName: "Lily B", before: "Lily" };
    expect(verifyStep({ intent, reads: { "settings.account": { accountId: ACCOUNT, displayName: "Lily" } }, params: {}, liveBefore: null }))
      .toEqual({ ok: false, reason: "display_name_not_changed" });
  });

  it("the switch-on edit of a new rule names the rule its create made, found by the read after the create", () => {
    const create: StepIntent = { route: "manage.automated_create", delayMs: 30_000, content: "welcome", ruleIdsBefore: ["31"] };
    const rules = factsOfRead("message.automated", [
      { id: "31", accountId: ACCOUNT, triggerType: 3, triggerMetadata: "", delay: 25_000, cooldown: 0, messageTemplate: { type: 1, content: "hi", attachments: [{ contentId: "857772656047443968", contentType: 2 }] } },
      { id: "32", accountId: ACCOUNT, triggerType: 0, triggerMetadata: "", delay: 30_000, cooldown: 0, messageTemplate: { content: "welcome", attachments: [] } },
    ], ACCOUNT);
    expect(verifyStep({ intent: create, reads: { "message.automated": rules }, params: {}, liveBefore: null })).toEqual({ ok: true, after: { ruleId: "32" } });
    // Freshly created rule has no `messageTemplate.type` until first edit -> defaults to 1.
    const edit: StepIntent = { route: "manage.automated_edit", ruleId: null, createdBy: 1, wanted: { triggerType: 3, tierId: null, delayMs: 30_000, cooldownMs: 0, content: "welcome" }, before: null };
    expect(deriveStep({ intent: edit, reads: { "message.automated": rules }, accountId: ACCOUNT, earlier: new Map([[1, { ruleId: "32" }]]) }))
      .toMatchObject({ kind: "write", params: { id: "32", triggerType: 3, triggerMetadata: { kind: "none" }, templateType: 1, attachments: [] } });
    // Existing rule with attachment preserves attachments verbatim and holds if readback drops them.
    const editAttached: StepIntent = {
      route: "manage.automated_edit",
      ruleId: "31",
      createdBy: null,
      wanted: { triggerType: 3, tierId: null, delayMs: 25_000, cooldownMs: 0, content: "new hi" },
      before: { triggerType: 3, tierId: null, delayMs: 25_000, cooldownMs: 0, content: "hi" },
    };
    const derived = deriveStep({ intent: editAttached, reads: { "message.automated": rules }, accountId: ACCOUNT, earlier: new Map() });
    expect(derived).toMatchObject({
      kind: "write",
      params: { id: "31", templateType: 1, attachments: [{ contentId: "857772656047443968", contentType: 2 }], content: "new hi" },
    });
    if (derived.kind !== "write") throw new Error("expected write");
    const afterKept = factsOfRead("message.automated", [
      { id: "31", accountId: ACCOUNT, triggerType: 3, triggerMetadata: "", delay: 25_000, cooldown: 0, messageTemplate: { type: 1, content: "new hi", attachments: [{ contentId: "857772656047443968", contentType: 2 }] } },
    ], ACCOUNT);
    const afterDropped = factsOfRead("message.automated", [
      { id: "31", accountId: ACCOUNT, triggerType: 3, triggerMetadata: "", delay: 25_000, cooldown: 0, messageTemplate: { type: 1, content: "new hi", attachments: [] } },
    ], ACCOUNT);
    expect(verifyStep({ intent: editAttached, reads: { "message.automated": afterKept }, params: derived.params as never, liveBefore: derived.liveBefore }))
      .toEqual({ ok: true, after: { ruleId: "31" } });
    expect(verifyStep({ intent: editAttached, reads: { "message.automated": afterDropped }, params: derived.params as never, liveBefore: derived.liveBefore }))
      .toEqual({ ok: false, reason: "rule_attachments_moved" });
    // Trigger 15 (new subscriber, any tier): Fansly returns `triggerMetadata: ""` on GET after POST with `null`.
    const editSubAnyTier: StepIntent = {
      route: "manage.automated_edit",
      ruleId: "32",
      createdBy: null,
      wanted: { triggerType: 15, tierId: null, delayMs: 0, cooldownMs: 0, content: "welcome" },
      before: { triggerType: 0, tierId: null, delayMs: 0, cooldownMs: 0, content: "welcome" },
    };
    const subAnyTierRead = factsOfRead("message.automated", [
      { id: "32", accountId: ACCOUNT, triggerType: 15, triggerMetadata: "", delay: 0, cooldown: 0, messageTemplate: { type: 1, content: "welcome", attachments: [] } },
    ], ACCOUNT);
    expect(verifyStep({ intent: editSubAnyTier, reads: { "message.automated": subAnyTierRead }, params: { id: "32" }, liveBefore: { attachments: [] } }))
      .toEqual({ ok: true, after: { ruleId: "32" } });
  });
});

describe("what stops a change before its write", () => {
  const on = { manageEnabled: true, manageAutostopReason: null, publishingAutostopReason: null };
  const go = { globalEnabled: true, page: on, testPage: false, routeVerified: true, transportManage: true };

  it("fails closed: a test page, a stop, either switch off, an unverified route; a browser that takes none waits", () => {
    expect(manageGuard(go)).toEqual({ kind: "go" });
    expect(manageGuard({ ...go, testPage: true })).toEqual({ kind: "stop", reason: "test_page" });
    expect(manageGuard({ ...go, page: { ...on, publishingAutostopReason: "fansly_http_403" } })).toEqual({ kind: "stop", reason: "page_stopped:fansly_http_403" });
    expect(manageGuard({ ...go, globalEnabled: false })).toEqual({ kind: "stop", reason: "manage_off" });
    expect(manageGuard({ ...go, page: { ...on, manageEnabled: false } })).toEqual({ kind: "stop", reason: "page_manage_off" });
    expect(manageGuard({ ...go, routeVerified: false })).toEqual({ kind: "stop", reason: "route_unverified" });
    expect(manageGuard({ ...go, transportManage: false })).toEqual({ kind: "wait", reason: "transport_cannot_manage" });
  });

  it("counts the rolling day: never over the code's ceiling, an undo's own reserve beside it", () => {
    expect(pageManageDailyLimit(3)).toBe(3);
    expect(pageManageDailyLimit(500)).toBe(200);
    expect(pageManageDailyLimit(undefined)).toBe(0);
    expect(pageManageBudgetAllows({ all: 2, rollback: 0 }, 3, false)).toBe(true);
    expect(pageManageBudgetAllows({ all: 3, rollback: 0 }, 3, false)).toBe(false);
    expect(pageManageBudgetAllows({ all: 3, rollback: 0 }, 3, true)).toBe(true);
    expect(pageManageBudgetAllows({ all: 5, rollback: 2 }, 3, true)).toBe(false);
    expect(pageManageBudgetAllows({ all: 0, rollback: 0 }, 0, true)).toBe(false);
  });

  it("gives the page's browser `manage` only with both switches on and no stop, and says nothing of it to an older operator", () => {
    const page = { enabled: true, autostopReason: null };
    expect(pagePublishingPermissions({ publishingEnabled: true, page })).toEqual({ create: true, withdraw: true });
    expect(pagePublishingPermissions({ publishingEnabled: false, page, manage: { enabled: true, page: { manageEnabled: true, manageAutostopReason: null } } }))
      .toEqual({ create: false, withdraw: true, manage: true });
    expect(pagePublishingPermissions({ publishingEnabled: true, page, manage: { enabled: false, page: { manageEnabled: true, manageAutostopReason: null } } }).manage).toBe(false);
    expect(pagePublishingPermissions({ publishingEnabled: true, page: { enabled: true, autostopReason: "browser_challenge" }, manage: { enabled: true, page: { manageEnabled: true, manageAutostopReason: null } } }).manage).toBe(false);
  });

  it("prefixes every stopped change's matter key with its exact kind (matters_reason_key_check)", () => {
    for (const status of ["unknown", "held", "rejected"] as const) {
      const kind = `page_change.${status}`;
      const key = pageChangeMatterKey(status, 42);
      expect(key).toBe(`${kind}:42`);
      expect(key.startsWith(`${kind}:`)).toBe(true);
    }
  });
});
