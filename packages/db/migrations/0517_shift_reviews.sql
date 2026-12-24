-- agency-hub:rollback-compatible — one new table: the previous image never names it.
-- 0517_shift_reviews.sql
--
-- «Разбор смены» of a closed shift, kept ready (apps/runtime/src/services/shift-review-ready.ts). Counted on the spot it
-- takes a second; its first screen is opened all day long. A row is a copy of the live computation, written by the job
-- `team.shift-reviews` with the same function, never a second definition, and nothing decides by it: a reader takes it
-- only when what it was made of still stands, else the review is computed as before.
--
--   page_ids, reads_from   whose messages it was made of and from when: a mark of a late or deleted message among them
--                          (`wb_dirty`) sets `stale_at`, in the transaction that takes the mark.
--   rule_hash              the code that made it (scripts/wb-rule-hashes.mjs `review`); null — nothing is made yet, or
--                          what there was is old and is being made again.
--   made                   what else it was made of: the reader asks for it anew and compares.
--   summary, team, chats   JSON, gzip: the review without its messages, the same for a reader nobody's sales are hidden
--                          from (null — no different), the conversations.
--
-- About a quarter of a megabyte a shift. The job drops a row with its shift, and one older than sixty days.
set local lock_timeout = '5s';

create table shift_reviews (
  user_id      bigint      not null references users(id),
  started_at   timestamptz not null,
  ended_at     timestamptz not null,
  page_ids     bigint[]    not null,
  reads_from   timestamptz not null,
  rule_hash    text,
  made         bytea,
  summary      bytea,
  team         bytea,
  chats        bytea,
  content_hash bytea,
  began_at     timestamptz not null,
  computed_at  timestamptz,
  recheck_at   timestamptz,
  stale_at     timestamptz,
  primary key (user_id, started_at),
  constraint shift_reviews_window_check check (ended_at >= started_at),
  constraint shift_reviews_made_check check (rule_hash is null or num_nulls(made, summary, chats, content_hash, computed_at, recheck_at) = 0)
);
-- Packed already.
alter table shift_reviews
  alter column made set storage external, alter column summary set storage external,
  alter column team set storage external, alter column chats set storage external;
create index shift_reviews_ended on shift_reviews (ended_at);

-- The projector alone hears of a late message.
grant select (user_id, started_at, ended_at, page_ids, reads_from), update (stale_at) on shift_reviews to wb_projector;
