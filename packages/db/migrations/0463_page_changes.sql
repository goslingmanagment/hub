-- agency-hub:rollback-compatible — three new tables, a trigger of their own, nullable or defaulted columns with their checks and indexes on fansly_write_commands and page_publishing_settings, and a wider step check: the previous image neither reads nor writes any of them, never writes a `manage_*` command, and finds none queued (nothing enqueues one while every page's `manage_enabled` is false and every management route unverified).
-- 0463_page_changes.sql
--
-- Page management (docs/plans/2026-12-10-page-management): a change of a Fansly page's face — its display name and bio,
-- profile tags, automated messages, tiers' words and order, walls and their order, pins — is a work object of Hub,
-- prepared by the owner's console or an agent key, approved by either, carried out by the page's actor through the
-- page's browser (resource `manage.background`), one step at a time, read before and after.
--
--   page_change_sets   — what one request asked for: its door, who prepared and approved it, why.
--   page_changes       — one logical change of one entity (or one collection) of the page: what Hub knew of it before
--                        (`before_snapshot`), what is wanted (`desired`, its sha256 the approval names), what the
--                        live read found right before the write, and what the read after it found.
--   page_change_steps  — the change compiled into the site's own requests, in order (`seq_no`): each one write.
--
-- Once a change leaves the draft its intent is frozen (a BEFORE UPDATE trigger: never a DELETE trigger, so a page's
-- erasure goes on). One open change per page and entity, an `unknown` one included: a write that may have gone is
-- quarantined until the owner or an agent resolves it, even under a new id.
--
-- Each step's write is one `fansly_write_commands` row (`manage_*`), linked one way (`page_change_step_id`): the
-- command keeps its at-most-once states and its attempt as every Hub write; a step never names its command.
--
-- `page_publishing_settings.manage_enabled` is the page's own switch of management, off; `manage_autostop_reason`
-- and `manage_autostopped_at` the stop a 401/403/429 or a challenge puts on it beside the publishing's own.

set local lock_timeout = '5s';

create table page_change_sets (
  id bigserial primary key,
  page_id bigint not null references pages(id) on delete restrict,
  title text,
  -- The door: the owner's console, an agent key, a person's door (phase 2), or a rollback the server derived from
  -- `parent_change_set_id` (never a client's word).
  source text not null,
  -- No action (checked at the statement's end): a page's erasure deletes a set and its undo in one statement.
  parent_change_set_id bigint references page_change_sets(id),
  idempotency_key text not null,
  status text not null default 'draft',
  status_reason text,
  reason text not null,
  prepared_by_user_id bigint references users(id) on delete restrict,
  prepared_by_agent_key_id bigint references agent_keys(id) on delete restrict,
  approved_by_user_id bigint references users(id) on delete restrict,
  approved_by_agent_key_id bigint references agent_keys(id) on delete restrict,
  approve_idempotency_key text,
  approve_reason text,
  created_at timestamptz not null default now(),
  approved_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint page_change_sets_source_check check (source in ('owner_ui', 'agent_key', 'person_door', 'rollback')),
  constraint page_change_sets_rollback_check check ((source = 'rollback') = (parent_change_set_id is not null)),
  constraint page_change_sets_status_check check (status in ('draft', 'approved', 'running', 'applied', 'stopped', 'discarded')),
  constraint page_change_sets_title_check check (title is null or length(title) between 1 and 200),
  constraint page_change_sets_reason_check check (length(btrim(reason)) between 3 and 500),
  constraint page_change_sets_idempotency_check check (length(idempotency_key) between 1 and 200),
  constraint page_change_sets_prepared_by_check check (num_nonnulls(prepared_by_user_id, prepared_by_agent_key_id) = 1),
  constraint page_change_sets_approved_check check (
    (status in ('draft', 'discarded') and approved_at is null and approved_by_user_id is null and approved_by_agent_key_id is null)
    or (status not in ('draft', 'discarded') and approved_at is not null and num_nonnulls(approved_by_user_id, approved_by_agent_key_id) = 1)
    or (status = 'discarded' and approved_at is not null)
  ),
  constraint page_change_sets_finished_check check ((status in ('applied', 'stopped', 'discarded')) = (finished_at is not null))
);

create unique index page_change_sets_idempotency_uidx on page_change_sets (page_id, idempotency_key);
create index page_change_sets_page_idx on page_change_sets (page_id, id desc);

create table page_changes (
  id bigserial primary key,
  page_id bigint not null references pages(id) on delete restrict,
  change_set_id bigint not null references page_change_sets(id) on delete restrict,
  seq_no integer not null,
  kind text not null,
  -- The entity it changes (`tier:<id>`, `wall:<id>`, `automated:<id>`, `tags`, `pins:<wallId>`, `display_name`, …).
  entity_key text not null,
  entity_ref text,
  -- What Hub knew before (from its last reads of the page): no fan's data, the page's own face only.
  before_snapshot_json jsonb not null,
  before_observation_id bigint,
  before_observation_received_at timestamptz,
  desired_json jsonb not null,
  desired_sha256 text not null,
  approved_desired_sha256 text,
  -- The live read right before the first write, and the read after the last.
  live_before_snapshot_json jsonb,
  after_snapshot_json jsonb,
  undo_of_change_id bigint references page_changes(id),
  status text not null default 'draft',
  status_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz,
  constraint page_changes_seq_check check (seq_no >= 1),
  constraint page_changes_kind_check check (kind in ('display_name', 'bio', 'tags', 'automated_message', 'tier', 'tier_order', 'wall', 'wall_order', 'pins')),
  constraint page_changes_entity_check check (length(entity_key) between 1 and 120),
  constraint page_changes_sha_check check (desired_sha256 ~ '^[0-9a-f]{64}$' and (approved_desired_sha256 is null or approved_desired_sha256 ~ '^[0-9a-f]{64}$')),
  constraint page_changes_status_check check (status in (
    'draft', 'approved', 'pre_reading', 'waiting_think_time', 'writing', 'verifying',
    'applied', 'stale', 'rejected', 'unknown', 'refused', 'held', 'discarded')),
  constraint page_changes_approved_check check ((status in ('draft', 'discarded')) or approved_desired_sha256 = desired_sha256),
  constraint page_changes_finished_check check ((status in ('applied', 'stale', 'rejected', 'refused', 'discarded')) = (finished_at is not null))
);

create unique index page_changes_set_seq_uidx on page_changes (change_set_id, seq_no);
create index page_changes_page_idx on page_changes (page_id, id desc);
-- One open change per page and entity; an `unknown` or `held` one stays until it is resolved.
create unique index page_changes_open_entity_uidx on page_changes (page_id, entity_key)
  where status in ('draft', 'approved', 'pre_reading', 'waiting_think_time', 'writing', 'verifying', 'unknown', 'held');

create table page_change_steps (
  id bigserial primary key,
  page_id bigint not null references pages(id) on delete restrict,
  change_id bigint not null references page_changes(id) on delete restrict,
  seq_no integer not null,
  -- The management route this step sends (`manage.tag_add`, …).
  step_kind text not null,
  target_ref text,
  -- What the step means (its compiled intent: the tag, the pin, the order), frozen at the change's approval.
  intent_json jsonb not null,
  expected_intermediate_json jsonb,
  -- The live reads of this step (route → {atMs, observationId, response}) and the request it derived of them.
  reads_json jsonb not null default '{}'::jsonb,
  reads_started_at timestamptz,
  params_json jsonb,
  step_before_snapshot_json jsonb,
  step_after_snapshot_json jsonb,
  not_before timestamptz,
  memo_retry_count integer not null default 0,
  state text not null default 'pending',
  state_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz,
  constraint page_change_steps_seq_check check (seq_no >= 1),
  constraint page_change_steps_kind_check check (step_kind in (
    'manage.display_name', 'manage.profile_bio', 'manage.tag_add', 'manage.tag_delete', 'manage.automated_create',
    'manage.automated_edit', 'manage.tier_edit', 'manage.tier_order', 'manage.wall_save', 'manage.wall_order',
    'manage.pin_add', 'manage.pin_move', 'manage.pin_remove')),
  constraint page_change_steps_state_check check (state in (
    'pending', 'pre_reading', 'waiting', 'sending', 'verifying',
    'applied', 'already_matched', 'stale', 'rejected', 'unknown', 'refused', 'held', 'skipped')),
  constraint page_change_steps_memo_retry_check check (memo_retry_count between 0 and 3),
  constraint page_change_steps_finished_check check ((state in ('applied', 'already_matched', 'stale', 'rejected', 'refused', 'skipped')) = (finished_at is not null))
);

create unique index page_change_steps_change_seq_uidx on page_change_steps (change_id, seq_no);
create index page_change_steps_page_idx on page_change_steps (page_id, id desc);

-- The intent of a change is frozen once it leaves the draft; a step's identity always.
create function page_changes_frozen() returns trigger language plpgsql as $$
begin
  if old.status <> 'draft' and (
    new.kind is distinct from old.kind
    or new.entity_key is distinct from old.entity_key
    or new.change_set_id is distinct from old.change_set_id
    or new.seq_no is distinct from old.seq_no
    or new.desired_json is distinct from old.desired_json
    or new.desired_sha256 is distinct from old.desired_sha256
    or new.before_snapshot_json is distinct from old.before_snapshot_json
    or new.approved_desired_sha256 is distinct from old.approved_desired_sha256
    or new.page_id is distinct from old.page_id
  ) then
    raise exception 'page change % is frozen once approved', old.id using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger page_changes_frozen_trg before update on page_changes for each row execute function page_changes_frozen();

create function page_change_steps_frozen() returns trigger language plpgsql as $$
begin
  if new.change_id is distinct from old.change_id
    or new.page_id is distinct from old.page_id
    or new.seq_no is distinct from old.seq_no
    or new.step_kind is distinct from old.step_kind
    or new.intent_json is distinct from old.intent_json
  then
    raise exception 'page change step % keeps its identity and intent', old.id using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger page_change_steps_frozen_trg before update on page_change_steps for each row execute function page_change_steps_frozen();

-- ── a step's write: one command, linked one way ──────────────────────────────

alter table fansly_write_commands drop constraint fansly_write_commands_step_check;
alter table fansly_write_commands add constraint fansly_write_commands_step_check check (step in (
  'upload_create', 'upload_part', 'upload_complete', 'upload_status',
  'account_media', 'account_media_bundle', 'post', 'story', 'post_cancel', 'post_delete',
  'album_create', 'album_media', 'album_rename', 'album_read', 'album_edit',
  'manage_display_name', 'manage_profile_bio', 'manage_tag_add', 'manage_tag_delete', 'manage_automated_create',
  'manage_automated_edit', 'manage_tier_edit', 'manage_tier_order', 'manage_wall_save', 'manage_wall_order',
  'manage_pin_add', 'manage_pin_move', 'manage_pin_remove'));

alter table fansly_write_commands add column page_change_step_id bigint references page_change_steps(id) on delete restrict;

alter table fansly_write_commands
  drop constraint fansly_write_commands_post_only_check,
  -- Without a publication: a cancel or a delete of its named post, an album's new title, or a page change's step.
  add constraint fansly_write_commands_post_only_check check (
    dispatch_id is not null
    or (step in ('post_cancel', 'post_delete') and item = '' and post_ref is not null)
    or (step = 'album_edit' and item = '' and album_ref is not null)
    or (step like 'manage\_%' and item = '' and page_change_step_id is not null)
  ),
  add constraint fansly_write_commands_manage_check check (
    (page_change_step_id is not null) = (step like 'manage\_%')
    and (page_change_step_id is null or (dispatch_id is null and publication_id is null and post_ref is null and album_ref is null))
  );

-- At most one live command a step (a proven `refused` one may be followed by another).
create unique index fansly_write_commands_manage_once_uidx on fansly_write_commands (page_change_step_id)
  where page_change_step_id is not null and state <> 'refused';

-- ── the page's switch of management ──────────────────────────────────────────

alter table page_publishing_settings
  add column manage_enabled boolean not null default false,
  add column manage_autostop_reason text,
  add column manage_autostopped_at timestamptz,
  add constraint page_publishing_settings_manage_autostop_pair_check
    check ((manage_autostop_reason is null) = (manage_autostopped_at is null)),
  add constraint page_publishing_settings_manage_autostop_off_check
    check (not (manage_enabled and manage_autostopped_at is not null));
