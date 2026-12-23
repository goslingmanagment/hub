import { createHash } from "node:crypto";
import { readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { sql, type SQL } from "drizzle-orm";
import { decryptJsonWithKeyVersion, fanslyWsCaptureContainsSubject, PEOPLE_MESSAGE_ERASED_TEXT } from "@agency_hub_core/shared";

import {
  type CapturePayloadErasureSubject,
  capturePayloadBodyMatchSql,
  capturePayloadErasureSubject,
  refreshHistoryRequestCompletion,
  type Database,
} from "@agency_hub_core/db";

import type { AppContext } from "../../bootstrap.ts";
import { recordAudit } from "../auth.ts";
import { buyerNamesFan, CUSTOM_CARD_FAN_TEXTS } from "../custom-orders/rules.ts";
import type { TieringManifest } from "./lake-format.ts";
import {
  type CapturePayloadCatalogWork,
  buildCapturePayloadCatalogWork,
  capturePayloadCatalogJournal,
  sweepCapturePayloadCatalog,
} from "./capture-catalog.ts";

// The audited break-glass erasure (DP 7-A: business
// facts are forever; "delete" is a governed procedure). Owner-initiated,
// scoped (fan / page / model), dry-run by default. Execution reaches ALL
// history planes: hot tables, attached ledger partitions, detached-but-parked
// partitions in tiered_pending_drop and capture_pending_drop (a parent-table
// DELETE never reaches those), and the Parquet lake (filter-out rewrite + manifest checksum
// update).
//
// EXECUTION DECISIONS (recorded):
// - Catalog rows survive: models/pages/users are the agency's own records,
//   not captured personal data — erasing a page removes its captured facts
//   and derived projections, not its catalog entry (offboarding is a
//   different act). The fans row IS captured identity and is deleted.
// - Fan-scope transactions are ANONYMIZED, not deleted (fan linkage and
//   vendor identifiers nulled): the money moved — aggregates must stay
//   truthful. Page-scope erasure deletes the page's transactions outright.
// - No post-erasure projection rebuilds: after tiering, a full account
//   rebuild replays hot events only and would DESTROY projection rows whose
//   source months are detached. Erasure purges projection rows directly;
//   non-resurrection is structural (the source events/observations are
//   gone) and the drill proves it by re-running the projections.
// - Observation exclusivity: an observation is erased only if NO other
//   fan's domain events reference it (deleting a shared batch capture would
//   orphan bystanders' lineage). Shared survivors are counted and reported
//   in the plan and tombstone — residual risk made visible, not hidden.
// - Undeclared kinds (parse_version 0, no events) are reached by a payload
//   text match on the fan ref (quoted-JSON form always; bare-numeric form
//   with boundaries when the ref is numeric).
// - Page-less kinds: a fan's platform material journaled with NO page
//   (account_id null) is reached by the same payload match, but only under a
//   kind named in PAGELESS_FAN_OBSERVATION_KINDS (below) — never every
//   page-less row, because the erasure's own audit trail is page-less too.
// - G5 slice 3b: execution reaches the CONTENT-ADDRESSED CATALOG too, in the
//   same run. A capture body now lives twice — inline (still the authority)
//   and once in capture_payload_objects — and slice 3c is about to remove the
//   inline copy, so the catalog needs its own governed act first. The catalog
//   plane INHERITS this module's verdicts instead of forming its own: a body
//   whose every envelope this erasure deleted dies with them (the one
//   sanctioned deleter of a capture body); a body a SURVIVING envelope still
//   references is a bystander's fact — kept, counted, reported, and never
//   rewritten, for the same reason a shared observation is never deleted. See
//   services/erasure/capture-catalog.ts for the full argument.

export type ErasureScopeInput =
  | { scopeType: "fan"; platform: "onlyfans" | "fansly"; fanRef: string }
  | { scopeType: "page"; pageLabel: string }
  | { scopeType: "model"; modelSlug: string };

export function erasureScopeRef(scope: ErasureScopeInput): string {
  switch (scope.scopeType) {
    case "fan":
      return `fan:${scope.platform}:${scope.fanRef}`;
    case "page":
      return `page:${scope.pageLabel}`;
    case "model":
      return `model:${scope.modelSlug}`;
  }
}

export interface ErasureTarget {
  plane: "hot" | "ledger" | "lake" | "catalog";
  target: string;
  action: "delete" | "anonymize" | "cascade" | "rewrite";
  rows: number;
}

export interface ErasurePlan {
  scopeType: ErasureScopeInput["scopeType"];
  scopeRef: string;
  targets: ErasureTarget[];
  /** Observations shared with other fans' lineage — reported, never touched. */
  sharedObservations: number;
  /**
   * Fan scope: custom orders known only by a buyer's string that names this fan's login — and another fan's of the
   * order's page. Reported, never touched: whose order it is is a person's to say (confirm the fan on the order,
   * or clear it by hand).
   */
  customOrdersLeftAmbiguous: number;
  totalRows: number;
  /** PR4 fence: the RESOLVED page ids at execution time. pages.label is
   * mutable, so the non-resurrection fence must never resolve a page scope
   * through scope_ref — a post-erasure rename would disarm it. The fence
   * check (isDmArchiveScopeFenced) matches page/model scopes against this
   * list in the stored plan jsonb; fan scopes match by immutable fan ref. */
  resolvedPageIds: number[];
  /** Fan scope only: Fansly messaging group ids resolved before any thread
   * deletion. Projection writers may carry only this group id. */
  resolvedFanGroupIds: string[];
}

interface ResolvedScope {
  input: ErasureScopeInput;
  scopeRef: string;
  pageIds: number[];
  /** fan scope only */
  fanId: number | null;
  fanRef: string | null;
  /** Fansly messaging group ids linked to the fan. Creator-sent message
   * events use this id as conversation_ref, not the partner account id. */
  fanGroupIds: string[];
  /** page/model scope: the pages' vendor-native account refs */
  nativeRefs: string[];
  ofapiExclusiveObservationIds?: number[];
  ofapiExclusiveReceiptIds?: number[];
  ofapiSharedObservations?: number;
  /** fan scope only: custom orders left because their buyer's login is not this fan's alone on their page. */
  customOrdersLeftAmbiguous?: number;
}

type Db = Pick<AppContext, "db" | "config" | "logger" | "pool">;

const ERASURE_EXECUTION_LOCK_KEY = 8_154_030_001;

/** Catalog matches translated back into referencing observations per statement.
 *  Bounded so one erasure cannot build a single query with an unbounded VALUES
 *  list. */
const CATALOG_LINEAGE_BATCH = 500;

/** The catalog plane's single plan/executed-count key. */
const CATALOG_TARGET = {
  plane: "catalog",
  target: "capture_payload_objects",
  action: "delete",
} as const;

/**
 * Erasures are rare break-glass operations and every scope can touch the same
 * parquet file/temp path. One global session lock spans database transactions
 * and post-commit lake rewrites, preventing cross-scope filesystem races.
 */
export async function withErasureExecutionLock<T>(
  app: Pick<AppContext, "pool">,
  run: () => Promise<T>,
): Promise<T> {
  const client = await app.pool.connect();
  let destroyClient = false;
  try {
    try {
      await client.query(
        "select pg_advisory_lock($1::bigint)",
        [ERASURE_EXECUTION_LOCK_KEY],
      );
    } catch (error) {
      // The server may have acquired the session lock before the response was
      // lost. Never return an ambiguously locked connection to the pool.
      destroyClient = true;
      throw error;
    }

    let outcome: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      outcome = { ok: true, value: await run() };
    } catch (error) {
      outcome = { ok: false, error };
    }

    let unlocked = false;
    let unlockFailed = false;
    let unlockError: unknown;
    try {
      const unlockResult = await client.query<{ unlocked: boolean }>(
        "select pg_advisory_unlock($1::bigint) as unlocked",
        [ERASURE_EXECUTION_LOCK_KEY],
      );
      unlocked = unlockResult.rows[0]?.unlocked === true;
    } catch (error) {
      unlockFailed = true;
      unlockError = error;
      // A session-level advisory lock survives a normal pool release. If the
      // explicit unlock failed, destroy this connection so PostgreSQL closes
      // the session and releases every lock it may still carry.
      destroyClient = true;
    }
    if (!unlockFailed && !unlocked) {
      destroyClient = true;
    }

    // Preserve the execution failure if both work and unlock fail; closing the
    // dedicated session below still releases every session advisory lock.
    if (!outcome.ok) {
      throw outcome.error;
    }
    if (unlockFailed) {
      throw unlockError;
    }
    if (!unlocked) {
      throw new Error("Global erasure execution lock was not held");
    }
    return outcome.value;
  } finally {
    client.release(destroyClient ? true : undefined);
  }
}

async function rows<T extends Record<string, unknown>>(app: Db, query: SQL): Promise<T[]> {
  const result = await app.db.execute<T>(query);
  return result.rows as T[];
}

async function countOf(app: Db, query: SQL): Promise<number> {
  const result = await rows<{ n: string }>(app, query);
  return Number(result[0]?.n ?? 0);
}

// ---------------------------------------------------------------------------
// Scope resolution

async function resolveScope(app: Db, input: ErasureScopeInput): Promise<ResolvedScope> {
  const scopeRef = erasureScopeRef(input);
  if (input.scopeType === "fan") {
    const pageRows = await rows<{ id: string }>(
      app,
      sql`select id::text as id from pages where platform = ${input.platform}`,
    );
    const fanRows = await rows<{ id: string }>(
      app,
      sql`select id::text as id from fans
          where platform = ${input.platform} and platform_user_id = ${input.fanRef}`,
    );
    if (pageRows.length === 0) {
      // No pages on the platform → no capture surface where the fan could
      // exist; also keeps every `in (...)` list below non-empty.
      throw new Error(`erasure scope resolves to no pages: ${scopeRef}`);
    }
    const pageIds = pageRows.map((row) => Number(row.id));
    const fanId = fanRows[0] ? Number(fanRows[0].id) : null;
    // The Fansly live overlay names a chat before REST has a thread row for
    // it: a chat the fan wrote in through the socket is the fan's chat too.
    const fanGroupRows = await rows<{ group_id: string }>(app, sql`
      select distinct platform_conversation_id as group_id
      from page_dm_threads
      where platform_account_id in ${pageIds}
        and (
          partner_platform_user_id = ${input.fanRef}
          or platform_conversation_id = ${input.fanRef}
          ${fanId === null ? sql`` : sql`or fan_id = ${fanId}`}
        )
      union
      select distinct platform_conversation_id as group_id
      from dm_live_messages
      where page_id in ${pageIds}
        and sender_platform_user_id = ${input.fanRef}
        and platform_conversation_id is not null
    `);
    return {
      input,
      scopeRef,
      pageIds,
      fanId,
      fanRef: input.fanRef,
      fanGroupIds: fanGroupRows
        .map((row) => row.group_id)
        .filter((id): id is string => !!id && id !== input.fanRef),
      nativeRefs: [],
    };
  }

  const pageRows = input.scopeType === "page"
    ? await rows<{ id: string; a: string | null; b: string | null }>(
      app,
      sql`select id::text as id, external_page_id as a, ofapi_account_id as b
          from pages where label = ${input.pageLabel}`,
    )
    : await rows<{ id: string; a: string | null; b: string | null }>(
      app,
      sql`select p.id::text as id, p.external_page_id as a, p.ofapi_account_id as b
          from pages p join models m on m.id = p.model_id
          where m.slug = ${input.modelSlug}`,
    );
  if (pageRows.length === 0) {
    throw new Error(`erasure scope resolves to no pages: ${scopeRef}`);
  }
  return {
    input,
    scopeRef,
    pageIds: pageRows.map((row) => Number(row.id)),
    fanId: null,
    fanRef: null,
    fanGroupIds: [],
    nativeRefs: [...new Set([
      ...pageRows.flatMap((row) => [row.a, row.b]).filter((ref): ref is string => !!ref),
      ...(await rows<{ account_id: string }>(app, sql`
        select account_id from ofapi_account_bindings where page_id in ${pageRows.map(row => Number(row.id))}
      `)).map(row => row.account_id),
    ])],
  };
}

// ---------------------------------------------------------------------------
// Ledger predicates (hot partitions, parked partitions, and — translated to
// DuckDB SQL — the lake files all use the same shapes)

function eventPredSql(scope: ResolvedScope, alias = ""): SQL {
  const a = alias ? sql.raw(`${alias}.`) : sql.raw("");
  if (scope.input.scopeType === "fan") {
    const conversationPred = scope.fanGroupIds.length > 0
      ? sql`(${a}conversation_ref = ${scope.fanRef} or ${a}conversation_ref in ${scope.fanGroupIds})`
      : sql`${a}conversation_ref = ${scope.fanRef}`;
    return sql`${a}account_id in ${scope.pageIds}
      and (
        ${a}fan_identity_ref = ${scope.fanRef}
        or ${conversationPred}
        or ${a}data ->> 'authorRef' = ${scope.fanRef}
        or (${a}type = 'ofapi.read_snapshot_observed' and ${payloadMatchPredSql(scope.fanRef!,sql`${a}data`)})
        or ${a}data ->> 'correlationGroupRef' = ${scope.fanRef}
        or (${a}type = 'notification.observed'
          and ${a}data ->> 'rawTypeCode' = '3002'
          and ${a}data ->> 'correlationRef' = ${scope.fanRef})
        or coalesce(${a}data -> 'buyerRefs', '[]'::jsonb) @> jsonb_build_array(${scope.fanRef}::text)
      )`;
  }
  return sql`${a}account_id in ${scope.pageIds}`;
}

/** One observation kind a writer journals with no page. */
export interface PagelessFanObservationKind {
  kind: string;
  /** The writer that journals the kind. */
  writer: string;
}

/** The session-less public Fansly account reader's journal kind (arena plan
 *  §7, owner decision Р1). Its writer imports this constant. */
export const ACCOUNT_LOOKUP_PUBLIC_OBSERVATION_KIND = "account_lookup_public";

/**
 * Arena plan §7 «Стирание» (R4, PR10): the observation kinds journaled with NO
 * page that can name a fan, by platform, which the fan-scope plan therefore
 * reaches by kind instead of by `account_id in` the platform's pages.
 *
 * Shipped one release BEFORE the writer, so the image a failed deploy rolls
 * back to already erases what the writer journals. The reach is a payload
 * match over this kind's rows only (the `(kind, received_at)` index of every
 * partition keeps it an index scan), with the same subject literals as every
 * other observation arm, and the same verdict as any other payload-matched
 * capture: no domain event can reference a page-less observation
 * (`domain_events.account_id` is NOT NULL), so a matching envelope is never
 * "shared" by lineage and is erased WHOLE — a batch that also named other fans
 * included, exactly like an unprojected batch receipt (the `ofapi_action_intents`
 * target below says the same of a mixed command). A body is never rewritten
 * under one fan's subject. The same reach holds in every plane: attached and
 * parked partitions, the Parquet lake (`duckdbFanObservationReach`), and the
 * catalog join that finds a pointer-only row in each of them.
 *
 * THE CONTRACT A WRITER OF A KIND ON THIS LIST FOLLOWS:
 *   1. `account_id` and `native_account_ref` null, `platform` set to the
 *      platform the kind is listed under, `kind` exactly the listed kind. A row
 *      of another platform or with a page is not reached by this arm.
 *   2. Every fan the payload covers is named by its platform id as a JSON
 *      string (`"123"`, Fansly's own id form) or a bare JSON number — never only
 *      inside a URL or query string (`ids=1,2,3`), which the subject match
 *      cannot see. A requested-id list, if journaled, is a JSON array of ids.
 *   3. A body stored in the capture catalog uses the `platform_capture` lane
 *      (erasure domain `fan_subject`, platform account null): the fan scope's
 *      catalog scan reaches unmapped fan-subject bodies, and the lineage step
 *      translates them back to the page-less envelopes below.
 *   4. Nothing relies on the envelope surviving: a later erasure of ANY fan in
 *      a batch deletes it whole. A bystander's verdict written from it (e.g.
 *      `fans.public_checked_at`) stays; its evidence row may not.
 *   5. Not fenced. Like every capture, a page-less journal is not behind the
 *      erasure fence (it guards archive material only): a writer selects its
 *      fans from live rows at send time — an erased fan has no `fans` row —
 *      and a re-run of the erasure takes whatever a racing answer journaled.
 */
export const PAGELESS_FAN_OBSERVATION_KINDS: Readonly<
  Record<"onlyfans" | "fansly", readonly PagelessFanObservationKind[]>
> = {
  onlyfans: [],
  fansly: [
    {
      kind: ACCOUNT_LOOKUP_PUBLIC_OBSERVATION_KIND,
      writer: "sync/fansly/public-lookup.ts (arena R5, PR12)",
    },
    // The sync plane journals a failed answer's body under `<kind>:failed`
    // (sync/engine/commit.ts failedBody); the reader may do the same.
    {
      kind: `${ACCOUNT_LOOKUP_PUBLIC_OBSERVATION_KIND}:failed`,
      writer: "sync/fansly/public-lookup.ts (arena R5, PR12)",
    },
  ],
};

/** The page-less arm of a fan scope's observation reach: rows of the fan's
 *  platform with no page, under a kind on PAGELESS_FAN_OBSERVATION_KINDS.
 *  Null for a page/model scope and for a platform without such kinds. */
function pagelessFanObservationPredSql(scope: ResolvedScope, alias = ""): SQL | null {
  if (scope.input.scopeType !== "fan") {
    return null;
  }
  const platform = scope.input.platform;
  const kinds = PAGELESS_FAN_OBSERVATION_KINDS[platform].map((entry) => entry.kind);
  if (kinds.length === 0) {
    return null;
  }
  const a = alias ? sql.raw(`${alias}.`) : sql.raw("");
  return sql`(${a}account_id is null and ${a}platform = ${platform} and ${a}kind in ${kinds})`;
}

function observationPagePredSql(scope: ResolvedScope): SQL {
  const extra = scope.ofapiExclusiveObservationIds?.length
    ? sql`or id in ${scope.ofapiExclusiveObservationIds}` : sql``;
  if (scope.nativeRefs.length > 0) {
    return sql`(account_id in ${scope.pageIds}
      or native_account_ref in ${scope.nativeRefs} ${extra})`;
  }
  return sql`account_id in ${scope.pageIds}`;
}

// CAS-READ-BACKLOG(§6.4): the LAST site still reading the inline body in SQL
// after G5 slice 3a took the field extractions to typed columns. This one is
// not a field — it matches the WHOLE body as text to find a subject, so there
// is nothing to project into a column.
//
// G5 slice 3b answered the catalog half of it. The predicate below is
// `capturePayloadBodyMatchSql`, the SAME SQL the catalog scan
// (repositories/capture-payload-erasure.ts) applies to its jsonb bodies and to
// its `hot_zstd` bodies turned back into jsonb, so no two planes can disagree
// about what "this body contains the subject" means. The inline arm stays here
// because the inline column is still the authority; the arm that reads catalog
// bodies lives in `collectFanLineage` below, where a catalog match is
// translated back into the envelopes that reference it.
function payloadMatchPredSql(
  fanRef: string,
  payloadColumn: SQL = sql.raw("payload"),
  wsRefs: readonly string[] = [fanRef],
): SQL {
  return capturePayloadBodyMatchSql(payloadColumn, { ...capturePayloadErasureSubject(fanRef), wsRefs });
}

/** A fan ref anywhere in a text-rendered column of request parameters: a
 * numeric platform id as a whole number (no digit on either side, so it is
 * found inside `ids=1,2,3` lists and `key=value` query strings, never inside a
 * longer id); any other ref as a plain substring. */
function fanRefTextMatchSql(fanRef: string, column: SQL): SQL {
  if (/^\d+$/.test(fanRef)) {
    return sql`(${column}::text ~ ${`(^|[^0-9])${fanRef}([^0-9]|$)`})`;
  }
  return sql`(strpos(${column}::text, ${fanRef}) > 0)`;
}

function duckdbEscape(value: string): string {
  return value.replaceAll("'", "''");
}

function duckdbEventPred(scope: ResolvedScope): string {
  const ids = scope.pageIds.join(", ") || "-1";
  if (scope.input.scopeType === "fan") {
    const ref = duckdbEscape(scope.fanRef!);
    const conversations = [scope.fanRef!, ...scope.fanGroupIds]
      .map((value) => `'${duckdbEscape(value)}'`)
      .join(", ");
    const jsonRef = duckdbEscape(JSON.stringify(scope.fanRef!));
    return `account_id IN (${ids}) AND (`
      + `fan_identity_ref = '${ref}' OR conversation_ref IN (${conversations}) `
      + `OR coalesce(json_extract_string(data, '$.authorRef') = '${ref}', false) `
      + `OR coalesce(json_extract_string(data, '$.correlationGroupRef') = '${ref}', false) `
      + `OR coalesce((type = 'notification.observed' `
      + `AND json_extract_string(data, '$.rawTypeCode') = '3002' `
      + `AND json_extract_string(data, '$.correlationRef') = '${ref}'), false) `
      + `OR coalesce(json_contains(json_extract(data, '$.buyerRefs'), '${jsonRef}'), false))`;
  }
  return `account_id IN (${ids})`;
}

