import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { livePageSql } from "./realm.ts";

// The write commands of a page's Fansly Sync Engine actor (0300, wall posts PR
// 6): one request Hub sends to Fansly inside a publication's dispatch. This
// file only reads and writes; the state machine — one attempt, the fingerprint
// before the send, never sent again after it may have gone — is the engine's
// (apps/runtime/src/sync/fansly/publish). Every transition here is a
// compare-and-set on the state it leaves, so two writers can never both move
// one row.

export const FANSLY_WRITE_STEPS = [
  "upload_create",
  // Wall posts PR 8 (0304): one part of an upload's bytes, and one read of
  // the upload's processing.
  "upload_part",
  "upload_complete",
  "upload_status",
  "account_media",
  "account_media_bundle",
  "post",
  "story",
  "post_cancel",
  // 0305: a published post deleted from the wall (the owner's, 2026-10-24).
  "post_delete",
  // 0323: a vault album created, and its media added to it in one request.
  "album_create",
  "album_media",
  // 0347: a card of the album renamed to its file's name.
  "album_rename",
  // 0352: one page of the album read back once its media are added (a GET,
  // the catalog's own `vault.media`).
  "album_read",
  // 0451: a vault album's own title changed by an agent, with no publication.
  "album_edit",
  // 0477: cards taken out of a vault album, and a vault album deleted, by an
  // agent, with no publication: `album_ref` (and a removal's `album_media_refs`) names it.
  "album_media_remove",
  "album_delete",
  // 0463: a page change's step (page management), with no publication: `page_change_step_id` names it.
  "manage_display_name",
  "manage_profile_bio",
  "manage_tag_add",
  "manage_tag_delete",
  "manage_automated_create",
  "manage_automated_edit",
  "manage_tier_edit",
  "manage_tier_order",
  "manage_wall_save",
  "manage_wall_order",
  "manage_pin_add",
  "manage_pin_move",
  "manage_pin_remove",
] as const;
export type FanslyWriteStep = (typeof FANSLY_WRITE_STEPS)[number];

export const FANSLY_WRITE_STATES = ["queued", "sending", "answered", "rejected", "unknown", "refused"] as const;
export type FanslyWriteState = (typeof FANSLY_WRITE_STATES)[number];

export type FanslyWritePriority = "background" | "urgent";

/** What an admission sent, as recorded before the send. */
export interface FanslyWriteRequestRecord {
  spec: string;
  method: string;
  host: string;
  pathAndQuery: string;
  body: string;
  fingerprint: string;
  /** What the request was derived from: the approval, the file's sha256, the
   *  earlier commands whose results it carries. */
  facts?: unknown;
}

export interface FanslyWriteCommandRecord {
  id: number;
  pageId: number;
  /** Null for a post with no Hub publication (0369): an agent's cancel or
   *  delete of a post placed by hand, by its `postRef`. */
  dispatchId: number | null;
  publicationId: number | null;
  step: FanslyWriteStep;
  /** `media:<position>`, `preview:<position>` (an upload's part `…/part:<k>`,
   *  a read of its processing `…/poll:<k>`), or '' for the publication. */
  item: string;
  priority: FanslyWritePriority;
  notBefore: Date;
  notAfter: Date | null;
  state: FanslyWriteState;
  stateReason: string | null;
  workId: number | null;
  attemptId: number | null;
  notSentCount: number;
  request: FanslyWriteRequestRecord | null;
  requestFingerprint: string | null;
  result: Record<string, unknown> | null;
  httpStatus: number | null;
  observationId: number | null;
  createdAt: Date;
  admittedAt: Date | null;
  settledAt: Date | null;
  /** The post a cancel or a delete takes (0369): every one queued since names
   *  it, a publication's too. Null for every other step and older rows. */
  postRef: string | null;
  /** An album's new title (0451): the album, the title and the description
   *  as Hub knew it when it was asked. Null for every other step. */
  albumEdit?: FanslyAlbumEdit | null;
  /** Cards out of an album, or the album deleted (0477): the album, its title
   *  as Hub knew it, a removal's cards. Null for every other step. */
  albumRemoval?: FanslyAlbumRemoval | null;
  /** A page change's step (0463, page management); null for every other command. */
  pageChangeStepId?: number | null;
}

