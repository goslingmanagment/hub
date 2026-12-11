// Disk plan phase 3 — `capture:verify-engine-cas`, the nightly proof of the Sync Engine's `hot_zstd` copies
// (services/capture-engine-cas.ts). Modelled on `capture:verify-backfill`.
//
// Over a receipt-time window (default: the last 24 h) it walks EVERY engine observation of the allowlisted
// kinds and sorts it:
//
//   inlineOnly            no reference (the writer was off, the body refused, or the catalog failed)
//   hotJson               referenced onto an existing jsonb body (a dedup; no frame): the body proved against
//                         its object (and equal to the inline body, if any), and the seam served it
//   hotZstdMatched        both copies, the raw frame (`capture_json_zstd_bodies.body`, no jsonb fallback)
//                         proved against its object and equal to the inline body — canonical bytes octet
//                         for octet AND `JSON.stringify` of the read — and the payload seam served the same
//   hotZstdMismatch       both copies, and they differ (or the seam served another value)
//   hotZstdCorrupt        the frame does not prove out against its object
//   hotZstdMissing        the reference resolves to no body
//   pointerOnlyProved     no inline body; the frame proved against its object and the seam served it
//   serveFellBackHotZstd  reads of the seam (services/payload-reader.ts) that could not use a `hot_zstd`
//                         body during this run: a dual row fell back to inline, a pointer-only row raised
//   seamReadErrors        proved rows the seam could not read even after one more try (`read_error`)
//
// overall, per page and per kind. ANY mismatch, corrupt or missing body, or seam fallback proves a stored body
// wrong and fails the run (exit 1); a seam read error fails it too, but proves nothing wrong. With `autoDisable`
// a run that proved a body wrong also sets `captureEngineCasMode` to `off` through the audited live-config
// writer: new captures journal inline only from the next settings reading (≤ 30 s), the rows already written
// stay readable. Without it the run writes nothing.
//
// The seam reads the proved rows of a page in batches of eight, each distinct reference once
// (`probeCapturePayloadCatalogBatch`); a body deferred to the single reader, or a batch that threw, is read
// singly. A `read_error` and the verifier's own reads are retried once inside the run. The nightly job runs with
// pg-boss `retryLimit 1`: a worker lost mid-run is retried once, over the same window. Such a retry neither
// switches the mode off again (it reads it off) nor resolves the incident (it resolves only on a row received
// after the last failure, and its rows came before).

import type { Queue } from "pg-boss";

