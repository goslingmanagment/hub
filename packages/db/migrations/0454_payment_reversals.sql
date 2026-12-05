-- agency-hub:rollback-compatible — additive tables, nullable columns, widened checks/enum only; previous runtime ignores them safely.
-- 0454_payment_reversals.sql
--
-- Chargebacks and refunds as facts of their own. The money a reversal takes back stays a row of `transactions`
-- (`<sale>:chargeback` / `<sale>:reversal`, written beside the sale, never over it); what happened — which sale,
-- which platform said it, when, how sure the match is, whether the owner was told — lives here, one row per event
-- of the platform (services/payment-reversals.ts `recordReversal` is its one writer). Telegram alerts ride the row
-- itself (its `telegram_*` columns are the outbox; services/payment-reversal-alerts.ts delivers them).
--
-- `fansly_refund_buckets`: Fansly's statistics name refunds per day and product before any transaction does; a day
-- that says more than the hub has matched is a bucket to resolve (the refunds lane of a later change fills it).
--
-- `onlyfans_feed_poll_leases.deep_ledger_*`: the poll's deep pass of the ChatSpace ledger (services/client-onlyfans-poll.ts):
-- when it was lent, when its holder said it read the ledger through, and how deep it is known to have gone (null:
-- unknown until the extension says so).

set local lock_timeout = '5s';

-- Fansly's refunds lane writes the reversal row under its own provenance. The list is rewritten whole, as every
-- widening does; checked without the long lock first, then validated.
alter table transactions drop constraint if exists transactions_source_check;
alter table transactions add constraint transactions_source_check
  check (source in ('onlymonster', 'ofapi:webhook', 'ofapi:rest', 'fansly:rest', 'fansly:refunds', 'harvest', 'chatspace:ws', 'chatspace:ledger', 'sandbox'))
  not valid;
alter table transactions validate constraint transactions_source_check;

-- A reversal the platform gave back (a won dispute) or the owner found wrong: its row stays, inactive for this reason.
alter type transaction_inactive_reason add value if not exists 'voided_reversal';

create table if not exists payment_reversals (
  id bigserial primary key,
  platform_account_id bigint not null references pages(id) on delete restrict,
  platform text not null references platforms(key) on delete restrict,
  kind text not null check (kind in ('chargeback', 'refund')),
  -- `of:<payment id>` | `sale:<original transaction row id>` | `fansly:<day>:<product>:<ref or seq>`
  event_key text not null,
  -- The platform's own id of the event or of the payment it reverses.
  provider_event_ref text,
  state text not null check (state in ('linked', 'sale_not_counted', 'unresolved', 'unlinked', 'merged', 'voided')),
  match_tier text check (match_tier is null or match_tier in (
    'exact_id', 'ledger_claim', 'exact_second', 'ws_window', 'retired_hold', 'pre_floor', 'fansly_tx', 'fansly_unique_net', 'none'
  )),
  is_historical boolean not null default false,
  fan_id bigint references fans(id) on delete set null,
  original_transaction_row_id bigint references transactions(id) on delete set null,
  reversal_transaction_row_id bigint references transactions(id) on delete set null,
  merged_into_id bigint references payment_reversals(id) on delete set null,
  -- Magnitudes; null when the platform did not say.
  gross_mills bigint check (gross_mills is null or gross_mills >= 0),
  net_mills bigint check (net_mills is null or net_mills >= 0),
  currency text not null default 'USD',
  sale_at timestamptz,
  reversed_at timestamptz,
  reversed_at_basis text not null check (reversed_at_basis in ('platform', 'day_bucket', 'first_seen')),
  first_seen_at timestamptz not null default now(),
  sources text[] not null default '{}',
  proof_observation_id bigint,
  canonicalizer_version text,
  resolve_attempts integer not null default 0 check (resolve_attempts >= 0),
  next_resolve_at timestamptz,
  resolve_reason text,
  -- The owner's Telegram alert: this row is its outbox.
  telegram_state text not null default 'pending' check (telegram_state in (
    'waiting_enrich', 'pending', 'leased', 'sent', 'suppressed_backfill', 'suppressed_test_realm', 'failed'
  )),
  telegram_lease_token text,
  telegram_lease_expires_at timestamptz,
  telegram_attempts integer not null default 0 check (telegram_attempts >= 0),
  telegram_next_attempt_at timestamptz,
  telegram_sent_at timestamptz,
  telegram_message_id text,
  telegram_last_error text,
  acknowledged_at timestamptz,
  acknowledged_by_user_id bigint references users(id) on delete set null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint payment_reversals_event_key_uniq unique (platform_account_id, event_key)
);

create unique index if not exists payment_reversals_original_live_uniq
  on payment_reversals (platform_account_id, original_transaction_row_id)
  where original_transaction_row_id is not null and state not in ('merged', 'voided');
create unique index if not exists payment_reversals_provider_ref_uniq
  on payment_reversals (platform_account_id, platform, provider_event_ref)
  where provider_event_ref is not null;
create index if not exists payment_reversals_fan_idx
  on payment_reversals (fan_id, (coalesce(reversed_at, first_seen_at)) desc)
  where fan_id is not null and state not in ('merged', 'voided');
create index if not exists payment_reversals_page_idx
  on payment_reversals (platform_account_id, (coalesce(reversed_at, first_seen_at)) desc);
create index if not exists payment_reversals_telegram_due_idx
  on payment_reversals (telegram_next_attempt_at, id)
  where telegram_state in ('pending', 'waiting_enrich');
create index if not exists payment_reversals_resolve_due_idx
  on payment_reversals (next_resolve_at)
  where state = 'unresolved';
create index if not exists payment_reversals_reversal_row_idx
  on payment_reversals (reversal_transaction_row_id)
  where reversal_transaction_row_id is not null;

create table if not exists fansly_refund_buckets (
  page_id bigint not null references pages(id) on delete restrict,
  bucket_start timestamptz not null,
  product_type text not null,
  expected_refunds integer not null default 0 check (expected_refunds >= 0),
  expected_refunded_net_mills bigint not null default 0 check (expected_refunded_net_mills >= 0),
  resolved_refunds integer not null default 0 check (resolved_refunds >= 0),
  resolved_net_mills bigint not null default 0 check (resolved_net_mills >= 0),
  status text not null default 'pending' check (status in ('pending', 'resolved', 'unresolved')),
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz,
  last_checked_at timestamptz,
  last_error text,
  updated_at timestamptz not null default now(),
  primary key (page_id, bucket_start, product_type)
);

alter table onlyfans_feed_poll_leases
  add column if not exists deep_ledger_granted_at timestamptz,
  add column if not exists deep_ledger_passed_at timestamptz,
  add column if not exists deep_ledger_floor_at timestamptz;
