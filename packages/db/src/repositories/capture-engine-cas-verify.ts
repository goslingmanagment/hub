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
// inline body. The frame never leaves this module; what crosses the barrel is the verdict, the reference and
// the envelope's own inline body (so the runtime can read the same row through the payload seam).
//
// Read-only. Nothing here writes.

import { createHash } from "node:crypto";

import { sql } from "drizzle-orm";

import { CapturePayloadCodecError, canonicalizeCaptureJson } from "../capture-payload-codec.ts";
import {
  CaptureJsonZstdCorruptError,
  readCaptureJsonZstd,
  unpackCaptureJsonZstd,
} from "../capture-payload-zstd.ts";
import type { Database } from "../client.ts";
import { type CapturePayloadRef, capturePayloadRefFromColumns } from "./capture-payloads.ts";

/** What one engine observation's catalog copy proved to be. */
export type CaptureEngineCasRowVerdict =
  /** The reference resolves to a jsonb (`hot`) body: the packed body deduped onto an existing object. */
  | "hot_json"
  /** Both copies: the frame proved against its object AND equal to the inline body, both ways. */
  | "hot_zstd_matched"
  /** Both copies: the frame proved against its object but is not the inline body. */
  | "hot_zstd_mismatch"
  /** The frame does not prove out against its object (or the object is not canonical JSON). */
  | "hot_zstd_corrupt"
  /** The reference resolves to no body: the object or its body row is gone. */
  | "hot_zstd_missing"
  /** No inline body (pointer-only): the frame proved against its object and parses. */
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
  zstd_body: Buffer | null;
};

/** A fingerprint for the report, never the bytes (the #215 rule). */
function fingerprint(bytes: Buffer): string {
  return `${bytes.length} bytes, sha256 ${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}`;
}

async function verdictOf(row: VerifyRow): Promise<{ verdict: CaptureEngineCasRowVerdict; detail: string | null }> {
  if (!row.has_object) {
    return { verdict: "hot_zstd_missing", detail: "object_missing" };
  }
  if (row.representation !== "canonical_json") {
    return { verdict: "hot_zstd_corrupt", detail: `representation ${row.representation ?? "null"}` };
  }
  // Every reader prefers a jsonb body when the object has one (capture-payloads.ts envelopeBodyRead).
  if (row.has_json) {
    return { verdict: "hot_json", detail: null };
  }
  if (row.zstd_body === null) {
    return { verdict: "hot_zstd_missing", detail: "body_missing" };
  }
  const expected = {
    codecVersion: Number(row.codec_version),
    logicalBytes: Number(row.logical_bytes),
    contentSha256: row.content_sha256 ?? Buffer.alloc(0),
  };
  let canonical: Buffer;
  let served: unknown;
  try {
    canonical = await unpackCaptureJsonZstd(row.zstd_body, expected);
    served = await readCaptureJsonZstd(row.zstd_body, expected);
  } catch (error) {
    if (error instanceof CaptureJsonZstdCorruptError) {
      return { verdict: "hot_zstd_corrupt", detail: error.message };
    }
    throw error;
  }
  if (row.inline_null) {
    return { verdict: "pointer_only_proved", detail: null };
  }
  let inlineCanonical: Buffer;
  try {
    inlineCanonical = canonicalizeCaptureJson(row.payload);
  } catch (error) {
    if (!(error instanceof CapturePayloadCodecError)) throw error;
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
  return { verdict: "hot_zstd_matched", detail: null };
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
 * verdict. `limit` rows at most; frames are decompressed one row at a time, inside this call.
 */
export async function verifyCaptureEngineCasPage(
  db: Database,
  input: CaptureEngineCasVerifyPageInput,
): Promise<CaptureEngineCasVerifyPage> {
  if (input.limit < 1) return { rows: [], next: null };
  const after = input.after === null
    ? sql`true`
    : sql`(o.received_at, o.id) > (${input.after.receivedAt}::timestamptz, ${input.after.id})`;
  const result = await db.execute<VerifyRow>(sql`
    select o.id::text as id, o.received_at, o.received_at::text as received_at_text,
           o.account_id::text as page_id, o.kind,
           (o.payload is null) as inline_null, o.payload,
           to_char(o.payload_bucket_month, 'YYYY-MM-DD') as bucket,
           o.payload_object_id::text as object_id,
           (cpo.object_id is not null) as has_object,
           cpo.representation, cpo.codec_version, cpo.logical_bytes::text as logical_bytes, cpo.content_sha256,
           exists (
             select 1 from capture_json_hot_bodies jb
             where jb.bucket_month = o.payload_bucket_month and jb.object_id = o.payload_object_id
           ) as has_json,
           zb.body as zstd_body
      from observations o
      left join capture_payload_objects cpo
        on cpo.bucket_month = o.payload_bucket_month and cpo.object_id = o.payload_object_id
      left join capture_json_zstd_bodies zb
        on zb.bucket_month = o.payload_bucket_month and zb.object_id = o.payload_object_id
     where ${scopeSql(input)}
       and o.kind = ${input.kind}
       and o.payload_object_id is not null
       and ${after}
     order by o.received_at, o.id
     limit ${input.limit}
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
    });
  }
  return { rows, next: rows.length < input.limit ? null : next };
}
