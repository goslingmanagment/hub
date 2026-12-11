import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { Client, Pool } from "pg";

import { createDb, isTransactionHandle, LivenessCommitNestedError, runAsyncLivenessCommit, type Database } from "@agency_hub_core/db";
import type { AppConfig } from "@agency_hub_core/shared";

import {
  createLivenessCommit,
  LIVENESS_ASYNC_COMMIT_REFRESH_MS,
  type LivenessCommit,
} from "../apps/runtime/src/sync/engine/liveness-commit.ts";
import type { SettingsSource } from "../apps/runtime/src/sync/engine/ports.ts";
import { BrowserWsGuard } from "../apps/runtime/src/sync/fansly/ws/browser-guard.ts";

// The two liveness pulses' commit (disk wave 2, H9): with the switch off a
// pulse runs on the handle it was given, exactly as before; on, it runs in its
// own transaction whose first statement is `SET LOCAL synchronous_commit =
// off`. The switch is read at most every 30 s, and a failed read is off.

/** A database stand-in: records each statement and which handle ran it. */
function fakeDb() {
  const log: Array<{ on: "db" | "tx"; text: string }> = [];
  const textOf = (query: unknown) => {
    const chunks = (query as { queryChunks?: unknown[] }).queryChunks ?? [];
    return chunks.map((chunk) => {
      const value = (chunk as { value?: unknown }).value;
      return Array.isArray(value) ? value.join("") : "";
    }).join("").replace(/\s+/g, " ").trim();
  };
  const handle = (on: "db" | "tx"): Database => ({
    execute: async (query: unknown) => {
      log.push({ on, text: textOf(query) });
      return { rows: [], rowCount: 1 };
    },
    transaction: async (fn: (tx: Database) => Promise<unknown>) => {
      log.push({ on, text: "BEGIN" });
      const result = await fn(handle("tx"));
      log.push({ on, text: "COMMIT" });
      return result;
    },
  }) as unknown as Database;
  return { db: handle("db"), log };
}

function settings(read: () => Promise<boolean>) {
  let reads = 0;
  const source: SettingsSource = {
    field: (async (key: keyof AppConfig) => {
      expect(key).toBe("livenessAsyncCommitEnabled");
      reads += 1;
      return read();
    }) as SettingsSource["field"],
    read: async () => {
      throw new Error("not used");
    },
  };
  return { source, reads: () => reads };
}

describe("createLivenessCommit", () => {
  it("off: the pulse runs on the handle it was given, with no transaction and no SET", async () => {
    const { db, log } = fakeDb();
    const commit = createLivenessCommit(settings(async () => false).source);
    const seen: Database[] = [];
    await commit.run(db, async (handle) => {
      seen.push(handle);
      await handle.execute({ queryChunks: [{ value: ["update sync_pages"] }] } as never);
    });
    expect(seen).toEqual([db]);
    expect(log).toEqual([{ on: "db", text: "update sync_pages" }]);
  });

  it("on: its own transaction, SET LOCAL synchronous_commit = off first, the pulse inside", async () => {
    const { db, log } = fakeDb();
    const commit = createLivenessCommit(settings(async () => true).source);
    const result = await commit.run(db, async (handle) => {
      await handle.execute({ queryChunks: [{ value: ["update sync_pages"] }] } as never);
      return 42;
    });
    expect(result).toBe(42);
    expect(log).toEqual([
      { on: "db", text: "BEGIN" },
      { on: "tx", text: "set local synchronous_commit = off" },
      { on: "tx", text: "update sync_pages" },
      { on: "db", text: "COMMIT" },
    ]);
  });

  it("reads the switch once per 30 s for every pulse of the process, then again", async () => {
    let clock = 1_000_000;
    let enabled = false;
    const source = settings(async () => enabled);
    const commit = createLivenessCommit(source.source, { now: () => clock });
    const { db, log } = fakeDb();
    const pulse = async (handle: Database) => {
      await handle.execute({ queryChunks: [{ value: ["pulse"] }] } as never);
    };
    await Promise.all([commit.run(db, pulse), commit.run(db, pulse), commit.run(db, pulse)]);
    expect(source.reads()).toBe(1);
    enabled = true;
    clock += LIVENESS_ASYNC_COMMIT_REFRESH_MS - 1;
    await commit.run(db, pulse);
    expect(source.reads()).toBe(1);
    expect(log.some((entry) => entry.text === "BEGIN")).toBe(false);
    clock += 1;
    await commit.run(db, pulse);
    expect(source.reads()).toBe(2);
    expect(log.filter((entry) => entry.text === "BEGIN")).toHaveLength(1);
  });

  it("a switch that cannot be read is off for the interval", async () => {
    const { db, log } = fakeDb();
    const warned: unknown[] = [];
    const commit = createLivenessCommit(settings(async () => {
      throw new Error("db down");
    }).source, { logger: { warn: (obj) => warned.push(obj) } });
    await commit.run(db, async (handle) => {
      await handle.execute({ queryChunks: [{ value: ["pulse"] }] } as never);
    });
    expect(log).toEqual([{ on: "db", text: "pulse" }]);
    expect(warned).toHaveLength(1);
  });

  it("no settings: always synchronous", async () => {
    const { db, log } = fakeDb();
    await createLivenessCommit(undefined).run(db, async (handle) => {
      await handle.execute({ queryChunks: [{ value: ["pulse"] }] } as never);
    });
    expect(log).toEqual([{ on: "db", text: "pulse" }]);
  });

  it("a stalled setting read never blocks pulses and a >30s-old true is discarded", async () => {
    let clock = 1_000_000;
    let resolveRead!: (value: boolean) => void;
    const source = settings(() => new Promise<boolean>((resolve) => {
      resolveRead = resolve;
    }));
    const commit = createLivenessCommit(source.source, { now: () => clock, refreshTimeoutMs: 5 });
    const { db, log } = fakeDb();
    await commit.run(db, async (handle) => {
      await handle.execute({ queryChunks: [{ value: ["pulse-during-stall"] }] } as never);
    });
    expect(log).toEqual([{ on: "db", text: "pulse-during-stall" }]);

    // Resolve the stalled read after more than a full refresh interval: stale true must not apply.
    clock += LIVENESS_ASYNC_COMMIT_REFRESH_MS + 1_000;
    resolveRead(true);
    await new Promise((resolve) => setImmediate(resolve));
    await commit.run(db, async (handle) => {
      await handle.execute({ queryChunks: [{ value: ["pulse-after-stale-true"] }] } as never);
    });
    expect(log).toEqual([
      { on: "db", text: "pulse-during-stall" },
      { on: "db", text: "pulse-after-stale-true" },
    ]);
  });
  it("rejects a single pg.Client / PoolClient handle while allowing a pg.Pool handle", async () => {
    const pool = new Pool();
    const client = new Client();
    try {
      expect(isTransactionHandle(createDb(pool) as unknown as Database)).toBe(false);
      expect(isTransactionHandle(createDb(client) as unknown as Database)).toBe(true);
      await expect(
        runAsyncLivenessCommit(createDb(client) as unknown as Database, async () => undefined),
      ).rejects.toBeInstanceOf(LivenessCommitNestedError);
    } finally {
      await pool.end();
    }
  });
});