import {
  type CaptureEngineCasOpsMetricsSummary,
  type CaptureEngineCasRowVerdict,
  type CaptureEngineCasVerifiedRow,
  type CaptureEngineCasVerifyCursor,
  type CaptureEngineCasVerifyPage,
  type CapturePayloadRef,
  captureJsonProvesObject,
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
import {
  type CaptureCatalogProbe,
  probeCapturePayloadCatalog,
  probeCapturePayloadCatalogBatch,
} from "./payload-reader.ts";
import { ensureQueueCreated, type QueueCreationClient, type SyncQueueLifecycleClient } from "./sync-queue.ts";

export const CAPTURE_ENGINE_CAS_VERIFY_QUEUE = "capture.engine-cas.verify";
export const CAPTURE_ENGINE_CAS_VERIFY_SUBKEY = "engine_cas_verify";

export const CAPTURE_ENGINE_CAS_VERIFY_DEFAULT_HOURS = 24;
export const CAPTURE_ENGINE_CAS_VERIFY_DEFAULT_BATCH = 50;
export const CAPTURE_ENGINE_CAS_VERIFY_MAX_BATCH = 200;
/** Nightly window lag behind `now` so in-flight captures whose `received_at` fell just before `to` are
 *  committed before the window closes. */
export const CAPTURE_ENGINE_CAS_VERIFY_WINDOW_SETTLE_MS = 5 * 60_000;
/** The nightly window ends on a 15-minute UTC grid and overlaps the night before by half an hour: a run that
 *  starts seconds or minutes later than the last one (a slow boot, a deploy at 01:15) leaves no unproved gap. */
export const CAPTURE_ENGINE_CAS_VERIFY_WINDOW_GRID_MS = 15 * 60_000;
export const CAPTURE_ENGINE_CAS_VERIFY_WINDOW_OVERLAP_MS = 30 * 60_000;
/** Failed rows the report names, at most. */
export const CAPTURE_ENGINE_CAS_VERIFY_SAMPLE_LIMIT = 20;

const CAPTURE_ENGINE_CAS_VERIFY_QUEUE_OPTIONS = {
  policy: "exclusive",
  expireInSeconds: 1800,
  // A worker restart mid-run is retried once, over the SAME window (worker-services anchors it to the job's
  // creation). A retry neither re-disables (its mode is off) nor resolves (its rows predate the incident its
  // first attempt opened: runCaptureEngineCasVerify resolves on rows newer than the last failure). Transient
  // reads are still retried INSIDE the run (readOnceMore, probeOnceMore).
  retryLimit: 1,
  retryDelay: 600,
} as const satisfies Omit<Queue, "name">;

export async function ensureCaptureEngineCasVerifyQueue(
  boss: SyncQueueLifecycleClient,
  createdQueues?: Set<string>,
) {
  await ensureQueueCreated(boss, CAPTURE_ENGINE_CAS_VERIFY_QUEUE, CAPTURE_ENGINE_CAS_VERIFY_QUEUE_OPTIONS, createdQueues);
  // createQueue is INSERT … ON CONFLICT DO NOTHING: production's queue keeps the values it was born with
  // (pg-boss's retry_limit 2, then 0) until they are written here.
  await boss.updateQueue(CAPTURE_ENGINE_CAS_VERIFY_QUEUE, {
    retryLimit: CAPTURE_ENGINE_CAS_VERIFY_QUEUE_OPTIONS.retryLimit,
    retryDelay: CAPTURE_ENGINE_CAS_VERIFY_QUEUE_OPTIONS.retryDelay,
    expireInSeconds: CAPTURE_ENGINE_CAS_VERIFY_QUEUE_OPTIONS.expireInSeconds,
  });
  const queue = await boss.getQueue(CAPTURE_ENGINE_CAS_VERIFY_QUEUE);
  if (
    !queue
    || queue.policy !== CAPTURE_ENGINE_CAS_VERIFY_QUEUE_OPTIONS.policy
    || queue.retryLimit !== CAPTURE_ENGINE_CAS_VERIFY_QUEUE_OPTIONS.retryLimit
    || queue.retryDelay !== CAPTURE_ENGINE_CAS_VERIFY_QUEUE_OPTIONS.retryDelay
    || queue.expireInSeconds !== CAPTURE_ENGINE_CAS_VERIFY_QUEUE_OPTIONS.expireInSeconds
  ) {
    throw new Error(
      `Queue ${CAPTURE_ENGINE_CAS_VERIFY_QUEUE} configuration drift: expected `
        + `policy=${CAPTURE_ENGINE_CAS_VERIFY_QUEUE_OPTIONS.policy}, `
        + `retryLimit=${CAPTURE_ENGINE_CAS_VERIFY_QUEUE_OPTIONS.retryLimit}, `
        + `retryDelay=${CAPTURE_ENGINE_CAS_VERIFY_QUEUE_OPTIONS.retryDelay}, `
        + `expireInSeconds=${CAPTURE_ENGINE_CAS_VERIFY_QUEUE_OPTIONS.expireInSeconds}`,
    );
  }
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
  /** Proved rows the payload seam could not read even after one more try (`read_error`: a dropped connection,
   *  a statement timeout). The run fails — nothing was proved — but nothing was proved WRONG: the mode is kept. */
  seamReadErrors: number;
}

export interface CaptureEngineCasVerifySample {
  observationId: number;
  receivedAt: string;
  pageId: number | null;
  kind: string;
  ref: CapturePayloadRef | null;
  problem:
    | "hot_zstd_mismatch"
    | "hot_zstd_corrupt"
    | "hot_zstd_missing"
    | "serve_fell_back"
    | "serve_mismatch"
    | "seam_read_error";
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
  /** Cross-process `hot_zstd` seam fallbacks persisted by `api` / `worker` / `sync` over the window, of every
   *  page (the counters carry no page). */
  processFallbacksByRole: Record<string, number>;
  /** Whether those fallbacks were counted (and could fail the run): only in a run over every page. */
  processFallbacksCounted: boolean;
  /** Cross-process catalog read failures with no `hot_zstd` body involved, by role: diagnostic only. */
  processCatalogFailuresByRole: Record<string, number>;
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
  /** Open/resolve the `capture_payload_parity:global:engine_cas_verify` incident for «Система → Состояние».
   *  Only a run over every page judges the global latch: a `pageId` run never opens or resolves it. */
  notifyIncident?: boolean;
  /** Start of the cross-process counters' window (default `from`): the nightly run counts its last 24 h only,
   *  the half-hour overlap was counted the night before. */
  metricsFrom?: Date;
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
    seamReadErrors: 0,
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

/** What proves a stored body wrong: the mode goes off on any of these. */
export function captureEngineCasVerifyCorruption(counts: CaptureEngineCasVerifyCounts): number {
  return counts.hotZstdMismatch + counts.hotZstdCorrupt + counts.hotZstdMissing + counts.serveFellBackHotZstd;
}

/** A run fails on any of these (CLI exit 1, the nightly job throws). */
export function captureEngineCasVerifyFailures(counts: CaptureEngineCasVerifyCounts): number {
  return captureEngineCasVerifyCorruption(counts) + counts.seamReadErrors;
}

/** Rows a run proved: both copies matched, a pointer-only frame, a jsonb body against its object. */
export function captureEngineCasVerifyProved(counts: CaptureEngineCasVerifyCounts): number {
  return counts.hotZstdMatched + counts.pointerOnlyProved + counts.hotJson;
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

/** The nightly window: 24 hours (and the overlap) ending on the 15-minute UTC grid at or before `now − settle`.
 *  A start at 01:15:xx gives `to = 01:00:00`, `from = 00:30:00` of the day before; the next night begins no later
 *  than this one ended even if it starts up to 35 minutes later. A night the scheduler never created stays
 *  missed: fill it by hand with `capture:verify-engine-cas --since … --until …`; a run the worker lost is retried
 *  once over the same window. */
export function scheduledCaptureEngineCasVerifyWindow(now: Date): { from: Date; to: Date } {
  const settled = now.getTime() - CAPTURE_ENGINE_CAS_VERIFY_WINDOW_SETTLE_MS;
  const to = settled - (settled % CAPTURE_ENGINE_CAS_VERIFY_WINDOW_GRID_MS);
  return {
    from: new Date(to - CAPTURE_ENGINE_CAS_VERIFY_DEFAULT_HOURS * 3_600_000 - CAPTURE_ENGINE_CAS_VERIFY_WINDOW_OVERLAP_MS),
    to: new Date(to),
  };
}

type PageRow = CaptureEngineCasVerifiedRow;

const SEAM_VERDICTS: ReadonlySet<CaptureEngineCasRowVerdict> = new Set([
  "hot_zstd_matched",
  "pointer_only_proved",
  "hot_json",
]);
/** References per seam statement: `readEnvelopeCapturePayloadBatch` takes at most eight. */
const SEAM_BATCH = 8;
const refKey = (ref: CapturePayloadRef) => `${ref.bucketMonth}:${ref.objectId}`;

/** One read of the verifier's own (a page, a count, the metrics, the mode's switch-off), and one more if it
 *  threw. A second throw is the caller's: a read fails the run, the switch-off is named in the incident. */
async function readOnceMore<T>(app: Ctx, what: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    app.logger.warn({ err: error, what }, "capture:verify-engine-cas: a read failed; reading it once more");
    return read();
  }
}

/** One probe, and one more if it was a `read_error`: never an inline fallback, never a process counter. Any
 *  other answer (`object_missing`, `body_missing`, `representation_mismatch`, `body_corrupt`) is deterministic. */
async function probeOnceMore(app: Ctx, envelopeId: number, ref: CapturePayloadRef): Promise<CaptureCatalogProbe> {
  const first = await probeCapturePayloadCatalog(app, { envelope: "observation", envelopeId, ref });
  if (first.ok || first.reason !== "read_error") return first;
  app.logger.warn({ envelopeId, ref }, "capture:verify-engine-cas: a seam read failed; reading it once more");
  return probeCapturePayloadCatalog(app, { envelope: "observation", envelopeId, ref });
}

/** The seam's reads of a page's proved rows: each distinct reference once, eight to a statement; a deferred
 *  large body, or a statement that threw, is read singly (with one retry of a `read_error`). Sequential: the
 *  nightly load on Postgres does not grow. */
async function readPageThroughSeam(app: Ctx, rows: readonly PageRow[]): Promise<Map<string, CaptureCatalogProbe>> {
  const unique = new Map<string, { envelopeId: number; ref: CapturePayloadRef }>();
  for (const row of rows) {
    if (row.ref !== null && SEAM_VERDICTS.has(row.verdict) && !unique.has(refKey(row.ref))) {
      unique.set(refKey(row.ref), { envelopeId: row.id, ref: row.ref });
    }
  }
  const entries = [...unique.entries()];
  const reads = new Map<string, CaptureCatalogProbe>();
  for (let start = 0; start < entries.length; start += SEAM_BATCH) {
    const chunk = entries.slice(start, start + SEAM_BATCH);
    const batch = await probeCapturePayloadCatalogBatch(app, {
      envelope: "observation",
      refs: chunk.map(([, entry]) => entry.ref),
    });
    for (const [index, [key, entry]] of chunk.entries()) {
      reads.set(key, batch[index] ?? await probeOnceMore(app, entry.envelopeId, entry.ref));
    }
  }
  return reads;
}

/** What the seam's read says about one row (pure). A `hot_zstd` answer arrives proved by the repository; a
 *  jsonb answer to a row with no inline body is proved here, against the row's object. */
function judgeSeamRead(
  row: PageRow,
  read: CaptureCatalogProbe,
): { problem: "seam_read_error" | "serve_fell_back" | "serve_mismatch" | null; detail: string | null } {
  if (!read.ok) {
    return read.reason === "read_error"
      ? { problem: "seam_read_error", detail: "seam catalog read failed twice (read_error)" }
      : { problem: "serve_fell_back", detail: `seam catalog read failed (${read.reason})` };
  }
  if (row.hasInline) {
    return JSON.stringify(read.json) === JSON.stringify(row.inline)
      ? { problem: null, detail: null }
      : { problem: "serve_mismatch", detail: "the seam served another value than the inline body" };
  }
  if (!read.hotZstd && (row.object === null || !captureJsonProvesObject(read.json, row.object))) {
    return { problem: "serve_mismatch", detail: "the seam served a jsonb body that does not prove out against its object" };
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
    + `${roles.length > 0 ? ` (cross-process: ${roles})` : ""}, ${overall.seamReadErrors} seam read error(s) in `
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
  // The process counters carry no page, and the incident is the whole agency's: a run of one page counts
  // neither, and judges neither.
  const globalScope = scope.pageId === null;

  const modeBefore = await loadEffectiveConfigField(app.db, app.config, "captureEngineCasMode").catch(() => null);
  let autoDisabled = false;
  // Written inside closures below: declared wide, so the reads after them are not narrowed to the initializer.
  let autoDisableError = null as string | null;
  /** The receipt of the newest row the run proved: what the incident may resolve on. */
  let lastProvedAt = null as Date | null;
  // The FIRST confirmed failure switches the writer off (one more try, as every read of the run), so a later
  // error cannot leave it on after a body was proved wrong. A write that still fails is logged and named in
  // the incident, never thrown: the incident must not depend on it.
  const ensureAutoDisabled = async (reason: string): Promise<void> => {
    if (options.autoDisable !== true || modeBefore === "off" || autoDisabled || autoDisableError !== null) return;
    try {
      await readOnceMore(app, "auto-disable", () => applyLiveConfigPatches(app, {
        patches: [{ key: "captureEngineCasMode", value: "off" }],
        note: `capture:verify-engine-cas --auto-disable: ${reason}`,
        actor: { userId: null, audit: { source: "cli", actorUserId: null } },
      }));
      autoDisabled = true;
      app.logger.error({ reason }, "capture:verify-engine-cas failed: captureEngineCasMode set to off");
    } catch (error) {
      autoDisableError = error instanceof Error ? error.message : String(error);
      app.logger.error({ err: error, reason }, "capture:verify-engine-cas: could not set captureEngineCasMode to off");
    }
  };

  // Durable writer metrics & cross-process `hot_zstd` read fallbacks (`api`/`worker`/`sync`) over the window.
  const opsMetrics = await readOnceMore(
    app,
    "ops metrics",
    () => sumCaptureEngineCasOpsMetrics(app.db, { from: options.metricsFrom ?? options.from, to: options.to }),
  );
  const countedFallbacksByRole = globalScope ? opsMetrics.processFallbacksByRole : {};
  if (globalScope && opsMetrics.processFallbacksTotal > 0) {
    overall.serveFellBackHotZstd += opsMetrics.processFallbacksTotal;
    await ensureAutoDisabled(
      `cross-process hot_zstd fallback (${summarizeFailure(overall, countedFallbacksByRole, options)})`,
    );
  }

  /** One page of referenced rows into the counts: the raw verdict, then the seam's read of the proved ones. */
  const tally = async (rows: readonly PageRow[]): Promise<void> => {
    const seamReads = await readPageThroughSeam(app, rows);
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
      // Only a row the repository PROVED goes to the seam: a mismatched row that shares its object with a proved
      // one keeps its own verdict and detail (the else-if below).
      if (row.ref !== null && SEAM_VERDICTS.has(verdict)) {
        const read = seamReads.get(refKey(row.ref));
        if (read === undefined) {
          throw new Error(`capture:verify-engine-cas: observation ${row.id} was not read through the seam`);
        }
        const seam = judgeSeamRead(row, read);
        if (seam.problem === "seam_read_error") {
          // Nothing was proved, and nothing was proved wrong: the run fails, the mode is kept.
          bump("seamReadErrors", pageKey, row.kind);
          if (samples.length < CAPTURE_ENGINE_CAS_VERIFY_SAMPLE_LIMIT) {
            samples.push({ ...base, problem: "seam_read_error", detail: seam.detail });
          }
          continue;
        }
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
      if (SEAM_VERDICTS.has(verdict) && (lastProvedAt === null || row.receivedAt > lastProvedAt)) {
        lastProvedAt = row.receivedAt;
      }
      bump(VERDICT_FIELD[verdict], pageKey, row.kind);
    }
  };

  // The walk. A read that still throws after its retry ends it — and when a body was already proved wrong,
  // only after the incident below is opened: a proved corruption is never left without one.
  let walkError: unknown = null;
  try {
    // Rows with no reference: counted, never read.
    const inlineOnly = await readOnceMore(app, "inline-only counts", () => countCaptureEngineCasInlineOnly(app.db, { ...scope, kinds }));
    for (const counted of inlineOnly) {
      bump("totalInScope", pageKeyOf(counted.pageId), counted.kind, counted.rows);
      bump("inlineOnly", pageKeyOf(counted.pageId), counted.kind, counted.rows);
    }

    // Rows with one: every one of them, a kind at a time.
    for (const kind of kinds) {
      let after: CaptureEngineCasVerifyCursor | null = null;
      for (;;) {
        const cursor: CaptureEngineCasVerifyCursor | null = after;
        const page: CaptureEngineCasVerifyPage = await readOnceMore(
          app,
          `page of ${kind}`,
          () => verifyCaptureEngineCasPage(app.db, { ...scope, kind, after: cursor, limit: batch }),
        );
        await tally(page.rows);
        if (page.next === null) break;
        after = page.next;
      }
    }
  } catch (error) {
    walkError = error;
  }

  const corruption = captureEngineCasVerifyCorruption(overall) > 0;
  // Nothing proved wrong: the run fails as before, with no incident.
  if (walkError !== null && !corruption) throw walkError;
  const failed = corruption || overall.seamReadErrors > 0 || walkError !== null;
  if (corruption) {
    await ensureAutoDisabled(summarizeFailure(overall, countedFallbacksByRole, options));
  }

  if (options.notifyIncident === true && globalScope) {
    const now = new Date();
    if (failed) {
      const summary = summarizeFailure(overall, countedFallbacksByRole, options);
      const walkNote = walkError === null
        ? ""
        : `; the walk stopped early (${walkError instanceof Error ? walkError.message : String(walkError)}): `
          + "rows after it are unproved";
      const modeNote = autoDisableError !== null
        ? `; captureEngineCasMode could NOT be switched off (${autoDisableError}): switch it off by hand`
        : autoDisabled
          ? "; captureEngineCasMode was automatically switched to off"
          : corruption ? "" : "; captureEngineCasMode kept: the catalog could not be read, nothing was proved wrong";
      const opened = await notifyOfapiGlobalIncident(app, {
        kind: "capture_payload_parity",
        subKey: CAPTURE_ENGINE_CAS_VERIFY_SUBKEY,
        errorSummary: `Sync Engine hot_zstd verification failed: ${summary}${walkNote}${modeNote}`,
        occurredAt: now,
      });
      // The run fails either way, and pg-boss retries the job once: no retry of the open here.
      if (opened === false) {
        app.logger.error({ summary, autoDisabled, autoDisableError }, "capture:verify-engine-cas: the incident could not be opened");
      }
    } else if (modeBefore !== null && modeBefore !== "off" && lastProvedAt !== null) {
      // The ONLY self-resolve: a clean window with real rows proved, with the writer on. After an auto-disable
      // the mode stays off, so nothing resolves until the owner turns it back on and a night proves new rows
      // clean (or resolves it by hand). `recoveredAt` is the newest proved row's receipt: the latch resolves
      // only on a row captured after its last failure (`last_seen_at <= recoveredAt`) — never on a historical
      // window or on rows from before an auto-disable.
      await resolveOfapiGlobalIncident(app, {
        kind: "capture_payload_parity",
        subKey: CAPTURE_ENGINE_CAS_VERIFY_SUBKEY,
        recoveredAt: lastProvedAt,
      });
    }
  }
  if (walkError !== null) throw walkError;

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
    processFallbacksCounted: globalScope,
    processCatalogFailuresByRole: opsMetrics.processCatalogFailuresByRole,
    samples,
    modeBefore: modeBefore ?? null,
    autoDisabled,
  };
}

/**
 * Nightly worker entrypoint (`capture.engine-cas.verify`): proves the window of
 * {@link scheduledCaptureEngineCasVerifyWindow} (24 hours and a half-hour overlap, ending on the 15-minute grid at
 * least 5 minutes before `now`, so late commits are visible), auto-disables `captureEngineCasMode` when a body is
 * proved wrong, opens/resolves the `capture_payload_parity:global:engine_cas_verify` incident in «Система →
 * Состояние», and throws on failure so the pg-boss routine records the failure too.
 */
export async function runScheduledCaptureEngineCasVerify(
  app: Ctx,
  options?: { now?: Date },
): Promise<CaptureEngineCasVerifyResult> {
  const now = options?.now ?? new Date();
  const { from, to } = scheduledCaptureEngineCasVerifyWindow(now);
  const result = await runCaptureEngineCasVerify(app, {
    from,
    to,
    // The rows overlap the night before by half an hour; the counters do not, or they would count twice.
    metricsFrom: new Date(to.getTime() - CAPTURE_ENGINE_CAS_VERIFY_DEFAULT_HOURS * 3_600_000),
    autoDisable: true,
    notifyIncident: true,
  });
  app.logger.info({
    verdict: result.verdict,
    window: result.window,
    modeBefore: result.modeBefore,
    autoDisabled: result.autoDisabled,
    overall: result.overall,
    writerMetrics: result.writerMetrics,
    processFallbacksByRole: result.processFallbacksByRole,
    processCatalogFailuresByRole: result.processCatalogFailuresByRole,
  }, "Sync Engine hot_zstd nightly verification complete");
  if (result.verdict !== "ok") {
    const fallbacksByRole = result.processFallbacksCounted ? result.processFallbacksByRole : {};
    throw new Error(
      `capture:verify-engine-cas failed: ${summarizeFailure(result.overall, fallbacksByRole, { from, to })}`,
    );
  }
  return result;
}
