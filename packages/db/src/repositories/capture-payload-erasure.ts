// G5 slice 3b — the CATALOG plane of the erasure module, and the only
// sanctioned deleter a capture payload body will ever have.
//
// WHY THIS FILE EXISTS. Slice 1 started copying every pull-capture body into
// the content-addressed catalog and slice 2 made readers serve from it. The
// erasure module reaches the INLINE plane only: it deletes the envelopes whose
// `observations.payload` carries the subject. Nothing has ever reached the
// catalog copy of those same bytes. Slice 3c stops writing inline bodies and
// rewrites history — the moment that lands, an erased fan's material would
// survive in the catalog with no governed act able to touch it. This file is
// the act, landed BEFORE the inline body can disappear.
//
// THE LAW IT IMPLEMENTS, and it is not a new one. Both earlier slices wrote it
// down before there was code for it:
//
//   migration 0123: "no refcount / reverse index for erasure. Erasure over a
//   SHARED body (a body may die only when the last surviving envelope
//   reference is gone, and the erasure scan has to substring-match whole
//   bodies) is explicitly out of scope here."
//
//   services/payload-reader.ts: "a shared body may not be rewritten under one
//   envelope's subject".
//
// So the catalog plane mirrors the inline plane exactly, and it does so by
// INHERITING THE MODULE'S OBSERVATION-EXCLUSIVITY LAW rather than inventing a
// second one:
//
//   * A body every one of whose envelopes this erasure deleted has no
//     surviving fact behind it. It is a copy of something that no longer
//     exists, and it dies with them. THAT is the deletion in this file.
//   * A body still referenced by a SURVIVING envelope is a bystander's fact.
//     The erasure module already refuses to delete a shared observation
//     (deleting a shared batch capture would orphan bystanders' lineage) and
//     counts it as reported residual risk instead. A shared BODY is the same
//     object under a different name and gets the same answer: kept, counted,
//     reported. It is also not rewritten — a filtered copy would (a) destroy
//     the bystander's captured bytes and (b) make the catalog disagree with the
//     inline column that stays the authority of record, which
//     is precisely what the parity verifier pages about.
//
// PROOF, NOT ASSUMPTION. "No surviving reference" is decided by an actual
// `not exists` against BOTH envelope tables in the same statement that selects
// the deletion set, in the same transaction as the deletes, under the erasure
// fence. Migration 0127 gives that probe its index; without it the check would
// be a sequential scan of the largest table in the system per object.
//
// An envelope that left the attached table still needs its body: a tiered or
// superseded observations partition parked in `tiered_pending_drop` /
// `capture_pending_drop` is probed in the same statement (a detached partition
// keeps its 0127 index), and a reference only the Parquet lake still holds is
// handed in by the caller, which alone can read the lake (arena R4 review).
//
// IDEMPOTENT BY CONSTRUCTION. Every statement here is set-based over a
// caller-supplied candidate list and joins the catalog, so an object a previous
// run already deleted simply is not in any result. A re-run after a crash finds
// the remaining objects and continues; there is no "already deleted" error to
// handle because there is no per-object precondition to violate.

import { is, type SQL, sql } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";

import { unpackCaptureJsonZstd } from "../capture-payload-zstd.ts";
import type { Database } from "../client.ts";
import type { CapturePayloadErasureDomain } from "./capture-payloads.ts";
import type { CapturePayloadRef } from "./capture-payloads.ts";

/**
 * The subject literals a fan erasure matches a body by.
 *
 * ONE definition, used by EVERY plane through ONE predicate,
 * `capturePayloadBodyMatchSql`: the erasure module's inline
 * `payloadMatchPredSql` applies it to the envelope columns, and the catalog
 * scan below to its jsonb bodies and to its `hot_zstd` bodies turned back into
 * jsonb. Two planes that disagree about what "this body contains the subject"
 * means would erase two different sets, and the difference would be invisible
 * until it mattered.
 */
export interface CapturePayloadErasureSubject {
  ref: string;
  wsRefs?: readonly string[];
  /** `%"<ref>"%` — the quoted-JSON form, always present. */
  quotedLike: string;
  /** The bare-numeric form with boundaries; null when the ref is not numeric. */
  numericBoundaryRegex: string | null;
}

