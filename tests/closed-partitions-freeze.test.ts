import { describe, expect, it } from "vitest";

import {
  closedPartitionEndUtc,
  ensureClosedPartitionsFreezeQueue,
  ensureClosedPartitionsFreezeSchedule,
  FREEZE_BUDGET_BYTES,
  FREEZE_MIN_LEAF_START_MS,
  freezeClosedPartitions,
  freezeDeadline,
  nextLeafVerdict,
  OBSERVATIONS_PARTITIONS_FREEZE_QUEUE,
  partitionClosedFor,
  type FreezeClient,
  type FreezeDeps,
} from "../apps/runtime/src/services/closed-partitions-freeze.ts";

// The nightly freeze of closed append-only partitions (disk wave 2, H8):
// which leaves are closed, the night's deadline and budget, and what the run
// does with a locked leaf, the deadline's cancel and its session.

const utc = (iso: string) => new Date(`${iso}Z`);
const GIB = 1024 ** 3;

describe("closedPartitionEndUtc", () => {
  it("a month ends on the first of the next one, a year on the next January, pre_YYYY on that January", () => {
    expect(closedPartitionEndUtc("observations_2026_11")).toEqual(utc("2026-12-01T00:00:00"));
    expect(closedPartitionEndUtc("capture_json_hot_bodies_2026_12")).toEqual(utc("2027-01-01T00:00:00"));
    expect(closedPartitionEndUtc("domain_events_2024")).toEqual(utc("2025-01-01T00:00:00"));
    expect(closedPartitionEndUtc("domain_events_pre_2024")).toEqual(utc("2024-01-01T00:00:00"));
  });

  it("any other name is never closed: the catch-all, a side table, an impossible month", () => {
    expect(closedPartitionEndUtc("observations_future")).toBeNull();
    expect(closedPartitionEndUtc("capture_byte_hot_bodies_future")).toBeNull();
    expect(closedPartitionEndUtc("domain_events_smoke_checkpoint")).toBeNull();
    expect(closedPartitionEndUtc("observations_2026_13")).toBeNull();
    expect(closedPartitionEndUtc("observations_2026_00")).toBeNull();
    expect(closedPartitionEndUtc("observations_1899_05")).toBeNull();
    expect(closedPartitionEndUtc("observations")).toBeNull();
  });
});

describe("partitionClosedFor: at least 3 days after the range ended", () => {
  it("a month closes 3 days into the next one, the current and future months never", () => {
    expect(partitionClosedFor("observations_2026_11", utc("2026-12-03T23:59:59"))).toBe(false);
    expect(partitionClosedFor("observations_2026_11", utc("2026-12-04T00:00:00"))).toBe(true);
    expect(partitionClosedFor("observations_2026_12", utc("2026-12-12T23:30:00"))).toBe(false);
    expect(partitionClosedFor("observations_2027_01", utc("2026-12-12T23:30:00"))).toBe(false);
    expect(partitionClosedFor("observations_future", utc("2040-01-01T00:00:00"))).toBe(false);
    expect(partitionClosedFor("domain_events_pre_2024", utc("2026-12-12T23:30:00"))).toBe(true);
  });
});

describe("freezeDeadline: strictly inside 23:00–01:00 UTC, capped at 90 minutes", () => {
  it("the scheduled start at 23:30 UTC gets the 90 minutes to 01:00", () => {
    expect(freezeDeadline(utc("2026-12-12T23:30:00"))).toEqual(utc("2026-12-13T01:00:00"));
    expect(freezeDeadline(utc("2026-12-12T23:00:00"))).toEqual(utc("2026-12-13T00:30:00"));
  });

  it("a late start inside the window ends at 01:00 all the same", () => {
    expect(freezeDeadline(utc("2026-12-13T00:50:00"))).toEqual(utc("2026-12-13T01:00:00"));
  });

  it("any start outside 23:00–01:00 UTC (including 01:00 sharp or noon) returns null", () => {
    expect(freezeDeadline(utc("2026-12-13T01:00:00"))).toBeNull();
    expect(freezeDeadline(utc("2026-12-13T12:00:00"))).toBeNull();
    expect(freezeDeadline(utc("2026-12-13T22:59:59"))).toBeNull();
  });
});

