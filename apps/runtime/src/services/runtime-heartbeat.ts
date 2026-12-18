import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";

import {
  insertOpsMetricSamples,
  reapStaleInstances,
  removeInstance,
  upsertInstanceHeartbeat,
  type OpsMetricSampleInput,
} from "@agency_hub_core/db";
import { buildRunningSnapshot } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { loadEffectiveConfig } from "./effective-config.ts";
import {
  drainCaptureCasCatalogFailedOtherDelta,
  drainCaptureCasHotZstdFallbackDelta,
  restoreCaptureCasCatalogFailedOtherDelta,
  restoreCaptureCasHotZstdFallbackDelta,
} from "./payload-reader.ts";

/** Every role a Hub deployment runs: each beats under its name. */
export const RUNTIME_ROLES = ["api", "worker", "scheduler", "sync"] as const;
export type RuntimeRole = (typeof RUNTIME_ROLES)[number];

/** What a heartbeat reads from its process: the DB, the boot config (boot
 *  overrides applied) with what boot skipped, and a logger. Every role's
 *  context has these — the full AppContext of api/worker/scheduler and the
 *  SyncContext of the `sync` role. */
export type RuntimeHeartbeatContext = Pick<AppContext, "db" | "config" | "logger" | "bootSkipped">;

/** How often each process refreshes its heartbeat row by default. The
 *  staleness TTL on the repository side (INSTANCE_STALE_TTL_MS) is a small
 *  multiple of this. A role whose liveness is judged on a tighter clock passes
 *  `intervalMs` (the `sync` role: 30 s, against its 2-minute alert). */
export const HEARTBEAT_INTERVAL_MS = 60_000;
export const HEARTBEAT_STOP_TIMEOUT_MS = 5_000;

/** How often a role records its own memory as ops metric gauges. */
export const RUNTIME_MEMORY_SAMPLE_INTERVAL_MS = 5 * 60_000;

/**
 * The process's memory as single readings in ops_metric_samples, under
 * quantile 'p50' like the disk gauges (value_ms is a BIGINT; these are bytes):
 * `process_rss_bytes_<role>`, `process_heap_used_bytes_<role>` (V8's live
 * heap) and `process_external_bytes_<role>` (Buffers and other memory V8
 * tracks outside its heap). Visibility, no threshold: the RSS of a role is what
 * the host pays, and a worker peak of 911 MB (2026-10-10) had no record to
 * explain it. The sampler deadman skips `process_*` rows
 * (getLatestOpsMetricSampleAt): a role's own beat is not sampler liveness.
 */
export function runtimeMemorySamples(
  role: RuntimeRole,
  usage: NodeJS.MemoryUsage = process.memoryUsage(),
): OpsMetricSampleInput[] {
  return [
    { metric: `process_rss_bytes_${role}`, quantile: "p50", valueMs: usage.rss },
    { metric: `process_heap_used_bytes_${role}`, quantile: "p50", valueMs: usage.heapUsed },
    { metric: `process_external_bytes_${role}`, quantile: "p50", valueMs: usage.external },
  ];
}

/** A pool as the heartbeat reads it: how many checkouts wait for a connection now. */
export interface WaitingPool {
  readonly waitingCount: number;
}

/**
 * The api's load as single readings beside its memory (`process_*`/`db_*`, quantile 'p50'; skipped by the sampler
 * deadman): the event loop's delay, p99 in ms over the 5 minutes, and the most checkouts seen waiting for a connection
 * of the main pool and of the statistics pool (services/analytics-budget.ts) at any beat of them. Pure.
 */
export function apiLoadSamples(input: { eventLoopP99Ms: number | null; poolWaiting: number; analyticsPoolWaiting: number | null }): OpsMetricSampleInput[] {
  return [
    ...(input.eventLoopP99Ms === null ? [] : [{ metric: "process_event_loop_p99_ms_api", quantile: "p50" as const, valueMs: input.eventLoopP99Ms }]),
    { metric: "db_pool_waiting_api", quantile: "p50", valueMs: input.poolWaiting },
    ...(input.analyticsPoolWaiting === null ? [] : [{ metric: "db_analytics_pool_waiting_api", quantile: "p50" as const, valueMs: input.analyticsPoolWaiting }]),
  ];
}