export function capturePayloadErasureSubject(fanRef: string): CapturePayloadErasureSubject {
  return {
    ref: fanRef,
    quotedLike: `%"${fanRef}"%`,
    numericBoundaryRegex: /^\d+$/.test(fanRef)
      ? `[:\\[,[:space:]]${fanRef}[,}\\]]`
      : null,
  };
}

/**
 * THE body predicate: "this jsonb value contains the subject". The one SQL
 * definition every plane applies — the inline envelope columns
 * (services/erasure/index.ts), the catalog's jsonb bodies, and the catalog's
 * `hot_zstd` bodies turned back into jsonb — so no two planes can disagree
 * about what a match is.
 *
 * `body` must be a jsonb expression. Its text form is jsonb's own, whichever
 * column or VALUES row it came from, so the `like` and `~` arms see the same
 * characters for the same content.
 */
export function capturePayloadBodyMatchSql(body: SQL, subject: CapturePayloadErasureSubject): SQL {
  const wsRefs = JSON.stringify(subject.wsRefs ?? [subject.ref]);
  return sql`(
    ${body}::text like ${subject.quotedLike}
    or (${body}->>'codec'='fansly.ws.frame.v1'
      and exists(select 1 from jsonb_array_elements_text(${wsRefs}::jsonb) as ref(value)
        where fansly_ws_json_contains(${body}->'frame',ref.value)))
    ${subject.numericBoundaryRegex === null
      ? sql``
      : sql`or ${body}::text ~ ${subject.numericBoundaryRegex}`}
  )`;
}

/** One catalog object an erasure has to answer for. NO BODY: see the note on
 *  `scanCapturePayloadObjectsForErasureSubject`. */
export interface CapturePayloadErasureMatch extends CapturePayloadRef {
  platformAccountId: number | null;
  erasureDomain: CapturePayloadErasureDomain;
  accessClass: string;
  representation: string;
  logicalBytes: number;
  /** Hex sha256 of the canonical bytes — the object's content fingerprint, for
   *  the tombstone journal. */
  contentSha256: string;
}

export interface CapturePayloadErasureScopeInput {
  /** The erasure's RESOLVED page ids (never a mutable label). */
  platformAccountIds: readonly number[];
  /**
   * Also consider objects whose `platform_account_id` is null — capture that
   * arrived before the account was mappable. A fan erasure includes them: an
   * unmapped body can carry the fan, and if no envelope survives to need it,
   * it is an orphaned copy of a deleted fact. A page/model erasure does NOT:
   * a null-account object is not provably this page's.
   */
  includeUnmappedAccounts: boolean;
  /**
   * Which erasure domains this scope is allowed to reach. `system` is never in
   * the list: it is the domain of auth-audit and operator-action capture, and
   * the erasure module's own audit trail is deliberately unreachable by a
   * re-run of itself.
   */
  erasureDomains: readonly CapturePayloadErasureDomain[];
}

/** Objects examined per keyset page. */
export const CAPTURE_PAYLOAD_ERASURE_SCAN_PAGE = 500;

function accountPredicate(scope: CapturePayloadErasureScopeInput) {
  const ids = [...scope.platformAccountIds];
  const mapped = ids.length > 0
    ? sql`o.platform_account_id in ${ids}`
    : sql`false`;
  return scope.includeUnmappedAccounts
    ? sql`(${mapped} or o.platform_account_id is null)`
    : mapped;
}

function domainPredicate(scope: CapturePayloadErasureScopeInput) {
  const domains = [...scope.erasureDomains];
  if (domains.length === 0) {
    return sql`false`;
  }
  return sql`o.erasure_domain in ${domains}`;
}

/** `hot_zstd` objects decompressed and matched per statement. */
export const CAPTURE_PAYLOAD_ERASURE_ZSTD_BATCH_OBJECTS = 128;
/** Canonical bytes decompressed and sent per statement. */
export const CAPTURE_PAYLOAD_ERASURE_ZSTD_BATCH_BYTES = 32 * 1024 * 1024;

/**
 * The scan could not account for every body in scope — an unknown codec, a
 * frame that does not prove out, a `hot_zstd` object with no body, or a count
 * that does not close. The erasure must not be planned from a scan that may
 * have missed a body, so it stops here, loudly; nothing was deleted.
 */
export class CapturePayloadErasureIncompleteError extends Error {
  override readonly name = "CapturePayloadErasureIncompleteError";
}

