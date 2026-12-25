import { describe, expect, it } from "vitest";

import { agentFanQueueCreateBodySchema, fanQueueRuleSchema, fanQueueScenarioSchema } from "@agency_hub_core/contracts";
import type { OnlineCandidateRow } from "@agency_hub_core/db";

import {
  fanQueueActOfSend,
  fanQueueAllows,
  fanQueueFilterOf,
  fanQueueItemAct,
  fanQueueOwnSendCounts,
  fanQueuePolicy,
  judgeFanQueueItem,
} from "../apps/runtime/src/services/fan-queue-rules.ts";

// Fan queues: the rule the asker reads before «да» is Hub's own words for the
// filter Hub runs; a fan of a portion leaves the queue when he wrote, bought or
// was written to since he was queued, waits while someone talks to him or after
// a recent send, and goes out otherwise; neighbours get different guide texts.

const NOW = new Date(Date.UTC(2026, 9, 29, 15, 0));
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const QUEUED = { createdAt: minutesAgo(24 * 60) };

describe("a condition belongs to the task", () => {
  const task = { scenario: { action: "own" }, goal: null };
  const fan = { condition: null, text: null, why: null };
  it("recognizes legacy instructions and keeps the tighter rule across the fan and the queue", () => {
    expect(fanQueuePolicy(task, { ...fan, why: "НЕ ПИСАТЬ. Причина в переписке." }).condition).toBe("blocked");
    expect(fanQueuePolicy(task, { ...fan, why: "Если он просил не писать, пропусти" }).condition).toBeNull();
    expect(fanQueuePolicy(task, { ...fan, why: "Только если сам вернётся" }).condition).toBe("on_return");
    const request = { ...task, goal: "Только если он сам попросит ссылку" };
    expect(fanQueuePolicy(request, { ...fan, condition: "on_return" })).toEqual({ condition: "on_request", chatCounts: false });
    expect(fanQueuePolicy(request, { ...fan, condition: "blocked" }).condition).toBe("blocked");
    expect(fanQueuePolicy({ ...task, scenario: { condition: "on_request" } }, fan).condition).toBe("on_request");
    expect(fanQueuePolicy(task, fan).chatCounts).toBe(true);
    expect(fanQueuePolicy(task, { ...fan, text: "A specific message" }).chatCounts).toBe(false);
    expect(fanQueuePolicy({ ...task, goal: "A specific goal" }, fan).chatCounts).toBe(false);
  });
  it("requires a real incoming for a return and a chosen text for a link, never a batch", () => {
    const incoming = { condition: "on_return", blockedBy: null, evidence: [{ ref: "one", text: "hello" }] };
    expect(fanQueueAllows({ ...incoming, evidence: [] }, undefined, false)).toBe(false);
    expect(fanQueueAllows(incoming, undefined, false)).toBe(true);
    expect(fanQueueAllows(incoming, undefined, true)).toBe(false);
    const request = { ...incoming, condition: "on_request", evidence: [{ ref: "one", text: "could you send it?" }, { ref: "two", text: " " }] };
    expect(fanQueueAllows(request, undefined, false)).toBe(false);
    expect(fanQueueAllows(request, "other", false)).toBe(false);
    expect(fanQueueAllows(request, "two", false)).toBe(false);
    expect(fanQueueAllows(request, "one", true)).toBe(false);
    expect(fanQueueAllows({ ...request, blockedBy: "stop" }, "one", false)).toBe(false);
    expect(fanQueueAllows(request, "one", false)).toBe(true);
  });
});

const row = (over: Partial<OnlineCandidateRow> = {}): OnlineCandidateRow => ({
  fanId: 1, fanRef: "8001", conversationRef: null, username: "mikedalt", displayName: "Mike Dalton", alias: null,
  seenAt: minutesAgo(180), seenSource: "fansly_followers_last_seen", contactability: null, probeResolved: null, isSubscriber: false,
  isFollower: true, subscriptionExpiresAt: null, publicFound: null,
  lifetimeGrossMills: 0, last30GrossMills: 0, lastFanMessageAt: null, anyFanMessageAt: null, answeredAt: null, personalAt: null,
  messageCount: 0, subscribedAt: null, subscriptionEndsAt: null, autoRenew: null, lastAttributionAt: null, lastSentAttemptAt: null,
  lastTransactionAt: null, followerSince: minutesAgo(200 * 24 * 60), mark: null,
  ...over,
});