/** What an `album_edit` command changes (0451). */
export interface FanslyAlbumEdit {
  albumRef: string;
  title: string;
  description: string;
}

/** The steps that take cards out of a vault album or delete it (0477). */
export type FanslyAlbumRemovalStep = "album_media_remove" | "album_delete";

/** What an `album_media_remove` or `album_delete` command takes away (0477). */
export interface FanslyAlbumRemoval {
  albumRef: string;
  /** Its title as Hub knew it when it was asked (null: none known). */
  albumTitle: string | null;
  /** A removal's cards (media ids), as asked; null: the album deleted. */
  mediaRefs: string[] | null;
}

type Row = Record<string, unknown>;

function num(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`fansly_write_commands: expected a safe integer, got ${String(value)}`);
  return parsed;
}

function nullableNum(value: unknown): number | null {
  return value === null || value === undefined ? null : num(value);
}

function date(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

function nullableDate(value: unknown): Date | null {
  return value === null || value === undefined ? null : date(value);
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function toCommand(row: Row): FanslyWriteCommandRecord {
  return {
    id: num(row.id),
    pageId: num(row.page_id),
    dispatchId: nullableNum(row.dispatch_id),
    publicationId: nullableNum(row.publication_id),
    step: row.step as FanslyWriteStep,
    item: String(row.item ?? ""),
    priority: row.priority as FanslyWritePriority,
    notBefore: date(row.not_before),
    notAfter: nullableDate(row.not_after),
    state: row.state as FanslyWriteState,
    stateReason: (row.state_reason as string | null) ?? null,
    workId: nullableNum(row.work_id),
    attemptId: nullableNum(row.attempt_id),
    notSentCount: num(row.not_sent_count ?? 0),
    request: record(row.request) as FanslyWriteRequestRecord | null,
    requestFingerprint: (row.request_fingerprint as string | null) ?? null,
    result: record(row.result),
    httpStatus: nullableNum(row.http_status),
    observationId: nullableNum(row.observation_id),
    createdAt: date(row.created_at),
    admittedAt: nullableDate(row.admitted_at),
    settledAt: nullableDate(row.settled_at),
    postRef: (row.post_ref as string | null | undefined) ?? null,
    albumEdit: row.step === "album_edit" && typeof row.album_ref === "string"
      ? { albumRef: row.album_ref, title: String(row.album_title ?? ""), description: String(row.album_description ?? "") }
      : null,
    albumRemoval: (row.step === "album_media_remove" || row.step === "album_delete") && typeof row.album_ref === "string"
      ? {
        albumRef: row.album_ref,
        albumTitle: typeof row.album_title === "string" ? row.album_title : null,
        mediaRefs: Array.isArray(row.album_media_refs) ? row.album_media_refs.map(String) : null,
      }
      : null,
    pageChangeStepId: nullableNum(row.page_change_step_id),
  };
}

/** A command row as the repositories read it (page changes read their steps' commands with it). */
export const toFanslyWriteCommand = toCommand;

export interface InsertFanslyWriteCommandInput {
  dispatchId: number;
  step: FanslyWriteStep;
  item: string;
  priority: FanslyWritePriority;
  notBefore: Date;
  notAfter: Date | null;
  /** A cancel's or a delete's post (0369): one live command per page, step
   *  and post, whichever route asks. */
  postRef?: string | null;
}

/**
 * Queue one request of a dispatch (its page and publication are the
 * dispatch's). Null when a row of the same dispatch, step and item — or of
 * the same page, step and post — that was not refused exists: the request is
 * queued, sent or settled already, and is never queued twice.
 */
export async function insertFanslyWriteCommand(db: Database, input: InsertFanslyWriteCommandInput): Promise<FanslyWriteCommandRecord | null> {
  const inserted = await db.execute<Row>(sql`
    insert into fansly_write_commands (page_id, dispatch_id, publication_id, step, item, priority, not_before, not_after, post_ref)
    select d.page_id, d.id, d.publication_id, ${input.step}, ${input.item}, ${input.priority}, ${input.notBefore}, ${input.notAfter},
           ${input.postRef ?? null}
      from publication_dispatches d
     where d.id = ${input.dispatchId} and d.platform = 'fansly'
    on conflict do nothing
    returning *
  `);
  const row = inserted.rows[0];
  return row ? toCommand(row) : null;
}

export type FanslyPostStep = "post_cancel" | "post_delete";

/**
 * Queue a cancel or a delete of a post with no Hub publication (0369): the
 * page's own command, by the post's id. Null when a live command of the same
 * page, step and post exists (a publication's too): never queued twice.
 */
export async function insertFanslyPostCommand(db: Database, input: {
  pageId: number;
  step: FanslyPostStep;
  postRef: string;
  notBefore: Date;
  notAfter: Date | null;
}): Promise<FanslyWriteCommandRecord | null> {
  const inserted = await db.execute<Row>(sql`
    insert into fansly_write_commands (page_id, dispatch_id, publication_id, step, item, priority, not_before, not_after, post_ref)
    values (${input.pageId}, null, null, ${input.step}, '', 'background', ${input.notBefore}, ${input.notAfter}, ${input.postRef})
    on conflict do nothing
    returning *
  `);
  const row = inserted.rows[0];
  return row ? toCommand(row) : null;
}

/** The live command (anything but refused) of a page's post and step,
 *  whichever route queued it; null: none, or only refused ones. */
export async function findFanslyPostCommand(
  db: Database,
  input: { pageId: number; step: FanslyPostStep; postRef: string },
): Promise<FanslyWriteCommandRecord | null> {
  const result = await db.execute<Row>(sql`
    select * from fansly_write_commands
     where page_id = ${input.pageId} and step = ${input.step} and post_ref = ${input.postRef} and state <> 'refused'
     order by id desc limit 1
  `);
  const row = result.rows[0];
  return row ? toCommand(row) : null;
}

/** The commands of posts with no Hub publication that Fansly answered (or
 *  that ended unknown) since `since`: the minutely job asks the reads that
 *  decide them. */
export async function listFanslyPostCommandsSettledSince(db: Database, since: Date): Promise<FanslyWriteCommandRecord[]> {
  const result = await db.execute<Row>(sql`
    select * from fansly_write_commands
     where publication_id is null and post_ref is not null and state in ('answered', 'unknown') and settled_at >= ${since}
     order by id
  `);
  return result.rows.map(toCommand);
}

/**
 * Queue an agent's new title of a page's vault album (0451): no publication,
 * the album, the title and the description named on the row. Null when one is
 * queued or sending for that album already: never two at once.
 */
export async function insertFanslyAlbumEditCommand(db: Database, input: {
  pageId: number;
  edit: FanslyAlbumEdit;
  notBefore: Date;
  notAfter: Date | null;
}): Promise<FanslyWriteCommandRecord | null> {
  const inserted = await db.execute<Row>(sql`
    insert into fansly_write_commands (page_id, dispatch_id, publication_id, step, item, priority, not_before, not_after,
                                       album_ref, album_title, album_description)
    values (${input.pageId}, null, null, 'album_edit', '', 'background', ${input.notBefore}, ${input.notAfter},
            ${input.edit.albumRef}, ${input.edit.title}, ${input.edit.description})
    on conflict do nothing
    returning *
  `);
  const row = inserted.rows[0];
  return row ? toCommand(row) : null;
}

/** A page's `album_edit` commands, newest first: of one album, or of all its albums. */
export async function listFanslyAlbumEditCommands(
  db: Database,
  input: { pageId: number; albumRef?: string; limit?: number },
): Promise<FanslyWriteCommandRecord[]> {
  const result = await db.execute<Row>(sql`
    select * from fansly_write_commands
     where page_id = ${input.pageId} and step = 'album_edit'
       ${input.albumRef === undefined ? sql`` : sql`and album_ref = ${input.albumRef}`}
     order by id desc
     limit ${input.limit ?? 50}
  `);
  return result.rows.map(toCommand);
}

/**
 * Queue an agent's removal of cards from a page's vault album, or its delete
 * of the album (0477): no publication, the album (and a removal's cards)
 * named on the row. Null when a removal of that album is queued or sending
 * already, or the album has a delete that was not refused: never two at once,
 * and one delete of an album ever.
 */
export async function insertFanslyAlbumRemovalCommand(db: Database, input: {
  pageId: number;
  step: FanslyAlbumRemovalStep;
  removal: FanslyAlbumRemoval;
  notBefore: Date;
  notAfter: Date | null;
}): Promise<FanslyWriteCommandRecord | null> {
  const mediaRefs = input.step === "album_media_remove" ? sql`${sql.param(input.removal.mediaRefs ?? [])}::text[]` : sql`null`;
  const inserted = await db.execute<Row>(sql`
    insert into fansly_write_commands (page_id, dispatch_id, publication_id, step, item, priority, not_before, not_after,
                                       album_ref, album_title, album_media_refs)
    values (${input.pageId}, null, null, ${input.step}, '', 'background', ${input.notBefore}, ${input.notAfter},
            ${input.removal.albumRef}, ${input.removal.albumTitle}, ${mediaRefs})
    on conflict do nothing
    returning *
  `);
  const row = inserted.rows[0];
  return row ? toCommand(row) : null;
}

/** A page's commands of one removal step, newest first: of one album, or of all its albums. */
export async function listFanslyAlbumRemovalCommands(
  db: Database,
  input: { pageId: number; step: FanslyAlbumRemovalStep; albumRef?: string; limit?: number },
): Promise<FanslyWriteCommandRecord[]> {
  const result = await db.execute<Row>(sql`
    select * from fansly_write_commands
     where page_id = ${input.pageId} and step = ${input.step}
       ${input.albumRef === undefined ? sql`` : sql`and album_ref = ${input.albumRef}`}
     order by id desc
     limit ${input.limit ?? 50}
  `);
  return result.rows.map(toCommand);
}

/** The removals and deletes of vault albums that Fansly answered (or that
 *  ended unknown) since `since` (0477): the minutely job asks the reads that
 *  decide them. */
export async function listFanslyAlbumRemovalCommandsSettledSince(db: Database, since: Date): Promise<FanslyWriteCommandRecord[]> {
  const result = await db.execute<Row>(sql`
    select * from fansly_write_commands
     where step in ('album_media_remove', 'album_delete') and state in ('answered', 'unknown') and settled_at >= ${since}
     order by id
  `);
  return result.rows.map(toCommand);
}

/** The work row the engine runs the command under (set once, at enqueue). */
export async function setFanslyWriteCommandWork(db: Database, input: { id: number; workId: number }): Promise<void> {
  await db.execute(sql`
    update fansly_write_commands set work_id = ${input.workId}, updated_at = now()
     where id = ${input.id} and work_id is null
  `);
}

export async function getFanslyWriteCommand(
  db: Database,
  id: number,
  options: { forUpdate?: boolean } = {},
): Promise<FanslyWriteCommandRecord | null> {
  const result = await db.execute<Row>(options.forUpdate === true
    ? sql`select * from fansly_write_commands where id = ${id} for update`
    : sql`select * from fansly_write_commands where id = ${id}`);
  const row = result.rows[0];
  return row ? toCommand(row) : null;
}

/** Every command of a dispatch, oldest first: the recorded results of its
 *  earlier steps a later request is derived from. */
/** A file's bytes Hub already uploaded to a page's account: the media Fansly
 *  made of them, and the read that found it done. */
export interface FanslyUploadedMedia {
  sha256: string;
  mediaId: string;
  commandId: number;
  /** The media's file name as that read showed it (0347 on; null: not
   *  recorded): the name of a card it makes in an album. */
  filename: string | null;
}

/**
 * The media Fansly made of these bytes on this page before (the contract
 * §12.7): an upload's read that found it done, under any dispatch of the page,
 * its create naming the bytes. The newest per bytes. Bytes the account
 * already has may fail the upload's completion: they are reused instead.
 */
export async function listFanslyUploadedMedia(db: Database, pageId: number, sha256s: readonly string[]): Promise<FanslyUploadedMedia[]> {
  if (sha256s.length === 0) return [];
  const result = await db.execute<Row>(sql`
    -- The creates naming the bytes come first, once: the planner guesses one read for the jsonb filters and would
    -- otherwise scan every create (and detoast its request) per read.
    with c as materialized (
      select dispatch_id, item, request->'facts'->>'fileSha256' as sha256
        from fansly_write_commands
       where step = 'upload_create' and request->'facts'->>'fileSha256' = any(${sql.param([...sha256s])}::text[])
    )
    select distinct on (c.sha256) c.sha256 as sha256, s.result->>'mediaId' as media_id, s.id as command_id,
           s.result->>'filename' as filename
      from c
      join fansly_write_commands s
        on s.dispatch_id = c.dispatch_id and s.step = 'upload_status'
       and left(s.item, length(c.item) + 6) = c.item || '/poll:'
     where s.page_id = ${pageId} and s.state = 'answered'
       and s.result->>'done' = 'true' and coalesce(s.result->>'mediaId', '') <> ''
     order by c.sha256, s.id desc
  `);
  return result.rows.map((row) => ({
    sha256: String(row.sha256),
    mediaId: String(row.media_id),
    commandId: Number(row.command_id),
    filename: typeof row.filename === "string" && row.filename !== "" ? row.filename : null,
  }));
}

export async function listFanslyWriteCommandsOfDispatch(db: Database, dispatchId: number): Promise<FanslyWriteCommandRecord[]> {
  const result = await db.execute<Row>(sql`
    select * from fansly_write_commands where dispatch_id = ${dispatchId} order by id
  `);
  return result.rows.map(toCommand);
}

/**
 * The admission (the engine's tx 1, beside its attempt row): `queued` →
 * `sending`, with the attempt and the request that is about to go — its
 * fingerprint written BEFORE the send. False: the row is not queued any more
 * (or never was): the admission must not go on.
 */
export async function admitFanslyWriteCommand(db: Database, input: {
  id: number;
  attemptId: number;
  workId: number;
  request: FanslyWriteRequestRecord;
}): Promise<boolean> {
  const result = await db.execute<Row>(sql`
    update fansly_write_commands
       set state = 'sending', state_reason = null, attempt_id = ${input.attemptId}, work_id = ${input.workId},
           request = ${JSON.stringify(input.request)}::jsonb, request_fingerprint = ${input.request.fingerprint},
           admitted_at = now(), updated_at = now()
     where id = ${input.id} and state = 'queued' and attempt_id is null
    returning id
  `);
  return result.rows.length > 0;
}

/**
 * The end of the command's one attempt: `sending` → `answered`, `rejected` or
 * `unknown`, for the attempt that admitted it and no other. False: it is not
 * that attempt's in flight (settled already, or another attempt's).
 */
export async function settleFanslyWriteCommand(db: Database, input: {
  id: number;
  attemptId: number;
  to: "answered" | "rejected" | "unknown";
  reason: string | null;
  result?: Record<string, unknown> | null;
  httpStatus?: number | null;
  observationId?: number | null;
}): Promise<boolean> {
  const result = await db.execute<Row>(sql`
    update fansly_write_commands
       set state = ${input.to}, state_reason = ${input.reason},
           result = ${input.result === undefined || input.result === null ? null : JSON.stringify(input.result)}::jsonb,
           http_status = ${input.httpStatus ?? null}, observation_id = ${input.observationId ?? null},
           settled_at = now(), updated_at = now()
     where id = ${input.id} and state = 'sending' and attempt_id = ${input.attemptId}
    returning id
  `);
  return result.rows.length > 0;
}

/**
 * The command's attempt provably never left (it ended aborted before the
 * send): `sending` → `queued`, its attempt let go. Nothing reached Fansly, so
 * this is no repeat of a send. False: not that attempt's in flight.
 */
export async function requeueFanslyWriteCommand(db: Database, input: { id: number; attemptId: number; reason: string }): Promise<boolean> {
  const result = await db.execute<Row>(sql`
    update fansly_write_commands
       set state = 'queued', state_reason = ${input.reason}, attempt_id = null, admitted_at = null,
           not_sent_count = not_sent_count + 1, updated_at = now()
     where id = ${input.id} and state = 'sending' and attempt_id = ${input.attemptId}
    returning id
  `);
  return result.rows.length > 0;
}

/** Never sent, and never will be: `queued` → `refused` with the reason. */
export async function refuseFanslyWriteCommand(db: Database, input: { id: number; reason: string }): Promise<boolean> {
  const result = await db.execute<Row>(sql`
    update fansly_write_commands
       set state = 'refused', state_reason = ${input.reason}, settled_at = now(), updated_at = now()
     where id = ${input.id} and state = 'queued'
    returning id
  `);
  return result.rows.length > 0;
}

/**
 * Refuse queued publication/post/album commands whose send window has passed by
 * at least `graceMs` (excluding page-change `manage_*` steps and test-realm
 * pages). Touches only `fansly_write_commands`: each page's sync actor closes
 * its own `sync_work` row on its next plan.
 */
export async function refuseExpiredQueuedFanslyWriteCommands(
  db: Database,
  input: { graceMs?: number; limit?: number } = {},
): Promise<number> {
  const graceMs = Math.max(0, Math.floor(input.graceMs ?? 60_000));
  const limit = Math.max(1, Math.min(1_000, Math.floor(input.limit ?? 200)));
  const result = await db.execute<Row>(sql`
    with due as (
      select id
        from fansly_write_commands
       where state = 'queued'
         and page_change_step_id is null
         and not_after is not null
         and not_after <= statement_timestamp() - (${graceMs} * interval '1 millisecond')
         and ${livePageSql(sql`fansly_write_commands.page_id`)}
       order by id
       limit ${limit}
         for update skip locked
    )
    update fansly_write_commands c
       set state = 'refused',
           state_reason = 'window_passed',
           settled_at = now(),
           updated_at = now()
      from due
     where c.id = due.id
       and c.state = 'queued'
    returning c.id
  `);
  return result.rows.length;
}

/** What an upload of a publication's file sends: its bytes' identity, size,
 *  type and name (0297 `publication_files`). */
export interface FanslyWriteFileFacts {
  id: number;
  modelId: number;
  contentSha256: string;
  byteSize: number | null;
  mimeType: string | null;
  originalName: string | null;
  /** The bytes left the disk (0299 retention): nothing to upload. */
  bytesDeletedAt: Date | null;
}

export async function getFanslyWriteFileFacts(db: Database, fileIds: readonly number[]): Promise<FanslyWriteFileFacts[]> {
  if (fileIds.length === 0) return [];
  const result = await db.execute<Row>(sql`
    select id, model_id, content_sha256, byte_size, mime_type, original_name, bytes_deleted_at
      from publication_files where id = any(${sql.param([...fileIds])}::bigint[])
  `);
  return result.rows.map((row) => ({
    id: num(row.id),
    modelId: num(row.model_id),
    contentSha256: String(row.content_sha256),
    byteSize: nullableNum(row.byte_size),
    mimeType: (row.mime_type as string | null) ?? null,
    originalName: (row.original_name as string | null) ?? null,
    bytesDeletedAt: nullableDate(row.bytes_deleted_at),
  }));
}

/** The dispatch a command belongs to (0298): its publication, approval and kind. */
export interface FanslyWriteDispatchFacts {
  id: number;
  publicationId: number;
  pageId: number;
  revisionId: number;
  kind: "create" | "withdraw" | "delete";
  platform: string;
  mode: string;
}

export async function getFanslyWriteDispatch(db: Database, dispatchId: number): Promise<FanslyWriteDispatchFacts | null> {
  const result = await db.execute<Row>(sql`
    select id, publication_id, page_id, revision_id, kind, platform, mode
      from publication_dispatches where id = ${dispatchId}
  `);
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: num(row.id),
    publicationId: num(row.publication_id),
    pageId: num(row.page_id),
    revisionId: num(row.revision_id),
    kind: row.kind as "create" | "withdraw" | "delete",
    platform: String(row.platform),
    mode: String(row.mode),
  };
}

/** What a write of a page reads of its walls and tiers (the contract §3–§4):
 *  the mandatory "Posts" wall (`main_wall`) and the tiers' names — as Hub
 *  collected them, still on the page. */
export interface FanslyWritePageFacts {
  mainWallRefs: string[];
  tierNames: Map<string, string>;
}

export async function getFanslyWritePageFacts(db: Database, pageId: number): Promise<FanslyWritePageFacts> {
  const [walls, tiers] = await Promise.all([
    db.execute<Row>(sql`
      select wall_ref from page_walls
       where page_id = ${pageId} and main_wall is true and missing_since is null
       order by wall_ref
    `),
    db.execute<Row>(sql`
      select tier_ref, name from page_subscription_tiers
       where page_id = ${pageId} and missing_since is null and name is not null
    `),
  ]);
  return {
    mainWallRefs: walls.rows.map((row) => String(row.wall_ref)),
    tierNames: new Map(tiers.rows.map((row) => [String(row.tier_ref), String(row.name)])),
  };
}
