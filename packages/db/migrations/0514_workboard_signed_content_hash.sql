-- agency-hub:rollback-compatible — a nullable column, a trigger function that refuses everything 0440 did plus another value of the new column, and the marks of the table with that column: the previous image never names it, its hand-ins leave it null and its clearing of a signature may leave it behind.
-- 0514_workboard_signed_content_hash.sql
--
-- What the person signed at «Сдать смену», whole: `signed_content_hash` is the hash of the draft their screen showed
-- (packages/shared/src/wb/content-hash.ts), written with the candidate beside the total and the count they saw. The
-- signature counts the report only while the same hash comes out of what is read then; null — the screen sent none, and
-- the total, the count and the amounts of every sale are compared, as before.
--
-- `shift_handin_candidates_immutable()` is recreated from 0440 with one rule more: the hash is cleared with the signature
-- and never becomes another.
set local lock_timeout = '5s';

alter table shift_handin_candidates add column if not exists signed_content_hash text;

comment on column shift_handin_candidates.signed_content_hash is
  'Hash of the report the person saw and signed at the hand-in (0514); null when their screen sent none. Cleared with the signature, never changed.';

create or replace function shift_handin_candidates_immutable() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if current_setting('agency_hub.sandbox_remove', true) = 'test_realm' and shift_handin_report_is_test(old.handin_id) then
      return old;
    end if;
    raise exception 'shift_handin_candidates rows are never deleted';
  end if;
  if new.handin_id is distinct from old.handin_id or new.number is distinct from old.number
    or new.made_at is distinct from old.made_at or new.door is distinct from old.door
    or new.actor_user_id is distinct from old.actor_user_id or new.agent_key_id is distinct from old.agent_key_id
    or new.telegram_message_ref is distinct from old.telegram_message_ref
    or new.telegram_sender_id is distinct from old.telegram_sender_id or new.cutoff_at is distinct from old.cutoff_at
    or new.total_mills is distinct from old.total_mills or new.pages is distinct from old.pages
    or new.off_platform is distinct from old.off_platform or new.comment is distinct from old.comment
    or new.model_comments is distinct from old.model_comments
    or new.rule_version is distinct from old.rule_version
    or new.expected_reviewer_person_id is distinct from old.expected_reviewer_person_id
    or (new.signed_content_hash is not null and new.signed_content_hash is distinct from old.signed_content_hash) then
    raise exception 'shift_handin_candidates content is immutable (a correction is a new candidate)';
  end if;
  if new.lines is distinct from old.lines then
    if coalesce(current_setting('agency_hub.erasure', true), '') <> 'shift_handin_lines'
      or jsonb_array_length(new.lines) <> jsonb_array_length(old.lines)
      or (select bool_or((n.value - 'note') is distinct from (o.value - 'note'))
            from jsonb_array_elements(new.lines) with ordinality as n(value, i)
            join jsonb_array_elements(old.lines) with ordinality as o(value, i) using (i)) then
      raise exception 'shift_handin_candidates lines are immutable (only the fan erasure clears a note)';
    end if;
  end if;
  return new;
end
$$;

select wb_track('shift_handin_candidates', '{work}', wb_all_columns('shift_handin_candidates'), '{}',
  '{"row_id":"handin_id","ref":"id"}');
