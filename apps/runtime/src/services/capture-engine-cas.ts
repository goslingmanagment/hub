// Disk plan phase 3 — the Sync Engine's `hot_zstd` catalog writer.
//
// WHAT IT DOES. A successful pull capture of one of the allowlisted kinds below, on a page the live
// settings name (`captureEngineCasMode` + `captureEngineCasPages`, packages/shared capture-engine-cas.ts),
// also stores its journal body in the content-addressed catalog as ONE zstd frame (`hot_zstd`, 0458), and
// the observation carries the reference: `dual` keeps the inline body beside it, `pointer_only` leaves the
// inline column SQL NULL. `off` (the default) does nothing at all.
//
// WHERE IT RUNS, and why there. `prepareCaptureEngineCas` is called by the engine's capture
// (sync/engine/commit.ts) BEFORE its transaction and outside the page's lock: the canonical bytes, the zstd
// frame (proved by a round trip) and the catalog upsert cost CPU and a transaction of their own, and none of
// it may hold `lockOwnedPage`. Its result is a plain column value for the insert inside the capture
// transaction, where `insertObservation` proves the object alive under `FOR KEY SHARE` before it stamps the
// reference (an erasure in the gap drops the reference and writes the inline body). Everything here NEVER
// THROWS: any refusal or failure returns null, and the capture writes its inline body exactly as before
// (capture-first, DP 7). The worst case is both copies, never none. An object written for a capture whose
// transaction then rolls back is an orphan the next identical capture dedups onto (capture-cas-dual-write.ts).
//
// WHAT IT NEVER WRITES: a jsonb (`hot`) catalog copy. The engine's rows keep their inline body in `dual`, so
// a jsonb catalog body would be a second jsonb copy of the same bytes — the opposite of what the disk plan is
// for. So the catalog write asks for `hot_zstd` OR NOTHING (`onZstdRefusal: "refuse"`): a body the codec
// refuses (under 4 KiB, over 8 MiB, not 15 % smaller, U+0000 or an unpaired surrogate) stays inline only,
// reference null, and is counted as `engineCasRefusedInline`. U+0000 and unpaired surrogates are checked
// FIRST, before any catalog statement, so such text never reaches a `::jsonb` cast anywhere on this path.
// A body that packs and matches an existing jsonb object in the same scope and month is referenced as it is
// (no body written; `engineCasDedupedHot`).
//
// `observations.payload_hash` is untouched: the capture hashes the object it journals, whichever way its
// bytes are stored.
//
// THE KINDS. An exact list, no `account_*` mask: each kind here is read only through the payload seam
// (services/payload-reader.ts), never by SQL digging into `observations.payload` or `capture_json_hot_bodies`.
// tests/capture-engine-cas.test.ts holds the excluded kinds out and walks the direct-SQL readers.

import {
  CaptureJsonZstdRefusedError,
  CapturePayloadCodecError,
  type CapturePayloadRef,
  type Database,
  putPayloadObject,
} from "@agency_hub_core/db";
import {
  type CaptureEngineCasMode,
  type CaptureEngineCasPageScope,
  captureEngineCasPageInScope,
  captureEngineCasPageScopeOf,
  isCaptureEngineCasMode,
} from "@agency_hub_core/shared";

import type { Metrics, SettingsSource } from "../sync/engine/ports.ts";

/** The Sync Engine pull kinds whose capture may go to the compressed catalog. Exact names. */
export const CAPTURE_ENGINE_CAS_KINDS = [
  "earnings_transactions",
  "dm_conversations",
  "creator_stats_media_top",
  "creator_stats_media",
  "followers",
  "notifications",
  "vault_media",
  "creator_stats_summary",
  "media_offer_stats",
  "posts",
  "creator_stats_series",
  "subscribers",
  "account_me",
  "account_lookup",
  "account_lists",
  "account_walls",
  "account_media_batch",
  "account_media_bundle_batch",
  "account_stats",
  "account_tip_goals",
] as const;
export type CaptureEngineCasKind = (typeof CAPTURE_ENGINE_CAS_KINDS)[number];

