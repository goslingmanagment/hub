// Disk plan phase 3 — `capture:verify-engine-cas`, the nightly proof of the Sync Engine's `hot_zstd` copies
// (services/capture-engine-cas.ts). Modelled on `capture:verify-backfill`.
//
// Over a receipt-time window (default: the last 24 h) it walks EVERY engine observation of the allowlisted
// kinds and sorts it:
//
//   inlineOnly            no reference (the writer was off, the body refused, or the catalog failed)
//   hotJson               referenced onto an existing jsonb body (a dedup; no frame to prove)
//   hotZstdMatched        both copies, the raw frame (`capture_json_zstd_bodies.body`, no jsonb fallback)
//                         proved against its object and equal to the inline body — canonical bytes octet
//                         for octet AND `JSON.stringify` of the read — and the payload seam served the same
//   hotZstdMismatch       both copies, and they differ (or the seam served another value)
//   hotZstdCorrupt        the frame does not prove out against its object
//   hotZstdMissing        the reference resolves to no body
//   pointerOnlyProved     no inline body; the frame proved against its object and the seam served it
//   serveFellBackHotZstd  reads of the seam (services/payload-reader.ts) that could not use a `hot_zstd`
//                         body during this run: a dual row fell back to inline, a pointer-only row raised
//
// overall, per page and per kind. ANY mismatch, corrupt or missing body, or seam fallback fails the run
// (exit 1). With `autoDisable` a failed run also sets `captureEngineCasMode` to `off` through the audited
// live-config writer: new captures journal inline only from the next settings reading (≤ 30 s), the rows
// already written stay readable. Without it the run writes nothing.

