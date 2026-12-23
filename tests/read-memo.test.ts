import { describe, expect, it, vi } from "vitest";

import type { Database } from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { isOwnWrite } from "../apps/runtime/src/api/own-writes.ts";
import { ReadMemo, remembered, type MemoApp, type MemoGuard, type MemoLimits, type RememberOptions } from "../apps/runtime/src/services/read-memo.ts";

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
  it("is every successful change of a person's or an agent's; not a machine's stream, not a read by POST", () => {
    const write = (method: string, url: string, statusCode = 200) => isOwnWrite({ method, url, statusCode });
    expect(write("POST", "/api/v1/sale-claims")).toBe(true);
    expect(write("PUT", "/api/v1/shift-reports/5/lines/7?x=1", 201)).toBe(true);
    expect(write("DELETE", "/api/v1/custom-orders/1", 204)).toBe(true);
    expect(write("GET", "/api/v1/workboard/nav")).toBe(false);
    expect(write("POST", "/api/v1/sale-claims", 409)).toBe(false);
    expect(write("POST", "/api/v1/client/activity")).toBe(false);
    expect(write("POST", "/api/v1/team/shift-review/search")).toBe(false);
  });

  it("drops the memory before its own answer leaves", async () => {
    const { buildApiServer } = await import("../apps/runtime/src/api/server.ts");
    const { memo } = memoOfTest();
    const server = await buildApiServer({
      config: { databaseUrl: "", logLevel: "silent", trustProxy: false, isProduction: false },
      logger: { child() { return this; }, info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, level: "silent" },
      db: {}, pool: {}, memo, close: async () => undefined,
    } as unknown as AppContext);
    const generations: string[] = [memo.generationOf(["sales"])];
    // Answered before the handler: what is tested is the way out (a public address: nobody is signed in here).
    server.addHook("onRequest", async (_request, reply) => reply.type("application/json").send('{"ok":true}'));
    // A hook added later runs after the server's own: the answer has not left yet.
    server.addHook("onSend", async (_request, _reply, payload) => { generations.push(memo.generationOf(["sales"])); return payload; });
    const read = await server.inject({ method: "GET", url: "/api/v1/workboard/nav" });
    expect(read.headers["server-timing"]).toMatch(/^total;dur=/);
    expect(generations[1]).toBe(generations[0]);
    const written = await server.inject({ method: "POST", url: "/api/v1/auth/links/inspect", payload: {} });
    expect(written.statusCode, written.body).toBe(200);
    expect(generations[2]).not.toBe(generations[0]);
    await server.close();
  });
});