/**
 * Kinds that must never join the list, each with the reader that forbids it. A `*` suffix is a prefix
 * (`purchase_history*`). The engine also journals `<kind>:failed`, `<kind>:unconfirmed` and the held
 * answers (`<kind>:late`, `<kind>:foreign_session`): none of them is a kind of the list, by name.
 */
export const CAPTURE_ENGINE_CAS_EXCLUDED_KINDS: Readonly<Record<string, string>> = {
  account_lookup_public: "packages/db/src/repositories/fansly-public-lookup.ts reads o.payload directly",
  fan_earnings_stats: "0191's earnings audit reads capture_json_hot_bodies by SQL",
  fan_earnings_monthly: "0191's earnings audit reads capture_json_hot_bodies by SQL",
  dm_messages: "the DM archive and its shadow readers; not in the phase 3 plan",
  "purchase_history*": "the purchase-history readers; not in the phase 3 plan",
  posts_scheduled: "not in the phase 3 plan",
};

const KINDS: ReadonlySet<string> = new Set(CAPTURE_ENGINE_CAS_KINDS);

export function isCaptureEngineCasKind(kind: string): kind is CaptureEngineCasKind {
  return KINDS.has(kind);
}

// ── counters ──────────────────────────────────────────────────────────────────

/** Why a capture the writer looked at stayed inline only (no catalog statement was made). */
export type CaptureEngineCasRefusal =
  | "postgres_unstorable"
  | "uncanonicalizable"
  | "too_small"
  | "too_large"
  | "low_savings"
  | "round_trip_mismatch";

export interface CaptureEngineCasCounters {
  /** Captures the writer looked at: mode on, page in scope, kind in the list. */
  engineCasAttempted: number;
  /** Got a `hot_zstd` reference: a new frame, or the same content's frame already stored. */
  engineCasStoredZstd: number;
  /** The packed body matched an existing jsonb (`hot`) object: referenced, no body written. */
  engineCasDedupedHot: number;
  /** Refused before any catalog statement (see `engineCasRefusedBy`): inline only. */
  engineCasRefusedInline: number;
  /** The catalog write failed (a jsonb rejection, a missing partition, a dead connection): inline only. */
  engineCasFailedInline: number;
  /** Observation rows committed WITHOUT their inline body (`pointer_only`). */
  engineCasPointerOnly: number;
  /** References dropped at the insert because an erasure took the object in the gap: inline written. */
  engineCasRefVanished: number;
  engineCasRefusedBy: Record<CaptureEngineCasRefusal, number>;
}

function emptyRefusals(): Record<CaptureEngineCasRefusal, number> {
  return {
    postgres_unstorable: 0,
    uncanonicalizable: 0,
    too_small: 0,
    too_large: 0,
    low_savings: 0,
    round_trip_mismatch: 0,
  };
}

const counters: CaptureEngineCasCounters = {
  engineCasAttempted: 0,
  engineCasStoredZstd: 0,
  engineCasDedupedHot: 0,
  engineCasRefusedInline: 0,
  engineCasFailedInline: 0,
  engineCasPointerOnly: 0,
  engineCasRefVanished: 0,
  engineCasRefusedBy: emptyRefusals(),
};

export function getCaptureEngineCasCounters(): CaptureEngineCasCounters {
  return { ...counters, engineCasRefusedBy: { ...counters.engineCasRefusedBy } };
}

/** The engine's durable counter (ops_metric_samples, sync/engine/counters.ts): `outcome` and `reason` only,
 *  both closed vocabularies. */
const METRIC = "sync_capture_engine_cas";

// ── the live settings, cached ────────────────────────────────────────────────

/** How long one reading of the two settings serves every capture of the process: a flip applies at most
 *  this late, and `off` costs one small read per this interval, never one per capture. */
export const CAPTURE_ENGINE_CAS_SETTINGS_REFRESH_MS = 30_000;

interface SettingsSnapshot {
  mode: CaptureEngineCasMode;
  scope: CaptureEngineCasPageScope;
  loadedAt: number;
  epoch: number;
}

const NO_PAGE: CaptureEngineCasPageScope = { all: false, pageIds: new Set() };
const snapshots = new WeakMap<SettingsSource, Promise<SettingsSnapshot>>();
let snapshotEpoch = 0;