describe("the rule", () => {
  it("turns days into moments and dollars into mills", () => {
    const filter = fanQueueFilterOf(fanQueueRuleSchema.parse({
      lifetimeSpend: { min: 20 }, lastPurchase: { olderThanDays: 30 }, otherPagesSpend: { max: 0 }, markers: { exclude: [] },
    }), NOW);
    expect(filter.lifetimeGross).toEqual({ min: 20_000, max: null });
    expect(filter.lastPurchase).toEqual({ before: minutesAgo(30 * 24 * 60), since: null });
    expect(filter.otherPagesGross).toEqual({ min: null, max: 0 });
    expect(filter.markersExclude).toEqual([]);
    expect(filter.order).toBe("spend");
  });

  it("refuses a batch that is not templates, a rule and a list together, and a standing queue without a rule", () => {
    expect(fanQueueScenarioSchema.safeParse({ action: "ping", sendMode: "batch" }).success).toBe(false);
    expect(fanQueueScenarioSchema.safeParse({ action: "template" }).success).toBe(false);
    const base = { name: "q", scenario: { action: "ping" }, requestedBy: "dima", idempotencyKey: "key-00001" };
    expect(agentFanQueueCreateBodySchema.safeParse({ ...base, rule: {}, fans: [{ ref: "1" }] }).success).toBe(false);
    expect(agentFanQueueCreateBodySchema.safeParse({ ...base, kind: "standing", fans: [{ ref: "1" }] }).success).toBe(false);
    expect(agentFanQueueCreateBodySchema.safeParse({ ...base, rule: {} }).success).toBe(true);
  });
});