type ErasureScanRow = {
  bucket_month: string;
  object_id: string;
  platform_account_id: string | null;
  access_class: string;
  erasure_domain: string;
  representation: string;
  logical_bytes: string;
  content_sha256: string;
};

type ZstdScanRow = ErasureScanRow & { codec_version: number | string };

function erasureMatchOf(row: ErasureScanRow): CapturePayloadErasureMatch {
  return {
    bucketMonth: row.bucket_month,
    objectId: Number(row.object_id),
    platformAccountId: row.platform_account_id === null ? null : Number(row.platform_account_id),
    erasureDomain: row.erasure_domain as CapturePayloadErasureDomain,
    accessClass: row.access_class,
    representation: row.representation,
    logicalBytes: Number(row.logical_bytes),
    contentSha256: row.content_sha256,
  };
}

const ERASURE_SCAN_COLUMNS = sql`
  to_char(o.bucket_month, 'YYYY-MM-DD') as bucket_month,
  o.object_id::text as object_id,
  o.platform_account_id::text as platform_account_id,
  o.access_class,
  o.erasure_domain,
  o.representation,
  o.logical_bytes::text as logical_bytes,
  encode(o.content_sha256, 'hex') as content_sha256`;

function keysetAfter(cursor: CapturePayloadRef | null): SQL {
  return cursor === null
    ? sql`true`
    : sql`(o.bucket_month, o.object_id) > (${cursor.bucketMonth}::date, ${cursor.objectId})`;
}

function hasHotJsonBody(): SQL {
  return sql`exists (
    select 1 from capture_json_hot_bodies hb
    where hb.bucket_month = o.bucket_month and hb.object_id = o.object_id
  )`;
}

/**
 * Every catalog object in scope whose JSON body contains the subject —
 * or, when there is no subject (a page/model erasure erases the page's
 * capture wholesale), every catalog object in scope.
 *
 * IT RETURNS NO BODY, and that is deliberate. `tests/capture-payload-barrel.
 * test.ts` pins that a bare `(bucket_month, object_id)` never buys a body off
 * the package barrel; an "erasure needs to see bodies" reader would hand back
 * exactly that, restricted_ai material included. The subject match is DECIDED
 * IN SQL, inside the database, by the same predicate the inline plane uses
 * (`capturePayloadBodyMatchSql`), so the answer this function returns — WHICH
 * objects contain the subject — is everything the erasure module actually
 * needs. It never needs the bytes, because it never rewrites them (see the
 * module note).
 *
 * TWO PASSES, ONE SNAPSHOT. Pass 1 matches the jsonb bodies
 * (`capture_json_hot_bodies`) in SQL. Pass 2 reaches the `hot_zstd` bodies
 * (0457) that have no jsonb twin: their frames are decompressed here, in
 * bounded batches (`CAPTURE_PAYLOAD_ERASURE_ZSTD_BATCH_*`), proved against
 * their objects' sha256, and handed back to Postgres as
 * `VALUES (bucket_month, object_id, canonical::jsonb)` under THE SAME
 * predicate — so a compressed body is matched by exactly the rule a jsonb body
 * is. Both passes and the completeness check run in ONE `REPEATABLE READ READ
 * ONLY` transaction: a native writer that gives a `hot_zstd` object a jsonb
 * body between the passes would otherwise take it out of Pass 2 after Pass 1
 * had already missed it. The transaction also switches off the slow-statement
 * log where the role may (`log_min_duration_statement`): Pass 2's statements
 * carry decompressed bodies as parameters, and a fan's material does not
 * belong in the server log.
 *
 * COMPLETE OR NOTHING. An unknown codec, a frame that does not prove out, a
 * `hot_zstd` object with no body at all, or a Pass 2 count that disagrees with
 * the snapshot throws `CapturePayloadErasureIncompleteError`: the erasure is
 * not planned from a scan that may have missed a body (the stance of the
 * `exact_bytes` guard below).
 *
 * BOUNDED: keyset-paged by the catalog's own primary key `(bucket_month,
 * object_id)`, so the scan is a forward index walk of fixed-size pages no
 * matter how large the catalog grows.
 *
 * It opens its own transaction, so it takes a pool-level handle: inside a
 * caller's transaction it could not promise the snapshot.
 */