describe("nextLeafVerdict", () => {
  it("no leaf starts with under 2 minutes left", () => {
    expect(nextLeafVerdict({ remainingMs: FREEZE_MIN_LEAF_START_MS - 1, bytesFrozen: 0, leafBytes: 1 })).toBe("deadline");
    expect(nextLeafVerdict({ remainingMs: FREEZE_MIN_LEAF_START_MS, bytesFrozen: 0, leafBytes: 1 })).toBe("start");
  });

  it("strict 8 GiB budget: single oversized leaf is skipped, cumulative cap holds", () => {
    expect(FREEZE_BUDGET_BYTES).toBe(8 * GIB);
    expect(nextLeafVerdict({ remainingMs: 3_600_000, bytesFrozen: 0, leafBytes: 20 * GIB })).toBe("oversized");
    expect(nextLeafVerdict({ remainingMs: 3_600_000, bytesFrozen: 0, leafBytes: 8 * GIB })).toBe("start");
    expect(nextLeafVerdict({ remainingMs: 3_600_000, bytesFrozen: 5 * GIB, leafBytes: 3 * GIB })).toBe("start");
    expect(nextLeafVerdict({ remainingMs: 3_600_000, bytesFrozen: 5 * GIB, leafBytes: 3 * GIB + 1 })).toBe("budget");
  });
});

// ── the run, against a scripted session ─────────────────────────────────────

interface Row { relname: string; parent: string; xidAge: number; bytes: number }

/** A pool of one scripted session: the candidate query answers `rows`; each
 *  VACUUM answers what `vacuum` says for its leaf. */
function scripted(rows: Row[], options: {
  vacuum?: (relname: string) => { code: string } | Error | null;
  resetFails?: boolean;
  /** Advances the clock by this much per VACUUM. */
  vacuumMs?: number;
  start?: Date;
} = {}) {
  let now = (options.start ?? utc("2026-12-12T23:30:00")).getTime();
  const queries: string[] = [];
  const released: Array<Error | boolean | undefined> = [];
  let connects = 0;
  const client: FreezeClient = {
    async query<R>(text: string) {
      queries.push(text);
      if (text.includes("from pg_inherits")) {
        return { rows: rows.map((row) => ({ ...row, xidAge: String(row.xidAge), bytes: String(row.bytes) })) as R[] };
      }
      if (text === "RESET ALL" && options.resetFails) throw new Error("connection lost");
      const vacuum = /^vacuum \(.*\) public\."([a-z0-9_]+)"$/.exec(text);
      if (vacuum !== null) {
        now += options.vacuumMs ?? 60_000;
        const outcome = options.vacuum?.(vacuum[1]!) ?? null;
        if (outcome instanceof Error) throw outcome;
        if (outcome !== null) throw Object.assign(new Error(`pg ${outcome.code}`), outcome);
      }
      return { rows: [] as R[] };
    },
    release(error) {
      released.push(error);
    },
  };
  const logs: string[] = [];
  const deps = (enabled = true): FreezeDeps => ({
    pool: {
      async connect() {
        connects += 1;
        return client;
      },
    },
    logger: { info: (_obj, msg) => logs.push(`info:${msg}`), warn: (_obj, msg) => logs.push(`warn:${msg}`) },
    enabled: async () => enabled,
    now: () => new Date(now),
  });
  const vacuumed = () => queries.flatMap((text) => /^vacuum .* public\."([a-z0-9_]+)"$/.exec(text)?.[1] ?? []);
  return { deps, queries, released, vacuumed, connects: () => connects, logs };
}

const leaf = (relname: string, xidAge = 30_000_000, bytes = GIB, parent = "observations"): Row => ({ relname, parent, xidAge, bytes });