describe("BrowserWsGuard: the guard's renewal is the liveness pulse", () => {
  function guard(livenessCommit?: LivenessCommit) {
    const { db, log } = fakeDb();
    const instance = new BrowserWsGuard({
      db,
      pageId: 7,
      clock: { wallNow: () => new Date("2026-12-12T00:00:00Z"), monoNow: () => 0 } as never,
      metrics: { increment: () => undefined } as never,
      logger: { warn: () => undefined, info: () => undefined, error: () => undefined } as never,
      link: { up: true },
      intake: { position: 1, stopReason: null },
      socket: { openConnectionId: "00000000-0000-4000-8000-000000000001" },
      enqueue: async () => undefined,
      ...(livenessCommit === undefined ? {} : { livenessCommit }),
    });
    return { instance, log };
  }

  it("goes through the liveness commit with the guard's own handle; the socket check does not", async () => {
    const calls: Database[] = [];
    const recording: LivenessCommit = {
      run: async (db, pulse) => {
        calls.push(db);
        return pulse(db);
      },
    };
    const { instance, log } = guard(recording);
    await instance.check();
    expect(calls).toHaveLength(1);
    expect(log.map((entry) => entry.text)).toEqual([
      expect.stringContaining("update fansly_ws_connections"),
      expect.stringContaining("select exists"),
    ]);
  });

  it("with the switch on, the renewal alone commits asynchronously", async () => {
    const { instance, log } = guard(createLivenessCommit(settings(async () => true).source));
    await instance.check();
    expect(log.map((entry) => `${entry.on}:${entry.text}`)).toEqual([
      "db:BEGIN",
      "tx:set local synchronous_commit = off",
      expect.stringMatching(/^tx:update fansly_ws_connections /),
      "db:COMMIT",
      expect.stringMatching(/^db:select exists/),
    ]);
  });

  it("without a liveness commit: synchronous, as before", async () => {
    const { instance, log } = guard();
    await instance.check();
    expect(log.every((entry) => entry.on === "db" && entry.text !== "BEGIN")).toBe(true);
  });
});

describe("the browser intake's touch rides its batch transaction", () => {
  it("never reaches the asynchronous commit", async () => {
    // The intake renews a socket's row inside the transaction that acks the
    // batch: an async commit there would make the ack itself async (and
    // runAsyncLivenessCommit refuses a transaction handle anyway).
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const source = await readFile(path.join(root, "apps/runtime/src/sync/fansly/browser-intake.ts"), "utf8");
    expect(source).not.toMatch(/liveness-commit|runAsyncLivenessCommit|LivenessCommit/);
  });
});