export async function scanCapturePayloadObjectsForErasureSubject(
  db: Database,
  input: CapturePayloadErasureScopeInput & {
    subject: CapturePayloadErasureSubject | null;
    pageSize?: number;
    /** Hard ceiling on the objects returned; a break-glass run that would have
     *  to walk more than this needs an operator, not a bigger array. */
    maxObjects?: number;
  },
): Promise<CapturePayloadErasureMatch[]> {
  if (is(db, PgTransaction)) {
    throw new Error(
      "the capture payload erasure scan opens its own REPEATABLE READ snapshot; "
      + "call it with a pool handle, not inside a transaction",
    );
  }
  return db.transaction(async (tx) => {
    const scan = tx as unknown as Database;
    await scan.execute(sql`
      select set_config('log_min_duration_statement', '-1', true)
      where current_setting('is_superuser') = 'on'
         or has_parameter_privilege('log_min_duration_statement', 'SET')
    `);
    const found = await scanJsonHotBodies(scan, input);
    if (input.subject !== null) {
      found.push(...await scanJsonZstdBodies(scan, { ...input, subject: input.subject }, found.length));
      found.sort((left, right) =>
        left.bucketMonth < right.bucketMonth
          ? -1
          : left.bucketMonth > right.bucketMonth
            ? 1
            : left.objectId - right.objectId);
    }
    return found;
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

type ErasureScanInput = CapturePayloadErasureScopeInput & {
  subject: CapturePayloadErasureSubject | null;
  pageSize?: number;
  maxObjects?: number;
};

function scanLimits(input: ErasureScanInput) {
  return {
    pageSize: Math.max(1, input.pageSize ?? CAPTURE_PAYLOAD_ERASURE_SCAN_PAGE),
    maxObjects: Math.max(1, input.maxObjects ?? 100_000),
  };
}

function refuseUnboundedPlan(maxObjects: number): never {
  throw new Error(
    `capture payload erasure scan exceeded ${maxObjects} objects in scope — refusing to `
    + `build an unbounded plan; narrow the scope or raise the ceiling deliberately`,
  );
}

/** Pass 1: the jsonb bodies, matched in SQL (every object in scope when there
 *  is no subject). */
async function scanJsonHotBodies(
  db: Database,
  input: ErasureScanInput,
): Promise<CapturePayloadErasureMatch[]> {
  const { pageSize, maxObjects } = scanLimits(input);
  const subject = input.subject;
  const bodyPredicate: SQL = subject === null
    ? sql`true`
    : sql`exists (
        select 1 from capture_json_hot_bodies b
        where b.bucket_month = o.bucket_month and b.object_id = o.object_id
          and ${capturePayloadBodyMatchSql(sql`b.body`, subject)}
      )`;

  const found: CapturePayloadErasureMatch[] = [];
  let cursor: CapturePayloadRef | null = null;

  for (;;) {
    // o.bucket_month / o.object_id QUALIFIED in the ORDER BY: a bare column
    // name resolves to the SELECT alias first — the trap that shipped twice.
    const page: { rows: ErasureScanRow[] } = await db.execute<ErasureScanRow>(sql`
      select ${ERASURE_SCAN_COLUMNS}
      from capture_payload_objects o
      where ${accountPredicate(input)}
        and ${domainPredicate(input)}
        and ${keysetAfter(cursor)}
        and ${bodyPredicate}
      order by o.bucket_month asc, o.object_id asc
      limit ${pageSize}
    `);

    for (const row of page.rows) {
      found.push(erasureMatchOf(row));
    }
    if (found.length > maxObjects) {
      refuseUnboundedPlan(maxObjects);
    }
    const last: ErasureScanRow | undefined = page.rows.at(-1);
    if (last === undefined || page.rows.length < pageSize) {
      break;
    }
    if (found.length >= maxObjects) {
      refuseUnboundedPlan(maxObjects);
    }
    cursor = { bucketMonth: last.bucket_month, objectId: Number(last.object_id) };
  }

  return found;
}

/**
 * Pass 2: the `hot_zstd` bodies without a jsonb twin. Every one of them is
 * decompressed and proved — not only the ones that match — and their number is
 * checked against the snapshot at the end, so a body this pass did not read
 * cannot go unnoticed.
 */
async function scanJsonZstdBodies(
  db: Database,
  input: ErasureScanInput & { subject: CapturePayloadErasureSubject },
  alreadyFound: number,
): Promise<CapturePayloadErasureMatch[]> {
  const { pageSize, maxObjects } = scanLimits(input);
  const found: CapturePayloadErasureMatch[] = [];
  let examined = 0;
  let cursor: CapturePayloadRef | null = null;

  for (;;) {
    const page: { rows: ZstdScanRow[] } = await db.execute<ZstdScanRow>(sql`
      select ${ERASURE_SCAN_COLUMNS}, o.codec_version
      from capture_payload_objects o
      join capture_json_zstd_bodies z
        on z.bucket_month = o.bucket_month and z.object_id = o.object_id
      where ${accountPredicate(input)}
        and ${domainPredicate(input)}
        and ${keysetAfter(cursor)}
        and not ${hasHotJsonBody()}
      order by o.bucket_month asc, o.object_id asc
      limit ${pageSize}
    `);

    let batch: ZstdScanRow[] = [];
    let batchBytes = 0;
    for (const row of page.rows) {
      const bytes = Number(row.logical_bytes);
      if (
        batch.length > 0
        && (batch.length >= CAPTURE_PAYLOAD_ERASURE_ZSTD_BATCH_OBJECTS
          || batchBytes + bytes > CAPTURE_PAYLOAD_ERASURE_ZSTD_BATCH_BYTES)
      ) {
        found.push(...await matchZstdBatch(db, batch, input.subject));
        batch = [];
        batchBytes = 0;
      }
      batch.push(row);
      batchBytes += bytes;
    }
    if (batch.length > 0) {
      found.push(...await matchZstdBatch(db, batch, input.subject));
    }
    examined += page.rows.length;

    if (alreadyFound + found.length > maxObjects) {
      refuseUnboundedPlan(maxObjects);
    }
    const last: ErasureScanRow | undefined = page.rows.at(-1);
    if (last === undefined || page.rows.length < pageSize) {
      break;
    }
    if (alreadyFound + found.length >= maxObjects) {
      refuseUnboundedPlan(maxObjects);
    }
    cursor = { bucketMonth: last.bucket_month, objectId: Number(last.object_id) };
  }

  // The per-row completeness check, in the same snapshot: every `hot_zstd`
  // body without a jsonb twin was read above, and no object the location table
  // places in `hot_zstd` has lost both bodies (it could hold the subject and
  // nothing would say so).
  const census = await db.execute<{ zstd_only: string; bodyless: string }>(sql`
    select
      (select count(*)
         from capture_json_zstd_bodies z
         join capture_payload_objects o
           on o.bucket_month = z.bucket_month and o.object_id = z.object_id
        where ${accountPredicate(input)}
          and ${domainPredicate(input)}
          and not ${hasHotJsonBody()})::text as zstd_only,
      (select count(*)
         from capture_payload_locations l
         join capture_payload_objects o
           on o.bucket_month = l.bucket_month and o.object_id = l.object_id
        where l.storage_tier = 'hot_zstd'
          and ${accountPredicate(input)}
          and ${domainPredicate(input)}
          and not ${hasHotJsonBody()}
          and not exists (
            select 1 from capture_json_zstd_bodies z
            where z.bucket_month = o.bucket_month and z.object_id = o.object_id
          ))::text as bodyless
  `);
  const zstdOnly = Number(census.rows[0]?.zstd_only ?? 0);
  const bodyless = Number(census.rows[0]?.bodyless ?? 0);
  if (bodyless > 0) {
    throw new CapturePayloadErasureIncompleteError(
      `${bodyless} hot_zstd capture payload object(s) in this erasure's scope have no body to `
      + "scan — refusing to plan an erasure that cannot read them",
    );
  }
  if (zstdOnly !== examined) {
    throw new CapturePayloadErasureIncompleteError(
      `the hot_zstd erasure pass read ${examined} of ${zstdOnly} compressed bodies in scope — `
      + "refusing to plan from an incomplete scan",
    );
  }
  return found;
}

const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;

function safeSqlState(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === "string" && SQLSTATE_PATTERN.test(direct)) return direct;
  const cause = (error as { cause?: unknown }).cause;
  if (typeof cause === "object" && cause !== null) {
    const nested = (cause as { code?: unknown }).code;
    if (typeof nested === "string" && SQLSTATE_PATTERN.test(nested)) return nested;
  }
  return null;
}

/** One bounded batch of Pass 2: fetch, prove, match under the one predicate. */
async function matchZstdBatch(
  db: Database,
  batch: readonly ZstdScanRow[],
  subject: CapturePayloadErasureSubject,
): Promise<CapturePayloadErasureMatch[]> {
  const keys = candidateValues(batch.map((row) => ({
    bucketMonth: row.bucket_month,
    objectId: Number(row.object_id),
  })));
  const frames = await db.execute<{ bucket_month: string; object_id: string; body: Buffer }>(sql`
    select to_char(z.bucket_month, 'YYYY-MM-DD') as bucket_month, z.object_id::text as object_id, z.body
    from capture_json_zstd_bodies z
    where (z.bucket_month, z.object_id) in (values ${keys})
  `);
  const frameOf = new Map(frames.rows.map((row) => [`${row.bucket_month}:${row.object_id}`, row.body]));

  const unpacked: SQL[] = [];
  for (const row of batch) {
    const key = `${row.bucket_month}:${row.object_id}`;
    const frame = frameOf.get(key);
    if (frame === undefined) {
      throw new CapturePayloadErasureIncompleteError(
        `hot_zstd body ${key} disappeared inside the erasure snapshot — refusing to plan`,
      );
    }
    let canonical: Buffer;
    try {
      canonical = await unpackCaptureJsonZstd(frame, {
        codecVersion: Number(row.codec_version),
        logicalBytes: Number(row.logical_bytes),
        contentSha256: Buffer.from(row.content_sha256, "hex"),
      });
    } catch (error) {
      throw new CapturePayloadErasureIncompleteError(
        `hot_zstd body ${key} cannot be read for the erasure scan `
        + `(${error instanceof Error ? error.message : String(error)}) — refusing to plan`,
      );
    }
    unpacked.push(sql`(${row.bucket_month}::date, ${row.object_id}::bigint, ${canonical.toString("utf8")}::jsonb)`);
  }

  let matched: { rows: { bucket_month: string; object_id: string }[] };
  try {
    matched = await db.execute<{ bucket_month: string; object_id: string }>(sql`
      select to_char(v.bucket_month, 'YYYY-MM-DD') as bucket_month, v.object_id::text as object_id
      from (values ${sql.join(unpacked, sql`, `)}) as v(bucket_month, object_id, body)
      where ${capturePayloadBodyMatchSql(sql`v.body`, subject)}
    `);
  } catch (error) {
    // Never propagate Drizzle's query error verbatim: it formats the bound VALUES
    // parameters (up to 32 MiB of decompressed capture bodies) into error.message.
    const sqlState = safeSqlState(error);
    throw new CapturePayloadErasureIncompleteError(
      `hot_zstd erasure match query failed for a batch of ${batch.length} object(s)`
      + `${sqlState !== null ? ` (SQLSTATE ${sqlState})` : ""} — refusing to plan`,
    );
  }
  const hits = new Set(matched.rows.map((row) => `${row.bucket_month}:${row.object_id}`));
  return batch
    .filter((row) => hits.has(`${row.bucket_month}:${row.object_id}`))
    .map((row) => erasureMatchOf(row));
}

/**
 * How many `exact_bytes` objects sit in this erasure's scope.
 *
 * The scan above matches a subject inside a JSON body. An `exact_bytes` object
 * holds wire octets that `::text like` cannot be applied to with the same
 * meaning, so it would be scanned by a DIFFERENT predicate — and no writer
 * produces one today (the webhook seam that will is a later slice). Rather than
 * silently under-erasing on the day that writer lands, the erasure module asks
 * this question and FAILS LOUDLY on a non-zero answer, the same stance as its
 * unmapped-foreign-key guard.
 */
export async function countCapturePayloadByteObjectsInErasureScope(
  db: Database,
  input: CapturePayloadErasureScopeInput,
): Promise<number> {
  const rows = await db.execute<{ n: string }>(sql`
    select count(*)::text as n
    from capture_payload_objects o
    where ${accountPredicate(input)}
      and ${domainPredicate(input)}
      and o.representation = 'exact_bytes'
  `);
  return Number(rows.rows[0]?.n ?? 0);
}

export interface CapturePayloadErasureDeletion extends CapturePayloadRef {
  contentSha256: string;
  logicalBytes: number;
}

export interface CapturePayloadErasureSweepResult {
  /** Objects whose last envelope reference was gone: every body row, the
   *  location and the catalog row deleted. */
  deleted: CapturePayloadErasureDeletion[];
  /** Objects a SURVIVING envelope still references — a bystander's fact.
   *  Reported, never touched. */
  retained: CapturePayloadRef[];
  /** Candidates that were no longer in the catalog when the batch ran (a
   *  previous run of this same erasure already took them). */
  alreadyGone: CapturePayloadRef[];
}

function candidateValues(refs: readonly CapturePayloadRef[]) {
  return sql.join(
    refs.map((ref, index) =>
      index === 0
        ? sql`(${ref.bucketMonth}::date, ${ref.objectId}::bigint)`
        : sql`(${ref.bucketMonth}, ${ref.objectId})`
    ),
    sql`, `,
  );
}

/**
 * THE SANCTIONED DELETER (DP 7). Deletes the body rows (jsonb, `hot_zstd`
 * frame, bytes — an object pinned by a native writer has two), the location
 * row and the catalog row of every candidate object that NO envelope
 * references any more — and nothing else.
 *
 * Enumerated in `tests/retention-deleters.test.ts` with the erasure
 * module: owner-initiated, never scheduled, reachable only from
 * `apps/runtime/src/services/erasure/**`, tombstoned in `erasure_log`.
 *
 * The proof and the deletes share ONE transaction (the caller's), so nothing
 * commits between "no envelope needs this" and "it is gone". The deletes run in
 * FK order — bodies and location first, then the catalog row whose
 * `ON DELETE RESTRICT` children they are — because 0123 made a catalog row
 * structurally unable to take its body with it by accident.
 *
 * THE RACE THIS USED TO ACCEPT IS NOW CLOSED. The note that
 * stood here said a capture landing DURING the sweep could dedup onto an object
 * this batch is deleting, and called the outcome "a dangling reference, never a
 * lost captured fact" on #215's premise that the envelope still carried its body
 * inline. #220 removed that premise for a pointer-only page WITHOUT revisiting
 * the acceptance: from that slice on, the same interleaving destroyed the only
 * copy of a captured body while its envelope pointed at the hole.
 *
 * The fix is a strict order between the two acts, and the FIRST statement below
 * is half of it:
 *
 *   1. This sweep takes `FOR UPDATE` on every candidate object BEFORE it asks
 *      whether anything references them.
 *   2. A writer stamping a reference onto an envelope holds `FOR KEY SHARE` on
 *      that same object row until its insert commits
 *      (`lockCapturePayloadRefAlive`, taken by insertObservation and
 *      insertRawPayload).
 *
 * The two locks conflict, so one of exactly two things happens. Either the
 * writer got there first — then step 1 WAITS for its commit, and the verdict
 * statement, which under READ COMMITTED takes a fresh snapshot after that wait,
 * SEES the new envelope and keeps the body. Or this sweep got there first —
 * then the writer's probe waits for our commit, finds the object gone, and
 * writes its envelope with no reference and its body inline. There is no third
 * outcome and no window between them, which is why the deletes below no longer
 * need a second confirmation pass: a delay narrows a race, and this one is not
 * narrowed but ordered.
 *
 * The lock statement and the verdict MUST stay two statements in this order. As
 * one statement the verdict would be computed from the snapshot the statement
 * started with — i.e. from before the lock wait — which is exactly the stale
 * proof the fix exists to remove.
 *
 * `options.lakeReferenced` names the candidates a surviving Parquet-lake row
 * still references (the caller reads the lake after its own rewrite); they are
 * retained like any other referenced object. Parked observations partitions are
 * probed here, in the verdict statement.
 */
export async function deleteUnreferencedCapturePayloadObjects(
  db: Database,
  refs: readonly CapturePayloadRef[],
  options?: { lakeReferenced?: readonly CapturePayloadRef[] },
): Promise<CapturePayloadErasureSweepResult> {
  if (refs.length === 0) {
    return { deleted: [], retained: [], alreadyGone: [] };
  }

  const lakeReferenced = new Set(
    (options?.lakeReferenced ?? []).map((ref) => `${ref.bucketMonth}:${ref.objectId}`),
  );
  // Tiered (`tiered_pending_drop`) and superseded (`capture_pending_drop`)
  // observations partitions: their rows are envelopes until the owner drops
  // the table, and a pointer-only row there has no body but the catalog's.
  const parked = await db.execute<{ ref: string }>(sql`
    select format('%I.%I', n.nspname, c.relname) as ref
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in ('tiered_pending_drop', 'capture_pending_drop')
      and c.relkind = 'r'
      and c.relname like 'observations\\_%'
    order by n.nspname, c.relname
  `);
  const parkedReferenced = parked.rows.map((row) => sql`
             or exists (select 1 from ${sql.raw(row.ref)} e
                        where e.payload_bucket_month = c.bucket_month
                          and e.payload_object_id = c.object_id)`);

  const candidates = candidateValues(refs);
  // STEP 1 (#222). Sorted by the catalog's own primary key, the same stable
  // order the fence locks use, so two erasures can never deadlock on it.
  // Candidates a previous run already deleted simply return no row.
  await db.execute(sql`
    select o.bucket_month, o.object_id
    from capture_payload_objects o
    where (o.bucket_month, o.object_id) in (values ${candidates})
    order by o.bucket_month asc, o.object_id asc
    for update
  `);
  const verdicts = await db.execute<{
    bucket_month: string;
    object_id: string;
    present: boolean;
    referenced: boolean;
    content_sha256: string | null;
    logical_bytes: string | null;
  }>(sql`
    with candidate (bucket_month, object_id) as (values ${candidates})
    select to_char(c.bucket_month, 'YYYY-MM-DD') as bucket_month,
           c.object_id::text as object_id,
           (o.object_id is not null) as present,
           (
             exists (select 1 from observations e
                     where e.payload_bucket_month = c.bucket_month
                       and e.payload_object_id = c.object_id)
             or exists (select 1 from sync_raw_payloads e
                        where e.payload_bucket_month = c.bucket_month
                          and e.payload_object_id = c.object_id)
             ${sql.join(parkedReferenced, sql``)}
           ) as referenced,
           encode(o.content_sha256, 'hex') as content_sha256,
           o.logical_bytes::text as logical_bytes
    from candidate c
    left join capture_payload_objects o
      on o.bucket_month = c.bucket_month and o.object_id = c.object_id
  `);

  const deleted: CapturePayloadErasureDeletion[] = [];
  const retained: CapturePayloadRef[] = [];
  const alreadyGone: CapturePayloadRef[] = [];
  for (const row of verdicts.rows) {
    const ref = { bucketMonth: row.bucket_month, objectId: Number(row.object_id) };
    if (!row.present) {
      alreadyGone.push(ref);
      continue;
    }
    if (row.referenced || lakeReferenced.has(`${ref.bucketMonth}:${ref.objectId}`)) {
      retained.push(ref);
      continue;
    }
    deleted.push({
      ...ref,
      contentSha256: row.content_sha256 ?? "",
      logicalBytes: Number(row.logical_bytes ?? 0),
    });
  }

  if (deleted.length === 0) {
    return { deleted, retained, alreadyGone };
  }

  const doomed = candidateValues(deleted);
  await db.execute(sql`
    with target (bucket_month, object_id) as (values ${doomed})
    delete from capture_json_hot_bodies b
    using target t
    where b.bucket_month = t.bucket_month and b.object_id = t.object_id
  `);
  await db.execute(sql`
    with target (bucket_month, object_id) as (values ${doomed})
    delete from capture_json_zstd_bodies b
    using target t
    where b.bucket_month = t.bucket_month and b.object_id = t.object_id
  `);
  await db.execute(sql`
    with target (bucket_month, object_id) as (values ${doomed})
    delete from capture_byte_hot_bodies b
    using target t
    where b.bucket_month = t.bucket_month and b.object_id = t.object_id
  `);
  await db.execute(sql`
    with target (bucket_month, object_id) as (values ${doomed})
    delete from capture_payload_locations l
    using target t
    where l.bucket_month = t.bucket_month and l.object_id = t.object_id
  `);
  await db.execute(sql`
    with target (bucket_month, object_id) as (values ${doomed})
    delete from capture_payload_objects o
    using target t
    where o.bucket_month = t.bucket_month and o.object_id = t.object_id
  `);

  return { deleted, retained, alreadyGone };
}