describe("freezeClosedPartitions", () => {
  it("off: nothing is opened or read", async () => {
    const run = scripted([leaf("observations_2026_09")]);
    expect(await freezeClosedPartitions(run.deps(false))).toEqual({
      enabled: false, frozen: [], skippedLocked: [], skippedOversized: [], skippedVacuuming: [],
      stoppedReason: "disabled", bytesFrozen: 0, candidates: 0,
    });
    expect(run.connects()).toBe(0);
  });

  it("outside the 23:00–01:00 UTC window: exits before checking out a pool connection", async () => {
    const daytime = scripted([leaf("observations_2026_09")], { start: utc("2026-12-13T12:00:00") });
    expect(await freezeClosedPartitions(daytime.deps())).toEqual({
      enabled: true, frozen: [], skippedLocked: [], skippedOversized: [], skippedVacuuming: [],
      stoppedReason: "outside_window", bytesFrozen: 0, candidates: 0,
    });
    expect(daytime.connects()).toBe(0);

    const sharp = scripted([leaf("observations_2026_09")], { start: utc("2026-12-13T01:00:00") });
    expect(await freezeClosedPartitions(sharp.deps())).toMatchObject({ stoppedReason: "outside_window", frozen: [] });
    expect(sharp.connects()).toBe(0);
  });

  it("freezes only closed leaves with plain names, in the database's order, each under its settings", async () => {
    const run = scripted([
      leaf("observations_2026_09", 90_000_000),
      leaf("observations_future", 80_000_000),
      leaf("observations_2026_12", 70_000_000),
      leaf("domain_events_2024", 60_000_000, GIB, "domain_events"),
      leaf("Observations_2026_10", 50_000_000),
      leaf("capture_json_hot_bodies_2026_11", 40_000_000, GIB, "capture_json_hot_bodies"),
    ]);
    const result = await freezeClosedPartitions(run.deps());
    expect(run.vacuumed()).toEqual(["observations_2026_09", "domain_events_2024", "capture_json_hot_bodies_2026_11"]);
    expect(result).toMatchObject({ enabled: true, stoppedReason: "done", candidates: 3, bytesFrozen: 3 * GIB, skippedLocked: [] });
    expect(result.frozen.map((row) => row.relname)).toEqual(run.vacuumed());
    const firstSet = run.queries.find((text) => text.includes("vacuum_cost_delay"))!;
    expect(firstSet).toContain("application_name = 'agency-hub-partition-freeze'");
    expect(firstSet).toContain("lock_timeout = '2s'");
    expect(firstSet).toContain("vacuum_cost_delay = '5ms'");
    expect(firstSet).toContain("vacuum_cost_limit = 200");
    expect(firstSet).toContain("maintenance_work_mem = '256MB'");
    // 23:30 → 01:00 UTC: the whole 90 minutes are the first VACUUM's timeout.
    expect(firstSet).toContain("statement_timeout = 5400000");
    // Discovery query also runs under lock_timeout and statement_timeout.
    expect(run.queries[0]).toContain("lock_timeout = '2s'");
    expect(run.queries[0]).toContain("statement_timeout = 30000");
    expect(run.queries.find((text) => text.startsWith("vacuum"))).toBe(
      "vacuum (freeze, index_cleanup off, truncate off, process_toast true, parallel 0, verbose) public.\"observations_2026_09\"",
    );
    expect(run.queries.at(-1)).toBe("RESET ALL");
    expect(run.released).toEqual([undefined]);
  });

  it("each leaf's statement_timeout is what is left of the night", async () => {
    const run = scripted([leaf("observations_2026_08"), leaf("observations_2026_09")], { vacuumMs: 600_000 });
    await freezeClosedPartitions(run.deps());
    const timeouts = run.queries
      .filter((text) => text.includes("vacuum_cost_delay"))
      .flatMap((text) => /statement_timeout = (\d+)/.exec(text)?.[1] ?? []);
    expect(timeouts).toEqual(["5400000", "4800000"]);
  });

  it("a locked leaf (55P03) is skipped tonight and the next one runs", async () => {
    const run = scripted([leaf("observations_2026_08"), leaf("observations_2026_09")], {
      vacuum: (relname) => (relname === "observations_2026_08" ? { code: "55P03" } : null),
    });
    const result = await freezeClosedPartitions(run.deps());
    expect(result).toMatchObject({ stoppedReason: "done", skippedLocked: ["observations_2026_08"], bytesFrozen: GIB });
    expect(result.frozen.map((row) => row.relname)).toEqual(["observations_2026_09"]);
    expect(run.released).toEqual([undefined]);
  });

  it("the deadline's statement timeout (57014) ends cleanly, while early manual cancel propagates", async () => {
    const timedOut = scripted([leaf("observations_2026_08"), leaf("observations_2026_09")], {
      vacuum: () => Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }),
    });
    const result = await freezeClosedPartitions(timedOut.deps());
    expect(result).toMatchObject({ stoppedReason: "deadline", frozen: [], bytesFrozen: 0 });
    expect(timedOut.vacuumed()).toEqual(["observations_2026_08"]);
    expect(timedOut.queries.at(-1)).toBe("RESET ALL");
    expect(timedOut.released).toEqual([undefined]);

    const manualCancel = scripted([leaf("observations_2026_08")], {
      vacuum: () => Object.assign(new Error("canceling statement due to user request"), { code: "57014" }),
    });
    await expect(freezeClosedPartitions(manualCancel.deps())).rejects.toMatchObject({ code: "57014" });
    expect(manualCancel.queries.at(-1)).toBe("RESET ALL");
    expect(manualCancel.released).toEqual([undefined]);
  });

  it("no leaf starts with under 2 minutes left", async () => {
    const run = scripted([leaf("observations_2026_08"), leaf("observations_2026_09")], {
      vacuumMs: 90 * 60_000 - FREEZE_MIN_LEAF_START_MS + 1,
    });
    const result = await freezeClosedPartitions(run.deps());
    expect(run.vacuumed()).toEqual(["observations_2026_08"]);
    expect(result.stoppedReason).toBe("deadline");
    const late = scripted([leaf("observations_2026_08")], { start: utc("2026-12-13T00:59:00") });
    expect(await freezeClosedPartitions(late.deps())).toMatchObject({ stoppedReason: "deadline", frozen: [] });
    expect(late.connects()).toBe(0);
  });

  it("the budget: oversized leaves are skipped and reported, smaller eligible ones still freeze within 8 GiB", async () => {
    const run = scripted([leaf("observations_2026_08", 90_000_000, 6 * GIB), leaf("observations_2026_09", 80_000_000, 3 * GIB)]);
    const result = await freezeClosedPartitions(run.deps());
    expect(run.vacuumed()).toEqual(["observations_2026_08"]);
    expect(result).toMatchObject({ stoppedReason: "budget", bytesFrozen: 6 * GIB, skippedOversized: [] });
    const huge = scripted([
      leaf("observations_2026_07", 95_000_000, 20 * GIB),
      leaf("observations_2026_08", 85_000_000, 2 * GIB),
    ]);
    expect(await freezeClosedPartitions(huge.deps())).toMatchObject({
      stoppedReason: "done", bytesFrozen: 2 * GIB, skippedOversized: ["observations_2026_07"],
    });
    expect(huge.vacuumed()).toEqual(["observations_2026_08"]);
  });

  it("a session whose RESET ALL fails is destroyed, not returned to the pool", async () => {
    const run = scripted([leaf("observations_2026_08")], { resetFails: true });
    await freezeClosedPartitions(run.deps());
    expect(run.released).toHaveLength(1);
    expect(run.released[0]).toBeInstanceOf(Error);
  });

  it("any other error is thrown, after the session was reset and given back", async () => {
    const run = scripted([leaf("observations_2026_08")], { vacuum: () => ({ code: "XX000" }) });
    await expect(freezeClosedPartitions(run.deps())).rejects.toMatchObject({ code: "XX000" });
    expect(run.queries.at(-1)).toBe("RESET ALL");
    expect(run.released).toEqual([undefined]);
  });
});

