// Disk plan phase 3 — the database half of `capture:verify-engine-cas`, the nightly proof of the Sync
// Engine's compressed catalog copies (apps/runtime/src/services/capture-engine-cas-verify.ts).
//
// The rows with no reference are only counted (`countCaptureEngineCasInlineOnly`, one aggregate: their
// bodies are never fetched). The rows WITH one are walked one kind at a time — the `(kind, received_at)`
// index hands them over in order — one keyset page at a time, each with a verdict reached HERE, inside
// packages/db: the raw `capture_json_zstd_bodies.body` frame is read with no
// jsonb fallback, proved against its object (codec version, exact length, sha256) and, for a row that keeps
// its inline body too, compared with it twice — the canonical bytes of the inline body octet for octet, and
// `JSON.stringify` of the frame as readers get it (`readCaptureJsonZstd`) against `JSON.stringify` of the
// inline body. A jsonb body readers would be served instead (capture-payloads.ts envelopeBodyRead serves jsonb
// first) must be the frame's very bytes, or — with no frame — prove out against the object itself. The frame
// never leaves this module; what crosses the barrel is the verdict, the reference, the object's identity (never
// its bytes) and the envelope's own inline body (so the runtime can read the same row through the payload seam
// and prove what it serves).
//
// Read-only. Nothing here writes.

import { createHash } from "node:crypto";

import { sql } from "drizzle-orm";

import {
  CAPTURE_JSON_CODEC_VERSION,
  CapturePayloadCodecError,
  canonicalizeCaptureJson,
  digestCapturePayload,
} from "../capture-payload-codec.ts";
import {
  CaptureJsonZstdCorruptError,
  parseCaptureJsonZstdCanonical,
  unpackCaptureJsonZstd,
} from "../capture-payload-zstd.ts";
import type { Database } from "../client.ts";
import { type CapturePayloadRef, capturePayloadRefFromColumns } from "./capture-payloads.ts";

/** What one engine observation's catalog copy proved to be. */
export type CaptureEngineCasRowVerdict =
  /** The reference resolves to a jsonb (`hot`) body with no zstd frame (dedup onto an existing hot object). */
  | "hot_json"
  /** Both copies: the frame proved against its object AND equal to the inline body, both ways. */
  | "hot_zstd_matched"
  /** Both copies: the catalog body disagrees with the inline body. */
  | "hot_zstd_mismatch"
  /** The catalog body — its frame, or a jsonb body with no frame — does not prove out against its object (or
   *  the object is not canonical JSON). */
  | "hot_zstd_corrupt"
  /** The reference resolves to no body: the object or its body row is gone. */
  | "hot_zstd_missing"
  /** No inline body (pointer-only): the frame proved against its object and parses, and a jsonb body beside it
   *  (which readers are served first) holds the very same bytes. */
  | "pointer_only_proved";

export interface CaptureEngineCasVerifiedRow {
  id: number;
  receivedAt: Date;
  pageId: number | null;
  kind: string;
  verdict: CaptureEngineCasRowVerdict;
  ref: CapturePayloadRef | null;
  /** The row has an inline body (SQL non-NULL; a stored JSON `null` counts as a body). */
  hasInline: boolean;
  /** The envelope's own inline body (null without one): never a catalog body. */
  inline: unknown;
  /** Why a row is not matched, for the report's samples. */
  detail: string | null;
  /** The object's identity (never its bytes): what a body the seam serves for this reference must prove to.
   *  Null when the reference resolves to no object. */
  object: CaptureEngineCasObjectIdentity | null;
}

/** An object's identity as the catalog records it: what any of its bodies must prove to. */
export interface CaptureEngineCasObjectIdentity {
  codecVersion: number;
  logicalBytes: number;
  contentSha256: Buffer;
}

/** The keyset position: `received_at` as Postgres prints it, microseconds kept (a JS Date would drop them
 *  and the last row of a page would come back on the next). */
export interface CaptureEngineCasVerifyCursor {
  receivedAt: string;
  id: number;
}

