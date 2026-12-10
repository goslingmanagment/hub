import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { checkManageWrite } from "../apps/page-browser/src/policy/manage-checks.ts";
import { ReadMemo, type MemoRoute } from "../apps/page-browser/src/policy/read-memo.ts";

// The page's browser's own word on Hub's management writes (page management, protocol minor 11): a body passes only
// against what Fansly answered a moment ago to Hub's reads, as this operator saw them (its Read Memo). The bodies are
// the synthetic golden ones of the contract (tests/fixtures/fansly-manage/golden.json).

const golden = JSON.parse(readFileSync(new URL("./fixtures/fansly-manage/golden.json", import.meta.url), "utf8")) as {
  accountId: string;
  routes: Record<string, { path: string; body: string }>;
};
const A = golden.accountId;
const SESSION = "s".repeat(64);
const API = "https://apiv3.fansly.com/api/v1";

const ME = {
  account: {
    id: A, username: "x", displayName: null, about: "hi", location: "",
    avatar: { id: "900000000000000101" }, banner: { id: "900000000000000102" },
    profileSocials: [], profileBadges: [],
    pinnedPosts: [{ postId: "900000000000000702", accountId: A, pos: 0, wallId: "900000000000000600", createdAt: 1 }],
  },
};
const TIERS = [
  { id: "900000000000000401", accountId: A, name: "Basic", color: "#444444", pos: 0, price: 5000, maxSubscribers: 0, subscriptionBenefits: ["Erotic content", "Attention in DM"], includedTierIds: [], plans: [{ id: "900000000000000501", status: 1, billingCycle: 30, price: 7990, useAmounts: 0, promos: [] }] },
  { id: "900000000000000402", accountId: A, name: "Main", color: "#FF9800", pos: 0, price: 5000, maxSubscribers: 0, subscriptionBenefits: [], includedTierIds: [], plans: [{ id: "900000000000000502", status: 1, billingCycle: 30, price: 16990, useAmounts: 0, promos: [] }] },
  { id: "900000000000000403", accountId: A, name: "Close", color: "#FF6F61", pos: 0, price: 5000, maxSubscribers: 0, subscriptionBenefits: [], includedTierIds: [], plans: [{ id: "900000000000000503", status: 1, billingCycle: 30, price: 49990, useAmounts: 0, promos: [] }] },
];
const RULES = [
  { id: "900000000000000301", accountId: A, triggerType: 0, triggerMetadata: "", delay: 600000, cooldown: 0, messageTemplate: { type: 1, content: "thanks for the follow", attachments: [], senderId: A } },
  { id: "900000000000000302", accountId: A, triggerType: 7001, triggerMetadata: "", delay: 0, cooldown: 0, messageTemplate: { type: 1, content: "thank you for the tip", attachments: [], senderId: A } },
  { id: "900000000000000303", accountId: A, triggerType: 3, triggerMetadata: "", delay: 0, cooldown: 0, messageTemplate: { type: 1, content: "welcome", attachments: [{ contentType: 2, contentId: "857772656047443968" }], senderId: A } },
];
const WALLS = [
  { id: "900000000000000600", accountId: A, pos: 0, name: "Posts", description: "", private: 0, metadata: "", mainWall: true, defaultWall: true },
  { id: "900000000000000601", accountId: A, pos: 1, name: "Drafts", description: "", private: 1, metadata: "" },
  { id: "900000000000000602", accountId: A, pos: 2, name: "Nude FYP", description: "", private: 1, metadata: "{\"fypWall\":1}" },
];
const TAGS = [{ id: "900000000000000201", contentId: A, contentType: 12000, tag: "young" }, { id: "900000000000000202", contentId: "777", contentType: 1, tag: "teen" }];
const SETTINGS = { accountId: A, categories: [{ name: "account", inputs: [{ type: 1, name: "displayName", data: "{\"key\":\"displayName\",\"value\":null}" }] }] };