function duckdbObservationPred(scope: ResolvedScope, eraseObsIds: number[]): string {
  if (scope.input.scopeType !== "fan") {
    const ids = scope.pageIds.join(", ") || "-1";
    const refs = scope.nativeRefs.map((ref) => `'${duckdbEscape(ref)}'`).join(", ");
    return refs.length > 0
      ? `(account_id IN (${ids}) OR native_account_ref IN (${refs})${scope.ofapiExclusiveObservationIds?.length ? ` OR id IN (${scope.ofapiExclusiveObservationIds.join(",")})` : ""})`
      : `account_id IN (${ids})`;
  }
  const ref = duckdbEscape(scope.fanRef!);
  const parts = [`CAST(payload AS VARCHAR) LIKE '%"${ref}"%'`];
  if (/^\d+$/.test(scope.fanRef!)) {
    parts.push(`regexp_matches(CAST(payload AS VARCHAR), '[:\\[,\\s]${ref}[,}\\]]')`);
  }
  // The payload match reaches the rows PostgreSQL's arms reach — the
  // platform's pages and the listed page-less kinds — and nothing else, so a
  // lake copy is never erased where its hot or parked twin would be kept.
  // Confirmed lineage ids stay a separate arm.
  const matched = `(${duckdbFanObservationReach(scope)} AND (${parts.join(" OR ")}))`;
  return eraseObsIds.length > 0 ? `(${matched} OR id IN (${eraseObsIds.join(", ")}))` : matched;
}

/** DuckDB twin of the fan scope's observation reach: `account_id in` the
 *  platform's pages, or `pagelessFanObservationPredSql`. */
function duckdbFanObservationReach(scope: ResolvedScope): string {
  const ids = scope.pageIds.join(", ") || "-1";
  if (scope.input.scopeType !== "fan") {
    return `account_id IN (${ids})`;
  }
  const platform = scope.input.platform;
  const kinds = PAGELESS_FAN_OBSERVATION_KINDS[platform].map((entry) => `'${duckdbEscape(entry.kind)}'`);
  return kinds.length === 0
    ? `account_id IN (${ids})`
    : `(account_id IN (${ids}) OR (account_id IS NULL AND platform = '${duckdbEscape(platform)}' `
      + `AND kind IN (${kinds.join(", ")})))`;
}

/** The observation Parquet files of one lake manifest: the file itself and
 *  its restricted twin when it holds rows. */
function lakeObservationParquets(file: LakeManifestFile): string[] {
  return file.manifest.restrictedRowCount > 0
    ? [file.parquetPath, file.restrictedParquetPath]
    : [file.parquetPath];
}

/** A file exported before G5 slice 1 (0124) has no catalog reference columns,
 *  so nothing in it can point at a catalog body. */
async function parquetHasCatalogRefs(run: DuckRunner, parquet: string): Promise<boolean> {
  const columns = await run(`DESCRIBE SELECT * FROM read_parquet('${duckdbEscape(parquet)}')`);
  const names = new Set(columns.map((column) => String(column.column_name)));
  return names.has("payload_bucket_month") && names.has("payload_object_id");
}

function duckdbCatalogRefValues(refs: readonly { bucketMonth: string; objectId: number }[]): string {
  return refs
    .map((ref) => `(DATE '${duckdbEscape(ref.bucketMonth)}', ${Number(ref.objectId)}::BIGINT)`)
    .join(", ");
}

/**
 * Which of `refs` a lake observation row still points at. Read AFTER the
 * erasure's lake rewrite, so these are references of rows that survived it:
 * the catalog sweep keeps their bodies, as it keeps a body an attached or
 * parked envelope still needs.
 */
async function lakeCatalogReferences(
  lakeFiles: LakeManifestFile[],
  refs: readonly { bucketMonth: string; objectId: number }[],
): Promise<Array<{ bucketMonth: string; objectId: number }>> {
  const obsFiles = lakeFiles.filter((file) => file.table === "observations");
  if (obsFiles.length === 0 || refs.length === 0) {
    return [];
  }
  const found = new Map<string, { bucketMonth: string; objectId: number }>();
  await withDuckDb(async (run) => {
    for (const file of obsFiles) {
      for (const parquet of lakeObservationParquets(file)) {
        if (!(await parquetHasCatalogRefs(run, parquet))) {
          continue;
        }
        for (let offset = 0; offset < refs.length; offset += CATALOG_LINEAGE_BATCH) {
          const batch = refs.slice(offset, offset + CATALOG_LINEAGE_BATCH);
          const referenced = await run(
            `SELECT DISTINCT CAST(t.b AS VARCHAR) AS b, t.o AS o `
            + `FROM read_parquet('${duckdbEscape(parquet)}') p `
            + `JOIN (VALUES ${duckdbCatalogRefValues(batch)}) AS t(b, o) `
            + `ON p.payload_bucket_month = t.b AND p.payload_object_id = t.o`,
          );
          for (const row of referenced) {
            const ref = { bucketMonth: String(row.b), objectId: Number(row.o) };
            found.set(`${ref.bucketMonth}:${ref.objectId}`, ref);
          }
        }
      }
    }
  });
  return [...found.values()];
}

// ---------------------------------------------------------------------------
// Parked partitions — a DELETE on the partitioned parent never reaches
// detached tables, so they are separate targets.
//
// TWO SCHEMAS, TWO MEANINGS, ONE OBLIGATION.
//   tiered_pending_drop  tiering: this month's rows left the hot table and the
//                        lake has them.
//   capture_pending_drop G5 slice 3c-2: this partition was SUPERSEDED by a
//                        skinny twin that is attached under its old name. Its
//                        rows are also live over there — but until the owner
//                        drops it, this copy still physically holds every body
//                        the swap left behind, an erased fan's included.
//
// The meanings differ; the erasure's duty does not. A subject that must be
// unreachable has to be unreachable in both, so both are scanned. Missing the
// second one would leave a window — between a swap and its owner-gated drop —
// in which an executed erasure quietly under-erased.

/** Fully qualified, quoted references — the caller must never re-derive the
 *  schema, because there is now more than one it could get wrong. */
async function listParkedTables(app: Db): Promise<{ observations: string[]; domainEvents: string[] }> {
  const parked = await rows<{ nspname: string; relname: string }>(app, sql`
    select n.nspname, c.relname from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in ('tiered_pending_drop', 'capture_pending_drop') and c.relkind = 'r'
    order by n.nspname, c.relname
  `);
  const qualified = parked.map((row) => ({
    prefix: row.relname,
    ref: `${row.nspname}."${row.relname}"`,
  }));
  return {
    observations: qualified.filter((row) => row.prefix.startsWith("observations_")).map((row) => row.ref),
    domainEvents: qualified.filter((row) => row.prefix.startsWith("domain_events_")).map((row) => row.ref),
  };
}

// ---------------------------------------------------------------------------
// Lake scanning

interface LakeManifestFile {
  table: "observations" | "domain_events";
  manifestPath: string;
  parquetPath: string;
  restrictedParquetPath: string;
  relPath: string;
  manifest: TieringManifest;
}

async function listLakeManifests(app: Db): Promise<LakeManifestFile[]> {
  const lakeDir = app.config.lakeDir;
  let entries: string[];
  try {
    entries = (await readdir(lakeDir, { recursive: true })) as string[];
  } catch {
    return [];
  }
  const found: LakeManifestFile[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".manifest.json")) {
      continue;
    }
    const manifestPath = path.join(lakeDir, entry);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as TieringManifest;
    const base = manifestPath.slice(0, -".manifest.json".length);
    const yearDir = path.dirname(base);
    const table = manifest.table as LakeManifestFile["table"];
    found.push({
      table,
      manifestPath,
      parquetPath: `${base}.parquet`,
      restrictedParquetPath: path.join(
        lakeDir, "restricted", table, path.basename(yearDir), `${path.basename(base)}.parquet`,
      ),
      relPath: entry.slice(0, -".manifest.json".length),
      manifest,
    });
  }
  return found;
}

type DuckRunner = (query: string) => Promise<Array<Record<string, unknown>>>;

async function withDuckDb<T>(fn: (run: DuckRunner) => Promise<T>): Promise<T> {
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  try {
    return await fn(async (query: string) => {
      const reader = await connection.run(query);
      return await reader.getRowObjects() as Array<Record<string, unknown>>;
    });
  } finally {
    connection.closeSync();
  }
}

