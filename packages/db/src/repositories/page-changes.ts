// Page management (0463, docs/plans/2026-12-10-page-management): change sets, changes and their steps — the work
// object Hub keeps of a change of a Fansly page's face — and the page's own switch of management. Raw SQL: the tables
// are defined by their migration alone. One writer each: services/page-changes (sets, changes, the owner's switch)
// and the page actor's `manage.background` module (steps, and the change's progress they make).

import { sql } from "drizzle-orm";

import type { PageChangeKind, PageChangeSetStatus, PageChangeSource, PageChangeStatus, PageChangeStepState } from "@agency_hub_core/shared";

import type { Database } from "../client.ts";
import { toFanslyWriteCommand, type FanslyWriteCommandRecord } from "./fansly-write-commands.ts";

type Row = Record<string, unknown>;

const num = (value: unknown): number => Number(value);
const nullableNum = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
const date = (value: unknown): Date => (value instanceof Date ? value : new Date(String(value)));
const nullableDate = (value: unknown): Date | null => (value === null || value === undefined ? null : date(value));
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

export interface PageChangeSetRecord {
  id: number;
  pageId: number;
  title: string | null;
  source: PageChangeSource;
  parentChangeSetId: number | null;
  idempotencyKey: string;
  status: PageChangeSetStatus;
  statusReason: string | null;
  reason: string;
  preparedByUserId: number | null;
  preparedByAgentKeyId: number | null;
  approvedByUserId: number | null;
  approvedByAgentKeyId: number | null;
  approveIdempotencyKey: string | null;
  approveReason: string | null;
  createdAt: Date;
  approvedAt: Date | null;
  finishedAt: Date | null;
}

export interface PageChangeRecord {
  id: number;
  pageId: number;
  changeSetId: number;
  seqNo: number;
  kind: PageChangeKind;
  entityKey: string;
  entityRef: string | null;
  beforeSnapshot: unknown;
  desired: unknown;
  desiredSha256: string;
  approvedDesiredSha256: string | null;
  liveBeforeSnapshot: unknown;
  afterSnapshot: unknown;
  undoOfChangeId: number | null;
  status: PageChangeStatus;
  statusReason: string | null;
  createdAt: Date;
  finishedAt: Date | null;
}

export interface PageChangeStepRecord {
  id: number;
  pageId: number;
  changeId: number;
  seqNo: number;
  stepKind: string;
  targetRef: string | null;
  intent: Record<string, unknown>;
  expectedIntermediate: unknown;
  reads: Record<string, { atMs: number; observationId: number; response: unknown }>;
  readsStartedAt: Date | null;
  params: Record<string, unknown> | null;
  stepBefore: unknown;
  stepAfter: unknown;
  notBefore: Date | null;
  memoRetryCount: number;
  state: PageChangeStepState;
  stateReason: string | null;
  createdAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
}

function toSet(row: Row): PageChangeSetRecord {
  return {
    id: num(row.id),
    pageId: num(row.page_id),
    title: text(row.title),
    source: row.source as PageChangeSource,
    parentChangeSetId: nullableNum(row.parent_change_set_id),
    idempotencyKey: String(row.idempotency_key),
    status: row.status as PageChangeSetStatus,
    statusReason: text(row.status_reason),
    reason: String(row.reason),
    preparedByUserId: nullableNum(row.prepared_by_user_id),
    preparedByAgentKeyId: nullableNum(row.prepared_by_agent_key_id),
    approvedByUserId: nullableNum(row.approved_by_user_id),
    approvedByAgentKeyId: nullableNum(row.approved_by_agent_key_id),
    approveIdempotencyKey: text(row.approve_idempotency_key),
    approveReason: text(row.approve_reason),
    createdAt: date(row.created_at),
    approvedAt: nullableDate(row.approved_at),
    finishedAt: nullableDate(row.finished_at),
  };
}