function world(reads: Partial<Record<string, unknown>> = {}, at = 1_000_000) {
  let now = at;
  const memo = new ReadMemo({ ttlMs: 300_000, now: () => now });
  const urls: Record<string, [MemoRoute, string]> = {
    me: ["account.me", "/account/me"],
    settings: ["settings.account", "/account/settings"],
    tags: ["discovery.tags", "/contentdiscovery/tags"],
    rules: ["message.automated", "/message/automated"],
    tiers: ["subscriptions.tiers", "/subscriptions/tiers"],
    walls: ["account.walls", "/account/walls?correlationPostIds="],
  };
  const all = { me: ME, settings: SETTINGS, tags: TAGS, rules: RULES, tiers: TIERS, walls: WALLS, ...reads };
  for (const [name, response] of Object.entries(all)) {
    if (response === undefined) continue;
    const [route, path] = urls[name] ?? (["posts.by_ids", `/post?ids=${name.slice(5)}`] as [MemoRoute, string]);
    const url = `${API}${path}${path.includes("?") ? "&" : "?"}ngsw-bypass=true`;
    const kept = memo.observe({ route, url, sessionFingerprint: SESSION, accountId: A, status: 200, source: "network", gateSentMono: now, body: Buffer.from(JSON.stringify({ success: true, response })) });
    expect(kept, name).toMatchObject({ kept: true });
  }
  return { memo, advance: (ms: number) => (now += ms) };
}

function check(route: string, body: string, memo: ReadMemo, path?: string) {
  const golden = Object.values(goldenOf(route))[0];
  return checkManageWrite({ route, url: new URL(`${API}${path ?? golden?.path ?? "/"}?ngsw-bypass=true`), body, memo, sessionFingerprint: SESSION, accountId: A, marginMs: 0 });
}

function goldenOf(route: string) {
  return Object.fromEntries(Object.entries(golden.routes).filter(([name]) => name === route || name.startsWith(`${route}.`)));
}

const POST_701 = { posts: [{ id: "900000000000000701", accountId: A, content: "about me", wallIds: [] }] };

describe("the Read Memo", () => {
  it("keeps a whole network answer of Hub's read, by its route and entity, for its term, once", () => {
    const { memo, advance } = world();
    const ctx = { sessionFingerprint: SESSION, accountId: A, marginMs: 0 };
    expect(memo.lookup("subscriptions.tiers", "page", ctx).ok).toBe(true);
    advance(299_000);
    expect(memo.lookup("subscriptions.tiers", "page", { ...ctx, marginMs: 21_000 })).toMatchObject({ ok: false });
    expect(memo.lookup("subscriptions.tiers", "page", ctx).ok).toBe(true);
    advance(2_000);
    expect(memo.lookup("subscriptions.tiers", "page", ctx)).toMatchObject({ ok: false });
    expect(memo.lookup("account.me", "page", { ...ctx, sessionFingerprint: "t".repeat(64) })).toMatchObject({ ok: false });
    memo.invalidate(["account.me"]);
    expect(memo.lookup("account.me", "page", ctx)).toMatchObject({ ok: false });
  });

  it("takes nothing but Fansly's whole answer to the route's exact path: no cache, no error, no other query, no other host", () => {
    const memo = new ReadMemo({ ttlMs: 300_000, now: () => 0 });
    const base = { route: "account.me", url: `${API}/account/me?ngsw-bypass=true`, sessionFingerprint: SESSION, accountId: A, status: 200, source: "network" as const, gateSentMono: 0, body: Buffer.from(JSON.stringify({ success: true, response: ME })) };
    expect(memo.observe(base)).toMatchObject({ kept: true, key: "page" });
    expect(memo.observe({ ...base, source: "cache_unconfirmed" })).toMatchObject({ kept: false });
    expect(memo.observe({ ...base, status: 304 })).toMatchObject({ kept: false });
    expect(memo.observe({ ...base, gateSentMono: null })).toMatchObject({ kept: false });
    expect(memo.observe({ ...base, accountId: null })).toMatchObject({ kept: false });
    expect(memo.observe({ ...base, body: Buffer.from(JSON.stringify({ success: false, error: {} })) })).toMatchObject({ kept: false });
    expect(memo.observe({ ...base, url: `${API}/account/me?x=1&ngsw-bypass=true` })).toMatchObject({ kept: false });
    expect(memo.observe({ ...base, url: `https://evil.example/api/v1/account/me?ngsw-bypass=true` })).toMatchObject({ kept: false });
    expect(memo.observe({ ...base, route: "posts.by_ids", url: `${API}/post?ids=1,2&ngsw-bypass=true` })).toMatchObject({ kept: false });
    expect(memo.observe({ ...base, route: "posts.by_ids", url: `${API}/post?ids=12&ngsw-bypass=true` })).toMatchObject({ kept: true, key: "post:12" });
    expect(memo.observe({ ...base, route: "account.walls", url: `${API}/account/walls?correlationPostIds=12&ngsw-bypass=true` })).toMatchObject({ kept: true, key: "post_walls:12" });
    expect(memo.observe({ ...base, route: "account.walls", url: `${API}/account/walls?correlationPostIds=&ngsw-bypass=true` })).toMatchObject({ kept: true, key: "page" });
  });
});

