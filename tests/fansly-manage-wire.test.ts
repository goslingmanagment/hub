import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  buildFanslyWireBody,
  buildFanslyWireUrl,
  FANSLY_MANAGE_WIRE_IDS,
  FANSLY_MANAGE_WIRE_SPECS,
  fanslyWireSpec,
  fanslyWritePermission,
  isFanslyWriteSendable,
  type FanslyManageParams,
  type FanslyManageWireId,
} from "../packages/fansly/src/index.ts";

// Page management's routes (docs/plans/2026-12-10-page-management): each builds, byte for byte, the body the site's
// own form sent on the test model (tests/fixtures/fansly-manage/golden.json — synthetic ids, the site's key order).

const golden = JSON.parse(readFileSync(new URL("./fixtures/fansly-manage/golden.json", import.meta.url), "utf8")) as {
  accountId: string;
  routes: Record<string, { path: string; body: string; input: Record<string, unknown>; read?: Record<string, unknown> }>;
};
const A = golden.accountId;
const API = "https://apiv3.fansly.com/api/v1";
const g = (name: string) => golden.routes[name]!;

/** Each golden case as the route's parameters: what Hub derives from the fresh read and the change. */
const CASES: Array<{ name: string; id: FanslyManageWireId; params: FanslyManageParams[FanslyManageWireId] }> = [
  { name: "manage.display_name", id: "manage.display_name", params: { accountId: A, displayName: "Lily" } },
  { name: "manage.profile_bio", id: "manage.profile_bio", params: { avatarId: "900000000000000101", bannerId: "900000000000000102", about: g("manage.profile_bio").input.about as string, location: "" } },
  { name: "manage.tag_add", id: "manage.tag_add", params: { accountId: A, tag: "blonde" } },
  { name: "manage.tag_delete", id: "manage.tag_delete", params: { tagId: "900000000000000201" } },
  { name: "manage.automated_create", id: "manage.automated_create", params: { delayMs: 600000, content: "thanks for the follow" } },
  {
    name: "manage.automated_edit",
    id: "manage.automated_edit",
    params: { id: "900000000000000301", accountId: A, triggerType: 15, triggerMetadata: { kind: "tier", tierId: "900000000000000401" }, delayMs: 600000, cooldownMs: 3600000, templateType: 1, attachments: [], content: "thanks for the follow" },
  },
  {
    name: "manage.automated_edit.any_tier",
    id: "manage.automated_edit",
    params: { id: "900000000000000301", accountId: A, triggerType: 15, triggerMetadata: { kind: "any_tier" }, delayMs: 600000, cooldownMs: 3600000, templateType: 1, attachments: [], content: "thanks for the follow" },
  },
  {
    name: "manage.automated_edit.with_attachment",
    id: "manage.automated_edit",
    params: { id: "900000000000000303", accountId: A, triggerType: 3, triggerMetadata: { kind: "none" }, delayMs: 0, cooldownMs: 0, templateType: 1, attachments: [{ contentId: "857772656047443968", contentType: 2 }], content: "hii, lily here 🖤" },
  },
  {
    name: "manage.tier_edit",
    id: "manage.tier_edit",
    params: {
      tierId: "900000000000000401",
      tier: {
        accountId: A, name: "nudes 📸", color: "#444444", price: 5000, pos: 0, maxSubscribers: 0,
        subscriptionBenefits: ["all my nude pics and photo walls", "dms open, i reply"], includedTierIds: [],
        plans: [{ id: "900000000000000501", status: 1, billingCycle: 30, price: 7990, useAmounts: 0, promos: [] }],
      },
    },
  },
  { name: "manage.tier_order", id: "manage.tier_order", params: { tierIds: ["900000000000000402", "900000000000000401", "900000000000000403"] } },
  { name: "manage.wall_save.create", id: "manage.wall_save", params: { wallId: null, accountId: A, name: "Ass", description: "", metadata: "", private: 0 } },
  { name: "manage.wall_save.edit", id: "manage.wall_save", params: { wallId: "900000000000000601", accountId: A, name: "Drafts 2", description: "", metadata: "", private: 1 } },
  { name: "manage.wall_order", id: "manage.wall_order", params: { wallIds: ["900000000000000600", "900000000000000602", "900000000000000601"] } },
  { name: "manage.pin_add", id: "manage.pin_add", params: { postId: "900000000000000701", wallId: "900000000000000600" } },
  { name: "manage.pin_move", id: "manage.pin_move", params: { postId: "900000000000000701", wallId: "900000000000000600", direction: 2 } },
  { name: "manage.pin_remove", id: "manage.pin_remove", params: { postId: "900000000000000701", wallId: "900000000000000600" } },
];

describe("page management's routes", () => {
  it("build the site's own bodies, byte for byte, on the site's own paths", () => {
    expect(new Set(CASES.map((c) => c.id))).toEqual(new Set(FANSLY_MANAGE_WIRE_IDS));
    for (const c of CASES) {
      const expected = g(c.name);
      expect(buildFanslyWireBody(c.id, c.params as never), c.name).toBe(expected.body);
      expect(buildFanslyWireUrl(c.id, c.params as never, API), c.name).toBe(`${API}${expected.path}?ngsw-bypass=true`);
    }
  });

  it("go under the page's third permission, and a write the table does not name has none", () => {
    for (const id of FANSLY_MANAGE_WIRE_IDS) expect(fanslyWritePermission(id), id).toBe("manage");
    expect(fanslyWritePermission("publish.post_delete")).toBe("withdraw");
    expect(fanslyWritePermission("lists.add")).toBe("create");
    expect(() => fanslyWritePermission("publish.something_new")).toThrow(RangeError);
  });

  it("refuse what Hub never sends: a rule created on, a tier filter off a subscriber trigger, a plan with promotions, an id that is no number", () => {
    expect(() => buildFanslyWireBody("manage.automated_edit", { ...(CASES[5]!.params as FanslyManageParams["manage.automated_edit"]), triggerType: 3 } as never)).toThrow(RangeError);
    expect(() => buildFanslyWireBody("manage.automated_edit", { ...(CASES[5]!.params as FanslyManageParams["manage.automated_edit"]), triggerType: 7001 } as never)).toThrow(RangeError);
    const tier = CASES.find((item) => item.id === "manage.tier_edit")!.params as FanslyManageParams["manage.tier_edit"];
    expect(() => buildFanslyWireBody("manage.tier_edit", { ...tier, tier: { ...tier.tier, plans: [{ ...tier.tier.plans[0]!, promos: [{ id: "1" }] }] } })).toThrow(RangeError);
    expect(() => buildFanslyWireUrl("manage.tier_edit", { ...tier, tierId: "order" }, API)).toThrow(RangeError);
    expect(() => buildFanslyWireBody("manage.display_name", { accountId: A, displayName: "" })).toThrow(RangeError);
    expect(() => buildFanslyWireBody("manage.wall_order", { wallIds: ["1", "1"] })).toThrow(RangeError);
  });

  it("are sendable once listed verified: every route captured live (P0), each with its golden body", () => {
    for (const id of FANSLY_MANAGE_WIRE_IDS) {
      expect(fanslyWireSpec(id).writeContract, id).toBe(isFanslyWriteSendable(id) ? "verified" : "unverified");
      expect(FANSLY_MANAGE_WIRE_SPECS[id].method).toBe("POST");
      expect(isFanslyWriteSendable(id), id).toBe(true);
      expect(CASES.some((item) => item.id === id), `${id}: a golden body`).toBe(true);
    }
  });
});