async function sha256File(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

// ---------------------------------------------------------------------------
// Fan-scope lineage: which observations may be erased.

interface LedgerLineage {
  /** domain_events ids matching the fan pred, across hot + parked + lake */
  eventIds: number[];
  /** observations to erase (exclusively this fan's), across all planes */
  eraseObsIds: number[];
  /** observations referenced by the fan AND by others — reported, kept */
  sharedObsIds: number[];
  /** Retained sync journal envelopes whose body contains the fan. */
  rawPayloadIds: number[];
  /** Opaque receipts may name a fan absent from the original command/index. */
  actionIntentIds: string[];
}

function opaqueActionReceiptMatch(app: Db, input: unknown, fanRef: string): string | null {
  const payload = typeof input === "string" ? JSON.parse(input) as Record<string, unknown> : input as Record<string, unknown> | null;
  if (!payload || typeof payload.intentId !== "string" || !payload.encryptedBody) throw new Error("OFAPI action receipt is unavailable for erasure");
  const receipt = decryptJsonWithKeyVersion<{ bodyBase64: string; frozen: { command: unknown } }>(
    payload.encryptedBody as Parameters<typeof decryptJsonWithKeyVersion>[0], app.config.encryptionKeysByVersion,
  );
  if (typeof receipt.bodyBase64 !== "string") throw new Error("OFAPI action receipt body is unavailable for erasure");
  // Same whole-payload subject semantics as the existing plaintext matcher.
  // Inspect original numeric bytes as well: JSON.parse could round a fan ID.
  const raw = Buffer.from(receipt.bodyBase64, "base64").toString("utf8");
  const text = `${JSON.stringify(receipt.frozen.command)}\n${raw}`;
  const quoted = text.includes(JSON.stringify(fanRef));
  const numeric = /^[0-9]+$/.test(fanRef) && new RegExp(`[:\\[,\\s]${fanRef}\\s*[,}\\]]`).test(text);
  return quoted || numeric ? payload.intentId : null;
}

async function collectFanLineage(
  app: Db,
  scope: ResolvedScope,
  lakeFiles: LakeManifestFile[],
  catalog: CapturePayloadCatalogWork,
): Promise<LedgerLineage> {
  const parked = await listParkedTables(app);
  const eventIds = new Set<number>();
  const candidates = new Set<number>();
  const shared = new Set<number>();
  const rawPayloadIds = new Set<number>();
  const actionIntentIds = new Set<string>();

  // Resolve durable receipt links BEFORE hot action rows are removed. The
  // source ID remains valid across hot, parked and lake observation planes.
  const actionLinks = await rows<{ id: string; response_observation_id: string | null }>(app, sql`
    select id::text,response_observation_id::text from ofapi_action_intents
    where page_id in ${scope.pageIds} and subject_refs @> array[${scope.fanRef}]::text[]
  `);
  for (const row of actionLinks) {
    actionIntentIds.add(row.id);
    if (row.response_observation_id) candidates.add(Number(row.response_observation_id));
  }

  const eventSources = ["domain_events", ...parked.domainEvents];
  for (const source of eventSources) {
    const fanEvents = await rows<{ id: string; observation_id: string }>(app, sql`
      select id::text as id, observation_id::text as observation_id
      from ${sql.raw(source)} where ${eventPredSql(scope)}
    `);
    for (const event of fanEvents) {
      eventIds.add(Number(event.id));
      candidates.add(Number(event.observation_id));
    }
  }

  // Payload-matched observations (undeclared kinds carry the fan ref only
  // inside the payload), hot + parked: the platform's pages, then the
  // page-less kinds (one statement each, so each stays on its own index).
  const obsSources = ["observations", ...parked.observations];
  const pagelessPred = pagelessFanObservationPredSql(scope);
  const obsReaches = [sql`account_id in ${scope.pageIds}`, ...(pagelessPred === null ? [] : [pagelessPred])];
  for (const source of obsSources) {
    for (const reach of obsReaches) {
      const matched = await rows<{ id: string; kind: string }>(app, sql`
        select id::text as id,kind from ${sql.raw(source)}
        where ${reach} and ${payloadMatchPredSql(scope.fanRef!, sql.raw("payload"), [scope.fanRef!, ...scope.fanGroupIds])}
      `);
      for (const row of matched) {
        candidates.add(Number(row.id));
        // B0 preserves whole envelopes; native fan exclusivity is not certified.
        // Apply the existing unknown/shared residual law, never erase bystanders.
        if (row.kind === "fansly.ws.frame.v1") shared.add(Number(row.id));
      }
    }
    // Capture precedes response indexing. A crash between those writes must
    // not hide returned fan data, and a retry after hot deletion must still
    // find encrypted parked/lake copies. Scan receipts in bounded pages.
    let cursor = 0;
    for (;;) {
      const receipts = await rows<{ id: string; payload: unknown }>(app, sql`
        select o.id::text,o.payload from ${sql.raw(source)} o
        where o.account_id in ${scope.pageIds} and o.kind='ofapi.action_response.v1' and o.id>${cursor}
        order by o.id limit 50
      `);
      for (const receipt of receipts) {
        const intentId = opaqueActionReceiptMatch(app, receipt.payload, scope.fanRef!);
        if (intentId) { candidates.add(Number(receipt.id)); actionIntentIds.add(intentId); }
      }
      if (receipts.length < 50) break;
      cursor = Number(receipts.at(-1)!.id);
    }
  }

  const inlineRaw = await rows<{ id: string }>(app, sql`
    select id::text as id from sync_raw_payloads
    where page_id in ${scope.pageIds}
      and response_payload is not null
      and ${payloadMatchPredSql(scope.fanRef!, sql.raw("response_payload"))}
  `);
  for (const row of inlineRaw) {
    rawPayloadIds.add(Number(row.id));
  }

  // G5 slice 3b: the CATALOG arm of the same subject match. An observation
  // whose catalog body carries the fan ref is fan material even if its inline
  // column does not say so. Today the two copies are identical by construction,
  // so this arm finds exactly what the inline arm above already found — and
  // that is the point of landing it now: after slice 3c nulls the inline
  // column it becomes the ONLY arm that can find these rows, and the erasure
  // will not have to change on the day the heap is rewritten. Scoped to
  // `account_id in pageIds` plus the page-less kinds, like the inline arm, so
  // the two planes reach the same envelopes and neither can quietly out-erase
  // the other.
  const pagelessEnvelopePred = pagelessFanObservationPredSql(scope, "o");
  const envelopeReach = pagelessEnvelopePred === null
    ? sql`o.account_id in ${scope.pageIds}`
    : sql`(o.account_id in ${scope.pageIds} or ${pagelessEnvelopePred})`;
  for (let offset = 0; offset < catalog.matches.length; offset += CATALOG_LINEAGE_BATCH) {
    const batch = catalog.matches.slice(offset, offset + CATALOG_LINEAGE_BATCH);
    const refs = sql.join(
      batch.map((match, index) =>
        index === 0
          ? sql`(${match.bucketMonth}::date, ${match.objectId}::bigint)`
          : sql`(${match.bucketMonth}, ${match.objectId})`
      ),
      sql`, `,
    );
    // Attached and parked partitions alike: a tiered pointer-only envelope has
    // no inline body for the payload arm to match, so this join is the only
    // way to find it (the lake's copies are joined in the lake block below).
    for (const source of obsSources) {
      const referencing = await rows<{ id: string; kind: string }>(app, sql`
        with target (bucket_month, object_id) as (values ${refs})
        select distinct o.id::text as id,o.kind
        from target t
        join ${sql.raw(source)} o
          on o.payload_bucket_month = t.bucket_month
         and o.payload_object_id = t.object_id
        where ${envelopeReach}
      `);
      for (const row of referencing) {
        candidates.add(Number(row.id));
        if (row.kind === "fansly.ws.frame.v1") shared.add(Number(row.id));
      }
    }
    const rawReferencing = await rows<{ id: string }>(app, sql`
      with target (bucket_month, object_id) as (values ${refs})
      select distinct r.id::text as id
      from target t
      join sync_raw_payloads r
        on r.payload_bucket_month = t.bucket_month
       and r.payload_object_id = t.object_id
      where r.page_id in ${scope.pageIds}
    `);
    for (const row of rawReferencing) {
      rawPayloadIds.add(Number(row.id));
    }
  }

  // Wave 2: REST-material lineage — observations that materially advanced
  // the fan's dm_message_archive rows (rest_material_observation_id), even
  // when the payload text match misses them. Collected BEFORE the hot
  // targets delete those rows (buildWork runs lineage first).
  const restLineage = await rows<{ id: string }>(app, sql`
    select distinct d.rest_material_observation_id::text as id
    from dm_message_archive d
    where d.rest_material_observation_id is not null
      and d.platform_account_id in ${scope.pageIds}
      and (d.fan_platform_user_id = ${scope.fanRef}
        or d.platform_conversation_id = ${scope.fanRef}
        or d.sender_platform_user_id = ${scope.fanRef})
  `);
  for (const row of restLineage) {
    candidates.add(Number(row.id));
  }

  // Lake-side lineage + payload matches.
  const eventFiles = lakeFiles.filter((file) => file.table === "domain_events");
  const obsFiles = lakeFiles.filter((file) => file.table === "observations");
  if (lakeFiles.length > 0) {
    await withDuckDb(async (run) => {
      for (const file of eventFiles) {
        const matched = await run(
          `SELECT id, observation_id FROM read_parquet('${duckdbEscape(file.parquetPath)}') `
          + `WHERE ${duckdbEventPred(scope)}`,
        );
        for (const row of matched) {
          eventIds.add(Number(row.id));
          candidates.add(Number(row.observation_id));
        }
      }
      for (const file of obsFiles) {
        for (const parquet of lakeObservationParquets(file)) {
          const matched = await run(
            `SELECT id FROM read_parquet('${duckdbEscape(parquet)}') `
            + `WHERE ${duckdbObservationPred(scope, [])}`,
          );
          for (const row of matched) {
            candidates.add(Number(row.id));
          }
          // The catalog arm, lake side: a tiered pointer-only row carries no
          // payload here, only its catalog reference.
          if (catalog.matches.length > 0 && await parquetHasCatalogRefs(run, parquet)) {
            for (let offset = 0; offset < catalog.matches.length; offset += CATALOG_LINEAGE_BATCH) {
              const batch = catalog.matches.slice(offset, offset + CATALOG_LINEAGE_BATCH);
              const referencing = await run(
                `SELECT DISTINCT p.id, p.kind FROM read_parquet('${duckdbEscape(parquet)}') p `
                + `JOIN (VALUES ${duckdbCatalogRefValues(batch)}) AS t(b, o) `
                + `ON p.payload_bucket_month = t.b AND p.payload_object_id = t.o `
                + `WHERE ${duckdbFanObservationReach(scope)}`,
              );
              for (const row of referencing) {
                candidates.add(Number(row.id));
                if (row.kind === "fansly.ws.frame.v1") shared.add(Number(row.id));
              }
            }
          }
          let cursor = 0;
          for (;;) {
            const receipts = await run(
              `SELECT id,kind,payload FROM read_parquet('${duckdbEscape(parquet)}') `
              + `WHERE account_id IN (${scope.pageIds.join(",")}) AND kind IN ('ofapi.action_response.v1','fansly.ws.frame.v1') AND id>${cursor} ORDER BY id LIMIT 50`,
            );
            for (const receipt of receipts) {
              if ([scope.fanRef!, ...scope.fanGroupIds].some((ref) => fanslyWsCaptureContainsSubject(receipt.payload, ref))) {
                candidates.add(Number(receipt.id)); shared.add(Number(receipt.id));
              }
              if (receipt.kind !== "ofapi.action_response.v1") continue;
              const intentId = opaqueActionReceiptMatch(app, receipt.payload, scope.fanRef!);
              if (intentId) { candidates.add(Number(receipt.id)); actionIntentIds.add(intentId); }
            }
            if (receipts.length < 50) break;
            cursor = Number(receipts.at(-1)!.id);
          }
        }
      }

      // Shared guard, lake side.
      if (candidates.size > 0) {
        const idList = [...candidates].join(", ");
        for (const file of eventFiles) {
          const others = await run(
            `SELECT DISTINCT observation_id FROM read_parquet('${duckdbEscape(file.parquetPath)}') `
            + `WHERE observation_id IN (${idList}) AND NOT COALESCE((${duckdbEventPred(scope)}), FALSE)`,
          );
          for (const row of others) {
            shared.add(Number(row.observation_id));
          }
        }
      }
    });
  }

  // Shared guard, hot + parked side.
  if (candidates.size > 0) {
    for (const source of eventSources) {
      const others = await rows<{ observation_id: string }>(app, sql`
        select distinct observation_id::text as observation_id from ${sql.raw(source)}
        where observation_id in ${[...candidates]} and not coalesce((${eventPredSql(scope)}), false)
      `);
      for (const row of others) {
        shared.add(Number(row.observation_id));
      }
    }
  }

  return {
    eventIds: [...eventIds],
    eraseObsIds: [...candidates].filter((id) => !shared.has(id)),
    sharedObsIds: [...shared],
    rawPayloadIds: [...rawPayloadIds],
    actionIntentIds: [...actionIntentIds],
  };
}

// ---------------------------------------------------------------------------
// Hot targets

interface WorkTarget extends ErasureTarget {
  /** Executes the target inside the erasure transaction; returns rows hit.
   * Absent for cascade (count-only) and lake targets. */
  run?: (tx: Db["db"]) => Promise<number>;
}

async function execCount(tx: Db["db"], query: SQL): Promise<number> {
  const result = await tx.execute(query);
  return Number((result as { rowCount?: number | null }).rowCount ?? 0);
}

/** Non-cascade FKs to fans need a curated stance; an unmapped one means a
 * new table joined the fan graph without an erasure decision — fail loudly. */
const FAN_FK_CURATED = new Set(["transactions", "page_dm_threads", "page_fan_identities", "fan_earnings_stats", "fan_links", "custom_orders", "custom_findings", "payment_reversals"]);

/** How the fan-scope plan reaches a fan-ref column's row. */
export type FanRefErasureReach =
  /** A predicate in `fanHotTargets` matches THIS column by name. */
  | "predicate"
  /** No predicate names the column; the row dies with its parent through an
   *  ON DELETE CASCADE the plan counts as its own target. */
  | "cascade";

export interface FanRefErasureColumn {
  /** `table.column`, exactly as `information_schema.columns` reports it. */
  column: string;
  /** The `ErasureTarget.target` in the FAN-scope plan that reaches it. */
  target: string;
  reach: FanRefErasureReach;
}

/**
 * §9.3 — the COLUMN-level census of fan references the fan-scope plan reaches.
 *
 * Erasure targets carry only a table name, so a table-scoped ratchet answers
 * the wrong question: `media_orders` being in the plan says nothing about
 * whether a NEW fan-ref column on `media_orders` is in any predicate. Under-
 * erasure is silent by nature — the run reports success and the fan's rows
 * stay — so the claim has to be made per column, where a reviewer can check it
 * against the predicates a few dozen lines below.
 *
 * Every entry is a promise a reader can verify by opening `fanHotTargets`.
 * `tests/erasure-fan-ref-columns.integration.test.ts` discovers the real
 * columns from `information_schema` and requires each one to appear here (with
 * a target the plan actually emits) or in that test's justified-exception list.
 */
export const FAN_REF_ERASURE_COLUMNS: readonly FanRefErasureColumn[] = [
  { column: "follower_outreach_attempts.fan_ref", target: "follower_outreach_attempts", reach: "predicate" },
  // chat-extension greeting lease and send custody (0241): clientClaimPred,
  // `page_id in the platform's pages and fan_ref = ref`, on each table.
  { column: "client_send_custody.fan_ref", target: "client_send_custody", reach: "predicate" },
  { column: "client_greetings.fan_ref", target: "client_greetings", reach: "predicate" },
  // The greetings a later subscription replaced (0455): the same predicate, deleted before their parent.
  { column: "client_greetings_superseded.fan_ref", target: "client_greetings_superseded", reach: "predicate" },
  { column: "client_fan_leases.fan_ref", target: "client_fan_leases", reach: "predicate" },
  // Who sent each outgoing message (0286): its own predicate, `page_id in the
  // platform's pages and (fan_ref = ref or conversation_ref = ref)`.
  { column: "client_send_attributions.fan_ref", target: "client_send_attributions", reach: "predicate" },
  { column: "client_note_attributions.fan_ref", target: "client_note_attributions", reach: "predicate" },
  // A question to whoever decides (0418): teamQuestionPred, `page_id in the platform's pages and fan_platform_user_id = ref`.
  { column: "team_questions.fan_platform_user_id", target: "team_questions", reach: "predicate" },
  // «Рассылки» (0346): every row names its fan by `fan_id` too (NOT NULL, ON
  // DELETE CASCADE), so the fans-row delete carries them; the plan counts them.
  { column: "client_outreach_fans.fan_ref", target: "client_outreach_fans", reach: "cascade" },
  // Only the two earnings endpoint planes use subject_ref as a fan reference.
  { column: "subject_refresh_state.subject_ref", target: "subject_refresh_state", reach: "predicate" },
  // dmArchivePred: `fan_platform_user_id = ref or platform_conversation_id = ref
  // or sender_platform_user_id = ref`.
  { column: "dm_message_archive.fan_platform_user_id", target: "dm_message_archive", reach: "predicate" },
  { column: "dm_message_archive.sender_platform_user_id", target: "dm_message_archive", reach: "predicate" },
  // tipContextPred: `sender_platform_user_id = ref or receiver… or conversation…`.
  {
    column: "transaction_tip_contexts.sender_platform_user_id",
    target: "transaction_tip_contexts",
    reach: "predicate",
  },
  // creatorPostTipPred — the precedent this whole ratchet exists for: it had to
  // be hand-added, and nothing would have noticed its absence.
  {
    column: "creator_post_tips.tip_sender_platform_user_id",
    target: "creator_post_tips",
    reach: "predicate",
  },
  // WP-F0(b) media plane (0130). Both are TEXT refs with no FK to `fans`.
  { column: "media_orders.buyer_platform_user_id", target: "media_orders", reach: "predicate" },
  {
    column: "message_media_offers.fan_platform_user_id",
    target: "message_media_offers",
    reach: "predicate",
  },
  // No predicate names this column, and none should: a DM message is reachable
  // only through its thread, and `page_dm_messages.conversation_id` FKs
  // `page_dm_threads` ON DELETE CASCADE. The plan carries `page_dm_messages` as
  // an explicit `action: "cascade"` target with its own row count, so the rows
  // are erased and reported — just not by a predicate on this column.
  { column: "page_dm_messages.sender_platform_user_id", target: "page_dm_messages", reach: "cascade" },
  // Fansly live overlay (0226): the socket's sender of a provisional message.
  // dmLivePred: `sender_platform_user_id = ref or platform_conversation_id in
  // the fan's chats or the row came from an erased observation`.
  { column: "dm_live_messages.sender_platform_user_id", target: "dm_live_messages", reach: "predicate" },
  // WP-F2 engagement core (0134). Both are TEXT refs with no FK to `fans`.
  //
  // Captured Fansly purchase/follow/subscription rows name the fan in
  // correlation_group_ref; correlation_ref names the purchased media/bundle
  // or another creator-owned subject. Code 3002 is the documented exception:
  // its follower id uses correlation_ref.
  {
    column: "platform_notifications.correlation_ref",
    target: "platform_notifications",
    reach: "predicate",
  },
  {
    column: "platform_notifications.correlation_group_ref",
    target: "platform_notifications",
    reach: "predicate",
  },
  // `post_likes.liker_platform_user_id` IS the fan, always. The table is EMPTY
  // on Fansly today ([E4]) and the OF webhook is its only writer — which is
  // exactly why it is declared now: a table that arrives empty arrives without
  // its erasure predicate tested, and by the time it fills nobody remembers.
  {
    column: "post_likes.liker_platform_user_id",
    target: "post_likes",
    reach: "predicate",
  },
  // WP-F5 comment archive (0138). A TEXT ref with no FK to `fans`, like every
  // other entry on this list, and the one that carries the fan's own WORDS: a
  // comment row holds `text_plain` verbatim, so an under-erasure here leaves
  // the fan quoted on the page after they asked to be forgotten. The predicate
  // is exact — `author_ref` IS the fan on every row, with none of
  // `platform_notifications.correlation_ref`'s ambiguity, because a comment
  // always has exactly one author and it is never the creator's own content.
  {
    column: "post_comments.author_ref",
    target: "post_comments",
    reach: "predicate",
  },
  // Desktop media images (0210). On OnlyFans the chat id IS the fan's user id,
  // and a locator's signed URL was observed in (and names) that fan's chat.
  {
    column: "ofapi_media_locators.fan_platform_user_id",
    target: "ofapi_media_locators",
    reach: "predicate",
  },
  {
    column: "ofapi_media_links.fan_platform_user_id",
    target: "ofapi_media_links",
    reach: "predicate",
  },
  // AI media describer (0212). A link names the fan of the conversation it was
  // seen in; a description names the fan who sent the file.
  {
    column: "ai_media_description_links.fan_platform_user_id",
    target: "ai_media_description_links",
    reach: "predicate",
  },
  {
    column: "ai_media_descriptions.fan_platform_user_id",
    target: "ai_media_descriptions",
    reach: "predicate",
  },
  // Fansly Sync Engine history requests (0232): a fan of a request, as given
  // or as the chat's partner. historyItemPred: `fan_platform_user_id = ref or
  // conversation_ref in the fan's chats or the input names the fan`.
  {
    column: "history_request_items.fan_platform_user_id",
    target: "history_request_items",
    reach: "predicate",
  },
];

/** How a fan's erasure treats a column of Hub's work objects that can hold words. */
export type FanTextErasureStance =
  /** A fan-scope target clears it, or rewrites it to a neutral form, on the rows about the fan (`target`). */
  | "cleared"
  /** It holds no words about a fan: an enum or a state, an id or a key, a message reference, a team member, sums. */
  | "no_words"
  /** Words that can name a fan on a row tied to no fan: outside the fan scope, and the reason says what reaches it. */
  | "unlinked";

export interface FanTextErasureColumn {
  /** `table.column`, exactly as `information_schema.columns` reports it. */
  column: string;
  stance: FanTextErasureStance;
  /** The `ErasureTarget.target` of the FAN-scope plan that clears it (stance `cleared` only). */
  target?: string;
  why: string;
}

/**
 * The work objects about a sale (0382 matters and history, 0400 shift reports, 0404 claims and decisions, 0399 and 0436
 * custom orders), whose every column of text or JSON is accounted for in `FAN_TEXT_ERASURE_COLUMNS`. Words have no
 * column shape a pattern could find (the fan-ref ratchet above hunts ids), so the census is by table: a new text column
 * on one of these tables fails `tests/erasure-fan-ref-columns.integration.test.ts` until it is listed here with its
 * stance.
 */
export const FAN_TEXT_ERASURE_TABLES = [
  "matters",
  "object_events",
  "sale_claims",
  "sale_owner_decisions",
  "off_platform_sales",
  "shift_handins",
  "shift_handin_marks",
  "shift_handin_versions",
  // The «Отчёт» board (0412): what «Сдать смену» records, and Gengar's cards on it.
  "shift_handin_candidates",
  "shift_handin_proposals",
  // Custom orders (0399, 0436): the order, a trace of a custom with no order (a sale of the fan among them), and the
  // sales and messages a person took off an order.
  "custom_orders",
  "custom_findings",
  "custom_order_rejections",
  // Chargeback/refund clawbacks (0456): no free-text notes (optional notes go only to `object_events`).
  "reversal_deductions",
  "pot_charge_absorptions",
] as const;

const ENUM = "an enum the table's CHECK holds to its list";
const OFF_PLATFORM_UNLINKED = "«мимо площадки» is money a person says came past the platform, from someone named in "
  + "their own words (a Telegram name, a card holder): no row ties it to a fan, and a name there lives in another "
  + "namespace than a platform login, so equality with one would be a guess. Not in the fan scope; a page's erasure "
  + "deletes the confirmed ones counted on the page (`off_platform_sales` by `page_id`).";

export const FAN_TEXT_ERASURE_COLUMNS: readonly FanTextErasureColumn[] = [
  // Matters (0382). The fan's: the object is his sale, a claim or a decision on it, his custom order, or he himself.
  { column: "matters.reason_key", stance: "no_words", why: "the writer's key to find its finding again (`<kind>:<id>`); rewriting it would break the writer's latch and open a second matter" },
  { column: "matters.kind", stance: "no_words", why: "the kind's dotted words" },
  { column: "matters.source", stance: "no_words", why: ENUM },
  { column: "matters.state", stance: "no_words", why: ENUM },
  { column: "matters.closed_how", stance: "no_words", why: ENUM },
  { column: "matters.title", stance: "cleared", target: "matters", why: "the server's own title keeps its words before the colon (who, what kind), the rest becomes «фан стёрт»; another writer's title is replaced whole" },
  { column: "matters.object_type", stance: "no_words", why: "the object's type" },
  { column: "matters.object_id", stance: "no_words", why: "the object's id" },
  { column: "matters.owner_role", stance: "no_words", why: ENUM },
  { column: "matters.evidence", stance: "cleared", target: "matters", why: "the server's evidence loses its words (`WORK_TEXT_KEYS`) and keeps ids, sums and times; another writer's evidence is emptied" },
  { column: "matters.link", stance: "cleared", target: "matters", why: "the server's link is a path of ids and stays; another writer's link goes" },
  // Object events (0382): the history of the fan's matters and objects. An order's own history is the custom orders block's.
  { column: "object_events.object_type", stance: "no_words", why: "the object's type" },
  { column: "object_events.object_id", stance: "no_words", why: "the object's id" },
  { column: "object_events.event", stance: "no_words", why: "the event's dotted words" },
  { column: "object_events.door", stance: "no_words", why: ENUM },
  { column: "object_events.changes", stance: "cleared", target: "object_events", why: "a comment's text and a closing's note go (`WORK_TEXT_KEYS`); the event row, who, when and through which door stay" },
  // Claims (0404) on the fan's sales, and the ledger's questions about him not tied to a sale.
  { column: "sale_claims.kind", stance: "no_words", why: ENUM },
  { column: "sale_claims.statement", stance: "no_words", why: ENUM },
  { column: "sale_claims.claimant_note", stance: "cleared", target: "sale_claims", why: "the claimant's line of why" },
  { column: "sale_claims.state", stance: "no_words", why: ENUM },
  { column: "sale_claims.answer", stance: "no_words", why: ENUM },
  { column: "sale_claims.answer_note", stance: "cleared", target: "sale_claims", why: "the other side's line of why" },
  { column: "sale_claims.answer_door", stance: "no_words", why: ENUM },
  { column: "sale_claims.answer_ref", stance: "no_words", why: "the reference of the Telegram message an answer «со слов» came in" },
  { column: "sale_claims.escalated_why", stance: "no_words", why: ENUM },
  { column: "sale_claims.question", stance: "cleared", target: "sale_claims", why: "the ledger question's words" },
  { column: "sale_claims.who_text", stance: "cleared", target: "sale_claims", why: "the ledger's free words of who; the people it named are claimant_user_id and side_user_id" },
  { column: "sale_claims.ledger_ref", stance: "cleared", target: "sale_claims", why: "the ledger's fan, name, note and answer go (`LEDGER_FAN_KEYS`); page, sale reference, sum and times stay" },
  // A question the agent asks «со слов» (0408): who it is asked of and the message it came in stay, its words go.
  { column: "sale_claims.asked_of", stance: "no_words", why: ENUM },
  { column: "sale_claims.source_link", stance: "no_words", why: "the link of the team's own Telegram message the question was recorded from" },
  { column: "sale_claims.answer_text", stance: "cleared", target: "sale_claims", why: "the words a question was answered with" },
  { column: "sale_claims.close_note", stance: "cleared", target: "sale_claims", why: "the line of why a question was closed" },
  // The owner's decisions (0404) on the fan's sales, and the ledger's decisions about him not tied to a sale.
  { column: "sale_owner_decisions.kind", stance: "no_words", why: ENUM },
  { column: "sale_owner_decisions.shares", stance: "no_words", why: "the team's shares: user ids and percents" },
  { column: "sale_owner_decisions.pot", stance: "no_words", why: "a pot's slug" },
  { column: "sale_owner_decisions.outcome", stance: "no_words", why: ENUM },
  { column: "sale_owner_decisions.rule_home", stance: "no_words", why: "the rule's home of the sale when it was decided" },
  { column: "sale_owner_decisions.note", stance: "cleared", target: "sale_owner_decisions", why: "the owner's why" },
  { column: "sale_owner_decisions.said_by", stance: "no_words", why: "who of the team said it, as the ledger wrote" },
  { column: "sale_owner_decisions.source", stance: "no_words", why: ENUM },
  { column: "sale_owner_decisions.ledger_ref", stance: "cleared", target: "sale_owner_decisions", why: "as sale_claims.ledger_ref" },
  { column: "sale_owner_decisions.state", stance: "no_words", why: ENUM },
  { column: "sale_owner_decisions.source_link", stance: "no_words", why: "the link of the team's own Telegram message the decision was recorded from (0408)" },
  { column: "sale_owner_decisions.cancel_note", stance: "cleared", target: "sale_owner_decisions", why: "the line of why a decision was cancelled (0408)" },
  // «Мимо площадки» (0400, 0404).
  { column: "off_platform_sales.from_whom", stance: "unlinked", why: OFF_PLATFORM_UNLINKED },
  { column: "off_platform_sales.what_for", stance: "unlinked", why: OFF_PLATFORM_UNLINKED },
  { column: "off_platform_sales.state", stance: "no_words", why: ENUM },
  { column: "off_platform_sales.decided_note", stance: "unlinked", why: OFF_PLATFORM_UNLINKED },
  // Shift reports (0400).
  { column: "shift_handins.state", stance: "no_words", why: ENUM },
  { column: "shift_handins.comment", stance: "unlinked", why: "the shift's comment for the next shift and the owner: about the whole shift, tied to no sale and no fan" },
  { column: "shift_handins.model_comments", stance: "unlinked", why: "each model's own comment for the next shift (0432), as shift_handins.comment: about the shift on that model's pages, tied to no sale and no fan" },
  { column: "shift_handin_marks.statement", stance: "no_words", why: ENUM },
  { column: "shift_handin_marks.note", stance: "cleared", target: "shift_handin_marks", why: "the person's note on the fan's sale" },
  { column: "shift_handin_versions.door", stance: "no_words", why: ENUM },
  { column: "shift_handin_versions.telegram_message_ref", stance: "no_words", why: "the reference of the agent's message «со слов»" },
  { column: "shift_handin_versions.pages", stance: "no_words", why: "the pages' labels and sums" },
  { column: "shift_handin_versions.lines", stance: "cleared", target: "shift_handin_versions", why: "the note of a line on the fan's sale, the one change the version's trigger lets the erasure make (`SHIFT_HANDIN_LINES_ERASURE`)" },
  { column: "shift_handin_versions.off_platform", stance: "unlinked", why: OFF_PLATFORM_UNLINKED },
  { column: "shift_handin_versions.comment", stance: "unlinked", why: "as shift_handins.comment, frozen in the version" },
  { column: "shift_handin_versions.model_comments", stance: "unlinked", why: "as shift_handins.model_comments, frozen in the version" },
  { column: "shift_handin_versions.rule_version", stance: "no_words", why: "the rule's version" },
  { column: "shift_handin_versions.made_for", stance: "no_words", why: "why the system made it: a kind, ids and an outcome" },
  // The «Отчёт» board (0412).
  { column: "shift_handins.phase", stance: "no_words", why: ENUM },
  { column: "shift_handins.fixing_from", stance: "no_words", why: ENUM },
  { column: "sale_claims.origin", stance: "no_words", why: ENUM },
  { column: "shift_handin_candidates.door", stance: "no_words", why: ENUM },
  { column: "shift_handin_candidates.telegram_message_ref", stance: "no_words", why: "the reference of the agent's message «со слов»" },
  { column: "shift_handin_candidates.pages", stance: "no_words", why: "the pages' labels and sums" },
  { column: "shift_handin_candidates.lines", stance: "cleared", target: "shift_handin_candidates", why: "the note of a line on the fan's sale, as a version's (`SHIFT_HANDIN_LINES_ERASURE`: the candidate's trigger lets the same change through)" },
  { column: "shift_handin_candidates.off_platform", stance: "unlinked", why: OFF_PLATFORM_UNLINKED },
  { column: "shift_handin_candidates.comment", stance: "unlinked", why: "as shift_handins.comment, frozen in the candidate" },
  { column: "shift_handin_candidates.model_comments", stance: "unlinked", why: "as shift_handins.model_comments, frozen in the candidate" },
  { column: "shift_handin_candidates.rule_version", stance: "no_words", why: "the rule's version" },
  { column: "shift_handin_candidates.hub_check", stance: "no_words", why: "Hub's check per page: labels, states, counts and sums" },
  { column: "shift_handin_proposals.kind", stance: "no_words", why: ENUM },
  { column: "shift_handin_proposals.from_word", stance: "no_words", why: ENUM },
  { column: "shift_handin_proposals.to_word", stance: "no_words", why: ENUM },
  { column: "shift_handin_proposals.state", stance: "no_words", why: ENUM },
  { column: "shift_handin_proposals.note", stance: "cleared", target: "shift_handin_proposals", why: "the comment Gengar proposed on the fan's sale" },
  { column: "shift_handin_proposals.why", stance: "cleared", target: "shift_handin_proposals", why: "Gengar's words of why, read from the fan's chat" },
  { column: "shift_handin_proposals.message_refs", stance: "cleared", target: "shift_handin_proposals", why: "the references of the fan's messages Gengar read" },
  // Custom orders (0399, 0436): the order stays and loses what names the fan and his words; the marks stay.
  { column: "custom_orders.buyer", stance: "cleared", target: "custom_orders", why: "the buyer as the card names him (a link or a name)" },
  { column: "custom_orders.conversation_ref", stance: "cleared", target: "custom_orders", why: "the fan's chat on the page" },
  { column: "custom_orders.card", stance: "cleared", target: "custom_orders", why: "the card's fields in his words go (`CUSTOM_CARD_FAN_TEXTS`); the price, the length, the face and the parts stay" },
  { column: "custom_orders.state", stance: "no_words", why: ENUM },
  { column: "custom_orders.state_note", stance: "cleared", target: "custom_orders", why: "a refusal's reason, what a revision or a partial delivery is about: free text about the fan's order" },
  { column: "custom_orders.state_ref", stance: "no_words", why: "the link of the model's group's Telegram message the state comes from" },
  { column: "custom_orders.given_message_ref", stance: "no_words", why: "the page's platform message that carried the files: an id" },
  { column: "custom_orders.origin", stance: "no_words", why: ENUM },
  { column: "custom_orders.contentops_ref", stance: "no_words", why: "ContentOps' order reference (`<model>/<id>`)" },
  { column: "custom_orders.source_text", stance: "cleared", target: "custom_orders", why: "the card's whole text as posted in Telegram" },
  { column: "custom_orders.parts_done", stance: "no_words", why: "the parts ready: video, photos" },
  { column: "custom_orders.person_fields", stance: "no_words", why: "the names of the card's fields a person edited" },
  { column: "custom_orders.paid_word", stance: "cleared", target: "custom_orders", why: "the owner's note goes; the word's kind, who and when stay (the order stays paid by it)" },
  { column: "custom_orders.hold_reason", stance: "cleared", target: "custom_orders", why: "its words become «фан стёрт»: the order stays on hold, the reason goes" },
  { column: "custom_orders.fan_asked_ref", stance: "no_words", why: "the platform id of the fan's message «where is it» (as given_message_ref, an id)" },
  { column: "custom_orders.issue", stance: "cleared", target: "custom_orders", why: "the agent's sentence becomes «фан стёрт»: the issue stands, its words go" },
  { column: "custom_orders.sent_message_ref", stance: "no_words", why: "the page's platform message that carried the files, not bought yet: an id" },
  // A trace of a custom with no order (0436): its source, status, sums and times stay; the fan, the quote and the
  // reference of his chat go.
  { column: "custom_findings.source", stance: "no_words", why: ENUM },
  { column: "custom_findings.ref", stance: "cleared", target: "custom_findings", why: "a reference into the fan's chat (`fan_chat`) becomes `erased:<id>`; a sale's id, a Telegram link of the team's chats and a report line stay" },
  { column: "custom_findings.quote", stance: "cleared", target: "custom_findings", why: "the words the finding quotes" },
  { column: "custom_findings.status", stance: "no_words", why: ENUM },
  { column: "custom_findings.dismiss_reason", stance: "no_words", why: ENUM },
  // Undo remembered (0436): which sale or message a person took off an order.
  { column: "custom_order_rejections.kind", stance: "no_words", why: ENUM },
  { column: "custom_order_rejections.ref", stance: "no_words", why: "the sale's id or the platform message's id" },
  // Chargeback/refund clawbacks (0456): enum columns only, zero fan words (notes live in `object_events`).
  { column: "reversal_deductions.target", stance: "no_words", why: ENUM },
  { column: "reversal_deductions.state", stance: "no_words", why: ENUM },
  { column: "reversal_deductions.cancelled_reason", stance: "no_words", why: ENUM },
  { column: "pot_charge_absorptions.released_reason", stance: "no_words", why: ENUM },
];

/** The words Hub's writers put in a matter's evidence and in an object event's changes: a person's note (a claim's
 *  evidence, a matter's closing), a comment's text, a ledger question, or a legacy fanRef. The rest there is ids, sums, states and times. */
const WORK_TEXT_KEYS = ["note", "text", "question", "fanRef"] as const;
/** What a ledger record carried over (sale-claims-import.ts) says of its fan: his ref and name, its note, its answer. */
const LEDGER_FAN_KEYS = ["fanRef", "fanName", "note", "answer"] as const;
/** The words a matter about an erased fan says instead of him. */
const MATTER_FAN_ERASED = "фан стёрт";
/** The title of a matter about an erased fan that Hub's server did not write (its words are not Hub's to keep). */
const MATTER_ERASED_TITLE = "Дело о стёртом фане";

/**
 * The one change a handed-in version takes (0407_shift_handin_erasure.sql): its trigger lets an UPDATE through only
 * while this transaction-local setting is on, and then only one that clears notes inside `lines` — every other column,
 * every line's other fields and the lines' count unchanged. The fan scope sets it around its own statement.
 */
export const SHIFT_HANDIN_LINES_ERASURE = { setting: "agency_hub.erasure", value: "shift_handin_lines" } as const;

const textArray = (keys: readonly string[]) => sql`array[${sql.join(keys.map((key) => sql`${key}`), sql`, `)}]::text[]`;

async function fanHotTargets(app: Db, scope: ResolvedScope, _lineage: LedgerLineage): Promise<WorkTarget[]> {
  const ref = scope.fanRef!;
  const fanId = scope.fanId ?? -1;
  const targets: WorkTarget[] = [];
  const wsReceiptPred = _lineage.eraseObsIds.length
    ? sql`observation_id in ${_lineage.eraseObsIds}` : sql`false`;
  const wsHintGroups = await app.db.execute<{ group_ref: string }>(sql`
    select distinct group_ref from fansly_ws_hint_receipts where ${wsReceiptPred} and group_ref is not null
  `);
  const wsGroupRefs = [...new Set([...scope.fanGroupIds, ref, ...wsHintGroups.rows.map(row => row.group_ref)])];
  const wsHintReceiptPred = sql`page_id in ${scope.pageIds} and (${wsReceiptPred} or group_ref in ${wsGroupRefs})`;
  targets.push({
    plane: "hot", target: "fansly_ws_hint_receipts", action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from fansly_ws_hint_receipts where ${wsHintReceiptPred}`),
    run: (tx) => execCount(tx, sql`delete from fansly_ws_hint_receipts where ${wsHintReceiptPred}`),
  });
  targets.push({
    plane: "hot", target: "fansly_ws_decode_receipts", action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from fansly_ws_decode_receipts where ${wsReceiptPred}`),
    run: (tx) => execCount(tx, sql`delete from fansly_ws_decode_receipts where ${wsReceiptPred}`),
  });
  // The live overlay holds the fan's words and the creator's replies in the
  // fan's chats, including chats only the socket has named (resolveScope adds
  // them to fanGroupIds), and every row an erased frame produced.
  const dmLiveObservationPred = _lineage.eraseObsIds.length
    ? sql`or source_observation_id in ${_lineage.eraseObsIds} or delete_observation_id in ${_lineage.eraseObsIds}`
    : sql``;
  const dmLivePred = sql`page_id in ${scope.pageIds} and (
    sender_platform_user_id = ${ref} or platform_conversation_id in ${wsGroupRefs} ${dmLiveObservationPred})`;
  targets.push({
    plane: "hot", target: "dm_live_messages", action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from dm_live_messages where ${dmLivePred}`),
    run: (tx) => execCount(tx, sql`delete from dm_live_messages where ${dmLivePred}`),
  });

  // Dispatch custody has no scheduled expiry, but explicit erasure reaches
  // its native fan/message identifiers even without a projected fans row.
  const outreachPred = sql`platform_account_id in ${scope.pageIds} and fan_ref = ${ref}`;
  targets.push({
    plane: "hot", target: "follower_outreach_attempts", action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from follower_outreach_attempts where ${outreachPred}`),
    run: tx => execCount(tx, sql`delete from follower_outreach_attempts where ${outreachPred}`),
  });
  // chat-extension custody, greeting and lease (0241) never expire either.
  // Custody first: it references the lease it was checked against. The greetings a later
  // subscription replaced (0455) before the greeting row they hang off: its delete would cascade
  // them, and the plan counts what it deletes itself.
  const clientClaimPred = sql`page_id in ${scope.pageIds} and fan_ref = ${ref}`;
  for (const table of ["client_send_custody", "client_greetings_superseded", "client_greetings", "client_fan_leases"] as const) {
    targets.push({
      plane: "hot", target: table, action: "delete",
      rows: await countOf(app, sql`select count(*)::text as n from ${sql.raw(table)} where ${clientClaimPred}`),
      run: tx => execCount(tx, sql`delete from ${sql.raw(table)} where ${clientClaimPred}`),
    });
  }

  // Who sent each outgoing message (0286): a fan's sends name the fan, and on a
  // platform whose chats have ids of their own, the chat.
  const sendAttributionPred = sql`page_id in ${scope.pageIds} and (fan_ref = ${ref} or conversation_ref = ${ref})`;
  // The shift book (0469) counted those sends in its sender's work: each of their days of the sender is computed live
  // from now on (the days are marked before the sends go).
  const sendDays = sql`select distinct d.day, a.user_id from client_send_attributions a
    cross join lateral (values (((a.observed_at - interval '2 hours') at time zone 'Europe/Moscow')::date),
      ((a.observed_at at time zone 'Europe/Moscow')::date), (((a.observed_at + interval '1 hour') at time zone 'Europe/Moscow')::date)) as d(day)
    where a.page_id in ${scope.pageIds} and (a.fan_ref = ${ref} or a.conversation_ref = ${ref})`;
  targets.push({
    plane: "hot", target: "shift_book_dirty_days", action: "rewrite",
    rows: await countOf(app, sql`select count(*)::text as n from (${sendDays}) x`),
    run: tx => execCount(tx, sql`insert into shift_book_dirty_days (day, user_id, reason)
      select day, user_id, 'erasure' from (${sendDays}) x on conflict (day, user_id) do nothing`),
  });
  targets.push({
    plane: "hot", target: "client_send_attributions", action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from client_send_attributions where ${sendAttributionPred}`),
    run: tx => execCount(tx, sql`delete from client_send_attributions where ${sendAttributionPred}`),
  });

  // Who wrote each Fansly note (0324): a fan's note writes name the fan.
  const noteAttributionPred = sql`page_id in ${scope.pageIds} and fan_ref = ${ref}`;
  targets.push({
    plane: "hot", target: "client_note_attributions", action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from client_note_attributions where ${noteAttributionPred}`),
    run: tx => execCount(tx, sql`delete from client_note_attributions where ${noteAttributionPred}`),
  });

  // A question to whoever decides about the fan (0418): who asked, when, what kind and the answer stay; the fan and the
  // words about him go.
  const teamQuestionPred = sql`page_id in ${scope.pageIds} and fan_platform_user_id = ${ref}`;
  targets.push({
    plane: "hot", target: "team_questions", action: "anonymize",
    rows: await countOf(app, sql`select count(*)::text as n from team_questions where ${teamQuestionPred}`),
    run: tx => execCount(tx, sql`update team_questions set fan_platform_user_id = null, fan_name = null, text = ${PEOPLE_MESSAGE_ERASED_TEXT},
      answer_text = case when answer_text is null then null else ${PEOPLE_MESSAGE_ERASED_TEXT} end where ${teamQuestionPred}`),
  });

  // «Рассылки» (0346): the fan's versions, words and sends go with his fans row
  // (the cascade below); his place in the order of the page's outreaches goes
  // here (the window's own settings are opaque to Hub and go with the
  // outreach, at most 90 days after its last change).
  const outreachOrderPred = sql`page_id in ${scope.pageIds} and fan_order @> array[${ref}]::text[]`;
  targets.push({
    plane: "hot", target: "client_outreaches", action: "anonymize",
    rows: await countOf(app, sql`select count(*)::text as n from client_outreaches where ${outreachOrderPred}`),
    run: tx => execCount(tx, sql`update client_outreaches set fan_order = array_remove(fan_order, ${ref}::text) where ${outreachOrderPred}`),
  });

  // Fansly Sync Engine (0228). Work and attempts name the fan by subject — a
  // thread's work by the fan's chat (group id), fan work (`fan-profiles.*`) by
  // the fan id — and carry fan ids inside their request parameters
  // (`/account?ids=` batches, `correlationAccountId=` of fan earnings) and the
  // work's cursor, goal, proof or result. Erasure outranks the evidence
  // retention of attempts.
  // The fan's DM threads, resolved BEFORE those threads (and their messages)
  // are deleted, so message-keyed children can still be matched through them.
  const threadPred = sql`t.platform_account_id in ${scope.pageIds}
    and (t.fan_id = ${fanId} or t.platform_conversation_id = ${ref})`;
  const syncWorkPred = sql`page_id in ${scope.pageIds} and (subject in ${wsGroupRefs}
    or ${fanRefTextMatchSql(ref, sql.raw("jsonb_build_array(params, cursor, goal, proof, result)"))})`;
  targets.push({
    plane: "hot", target: "sync_work", action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from sync_work where ${syncWorkPred}`),
    run: async (tx) => {
      // Lock order (design §3.7: page_dm_threads before sync_work): the fan's
      // chats are taken before their work rows, as a history intake takes
      // the chats its fans reference before the chats' work. The chats
      // themselves are deleted further down.
      await tx.execute(sql`select t.id from page_dm_threads t where ${threadPred} order by t.id for update of t`);
      return execCount(tx, sql`delete from sync_work where ${syncWorkPred}`);
    },
  });
  const syncAttemptPred = sql`page_id in ${scope.pageIds} and (subject in ${wsGroupRefs}
    or ${fanRefTextMatchSql(ref, sql.raw("request"))})`;
  targets.push({
    plane: "hot", target: "sync_attempts", action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from sync_attempts where ${syncAttemptPred}`),
    run: tx => execCount(tx, sql`delete from sync_attempts where ${syncAttemptPred}`),
  });
  // History requests (0232): the fan's items — given by fan id, or by a chat
  // (conversation ref, chat URL) of the fan. The request row keeps only
  // digests and counts, and is settled again: a request whose last open fan
  // was this one is done now — nothing else would reach it (every settling
  // path finds a request through an open fan, and the chat's work is gone).
  // Requests before items (§3.7).
  const historyItemPred = sql`page_id in ${scope.pageIds} and (fan_platform_user_id = ${ref}
    or conversation_ref in ${wsGroupRefs} or input_ref in ${wsGroupRefs} or ${fanRefTextMatchSql(ref, sql.raw("input_ref"))})`;
  targets.push({
    plane: "hot", target: "history_request_items", action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from history_request_items where ${historyItemPred}`),
    run: async (tx) => {
      const requests = await tx.execute<{ id: string }>(sql`
        select r.id::text as id
          from history_requests r
         where r.id in (select request_id from history_request_items where ${historyItemPred})
         order by r.id
           for update of r`);
      const erased = await execCount(tx, sql`delete from history_request_items where ${historyItemPred}`);
      await refreshHistoryRequestCompletion(tx as unknown as Database, requests.rows.map((row) => Number(row.id)));
      return erased;
    },
  });

  targets.push({
    plane: "hot",
    target: "sync_raw_payloads",
    action: "delete",
    rows: _lineage.rawPayloadIds.length,
    run: (tx) => _lineage.rawPayloadIds.length === 0
      ? Promise.resolve(0)
      : execCount(tx, sql`delete from sync_raw_payloads where id in ${_lineage.rawPayloadIds}`),
  });

  targets.push({
    plane: "hot", target: "ofapi_read_snapshots", action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from ofapi_read_snapshots where page_id in ${scope.pageIds} and ${payloadMatchPredSql(ref,sql.raw("items"))}`),
    run: tx => execCount(tx, sql`delete from ofapi_read_snapshots where page_id in ${scope.pageIds} and ${payloadMatchPredSql(ref,sql.raw("items"))}`),
  });
  // Commands and results are encrypted. Use their explicit subject index
  // plus identities recovered from immutable receipts during lineage scans.
  // A mixed command is erased whole, just like an unprojected batch receipt;
  // splitting and rewriting the encrypted source would invent a new fact.
  const actionIntentPred = sql`page_id in ${scope.pageIds}
    and (subject_refs @> array[${ref}]::text[]
      ${_lineage.actionIntentIds.length ? sql`or id in ${_lineage.actionIntentIds}` : sql``})`;
  targets.push({
    plane: "hot", target: "ofapi_action_intents", action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from ofapi_action_intents where ${actionIntentPred}`),
    run: tx => execCount(tx, sql`delete from ofapi_action_intents where ${actionIntentPred}`),
  });
  const fanFks = await rows<{ child: string; del_type: string }>(app, sql`
    select con.conrelid::regclass::text as child, con.confdeltype::text as del_type
    from pg_constraint con
    where con.contype = 'f' and con.confrelid = 'fans'::regclass
    order by child
  `);
  const unmapped = fanFks.filter((fk) => fk.del_type !== "c" && !FAN_FK_CURATED.has(fk.child));
  if (unmapped.length > 0) {
    throw new Error(
      `unmapped non-cascade FK(s) to fans — extend the erasure curation: ${unmapped.map((fk) => fk.child).join(", ")}`,
    );
  }

  // Resolved before ledger lineage is collected: creator-sent events use the
  // messaging group id as conversation_ref and must be deleted with this fan.
  const fanGroupIds = scope.fanGroupIds;

  // The fan's DM threads (`threadPred`, above with the engine's work rows);
  // messages ride the FK cascade but are counted.
  targets.push({
    plane: "hot",
    target: "page_dm_messages",
    action: "cascade",
    rows: await countOf(app, sql`
      select count(*)::text as n from page_dm_messages m
      where exists (select 1 from page_dm_threads t where t.id = m.conversation_id and ${threadPred})`),
  });
  targets.push({
    plane: "hot",
    target: "page_dm_threads",
    action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from page_dm_threads t where ${threadPred}`),
    run: (tx) => execCount(tx, sql`delete from page_dm_threads t where ${threadPred}`),
  });

  // Chat Memory (0307): the fan's decided «same person» pairs, from either side.
  // RESTRICT on both FKs, so they must clear before the fans row.
  const fanLinkPred = sql`fan_id = ${fanId} or other_fan_id = ${fanId}`;
  targets.push({
    plane: "hot",
    target: "fan_links",
    action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from fan_links where ${fanLinkPred}`),
    run: (tx) => execCount(tx, sql`delete from fan_links where ${fanLinkPred}`),
  });

  // fan_earnings_stats FKs fans with RESTRICT — must clear before the fans row.
  // The Fansly Sync Engine's fan-profile queue (plane `fan_profile`, design
  // §4.3) keys on the fan id like the two earnings planes.
  const earningsRefreshPred = sql`page_id in ${scope.pageIds} and (
    (plane = 'fansly_ws_dm' and subject_ref in ${wsGroupRefs}) or
    (plane in ('fan_earnings_lifetime', 'fan_earnings_monthly') and subject_ref = ${ref})
    or (plane = 'fan_profile' and subject_ref = ${ref})
    or (plane = 'fan_earnings_attribution' and exists (
      select 1 from transactions t
      where t.platform_account_id = subject_refresh_state.page_id
        and t.transaction_id = subject_refresh_state.subject_ref
        and (t.fan_id = ${fanId} or t.correlation_account_id = ${ref}
          or t.sender_id = ${ref} or t.receiver_id = ${ref})
    ))
  )`;
  targets.push({
    plane: "hot", target: "subject_refresh_state", action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from subject_refresh_state where ${earningsRefreshPred}`),
    run: (tx) => execCount(tx, sql`delete from subject_refresh_state where ${earningsRefreshPred}`),
  });
  targets.push({
    plane: "hot",
    target: "fan_earnings_stats",
    action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from fan_earnings_stats where fan_id = ${fanId}`),
    run: (tx) => execCount(tx, sql`delete from fan_earnings_stats where fan_id = ${fanId}`),
  });

  const identityPred = sql`fan_id = ${fanId} or (platform_account_id in ${scope.pageIds}
    and (account_id = ${ref} or correlation_account_id = ${ref}))`;
  targets.push({
    plane: "hot",
    target: "page_fan_identities",
    action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from page_fan_identities where ${identityPred}`),
    run: (tx) => execCount(tx, sql`delete from page_fan_identities where ${identityPred}`),
  });

  const archivePred = sql`account_id in ${scope.pageIds}
    and (fan_native_id = ${ref} or conversation_ref = ${ref})`;
  targets.push({
    plane: "hot",
    target: "message_archive",
    action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from message_archive where ${archivePred}`),
    run: (tx) => execCount(tx, sql`delete from message_archive where ${archivePred}`),
  });

  const dmArchivePred = sql`platform_account_id in ${scope.pageIds}
    and (fan_platform_user_id = ${ref} or platform_conversation_id = ${ref} or sender_platform_user_id = ${ref})`;
  targets.push({
    plane: "hot",
    target: "dm_message_archive",
    action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from dm_message_archive where ${dmArchivePred}`),
    run: (tx) => execCount(tx, sql`delete from dm_message_archive where ${dmArchivePred}`),
  });

  // Exact Fansly tip notes are sensitive conversation material but carry no
  // fan FK. Reach them through the mandatory sender ref and the resolved
  // groupId linkage; receiver/conversation direct matches cover asymmetric
  // provider shapes without broadening to every tip on the page.
  const tipContextConversationPred = fanGroupIds.length > 0
    ? sql`(captured_conversation_ref = ${ref}
        or captured_conversation_ref in ${fanGroupIds})`
    : sql`captured_conversation_ref = ${ref}`;
  const tipContextPred = sql`account_id in ${scope.pageIds}
    and (
      sender_platform_user_id = ${ref}
      or receiver_platform_user_id = ${ref}
      or ${tipContextConversationPred}
    )`;
  targets.push({
    plane: "hot",
    target: "transaction_tip_contexts",
    action: "delete",
    rows: await countOf(app, sql`
      select count(*)::text as n from transaction_tip_contexts where ${tipContextPred}`),
    run: (tx) => execCount(tx, sql`
      delete from transaction_tip_contexts where ${tipContextPred}`),
  });

  // Fansly post-tip attribution carries the fan's native id and verbatim note
  // without a fan FK. The canonical event pins sender identity, so the same
  // immutable fan ref is the narrow deletion boundary; co-resident tips stay.
  const creatorPostTipPred = sql`account_id in ${scope.pageIds}
    and tip_sender_platform_user_id = ${ref}`;
  targets.push({
    plane: "hot",
    target: "creator_post_tips",
    action: "delete",
    rows: await countOf(app, sql`
      select count(*)::text as n from creator_post_tips where ${creatorPostTipPred}`),
    run: (tx) => execCount(tx, sql`
      delete from creator_post_tips where ${creatorPostTipPred}`),
  });

  // WP-F0(b) media plane (0130). Both tables carry a TEXT fan ref with NO FK to
  // `fans`, so the unmapped-non-cascade-FK guard above is structurally blind to
  // them — exactly the gap `tip_sender_platform_user_id` had to be hand-added
  // for. `tests/erasure-fan-ref-columns.integration.test.ts` is the ratchet that
  // makes the next such column fail CI instead of under-erasing silently.
  //
  // media_orders says WHO bought WHAT for HOW MUCH; the buyer ref is the fan.
  const mediaOrderPred = sql`page_id in ${scope.pageIds}
    and buyer_platform_user_id = ${ref}`;
  targets.push({
    plane: "hot",
    target: "media_orders",
    action: "delete",
    rows: await countOf(app, sql`
      select count(*)::text as n from media_orders where ${mediaOrderPred}`),
    run: (tx) => execCount(tx, sql`delete from media_orders where ${mediaOrderPred}`),
  });

  // Desktop media images (0210): a locator is a signed file URL observed in
  // the fan's chat (its query names the fan), a link says a media appeared in
  // one of the fan's messages. Both are derived caches the next observation
  // rebuilds, so erasure deletes them outright.
  const mediaPagePred = sql`(page_id in ${scope.pageIds}
    or (page_id is null and ofapi_account_id in (select ofapi_account_id from pages where id in ${scope.pageIds})))`;
  const mediaLocatorPred = sql`${mediaPagePred} and fan_platform_user_id = ${ref}`;
  targets.push({
    plane: "hot",
    target: "ofapi_media_locators",
    action: "delete",
    rows: await countOf(app, sql`
      select count(*)::text as n from ofapi_media_locators where ${mediaLocatorPred}`),
    run: (tx) => execCount(tx, sql`delete from ofapi_media_locators where ${mediaLocatorPred}`),
  });
  targets.push({
    plane: "hot",
    target: "ofapi_media_links",
    action: "delete",
    rows: await countOf(app, sql`
      select count(*)::text as n from ofapi_media_links where ${mediaLocatorPred}`),
    run: (tx) => execCount(tx, sql`delete from ofapi_media_links where ${mediaLocatorPred}`),
  });

  // message_media_offers says what was OFFERED in the fan's conversation. Reach
  // it by the fan ref AND by the resolved Fansly group ids, because the offer
  // row's conversation_ref is the messaging GROUP id, a different id space than
  // the partnerAccountId fanRef (recorded law A49).
  const offerConversationPred = fanGroupIds.length > 0
    ? sql`(conversation_ref = ${ref} or conversation_ref in ${fanGroupIds})`
    : sql`conversation_ref = ${ref}`;
  const mediaOfferPred = sql`page_id in ${scope.pageIds}
    and (fan_platform_user_id = ${ref} or ${offerConversationPred})`;
  targets.push({
    plane: "hot",
    target: "message_media_offers",
    action: "delete",
    rows: await countOf(app, sql`
      select count(*)::text as n from message_media_offers where ${mediaOfferPred}`),
    run: (tx) => execCount(tx, sql`delete from message_media_offers where ${mediaOfferPred}`),
  });

  // WP-F2 engagement core (0134). Same shape as the media plane above: TEXT fan
  // refs with NO FK to `fans`, invisible to the unmapped-non-cascade-FK guard.
  //
  // platform_notifications says WHAT THIS FAN DID to the page — bought,
  // followed, subscribed. Captured rows put the actor in correlation_group_ref;
  // only follow code 3002 names the actor in correlation_ref.
  const notificationPred = sql`page_id in ${scope.pageIds}
    and (correlation_group_ref = ${ref}
      or (type_code = 3002 and correlation_ref = ${ref}))`;
  targets.push({
    plane: "hot",
    target: "platform_notifications",
    action: "delete",
    rows: await countOf(app, sql`
      select count(*)::text as n from platform_notifications where ${notificationPred}`),
    run: (tx) => execCount(tx, sql`
      delete from platform_notifications where ${notificationPred}`),
  });

  // post_likes says the fan liked something. Empty on Fansly until a like code
  // is live-confirmed ([E4]); the OF webhook fills it independently, and the
  // predicate has to be right before that happens, not after.
  const postLikePred = sql`page_id in ${scope.pageIds}
    and liker_platform_user_id = ${ref}`;
  targets.push({
    plane: "hot",
    target: "post_likes",
    action: "delete",
    rows: await countOf(app, sql`
      select count(*)::text as n from post_likes where ${postLikePred}`),
    run: (tx) => execCount(tx, sql`delete from post_likes where ${postLikePred}`),
  });

  // WP-F5 comment archive (0138). The fan's own words, stored verbatim: this is
  // the fan-ref column on this list whose under-erasure is most visible, since
  // the row holds text the fan wrote. `author_ref` IS the fan on every row —
  // no code-dependent ambiguity, unlike the notification correlation ref above.
  const commentPred = sql`page_id in ${scope.pageIds}
    and author_ref = ${ref}`;
  targets.push({
    plane: "hot",
    target: "post_comments",
    action: "delete",
    rows: await countOf(app, sql`
      select count(*)::text as n from post_comments where ${commentPred}`),
    run: (tx) => execCount(tx, sql`delete from post_comments where ${commentPred}`),
  });

  // Sent-command payloads carry our side of the fan's conversation.
  const commandPred = sql`page_id in ${scope.pageIds} and conversation_id = ${ref}`;
  targets.push({
    plane: "hot",
    target: "ofapi_commands",
    action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from ofapi_commands where ${commandPred}`),
    run: (tx) => execCount(tx, sql`delete from ofapi_commands where ${commandPred}`),
  });

  // Restricted class: generations tied to the fan — by legacy
  // conversation_ref = fanId, canonical fan_ref, OR a resolved Fansly groupId
  // on pre-fix/unresolved-fan rows whose fan_ref is NULL. Acceptance rows
  // resolve through them, so they go first.
  const generationConvPred = fanGroupIds.length > 0
    ? sql`(conversation_ref = ${ref} or conversation_ref in ${fanGroupIds})`
    : sql`conversation_ref = ${ref}`;
  const generationPred = sql`page_id in ${scope.pageIds}
    and (${generationConvPred} or fan_ref = ${ref})`;

  // Voice-notes lane (0109): a fan's rendered audio + conversation_ref + a
  // source_generation_ref into an ai_generation_content row this same erasure
  // deletes. voice_notes has NO FK to `fans`, so the unmapped-FK guard cannot
  // flag its omission — the delete must be explicit, or a fan erasure leaves up
  // to 2 MiB of audio addressed to the erased fan behind (now dangling on a
  // deleted source_generation_ref).
  //
  // conversation_ref is the fanRef on OnlyFans, but on Fansly the extension may
  // fall back to the messaging GROUP id (item.groupId) — a DIFFERENT id space
  // than the fan's partnerAccountId fanRef (recorded law A49 / decisions.md
  // ~3570: Fansly conversationRef is the group id, the partner id travels
  // separately). Matching conversation_ref = fanRef alone leaves those
  // group-ref'd notes behind. Resolve the fan's group ids from page_dm_threads
  // (the sync table linking groupId ↔ partnerAccountId ↔ fan) via the SAME
  // linkage the thread target above uses, plus the partner-id column that
  // carries the Fansly partnerAccountId, and scope voice notes to fanRef OR
  // those group ids. The list was resolved above before the thread target can
  // delete the linkage; a live subquery here would find nothing at execution.
  //
  // chat-extension R20 HF-4а: the new client renders for a group named apart
  // from the fan, and the hub may not link that group to the fan at all (a
  // pair served unverified: no thread of the group, no live message of the
  // fan in it). The note's source generation carries the fan (`fan_ref`), so
  // a note is the fan's too when its source generation is one this erasure
  // deletes. That arm reads ai_generation_content at execution, so this
  // target runs BEFORE the generation targets.
  const voiceNoteConvPred = fanGroupIds.length > 0
    ? sql`(conversation_ref = ${ref} or conversation_ref in ${fanGroupIds})`
    : sql`conversation_ref = ${ref}`;
  const voiceNotePred = sql`platform_account_id in ${scope.pageIds} and (${voiceNoteConvPred}
    or source_generation_ref in (
      select generation_ref from ai_generation_content where ${generationPred}))`;
  targets.push({
    plane: "hot",
    target: "voice_notes",
    action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from voice_notes where ${voiceNotePred}`),
    run: (tx) => execCount(tx, sql`delete from voice_notes where ${voiceNotePred}`),
  });

  targets.push({
    plane: "hot",
    target: "ai_acceptance_events",
    action: "delete",
    rows: await countOf(app, sql`
      select count(*)::text as n from ai_acceptance_events
      where generation_ref in (
        select generation_ref from ai_generation_content where ${generationPred})`),
    run: (tx) => execCount(tx, sql`
      delete from ai_acceptance_events
      where generation_ref in (
        select generation_ref from ai_generation_content where ${generationPred})`),
  });
  targets.push({
    plane: "hot",
    target: "ai_generation_content",
    action: "delete",
    rows: await countOf(app, sql`
      select count(*)::text as n from ai_generation_content where ${generationPred}`),
    run: (tx) => execCount(tx, sql`
      delete from ai_generation_content where ${generationPred}`),
  });

  // AI media describer (0212): the fan's links (their conversation, or a
  // creator file sent to them) first, then the descriptions of media the fan
  // SENT. A teaser's description (creator content, nothing about the fan)
  // stays with its other links. Independent predicates, so each count equals
  // its delete.
  const mediaLinkConvPred = fanGroupIds.length > 0
    ? sql`(conversation_ref = ${ref} or conversation_ref in ${fanGroupIds})`
    : sql`conversation_ref = ${ref}`;
  const mediaLinkPred = sql`page_id in ${scope.pageIds}
    and (${mediaLinkConvPred} or fan_platform_user_id = ${ref})`;
  targets.push({
    plane: "hot",
    target: "ai_media_description_links",
    action: "delete",
    rows: await countOf(app, sql`
      select count(*)::text as n from ai_media_description_links where ${mediaLinkPred}`),
    run: (tx) => execCount(tx, sql`
      delete from ai_media_description_links where ${mediaLinkPred}`),
  });
  // Accelerator reads (0213) name the fan's conversation and message ids.
  const acceleratorGroups = [...new Set([...fanGroupIds, ref])];
  const acceleratorPred = sql`page_id in ${scope.pageIds} and group_ref in ${acceleratorGroups}`;
  targets.push({
    plane: "hot",
    target: "ai_media_accelerator_reads",
    action: "delete",
    rows: await countOf(app, sql`
      select count(*)::text as n from ai_media_accelerator_reads where ${acceleratorPred}`),
    run: (tx) => execCount(tx, sql`
      delete from ai_media_accelerator_reads where ${acceleratorPred}`),
  });
  const mediaDescriptionPred = sql`page_id in ${scope.pageIds} and fan_platform_user_id = ${ref}`;
  // The engine's transient handoff of the fan's chat files (0234): the bytes
  // of the descriptions deleted below (their FK would cascade; explicit, so
  // the plan counts them).
  const mediaHandoffPred = sql`page_id in ${scope.pageIds} and description_id in (
    select d.id from ai_media_descriptions d where d.page_id in ${scope.pageIds} and d.fan_platform_user_id = ${ref})`;
  targets.push({
    plane: "hot",
    target: "sync_media_handoff",
    action: "delete",
    rows: await countOf(app, sql`
      select count(*)::text as n from sync_media_handoff where ${mediaHandoffPred}`),
    run: (tx) => execCount(tx, sql`
      delete from sync_media_handoff where ${mediaHandoffPred}`),
  });
  targets.push({
    plane: "hot",
    target: "ai_media_descriptions",
    action: "delete",
    rows: await countOf(app, sql`
      select count(*)::text as n from ai_media_descriptions where ${mediaDescriptionPred}`),
    run: (tx) => execCount(tx, sql`
      delete from ai_media_descriptions where ${mediaDescriptionPred}`),
  });

  // Transactions are the fan's by his id or by his ref on the scope's pages (the money's anonymization below).
  const txnPred = sql`fan_id = ${fanId} or (platform_account_id in ${scope.pageIds}
    and (correlation_account_id = ${ref} or sender_id = ${ref}))`;

  // Hub's work objects about the fan's sales (0382, 0400, 0404): the rule of the chatters' notes below, applied to each.
  // The row keeps its kind, state, ids, sums, when and who of the team; the words about the fan go
  // (`FAN_TEXT_ERASURE_COLUMNS`, column by column). Before the orders and the transactions lose the fan: every
  // predicate here follows him through them; the history before the matters, the matters before the claims.
  const fanSales = sql`select id from transactions where ${txnPred}`;
  // A ledger record carried over and tied to no sale names its fan in `ledger_ref.fanRef`: it is his when that ref is
  // his by the import's own match (`listSaleCandidates`: his login, his id, «u» and his id) on one of the pages.
  const ledgerFanPred = sql`(transaction_id is null
    and ledger_ref ->> 'pageLabel' in (select label from pages where id in ${scope.pageIds})
    and (btrim(ledger_ref ->> 'fanRef') in (${ref}, ${`u${ref}`})
      or lower(btrim(ledger_ref ->> 'fanRef')) in (select lower(username) from fans where id = ${fanId} and username is not null)))`;
  const ofFanSalePred = sql`(transaction_id in (${fanSales}) or ${ledgerFanPred})`;
  // The fan's custom orders (0399, package I): his own, and an order no fan was matched for whose buyer's string names
  // him (`buyerNamesFan`) on one of the platform's pages or on no known page: by the platform's number — his alone by
  // itself — or by his login, and then only while no other fan of the order's page (of the platform's pages, for an
  // order of no known page) carries that login. A login that is two fans' leaves the order as it is — erasing one of
  // them must not blank the other's order — and the plan counts it (`customOrdersLeftAmbiguous`). A name («Том», or
  // «Alex» where the fan is `alex`) names nobody and stays. Read before every target here: the matters about his orders
  // follow them as the orders do.
  const fanUsername = scope.fanId === null ? null
    : (await app.db.execute<{ username: string | null }>(sql`select username from fans where id = ${scope.fanId}`)).rows[0]?.username ?? null;
  const buyerRows = await app.db.execute<{ id: string; buyer: string; page_id: string | null }>(sql`
    select id::text as id, buyer, page_id::text as page_id from custom_orders
    where fan_id is null and buyer is not null and (page_id is null or page_id in ${scope.pageIds})`);
  const platform = scope.input.scopeType === "fan" ? scope.input.platform : "";
  const byBuyer: number[] = [];
  let leftAmbiguous = 0;
  for (const row of buyerRows.rows) {
    const named = buyerNamesFan(row.buyer, { platform, platformUserId: ref, username: fanUsername });
    if (named === null) continue;
    if (named === "login") {
      const orderPages = row.page_id === null ? scope.pageIds : [Number(row.page_id)];
      const others = await countOf(app, sql`
        select count(*)::text as n from fans f
        where f.platform = ${platform} and lower(f.username) = lower(${fanUsername}) and f.id <> ${fanId}
          and (exists (select 1 from page_fans pf where pf.fan_id = f.id and pf.platform_account_id in ${orderPages})
            or exists (select 1 from page_dm_threads th where th.fan_id = f.id and th.platform_account_id in ${orderPages}))`);
      if (others > 0) {
        leftAmbiguous += 1;
        continue;
      }
    }
    byBuyer.push(Number(row.id));
  }
  scope.customOrdersLeftAmbiguous = leftAmbiguous;
  const customOrderPred = byBuyer.length === 0 ? sql`fan_id = ${fanId}` : sql`(fan_id = ${fanId} or id in ${byBuyer})`;
  // Traces of a custom with no order (0436) about the fan: his own (`fan_id`), and a finding of one of his sales (a sale's,
  // a shift report line's: both name it by Hub's id).
  const customFindingOfFanPred = sql`(fan_id = ${fanId}
    or (source in ('sale', 'shift_report') and ref in (select id::text from transactions where ${txnPred})))`;
  // What a matter or an event is about: the fan's sale, a claim or a decision on it, his custom order (by his account or
  // the buyer's string), a trace of his custom with no order, or he himself.
  const fanObjectPred = sql`(
    (object_type = 'transaction' and object_id in (select id::text from transactions where ${txnPred}))
    or (object_type = 'sale_claim' and object_id in (select id::text from sale_claims where ${ofFanSalePred}))
    or (object_type = 'sale_owner_decision' and object_id in (select id::text from sale_owner_decisions where ${ofFanSalePred}))
    or (object_type = 'custom_order' and object_id in (select id::text from custom_orders where ${customOrderPred}))
    or (object_type = 'custom_finding' and object_id in (select id::text from custom_findings where ${customFindingOfFanPred}))
    or (object_type = 'payment_reversal' and object_id in (select id::text from payment_reversals where fan_id = ${fanId} or original_transaction_row_id in (select id from transactions where ${txnPred})))
    or (object_type = 'fan' and object_id in (${String(fanId)}, ${ref})))`;
  const workTextKeys = textArray(WORK_TEXT_KEYS);

  // The history: a comment's text and a closing's note of the fan's matters, and of his objects (an order's own
  // history is the custom orders block's). The event stays: who, when, through which door, what happened.
  const fanEventPred = sql`changes ?| ${workTextKeys} and (
    (object_type = 'matter' and object_id in (select id::text from matters where ${fanObjectPred}))
    or (object_type <> 'custom_order' and ${fanObjectPred}))`;
  targets.push({
    plane: "hot",
    target: "object_events",
    action: "anonymize",
    rows: await countOf(app, sql`select count(*)::text as n from object_events where ${fanEventPred}`),
    run: (tx) => execCount(tx, sql`update object_events set changes = changes - ${workTextKeys} where ${fanEventPred}`),
  });

  // What waits about him: the kind, the owner, the state and the times stay. The server's title keeps its words before
  // the colon — who, what kind («Макс записывает себе», «Спор о продаже», «Кастом K-123 просрочен»), never the fan — and
  // says «фан стёрт» after it; its evidence keeps ids, sums and times, its link (a path of ids) stays. Another writer's
  // words are not Hub's: its title is replaced, its evidence emptied, its link dropped. An open matter's mirror writes
  // its own fan-less title again on its next pass.
  const neutralTitle = sql`case when source = 'server' and strpos(title, ':') > 1
    then left(left(title, strpos(title, ':') - 1), 280) || ${`: ${MATTER_FAN_ERASED}`}
    else ${MATTER_ERASED_TITLE} end`;
  const fanMatterPred = sql`${fanObjectPred} and (title is distinct from (${neutralTitle})
    or evidence ?| ${workTextKeys}
    or (source = 'server' and coalesce(link, '') like '/workboard/fans/%')
    or (source <> 'server' and (evidence <> '{}'::jsonb or link is not null)))`;
  targets.push({
    plane: "hot",
    target: "matters",
    action: "anonymize",
    rows: await countOf(app, sql`select count(*)::text as n from matters where ${fanMatterPred}`),
    run: (tx) => execCount(tx, sql`
      update matters
      set title = ${neutralTitle},
          evidence = case when source = 'server' then evidence - ${workTextKeys} else '{}'::jsonb end,
          link = case when source = 'server' and coalesce(link, '') not like '/workboard/fans/%' then link else null end,
          updated_at = now()
      where ${fanMatterPred}`),
  });

  // Claims and the owner's decisions: who, whose, the answer, the outcome and the shares stay — the money's chain; the
  // lines of why, the ledger's question and its words about the fan go.
  const ledgerFanKeys = textArray(LEDGER_FAN_KEYS);
  const fanClaimPred = sql`${ofFanSalePred} and (claimant_note is not null or answer_note is not null
    or question is not null or who_text is not null or answer_text is not null or close_note is not null
    or coalesce(ledger_ref ?| ${ledgerFanKeys}, false))`;
  targets.push({
    plane: "hot",
    target: "sale_claims",
    action: "anonymize",
    rows: await countOf(app, sql`select count(*)::text as n from sale_claims where ${fanClaimPred}`),
    run: (tx) => execCount(tx, sql`
      update sale_claims
      set claimant_note = null, answer_note = null, question = null, who_text = null, answer_text = null, close_note = null,
          ledger_ref = ledger_ref - ${ledgerFanKeys}, updated_at = now()
      where ${fanClaimPred}`),
  });
  const fanDecisionPred = sql`${ofFanSalePred} and (note is not null or cancel_note is not null
    or coalesce(ledger_ref ?| ${ledgerFanKeys}, false))`;
  targets.push({
    plane: "hot",
    target: "sale_owner_decisions",
    action: "anonymize",
    rows: await countOf(app, sql`select count(*)::text as n from sale_owner_decisions where ${fanDecisionPred}`),
    run: (tx) => execCount(tx, sql`
      update sale_owner_decisions set note = null, cancel_note = null, ledger_ref = ledger_ref - ${ledgerFanKeys}
      where ${fanDecisionPred}`),
  });

  // A shift report: the draft's notes on the fan's sales, and the notes of the handed-in versions' lines on them — the
  // one change a version takes (`SHIFT_HANDIN_LINES_ERASURE`: the trigger checks that nothing else moved). The sums,
  // amounts, statements and lines stay; «мимо площадки» and the comment are tied to no fan (`FAN_TEXT_ERASURE_COLUMNS`).
  const handinMarkPred = sql`note is not null and transaction_id in (${fanSales})`;
  targets.push({
    plane: "hot",
    target: "shift_handin_marks",
    action: "anonymize",
    rows: await countOf(app, sql`select count(*)::text as n from shift_handin_marks where ${handinMarkPred}`),
    run: (tx) => execCount(tx, sql`update shift_handin_marks set note = null where ${handinMarkPred}`),
  });
  const fanLinePred = sql`(line ->> 'transactionId') ~ '^[0-9]+$'
    and (line ->> 'transactionId')::bigint in (${fanSales})
    and coalesce(line -> 'note', 'null'::jsonb) <> 'null'::jsonb`;
  const handinVersionPred = sql`exists (select 1 from jsonb_array_elements(lines) as line where ${fanLinePred})`;
  targets.push({
    plane: "hot",
    target: "shift_handin_versions",
    action: "anonymize",
    rows: await countOf(app, sql`select count(*)::text as n from shift_handin_versions where ${handinVersionPred}`),
    run: async (tx) => {
      const { setting, value } = SHIFT_HANDIN_LINES_ERASURE;
      await tx.execute(sql`select set_config(${setting}, ${value}, true)`);
      const cleared = await execCount(tx, sql`
        update shift_handin_versions v
        set lines = (
          select jsonb_agg(case when ${fanLinePred} then line || '{"note": null}'::jsonb else line end order by i)
          from jsonb_array_elements(v.lines) with ordinality as e(line, i))
        where ${handinVersionPred}`);
      await tx.execute(sql`select set_config(${setting}, '', true)`);
      return cleared;
    },
  });

  // The «Отчёт» board (0412): a candidate's lines lose their notes as a version's do (the same setting, its own
  // trigger), Gengar's cards on the fan's sales lose their words, and what the site showed of the fan («нет в Hub»)
  // goes whole: it is a copy of the site's row, not the agency's work.
  const handinCandidatePred = sql`exists (select 1 from jsonb_array_elements(lines) as line where ${fanLinePred})`;
  targets.push({
    plane: "hot",
    target: "shift_handin_candidates",
    action: "anonymize",
    rows: await countOf(app, sql`select count(*)::text as n from shift_handin_candidates where ${handinCandidatePred}`),
    run: async (tx) => {
      const { setting, value } = SHIFT_HANDIN_LINES_ERASURE;
      await tx.execute(sql`select set_config(${setting}, ${value}, true)`);
      const cleared = await execCount(tx, sql`
        update shift_handin_candidates c
        set lines = (
          select jsonb_agg(case when ${fanLinePred} then line || '{"note": null}'::jsonb else line end order by i)
          from jsonb_array_elements(c.lines) with ordinality as e(line, i))
        where ${handinCandidatePred}`);
      await tx.execute(sql`select set_config(${setting}, '', true)`);
      return cleared;
    },
  });
  const proposalPred = sql`transaction_id in (${fanSales}) and why <> ${MATTER_FAN_ERASED}`;
  targets.push({
    plane: "hot",
    target: "shift_handin_proposals",
    action: "anonymize",
    rows: await countOf(app, sql`select count(*)::text as n from shift_handin_proposals where ${proposalPred}`),
    run: (tx) => execCount(tx, sql`
      update shift_handin_proposals
      set why = ${MATTER_FAN_ERASED}, note = case when note is null then null else ${MATTER_FAN_ERASED} end, message_refs = '[]'::jsonb
      where ${proposalPred}`),
  });
  const sightingPred = sql`page_id in ${scope.pageIds} and fan_ref = ${ref}`;
  targets.push({
    plane: "hot",
    target: "sale_sightings",
    action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from sale_sightings where ${sightingPred}`),
    run: (tx) => execCount(tx, sql`delete from sale_sightings where ${sightingPred}`),
  });

  // Сообщения людям (0403, package S): a message the server made of the fan's order (its card) or of a handed-in
  // report that holds his sale (the post) keeps its row — kind, to whom, when, state — and loses its text. Before the
  // order and the transactions lose the fan: the predicate follows them.
  const peopleMessagePred = sql`text <> ${PEOPLE_MESSAGE_ERASED_TEXT} and (
    (object_type = 'custom_order' and object_id in (select id::text from custom_orders where fan_id = ${fanId}))
    or (object_type = 'shift_handin_version' and object_id in (
      select v.id::text from shift_handin_versions v cross join lateral jsonb_array_elements(v.lines) as line
      where (line ->> 'transactionId') ~ '^[0-9]+$'
        and (line ->> 'transactionId')::bigint in (select id from transactions where ${txnPred}))))`;
  targets.push({
    plane: "hot",
    target: "people_messages",
    action: "anonymize",
    rows: await countOf(app, sql`select count(*)::text as n from people_messages where ${peopleMessagePred}`),
    run: (tx) => execCount(tx, sql`update people_messages set text = ${PEOPLE_MESSAGE_ERASED_TEXT} where ${peopleMessagePred}`),
  });

  // Custom orders (0399, package I): the order is the agency's work and stays; what names the fan goes — the
  // link to him, the buyer's string, his chat, the card's posted text and its fields in his words (what he asked
  // for, the name said in the video, notes, references: CUSTOM_CARD_FAN_TEXTS), and the words of its marks (0436): the
  // hold's reason and the issue's sentence become «фан стёрт», the owner's note on the payment goes — the order stays
  // on hold, its issue stands, its word holds. The price, the length, the face and the parts stay. The order shows
  // «фан стёрт» from then on (`fan_erased_at`). Before the fans row goes (its FK would only null the link). His orders
  // are `customOrderPred` (above): his own, and the ones whose buyer's string names him alone.
  // Its messages and its history keep the facts — which message did what and when, the states, the times — and
  // lose the words: an excerpt quotes the chat, an author is a Telegram name, a revision's request, a refusal's
  // reason and a note are free text about the fan, and the history keeps copies of them — with the marks' words of
  // 0436: a hold's and a deadline's reason, the owner's note on the payment, an issue's sentence (`text`). Before
  // the order loses the fan: the predicates follow him.
  const customMessagePred = sql`order_id in (select id from custom_orders where ${customOrderPred})
    and (excerpt is not null or author is not null)`;
  targets.push({
    plane: "hot",
    target: "custom_order_messages",
    action: "anonymize",
    rows: await countOf(app, sql`select count(*)::text as n from custom_order_messages where ${customMessagePred}`),
    run: (tx) => execCount(tx, sql`update custom_order_messages set excerpt = null, author = null where ${customMessagePred}`),
  });
  const customEventPred = sql`object_type = 'custom_order'
    and object_id in (select id::text from custom_orders where ${customOrderPred})
    and (changes ? 'note' or changes ? 'reason' or changes ? 'excerpt' or changes ? 'text')`;
  targets.push({
    plane: "hot",
    target: "object_events",
    action: "anonymize",
    rows: await countOf(app, sql`select count(*)::text as n from object_events where ${customEventPred}`),
    run: (tx) => execCount(tx, sql`
      update object_events set changes = changes - 'note' - 'reason' - 'excerpt' - 'text' where ${customEventPred}`),
  });
  targets.push({
    plane: "hot",
    target: "custom_orders",
    action: "anonymize",
    rows: await countOf(app, sql`select count(*)::text as n from custom_orders where ${customOrderPred}`),
    run: (tx) => execCount(tx, sql`
      update custom_orders
      set fan_id = null, buyer = null, conversation_ref = null, source_text = null, state_note = null,
          card = card - ${sql.param([...CUSTOM_CARD_FAN_TEXTS])}::text[],
          hold_reason = case when hold_reason is not null then ${MATTER_FAN_ERASED} end,
          issue = case when issue is not null then jsonb_set(issue, '{text}', to_jsonb(${MATTER_FAN_ERASED}::text)) end,
          paid_word = case when paid_word is not null then paid_word - 'note' end,
          fan_erased_at = coalesce(fan_erased_at, now()), updated_at = now(), version = version + 1
      where ${customOrderPred}`),
  });

  // Traces of a custom with no order (0436) about the fan: his own (`fan_id`), and a finding of one of his sales (a sale's,
  // a shift report line's). The finding stays — its source, status, sums, times and order —, the fan, the quote and the
  // reference into his chat go (`erased:<id>` keeps `(source, ref)` unique). Before the fans row goes (its FK would only
  // null the link) and before the transactions lose him.
  const customFindingPred = sql`${customFindingOfFanPred}
    and (fan_id is not null or quote is not null or (source = 'fan_chat' and ref not like 'erased:%'))`;
  targets.push({
    plane: "hot",
    target: "custom_findings",
    action: "anonymize",
    rows: await countOf(app, sql`select count(*)::text as n from custom_findings where ${customFindingPred}`),
    run: (tx) => execCount(tx, sql`
      update custom_findings
      set fan_id = null, quote = null, ref = case when source = 'fan_chat' then 'erased:' || id::text else ref end
      where ${customFindingPred}`),
  });

  // Chargebacks and refunds (0454): the event stays (the money it took back is the page's), the fan goes.
  targets.push({
    plane: "hot",
    target: "payment_reversals",
    action: "anonymize",
    rows: await countOf(app, sql`select count(*)::text as n from payment_reversals where fan_id = ${fanId}`),
    run: (tx) => execCount(tx, sql`update payment_reversals set fan_id = null, updated_at = now() where fan_id = ${fanId}`),
  });

  // Transactions: the money moved — anonymize, never delete (fan scope; `txnPred` above).
  // The chatters' notes on the fan's sales (0311) are free text about him:
  // cleared before the transactions lose the fan; the marks stay (the money).
  const markNotePred = sql`note is not null and transaction_id in (select id from transactions where ${txnPred})`;
  targets.push({
    plane: "hot",
    target: "shift_report_marks",
    action: "anonymize",
    rows: await countOf(app, sql`select count(*)::text as n from shift_report_marks where ${markNotePred}`),
    run: (tx) => execCount(tx, sql`update shift_report_marks set note = null where ${markNotePred}`),
  });
  targets.push({
    plane: "hot",
    target: "transactions",
    action: "anonymize",
    rows: await countOf(app, sql`select count(*)::text as n from transactions where ${txnPred}`),
    run: (tx) => execCount(tx, sql`
      update transactions
      set fan_id = null, correlation_id = null, correlation_account_id = null,
          sender_id = null, receiver_id = null, account_id = null,
          wallet_id = null, scan_token = null
      where ${txnPred}`),
  });

  // Cascade tables: counted for the plan; the fans-row delete carries them.
  for (const fk of fanFks.filter((row) => row.del_type === "c")) {
    targets.push({
      plane: "hot",
      target: fk.child,
      action: "cascade",
      rows: await countOf(app, sql`
        select count(*)::text as n from ${sql.raw(`"${fk.child}"`)} where fan_id = ${fanId}`),
    });
  }
  targets.push({
    plane: "hot",
    target: "fans",
    action: "delete",
    rows: scope.fanId === null ? 0 : 1,
    run: (tx) => execCount(tx, sql`delete from fans where id = ${fanId}`),
  });

  return targets;
}

export interface PageErasureTableExclusion {
  table: string;
  reason: string;
}

/** Direct page children that intentionally survive a page-data erasure.
 * This is deliberately tiny: everything not named here must appear as a hot
 * target, because the page catalog row survives and no FK action will run. */
export const PAGE_ERASURE_TABLE_EXCLUSIONS: readonly PageErasureTableExclusion[] = [
  { table: "ofapi_account_bindings", reason: "Provider-to-page custody evidence, retained with the pages catalog row and operator audit. It contains creator association, not fan facts; retaining old refs keeps late replay and future erasure scoped to the original page." },
  {
    table: "audit_events",
    reason: "Agency audit evidence is an append-only governance record, not captured platform data; retaining the page id preserves who authorized and executed the erasure itself.",
  },
  {
    table: "user_page_assignments",
    reason: "User-to-page authorization is agency catalog configuration, not captured creator or fan data; offboarding access is a separate owner action.",
  },
  { table: "person_working_page_periods", reason: "Dated staffing assignments remain with the page catalog for historical distribution decisions." },
  {
    table: "person_working_pages",
    reason: "The people registry's staffing (who works the page), agency configuration and not captured creator or fan data; the pages catalog row it names stays.",
  },
  {
    table: "person_schedule_slots",
    reason: "A person's shift slot on one page, agency staffing and not captured creator or fan data; the pages catalog row it names stays.",
  },
  {
    table: "traffic_channels",
    reason: "A traffic source measured by a page's subscriber counter (0428 counter_page_id): agency configuration, not captured creator or fan data; the pages catalog row it names stays.",
  },
  {
    table: "pages",
    reason: "A test page standing in for this live page (0435 stands_in_for_page_id): the test team's catalog configuration, not captured creator or fan data; the pages catalog row it names stays, and the stand-in holds nothing of the live page.",
  },
  {
    table: "sale_home_changes",
    reason: "Feed change-log of computed sale homes (0441): stores only numeric transaction/page ids, realm flag, op and timestamps, never fan data; retract rows emitted when erasure deletes sale_homes must survive so downstream consumers learn to remove those sales.",
  },
  {
    table: "pot_distribution_parts",
    reason: "Immutable posted Workboard pot distribution parts (0443): stores only numeric distribution/transaction/page ids and base mills, never fan data; accounting history survives with the pages catalog row.",
  },
  {
    table: "reversal_deductions",
    reason: "Immutable owner chargeback/refund clawback decisions (0456): stores only numeric reversal/transaction/page/person/pot ids, enums and base mills, never fan data or notes; accounting history survives with the pages catalog row.",
  },
];

async function pageHotTargets(app: Db, scope: ResolvedScope): Promise<WorkTarget[]> {
  const pageIds = scope.pageIds;
  const targets: WorkTarget[] = [];
  if (scope.nativeRefs.length) {
    // Shared response bytes remain evidence for other accounts. Per-attempt
    // summaries and their dispatch intents are independently erasable.
    const match = sql`account_refs ?| array[${sql.join(scope.nativeRefs.map(ref => sql`${ref}`), sql`, `)}]::text[]`;
    const exclusive = sql`${match} and account_refs <@ ${JSON.stringify(scope.nativeRefs)}::jsonb`;
    targets.push({ plane: "hot", target: "ofapi_webhook_redelivery_intents", action: "delete",
      rows: await countOf(app, sql`select count(*)::text n from ofapi_webhook_redelivery_intents i where exists(select 1 from ofapi_webhook_delivery_attempts a where a.webhook_id=i.webhook_id and a.attempt_id=i.attempt_id and ${exclusive})`),
      run: tx => execCount(tx, sql`delete from ofapi_webhook_redelivery_intents i where exists(select 1 from ofapi_webhook_delivery_attempts a where a.webhook_id=i.webhook_id and a.attempt_id=i.attempt_id and ${exclusive})`) });
    targets.push({ plane: "hot", target: "ofapi_webhook_delivery_attempts", action: "delete",
      rows: await countOf(app, sql`select count(*)::text n from ofapi_webhook_delivery_attempts where ${exclusive}`),
      run: tx => execCount(tx, sql`delete from ofapi_webhook_delivery_attempts where ${exclusive}`) });
  }
  if (scope.ofapiExclusiveReceiptIds?.length) targets.push({ plane: "hot", target: "ofapi_webhook_events:team_scope", action: "delete",
    rows: scope.ofapiExclusiveReceiptIds.length,
    run: tx => execCount(tx, sql`delete from ofapi_webhook_events where id in ${scope.ofapiExclusiveReceiptIds!}`) });

  // Financial response receipts follow the ledger's explicit page erasure.
  // Their attribution is nested metadata, not a page FK discovered below.
  targets.push({
    plane: "hot", target: "ofapi_credit_receipts", action: "delete",
    rows: await countOf(app, sql`
      select count(*)::text as n from ofapi_credit_receipts
      where (observation ->> 'pageId')::bigint in ${pageIds}`),
    run: tx => execCount(tx, sql`
      delete from ofapi_credit_receipts
      where (observation ->> 'pageId')::bigint in ${pageIds}`),
  });

  // Fans linked ONLY to these pages become orphaned identity rows; collect
  // the candidates before page_fans is purged, guard against links elsewhere.
  const linkedFanRows = await rows<{ id: string }>(app, sql`
    select distinct fan_id::text as id from page_fans
    where platform_account_id in ${pageIds}
  `);
  const linkedFanIds = linkedFanRows.map((row) => Number(row.id));
  const orphanPred = sql`id in ${linkedFanIds}
    and not exists (select 1 from page_fans pf where pf.fan_id = fans.id
                    and pf.platform_account_id not in ${pageIds})
    and not exists (select 1 from transactions t where t.fan_id = fans.id
                    and t.platform_account_id not in ${pageIds})
    and not exists (select 1 from fan_earnings_stats s where s.fan_id = fans.id
                    and s.account_id not in ${pageIds})`;

  const simple = (table: string, column: string): WorkTarget => ({
    plane: "hot",
    target: table,
    action: "delete",
    rows: -1, // filled below
    run: (tx) => execCount(tx, sql`
      delete from ${sql.raw(`"${table}"`)} where ${sql.raw(`"${column}"`)} in ${pageIds}`),
  });

  // Restricted class: acceptance rows resolve through the
  // generations table — delete them by join before it.
  targets.push({
    plane: "hot",
    target: "ai_acceptance_events",
    action: "delete",
    rows: await countOf(app, sql`
      select count(*)::text as n from ai_acceptance_events
      where generation_ref in (
        select generation_ref from ai_generation_content where page_id in ${pageIds})`),
    run: (tx) => execCount(tx, sql`
      delete from ai_acceptance_events
      where generation_ref in (
        select generation_ref from ai_generation_content where page_id in ${pageIds})`),
  });

  // Artifact rows have no direct page FK; resolve custody before deleting jobs.
  targets.push({
    plane: "hot", target: "ofapi_typed_export_artifacts", action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from ofapi_typed_export_artifacts
      where export_job_id in (select id from ofapi_capture_jobs where page_id in ${pageIds})`),
    run: tx => execCount(tx, sql`delete from ofapi_typed_export_artifacts
      where export_job_id in (select id from ofapi_capture_jobs where page_id in ${pageIds})`),
  });

  const deletions: Array<[string, string]> = [
    ["follower_outreach_attempts", "platform_account_id"],
    // chat-extension (0241): custody before the leases it references; replaced greetings (0455)
    // before the greeting rows they hang off.
    ["client_send_custody", "page_id"],
    ["client_greetings_superseded", "page_id"],
    ["client_greetings", "page_id"],
    ["client_fan_leases", "page_id"],
    // Who sent each outgoing message (0286).
    ["client_send_attributions", "page_id"],
    // Who wrote each Fansly note (0324).
    ["client_note_attributions", "page_id"],
    // Chat Memory: the minutes a chatter had the page open in the extension (0306).
    ["chatter_activity_minutes", "page_id"],
    // Chat Memory week 2: facts from the page's chats (0308).
    ["fan_facts", "page_id"],
    // Chat Memory week 3: the page's win-back attempts (0309).
    ["winback_attempts", "page_id"],
    // «Онлайн»: what the page's chatters did in the window (0321).
    ["online_attempts", "page_id"],
    // Fan queues (0333): the items before the queues they belong to.
    ["fan_queue_items", "page_id"],
    ["fan_queues", "page_id"],
    // «Рассылки» (0346): the fans before the outreaches they belong to.
    ["client_outreach_fans", "page_id"],
    ["client_outreaches", "page_id"],
    // Chat Memory week 4: the page's customs (0310).
    ["fan_customs", "page_id"],
    // A trace of a custom with no order on the page (0436), before the orders it may name.
    ["custom_findings", "page_id"],
    // Custom orders (0399): the page's orders; their payments, cards, messages and rejections go with them by FK.
    ["custom_orders", "page_id"],
    // Questions to whoever decides (0418): the page's.
    ["team_questions", "page_id"],
    // Chat Memory week 4: the page's shift-report marks, confirmed lines and the owner's splits (0311).
    ["shift_report_marks", "page_id"],
    ["shift_report_lines", "page_id"],
    ["shift_report_resolutions", "page_id"],
    // …and the credits they wrote, with their pay days (0318).
    ["shift_report_credits", "page_id"],
    // Whose each of the page's sales is by the one rule (0380).
    ["sale_homes", "page_id"],
    // Claims and agreements (0404): the page's claims before the owner's decisions they name, and the confirmed
    // «мимо площадки» counted on the page (its words may name a fan).
    ["sale_claims", "page_id"],
    ["sale_owner_decisions", "page_id"],
    ["off_platform_sales", "page_id"],
    // «Нет в Hub» (0412): what the page's own list on the site showed.
    ["sale_sightings", "page_id"],
    // Chat Memory week 2: the facts lane's runs over the page's chats (0313).
    ["fan_fact_runs", "page_id"],
    // …and the page's chats an owner's rebuild reads again (0322).
    ["fan_fact_rebuild_conversations", "page_id"],
    // Wall posts through Hub (0297, 0298, 0300, 0301): the Fansly requests of
    // the page's dispatches (before the dispatches they belong to), what was
    // sent for the page's publications (before the owner actions they point
    // at) and the reads that checked them, the publications (their media,
    // approvals and status journal go with them by FK) and the page's settings.
    ["fansly_write_commands", "page_id"],
    // Page management (0463): the page's change steps after the commands that name them, then the changes, then the
    // sets (each one-way FK to the next; the freeze trigger is BEFORE UPDATE only, deletes pass).
    ["page_change_steps", "page_id"],
    ["page_changes", "page_id"],
    ["page_change_sets", "page_id"],
    // An agent key's deletions of the page's posts, its daily ceiling (0369).
    ["agent_post_delete_slots", "page_id"],
    ["publication_dispatches", "page_id"],
    ["publication_checks", "page_id"],
    // Which OnlyFansAPI upload served which file of a publication (0303).
    ["publication_uploads", "page_id"],
    // Links OnlyFansAPI downloaded a large vault album file by (0398).
    ["ofapi_upload_links", "page_id"],
    // An OnlyFans vault album's run: its step, files and spend (0397).
    ["onlyfans_vault_album_runs", "page_id"],
    // The latest read of the page's OnlyFans schedule (0302).
    ["publication_queue_snapshots", "page_id"],
    ["publications", "page_id"],
    ["page_publishing_settings", "page_id"],
    ["ofapi_media_catalog", "page_id"],
    ["ofapi_media_sources", "page_id"],
    // Desktop media images (0210): signed file locators, where media appear and the decision log.
    ["ofapi_media_locators", "page_id"],
    ["ofapi_media_links", "page_id"],
    ["ofapi_media_fetch_log", "page_id"],
    ["ofapi_marketing_projection_receipts", "page_id"],
    ["ofapi_marketing_intents", "page_id"],
    ["ofapi_action_intents", "page_id"],
    ["ofapi_marketing_resources", "page_id"],
    ["ofapi_chat_queue_state", "page_id"],
    ["ofapi_read_snapshots", "page_id"],
    ["ofapi_collection_schedules", "page_id"],
    // Rows that RESTRICT parents below go first.
    ["ofapi_typed_export_rows", "page_id"],
    ["ofapi_profile_visitors_daily", "page_id"],
    ["ofapi_collection_requests", "page_id"],
    ["ofapi_collection_jobs", "page_id"],
    ["ofapi_collection_policies", "page_id"],
    ["creator_vault_album_members", "page_id"],
    ["creator_vault_album_scans", "page_id"],
    ["page_subscription_tier_plans", "page_id"],
    ["page_poll_options", "page_id"],
    ["ofapi_credit_ledger", "page_id"],
    ["ofapi_request_attempts", "page_id"],
    ["fansly_dm_shadow_sweeps", "page_id"],
    ["fansly_ws_decode_receipts", "page_id"],
    // Live overlay (0226): provisional socket messages of the page.
    ["dm_live_messages", "page_id"],
    ["fansly_ws_connections", "page_id"],
    ["fansly_ws_hint_receipts", "page_id"],
    ["fansly_ws_hint_attempts", "page_id"],
    ["fan_earnings_target_attempts", "page_id"],
    ["sync_http_attempts", "page_id"],
    ["sync_run_events", "page_id"],
    ["sync_raw_payloads", "page_id"],
    ["ofapi_spend_projection_events", "page_id"],

    // Endpoints-cover fact projections and capture-plane state (0130–0142).
    ["media_offer_locations", "page_id"],
    ["media_orders", "page_id"],
    ["message_media_offers", "page_id"],
    ["creator_media_bundles", "page_id"],
    ["creator_raw_media", "page_id"],
    ["creator_media", "page_id"],
    ["stats_traffic_buckets", "page_id"],
    ["stats_top_media", "page_id"],
    ["stats_top_tags", "page_id"],
    ["fansly_media_tag_stats", "page_id"],
    ["platform_tag_daily", "page_id"],
    ["platform_notifications", "page_id"],
    ["post_likes", "page_id"],
    ["post_comments", "page_id"],
    ["subject_refresh_state", "page_id"],
    ["creator_vault_albums", "page_id"],
    // OnlyFans vault lists as Hub last walked them, and the page's walk state (0394).
    ["onlyfans_vault_lists", "page_id"],
    ["onlyfans_vault_list_walks", "page_id"],
    ["page_subscription_tiers", "page_id"],
    ["page_walls", "page_id"],
    ["page_automated_messages", "page_id"],
    ["page_promo_links", "page_id"],
    ["page_polls", "page_id"],
    ["page_broadcasts", "page_id"],
    ["page_payout_requests", "page_id"],
    ["page_payout_methods", "page_id"],
    ["page_recap_stats", "page_id"],
    // Fan marks: the page's user lists, their members and its last walk (0325).
    ["page_fan_list_members", "page_id"],
    ["page_fan_lists", "page_id"],
    ["page_fan_list_walks", "page_id"],
    // Fansly creator statistics of 2026-10, account plane (0292).
    ["fansly_creator_stats_views", "page_id"],
    ["fansly_creator_stats_profile", "page_id"],
    ["fansly_creator_stats_follows", "page_id"],
    ["fansly_creator_stats_subscriptions", "page_id"],
    ["fansly_creator_stats_revenue", "page_id"],
    ["fansly_creator_stats_levels", "page_id"],
    ["fansly_creator_stats_tier_levels", "page_id"],
    ["fansly_creator_stats_tiers", "page_id"],
    ["fansly_creator_stats_engagement", "page_id"],
    ["fansly_creator_stats_windows", "page_id"],
    // The page's own Fansly profile (0337).
    ["fansly_page_profile_versions", "page_id"],
    ["fansly_page_profile_daily", "page_id"],
    // The page's Fansly settings and standing (0338).
    ["fansly_page_settings_versions", "page_id"],
    // The page's Fansly tracking links' days (0339).
    ["fansly_tracking_link_days", "page_id"],
    ["fansly_tracking_link_revenue_days", "page_id"],
    // Fansly creator statistics of 2026-10, audience plane (0294).
    ["fansly_creator_stats_geo", "page_id"],
    ["fansly_creator_stats_tags", "page_id"],
    ["fansly_creator_stats_tag_series", "page_id"],
    ["fansly_creator_stats_tag_names", "page_id"],
    ["fansly_creator_stats_benchmarks", "page_id"],
    ["fansly_creator_stats_media_shown", "page_id"],
    ["fansly_creator_stats_active_hours", "page_id"],
    // Fansly creator statistics of 2026-10, media plane (0293).
    ["fansly_creator_stats_media_daily", "page_id"],
    ["fansly_creator_stats_media_hourly", "page_id"],
    ["fansly_creator_stats_media_totals", "page_id"],
    ["fansly_creator_stats_media_tags", "page_id"],
    ["fansly_creator_stats_media_tag_series", "page_id"],
    ["fansly_creator_stats_media_likes", "page_id"],
    ["fansly_creator_stats_media_top", "page_id"],
    ["capture_coverage", "page_id"],

    // Pre-existing projections and operational surfaces that also own page
    // data. The schema ratchet makes this list fail closed on future tables.
    // Drop the page's post references with its posts. Posted distribution parts remain accounting history.
    ["pot_post_bindings", "page_id"],
    ["creator_posts", "account_id"],
    ["fan_profiles", "platform_account_id"],
    ["fan_summaries", "platform_account_id"],
    ["message_archive_shadow", "account_id"],
    // The paging sweep's episode history. Its incident FK
    // cascades from the row below, but the pages FK makes it page-owned in
    // its own right, so it is erased explicitly rather than by implication.
    ["notification_incident_cycles", "platform_account_id"],
    ["notification_incidents", "platform_account_id"],
    ["agent_hydration_requests", "page_id"],
    ["ai_usage_events", "page_id"],
    ["ofapi_budget_denial_daily", "page_id"],
    ["ofapi_capture_jobs", "page_id"],
    ["ofapi_interactive_requests", "page_id"],
    ["ofapi_message_coverage", "page_id"],
    ["ofapi_webhook_events", "platform_account_id"],
    ["page_sync_cursors", "page_id"],
    ["page_sync_states", "page_id"],
    // R04 page provider hold (0219): cascades on pages, which erasure keeps.
    ["page_sync_provider_holds", "page_id"],
    // Plan §2.5 send guard (0225): the page's guard row and its attempt
    // journal; both cascade on pages, which erasure keeps.
    ["fansly_send_log", "page_id"],
    ["fansly_page_send_guards", "page_id"],
    // Fansly Sync Engine history requests (0232): the fans of a request before
    // the request (the items also cascade on it). RESTRICT FKs on pages.
    ["history_request_items", "page_id"],
    ["history_requests", "page_id"],
    // Fansly Sync Engine (0228): the page's attempt journal, its work queue and
    // its engine row (mode, ownership), with its hold set (0240) and its alert
    // evaluations (0262). RESTRICT FKs; erasure keeps pages.
    // The observed site requests' hops (0289) first: they name the attempts
    // and the observations of the page's own browser.
    ["sync_observed_site_requests", "page_id"],
    ["sync_attempts", "page_id"],
    ["sync_work", "page_id"],
    ["sync_holds", "page_id"],
    ["sync_alert_evaluations", "page_id"],
    ["sync_pages", "page_id"],
    // Project Browser (0275): the page's browser — its account, session
    // fingerprint and sealed secrets go with the page's sync rows.
    ["page_browsers", "page_id"],
    // Project Browser (0282): an existing page's draft of its browser — the
    // page's proxy as checked, its sealed credentials, its environment.
    ["page_browser_drafts", "page_id"],
    ["projection_watermarks", "platform_account_id"],
    ["revenue_mix_daily", "page_id"],
    ["revenue_month_totals", "page_id"],
    ["sync_runs", "page_id"],
    // Fansly Sync Engine media handoff (0234, owner decision №17): transient
    // chat-media bytes for the describer; before the descriptions they
    // reference (the FKs cascade on both, which erasure keeps or deletes).
    ["sync_media_handoff", "page_id"],
    // Media looks (0371, owner 2026-11-11): the frames of the page's media an
    // agent looked at, before their looks (both cascade on pages, which
    // erasure keeps).
    ["media_look_frames", "page_id"],
    ["media_looks", "page_id"],
    // AI media describer (0212): links before the descriptions they reference.
    ["ai_media_description_links", "page_id"],
    ["ai_media_descriptions", "page_id"],
    ["ai_media_accelerator_reads", "page_id"],
    // Fast lane health (0215): per-page availability, no fan material.
    ["ai_media_fast_lane_health", "page_id"],
    ["ai_generation_content", "page_id"],
    // Voice-notes lane (0109): both are page-scoped and must be purged
    // explicitly. voice_notes REFERENCES pages WITHOUT cascade (it would block
    // a page delete; erasure keeps the pages catalog row, so we delete the
    // notes — audio bytes, user_id, conversation_ref, provider metadata — here).
    // page_voice_profiles DOES cascade on pages, but erasure preserves the pages
    // row, so the cascade never fires — it too needs an explicit delete.
    ["voice_notes", "platform_account_id"],
    ["page_voice_profiles", "platform_account_id"],
    ["page_dm_threads", "platform_account_id"], // messages ride the cascade
    ["message_archive", "account_id"],
    ["dm_message_archive", "platform_account_id"],
    ["transaction_tip_contexts", "account_id"],
    ["creator_post_tips", "account_id"],
    ["dm_message_daily_aggregates", "platform_account_id"],
    ["ofapi_commands", "page_id"],
    ["fan_earnings_stats", "account_id"],
    ["page_fan_identities", "platform_account_id"],
    // Link-stats lane (0111): both page-scoped, RESTRICT FKs; snapshots first
    // (they reference runs).
    ["page_link_stat_snapshots", "platform_account_id"],
    ["page_link_stat_runs", "platform_account_id"],
    // Traffic sources (0257): the page's link → channel bindings name its
    // links; RESTRICT FK on pages. Channels, contractors and their terms are
    // agency configuration, not the page's, and stay.
    ["traffic_link_bindings", "platform_account_id"],
    // Link ↔ fan (0260): periods before the fans they belong to, those before
    // the walks both reference, then the journal cursor. RESTRICT FKs on pages.
    ["page_link_fan_periods", "platform_account_id"],
    ["page_link_fans", "platform_account_id"],
    ["page_link_fan_walks", "platform_account_id"],
    ["page_link_fan_journal_cursors", "platform_account_id"],
    ["fan_spend_daily", "platform_account_id"],
    ["fan_spend_lifetime", "platform_account_id"],
    ["fan_notes", "platform_account_id"],
    ["page_fan_external_notes", "platform_account_id"],
    ["page_fan_aliases", "platform_account_id"],
    ["page_follows", "platform_account_id"],
    ["page_subscriptions", "platform_account_id"],
    ["page_fans", "platform_account_id"],
    ["daily_followers", "platform_account_id"],
    ["daily_subscribers", "platform_account_id"],
    // Chargebacks and refunds (0454): the page's events name its transactions; Fansly's refund buckets. RESTRICT FK on
    // pages, before the transactions.
    ["payment_reversals", "platform_account_id"],
    ["fansly_refund_buckets", "page_id"],
    // The OnlyFans feed's sightings of a purchase (0341) name the page's
    // transactions: before them. RESTRICT FK on pages.
    ["onlyfans_feed_money_claims", "platform_account_id"],
    // The page's poll of ChatSpace (0342): its lease and the newest of its lists. RESTRICT FK on pages.
    ["onlyfans_feed_poll_leases", "platform_account_id"],
    ["transactions", "platform_account_id"],
    ["revenue_daily", "platform_account_id"],
    ["projection_seq_watermarks", "account_id"],
    ["domain_event_seq", "account_id"],
    // Erasure is the one-way door for the page's secrets too.
    // Soft delete (#72) deliberately keeps these for undelete; without them
    // here a tombstoned page's encrypted credentials were unpurgeable by ANY
    // path (all other credential readers/deleters are active-gated).
    ["page_credentials", "platform_account_id"],
    ["egress_endpoints", "platform_account_id"],
  ];

  // Page erasure retains the fan and the page. A Pulse judgement belongs to the removed DM thread.
  targets.push({
    plane: "hot",
    target: "fan_pulse_reviews",
    action: "cascade",
    rows: await countOf(app, sql`
      select count(*)::text as n from fan_pulse_reviews where page_id in ${pageIds}`),
  });

  targets.push({
    plane: "hot",
    target: "fan_pulse_dates",
    action: "cascade",
    rows: await countOf(app, sql`
      select count(*)::text as n from fan_pulse_dates where page_id in ${pageIds}`),
  });

  // page_dm_messages counted separately (cascade of page_dm_threads).
  targets.push({
    plane: "hot",
    target: "page_dm_messages",
    action: "cascade",
    rows: await countOf(app, sql`
      select count(*)::text as n from page_dm_messages
      where platform_account_id in ${pageIds}`),
  });

  // The shift book (0469) is computed from the page's minutes and sends, deleted below: every day of a login on the page
  // is computed live from now on (marked first), and the book's pieces that name the page go — a look-in's row, a
  // shift's cached work (the shift row itself stays, as it is).
  const bookDays = sql`select distinct (m.minute at time zone 'Europe/Moscow')::date as day, m.user_id from chatter_activity_minutes m
      where m.page_id in ${pageIds}
    union
    select distinct (a.observed_at at time zone 'Europe/Moscow')::date, a.user_id from client_send_attributions a where a.page_id in ${pageIds}`;
  const namesPage = sql`exists (select 1 from jsonb_array_elements(coalesce(work -> 'pages', '[]'::jsonb) || coalesce(work -> 'messages', '[]'::jsonb)) as e
      where e ->> 0 in (select label from pages where id in ${pageIds}))`;
  targets.push({
    plane: "hot", target: "shift_book_dirty_days", action: "rewrite",
    rows: await countOf(app, sql`select count(*)::text as n from (${bookDays}) x`),
    run: tx => execCount(tx, sql`insert into shift_book_dirty_days (day, user_id, reason)
      select day, user_id, 'erasure' from (${bookDays}) x on conflict (day, user_id) do nothing`),
  });
  targets.push({
    plane: "hot", target: "chatter_visits", action: "delete",
    rows: await countOf(app, sql`select count(*)::text as n from chatter_visits where ${namesPage}`),
    run: tx => execCount(tx, sql`delete from chatter_visits where ${namesPage}`),
  });
  targets.push({
    plane: "hot", target: "shifts.work", action: "rewrite",
    rows: await countOf(app, sql`select count(*)::text as n from shifts where work is not null and ${namesPage}`),
    run: tx => execCount(tx, sql`update shifts set work = null, work_revision = null where work is not null and ${namesPage}`),
  });

  for (const [table, column] of deletions) {
    const target = simple(table, column);
    target.rows = await countOf(app, sql`
      select count(*)::text as n from ${sql.raw(`"${table}"`)}
      where ${sql.raw(`"${column}"`)} in ${pageIds}`);
    targets.push(target);
  }

  // Chat Memory (0307): an orphaned fan's «same person» pairs go first (RESTRICT).
  const orphanLinkPred = sql`fan_id in (select id from fans where ${orphanPred})
    or other_fan_id in (select id from fans where ${orphanPred})`;
  targets.push({
    plane: "hot",
    target: "fan_links (orphaned fans)",
    action: "delete",
    rows: linkedFanIds.length === 0
      ? 0
      : await countOf(app, sql`select count(*)::text as n from fan_links where ${orphanLinkPred}`),
    run: (tx) => linkedFanIds.length === 0 ? Promise.resolve(0) : execCount(tx, sql`delete from fan_links where ${orphanLinkPred}`),
  });

  targets.push({
    plane: "hot",
    target: "fans (orphaned)",
    action: "delete",
    rows: linkedFanIds.length === 0
      ? 0
      : await countOf(app, sql`select count(*)::text as n from fans where ${orphanPred}`),
    run: async (tx) => {
      if (linkedFanIds.length === 0) {
        return 0;
      }
      // fan_earnings_stats RESTRICTs fans; rows on these pages are already
      // gone by this point in the target order, elsewhere-rows keep the fan.
      return execCount(tx, sql`delete from fans where ${orphanPred}`);
    },
  });

  return targets;
}

