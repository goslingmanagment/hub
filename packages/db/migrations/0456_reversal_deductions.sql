-- agency-hub:rollback-compatible — two additive tables and one sequence only; old image ignores them while no pot_charge_absorptions exist.
-- 0456_reversal_deductions.sql
--
-- Owner chargeback/refund clawback decisions (`reversal_deductions`) and Workboard pot debt absorptions
-- (`pot_charge_absorptions`). Hub stores only base in BIGINT mills (never pay, rates, or free-text notes; optional
-- notes live in `object_events`). `reversal_id`, `transaction_id`, and `donor_transaction_id` are bare bigints with
-- indexes (no FK to `payment_reversals`/`transactions`) so page erasure (`erasure/index.ts`) can remove captured
-- platform rows without breaking accounting history.

set local lock_timeout = '5s';

create sequence if not exists reversal_deduction_rev_seq;

create table if not exists reversal_deductions (
  id bigserial primary key,
  reversal_id bigint not null,
  transaction_id bigint not null,
  page_id bigint not null references pages(id) on delete restrict,
  target text not null check (target in ('person', 'pot', 'agency')),
  person_id bigint references people(id) on delete restrict,
  report_date date,
  pot_id bigint references pots(id) on delete restrict,
  counted_base_mills bigint not null check (counted_base_mills >= 0),
  base_mills bigint not null check (base_mills >= 0 and base_mills <= counted_base_mills),
  decided_by_user_id bigint not null references users(id) on delete restrict,
  decided_at timestamptz not null default clock_timestamp(),
  state text not null default 'active' check (state in ('active', 'cancelled')),
  cancelled_at timestamptz,
  cancelled_reason text check (
    cancelled_reason is null or cancelled_reason in ('redecided', 'reversal_voided', 'reversal_merged', 'sale_left_pot')
  ),
  updated_rev bigint not null default nextval('reversal_deduction_rev_seq'),
  constraint reversal_deductions_target_xor check (
    (target = 'person' and person_id is not null and report_date is not null and pot_id is null and counted_base_mills > 0)
    or (target = 'pot' and pot_id is not null and person_id is null and report_date is null and counted_base_mills > 0)
    or (target = 'agency' and person_id is null and report_date is null and pot_id is null and base_mills = 0 and counted_base_mills = 0)
  ),
  constraint reversal_deductions_state_cancel_check check (
    (state = 'active' and cancelled_at is null and cancelled_reason is null)
    or (state = 'cancelled' and cancelled_at is not null and cancelled_reason is not null)
  )
);

create unique index if not exists reversal_deductions_active_person_uniq
  on reversal_deductions (transaction_id, person_id)
  where state = 'active' and target = 'person';

create unique index if not exists reversal_deductions_active_pot_uniq
  on reversal_deductions (transaction_id, pot_id)
  where state = 'active' and target = 'pot';

create unique index if not exists reversal_deductions_active_agency_uniq
  on reversal_deductions (reversal_id)
  where state = 'active' and target = 'agency';

create index if not exists reversal_deductions_reversal_idx
  on reversal_deductions (reversal_id);

create index if not exists reversal_deductions_tx_idx
  on reversal_deductions (transaction_id);

create index if not exists reversal_deductions_pot_active_idx
  on reversal_deductions (pot_id, decided_at, id)
  where state = 'active' and target = 'pot';

create index if not exists reversal_deductions_person_active_idx
  on reversal_deductions (person_id, report_date)
  where state = 'active' and target = 'person';

create or replace function reversal_deductions_immutable() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if current_setting('agency_hub.sandbox_remove', true) = 'test_realm' and hub_page_is_test(old.page_id) then
      return old;
    end if;
    raise exception 'reversal_deductions rows are immutable and never deleted';
  end if;

  if old.state <> 'active' then
    raise exception 'reversal_deductions row % is already cancelled and immutable', old.id;
  end if;

  if new.state <> 'cancelled'
    or new.cancelled_at is null
    or new.cancelled_reason is null
    or new.updated_rev <= old.updated_rev
    or new.id is distinct from old.id
    or new.reversal_id is distinct from old.reversal_id
    or new.transaction_id is distinct from old.transaction_id
    or new.page_id is distinct from old.page_id
    or new.target is distinct from old.target
    or new.person_id is distinct from old.person_id
    or new.report_date is distinct from old.report_date
    or new.pot_id is distinct from old.pot_id
    or new.counted_base_mills is distinct from old.counted_base_mills
    or new.base_mills is distinct from old.base_mills
    or new.decided_by_user_id is distinct from old.decided_by_user_id
    or new.decided_at is distinct from old.decided_at
  then
    raise exception 'reversal_deductions rows are immutable except cancelling once with a reason';
  end if;

  return new;
end
$$;

drop trigger if exists reversal_deductions_immutable on reversal_deductions;
create trigger reversal_deductions_immutable before update or delete on reversal_deductions
  for each row execute function reversal_deductions_immutable();

create table if not exists pot_charge_absorptions (
  id bigserial primary key,
  deduction_id bigint not null references reversal_deductions(id) on delete restrict,
  pot_id bigint not null references pots(id) on delete restrict,
  donor_transaction_id bigint not null,
  donor_sale_day date not null,
  base_mills bigint not null check (base_mills > 0),
  absorbed_at timestamptz not null default clock_timestamp(),
  released_at timestamptz,
  released_reason text check (
    released_reason is null or released_reason in ('voided', 'superseded', 'donor_left_pot', 'sale_left_pot')
  ),
  constraint pot_charge_absorptions_release_check check ((released_at is null) = (released_reason is null))
);

create index if not exists pot_charge_absorptions_pot_active_idx
  on pot_charge_absorptions (pot_id)
  where released_at is null;

create index if not exists pot_charge_absorptions_donor_active_idx
  on pot_charge_absorptions (donor_transaction_id)
  where released_at is null;

create index if not exists pot_charge_absorptions_deduction_active_idx
  on pot_charge_absorptions (deduction_id)
  where released_at is null;
