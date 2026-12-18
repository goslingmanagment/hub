-- agency-hub:rollback-compatible — nullable columns on shifts and derived cache tables ignored by previous images
-- 0469_shift_book.sql
--
-- The shift book: everyone's closed work kept as computed, so the team's reads of a long window take its old days
-- from here instead of computing them again from the minutes (runtime services/shift-book.ts). A cache only: what a
-- shift is stays chatter-shifts.ts's, every row here is rewritten by the shift-rows job (team.shift-rows) from the same
-- computation, and the reads fall back to the live count wherever the book is not sure.
--
-- `shifts.work` — the closed shift's computed work as it was written (runtime `ComputedWork` without `ifClosedNow`,
--   every page of it, lossless: its pages, messages and sales maps in their order), `work_revision` — the computation's
--   revision it was written by. Null — not written yet.
-- `chatter_visits` — the look-ins (work that is no shift), each with its computed work: the job replaces its window's.
-- `shift_book_coverage` — per realm, the stretch the job has kept the book of without a hole: [covered_from, covered_to].
-- `shift_book_dirty_days` — the Moscow days (of one login, or of every login: user_id 0) whose old work changed after
--   the job stopped rewriting it (a late send, a hand-in of an old shift, the registry changed): the reads compute
--   those days live. Never cleared by the job: a day once marked stays live.
set local lock_timeout = '5s';

alter table shifts
  add column if not exists work jsonb,
  add column if not exists work_revision integer;

create table if not exists chatter_visits (
  user_id bigint not null references users(id),
  started_at timestamptz not null,
  ended_at timestamptz not null,
  work jsonb not null,
  work_revision integer not null,
  updated_at timestamptz not null default now(),
  constraint chatter_visits_pkey primary key (user_id, started_at),
  constraint chatter_visits_window_check check (ended_at >= started_at)
);
create index if not exists chatter_visits_ended_idx on chatter_visits (ended_at);
-- The reads take the book's window by its start.
create index if not exists chatter_visits_started_idx on chatter_visits (started_at);

create table if not exists shift_book_coverage (
  realm text primary key check (realm in ('live', 'test')),
  covered_from timestamptz not null,
  covered_to timestamptz not null,
  work_revision integer not null,
  updated_at timestamptz not null default now(),
  constraint shift_book_coverage_window_check check (covered_to >= covered_from)
);

create table if not exists shift_book_dirty_days (
  day date not null,
  -- The login whose work of the day changed; 0 — every login's.
  user_id bigint not null default 0,
  marked_at timestamptz not null default now(),
  reason text not null,
  constraint shift_book_dirty_days_pkey primary key (day, user_id)
);
