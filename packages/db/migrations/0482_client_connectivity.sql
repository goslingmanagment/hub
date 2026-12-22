-- agency-hub:rollback-compatible — additive tables only (client_diag_tickets, client_connectivity_reports, client_diag_vpn_slot_claims).
-- 0482_client_connectivity.sql
--
-- Connection diagnostics: why an employee's computer loses Hub or OnlyMonster's photos. ChatGoose Doctor (a portable
-- program, opened with a one-off ticket) and later the extension send a report of the network and the system; the
-- owner reads it. Never a source of shifts, pay or sanctions; nothing here is a captured platform fact.
--
-- client_diag_tickets           a ticket `CGD-XXXX-XXXX-XXXX` given to one login or to one named guest (a candidate with
--                               no login). Only its SHA-256 and first four characters are kept.
-- client_connectivity_reports   one phase (open, closed, manual) of one episode, as received. `subject_key` is whose it
--                               is: `u:<users.id>` or `g:<client_diag_tickets.id>`; a repeat of the same phase is known
--                               by it, also after the guest's ticket is gone. `report_sha256` is of the request's bytes.
-- client_diag_vpn_slot_claims   an hourly slot of a VPN node's probe responder, given out once: the claim outlives a
--                               restart of the api. No keys and no addresses.
--
-- Kept 30 days (reports), 7 days past a ticket's end, and to the end of its hour (a slot):
-- `deleteExpiredConnectivity`, the nightly retention job.

create table client_diag_tickets (
  id bigserial primary key,
  code_hash bytea not null unique check (octet_length(code_hash) = 32),
  code_prefix text not null check (code_prefix ~ '^CGD-[A-Z0-9]{4}$'),
  user_id bigint references users(id) on delete cascade,
  person_id bigint references people(id) on delete set null,
  guest_label text check (length(btrim(guest_label)) between 2 and 80),
  preset text not null check (preset ~ '^[a-z][a-z0-9_]{1,31}$'),
  vpn_nodes text[] not null default '{}' check (cardinality(vpn_nodes) <= 4 and array_position(vpn_nodes, null) is null),
  origin text not null check (origin in ('cli', 'console', 'chatgoose')),
  created_by_user_id bigint references users(id) on delete set null,
  max_reports integer not null default 200 check (max_reports between 1 and 500),
  used_count integer not null default 0,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  -- One login or one guest, never both and never nobody.
  constraint client_diag_tickets_subject_check check (num_nonnulls(user_id, guest_label) = 1),
  -- The agency's VPN is offered neither to a guest nor by a ticket the extension took for itself.
  constraint client_diag_tickets_vpn_check check (
    cardinality(vpn_nodes) = 0 or (guest_label is null and origin <> 'chatgoose')
  ),
  constraint client_diag_tickets_term_check check (
    expires_at > created_at and expires_at <= created_at + interval '30 days'
  ),
  constraint client_diag_tickets_used_check check (used_count between 0 and max_reports)
);
create index client_diag_tickets_user_idx on client_diag_tickets (user_id, created_at desc) where user_id is not null;
create index client_diag_tickets_end_idx on client_diag_tickets ((least(expires_at, coalesce(revoked_at, expires_at))));

create table client_connectivity_reports (
  id bigserial primary key,
  receipt_id uuid not null unique default gen_random_uuid(),
  subject_key text not null check (subject_key ~ '^[ug]:[0-9]{1,19}$'),
  user_id bigint references users(id) on delete cascade,
  person_id bigint references people(id) on delete set null,
  guest_label text,
  ticket_id bigint references client_diag_tickets(id) on delete set null,
  source text not null check (source in ('doctor', 'chatgoose')),
  platform text not null check (platform in ('windows', 'macos', 'linux', 'other')),
  client_version text not null check (length(client_version) between 1 and 64),
  schema_version smallint not null check (schema_version between 1 and 99),
  suite text not null check (suite ~ '^[a-z][a-z0-9_]{1,47}$'),
  episode_id uuid not null,
  phase text not null check (phase in ('open', 'closed', 'manual')),
  status text not null check (status in ('ok', 'warn', 'fail', 'unknown')),
  verdict_code text not null check (verdict_code ~ '^[a-z][a-z0-9_]{1,47}$'),
  started_at timestamptz not null,
  ended_at timestamptz,
  duration_sec integer check (duration_sec between 0 and 86400),
  clock_status text not null check (clock_status in ('ok', 'gap', 'skew', 'unknown')),
  ingress_host text check (length(ingress_host) <= 253),
  client_ip inet,
  report_sha256 bytea not null check (octet_length(report_sha256) = 32),
  report jsonb not null check (jsonb_typeof(report) = 'object' and octet_length(report::text) <= 524288),
  received_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '30 days',
  constraint client_connectivity_reports_subject_check check (
    (user_id is not null and guest_label is null and subject_key = 'u:' || user_id::text)
    or (user_id is null and guest_label is not null and subject_key like 'g:%')
  ),
  -- The extension reports of a signed-in person and never sends an address.
  constraint client_connectivity_reports_chatgoose_check check (
    source = 'doctor' or (guest_label is null and client_ip is null)
  ),
  constraint client_connectivity_reports_period_check check (ended_at is null or ended_at >= started_at),
  constraint client_connectivity_reports_phase_key unique (subject_key, source, episode_id, phase)
);
create index client_connectivity_reports_received_idx on client_connectivity_reports (received_at desc, id desc);
create index client_connectivity_reports_subject_idx on client_connectivity_reports (subject_key, received_at desc);
create index client_connectivity_reports_expires_idx on client_connectivity_reports (expires_at);

create table client_diag_vpn_slot_claims (
  node text not null check (node ~ '^[a-z0-9][a-z0-9-]{0,31}$'),
  mode text not null check (mode ~ '^[a-z0-9][a-z0-9-]{0,31}$'),
  epoch bigint not null check (epoch >= 0),
  slot smallint not null check (slot between 0 and 99),
  ticket_id bigint references client_diag_tickets(id) on delete set null,
  expires_at timestamptz not null,
  primary key (node, mode, epoch, slot)
);
create index client_diag_vpn_slot_claims_expires_idx on client_diag_vpn_slot_claims (expires_at);