// ---------------------------------------------------------------------------
// Ledger targets (hot partitions via the parent + parked partitions)

async function ledgerTargets(
  app: Db,
  scope: ResolvedScope,
  lineage: LedgerLineage | null,
): Promise<WorkTarget[]> {
  const targets: WorkTarget[] = [];
  const parked = await listParkedTables(app);

  // `listParkedTables` already returns fully qualified, quoted references; the
  // plan's display name is the same string with the quotes taken out, so a
  // tombstone still says which schema a target lived in.
  const eventSources = [
    { name: "domain_events", from: "domain_events" },
    ...parked.domainEvents.map((ref) => ({ name: ref.replaceAll('"', ""), from: ref })),
  ];
  const obsSources = [
    { name: "observations", from: "observations" },
    ...parked.observations.map((ref) => ({ name: ref.replaceAll('"', ""), from: ref })),
  ];

  // Companion key tables are unpartitioned and never tier — their rows for
  // erased events/observations go by id, whatever plane the row lived in.
  const eventIds = lineage?.eventIds ?? null;
  targets.push({
    plane: "ledger",
    target: "domain_event_keys",
    action: "delete",
    rows: eventIds
      ? (eventIds.length === 0 ? 0 : await countOf(app, sql`
          select count(*)::text as n from domain_event_keys
          where event_id in ${eventIds}`))
      : await countOf(app, sql`
          select count(*)::text as n from domain_event_keys
          where account_id in ${scope.pageIds}`),
    run: (tx) => eventIds
      ? (eventIds.length === 0 ? Promise.resolve(0) : execCount(tx, sql`
          delete from domain_event_keys where event_id in ${eventIds}`))
      : execCount(tx, sql`
          delete from domain_event_keys where account_id in ${scope.pageIds}`),
  });

  for (const source of eventSources) {
    targets.push({
      plane: "ledger",
      target: source.name,
      action: "delete",
      rows: await countOf(app, sql`
        select count(*)::text as n from ${sql.raw(source.from)} where ${eventPredSql(scope)}`),
      run: (tx) => execCount(tx, sql`
        delete from ${sql.raw(source.from)} where ${eventPredSql(scope)}`),
    });
  }

  const obsPred = lineage
    ? (lineage.eraseObsIds.length === 0
      ? null
      : sql`id in ${lineage.eraseObsIds}`)
    : observationPagePredSql(scope);

  targets.push({
    plane: "ledger",
    target: "observation_keys",
    action: "delete",
    rows: lineage
      ? (lineage.eraseObsIds.length === 0 ? 0 : await countOf(app, sql`
          select count(*)::text as n from observation_keys
          where observation_id in ${lineage.eraseObsIds}`))
      : await countOf(app, sql`
          select count(*)::text as n from observation_keys k
          where exists (select 1 from observations o
                        where o.id = k.observation_id and ${observationPagePredSql(scope)})`),
    run: (tx) => lineage
      ? (lineage.eraseObsIds.length === 0 ? Promise.resolve(0) : execCount(tx, sql`
          delete from observation_keys where observation_id in ${lineage.eraseObsIds}`))
      : execCount(tx, sql`
          delete from observation_keys k
          using observations o
          where o.id = k.observation_id and ${observationPagePredSql(scope)}`),
  });

  for (const source of obsSources) {
    targets.push({
      plane: "ledger",
      target: source.name,
      action: "delete",
      rows: obsPred === null ? 0 : await countOf(app, sql`
        select count(*)::text as n from ${sql.raw(source.from)} where ${obsPred}`),
      run: (tx) => obsPred === null ? Promise.resolve(0) : execCount(tx, sql`
        delete from ${sql.raw(source.from)} where ${obsPred}`),
    });
  }

  return targets;
}

