import { describe, expect, it } from "vitest";

import { FANSLY_WIRE_SPECS } from "@agency_hub_core/fansly";

import { plansBeforeGate } from "../apps/runtime/src/sync/engine/resource.ts";
import {
  createFanslyRegistry,
  FANSLY_RESOURCE_SPECS,
  fanslyNewPageKeys,
  fanslyNewPageWork,
  type ResourceSpec,
  type Trigger,
} from "../apps/runtime/src/sync/fansly/registry.ts";
import { routeHoldAfter } from "../apps/runtime/src/sync/engine/route-holds.ts";
import { RouteClocks, routeExclusions } from "../apps/runtime/src/sync/engine/route-policy.ts";
import { DM_LIST_READ_KEYS } from "../apps/runtime/src/sync/fansly/resources/dm-conversations.ts";
import type { FanslyRoute } from "../apps/runtime/src/sync/fansly/routes.ts";

// The Fansly registry (design §4.4, §4.5): every legacy stream of a Fansly
// page and every legacy sender (maps/senders.md §3, the send guard's closed
// `source` vocabulary) is taken over by at least one entry or carries an
// explicit disposition with its reason — "ни один ключ не удаляется молча".

function byKey(key: string): ResourceSpec {
  const spec = FANSLY_RESOURCE_SPECS.find((entry) => entry.key === key);
  if (spec === undefined) throw new Error(`no registry entry ${key}`);
  return spec;
}