async function loadSnapshot(
  settings: SettingsSource,
  now: number,
  logger?: { warn(obj: object, msg?: string): void },
): Promise<SettingsSnapshot> {
  // Capture the test-reset epoch BEFORE awaiting so a reset mid-flight invalidates this reading.
  const epoch = snapshotEpoch;
  try {
    // One `settings.read()` reads every `config_settings` row in a SINGLE MVCC snapshot, so an atomic
    // PATCH flipping `(pointer_only, "7") -> (dual, "*")` can never mix old `mode` with new `pages`.
    const effective = await settings.read();
    const mode = effective.captureEngineCasMode;
    if (!isCaptureEngineCasMode(mode) || mode === "off") {
      return { mode: "off", scope: NO_PAGE, loadedAt: now, epoch };
    }
    return {
      mode,
      scope: captureEngineCasPageScopeOf(effective.captureEngineCasPages),
      loadedAt: now,
      epoch,
    };
  } catch (error) {
    // A setting that cannot be read is off until the next reading: the capture never waits on it.
    logger?.warn(
      { err: error instanceof Error ? error.name : String(error) },
      "Sync Engine capture: could not read captureEngineCas settings; defaulting to off for this interval",
    );
    return { mode: "off", scope: NO_PAGE, loadedAt: now, epoch };
  }
}

/** The mode for one page's capture now: `off` unless the mode is on AND the page is in scope. */
export async function captureEngineCasModeFor(
  settings: SettingsSource | undefined,
  pageId: number,
  now: number = Date.now(),
  logger?: { warn(obj: object, msg?: string): void },
): Promise<CaptureEngineCasMode> {
  if (settings === undefined) return "off";
  // One reading in flight per settings source: the page actors of a process share it.
  let pending = snapshots.get(settings);
  if (pending === undefined) {
    pending = loadSnapshot(settings, now, logger);
    snapshots.set(settings, pending);
  }
  let snapshot = await pending;
  // A wall clock stepped far back reads afresh too (a reading a moment "ahead" of a concurrent caller's
  // `now` does not count).
  const age = now - snapshot.loadedAt;
  const stale = snapshot.epoch !== snapshotEpoch
    || age >= CAPTURE_ENGINE_CAS_SETTINGS_REFRESH_MS
    || age <= -CAPTURE_ENGINE_CAS_SETTINGS_REFRESH_MS;
  if (stale) {
    const current = snapshots.get(settings);
    if (current === pending) {
      pending = loadSnapshot(settings, now, logger);
      snapshots.set(settings, pending);
    } else if (current !== undefined) {
      pending = current;
    }
    snapshot = await pending;
  }
  return snapshot.mode !== "off" && captureEngineCasPageInScope(snapshot.scope, pageId) ? snapshot.mode : "off";
}

/** Test seam: zero the counters and make every cached settings reading stale. */
export function resetCaptureEngineCasForTests(): void {
  counters.engineCasAttempted = 0;
  counters.engineCasStoredZstd = 0;
  counters.engineCasDedupedHot = 0;
  counters.engineCasRefusedInline = 0;
  counters.engineCasFailedInline = 0;
  counters.engineCasPointerOnly = 0;
  counters.engineCasRefVanished = 0;
  counters.engineCasRefusedBy = emptyRefusals();
  snapshotEpoch += 1;
}

// ── the write ────────────────────────────────────────────────────────────────

/** What the capture's insert carries: the reference, and whether the inline body is left out. */
export interface CaptureEngineCasWrite {
  ref: CapturePayloadRef;
  /** `pointer_only`: the insert is asked to leave the inline column NULL (it still writes the body when
   *  the object turns out to be gone under its lock). */
  omitInlinePayload: boolean;
}

export interface PrepareCaptureEngineCasInput {
  pageId: number;
  /** The observation's kind: exactly the wire spec's kind for a successful capture. */
  kind: string;
  /** The journal body, exactly the value the observation stores inline. */
  payload: unknown;
}