/** The engine's pull observations of `kinds` received in `[from, to)`, of one page or all. */
export interface CaptureEngineCasScope {
  kinds: readonly string[];
  from: Date;
  to: Date;
  pageId?: number | null;
}

export interface CaptureEngineCasVerifyPageInput {
  /** One kind per walk: the `(kind, received_at)` index then gives the rows in keyset order. */
  kind: string;
  from: Date;
  to: Date;
  pageId?: number | null;
  after: CaptureEngineCasVerifyCursor | null;
  limit: number;
}

export interface CaptureEngineCasInlineOnlyCount {
  pageId: number | null;
  kind: string;
  rows: number;
}

export interface CaptureEngineCasVerifyPage {
  rows: CaptureEngineCasVerifiedRow[];
  /** Where the next page starts; null — the window is done. */
  next: CaptureEngineCasVerifyCursor | null;
}

/** Durable writer & cross-process read fallback counts from `ops_metric_samples` over the window. */
export interface CaptureEngineCasOpsMetricsSummary {
  writer: {
    storedZstd: number;
    dedupedHot: number;
    refusedInline: number;
    refusedBy: Record<string, number>;
    failedInline: number;
    refVanished: number;
    pointerOnly: number;
  };
  processFallbacksTotal: number;
  processFallbacksByRole: Record<string, number>;
  /** Catalog reads that failed with no `hot_zstd` body involved, by role (`counter_capture_read_catalog_failed`):
   *  diagnostic only — never a failure of the run. */
  processCatalogFailuresByRole: Record<string, number>;
}

type VerifyRow = {
  id: string;
  received_at: Date | string;
  received_at_text: string;
  page_id: string | null;
  kind: string;
  inline_null: boolean;
  payload: unknown;
  bucket: string | null;
  object_id: string | null;
  has_object: boolean;
  representation: string | null;
  codec_version: number | string | null;
  logical_bytes: string | null;
  content_sha256: Buffer | null;
  has_json: boolean;
  json_body: unknown;
  zstd_body: Buffer | null;
};

/** A fingerprint for the report, never the bytes (the #215 rule). */
function fingerprint(bytes: Buffer): string {
  return `${bytes.length} bytes, sha256 ${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}`;
}

/** Canonical bytes of a JSON body, or null when the codec refuses it. */
function canonicalOrNull(json: unknown): Buffer | null {
  try {
    return canonicalizeCaptureJson(json);
  } catch (error) {
    if (error instanceof CapturePayloadCodecError) return null;
    throw error;
  }
}

/** The bytes prove out against the object: the codec this build writes, the exact length and the object's own
 *  digest. */
function provesObject(canonical: Buffer, expected: CaptureEngineCasObjectIdentity): boolean {
  if (expected.codecVersion !== CAPTURE_JSON_CODEC_VERSION) return false;
  if (!Number.isSafeInteger(expected.logicalBytes) || canonical.length !== expected.logicalBytes) return false;
  try {
    return digestCapturePayload({
      representation: "canonical_json",
      codecVersion: expected.codecVersion,
      canonicalBytes: canonical,
    }).equals(expected.contentSha256);
  } catch (error) {
    if (error instanceof CapturePayloadCodecError) return false;
    throw error;
  }
}

/** A JSON body proves out against its object (the codec this build writes, the exact length, the object's own
 *  digest): the one rule of the repository's verdicts and of the seam's read. */
export function captureJsonProvesObject(json: unknown, object: CaptureEngineCasObjectIdentity): boolean {
  const canonical = canonicalOrNull(json);
  return canonical !== null && provesObject(canonical, object);
}

function objectIdentityOf(row: VerifyRow): CaptureEngineCasObjectIdentity {
  return {
    codecVersion: Number(row.codec_version),
    logicalBytes: Number(row.logical_bytes),
    contentSha256: row.content_sha256 ?? Buffer.alloc(0),
  };
}