// ---------------------------------------------------------------------------
// Lake rewrite

interface LakeTarget extends ErasureTarget {
  file: LakeManifestFile;
  parquet: string;
  restricted: boolean;
  pred: string;
}

async function lakeTargets(
  app: Db,
  scope: ResolvedScope,
  lakeFiles: LakeManifestFile[],
  lineage: LedgerLineage | null,
): Promise<LakeTarget[]> {
  const targets: LakeTarget[] = [];
  if (lakeFiles.length === 0) {
    return targets;
  }
  await withDuckDb(async (run) => {
    for (const file of lakeFiles) {
      const selected = file.table === "domain_events"
        ? duckdbEventPred(scope)
        : duckdbObservationPred(scope, lineage?.eraseObsIds ?? []);
      // A payload match must not reselect an envelope already classified as
      // shared/unknown-exclusive by the raw codec or event lineage.
      const shared = file.table === "observations" ? lineage?.sharedObsIds ?? [] : [];
      const pred = shared.length > 0 ? `(${selected}) AND id NOT IN (${shared.join(",")})` : selected;
      const parquets: Array<{ path: string; restricted: boolean }> = [
        { path: file.parquetPath, restricted: false },
      ];
      if (file.manifest.restrictedRowCount > 0) {
        parquets.push({ path: file.restrictedParquetPath, restricted: true });
      }
      for (const parquet of parquets) {
        const counted = await run(
          `SELECT count(*)::bigint AS n FROM read_parquet('${duckdbEscape(parquet.path)}') WHERE ${pred}`,
        );
        const matching = Number(counted[0]?.n ?? 0);
        if (matching === 0) {
          continue;
        }
        targets.push({
          plane: "lake",
          target: parquet.restricted
            ? `restricted/${file.table}/${path.basename(path.dirname(parquet.path))}/${path.basename(parquet.path)}`
            : file.relPath + ".parquet",
          action: "rewrite",
          rows: matching,
          file,
          parquet: parquet.path,
          restricted: parquet.restricted,
          pred,
        });
      }
    }
  });
  return targets;
}