export interface PrepareCaptureEngineCasDeps {
  settings?: SettingsSource | undefined;
  logger?: { warn(obj: object, msg?: string): void };
  metrics?: Metrics;
  /** Test seam: the catalog writer (default `putPayloadObject`). */
  put?: typeof putPayloadObject;
}

function refuse(reason: CaptureEngineCasRefusal, metrics: Metrics | undefined): null {
  counters.engineCasRefusedInline += 1;
  counters.engineCasRefusedBy[reason] += 1;
  metrics?.increment(METRIC, { outcome: "refused", reason });
  return null;
}

function isNamed(error: unknown, name: string): boolean {
  return error instanceof Error && error.name === name;
}

/**
 * The catalog half of one capture, BEFORE its transaction. Null — write the inline body only, as before:
 * a kind outside the list, the mode off for this page, a refusal or a failure. Never throws.
 */
export async function prepareCaptureEngineCas(
  db: Database,
  input: PrepareCaptureEngineCasInput,
  deps: PrepareCaptureEngineCasDeps = {},
): Promise<CaptureEngineCasWrite | null> {
  // A kind outside the list costs one set lookup: no settings read, no allocation.
  if (!isCaptureEngineCasKind(input.kind)) return null;
  const mode = await captureEngineCasModeFor(deps.settings, input.pageId, Date.now(), deps.logger);
  if (mode === "off") return null;

  counters.engineCasAttempted += 1;

  try {
    // `putPayloadObject` with `onZstdRefusal: "refuse"` runs `packCaptureJsonZstd` BEFORE opening any
    // transaction or running any SQL: size bounds (<4 KiB / >8 MiB), U+0000 / lone surrogates, savings
    // (<15 %), and round-trip verification all refuse with `CaptureJsonZstdRefusedError` before DB I/O.
    const stored = await (deps.put ?? putPayloadObject)(db, {
      representation: "canonical_json",
      json: input.payload,
      storageTier: "hot_zstd",
      onZstdRefusal: "refuse",
      // The month bucket of the object (§7 step 1); the observation keeps its own received_at.
      captureInstant: new Date(),
      lane: "platform_capture",
      platformAccountId: input.pageId,
    });
    if (stored.storageTier === "hot_zstd") {
      counters.engineCasStoredZstd += 1;
      deps.metrics?.increment(METRIC, { outcome: "stored_zstd" });
    } else {
      counters.engineCasDedupedHot += 1;
      deps.metrics?.increment(METRIC, { outcome: "deduped_hot" });
    }
    return {
      ref: { bucketMonth: stored.bucketMonth, objectId: stored.objectId },
      omitInlinePayload: mode === "pointer_only",
    };
  } catch (error) {
    if (error instanceof CaptureJsonZstdRefusedError || isNamed(error, "CaptureJsonZstdRefusedError")) {
      return refuse((error as CaptureJsonZstdRefusedError).reason, deps.metrics);
    }
    if (error instanceof CapturePayloadCodecError || isNamed(error, "CapturePayloadCodecError")) {
      return refuse("uncanonicalizable", deps.metrics);
    }
    // Capture-first: the inline write has not happened yet and happens exactly as without this writer.
    counters.engineCasFailedInline += 1;
    deps.metrics?.increment(METRIC, { outcome: "failed" });
    deps.logger?.warn({
      pageId: input.pageId,
      kind: input.kind,
      err: error instanceof Error ? error.name : String(error),
    }, "Sync Engine capture: the compressed catalog copy failed; the body is journaled inline");
    return null;
  }
}

/** After the capture transaction committed: what its insert did with the reference. */
export function noteCaptureEngineCasCommitted(
  write: CaptureEngineCasWrite,
  insert: { inserted: boolean; payloadRefVanished: boolean },
  metrics?: Metrics,
): void {
  if (insert.payloadRefVanished) {
    counters.engineCasRefVanished += 1;
    metrics?.increment(METRIC, { outcome: "ref_vanished" });
    return;
  }
  if (insert.inserted && write.omitInlinePayload) {
    counters.engineCasPointerOnly += 1;
    metrics?.increment(METRIC, { outcome: "pointer_only" });
  }
}
