-- agency-hub:rollback-compatible — a new table, a nullable column and the part index widened by one key (built before the old one goes): the previous image never names the table or the column, and every row it writes keys 0, so it is refused exactly what it was refused before.
-- 0455_client_greetings_superseded.sql
--
-- chat-extension greetings, one per subscription: a fan who comes back to an
-- OnlyFans page is a fan to greet again, and a greeting of the subscription
-- before must neither hide them nor refuse the new greeting.
--
--   client_greetings              still one row per fan: the greeting of the
--                                 fan's current subscription, or the last one
--                                 known. A greeting confirmed after a newer
--                                 subscription began REPLACES that row in place
--                                 (an UPDATE under the fan's lock, never a
--                                 delete), after keeping it here.
--   client_greetings_superseded   the rows a later subscription's greeting
--                                 replaced, whole, with when that happened. Its
--                                 key is the fan and the greeting's own time.
--                                 Only erasure deletes from client_greetings,
--                                 and the FK cascades, so an image that erases
--                                 only the parent still leaves nothing behind.
--
-- client_send_custody.subscription_event_ref: the subscription (its
-- domain_events id) an OnlyFans greeting send was made in; null for every
-- other send and for every row written before this migration.
--
-- A manual phrase (generation_ref `manual:<fingerprint>`) names a text, not a
-- generation: the same phrase to a fan who came back is a new send, not the
-- old part again. client_send_custody_part_once keys those rows by their
-- subscription too (0 for a null, and for every other row), so a second
-- subscription's send of the phrase is not refused by the first's.
--
-- The custody table is small (thousands of rows): the wider index is built in
-- this transaction before the old one is dropped and takes its name, each step
-- under a bounded lock wait.

set local lock_timeout = '5s';

create table if not exists client_greetings_superseded (
  page_id bigint not null references pages(id),
  fan_ref text not null,
  owner_user_id bigint references users(id),
  generation_ref text,
  variant smallint,
  part_count smallint,
  confirmed_at timestamptz not null,
  first_message_ref text,
  first_attempt_id uuid,
  source text not null,
  superseded_at timestamptz not null default now(),
  primary key (page_id, fan_ref, confirmed_at),
  constraint client_greetings_superseded_current_fkey foreign key (page_id, fan_ref)
    references client_greetings (page_id, fan_ref) on delete cascade,
  constraint client_greetings_superseded_fan_ref_check check (fan_ref ~ '^[1-9][0-9]{0,29}$'),
  constraint client_greetings_superseded_generation_ref_check check (
    generation_ref is null or length(generation_ref) between 1 and 100
  ),
  constraint client_greetings_superseded_variant_check check (variant is null or variant between 0 and 2),
  constraint client_greetings_superseded_part_count_check check (part_count is null or part_count between 1 and 10),
  constraint client_greetings_superseded_first_message_ref_check check (
    first_message_ref is null or first_message_ref ~ '^[1-9][0-9]{0,29}$'
  ),
  constraint client_greetings_superseded_source_check check (source in ('preview-send', 'native-register', 'resolve'))
);

-- The persona openers' outcomes join greetings to their generation.
create index if not exists client_greetings_superseded_generation
  on client_greetings_superseded (generation_ref) where generation_ref is not null;
-- A message that proved an earlier subscription's greeting is not this one's proof.
create index if not exists client_greetings_superseded_message
  on client_greetings_superseded (page_id, first_message_ref) where first_message_ref is not null;

alter table client_send_custody add column if not exists subscription_event_ref bigint;

create unique index if not exists client_send_custody_part_once_by_subscription
  on client_send_custody (
    page_id, fan_ref, generation_ref, variant, part_index,
    (case when purpose = 'greeting' and generation_ref like 'manual:%' then coalesce(subscription_event_ref, 0) else 0 end)
  )
  where state in ('dispatching', 'sent', 'resolved_sent');
drop index if exists client_send_custody_part_once;
alter index client_send_custody_part_once_by_subscription rename to client_send_custody_part_once;

comment on table client_greetings_superseded is
  'chat-extension: a fan''s confirmed greeting that a later subscription''s greeting replaced in client_greetings, kept whole. Erased with the fan (FK cascade from client_greetings).';
comment on column client_greetings_superseded.fan_ref is 'The fan''s OnlyFans user id; erasure target.';
comment on column client_greetings_superseded.superseded_at is 'When a later subscription''s greeting replaced it.';
comment on column client_send_custody.subscription_event_ref is
  'The subscription (domain_events.id) an OnlyFans greeting send was made in; null for other sends and for rows written before 0455.';
comment on index client_send_custody_part_once is
  'A part of a group is sent at most once; a manual phrase (manual:<fingerprint>) once per subscription. failed, unconfirmed and resolved-not-sent free it.';