describe("the queue and its schedule", () => {
  it("one exclusive run at a time, 6 hours to expire, never retried; nightly at 23:30 UTC", async () => {
    const created: unknown[] = [];
    const updated: unknown[] = [];
    const scheduled: unknown[] = [];
    const boss = {
      createQueue: async (name: string, options?: unknown) => {
        created.push({ name, options });
      },
      updateQueue: async (name: string, options: unknown) => {
        updated.push({ name, options });
      },
      getQueue: async () => null,
      schedule: async (name: string, cron: string, data: unknown, options: unknown) => {
        scheduled.push({ name, cron, data, options });
      },
    };
    await ensureClosedPartitionsFreezeQueue(boss);
    await ensureClosedPartitionsFreezeSchedule(boss);
    expect(OBSERVATIONS_PARTITIONS_FREEZE_QUEUE).toBe("observations.partitions.freeze");
    expect(created).toEqual([{
      name: "observations.partitions.freeze",
      options: { policy: "exclusive", expireInSeconds: 21_600, retryLimit: 0 },
    }]);
    expect(updated).toEqual([{ name: "observations.partitions.freeze", options: { retryLimit: 0, expireInSeconds: 21_600 } }]);
    expect(scheduled).toEqual([{ name: "observations.partitions.freeze", cron: "30 23 * * *", data: null, options: { tz: "UTC" } }]);
  });
});
