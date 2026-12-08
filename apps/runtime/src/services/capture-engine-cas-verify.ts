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
  type CapturePayloadRef,
  type CaptureEngineCasRowVerdict,
  type CaptureEngineCasVerifyCursor,
  countCaptureEngineCasInlineOnly,
  verifyCaptureEngineCasPage,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { CAPTURE_ENGINE_CAS_KINDS } from "./capture-engine-cas.ts";
import { loadEffectiveConfigField } from "./effective-config.ts";
import { applyLiveConfigPatches } from "./live-config.ts";
import {
  getCaptureCasReadCounters,
  isCapturePayloadUnavailable,
  resolveCapturePayload,
} from "./payload-reader.ts";

export const CAPTURE_ENGINE_CAS_VERIFY_DEFAULT_HOURS = 24;
export const CAPTURE_ENGINE_CAS_VERIFY_DEFAULT_BATCH = 100;
/** Failed rows the report names, at most. */
export const CAPTURE_ENGINE_CAS_VERIFY_SAMPLE_LIMIT = 20;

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

/** Read the row through the payload seam the readers use, and whether it served the inline value without
 *  falling back. Only rows whose frame proved out get here. */
async function serveThroughSeam(
  app: Ctx,
  row: { id: number; ref: CapturePayloadRef; hasInline: boolean; inline: unknown },
): Promise<{ problem: "serve_fell_back" | "serve_mismatch" | null; detail: string | null }> {
  const before = getCaptureCasReadCounters().serveFellBackHotZstd;
  let served: unknown;
  try {
    served = await resolveCapturePayload(app, {
      envelope: "observation",
      envelopeId: row.id,
      inline: row.hasInline ? row.inline : null,
      ref: row.ref,
    });
  } catch (error) {
    if (isCapturePayloadUnavailable(error)) return { problem: "serve_fell_back", detail: error.message };
    throw error;
  }
  if (getCaptureCasReadCounters().serveFellBackHotZstd !== before) {
    return { problem: "serve_fell_back", detail: "the seam fell back to the inline body" };
  }
  if (row.hasInline && JSON.stringify(served) !== JSON.stringify(row.inline)) {
    return { problem: "serve_mismatch", detail: "the seam served another value than the inline body" };
  }
  return { problem: null, detail: null };
}

export async function runCaptureEngineCasVerify(
  app: Ctx,
  options: CaptureEngineCasVerifyOptions,
): Promise<CaptureEngineCasVerifyResult> {
  const kinds = [...CAPTURE_ENGINE_CAS_KINDS];
  const batch = options.batch ?? CAPTURE_ENGINE_CAS_VERIFY_DEFAULT_BATCH;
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
        } else if (seam.problem === "serve_mismatch") {
          verdict = "hot_zstd_mismatch";
          if (samples.length < CAPTURE_ENGINE_CAS_VERIFY_SAMPLE_LIMIT) {
            samples.push({ ...base, problem: "serve_mismatch", detail: seam.detail });
          }
        }
      } else if (
        (verdict === "hot_zstd_mismatch" || verdict === "hot_zstd_corrupt" || verdict === "hot_zstd_missing")
        && samples.length < CAPTURE_ENGINE_CAS_VERIFY_SAMPLE_LIMIT
      ) {
        samples.push({ ...base, problem: verdict, detail: row.detail });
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
  const modeBefore = await loadEffectiveConfigField(app.db, app.config, "captureEngineCasMode").catch(() => null);
  let autoDisabled = false;
  if (failed && options.autoDisable === true && modeBefore !== "off") {
    await applyLiveConfigPatches(app, {
      patches: [{ key: "captureEngineCasMode", value: "off" }],
      note: `capture:verify-engine-cas --auto-disable: ${overall.hotZstdMismatch} mismatch, `
        + `${overall.hotZstdCorrupt} corrupt, ${overall.hotZstdMissing} missing, `
        + `${overall.serveFellBackHotZstd} seam fallback(s) in ${options.from.toISOString()} .. `
        + `${options.to.toISOString()}`,
      actor: { userId: null, audit: { source: "cli", actorUserId: null } },
    });
    autoDisabled = true;
    app.logger.error({ overall, samples: samples.slice(0, 5) },
      "capture:verify-engine-cas failed: captureEngineCasMode set to off");
  }

  return {
    window: { from: options.from.toISOString(), to: options.to.toISOString() },
    pageId: options.pageId ?? null,
    kinds,
    verdict: failed ? "failed" : "ok",
    overall,
    perPage,
    perKind,
    samples,
    modeBefore: modeBefore ?? null,
    autoDisabled,
  };
}
