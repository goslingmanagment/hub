-- agency-hub:rollback-compatible — two new tables; the previous image never names them.
-- 0490_workboard_ledger_raw.sql
--
-- The agency ledger's answers kept in Hub, so Workboard's screens of pay are computed ahead like everything else. The
-- scheduler asks the ledger whether anything was committed there and reads its doors again when it was
-- (apps/runtime/src/workboard/ledger-mirror.ts); how the answers are cut into scopes is ledger-doors.ts beside it.
--
-- The bodies hold rates and sums of people: they leave the server only through a kind's own fields, and no log names
-- them. Nothing that writes money reads them: a payout asks the ledger itself.
set local lock_timeout = '5s';

create table wb_ledger_raw (
  feed       text not null check (feed in ('payouts', 'person', 'reports', 'report_days', 'report_posts', 'questions', 'pots')),
  scope      text not null,              -- a month, `person/month`, a day, or '' for a door answered whole
  body       jsonb not null,
  body_hash  bytea not null,             -- the first 16 bytes of the sha256: an answer that says the same is not written
  instance   text not null,              -- the ledger's state the body was written at
  rev        bigint not null,
  fetched_at timestamptz not null,
  primary key (feed, scope)
) with (autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 200, toast.autovacuum_vacuum_scale_factor = 0, toast.autovacuum_vacuum_threshold = 1000);

select wb_track('wb_ledger_raw', '{work}', '{feed,scope,body,body_hash}', '{instance,rev,fetched_at}', '{"ref":"feed","ref2":"scope"}');

-- Of what moment the mirror is: one row, rewritten every half a minute, so it is nobody's input and leaves no marks. None —
-- the ledger was never asked.
create table wb_ledger_state (
  one           boolean primary key default true check (one),
  instance      text,                    -- the ledger's state the bodies are equal to
  rev           bigint,
  as_of         timestamptz,             -- the bodies were the ledger's own answers at this moment; null: not read yet
  whole_at      timestamptz,             -- when everything was last read, the older months too
  filled_from   date,                    -- the first day kept
  recent_from   date,                    -- the first day read at every change of the ledger
  feeds         jsonb not null default '{}',   -- how far the ledger has read and accrued each feed of Hub's
  checks        jsonb not null default '{}',   -- how fresh the ledger's own inputs were
  failing_since timestamptz,             -- it does not answer; null: it does
  problem       text check (length(problem) <= 300)
);