import {
  type CaptureEngineCasOpsMetricsSummary,
  type CaptureEngineCasRowVerdict,
  type CaptureEngineCasVerifyCursor,
  type CapturePayloadRef,
  countCaptureEngineCasInlineOnly,
  sumCaptureEngineCasOpsMetrics,
  verifyCaptureEngineCasPage,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { CAPTURE_ENGINE_CAS_KINDS } from "./capture-engine-cas.ts";
import { loadEffectiveConfigField } from "./effective-config.ts";
import { applyLiveConfigPatches } from "./live-config.ts";
import {
  notifyOfapiGlobalIncident,
  resolveOfapiGlobalIncident,
} from "./notification-incidents.ts";
import { probeCapturePayloadCatalog } from "./payload-reader.ts";
import { ensureQueueCreated, type QueueCreationClient } from "./sync-queue.ts";

export const CAPTURE_ENGINE_CAS_VERIFY_QUEUE = "capture.engine-cas.verify";
export const CAPTURE_ENGINE_CAS_VERIFY_SUBKEY = "engine_cas_verify";

export const CAPTURE_ENGINE_CAS_VERIFY_DEFAULT_HOURS = 24;
export const CAPTURE_ENGINE_CAS_VERIFY_DEFAULT_BATCH = 50;
export const CAPTURE_ENGINE_CAS_VERIFY_MAX_BATCH = 200;
/** Nightly window lag behind `now` so in-flight captures whose `received_at` fell just before `to` are
 *  committed before the window closes. */
export const CAPTURE_ENGINE_CAS_VERIFY_WINDOW_SETTLE_MS = 5 * 60_000;
/** Failed rows the report names, at most. */
export const CAPTURE_ENGINE_CAS_VERIFY_SAMPLE_LIMIT = 20;

export async function ensureCaptureEngineCasVerifyQueue(
  boss: QueueCreationClient,
  createdQueues?: Set<string>,
) {
  await ensureQueueCreated(boss, CAPTURE_ENGINE_CAS_VERIFY_QUEUE, {
    policy: "exclusive",
    expireInSeconds: 1800,
  }, createdQueues);
}

export async function ensureCaptureEngineCasVerifySchedule(boss: QueueCreationClient) {
  if (!boss.schedule) {
    return;
  }
  // Nightly at 01:15 UTC (04:15 MSK) — clear of the 02:00/02:30 cleanups and 03:10 partition job.
  await boss.schedule(CAPTURE_ENGINE_CAS_VERIFY_QUEUE, "15 1 * * *", null, { tz: "UTC" });
}

export interface CaptureEngineCasVerifyCounts {
  totalInScope: number;
  inlineOnly: number;
  hotJson: number;
  hotZstdMatched: number;
  hotZstdMismatch: number;
  hotZstdCorrupt: number;
  hotZstdMissing: number;
  pointerOnlyProved: number;
  serveFellBackHotZstd: number;
}

export interface CaptureEngineCasVerifySample {
  observationId: number;
  receivedAt: string;
  pageId: number | null;
  kind: string;
  ref: CapturePayloadRef | null;
  problem: "hot_zstd_mismatch" | "hot_zstd_corrupt" | "hot_zstd_missing" | "serve_fell_back" | "serve_mismatch";
  detail: string | null;
}

export interface CaptureEngineCasVerifyResult {
  window: { from: string; to: string };
  pageId: number | null;
  kinds: readonly string[];
  verdict: "ok" | "failed";
  overall: CaptureEngineCasVerifyCounts;
  perPage: Record<string, CaptureEngineCasVerifyCounts>;
  perKind: Record<string, CaptureEngineCasVerifyCounts>;
  /** Durable writer metrics from `ops_metric_samples` over the window (separates codec refusals and
   *  catalog failures from `inlineOnly`). */
  writerMetrics: CaptureEngineCasOpsMetricsSummary["writer"];
  /** Cross-process `hot_zstd` seam fallbacks persisted by `api` / `worker` / `sync` over the window. */
  processFallbacksByRole: Record<string, number>;
  samples: CaptureEngineCasVerifySample[];
  /** The mode the run found, and whether it set it to off. */
  modeBefore: string | null;
  autoDisabled: boolean;
}

export interface CaptureEngineCasVerifyOptions {
  from: Date;
  to: Date;
  pageId?: number | null;
  autoDisable?: boolean;
  /** Open/resolve the `capture_payload_parity:global:engine_cas_verify` incident for «Система → Состояние». */
  notifyIncident?: boolean;
  batch?: number;
}

type Ctx = Pick<AppContext, "config" | "db" | "logger">;

function emptyCounts(): CaptureEngineCasVerifyCounts {
  return {
    totalInScope: 0,
    inlineOnly: 0,
    hotJson: 0,
    hotZstdMatched: 0,
    hotZstdMismatch: 0,
    hotZstdCorrupt: 0,
    hotZstdMissing: 0,
    pointerOnlyProved: 0,
    serveFellBackHotZstd: 0,
  };
}

const VERDICT_FIELD: Record<CaptureEngineCasRowVerdict, keyof CaptureEngineCasVerifyCounts> = {
  hot_json: "hotJson",
  hot_zstd_matched: "hotZstdMatched",
  hot_zstd_mismatch: "hotZstdMismatch",
  hot_zstd_corrupt: "hotZstdCorrupt",
  hot_zstd_missing: "hotZstdMissing",
  pointer_only_proved: "pointerOnlyProved",
};

/** A run fails on any of these. */
export function captureEngineCasVerifyFailures(counts: CaptureEngineCasVerifyCounts): number {
  return counts.hotZstdMismatch + counts.hotZstdCorrupt + counts.hotZstdMissing + counts.serveFellBackHotZstd;
}

/** The window of a run: `--since`/`--until` when given, else the `hours` before `until` (default now). */
export function captureEngineCasVerifyWindow(input: {
  hours?: number | undefined;
  since?: string | undefined;
  until?: string | undefined;
  now?: Date;
}): { from: Date; to: Date } {
  const to = input.until === undefined ? (input.now ?? new Date()) : new Date(input.until);
  if (Number.isNaN(to.getTime())) throw new Error(`--until is not an instant: ${input.until}`);
  const hours = input.hours ?? CAPTURE_ENGINE_CAS_VERIFY_DEFAULT_HOURS;
  const from = input.since === undefined ? new Date(to.getTime() - hours * 3_600_000) : new Date(input.since);
  if (Number.isNaN(from.getTime())) throw new Error(`--since is not an instant: ${input.since}`);
  if (from.getTime() >= to.getTime()) throw new Error("the window is empty: since must come before until");
  return { from, to };
}

/** Read the row directly through the payload seam's catalog reader with NO inline fallback and NO reliance
 *  on process-global counters: catches `read_error`, `object_missing`, `body_missing`, `body_corrupt`,
 *  and `representation_mismatch` deterministically per row. */
async function serveThroughSeam(
  app: Ctx,
  row: { id: number; ref: CapturePayloadRef; hasInline: boolean; inline: unknown },
): Promise<{ problem: "serve_fell_back" | "serve_mismatch" | null; detail: string | null }> {
  const probe = await probeCapturePayloadCatalog(app, {
    envelope: "observation",
    envelopeId: row.id,
    ref: row.ref,
  });
  if (!probe.ok) {
    return { problem: "serve_fell_back", detail: `seam catalog read failed (${probe.reason})` };
  }
  if (row.hasInline && JSON.stringify(probe.json) !== JSON.stringify(row.inline)) {
    return { problem: "serve_mismatch", detail: "the seam served another value than the inline body" };
  }
  return { problem: null, detail: null };
}

function summarizeFailure(
  overall: CaptureEngineCasVerifyCounts,
  processFallbacksByRole: Record<string, number>,
  window: { from: Date; to: Date },
): string {
  const roles = Object.entries(processFallbacksByRole)
    .filter(([, n]) => n > 0)
    .map(([role, n]) => `${role}=${n}`)
    .join(", ");
  return `${overall.hotZstdMismatch} mismatch, ${overall.hotZstdCorrupt} corrupt, `
    + `${overall.hotZstdMissing} missing, ${overall.serveFellBackHotZstd} seam fallback(s)`
    + `${roles.length > 0 ? ` (cross-process: ${roles})` : ""} in `
    + `${window.from.toISOString()} .. ${window.to.toISOString()}`;
}

export async function runCaptureEngineCasVerify(
  app: Ctx,
  options: CaptureEngineCasVerifyOptions,
): Promise<CaptureEngineCasVerifyResult> {
  const kinds = [...CAPTURE_ENGINE_CAS_KINDS];
  const requestedBatch = options.batch ?? CAPTURE_ENGINE_CAS_VERIFY_DEFAULT_BATCH;
  const batch = Math.max(1, Math.min(CAPTURE_ENGINE_CAS_VERIFY_MAX_BATCH, Math.trunc(requestedBatch)));
  const overall = emptyCounts();
  const perPage: Record<string, CaptureEngineCasVerifyCounts> = {};
  const perKind: Record<string, CaptureEngineCasVerifyCounts> = {};
  const samples: CaptureEngineCasVerifySample[] = [];

  const bump = (field: keyof CaptureEngineCasVerifyCounts, pageKey: string, kind: string, by = 1) => {
    overall[field] += by;
    (perPage[pageKey] ??= emptyCounts())[field] += by;
    (perKind[kind] ??= emptyCounts())[field] += by;
  };
  const pageKeyOf = (pageId: number | null) => (pageId === null ? "unmapped" : String(pageId));
  const scope = { from: options.from, to: options.to, pageId: options.pageId ?? null };

  const modeBefore = await loadEffectiveConfigField(app.db, app.config, "captureEngineCasMode").catch(() => null);
  let autoDisabled = false;
  let disablePromise: Promise<void> | null = null;
  // Disable immediately on the FIRST confirmed failure so a transient DB error on a later kind cannot
  // leave `captureEngineCasMode` turned on after corruption/fallback has already been proved.
  const ensureAutoDisabled = async (reason: string): Promise<void> => {
    if (options.autoDisable !== true || modeBefore === "off" || autoDisabled) return;
    if (disablePromise === null) {
      disablePromise = applyLiveConfigPatches(app, {
        patches: [{ key: "captureEngineCasMode", value: "off" }],
        note: `capture:verify-engine-cas --auto-disable: ${reason}`,
        actor: { userId: null, audit: { source: "cli", actorUserId: null } },
      }).then(() => {
        autoDisabled = true;
        app.logger.error({ reason }, "capture:verify-engine-cas failed: captureEngineCasMode set to off");
      });
    }
    await disablePromise;
  };

  // Durable writer metrics & cross-process `hot_zstd` read fallbacks (`api`/`worker`/`sync`) over the window.
  const opsMetrics = await sumCaptureEngineCasOpsMetrics(app.db, { from: options.from, to: options.to });
  if (opsMetrics.processFallbacksTotal > 0) {
    overall.serveFellBackHotZstd += opsMetrics.processFallbacksTotal;
    await ensureAutoDisabled(
      `cross-process hot_zstd fallback (${summarizeFailure(overall, opsMetrics.processFallbacksByRole, options)})`,
    );
  }

  /** One page of referenced rows into the counts: the raw verdict, then the seam's read of the proved ones. */
  const tally = async (rows: Awaited<ReturnType<typeof verifyCaptureEngineCasPage>>["rows"]): Promise<void> => {
    for (const row of rows) {
      const pageKey = pageKeyOf(row.pageId);
      bump("totalInScope", pageKey, row.kind);
      const base = {
        observationId: row.id,
        receivedAt: row.receivedAt.toISOString(),
        pageId: row.pageId,
        kind: row.kind,
        ref: row.ref,
      };
      let verdict = row.verdict;
      if ((verdict === "hot_zstd_matched" || verdict === "pointer_only_proved") && row.ref !== null) {
        const seam = await serveThroughSeam(app, { id: row.id, ref: row.ref, hasInline: row.hasInline, inline: row.inline });
        if (seam.problem === "serve_fell_back") {
          bump("serveFellBackHotZstd", pageKey, row.kind);
          if (samples.length < CAPTURE_ENGINE_CAS_VERIFY_SAMPLE_LIMIT) {
            samples.push({ ...base, problem: "serve_fell_back", detail: seam.detail });
          }
          await ensureAutoDisabled(`observation ${row.id} (${row.kind}): ${seam.detail ?? "serve_fell_back"}`);
          // Never also count a seam-failed row as matched/proved.
          continue;
        }
        if (seam.problem === "serve_mismatch") {
          verdict = "hot_zstd_mismatch";
          if (samples.length < CAPTURE_ENGINE_CAS_VERIFY_SAMPLE_LIMIT) {
            samples.push({ ...base, problem: "serve_mismatch", detail: seam.detail });
          }
          await ensureAutoDisabled(`observation ${row.id} (${row.kind}): ${seam.detail ?? "serve_mismatch"}`);
        }
      } else if (verdict === "hot_zstd_mismatch" || verdict === "hot_zstd_corrupt" || verdict === "hot_zstd_missing") {
        if (samples.length < CAPTURE_ENGINE_CAS_VERIFY_SAMPLE_LIMIT) {
          samples.push({ ...base, problem: verdict, detail: row.detail });
        }
        await ensureAutoDisabled(`observation ${row.id} (${row.kind}): ${verdict}${row.detail ? ` — ${row.detail}` : ""}`);
      }
      bump(VERDICT_FIELD[verdict], pageKey, row.kind);
    }
  };

  // Rows with no reference: counted, never read.
  for (const counted of await countCaptureEngineCasInlineOnly(app.db, { ...scope, kinds })) {
    bump("totalInScope", pageKeyOf(counted.pageId), counted.kind, counted.rows);
    bump("inlineOnly", pageKeyOf(counted.pageId), counted.kind, counted.rows);
  }

  // Rows with one: every one of them, a kind at a time.
  for (const kind of kinds) {
    let after: CaptureEngineCasVerifyCursor | null = null;
    for (;;) {
      const page = await verifyCaptureEngineCasPage(app.db, { ...scope, kind, after, limit: batch });
      await tally(page.rows);
      if (page.next === null) break;
      after = page.next;
    }
  }

  const failed = captureEngineCasVerifyFailures(overall) > 0;
  if (failed) {
    await ensureAutoDisabled(summarizeFailure(overall, opsMetrics.processFallbacksByRole, options));
  }

  if (options.notifyIncident === true) {
    const now = new Date();
    if (failed) {
      const summary = summarizeFailure(overall, opsMetrics.processFallbacksByRole, options);
      await notifyOfapiGlobalIncident(app, {
        kind: "capture_payload_parity",
        subKey: CAPTURE_ENGINE_CAS_VERIFY_SUBKEY,
        errorSummary: `Sync Engine hot_zstd verification failed: ${summary}`
          + `${autoDisabled ? "; captureEngineCasMode was automatically switched to off" : ""}`,
        occurredAt: now,
      });
    } else if (modeBefore === "off" || overall.hotZstdMatched + overall.pointerOnlyProved > 0) {
      await resolveOfapiGlobalIncident(app, {
        kind: "capture_payload_parity",
        subKey: CAPTURE_ENGINE_CAS_VERIFY_SUBKEY,
        recoveredAt: now,
      });
    }
  }

  return {
    window: { from: options.from.toISOString(), to: options.to.toISOString() },
    pageId: options.pageId ?? null,
    kinds,
    verdict: failed ? "failed" : "ok",
    overall,
    perPage,
    perKind,
    writerMetrics: opsMetrics.writer,
    processFallbacksByRole: opsMetrics.processFallbacksByRole,
    samples,
    modeBefore: modeBefore ?? null,
    autoDisabled,
  };
}

/**
 * Nightly worker entrypoint (`capture.engine-cas.verify`): proves the previous 24 hours ending 5 minutes
 * before `now` (so late commits are visible), auto-disables `captureEngineCasMode` on any failure,
 * opens/resolves the `capture_payload_parity:global:engine_cas_verify` incident in «Система → Состояние»,
 * and throws on failure so the pg-boss routine records the failure too.
 */
export async function runScheduledCaptureEngineCasVerify(
  app: Ctx,
  options?: { now?: Date },
): Promise<CaptureEngineCasVerifyResult> {
  const now = options?.now ?? new Date();
  const to = new Date(now.getTime() - CAPTURE_ENGINE_CAS_VERIFY_WINDOW_SETTLE_MS);
  const from = new Date(to.getTime() - CAPTURE_ENGINE_CAS_VERIFY_DEFAULT_HOURS * 3_600_000);
  const result = await runCaptureEngineCasVerify(app, {
    from,
    to,
    autoDisable: true,
    notifyIncident: true,
  });
  app.logger.info({
    verdict: result.verdict,
    modeBefore: result.modeBefore,
    autoDisabled: result.autoDisabled,
    overall: result.overall,
    writerMetrics: result.writerMetrics,
    processFallbacksByRole: result.processFallbacksByRole,
  }, "Sync Engine hot_zstd nightly verification complete");
  if (result.verdict !== "ok") {
    throw new Error(
      `capture:verify-engine-cas failed: ${summarizeFailure(result.overall, result.processFallbacksByRole, { from, to })}`,
    );
  }
  return result;
}