async function verdictOf(row: VerifyRow): Promise<{ verdict: CaptureEngineCasRowVerdict; detail: string | null }> {
  if (!row.has_object) {
    return { verdict: "hot_zstd_missing", detail: "object_missing" };
  }
  if (row.representation !== "canonical_json") {
    return { verdict: "hot_zstd_corrupt", detail: `representation ${row.representation ?? "null"}` };
  }
  const expected = objectIdentityOf(row);
  // If a zstd frame is physically present, ALWAYS prove it — even when a native writer later materialized a
  // `capture_json_hot_bodies` row beside it, so jsonb can never mask a corrupted zstd frame.
  if (row.zstd_body !== null) {
    let canonical: Buffer;
    let served: unknown;
    try {
      canonical = await unpackCaptureJsonZstd(row.zstd_body, expected);
      served = parseCaptureJsonZstdCanonical(canonical);
    } catch (error) {
      if (error instanceof CaptureJsonZstdCorruptError) {
        return { verdict: "hot_zstd_corrupt", detail: error.message };
      }
      throw error;
    }
    // Readers are served the jsonb body when one exists (capture-payloads.ts envelopeBodyRead): beside a proved
    // frame it must hold the very same bytes — for a pointer-only row too, where nothing else would notice.
    if (row.has_json) {
      const jsonbCanonical = canonicalOrNull(row.json_body);
      if (jsonbCanonical === null) return { verdict: "hot_zstd_mismatch", detail: "hot_json_uncanonicalizable" };
      if (Buffer.compare(jsonbCanonical, canonical) !== 0) {
        return {
          verdict: "hot_zstd_mismatch",
          detail: `materialized hot jsonb differs from the proved frame (jsonb ${fingerprint(jsonbCanonical)}, `
            + `frame ${fingerprint(canonical)})`,
        };
      }
    }
    if (row.inline_null) {
      return { verdict: "pointer_only_proved", detail: null };
    }
    const inlineCanonical = canonicalOrNull(row.payload);
    if (inlineCanonical === null) {
      return { verdict: "hot_zstd_mismatch", detail: "inline_uncanonicalizable" };
    }
    if (Buffer.compare(canonical, inlineCanonical) !== 0) {
      return {
        verdict: "hot_zstd_mismatch",
        detail: `canonical bytes differ (frame ${fingerprint(canonical)}, inline ${fingerprint(inlineCanonical)})`,
      };
    }
    if (JSON.stringify(served) !== JSON.stringify(row.payload)) {
      return { verdict: "hot_zstd_mismatch", detail: "JSON.stringify of the read differs from the inline body" };
    }
    // A jsonb body beside the frame equals the frame (above), so it equals the inline body too.
    return { verdict: "hot_zstd_matched", detail: null };
  }
  // A jsonb (`hot`) body with no zstd frame: parity against inline first, then the body against its object.
  if (row.has_json) {
    const jsonbCanonical = canonicalOrNull(row.json_body);
    if (jsonbCanonical === null) return { verdict: "hot_zstd_mismatch", detail: "hot_json_uncanonicalizable" };
    if (!row.inline_null) {
      const inlineCanonical = canonicalOrNull(row.payload);
      if (inlineCanonical === null) return { verdict: "hot_zstd_mismatch", detail: "inline_uncanonicalizable" };
      if (Buffer.compare(jsonbCanonical, inlineCanonical) !== 0) {
        return {
          verdict: "hot_zstd_mismatch",
          detail: `hot jsonb differs from inline (jsonb ${fingerprint(jsonbCanonical)}, inline ${fingerprint(inlineCanonical)})`,
        };
      }
    }
    // A dedup onto an existing jsonb object (capture-payloads.ts bodyMatches) matched these canonical bytes to the
    // object's digest by construction: a body that no longer proves out is corrupt, like a frame that does not.
    if (!provesObject(jsonbCanonical, expected)) {
      return {
        verdict: "hot_zstd_corrupt",
        detail: `hot jsonb does not prove out against its object (jsonb ${fingerprint(jsonbCanonical)})`,
      };
    }
    return { verdict: "hot_json", detail: null };
  }
  return { verdict: "hot_zstd_missing", detail: "body_missing" };
}

