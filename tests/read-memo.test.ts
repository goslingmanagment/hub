import { describe, expect, it, vi } from "vitest";

import type { Database } from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { ownWriteDrops } from "../apps/runtime/src/api/own-writes.ts";
import { beginAgentRequest } from "../apps/runtime/src/modules/agent-read/index.ts";
import type { AgentAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import {
  MEMO_SUMMARY_EVERY_MS, ReadMemo, remembered,
  type MemoApp, type MemoDrop, type MemoGuard, type MemoLimits, type MemoSummary, type RememberOptions,
} from "../apps/runtime/src/services/read-memo.ts";
import {
  isReadOnlyRequest, markReadOnlyRequest, newRequestTiming, serverTimingHeader, timedPhase, withRequestTiming,
} from "../apps/runtime/src/services/server-timing.ts";

// The api's memory of Workboard's reads: it never gives an answer made before a change it heard of, never keeps one
// whose computation began before it, and gives nothing at all while an erasure is open.

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((ok) => { resolve = ok; });
  return { promise, resolve };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function memoOfTest(limits?: MemoLimits) {
  const state: { guard: MemoGuard; at: number } = { guard: { enabled: true, open: 0, key: "e1" }, at: 1_000 };
  const failed = vi.fn();
  const memo = new ReadMemo({
    readGuard: async () => ({ ...state.guard }), now: () => state.at, onRefreshError: failed, ...(limits === undefined ? {} : { limits }),
  });
  const app = { db: {} as Database, memo } satisfies MemoApp;
  return { state, memo, app, failed };
}

const KEEP = { drops: ["sales"], freshMs: 10_000, serveMs: 60_000 } satisfies RememberOptions<unknown>;

describe("the api's memory of reads", () => {
  it("gives an answer again, and one a little old while a new one is read behind it", async () => {
    const { state, app } = memoOfTest();
    let n = 0;
    const load = vi.fn(async () => ++n);
    expect(await remembered(app, "k", KEEP, load)).toBe(1);
    expect(await remembered(app, "k", KEEP, load)).toBe(1);
    state.at += 20_000;
    expect(await remembered(app, "k", KEEP, load)).toBe(1);
    await flush();
    expect(await remembered(app, "k", KEEP, load)).toBe(2);
    state.at += 60_000;
    expect(await remembered(app, "k", KEEP, load)).toBe(3);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("computes anew after a change of what the answer is made of, and only then", async () => {
    const { memo, app } = memoOfTest();
    const load = vi.fn(async () => ({}));
    const first = await remembered(app, "k", KEEP, load);
    memo.bump(["customs"]);
    expect(await remembered(app, "k", KEEP, load)).toBe(first);
    memo.bump(["sales"]);
    expect(await remembered(app, "k", KEEP, load)).not.toBe(first);
    memo.bumpAll();
    await remembered(app, "k", KEEP, load);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("never keeps an answer whose computation began before a change, nor lets a later caller join it", async () => {
    const { memo, app } = memoOfTest();
    const gate = deferred<string>();
    const old = remembered(app, "k", KEEP, () => gate.promise);
    await flush();
    memo.bump(["sales"]);
    // Asked after the change, while the old computation still runs: a computation of its own.
    expect(await remembered(app, "k", KEEP, async () => "after")).toBe("after");
    gate.resolve("before");
    expect(await old).toBe("before");
    expect(await remembered(app, "k", KEEP, async () => "third")).toBe("after");
  });

  it("is not there inside a transaction, in a process without it, and while it is switched off", async () => {
    const { state, app, memo } = memoOfTest();
    await remembered(app, "k", KEEP, async () => "kept");
    const inTransaction = { db: { $client: { release: () => undefined } } as unknown as Database, memo };
    expect(await remembered(inTransaction, "k", KEEP, async () => "from the transaction")).toBe("from the transaction");
    expect(await remembered({ db: app.db }, "k", KEEP, async () => "no memory")).toBe("no memory");
    state.guard = { ...state.guard, enabled: false };
    expect(await remembered(app, "k", KEEP, async () => "off")).toBe("off");
    expect(memo.size).toBe(1);
  });

  it("gives and keeps nothing while an erasure is open, and forgets everything once it is resolved", async () => {
    const { state, app, memo } = memoOfTest();
    await remembered(app, "k", KEEP, async () => "before");
    state.guard = { enabled: true, open: 1, key: "e2" };
    const why = vi.fn(async (reason: string) => reason);
    expect(await remembered(app, "k", { ...KEEP, bypass: why }, async () => "never")).toBe("erasure");
    expect(memo.size).toBe(0);
    state.guard = { enabled: true, open: 0, key: "e3" };
    expect(await remembered(app, "k", KEEP, async () => "after")).toBe("after");

    // An erasure that opens while an answer is computed: the answer is given, never kept.
    const gate = deferred<string>();
    const running = remembered(app, "other", KEEP, () => gate.promise);
    await flush();
    state.guard = { enabled: true, open: 1, key: "e4" };
    gate.resolve("during");
    expect(await running).toBe("during");
    expect(memo.size).toBe(0);
  });

  it("stays within its size, the answers used last staying the longest, and skips a large one", async () => {
    const { app, memo } = memoOfTest({ maxEntries: 2, maxBytes: 100_000, maxEntryBytes: 1_000 });
    const load = (value: string) => vi.fn(async () => value);
    await remembered(app, "a", KEEP, load("a"));
    await remembered(app, "b", KEEP, load("b"));
    await remembered(app, "a", KEEP, load("a again"));
    await remembered(app, "c", KEEP, load("c"));
    expect(memo.size).toBe(2);
    expect(await remembered(app, "a", KEEP, load("anew"))).toBe("a");
    expect(await remembered(app, "b", KEEP, load("anew"))).toBe("anew");
    const large = load("x".repeat(2_000));
    await remembered(app, "large", KEEP, large);
    await remembered(app, "large", KEEP, large);
    expect(large).toHaveBeenCalledTimes(2);
    memo.clearAll();
    expect([memo.size, memo.estimatedBytes]).toEqual([0, 0]);
  });

  it("leaves a newer answer to whoever asks with an older tag", async () => {
    const { memo, app } = memoOfTest();
    await remembered(app, "k", KEEP, async () => "before");
    const older = `${memo.generationOf(KEEP.drops)}@e1`;
    memo.bump(["sales"]);
    await remembered(app, "k", KEEP, async () => "after");
    // A computation that began before the change looks again: the answer is not of its tag, and not its to drop.
    expect(memo.get("k", older)).toBeNull();
    expect(await remembered(app, "k", KEEP, async () => "computed again")).toBe("after");
  });

  it("forgets what nobody is given any more: an older generation's, an older erasure stamp's, what is too old", async () => {
    const { state, memo, app } = memoOfTest();
    const custom = { ...KEEP, drops: ["customs"] } satisfies RememberOptions<unknown>;
    await remembered(app, "sale", KEEP, async () => "sale");
    await remembered(app, "custom", custom, async () => "custom");
    expect([memo.needsTicks(), memo.size]).toEqual([true, 2]);
    memo.bump(["sales"]);
    expect([memo.needsTicks(), memo.size]).toEqual([true, 1]);
    expect(await remembered(app, "custom", custom, async () => "anew")).toBe("custom");
    // Computed after the change, it is of the present generation: it stays.
    await remembered(app, "sale", KEEP, async () => "sale again");
    expect([memo.needsTicks(), memo.size]).toEqual([true, 2]);
    memo.bumpAll();
    expect([memo.needsTicks(), memo.size, memo.estimatedBytes]).toEqual([false, 0, 0]);
    await remembered(app, "sale", KEEP, async () => "sale");
    state.at += KEEP.serveMs;
    expect([memo.needsTicks(), memo.size]).toEqual([false, 0]);
  });

  it("tells what it did once a minute, by operation, naming nobody", async () => {
    const { state, memo, app } = memoOfTest({ maxEntries: 1, maxBytes: 100_000, maxEntryBytes: 1_000 });
    const told: MemoSummary[] = [];
    memo.onSummary = (summary) => told.push(summary);
    const ask = (key: string, value = "v") => remembered(app, key, KEEP, async () => value);
    await ask("teamShiftSales\u0000user:7:owner|query={}");
    await ask("teamShiftSales\u0000user:7:owner|query={}");
    await ask("pulse:core:12");
    await ask("homes|2026-12-23|open", "x".repeat(2_000));
    expect(told).toEqual([]);
    state.at += MEMO_SUMMARY_EVERY_MS;
    await ask("work72|live");
    expect(told).toEqual([{
      ops: { teamShiftSales: { hits: 1, misses: 1, evictions: 1 }, "pulse:core": { misses: 1 }, homes: { misses: 1, oversize: 1 }, work: { misses: 1 } },
      // The one kept is too old by now: forgotten as the counts are told.
      entries: 0, bytes: 0,
    }]);
    await ask("work72|live");
    expect(told).toHaveLength(1);
  });

  it("never remembers a failure", async () => {
    const { state, app, failed } = memoOfTest();
    await expect(remembered(app, "k", KEEP, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await remembered(app, "k", KEEP, async () => "fine")).toBe("fine");
    state.at += 20_000;
    expect(await remembered(app, "k", KEEP, async () => { throw new Error("behind"); })).toBe("fine");
    await flush();
    expect(failed).toHaveBeenCalledTimes(1);
  });
});

describe("a write of the api itself", () => {
  const answered = (method: string, url: string, { statusCode = 200, readOnly = false, routeUrl }: { statusCode?: number; readOnly?: boolean; routeUrl?: string } = {}) =>
    ownWriteDrops({ method, url, statusCode, readOnly, routeUrl });

  it("drops everything on every successful change of a person's or an agent's, a route nobody named too", () => {
    expect(answered("POST", "/api/v1/sale-claims")).toBe("all");
    expect(answered("PUT", "/api/v1/shift-reports/5/lines/7?x=1", { statusCode: 201 })).toBe("all");
    expect(answered("DELETE", "/api/v1/custom-orders/1", { statusCode: 204 })).toBe("all");
    expect(answered("POST", "/api/v1/agent/sale-decisions")).toBe("all");
    expect(answered("PATCH", "/api/v1/of-tomorrow/:id")).toBe("all");
  });

  it("drops nothing on a read, a refusal, a machine's stream and a generation", () => {
    expect(answered("GET", "/api/v1/workboard/nav")).toBe("none");
    expect(answered("POST", "/api/v1/sale-claims", { statusCode: 409 })).toBe("none");
    expect(answered("PUT", "/api/v1/agent/system/routines", { statusCode: 403 })).toBe("none");
    expect(answered("POST", "/api/v1/agent/team/sales", { readOnly: true })).toBe("none");
    expect(answered("POST", "/api/v1/team/shift-review/search")).toBe("none");
    for (const url of ["/api/v1/client/activity", "/api/v1/ai/features/reply"]) expect(answered("POST", url), url).toBe("none");
  });

  it("drops what waits and the customs board alone when a reporter sends its routines or copies", () => {
    for (const url of ["/api/v1/agent/system/routines", "/api/v1/agent/system/copies"]) {
      expect(answered("PUT", url, { routeUrl: url }), url).toEqual(["customs", "matters"]);
      expect(answered("POST", url), url).toBe("all");
    }
  });

  it("is not an agent's operation that may only read", async () => {
    const readOnlyAfter = (options: Omit<Parameters<typeof beginAgentRequest>[2], "operation">) => withRequestTiming(newRequestTiming(), async () => {
      const principal = { kind: "agent", agentKeyId: 1, pageIds: [1], capabilities: ["read:team", "read:money", "write:customs", "introspect:agent_keys"] } as unknown as AgentAuthPrincipal;
      // No database here: what is tested is said before the first query.
      await expect(beginAgentRequest({ db: {} } as AppContext, principal, { operation: "test", ...options })).rejects.toThrow();
      return isReadOnlyRequest();
    });
    expect(await readOnlyAfter({ requiredCapabilities: ["read:team", "read:money"] })).toBe(true);
    expect(await readOnlyAfter({ requiredCapabilities: ["introspect:agent_keys"] })).toBe(true);
    expect(await readOnlyAfter({ requiredCapabilities: ["write:customs", "read:money"] })).toBe(false);
    expect(await readOnlyAfter({ requiredCapabilities: [] })).toBe(false);
    expect(await readOnlyAfter({})).toBe(false);
  });

  it("drops the memory before its own answer leaves", async () => {
    const { buildApiServer } = await import("../apps/runtime/src/api/server.ts");
    const { memo } = memoOfTest();
    const server = await buildApiServer({
      config: { databaseUrl: "", logLevel: "silent", trustProxy: false, isProduction: false },
      logger: { child() { return this; }, info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, level: "silent" },
      db: {}, pool: {}, memo, close: async () => undefined,
    } as unknown as AppContext);
    const generationsNow = () => (["sales", "customs"] satisfies MemoDrop[]).map((drop) => memo.generationOf([drop]));
    const generations = [generationsNow()];
    // Answered before the handler: what is tested is the way out (a public address: nobody is signed in here).
    server.addHook("onRequest", async (request, reply) => {
      if (request.headers["x-test-reads"] !== undefined) markReadOnlyRequest();
      return reply.type("application/json").send('{"ok":true}');
    });
    // A hook added later runs after the server's own: the answer has not left yet.
    server.addHook("onSend", async (_request, _reply, payload) => { generations.push(generationsNow()); return payload; });
    const read = await server.inject({ method: "GET", url: "/api/v1/workboard/nav" });
    expect(read.headers["server-timing"]).toMatch(/^total;dur=/);
    expect(generations[1]).toEqual(generations[0]);
    const asked = await server.inject({ method: "POST", url: "/api/v1/auth/links/inspect", payload: {}, headers: { "x-test-reads": "1" } });
    expect(asked.statusCode, asked.body).toBe(200);
    expect(generations[2]).toEqual(generations[0]);
    const written = await server.inject({ method: "POST", url: "/api/v1/auth/links/inspect", payload: {} });
    expect(written.statusCode, written.body).toBe(200);
    expect(generations[3]![0]).not.toBe(generations[0]![0]);
    expect(generations[3]![1]).not.toBe(generations[0]![1]);
    await server.close();
  });
});

describe("the parts of a read in `Server-Timing`", () => {
  it("add up by name on the request that read them, a failed one too, and are nothing outside a request", async () => {
    const timing = newRequestTiming();
    await withRequestTiming(timing, async () => {
      expect(await timedPhase("sales", async () => "rows")).toBe("rows");
      await timedPhase("sales", async () => "earlier");
      await expect(timedPhase("homes", async () => { throw new Error("away"); })).rejects.toThrow("away");
    });
    expect(await timedPhase("book", async () => 1)).toBe(1);
    expect(serverTimingHeader(timing)).toMatch(/^total;dur=[\d.]+, sales;dur=[\d.]+, homes;dur=[\d.]+$/);
  });
});
