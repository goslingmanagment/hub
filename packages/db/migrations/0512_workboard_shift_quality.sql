-- agency-hub:rollback-compatible — the marks of one more table and two views; the previous image writes the table as before and names neither view.
-- 0512_workboard_shift_quality.sql
--
-- What a shift's numbers in Workboard's rows are read from besides what is tracked already:
--
--   shift_numbers            the stored numbers of a closed shift: the job that finds its facts moved writes them anew,
--                            and the row follows by the mark.
--   wb_v_generations         an AI text a chatter sends from, and of a Fix the draft alone: the prompt around it is
--                            opened to no reader.
--   wb_v_sent_generations    which text a sent message came from, as the extension said.
--
-- The views leave no marks: the journal and the texts grow with every message, and the numbers of a going shift are
-- counted by timer.
set local lock_timeout = '5s';

select wb_track('shift_numbers', '{work}',
  '{user_id,started_at,ended_at,revision,numbers}',
  '{worked_minutes,key,inputs_mark,computed_at}',
  '{"user_id":"user_id","at":"started_at"}');

create or replace view wb_v_generations as
  select g.generation_ref, g.feature::text as feature, g.user_id, g.page_id, g.conversation_ref, g.fan_ref, g.created_at, g.completion,
    case when g.feature::text = 'improve-draft' then (
      select substring(string_agg(bl->>'text', E'\n') from '<current_draft>\s*(.*?)\s*</current_draft>')
      from jsonb_array_elements(g.prompt_blocks) b, jsonb_array_elements(b->'blocks') bl
      where b->>'role' = 'user') end as draft
  from ai_generation_content g;

create or replace view wb_v_sent_generations as
  select g.page_id, o.payload->>'platformMessageId' as message_ref, g.generation_ref, o.received_at, o.id
  from observations o join ai_generation_content g on g.generation_ref = o.payload->>'generationRef'
  where o.kind = 'desktop.ai_acceptance' and o.payload->>'lifecycle' = 'sent' and g.page_id is not null;

grant select on wb_v_generations, wb_v_sent_generations to wb_projector;