/** The engine's rows of the scope: the Sync Engine's pull captures (`fansly-sync:*`). */
function scopeSql(input: { from: Date; to: Date; pageId?: number | null | undefined }) {
  return sql`o.source = 'pull'
       and o.platform = 'fansly'
       and o.producer like 'fansly-sync:%'
       and o.received_at >= ${input.from.toISOString()}::timestamptz
       and o.received_at < ${input.to.toISOString()}::timestamptz
       and ${input.pageId == null ? sql`true` : sql`o.account_id = ${input.pageId}`}`;
}

/** The scope's rows with NO reference, by page and kind: counted, their bodies never read. */
export async function countCaptureEngineCasInlineOnly(
  db: Database,
  input: CaptureEngineCasScope,
): Promise<CaptureEngineCasInlineOnlyCount[]> {
  if (input.kinds.length === 0) return [];
  const result = await db.execute<{ page_id: string | null; kind: string; rows: string }>(sql`
    select o.account_id::text as page_id, o.kind, count(*)::text as rows
      from observations o
     where ${scopeSql(input)}
       and o.kind = any(${sql.param([...input.kinds])}::text[])
       and o.payload_object_id is null
     group by o.account_id, o.kind
     order by o.account_id, o.kind
  `);
  return result.rows.map((row) => ({
    pageId: row.page_id === null ? null : Number(row.page_id),
    kind: row.kind,
    rows: Number(row.rows),
  }));
}

/**
 * One keyset page of the scope's rows of ONE kind that carry a reference, oldest first, each with its
 * verdict. `limit` rows at most; `WITH picked` cuts the window BEFORE joining catalog partitions, and
 * `o.received_at >= after` lets Postgres prune past monthly partitions at planning time.
 */
export async function verifyCaptureEngineCasPage(
  db: Database,
  input: CaptureEngineCasVerifyPageInput,
): Promise<CaptureEngineCasVerifyPage> {
  if (input.limit < 1) return { rows: [], next: null };
  const after = input.after === null
    ? sql`true`
    : sql`o.received_at >= ${input.after.receivedAt}::timestamptz
        and (o.received_at, o.id) > (${input.after.receivedAt}::timestamptz, ${input.after.id})`;
  const result = await db.execute<VerifyRow>(sql`
    with picked as (
      select o.id, o.received_at, o.received_at::text as received_at_text,
             o.account_id, o.kind, (o.payload is null) as inline_null, o.payload,
             o.payload_bucket_month, o.payload_object_id
        from observations o
       where ${scopeSql(input)}
         and o.kind = ${input.kind}
         and o.payload_object_id is not null
         and ${after}
       order by o.received_at, o.id
       limit ${input.limit}
    )
    select p.id::text as id, p.received_at, p.received_at_text,
           p.account_id::text as page_id, p.kind,
           p.inline_null, p.payload,
           to_char(p.payload_bucket_month, 'YYYY-MM-DD') as bucket,
           p.payload_object_id::text as object_id,
           (cpo.object_id is not null) as has_object,
           cpo.representation, cpo.codec_version, cpo.logical_bytes::text as logical_bytes, cpo.content_sha256,
           (jb.object_id is not null) as has_json,
           jb.body as json_body,
           zb.body as zstd_body
      from picked p
      left join capture_payload_objects cpo
        on cpo.bucket_month = p.payload_bucket_month and cpo.object_id = p.payload_object_id
      left join capture_json_hot_bodies jb
        on jb.bucket_month = p.payload_bucket_month and jb.object_id = p.payload_object_id
      left join capture_json_zstd_bodies zb
        on zb.bucket_month = p.payload_bucket_month and zb.object_id = p.payload_object_id
     order by p.received_at, p.id
  `);
  const rows: CaptureEngineCasVerifiedRow[] = [];
  let next: CaptureEngineCasVerifyCursor | null = null;
  for (const row of result.rows) {
    next = { receivedAt: row.received_at_text, id: Number(row.id) };
    const { verdict, detail } = await verdictOf(row);
    rows.push({
      id: Number(row.id),
      receivedAt: new Date(row.received_at),
      pageId: row.page_id === null ? null : Number(row.page_id),
      kind: row.kind,
      verdict,
      ref: capturePayloadRefFromColumns(row.bucket, row.object_id),
      hasInline: !row.inline_null,
      inline: row.inline_null ? null : row.payload,
      detail,
      object: row.has_object ? objectIdentityOf(row) : null,
    });
  }
  return { rows, next: rows.length < input.limit ? null : next };
}