export interface RuntimeHeartbeat {
  readonly instanceId: string;
  stop(): Promise<void>;
}

/** Liveness file for Docker healthchecks: mtime freshness is the signal, the
 *  JSON body is for humans. The worker writes it around its service lifecycle;
 *  the scheduler rides startRuntimeHeartbeat (healthFilePath option), where a
 *  write happens only AFTER a successful heartbeat upsert — so a fresh file
 *  certifies both the event loop and a DB round-trip. */
export async function writeRuntimeHealthFile(
  path: string,
  status: "starting" | "ready" | "stopping",
) {
  await mkdir(dirname(path), { recursive: true });
  // Write a sibling and rename it over the file: a healthcheck (or a test)
  // reading concurrently sees the old body or the new one, never half of it.
  const temporaryPath = `${path}.${process.pid}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify({
    status,
    timestamp: new Date().toISOString(),
    pid: process.pid,
  })}\n`, "utf8");
  await rename(temporaryPath, path);
}

async function waitForShutdownStep(
  promise: Promise<void>,
  timeoutMs: number,
): Promise<"settled" | "timed-out"> {
  const settled = promise.then(() => "settled" as const, () => "settled" as const);
  if (timeoutMs <= 0) return "timed-out";

  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<"timed-out">((resolve) => {
    timer = setTimeout(() => resolve("timed-out"), timeoutMs);
    timer.unref?.();
  });

  try {
    return await Promise.race([settled, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function remainingStopMs(deadlineMs: number): number {
  return Math.max(0, deadlineMs - Date.now());
}

/** Publishes a heartbeat row for this process carrying the sanitized config values
 *  it is actually using, so the dashboard Configuration view can show per-instance
 *  running values and detect drift between the api and worker containers.
 *
 *  Stage A: the running snapshot is derived from the immutable boot config, which is
 *  exactly what the process consumes. When Stage B introduces a runtime overlay, the
 *  snapshot source should switch to the live effective-config provider so `running`
 *  stays equal to what the process actually reads. */
export function startRuntimeHeartbeat(
  app: RuntimeHeartbeatContext,
  role: RuntimeRole,
  options: {
    startedAt?: Date | undefined;
    stopTimeoutMs?: number | undefined;
    healthFilePath?: string | null | undefined;
    intervalMs?: number | undefined;
    /** Called as each beat starts; what it returns is called once that beat
     *  has settled, upserted or failed (the `sync` role's stall watchdog:
     *  a beat that never settles is a stall, a failed one is not). */
    watchBeat?: (() => { done(): void }) | undefined;
    /** The api's pools (`apiLoadSamples`): given, the role also records its event loop delay and their waits. */
    pools?: { main: WaitingPool; analytics?: WaitingPool | undefined } | undefined;
  } = {},
): RuntimeHeartbeat {
  const instanceId = randomUUID();
  const startedAt = options.startedAt ?? new Date();
  const imageTag = process.env.IMAGE_TAG ?? process.env.GIT_SHA ?? null;
  const stopTimeoutMs = options.stopTimeoutMs ?? HEARTBEAT_STOP_TIMEOUT_MS;
  const healthFilePath = options.healthFilePath ?? null;
  const intervalMs = options.intervalMs ?? HEARTBEAT_INTERVAL_MS;

  // `stopped` flips on shutdown so an in-flight beat skips its upsert; `inFlight` serializes
  // beats (a slow beat must not overlap the next tick) and lets stop() await the active beat
  // before removing the row, so a late upsert can never resurrect a removed instance.
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  let lastMemorySampleAtMs: number | null = null;
  // The memory gauge write runs beside the beats, one at a time: a slow or
  // hung insert must never hold back the next beat and its health file.
  let memoryWrite: Promise<void> | null = null;
  let readCounterWrite: Promise<void> | null = null;
  // The api's load (`apiLoadSamples`): the event loop's delay since the last sample, the most waits seen at a beat.
  const pools = options.pools;
  let eventLoop: IntervalHistogram | null = null;
  if (pools !== undefined) {
    eventLoop = monitorEventLoopDelay({ resolution: 20 });
    eventLoop.enable();
  }
  let poolWaitingMax = 0;
  let analyticsPoolWaitingMax = 0;
  const notePoolWaits = () => {
    if (pools === undefined) return;
    poolWaitingMax = Math.max(poolWaitingMax, pools.main.waitingCount);
    analyticsPoolWaitingMax = Math.max(analyticsPoolWaitingMax, pools.analytics?.waitingCount ?? 0);
  };
  const loadSamples = (): OpsMetricSampleInput[] => {
    if (pools === undefined) return [];
    notePoolWaits();
    const p99 = eventLoop !== null && eventLoop.count > 0 ? eventLoop.percentile(99) / 1e6 : null;
    const samples = apiLoadSamples({
      eventLoopP99Ms: p99,
      poolWaiting: poolWaitingMax,
      analyticsPoolWaiting: pools.analytics === undefined ? null : analyticsPoolWaitingMax,
    });
    eventLoop?.reset();
    poolWaitingMax = 0;
    analyticsPoolWaitingMax = 0;
    return samples;
  };

  /** The payload seam's read counters since the last flush, in ONE `ops_metric_samples` write of 0–2 rows: the
   *  `hot_zstd` fallbacks (the nightly verifier counts them) and the catalog failures with no `hot_zstd` body
   *  involved (diagnostic). A write in flight is returned as is: it carries only what was drained before it
   *  began (stop() drains once more after it). A failed write restores both deltas for the next beat. */
  const flushReadCounters = (): Promise<void> => {
    if (readCounterWrite) return readCounterWrite;
    const fallbacks = drainCaptureCasHotZstdFallbackDelta();
    const catalogFailed = drainCaptureCasCatalogFailedOtherDelta();
    const samples: OpsMetricSampleInput[] = [];
    if (fallbacks > 0) {
      samples.push({ metric: `counter_capture_read_hot_zstd_fallback{role=${role}}`, quantile: "p95", valueMs: fallbacks });
    }
    if (catalogFailed > 0) {
      samples.push({ metric: `counter_capture_read_catalog_failed{role=${role}}`, quantile: "p95", valueMs: catalogFailed });
    }
    if (samples.length === 0) return Promise.resolve();
    const write = insertOpsMetricSamples(app.db, samples)
      .catch((error: unknown) => {
        restoreCaptureCasHotZstdFallbackDelta(fallbacks);
        restoreCaptureCasCatalogFailedOtherDelta(catalogFailed);
        app.logger.warn({ err: error, role, fallbacks, catalogFailed }, "capture read counter write failed");
      })
      .finally(() => {
        if (readCounterWrite === write) readCounterWrite = null;
      });
    readCounterWrite = write;
    return write;
  };

  /** stop(): two passes inside the deadline. The first waits for the write in flight or starts one; the second
   *  writes what a failed write restored or what was counted meanwhile (with nothing left it is a no-op, no
   *  query). Two at most: with the database gone, stop() never hammers it in a loop. */
  const flushReadCountersOnStop = async (deadlineMs: number): Promise<void> => {
    for (let pass = 0; pass < 2; pass += 1) {
      const timeoutMs = remainingStopMs(deadlineMs);
      if (timeoutMs <= 0) return;
      if ((await waitForShutdownStep(flushReadCounters(), timeoutMs)) === "timed-out") return;
    }
  };

  const sampleMemory = () => {
    const nowMs = Date.now();
    if (stopped || memoryWrite) return;
    if (lastMemorySampleAtMs !== null && nowMs - lastMemorySampleAtMs < RUNTIME_MEMORY_SAMPLE_INTERVAL_MS) return;
    lastMemorySampleAtMs = nowMs;
    memoryWrite = insertOpsMetricSamples(app.db, [...runtimeMemorySamples(role), ...loadSamples()])
      .catch((error: unknown) => {
        app.logger.warn({ err: error, role }, "runtime memory gauge write failed");
      })
      .finally(() => {
        memoryWrite = null;
      });
  };

  const beat = async () => {
    notePoolWaits();
    try {
      // Report the EFFECTIVE config this process actually consumes: loadEffectiveConfig
      // overlays only wired live (editable + reload) overrides, so `running` matches the
      // read-sites and pendingApply clears once every instance has applied. Restart/
      // non-live keys are untouched, so they keep reporting boot env (pendingApply stays
      // true for them until a real restart) — which is the honest answer.
      const effectiveConfig = await loadEffectiveConfig(app.db, app.config);
      // If stop() ran while we were reading, do NOT upsert: that would resurrect the row
      // removeInstance is about to delete, leaving a zombie "active" instance until the TTL.
      if (stopped) return;
      await upsertInstanceHeartbeat(app.db, {
        role,
        instanceId,
        startedAt,
        imageTag,
        // app.config already has the boot ('boot') overrides baked in, so values are
        // correct; attach the boot-skipped list so the view can surface ignored overrides.
        running: buildRunningSnapshot(effectiveConfig, app.bootSkipped),
      });
      // The health file refreshes only after a SUCCESSFUL upsert: a wedged
      // event loop or a lost DB both stop the mtime, which is what the
      // container healthcheck watches.
      if (healthFilePath) {
        await writeRuntimeHealthFile(healthFilePath, "ready");
      }
      // Idempotent across instances; whichever process runs it first wins.
      await reapStaleInstances(app.db).catch(() => undefined);
      // After liveness is recorded, and not awaited: a failed or slow gauge
      // write never costs a beat.
      sampleMemory();
      void flushReadCounters();
    } catch (error) {
      app.logger.warn({ err: error, role }, "runtime heartbeat upsert failed");
    }
  };

  // Never start a beat while one is in flight (no overlap) or after stop().
  const runBeat = () => {
    if (stopped || inFlight) return;
    const watched = options.watchBeat?.();
    inFlight = beat().finally(() => {
      watched?.done();
      inFlight = null;
    });
  };

  // Publish immediately so the view is populated right after boot, then on interval.
  runBeat();
  const timer = setInterval(runBeat, intervalMs);
  // Never keep the event loop alive solely for the heartbeat.
  timer.unref?.();

  return {
    instanceId,
    async stop() {
      stopped = true;
      clearInterval(timer);
      eventLoop?.disable();
      const deadlineMs = Date.now() + stopTimeoutMs;
      // Prefer removeInstance after the beat settles: its `stopped` check skips an upsert that
      // has not started yet, and a finished upsert cannot resurrect a removed row. If the beat
      // never settles, return so process shutdown can continue; the stale-row TTL will clean up.
      if (inFlight) {
        const state = await waitForShutdownStep(inFlight, remainingStopMs(deadlineMs));
        if (state === "timed-out") {
          app.logger.warn(
            { role, instanceId, timeoutMs: stopTimeoutMs },
            "runtime heartbeat stop timed out waiting for in-flight beat; leaving instance row for TTL cleanup",
          );
          return;
        }
      }
      await flushReadCountersOnStop(deadlineMs);
      const removeTimeoutMs = remainingStopMs(deadlineMs);
      const removed = removeTimeoutMs > 0
        ? await waitForShutdownStep(removeInstance(app.db, role, instanceId), removeTimeoutMs)
        : "timed-out";
      if (removed === "timed-out") {
        app.logger.warn(
          { role, instanceId, timeoutMs: stopTimeoutMs },
          "runtime heartbeat stop timed out removing instance row; leaving instance row for TTL cleanup",
        );
      }
    },
  };
}
