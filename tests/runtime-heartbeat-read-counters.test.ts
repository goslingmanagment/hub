// The payload seam's read counters reach `ops_metric_samples` through the runtime heartbeat — and a process
// that stops while a counter write is in flight still writes what it counted meanwhile.
//
//   1. One write per flush, 0–2 rows: the `hot_zstd` fallbacks (the nightly verifier counts them) and the
//      catalog failures with no `hot_zstd` body involved (diagnostic).
//   2. stop() waits for the write in flight, then drains once more: nothing counted during that write is lost.
//   3. A failed write restores its deltas, and stop()'s second pass writes them with the rest — a write stop()
//      started itself too.

import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as DbModule from "@agency_hub_core/db";
import type { CapturePayloadRef } from "@agency_hub_core/db";
import type * as SharedModule from "@agency_hub_core/shared";

const writes = vi.hoisted(() => ({
  /** Every counter write, in order: its rows and how it ended. */
  calls: [] as Array<{ samples: Array<{ metric: string; valueMs: number }>; outcome: "pending" | "written" | "failed" }>,
  /** Writes still to hold open (the next N counter writes hang until released). */
  hold: 0,
  held: [] as Array<{ resolve: () => void; reject: (error: Error) => void }>,
}));

vi.mock("@agency_hub_core/db", async (importOriginal) => ({
  ...(await importOriginal<typeof DbModule>()),
  upsertInstanceHeartbeat: async () => undefined,
  reapStaleInstances: async () => 0,
  removeInstance: async () => undefined,
  // The seam's catalog read: object 1 is a `hot_zstd` frame that does not prove out, any other read throws.
  readEnvelopeCapturePayload: async (_db: unknown, input: { ref: CapturePayloadRef }) => {
    if (input.ref.objectId === 1) return { status: "body_corrupt", tier: "hot_zstd" };
    throw new Error("connection terminated");
  },
  insertOpsMetricSamples: (_db: unknown, samples: Array<{ metric: string; valueMs: number }>) => {
    // The memory gauges ride the same writer; only the read counters are watched here.
    if (!samples.some((sample) => sample.metric.startsWith("counter_capture_read_"))) return Promise.resolve();
    const call = { samples: [...samples], outcome: "pending" as "pending" | "written" | "failed" };
    writes.calls.push(call);
    if (writes.hold === 0) {
      call.outcome = "written";
      return Promise.resolve();
    }
    writes.hold -= 1;
    return new Promise<void>((resolve, reject) => {
      writes.held.push({
        resolve: () => {
          call.outcome = "written";
          resolve();
        },
        reject: (error) => {
          call.outcome = "failed";
          reject(error);
        },
      });
    });
  },
}));
vi.mock("@agency_hub_core/shared", async (importOriginal) => ({
  ...(await importOriginal<typeof SharedModule>()),
  buildRunningSnapshot: () => ({}),
}));
vi.mock("../apps/runtime/src/services/effective-config.ts", () => ({
  loadEffectiveConfig: async () => ({}),
}));

const { resetCaptureCasReadForTests, resolveCapturePayload } = await import(
  "../apps/runtime/src/services/payload-reader.ts"
);
const { startRuntimeHeartbeat } = await import("../apps/runtime/src/services/runtime-heartbeat.ts");

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const app = { db: {}, config: {}, logger, bootSkipped: [] } as never;

/** One read of a dual-copy row (it has an inline body to fall back to) of object `objectId`. */
async function readDual(objectId: number): Promise<void> {
  await resolveCapturePayload(app, {
    envelope: "observation",
    envelopeId: objectId,
    inline: { kept: true },
    ref: { bucketMonth: "2026-12-01", objectId },
  });
}

function totals(calls: typeof writes.calls) {
  const sum = (prefix: string) => calls
    .flatMap((call) => call.samples)
    .filter((sample) => sample.metric.startsWith(prefix))
    .reduce((total, sample) => total + sample.valueMs, 0);
  return {
    hotZstdFallback: sum("counter_capture_read_hot_zstd_fallback{role=worker}"),
    catalogFailed: sum("counter_capture_read_catalog_failed{role=worker}"),
  };
}

beforeEach(() => {
  writes.calls = [];
  writes.hold = 0;
  writes.held = [];
  resetCaptureCasReadForTests();
});

describe("the heartbeat's read counters", () => {
  it("stop() writes what was counted while a write was in flight", async () => {
    await readDual(1);
    writes.hold = 1;
    const heartbeat = startRuntimeHeartbeat(app, "worker", { intervalMs: 3_600_000 });
    await vi.waitFor(() => expect(writes.calls).toHaveLength(1));

    // Counted while the first write hangs: one more fallback, one catalog read that threw.
    await readDual(1);
    await readDual(2);

    const stopping = heartbeat.stop();
    writes.held[0]!.resolve();
    await stopping;

    expect(writes.calls.map((call) => call.outcome)).toEqual(["written", "written"]);
    expect(totals(writes.calls)).toEqual({ hotZstdFallback: 2, catalogFailed: 1 });
    // The second pass is ONE write of both counters.
    expect(writes.calls[1]!.samples.map((sample) => sample.metric)).toEqual([
      "counter_capture_read_hot_zstd_fallback{role=worker}",
      "counter_capture_read_catalog_failed{role=worker}",
    ]);
  });

  it("stop() writes a failed write's deltas again, with the rest", async () => {
    await readDual(1);
    writes.hold = 1;
    const heartbeat = startRuntimeHeartbeat(app, "worker", { intervalMs: 3_600_000 });
    await vi.waitFor(() => expect(writes.calls).toHaveLength(1));
    await readDual(2);

    const stopping = heartbeat.stop();
    writes.held[0]!.reject(new Error("the database went away"));
    await stopping;

    expect(writes.calls.map((call) => call.outcome)).toEqual(["failed", "written"]);
    expect(totals(writes.calls.filter((call) => call.outcome === "written")))
      .toEqual({ hotZstdFallback: 1, catalogFailed: 1 });
  });

  it("stop() retries the write it started itself", async () => {
    const heartbeat = startRuntimeHeartbeat(app, "worker", { intervalMs: 3_600_000 });
    // The first beat finds nothing to write and ends (every stub settles at once).
    await new Promise((resolve) => setImmediate(resolve));
    await readDual(1);
    writes.hold = 1;

    const stopping = heartbeat.stop();
    await vi.waitFor(() => expect(writes.held).toHaveLength(1));
    writes.held[0]!.reject(new Error("the database went away"));
    await stopping;

    expect(writes.calls.map((call) => call.outcome)).toEqual(["failed", "written"]);
    expect(totals(writes.calls.filter((call) => call.outcome === "written")))
      .toEqual({ hotZstdFallback: 1, catalogFailed: 0 });
  });

  it("writes nothing at rest", async () => {
    const heartbeat = startRuntimeHeartbeat(app, "worker", { intervalMs: 3_600_000 });
    await heartbeat.stop();
    expect(writes.calls).toEqual([]);
  });
});