/** Filter-out rewrite: keep everything NOT matching, refresh the manifest
 * (counts, checksums, id bounds) and append an erasure record to it. */
async function rewriteLakeTarget(scopeRef: string, target: LakeTarget): Promise<number> {
  let removed = 0;
  await withDuckDb(async (run) => {
    const source = duckdbEscape(target.parquet);
    const tmp = `${target.parquet}.erasure.tmp`;
    const before = Number(
      (await run(`SELECT count(*)::bigint AS n FROM read_parquet('${source}')`))[0]?.n ?? 0,
    );
    await run(
      // NULL-safe: a row the predicate cannot decide (a page-less row under a
      // page scope, a pointer-only row's NULL payload, an event with no fan
      // ref) is KEPT, as the plan's `WHERE pred` count left it out. A bare
      // `NOT (pred)` dropped every such row together with the targets.
      `COPY (SELECT * FROM read_parquet('${source}') WHERE NOT COALESCE((${target.pred}), FALSE)) `
      + `TO '${duckdbEscape(tmp)}' (FORMAT parquet)`,
    );
    const after = Number(
      (await run(`SELECT count(*)::bigint AS n FROM read_parquet('${duckdbEscape(tmp)}')`))[0]?.n ?? 0,
    );
    removed = before - after;
    await rename(tmp, target.parquet);

    const manifest = JSON.parse(await readFile(target.file.manifestPath, "utf8")) as TieringManifest;
    if (target.restricted) {
      manifest.restrictedRowCount = after;
      manifest.restrictedSha256 = await sha256File(target.parquet);
    } else {
      manifest.rowCount = after;
      manifest.sha256 = await sha256File(target.parquet);
    }
    const boundsSources = [`read_parquet('${duckdbEscape(target.file.parquetPath)}')`];
    if (manifest.restrictedRowCount > 0) {
      boundsSources.push(`read_parquet('${duckdbEscape(target.file.restrictedParquetPath)}')`);
    }
    const bounds = await run(
      `SELECT min(id)::bigint AS lo, max(id)::bigint AS hi FROM (`
      + boundsSources.map((from) => `SELECT id FROM ${from}`).join(" UNION ALL ")
      + `)`,
    );
    manifest.minId = bounds[0]?.lo === null || bounds[0]?.lo === undefined ? null : Number(bounds[0].lo);
    manifest.maxId = bounds[0]?.hi === null || bounds[0]?.hi === undefined ? null : Number(bounds[0].hi);
    manifest.erasures = [
      ...(manifest.erasures ?? []),
      { scopeRef, removedRows: removed, at: new Date().toISOString() },
    ];
    await writeFile(target.file.manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  });
  return removed;
}

// ---------------------------------------------------------------------------
// Plan & execute

interface ErasureWork {
  scope: ResolvedScope;
  hot: WorkTarget[];
  ledger: WorkTarget[];
  lake: LakeTarget[];
  lineage: LedgerLineage | null;
  catalog: CapturePayloadCatalogWork;
  lakeFiles: LakeManifestFile[];
}

async function buildWork(app: Db, input: ErasureScopeInput): Promise<ErasureWork> {
  const scope = await resolveScope(app, input);
  if (scope.input.scopeType !== "fan" && scope.nativeRefs.length) {
    // Team-level receipts have no native_account_ref. Preserve their exact
    // bytes when a bystander still owns part of the envelope, and report that
    // residual under the same shared-observation rule used by fan erasure.
    const receipts = await rows<{ id: string; observation_id: string | null; refs: string[] }>(app, sql`
      select w.id::text,k.observation_id::text, w.payload->'payload'->'account_ids' as refs
      from ofapi_webhook_events w left join observation_keys k on k.source='webhook' and k.idempotency_key=w.idempotency_key
      where jsonb_typeof(w.payload->'payload'->'account_ids')='array'`);
    const exclusive = new Set<number>(); const shared = new Set<number>(); const receiptIds: number[] = [];
    for (const row of receipts) {
      if (!row.refs.some(ref => scope.nativeRefs.includes(ref))) continue;
      if (row.refs.every(ref => scope.nativeRefs.includes(ref))) {
        receiptIds.push(Number(row.id)); if (row.observation_id) exclusive.add(Number(row.observation_id));
      } else if (row.observation_id) shared.add(Number(row.observation_id));
    }
    // Every raw response, including overlapping scans, is considered. A
    // failed parser leaves unknown scope visible as a retained residual.
    const captures = await rows<{ id: string; payload: { body?: string } }>(app, sql`
      select id::text,payload from observations where producer='ofapi:admin' and kind='ofapi_webhook_deliveries'`);
    for (const capture of captures) {
      try {
        const body = JSON.parse(capture.payload.body ?? "null");
        if (!Array.isArray(body?.data)) { shared.add(Number(capture.id)); continue; }
        const refs = body.data.flatMap((attempt: { payload?: { account_id?: string; payload?: { account_ids?: string[] } } }) =>
          attempt.payload?.account_id ? [attempt.payload.account_id] : attempt.payload?.payload?.account_ids ?? []);
        const matched = refs.some((ref: string) => scope.nativeRefs.includes(ref));
        if (!matched) continue;
        const fullyScoped = body.data.every((attempt: { payload?: { account_id?: string; payload?: { account_ids?: string[] } } }) =>
          attempt.payload?.account_id || attempt.payload?.payload?.account_ids?.length);
        if (fullyScoped && refs.every((ref: string) => scope.nativeRefs.includes(ref))) exclusive.add(Number(capture.id));
        else shared.add(Number(capture.id));
      } catch { shared.add(Number(capture.id)); }
    }
    scope.ofapiExclusiveObservationIds = [...exclusive]; scope.ofapiExclusiveReceiptIds = receiptIds;
    scope.ofapiSharedObservations = shared.size;
  }
  // The catalog scan runs FIRST because the fan lineage consumes it: a body
  // that carries the subject names the envelopes that must go with it.
  const subject: CapturePayloadErasureSubject | null = scope.fanRef === null
    ? null
    : { ...capturePayloadErasureSubject(scope.fanRef), wsRefs: [scope.fanRef, ...scope.fanGroupIds] };
  const catalog = await buildCapturePayloadCatalogWork(app, {
    scopeType: scope.input.scopeType,
    pageIds: scope.pageIds,
    subject,
  });
  const lakeFiles = await listLakeManifests(app);
  const lineage = scope.input.scopeType === "fan"
    ? await collectFanLineage(app, scope, lakeFiles, catalog)
    : null;
  const hot = scope.input.scopeType === "fan"
    ? await fanHotTargets(app, scope, lineage!)
    : await pageHotTargets(app, scope);
  return {
    scope,
    hot,
    ledger: await ledgerTargets(app, scope, lineage),
    lake: await lakeTargets(app, scope, lakeFiles, lineage),
    lineage,
    catalog,
    lakeFiles,
  };
}

function workToPlan(work: ErasureWork): ErasurePlan {
  // The catalog row is a plan for the objects IN SCOPE, not a promise that all
  // of them die: how many actually do depends on which envelopes survive this
  // run, which is only knowable after the delete transaction commits. The
  // executed counts report the real split (erased vs kept), the same way
  // `sharedObservations` reports the inline plane's kept survivors.
  const catalogTarget: ErasureTarget = {
    ...CATALOG_TARGET,
    rows: work.catalog.matches.length,
  };
  const targets = [...work.hot, ...work.ledger, ...work.lake, catalogTarget]
    .map(({ plane, target, action, rows: rowCount }) => ({ plane, target, action, rows: rowCount }));
  return {
    scopeType: work.scope.input.scopeType,
    scopeRef: work.scope.scopeRef,
    targets,
    sharedObservations: (work.lineage?.sharedObsIds.length ?? 0) + (work.scope.ofapiSharedObservations ?? 0),
    customOrdersLeftAmbiguous: work.scope.customOrdersLeftAmbiguous ?? 0,
    totalRows: targets.reduce((sum, target) => sum + target.rows, 0),
    resolvedPageIds: [...new Set(work.scope.pageIds)].sort((left, right) => left - right),
    resolvedFanGroupIds: [...new Set(work.scope.fanGroupIds)].sort(),
  };
}

/** Dry run — read-only; the CLI records the tombstone and audit. */
export async function planErasure(app: Db, input: ErasureScopeInput): Promise<ErasurePlan> {
  return workToPlan(await buildWork(app, input));
}

export interface ErasureExecutionResult {
  plan: ErasurePlan;
  executedCounts: Record<string, number>;
  logId: number;
}

/**
 * The irreversible act. Hot + ledger deletes run in ONE transaction; the
 * lake rewrite follows after commit (filesystem work can't join it). The
 * tombstone is written BEFORE any deletion and completed with the actual
 * counts after. An unresolved execution is a mid-flight death and must be
 * re-run to convergence; the successful retry supersedes that exact scope.
 */
export async function executeErasure(
  app: Db,
  input: ErasureScopeInput,
  options: { initiatedBy: number; auditSource?: string },
): Promise<ErasureExecutionResult> {
  return withErasureExecutionLock(app, () => app.db.transaction(async tx => {
    // Owner actions hold this mutex through capture and subject indexing.
    // Acquire it BEFORE planning so a late receipt cannot arrive between
    // lineage discovery and the exclusive page fence. This transaction owns
    // only the lock; the existing erasure commits and recovery remain intact.
    await tx.execute(sql`select pg_advisory_xact_lock(9003011, 1)`);
    return executeErasureLocked(app, input, options);
  }));
}

async function executeErasureLocked(
  app: Db,
  input: ErasureScopeInput,
  options: { initiatedBy: number; auditSource?: string },
): Promise<ErasureExecutionResult> {
  const {
    insertErasureLog,
    completeErasureLogAndSupersedeScope,
    acquireErasureFenceExclusiveLocks,
    ERASURE_EXECUTION_PROTOCOL,
  } =
    await import("@agency_hub_core/db");
  const work = await buildWork(app, input);
  const plan = workToPlan(work);

  // The tombstone (with the resolved page ids in its plan) commits BEFORE
  // the delete transaction: writers that lose the lock race below re-check
  // the fence after we release and see this row.
  const logRow = await insertErasureLog(app.db, {
    scopeType: input.scopeType,
    scopeRef: plan.scopeRef,
    initiatedBy: options.initiatedBy,
    dryRun: false,
    plan: plan as unknown as Record<string, unknown>,
    executionProtocol: ERASURE_EXECUTION_PROTOCOL,
  });

  const executedCounts: Record<string, number> = {};
  const record = (target: ErasureTarget, count: number) => {
    const key = `${target.plane}:${target.target}:${target.action}`;
    executedCounts[key] = (executedCounts[key] ?? 0) + count;
  };

  await app.db.transaction(async (tx) => {
    // PR4 non-resurrection fence: exclusive advisory locks over every
    // resolved page id, sorted, BEFORE any deletion — in-flight archive/
    // projection writers finish first; later writers fail their shared
    // try-lock and defer, then re-check the fence post-commit. WAIVER
    // (owner-acknowledged): the subscription/presence/spend projections
    // replay the same retained journal but are OUT of the Wave-1 fence
    // scope — they rebuild aggregate/status rows, not fan transcripts.
    await acquireErasureFenceExclusiveLocks(tx as unknown as Db["db"], work.scope.pageIds);
    for (const target of [...work.hot, ...work.ledger]) {
      if (target.run) {
        record(target, await target.run(tx as unknown as Db["db"]));
      } else {
        record(target, target.rows); // cascades ride their parent delete
      }
    }
  });

  for (const target of work.lake) {
    record(target, await rewriteLakeTarget(plan.scopeRef, target));
  }

  // G5 slice 3b — the catalog plane, in the SAME run and deliberately AFTER
  // the delete transaction AND the lake rewrite: "no surviving envelope
  // reference" is only true once those deletes are visible, and a tiered row
  // the lake still holds after its rewrite is a surviving reference too.
  // Bounded batches, each its own transaction under the erasure fence, each
  // independently resumable.
  const catalogOutcome = await sweepCapturePayloadCatalog(app, {
    scopeRef: plan.scopeRef,
    pageIds: work.scope.pageIds,
    matches: work.catalog.matches,
    lakeReferenced: await lakeCatalogReferences(work.lakeFiles, work.catalog.matches),
  });
  record({ ...CATALOG_TARGET, rows: work.catalog.matches.length }, catalogOutcome.deleted.length);

  const catalogJournal = capturePayloadCatalogJournal(catalogOutcome);
  const resolution = await completeErasureLogAndSupersedeScope(app.db, {
    id: logRow.id,
    scopeType: input.scopeType,
    scopeRef: plan.scopeRef,
    resolvedPageIds: plan.resolvedPageIds,
    executionProtocol: ERASURE_EXECUTION_PROTOCOL,
    executedCounts: {
      ...executedCounts,
      sharedObservationsKept: plan.sharedObservations,
      // The catalog journal lives ONLY in the tombstone, never in the numeric
      // executedCounts the caller gets back: it carries a manifest array and a
      // "kept" count that is legitimately non-zero on a converged re-run, and
      // the result contract is "every count reaches zero when the erasure has
      // converged".
      ...catalogJournal,
    },
  });
  if (!resolution) {
    throw new Error(`Erasure log ${logRow.id} could not be completed`);
  }

  // Dual-write choke point: audit_events + an operator observation.
  // The observation's account_id is NULL by design — the erasure's own audit
  // trail must be structurally unreachable by a later re-run of itself.
  await recordAudit(app, {
    source: options.auditSource ?? "cli",
    actorUserId: options.initiatedBy,
    eventType: "erasure.executed",
    metadata: {
      scopeRef: plan.scopeRef,
      logId: logRow.id,
      totalRows: plan.totalRows,
      sharedObservationsKept: plan.sharedObservations,
      capturePayloadObjectsErased: catalogOutcome.deleted.length,
      capturePayloadObjectsKept: catalogOutcome.retained,
      supersededLogIds: resolution.supersededIds,
    },
  });

  app.logger.info(
    {
      scopeRef: plan.scopeRef,
      totalRows: plan.totalRows,
      logId: logRow.id,
      capturePayloadObjectsErased: catalogOutcome.deleted.length,
      capturePayloadObjectsKept: catalogOutcome.retained,
      supersededLogIds: resolution.supersededIds,
    },
    "Erasure executed",
  );
  return { plan, executedCounts, logId: logRow.id };
}