function parseMetricLabels(metric: string): Record<string, string> {
  const start = metric.indexOf("{");
  const end = metric.endsWith("}") ? metric.length - 1 : -1;
  if (start < 0 || end <= start) return {};
  const labels: Record<string, string> = {};
  for (const pair of metric.slice(start + 1, end).split(",")) {
    const eq = pair.indexOf("=");
    if (eq > 0) labels[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return labels;
}

/**
 * Sums durable writer counters (`counter_sync_capture_engine_cas*`), cross-process `hot_zstd` read fallback
 * counters (`counter_capture_read_hot_zstd_fallback*`) and the diagnostic catalog read failures with no
 * `hot_zstd` body involved (`counter_capture_read_catalog_failed*`) from `ops_metric_samples` over `[from, to)`.
 */
export async function sumCaptureEngineCasOpsMetrics(
  db: Database,
  input: { from: Date; to: Date },
): Promise<CaptureEngineCasOpsMetricsSummary> {
  const result = await db.execute<{ metric: string; total: string }>(sql`
    select metric, coalesce(sum(value_ms), 0)::text as total
      from ops_metric_samples
     where sampled_at >= ${input.from.toISOString()}::timestamptz
       and sampled_at < ${input.to.toISOString()}::timestamptz
       and (
         metric like 'counter\\_sync\\_capture\\_engine\\_cas%'
         or metric like 'counter\\_capture\\_read\\_hot\\_zstd\\_fallback%'
         or metric like 'counter\\_capture\\_read\\_catalog\\_failed%'
       )
     group by metric
  `);
  const summary: CaptureEngineCasOpsMetricsSummary = {
    writer: {
      storedZstd: 0,
      dedupedHot: 0,
      refusedInline: 0,
      refusedBy: {},
      failedInline: 0,
      refVanished: 0,
      pointerOnly: 0,
    },
    processFallbacksTotal: 0,
    processFallbacksByRole: {},
    processCatalogFailuresByRole: {},
  };
  for (const row of result.rows) {
    const total = Number(row.total);
    if (!Number.isFinite(total) || total <= 0) continue;
    const labels = parseMetricLabels(row.metric);
    if (row.metric.startsWith("counter_capture_read_hot_zstd_fallback")) {
      const role = labels.role ?? "unknown";
      summary.processFallbacksTotal += total;
      summary.processFallbacksByRole[role] = (summary.processFallbacksByRole[role] ?? 0) + total;
      continue;
    }
    if (row.metric.startsWith("counter_capture_read_catalog_failed")) {
      // Diagnostic only: never added to the fallbacks, never a failure.
      const role = labels.role ?? "unknown";
      summary.processCatalogFailuresByRole[role] = (summary.processCatalogFailuresByRole[role] ?? 0) + total;
      continue;
    }
    switch (labels.outcome) {
      case "stored_zstd":
        summary.writer.storedZstd += total;
        break;
      case "deduped_hot":
        summary.writer.dedupedHot += total;
        break;
      case "refused": {
        summary.writer.refusedInline += total;
        const reason = labels.reason ?? "unknown";
        summary.writer.refusedBy[reason] = (summary.writer.refusedBy[reason] ?? 0) + total;
        break;
      }
      case "failed":
        summary.writer.failedInline += total;
        break;
      case "ref_vanished":
        summary.writer.refVanished += total;
        break;
      case "pointer_only":
        summary.writer.pointerOnly += total;
        break;
      default:
        break;
    }
  }
  return summary;
}