describe("a management write's body against the fresh read", () => {
  it("passes the site's own body of every route when the read agrees", () => {
    const { memo } = world({ "post:900000000000000701": POST_701 });
    const tiers = world({ rules: [{ ...RULES[0], triggerType: 15, triggerMetadata: "{\"subscriptionTierId\":\"900000000000000401\",\"subscriptionTierName\":\"Basic\"}" }] }).memo;
    const cases: Array<[string, string, ReadMemo]> = [
      ["manage.display_name", "manage.display_name", memo],
      ["manage.profile_bio", "manage.profile_bio", memo],
      ["manage.tag_add", "manage.tag_add", memo],
      ["manage.tag_delete", "manage.tag_delete", memo],
      ["manage.automated_create", "manage.automated_create", memo],
      ["manage.automated_edit", "manage.automated_edit", memo],
      ["manage.automated_edit", "manage.automated_edit.any_tier", tiers],
      ["manage.automated_edit", "manage.automated_edit.with_attachment", memo],
      ["manage.tier_edit", "manage.tier_edit", memo],
      ["manage.tier_order", "manage.tier_order", memo],
      ["manage.wall_save", "manage.wall_save.create", memo],
      ["manage.wall_save", "manage.wall_save.edit", memo],
      ["manage.pin_add", "manage.pin_add", memo],
    ];
    for (const [route, name, read] of cases) {
      const g = golden.routes[name]!;
      expect(checkManageWrite({ route, url: new URL(`${API}${g.path}?ngsw-bypass=true`), body: g.body, memo: read, sessionFingerprint: SESSION, accountId: A, marginMs: 0 }), name).toMatchObject({ ok: true });
    }
    // Order of the page's own walls and a move or removal of its own pin.
    const order = JSON.stringify({ wallOrder: ["900000000000000600", "900000000000000602", "900000000000000601"] });
    expect(check("manage.wall_order", order, memo, "/wall/editorder")).toMatchObject({ ok: true });
    const pin = { postId: "900000000000000702", wallId: "900000000000000600" };
    expect(check("manage.pin_move", JSON.stringify({ postId: pin.postId, direction: 1, wallId: pin.wallId }), memo, "/profile/pinned/update")).toMatchObject({ ok: true });
    expect(check("manage.pin_remove", JSON.stringify(pin), memo, "/profile/pinned/remove")).toMatchObject({ ok: true });
  });

  it("without a fresh read: memo_stale — nothing to check the body against", () => {
    const { memo, advance } = world({ tiers: undefined });
    expect(check("manage.tier_order", golden.routes["manage.tier_order"]!.body, memo)).toMatchObject({ ok: false, refusal: "memo_stale" });
    advance(400_000);
    expect(check("manage.tag_add", golden.routes["manage.tag_add"]!.body, memo)).toMatchObject({ ok: false, refusal: "memo_stale" });
    const other = checkManageWrite({ route: "manage.tag_add", url: new URL(`${API}/contentdiscovery/tags?ngsw-bypass=true`), body: golden.routes["manage.tag_add"]!.body, memo, sessionFingerprint: SESSION, accountId: null, marginMs: 0 });
    expect(other).toMatchObject({ ok: false, refusal: "memo_stale" });
  });

  it("a tier's money stays as read: a price, a plan, a promotion, a cap or an included tier changed is refused", () => {
    const { memo } = world();
    const base = JSON.parse(golden.routes["manage.tier_edit"]!.body) as Record<string, unknown> & { plans: Array<Record<string, unknown>> };
    const path = "/subscriptions/tiers/900000000000000401";
    const variants: Array<Record<string, unknown>> = [
      { ...base, price: 6000 },
      { ...base, pos: 3 },
      { ...base, maxSubscribers: 10 },
      { ...base, includedTierIds: ["900000000000000402"] },
      { ...base, plans: [{ ...base.plans[0], price: 1000 }] },
      { ...base, plans: [{ ...base.plans[0], status: 2 }] },
      { ...base, plans: [{ ...base.plans[0], promos: [{ id: "1" }] }] },
      { ...base, plans: [] },
      { ...base, id: "900000000000000402" },
      { ...base, options: ["x"] },
    ];
    for (const variant of variants) expect(check("manage.tier_edit", JSON.stringify(variant), memo, path), JSON.stringify(variant).slice(0, 80)).toMatchObject({ ok: false, refusal: "write_refused" });
    // The body under another tier's path, and a non-canonical spelling of the same body.
    expect(check("manage.tier_edit", golden.routes["manage.tier_edit"]!.body, memo, "/subscriptions/tiers/900000000000000402")).toMatchObject({ ok: false });
    expect(check("manage.tier_edit", golden.routes["manage.tier_edit"]!.body.replace(":", ": "), memo, path)).toMatchObject({ ok: false, refusal: "write_refused" });
  });

  it("refuses what the route must not touch: a second settings input, a nested repeated key, another avatar, a socials entry, another account's tag", () => {
    const { memo } = world();
    const twoInputs = JSON.stringify({ accountId: A, categories: [{ name: "account", inputs: [{ type: 1, name: "displayName", data: JSON.stringify({ key: "displayName", value: "Lily" }) }, { type: 1, name: "email", data: "{}" }] }] });
    expect(check("manage.display_name", twoInputs, memo)).toMatchObject({ ok: false, refusal: "write_refused" });
    const nested = JSON.stringify({ accountId: A, categories: [{ name: "account", inputs: [{ type: 1, name: "displayName", data: "{\"key\":\"displayName\",\"value\":\"Lily\",\"value\":\"x\"}" }] }] });
    expect(check("manage.display_name", nested, memo)).toMatchObject({ ok: false, refusal: "write_refused" });
    const bio = JSON.parse(golden.routes["manage.profile_bio"]!.body) as Record<string, unknown>;
    expect(check("manage.profile_bio", JSON.stringify({ ...bio, avatarId: "900000000000000999" }), memo)).toMatchObject({ ok: false, refusal: "write_refused" });
    expect(check("manage.profile_bio", JSON.stringify({ ...bio, socials: [{ providerId: "1", accountId: "", handle: "x" }] }), memo)).toMatchObject({ ok: false });
    expect(check("manage.tag_delete", JSON.stringify({ tagId: "900000000000000202" }), memo)).toMatchObject({ ok: false, refusal: "write_refused" });
    expect(check("manage.tag_add", JSON.stringify({ contentId: A, contentType: 12000, tag: "young" }), memo)).toMatchObject({ ok: false, refusal: "write_refused" });
  });

  it("an automated message: newly created rule without template.type accepts type 1; existing attachments must stay verbatim; tip/paid/tampered refused", () => {
    const { memo } = world();
    const edit = JSON.parse(golden.routes["manage.automated_edit"]!.body) as Record<string, unknown>;
    const withAtt = JSON.parse(golden.routes["manage.automated_edit.with_attachment"]!.body) as Record<string, unknown> & { messageTemplate: Record<string, unknown> };
    // Freshly created rule (messageTemplate.type omitted by Fansly): type 1 passes, type 2 refused.
    const createdNoType = world({ rules: [{ ...RULES[0], messageTemplate: { content: "thanks for the follow", attachments: [], senderId: A } }] }).memo;
    expect(check("manage.automated_edit", golden.routes["manage.automated_edit"]!.body, createdNoType)).toMatchObject({ ok: true });
    expect(check("manage.automated_edit", JSON.stringify({ ...edit, messageTemplate: { ...(edit.messageTemplate as Record<string, unknown>), type: 2 } }), createdNoType)).toMatchObject({ ok: false, refusal: "write_refused" });
    // Dropping, adding, or swapping attachments is refused.
    expect(check("manage.automated_edit", JSON.stringify({ ...edit, id: "900000000000000303", triggerType: 3, triggerMetadata: "" }), memo)).toMatchObject({ ok: false, refusal: "write_refused" });
    expect(check("manage.automated_edit", JSON.stringify({ ...withAtt, messageTemplate: { ...withAtt.messageTemplate, attachments: [{ messageId: null, pos: 0, contentId: "999999999999999999", contentType: 2 }] } }), memo)).toMatchObject({ ok: false, refusal: "write_refused" });
    expect(check("manage.automated_edit", JSON.stringify({ ...withAtt, messageTemplate: { ...withAtt.messageTemplate, attachments: [{ messageId: "1", pos: 0, contentId: "857772656047443968", contentType: 2 }] } }), memo)).toMatchObject({ ok: false, refusal: "write_refused" });
    // Tip rule, filter off subscriber trigger, unknown tier, paid rule, created-on rule — refused.
    expect(check("manage.automated_edit", JSON.stringify({ ...edit, id: "900000000000000302", triggerType: 0, triggerMetadata: "" }), memo)).toMatchObject({ ok: false, refusal: "write_refused" });
    expect(check("manage.automated_edit", JSON.stringify({ ...edit, triggerType: 3 }), memo)).toMatchObject({ ok: false, refusal: "write_refused" });
    expect(check("manage.automated_edit", JSON.stringify({ ...edit, triggerType: 7001, triggerMetadata: "" }), memo)).toMatchObject({ ok: false, refusal: "write_refused" });
    expect(check("manage.automated_edit", JSON.stringify({ ...edit, triggerMetadata: "{\"subscriptionTierId\":\"900000000000000999\"}" }), memo)).toMatchObject({ ok: false, refusal: "write_refused" });
    const paid = world({ rules: [{ ...RULES[0], messageTemplate: { ...RULES[0]!.messageTemplate, price: 5000 } }] }).memo;
    expect(check("manage.automated_edit", golden.routes["manage.automated_edit"]!.body, paid)).toMatchObject({ ok: false, refusal: "write_refused" });
    const create = JSON.parse(golden.routes["manage.automated_create"]!.body) as Record<string, unknown>;
    expect(check("manage.automated_create", JSON.stringify({ ...create, triggerType: 3 }), memo)).toMatchObject({ ok: false, refusal: "write_refused" });
  });

  it("walls and pins: the main wall, a repeated id in an order, a post of another account — refused", () => {
    const { memo } = world({ "post:900000000000000701": { posts: [{ id: "900000000000000701", accountId: "1", content: "x", wallIds: [] }] } });
    expect(check("manage.wall_save", JSON.stringify({ id: "900000000000000600", accountId: A, name: "Main", description: "", metadata: "", private: 1 }), memo)).toMatchObject({ ok: false, refusal: "write_refused" });
    expect(check("manage.wall_save", JSON.stringify({ id: "900000000000000602", accountId: A, name: "Nude FYP", description: "", metadata: "", private: 1 }), memo)).toMatchObject({ ok: false, refusal: "write_refused" });
    expect(check("manage.wall_order", JSON.stringify({ wallOrder: ["900000000000000600", "900000000000000601", "900000000000000601"] }), memo, "/wall/editorder")).toMatchObject({ ok: false });
    expect(check("manage.wall_order", JSON.stringify({ wallOrder: ["900000000000000601", "900000000000000600", "900000000000000602"] }), memo, "/wall/editorder")).toMatchObject({ ok: false });
    expect(check("manage.pin_add", golden.routes["manage.pin_add"]!.body, memo)).toMatchObject({ ok: false, refusal: "write_refused" });
    expect(check("manage.pin_remove", JSON.stringify({ postId: "900000000000000701", wallId: "900000000000000600" }), memo, "/profile/pinned/remove")).toMatchObject({ ok: false, refusal: "write_refused" });
  });
});