function toChange(row: Row): PageChangeRecord {
  return {
    id: num(row.id),
    pageId: num(row.page_id),
    changeSetId: num(row.change_set_id),
    seqNo: num(row.seq_no),
    kind: row.kind as PageChangeKind,
    entityKey: String(row.entity_key),
    entityRef: text(row.entity_ref),
    beforeSnapshot: row.before_snapshot_json,
    desired: row.desired_json,
    desiredSha256: String(row.desired_sha256),
    approvedDesiredSha256: text(row.approved_desired_sha256),
    liveBeforeSnapshot: row.live_before_snapshot_json ?? null,
    afterSnapshot: row.after_snapshot_json ?? null,
    undoOfChangeId: nullableNum(row.undo_of_change_id),
    status: row.status as PageChangeStatus,
    statusReason: text(row.status_reason),
    createdAt: date(row.created_at),
    finishedAt: nullableDate(row.finished_at),
  };
}

function toStep(row: Row): PageChangeStepRecord {
  return {
    id: num(row.id),
    pageId: num(row.page_id),
    changeId: num(row.change_id),
    seqNo: num(row.seq_no),
    stepKind: String(row.step_kind),
    targetRef: text(row.target_ref),
    intent: (row.intent_json ?? {}) as Record<string, unknown>,
    expectedIntermediate: row.expected_intermediate_json ?? null,
    reads: (row.reads_json ?? {}) as PageChangeStepRecord["reads"],
    readsStartedAt: nullableDate(row.reads_started_at),
    params: (row.params_json ?? null) as Record<string, unknown> | null,
    stepBefore: row.step_before_snapshot_json ?? null,
    stepAfter: row.step_after_snapshot_json ?? null,
    notBefore: nullableDate(row.not_before),
    memoRetryCount: num(row.memo_retry_count ?? 0),
    state: row.state as PageChangeStepState,
    stateReason: text(row.state_reason),
    createdAt: date(row.created_at),
    updatedAt: date(row.updated_at),
    finishedAt: nullableDate(row.finished_at),
  };
}

