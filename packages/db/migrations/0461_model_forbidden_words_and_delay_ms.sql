-- agency-hub:rollback-compatible — a new empty table and two nullable columns; the previous image neither reads nor writes them.
-- 0461_model_forbidden_words_and_delay_ms.sql
--
-- 1. A model's forbidden words (`model_forbidden_words`): the words a new post of the model's pages must not carry
--    (Fansly's ToS on age-play and implied incest: `teen`, `#step…`, `daddy's girl`). One dictionary per model, edited
--    by the owner; the check reads it (services/forbidden-words.ts). This migration creates the table EMPTY: the
--    finding code `forbidden_word` ships with it in the same image, and only the next image writes such findings, so a
--    rollback to this one still reads every publication (the API validates finding codes strictly).
--    A removed word keeps its row (`removed_at`): the dictionary's history stays readable.
--
-- 2. `page_automated_messages.delay_ms` / `cooldown_ms`: Fansly serves an automated message's delay and cooldown in
--    MILLISECONDS, and the old columns `delay_seconds` / `cooldown_seconds` hold that raw number under a wrong name
--    (Workboard showed «25000 с»). The old columns stay as they are (read by the promo API and datasets); the new ones
--    carry the same number under an honest name. Filled here from the old ones for Fansly; the projection fills both
--    from now on. A rolled-back writer leaves the new ones NULL, and readers fall back to the old ones (same units).

set local lock_timeout = '5s';

create table if not exists model_forbidden_words (
  id bigserial primary key,
  model_id bigint not null references models(id) on delete cascade,
  -- Normalised once on write (NFKC, lower case, invisible characters removed, no leading `#`): what the check compares.
  term text not null,
  -- `word`: the term's words as whole words (or run together, or as one hashtag: `daddy's girl` = `#daddysgirl`).
  -- `hashtag_prefix`: also every hashtag that starts with the term (`step` catches `#stepsister`, never `doorstep`).
  match_kind text not null default 'word',
  -- `blocking` stops a draft's approval and its send; `warning` is shown and lets it through.
  severity text not null,
  note text,
  created_by_user_id bigint references users(id) on delete restrict,
  created_at timestamptz not null default now(),
  removed_at timestamptz,
  removed_by_user_id bigint references users(id) on delete restrict,
  constraint model_forbidden_words_term_check
    check (length(term) between 1 and 64 and term = lower(term) and left(term, 1) <> '#' and term = btrim(term)),
  constraint model_forbidden_words_match_kind_check
    check (match_kind in ('word', 'hashtag_prefix')),
  constraint model_forbidden_words_severity_check
    check (severity in ('blocking', 'warning')),
  constraint model_forbidden_words_note_check
    check (note is null or length(note) <= 500),
  constraint model_forbidden_words_removed_pair_check
    check (removed_at is not null or removed_by_user_id is null)
);

create unique index if not exists model_forbidden_words_live_uidx
  on model_forbidden_words (model_id, term, match_kind)
  where removed_at is null;

alter table page_automated_messages
  add column if not exists delay_ms bigint check (delay_ms is null or delay_ms >= 0),
  add column if not exists cooldown_ms bigint check (cooldown_ms is null or cooldown_ms >= 0);

update page_automated_messages
   set delay_ms = delay_seconds,
       cooldown_ms = cooldown_seconds
 where platform = 'fansly'
   and delay_ms is null
   and cooldown_ms is null
   and (delay_seconds is not null or cooldown_seconds is not null);
