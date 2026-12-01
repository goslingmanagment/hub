-- agency-hub:rollback-compatible: nullable columns, wider checks, a partial unique index no row matches yet, a stricter delivery FK (no writer deletes shifts), two triggers that only add feed rows, and a backfill of 'changed' feed rows. The previous image writes nothing these refuse and reads none of the new columns.
-- 0452_sale_game_model.sql
--
-- The sale game's foundation (PR-H1): who moved a sale and on which line of the dispute ladder (`line`: 1 the
-- chatters themselves, 2 Gengar's verdict, 3 the owner or the lead; null a decision written before this migration),
-- what a move replaced, when a verdict was announced; a dispute's arbiter deadline and the origin `move`; a delivery
-- handed to the owner (`owner_since`) and a shift that is never deleted from under its delivery; the system version of
-- an agent's decision with no incoming Telegram message; and the feed told of every delivery and dispute change.

set local lock_timeout = '5s';

-- 1. The decision's line, the board move's author, the decision a move replaced, the one announcement.
alter table sale_owner_decisions
  add column if not exists line smallint,
  add column if not exists moved_by_user_id bigint references users(id) on delete restrict,
  add column if not exists replaces_decision_id bigint references sale_owner_decisions(id) on delete restrict,
  add column if not exists announced_at timestamptz;
alter table sale_owner_decisions drop constraint if exists sale_owner_decisions_line_check;
alter table sale_owner_decisions add constraint sale_owner_decisions_line_check
  check (line is null or line in (1, 2, 3));

-- 2. A line-2 dispute and an appeal, with no new value of sale_claims.state.
alter table sale_claims
  add column if not exists arbiter_until timestamptz;
alter table sale_claims drop constraint if exists sale_claims_origin_check;
alter table sale_claims add constraint sale_claims_origin_check
  check (origin in ('version', 'draft', 'move'));
alter table sale_claims drop constraint if exists sale_claims_escalated_check;
alter table sale_claims add constraint sale_claims_escalated_check
  check (escalated_why is null or escalated_why in ('disagree', 'silence', 'no_side', 'double', 'imported', 'question', 'paid', 'appeal'));
alter table sale_claims drop constraint if exists sale_claims_report_check;
alter table sale_claims add constraint sale_claims_report_check
  check (
    kind in ('imported', 'question')
    or (origin = 'move' and claimant_user_id is not null and transaction_id is not null)
    or (claimant_user_id is not null and claimant_handin_id is not null and transaction_id is not null)
  );
-- One open dispute or appeal of origin `move` per sale (sale_claims_report_idx does not cover a null claimant_handin_id).
create unique index if not exists sale_claims_open_move_uniq
  on sale_claims (transaction_id)
  where origin = 'move' and state in ('asked', 'owner') and transaction_id is not null;

-- 3. Deliveries: handed to the owner, and a shift never deleted (nor nulled) from under its delivery.
alter table sale_decision_deliveries
  add column if not exists owner_since timestamptz;
alter table sale_decision_deliveries drop constraint if exists sale_decision_deliveries_shift_id_fkey;
alter table sale_decision_deliveries add constraint sale_decision_deliveries_shift_id_fkey
  foreign key (shift_id) references shifts(id) on delete restrict;

-- 4. The system version of an agent's decision made with no incoming Telegram message (a narrow exception to 0400).
alter table shift_handin_versions drop constraint if exists shift_handin_versions_agent_check;
alter table shift_handin_versions add constraint shift_handin_versions_agent_check check (
  (door = 'telegram') = (agent_key_id is not null)
  and (
    door <> 'telegram'
    or (telegram_message_ref is not null and telegram_sender_id is not null)
    or (made_for is not null and made_for ->> 'kind' = 'decision' and made_for ->> 'decisionId' is not null
        and telegram_message_ref is null and telegram_sender_id is null)
  )
  and (door = 'telegram' or actor_user_id is not null)
);

-- 5. The feed hears of every delivery move (bound, unbound, applied, declined, reopened, handed to the owner), whoever
--    writes it, in the writer's own transaction.
create or replace function sale_delivery_changed() returns trigger language plpgsql as $$
begin
  if new.state is distinct from old.state or new.shift_id is distinct from old.shift_id
     or new.report_date is distinct from old.report_date or new.owner_since is distinct from old.owner_since then
    insert into sale_decision_changes (decision_id, change) values (new.decision_id, 'changed');
  end if;
  return null;
end;
$$;
drop trigger if exists sale_delivery_changed on sale_decision_deliveries;
create trigger sale_delivery_changed after update on sale_decision_deliveries
  for each row execute function sale_delivery_changed();

-- 6. ... and of every dispute of a decided sale entering or leaving the decider (state `owner`).
create or replace function sale_claim_owner_changed() returns trigger language plpgsql as $$
begin
  if new.transaction_id is not null and (
    (tg_op = 'INSERT' and new.state = 'owner')
    or (tg_op = 'UPDATE' and ((old.state = 'owner') is distinct from (new.state = 'owner')
      or (new.state = 'owner' and old.transaction_id is distinct from new.transaction_id)))
  ) then
    insert into sale_decision_changes (decision_id, change)
    select d.id, 'changed' from sale_owner_decisions d where d.transaction_id = new.transaction_id and d.state = 'active';
  end if;
  return null;
end;
$$;
drop trigger if exists sale_claim_owner_changed on sale_claims;
create trigger sale_claim_owner_changed after insert or update on sale_claims
  for each row execute function sale_claim_owner_changed();

-- 7. Once: every active decision the feed's new fields speak of (a pending delivery, an applied one with its shift, an
--    open dispute) is served again.
insert into sale_decision_changes (decision_id, change)
select distinct d.id, 'changed'
from sale_owner_decisions d
where d.state = 'active' and (
  exists (select 1 from sale_decision_deliveries x where x.decision_id = d.id and (x.state = 'pending' or (x.state = 'applied' and x.shift_id is not null)))
  or exists (select 1 from sale_claims c where c.transaction_id = d.transaction_id and c.state = 'owner')
);