const json = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`;

// ── sets ─────────────────────────────────────────────────────────────────────

export async function insertPageChangeSet(db: Database, input: {
  pageId: number;
  title: string | null;
  source: PageChangeSource;
  parentChangeSetId: number | null;
  idempotencyKey: string;
  reason: string;
  preparedByUserId: number | null;
  preparedByAgentKeyId: number | null;
}): Promise<PageChangeSetRecord | null> {
  const result = await db.execute<Row>(sql`
    insert into page_change_sets (page_id, title, source, parent_change_set_id, idempotency_key, reason, prepared_by_user_id, prepared_by_agent_key_id)
    values (${input.pageId}, ${input.title}, ${input.source}, ${input.parentChangeSetId}, ${input.idempotencyKey}, ${input.reason},
            ${input.preparedByUserId}, ${input.preparedByAgentKeyId})
    on conflict (page_id, idempotency_key) do nothing
    returning *
  `);
  return result.rows[0] ? toSet(result.rows[0]) : null;
}

export async function getPageChangeSet(db: Database, id: number, options: { forUpdate?: boolean } = {}): Promise<PageChangeSetRecord | null> {
  const result = await db.execute<Row>(sql`select * from page_change_sets where id = ${id} ${options.forUpdate ? sql`for update` : sql``}`);
  return result.rows[0] ? toSet(result.rows[0]) : null;
}

export async function findPageChangeSetByKey(db: Database, pageId: number, idempotencyKey: string): Promise<PageChangeSetRecord | null> {
  const result = await db.execute<Row>(sql`select * from page_change_sets where page_id = ${pageId} and idempotency_key = ${idempotencyKey}`);
  return result.rows[0] ? toSet(result.rows[0]) : null;
}

export async function listPageChangeSets(db: Database, pageId: number, input: { open: boolean; limit: number }): Promise<PageChangeSetRecord[]> {
  const result = await db.execute<Row>(sql`
    select * from page_change_sets
     where page_id = ${pageId} ${input.open ? sql`and status in ('draft', 'approved', 'running')` : sql``}
     order by id desc
     limit ${input.limit}
  `);
  return result.rows.map(toSet);
}

export async function setPageChangeSetStatus(db: Database, input: {
  id: number;
  status: PageChangeSetStatus;
  reason: string | null;
  approved?: { userId: number | null; agentKeyId: number | null; idempotencyKey: string; reason: string };
}): Promise<PageChangeSetRecord | null> {
  const finished = input.status === "applied" || input.status === "stopped" || input.status === "discarded";
  const result = await db.execute<Row>(sql`
    update page_change_sets set
      status = ${input.status},
      status_reason = ${input.reason},
      ${input.approved ? sql`approved_at = now(), approved_by_user_id = ${input.approved.userId}, approved_by_agent_key_id = ${input.approved.agentKeyId},
        approve_idempotency_key = ${input.approved.idempotencyKey}, approve_reason = ${input.approved.reason},` : sql``}
      finished_at = ${finished ? sql`coalesce(finished_at, now())` : sql`null`},
      updated_at = now()
    where id = ${input.id}
    returning *
  `);
  return result.rows[0] ? toSet(result.rows[0]) : null;
}

// ── changes ──────────────────────────────────────────────────────────────────

export async function insertPageChange(db: Database, input: {
  pageId: number;
  changeSetId: number;
  seqNo: number;
  kind: PageChangeKind;
  entityKey: string;
  entityRef: string | null;
  beforeSnapshot: unknown;
  desired: unknown;
  desiredSha256: string;
  undoOfChangeId: number | null;
}): Promise<PageChangeRecord> {
  const result = await db.execute<Row>(sql`
    insert into page_changes (page_id, change_set_id, seq_no, kind, entity_key, entity_ref, before_snapshot_json, desired_json, desired_sha256, undo_of_change_id)
    values (${input.pageId}, ${input.changeSetId}, ${input.seqNo}, ${input.kind}, ${input.entityKey}, ${input.entityRef},
            ${json(input.beforeSnapshot)}, ${json(input.desired)}, ${input.desiredSha256}, ${input.undoOfChangeId})
    returning *
  `);
  return toChange(result.rows[0]!);
}

export async function listPageChangesOfSets(db: Database, setIds: readonly number[]): Promise<PageChangeRecord[]> {
  if (setIds.length === 0) return [];
  const result = await db.execute<Row>(sql`
    select * from page_changes where change_set_id = any(${`{${setIds.join(",")}}`}::bigint[]) order by change_set_id, seq_no
  `);
  return result.rows.map(toChange);
}

export async function getPageChange(db: Database, id: number, options: { forUpdate?: boolean } = {}): Promise<PageChangeRecord | null> {
  const result = await db.execute<Row>(sql`select * from page_changes where id = ${id} ${options.forUpdate ? sql`for update` : sql``}`);
  return result.rows[0] ? toChange(result.rows[0]) : null;
}

/** The open change of a page's entity, if any (one at most: `page_changes_open_entity_uidx`). */
export async function findOpenPageChange(db: Database, pageId: number, entityKey: string): Promise<PageChangeRecord | null> {
  const result = await db.execute<Row>(sql`
    select * from page_changes
     where page_id = ${pageId} and entity_key = ${entityKey}
       and status in ('draft', 'approved', 'pre_reading', 'waiting_think_time', 'writing', 'verifying', 'unknown', 'held')
  `);
  return result.rows[0] ? toChange(result.rows[0]) : null;
}

export async function approvePageChanges(db: Database, setId: number): Promise<number> {
  const result = await db.execute(sql`
    update page_changes set status = 'approved', approved_desired_sha256 = desired_sha256, updated_at = now()
     where change_set_id = ${setId} and status = 'draft'
  `);
  return result.rowCount ?? 0;
}

export async function setPageChangeStatus(db: Database, input: {
  id: number;
  status: PageChangeStatus;
  reason: string | null;
  liveBefore?: unknown;
  after?: unknown;
}): Promise<void> {
  const finished = input.status === "applied" || input.status === "stale" || input.status === "rejected" || input.status === "refused" || input.status === "discarded";
  await db.execute(sql`
    update page_changes set
      status = ${input.status},
      status_reason = ${input.reason},
      ${input.liveBefore === undefined ? sql`` : sql`live_before_snapshot_json = coalesce(live_before_snapshot_json, ${json(input.liveBefore)}),`}
      ${input.after === undefined ? sql`` : sql`after_snapshot_json = ${json(input.after)},`}
      finished_at = ${finished ? sql`coalesce(finished_at, now())` : sql`null`},
      updated_at = now()
    where id = ${input.id}
  `);
}

// ── steps ────────────────────────────────────────────────────────────────────

export async function insertPageChangeStep(db: Database, input: {
  pageId: number;
  changeId: number;
  seqNo: number;
  stepKind: string;
  targetRef: string | null;
  intent: Record<string, unknown>;
  expectedIntermediate: unknown;
}): Promise<PageChangeStepRecord> {
  const result = await db.execute<Row>(sql`
    insert into page_change_steps (page_id, change_id, seq_no, step_kind, target_ref, intent_json, expected_intermediate_json)
    values (${input.pageId}, ${input.changeId}, ${input.seqNo}, ${input.stepKind}, ${input.targetRef}, ${json(input.intent)},
            ${input.expectedIntermediate === undefined ? null : json(input.expectedIntermediate)})
    returning *
  `);
  return toStep(result.rows[0]!);
}

export async function listPageChangeSteps(db: Database, changeIds: readonly number[]): Promise<PageChangeStepRecord[]> {
  if (changeIds.length === 0) return [];
  const result = await db.execute<Row>(sql`
    select * from page_change_steps where change_id = any(${`{${changeIds.join(",")}}`}::bigint[]) order by change_id, seq_no
  `);
  return result.rows.map(toStep);
}

export async function getPageChangeStep(db: Database, id: number, options: { forUpdate?: boolean } = {}): Promise<PageChangeStepRecord | null> {
  const result = await db.execute<Row>(sql`select * from page_change_steps where id = ${id} ${options.forUpdate ? sql`for update` : sql``}`);
  return result.rows[0] ? toStep(result.rows[0]) : null;
}

/** A step's progress; the fields not named stay. Finished states stamp `finished_at`. */
export async function updatePageChangeStep(db: Database, input: {
  id: number;
  state: PageChangeStepState;
  reason?: string | null;
  reads?: PageChangeStepRecord["reads"];
  readsStartedAt?: Date | null;
  params?: Record<string, unknown> | null;
  stepBefore?: unknown;
  stepAfter?: unknown;
  notBefore?: Date | null;
  memoRetryCount?: number;
  /** Only when the step is in this state now (a lost race writes nothing). */
  from?: readonly PageChangeStepState[];
}): Promise<boolean> {
  const finished = ["applied", "already_matched", "stale", "rejected", "refused", "skipped"].includes(input.state);
  const result = await db.execute(sql`
    update page_change_steps set
      state = ${input.state},
      ${input.reason === undefined ? sql`` : sql`state_reason = ${input.reason},`}
      ${input.reads === undefined ? sql`` : sql`reads_json = ${json(input.reads)},`}
      ${input.readsStartedAt === undefined ? sql`` : sql`reads_started_at = ${input.readsStartedAt},`}
      ${input.params === undefined ? sql`` : sql`params_json = ${input.params === null ? null : json(input.params)},`}
      ${input.stepBefore === undefined ? sql`` : sql`step_before_snapshot_json = ${json(input.stepBefore)},`}
      ${input.stepAfter === undefined ? sql`` : sql`step_after_snapshot_json = ${json(input.stepAfter)},`}
      ${input.notBefore === undefined ? sql`` : sql`not_before = ${input.notBefore},`}
      ${input.memoRetryCount === undefined ? sql`` : sql`memo_retry_count = ${input.memoRetryCount},`}
      finished_at = ${finished ? sql`coalesce(finished_at, now())` : sql`null`},
      updated_at = now()
    where id = ${input.id}
      ${input.from ? sql`and state = any(${`{${input.from.join(",")}}`}::text[])` : sql``}
  `);
  return (result.rowCount ?? 0) > 0;
}

/** Steps after a stop: what was not written of a change is skipped. */
export async function skipPendingPageChangeSteps(db: Database, changeId: number, reason: string): Promise<number> {
  const result = await db.execute(sql`
    update page_change_steps set state = 'skipped', state_reason = ${reason}, finished_at = coalesce(finished_at, now()), updated_at = now()
     where change_id = ${changeId} and state in ('pending', 'pre_reading', 'waiting')
  `);
  return result.rowCount ?? 0;
}

// ── a step's write: its command ──────────────────────────────────────────────

/** The live command of a step (one at most, a refused one aside). */
export async function getPageChangeStepCommand(db: Database, stepId: number, options: { forUpdate?: boolean } = {}): Promise<FanslyWriteCommandRecord | null> {
  const result = await db.execute<Row>(sql`
    select * from fansly_write_commands where page_change_step_id = ${stepId} and state <> 'refused' order by id desc limit 1
    ${options.forUpdate ? sql`for update` : sql``}
  `);
  return result.rows[0] ? toFanslyWriteCommand(result.rows[0]) : null;
}

/** A step's write command, queued (null: the step has a live one already). */
export async function insertPageChangeStepCommand(db: Database, input: { pageId: number; stepId: number; step: string; notBefore: Date }): Promise<FanslyWriteCommandRecord | null> {
  const result = await db.execute<Row>(sql`
    insert into fansly_write_commands (page_id, dispatch_id, publication_id, step, item, priority, not_before, page_change_step_id)
    values (${input.pageId}, null, null, ${input.step}, '', 'background', ${input.notBefore}, ${input.stepId})
    on conflict do nothing
    returning *
  `);
  return result.rows[0] ? toFanslyWriteCommand(result.rows[0]) : null;
}

/** Management writes of a page admitted since `since` (the rolling day's budget; a rollback's apart). */
export async function countPageManageWrites(db: Database, pageId: number, since: Date): Promise<{ all: number; rollback: number }> {
  const result = await db.execute<Row>(sql`
    select count(*)::int as n,
           count(*) filter (where s.source = 'rollback')::int as rollback
      from fansly_write_commands c
      join page_change_steps st on st.id = c.page_change_step_id
      join page_changes ch on ch.id = st.change_id
      join page_change_sets s on s.id = ch.change_set_id
     where c.page_id = ${pageId} and c.page_change_step_id is not null and c.admitted_at >= ${since}
  `);
  const row = result.rows[0] ?? {};
  return { all: num(row.n ?? 0), rollback: num(row.rollback ?? 0) };
}

/** When the page's last management write was admitted (null: never). */
export async function lastPageManageWriteAt(db: Database, pageId: number): Promise<Date | null> {
  const result = await db.execute<Row>(sql`
    select max(admitted_at) as at from fansly_write_commands where page_id = ${pageId} and page_change_step_id is not null
  `);
  return nullableDate(result.rows[0]?.at);
}

// ── the page's switch ────────────────────────────────────────────────────────

export interface PageManageSettings {
  manageEnabled: boolean;
  manageAutostopReason: string | null;
  manageAutostoppedAt: Date | null;
  /** The page's publishing stop (a 401/403/429 to any write stops both). */
  publishingAutostopReason: string | null;
}

export async function getPageManageSettings(db: Database, pageId: number): Promise<PageManageSettings> {
  const result = await db.execute<Row>(sql`
    select manage_enabled, manage_autostop_reason, manage_autostopped_at, autostop_reason
      from page_publishing_settings where page_id = ${pageId}
  `);
  const row = result.rows[0];
  if (!row) return { manageEnabled: false, manageAutostopReason: null, manageAutostoppedAt: null, publishingAutostopReason: null };
  return {
    manageEnabled: row.manage_enabled === true,
    manageAutostopReason: text(row.manage_autostop_reason),
    manageAutostoppedAt: nullableDate(row.manage_autostopped_at),
    publishingAutostopReason: text(row.autostop_reason),
  };
}

/** The owner's switch of a page's management (and the clearing of its stop). */
export async function setPageManageSwitch(db: Database, input: { pageId: number; enabled: boolean; clearAutostop: boolean; userId: number }): Promise<PageManageSettings> {
  await db.execute(sql`
    insert into page_publishing_settings (page_id, manage_enabled, updated_by_user_id, updated_at)
    values (${input.pageId}, false, ${input.userId}, now())
    on conflict (page_id) do nothing
  `);
  await db.execute(sql`
    update page_publishing_settings set
      ${input.clearAutostop ? sql`manage_autostop_reason = null, manage_autostopped_at = null,` : sql``}
      manage_enabled = ${input.enabled} and (${input.clearAutostop} or manage_autostopped_at is null),
      updated_by_user_id = ${input.userId},
      updated_at = now()
    where page_id = ${input.pageId}
  `);
  return getPageManageSettings(db, input.pageId);
}

/** A stop of the page's management (a 401/403/429, a challenge, two readbacks off): off until the owner clears it. */
export async function autostopPageManage(db: Database, pageId: number, reason: string): Promise<boolean> {
  const result = await db.execute(sql`
    update page_publishing_settings
       set manage_enabled = false, manage_autostop_reason = ${reason}, manage_autostopped_at = now(), updated_at = now()
     where page_id = ${pageId} and manage_autostopped_at is null
  `);
  return (result.rowCount ?? 0) > 0;
}

// ── the page actor's questions ───────────────────────────────────────────────

/** An earlier change of the page is under way or waits its turn (one change of a page at a time, by id). */
export async function hasEarlierActivePageChange(db: Database, pageId: number, changeId: number): Promise<boolean> {
  const result = await db.execute<Row>(sql`
    select 1 from page_changes
     where page_id = ${pageId} and id < ${changeId}
       and status in ('approved', 'pre_reading', 'waiting_think_time', 'writing', 'verifying')
     limit 1
  `);
  return result.rows.length > 0;
}

/** A set stopped: its changes not begun are refused with the reason, their steps skipped. */
export async function refuseRestOfPageChangeSet(db: Database, setId: number, reason: string): Promise<number> {
  const result = await db.execute<Row>(sql`
    update page_changes set status = 'refused', status_reason = ${reason}, finished_at = coalesce(finished_at, now()), updated_at = now()
     where change_set_id = ${setId} and status in ('draft', 'approved')
    returning id
  `);
  const ids = result.rows.map((row) => num(row.id));
  if (ids.length > 0) {
    await db.execute(sql`
      update page_change_steps set state = 'skipped', state_reason = ${reason}, finished_at = coalesce(finished_at, now()), updated_at = now()
       where change_id = any(${`{${ids.join(",")}}`}::bigint[]) and state in ('pending', 'pre_reading', 'waiting')
    `);
  }
  return ids.length;
}

/** The page's own publishing writes queued or sending, due before `until` (a page change waits them out). */
export async function countPagePublishingCommandsDue(db: Database, pageId: number, until: Date): Promise<number> {
  const result = await db.execute<Row>(sql`
    select count(*)::int as n from fansly_write_commands
     where page_id = ${pageId} and page_change_step_id is null and state in ('queued', 'sending') and not_before <= ${until}
  `);
  return num(result.rows[0]?.n ?? 0);
}

/** The reasons the page's last written steps ended with, newest first (two readbacks off in a row stop the page). */
export async function lastWrittenPageChangeSteps(db: Database, pageId: number, limit: number): Promise<Array<{ state: PageChangeStepState; reason: string | null }>> {
  const result = await db.execute<Row>(sql`
    select st.state, st.state_reason
      from page_change_steps st
     where st.page_id = ${pageId}
       and st.state in ('applied', 'held', 'unknown', 'rejected')
       and exists (select 1 from fansly_write_commands c where c.page_change_step_id = st.id and c.state in ('answered', 'rejected', 'unknown'))
     order by st.updated_at desc
     limit ${limit}
  `);
  return result.rows.map((row) => ({ state: row.state as PageChangeStepState, reason: text(row.state_reason) }));
}

/** The page's own Fansly account id (`pages.external_page_id`). */
export async function getPageExternalId(db: Database, pageId: number): Promise<string | null> {
  const result = await db.execute<Row>(sql`select external_page_id from pages where id = ${pageId}`);
  return text(result.rows[0]?.external_page_id);
}

/** A set's history in `object_events` (`page_change_set`): who did what through which door; a short summary, never a dump. */
export async function insertPageChangeEvent(db: Database, input: {
  setId: number;
  event: string;
  actorUserId: number | null;
  actorAgentKeyId: number | null;
  door: "api" | "system";
  changes: Record<string, unknown>;
}): Promise<void> {
  await db.execute(sql`
    insert into object_events (object_type, object_id, event, actor_user_id, actor_agent_key_id, door, changes)
    values ('page_change_set', ${String(input.setId)}, ${input.event}, ${input.actorUserId}, ${input.actorAgentKeyId}, ${input.door},
            ${JSON.stringify(input.changes)}::jsonb)
  `);
}