describe("the Fansly registry table", () => {
  it("builds: keys well formed and unique, every poll with a period", () => {
    expect(() => createFanslyRegistry()).not.toThrow();
    const keys = FANSLY_RESOURCE_SPECS.map((spec) => spec.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const spec of FANSLY_RESOURCE_SPECS) {
      expect(spec.key.split(".")[0], spec.key).toBe(spec.file);
    }
  });

  it("names only known wire routes", () => {
    const ids = new Set(Object.keys(FANSLY_WIRE_SPECS));
    for (const spec of FANSLY_RESOURCE_SPECS) {
      for (const operation of spec.operations) expect(ids.has(operation), `${spec.key}: ${operation}`).toBe(true);
      if (spec.http) {
        expect(spec.operations.length > 0 || spec.key === "probe.manual", spec.key).toBe(true);
      }
    }
  });

  it("the conversation list's follow-ups are triggers of the entries they create (design §5.3)", () => {
    // A list read asks for a chat's messages (urgent from find and ws-down,
    // planned from head, full and detail — urgent from them too for a chat a
    // `.find` is open for, step 3b) and a group detail; no account probe since
    // a lookup miss excludes no chat (arena "vanished chat" §6).
    expect(byKey("dm-messages.head").triggers).toEqual(expect.arrayContaining([
      "apply:dm-conversations.find", "apply:dm-conversations.ws-down",
      "apply:dm-conversations.head", "apply:dm-conversations.full", "apply:dm-conversations.detail",
    ]));
    expect(byKey("dm-messages.catchup").triggers).toEqual(expect.arrayContaining([
      "apply:dm-conversations.head", "apply:dm-conversations.full", "apply:dm-conversations.detail",
    ]));
    expect(byKey("dm-conversations.detail").triggers).toEqual(["apply:dm-conversations.*"]);
    for (const key of ["dm-conversations.head", "dm-conversations.full"]) expect(byKey(key).kind, key).toBe("poll");
    expect(byKey("dm-conversations.full").period?.everyMs).toBe(86_400_000);
    expect(byKey("dm-conversations.head").period?.everyMs).toBe(30 * 60_000);
  });

  it("a `.find`'s shared list-head read may be any key of the list route, and its closure is a local step (step 3b, plan PR 1-3)", async () => {
    // Every key that reads the list writes each page through the list's
    // writer: an applied read of the head by any of them answers a find.
    const listReaders = FANSLY_RESOURCE_SPECS.filter((spec) => spec.operations.includes("messaging.groups")).map((spec) => spec.key);
    expect([...DM_LIST_READ_KEYS].sort()).toEqual(listReaders.sort());
    expect(plansBeforeGate(byKey("dm-conversations.find"))).toBe(true);
    expect(typeof (await createFanslyRegistry().module("dm-conversations.find")).applyLocal).toBe("function");
  });

  it("a route's 429 leaves out exactly the keys all of whose routes it holds (owner decisions №14, №20 → №22)", () => {
    const now = new Date("2026-10-03T12:00:00.000Z");
    const heldOnly = (route: FanslyRoute): string[] => {
      const hold = routeHoldAfter({ route, entry: null, now, httpStatus: 429, retryAfterMs: 60_000, attemptId: 1, jitter: () => 0 })!;
      const clocks = new RouteClocks({ sends: [], state: { routes: { [route]: hold.entry } } });
      return routeExclusions(FANSLY_RESOURCE_SPECS, clocks, now);
    };
    const onlyReading = (route: FanslyRoute) => FANSLY_RESOURCE_SPECS
      .filter((spec) => spec.operations.length > 0 && spec.operations.every((operation) => operation === route))
      .map((spec) => spec.key)
      .sort();
    // The list: the keys that can only read it; `.find` reads it too, but goes
    // on through the group detail.
    expect(heldOnly("messaging.groups")).toEqual(onlyReading("messaging.groups"));
    expect(heldOnly("messaging.groups")).toEqual(["dm-conversations.full", "dm-conversations.head", "dm-conversations.ws-down", "repair.ws-gap"]);
    expect(byKey("dm-conversations.find").operations).toEqual(["messaging.groups", "group.detail"]);
    // The media statistics: the walk alone; every wire route on the endpoint is that one route.
    const onEndpoint = Object.values(FANSLY_WIRE_SPECS)
      .filter((spec) => spec.endpointTemplate === FANSLY_WIRE_SPECS["media.offer_stats"].endpointTemplate)
      .map((spec) => spec.id);
    expect(onEndpoint).toEqual(["media.offer_stats"]);
    expect(heldOnly("media.offer_stats")).toEqual(["media-stats.walk"]);
    // Live confirmations: the head read's route held leaves out the keys of that route only.
    expect(heldOnly("messages.page")).toEqual(onlyReading("messages.page"));
  });

  it("I12: a history walk only on a request", () => {
    const history = byKey("dm-messages.history");
    expect(history.triggers).toEqual(["request"]);
    expect(history.class).toBe("requests");
    expect(history.kind).toBe("goal");
    expect(FANSLY_RESOURCE_SPECS.filter((spec) => spec.class === "requests").map((spec) => spec.key)).toEqual(["dm-messages.history"]);
  });

  it("only the keys whose 401/403 is never the page session's scope them to the subject (G16, E8)", async () => {
    const scoped = FANSLY_RESOURCE_SPECS.filter((spec) => spec.subjectScopedAuthStatuses !== undefined)
      .map((spec) => [spec.key, spec.subjectScopedAuthStatuses]);
    // A CDN hop carries no session: its 401/403 is the signed URL's; an
    // excluded chat may be forbidden while the session is fine (S3-06) — its
    // 401 stays the page's.
    expect(scoped).toEqual([
      ["media-download.fetch", [401, 403]],
      ["media-look.fetch", [401, 403]],
      ["avatar.fetch", [401, 403]],
      ["probe.excluded-chat", [403]],
    ]);
    expect(byKey("media-download.fetch").operations).toEqual(["cdn.media"]);
    // An agent's media look rides the same CDN route with its own key and breaker.
    expect(byKey("media-look.fetch")).toMatchObject({ file: "media-look", class: "planned", triggers: ["api", "apply:media-look.resolve"], operations: ["cdn.media"] });
    // So does a face: only the applies that read a profile ask for one, never a person or an agent.
    expect(byKey("avatar.fetch")).toMatchObject({
      file: "avatar", class: "planned", yieldsToUrgent: true, triggers: ["apply:account.*", "apply:fan-profiles.*"], operations: ["cdn.media"],
    });
    // Its read of a published post or a vault page is an API read: a 401/403 there is the session's.
    expect(byKey("media-look.resolve")).toMatchObject({ file: "media-look", class: "planned", triggers: ["api"], operations: ["posts.by_ids", "vault.media"] });
    expect(byKey("media-look.resolve").subjectScopedAuthStatuses).toBeUndefined();
    expect(byKey("repair.ws-gap").operations).toEqual(["messaging.groups"]);
    const registry = createFanslyRegistry();
    // Its answers are never journaled: applied from memory.
    expect(typeof (await registry.module("media-download.fetch")).applyAnswer).toBe("function");
    expect(typeof (await registry.module("media-download.fetch")).outcome).toBe("function");
    expect(typeof (await registry.module("media-look.fetch")).applyAnswer).toBe("function");
    expect(typeof (await registry.module("avatar.fetch")).applyAnswer).toBe("function");
    expect(typeof (await registry.module("repair.ws-gap")).applyLocal).toBe("function");
  });

  it("a page's birth queues its seven history walks, page-level planned goals — no top-spenders bootstrap, no DM history (owner decisions)", () => {
    expect(fanslyNewPageKeys()).toEqual([
      "creator-stats.audience-history", "creator-stats.history", "notifications.backfill", "posts.backfill", "stats.backfill", "subscribers.history", "transactions.backfill",
    ]);
    for (const key of fanslyNewPageKeys()) {
      expect(byKey(key), key).toMatchObject({ kind: "goal", class: "planned", subject: "page" });
      // The owner can start each one again.
      expect(byKey(key).triggers, key).toContain("owner");
    }
    const now = new Date("2026-10-10T12:00:00Z");
    expect(fanslyNewPageWork({ pageId: 7, now })).toEqual(fanslyNewPageKeys().map((resource) => ({
      pageId: 7, resource, subject: "", kind: "goal", class: "planned", dueAt: now, coalesceUntil: null, deadlineAt: null,
      extendOnSignal: false, demand: { messageIds: [], txIds: [], reasons: ["new_page"] },
    })));
    // A key that declares the trigger must be one walk of the page.
    const perThread = { ...byKey("dm-messages.history"), triggers: ["new_page"] as Trigger[] };
    expect(() => fanslyNewPageWork({ pageId: 7, now }, [perThread])).toThrow(/page-level goals only/);
  });
});