describe("a fan of a portion", () => {
  it("leaves the queue when he wrote, was written to or bought since he was queued, or cannot be reached", () => {
    expect(judgeFanQueueItem(QUEUED, row({ anyFanMessageAt: minutesAgo(10) }), { now: NOW, others: null, platform: "fansly" })).toEqual({ kind: "drop", reason: "fan_wrote" });
    expect(judgeFanQueueItem(QUEUED, row({ lastAttributionAt: minutesAgo(10) }), { now: NOW, others: null, platform: "fansly" })).toEqual({ kind: "drop", reason: "messaged" });
    expect(judgeFanQueueItem(QUEUED, row({ lastTransactionAt: minutesAgo(10) }), { now: NOW, others: null, platform: "fansly" })).toEqual({ kind: "drop", reason: "bought" });
    expect(judgeFanQueueItem(QUEUED, row({ contactability: "blocked" }), { now: NOW, others: null, platform: "fansly" })).toEqual({ kind: "drop", reason: "unreachable" });
    expect(judgeFanQueueItem(QUEUED, undefined, { now: NOW, others: null, platform: "fansly" })).toEqual({ kind: "drop", reason: "unreachable" });
    expect(judgeFanQueueItem(QUEUED, row({ mark: { action: "dismissed", at: minutesAgo(5), by: "vanya" } }), { now: NOW, others: null, platform: "fansly" }))
      .toEqual({ kind: "drop", reason: "dismissed" });
  });

  it("leaves the queue when Fansly will not let the page write to him: no follow, no live subscription, no account", () => {
    const fansly = { now: NOW, others: null, platform: "fansly" };
    expect(judgeFanQueueItem(QUEUED, row({ isFollower: false }), fansly)).toEqual({ kind: "drop", reason: "unreachable" });
    expect(judgeFanQueueItem(QUEUED, row({ isFollower: false, isSubscriber: true, subscriptionExpiresAt: minutesAgo(60) }), fansly))
      .toEqual({ kind: "drop", reason: "unreachable" });
    expect(judgeFanQueueItem(QUEUED, row({ publicFound: false }), fansly)).toEqual({ kind: "drop", reason: "unreachable" });
    expect(judgeFanQueueItem(QUEUED, row({ isFollower: false, isSubscriber: true, subscriptionExpiresAt: minutesAgo(-60) }), fansly))
      .toEqual({ kind: "go" });
    // OnlyFans has no follow: an expired fan there is still written to.
    expect(judgeFanQueueItem(QUEUED, row({ isFollower: false }), { ...fansly, platform: "onlyfans" })).toEqual({ kind: "go" });
  });

  it("does not count a mass message as written to: only the archive's personal messages and the extension's sends", () => {
    // The chat summary's newest page message (a mass one) moves `answeredAt`, not `personalAt`.
    expect(judgeFanQueueItem(QUEUED, row({ answeredAt: minutesAgo(10) }), { now: NOW, others: null, platform: "fansly" })).toEqual({ kind: "go" });
  });

  it("counts a person's own send from the chat unless he was queued after it or came back by himself before it", () => {
    const sent = minutesAgo(10);
    expect(fanQueueOwnSendCounts(QUEUED, row(), sent)).toBe(true);
    expect(fanQueueOwnSendCounts({ createdAt: minutesAgo(5) }, row(), sent)).toBe(false);
    expect(fanQueueOwnSendCounts(QUEUED, row({ anyFanMessageAt: minutesAgo(20) }), sent)).toBe(false);
    expect(fanQueueOwnSendCounts(QUEUED, row({ lastTransactionAt: minutesAgo(20) }), sent)).toBe(false);
    // His answer and his purchase after the send are what the send came to.
    expect(fanQueueOwnSendCounts(QUEUED, row({ anyFanMessageAt: minutesAgo(5), lastTransactionAt: minutesAgo(1) }), sent)).toBe(true);
    // From before he was queued: no news.
    expect(fanQueueOwnSendCounts(QUEUED, row({ anyFanMessageAt: minutesAgo(3 * 24 * 60) }), sent)).toBe(true);
    expect(fanQueueOwnSendCounts(QUEUED, undefined, sent)).toBe(true);
    expect(["ping", "hi", "reply", "fix", "hand", "coach", "unknown", null].map(fanQueueActOfSend))
      .toEqual(["ping", "hi", "reply", "own", "own", "own", "own", "own"]);
  });

  it("waits while another chatter talks to him, and after a send he did not answer", () => {
    const talking = judgeFanQueueItem(QUEUED, row(), { now: NOW, others: { names: ["Ваня"], lastSentAt: minutesAgo(3) }, platform: "fansly" });
    expect(talking).toEqual({ kind: "wait", until: new Date(NOW.getTime() + 15 * 60_000) });
    const tried = judgeFanQueueItem({ createdAt: minutesAgo(30 * 24 * 60) }, row({ lastSentAttemptAt: minutesAgo(5 * 24 * 60) }), { now: NOW, others: null, platform: "fansly" });
    expect(tried).toEqual({ kind: "wait", until: new Date(minutesAgo(5 * 24 * 60).getTime() + 21 * 24 * 60 * 60_000) });
    expect(judgeFanQueueItem(QUEUED, row(), { now: NOW, others: null, platform: "fansly" })).toEqual({ kind: "go" });
  });

  it("leaves a live conversation to the chatter in a queue that says so, and holds the rest", () => {
    const decides = { now: NOW, others: null, platform: "fansly", chatterDecides: true };
    // He wrote, was written to since he was queued, the page wrote to him an hour ago: he goes out all the same.
    expect(judgeFanQueueItem(QUEUED, row({ anyFanMessageAt: minutesAgo(10), personalAt: minutesAgo(60) }), decides)).toEqual({ kind: "go" });
    expect(judgeFanQueueItem({ createdAt: minutesAgo(5) }, row({ personalAt: minutesAgo(60) }), decides)).toEqual({ kind: "go" });
    expect(judgeFanQueueItem({ createdAt: minutesAgo(5) }, row({ personalAt: minutesAgo(60) }), { ...decides, chatterDecides: false }))
      .toEqual({ kind: "wait", until: new Date(minutesAgo(60).getTime() + 48 * 60 * 60_000) });
    expect(judgeFanQueueItem(QUEUED, row({ lastTransactionAt: minutesAgo(10) }), decides)).toEqual({ kind: "drop", reason: "bought" });
    expect(judgeFanQueueItem(QUEUED, row({ contactability: "blocked" }), decides)).toEqual({ kind: "drop", reason: "unreachable" });
    expect(judgeFanQueueItem(QUEUED, row(), { ...decides, others: { names: ["Ваня"], lastSentAt: minutesAgo(3) } }).kind).toBe("wait");
    expect(fanQueueScenarioSchema.parse({ action: "own", chatterDecides: true }).chatterDecides).toBe(true);
  });

  it("gets the queue's act, and neighbours different guide texts", () => {
    const b = fanQueueScenarioSchema.parse({ action: "template", templates: "b", sendMode: "batch" });
    const texts = [0, 1, 2, 3, 4].map((rank) => fanQueueItemAct(b, row(), { now: NOW, rank, others: null }).templateId);
    expect(new Set(texts).size).toBe(5);
    const ping = fanQueueScenarioSchema.parse({ action: "ping" });
    expect(fanQueueItemAct(ping, row({ messageCount: 10 }), { now: NOW, rank: 0, others: null })).toEqual({ act: "ping", templateId: null });
    expect(fanQueueItemAct(ping, row({ messageCount: 3 }), { now: NOW, rank: 0, others: null }).act).toBe("template_a");
    const own = fanQueueScenarioSchema.parse({ action: "template", texts: ["hey {name}", "hi love"] });
    expect(fanQueueItemAct(own, row(), { now: NOW, rank: 3, others: null })).toEqual({ act: "template_q", templateId: "Q2" });
    const auto = fanQueueScenarioSchema.parse({ action: "auto" });
    expect(fanQueueItemAct(auto, row(), { now: NOW, rank: 0, others: null }).act).toBe("template_b");
  });
});
