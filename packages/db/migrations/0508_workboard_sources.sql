-- agency-hub:no-transaction
-- agency-hub:rollback-compatible — views, grants and the marks of three tables; the previous image reads the tables themselves and notices none of it.
-- 0508_workboard_sources.sql
--
-- What the rows of «Источники» (Workboard) need beside the marks of 0488.
--
-- Marks: a message's own number in its platform breaks a tie of two sent in one second; a shift says who was on duty when
-- a subscriber came; a reader's stars and notes are a row of their own.
--
-- Views: what moves too often to mark, or is not the projector's to read. No mark comes from them, so a row that reads one
-- has a `due_at`; they say what is written and compare nothing with the clock: the reader does.
--
--   wb_v_source_sync        a source's walks of its subscribers and the page's checks of its conversations
--   wb_v_source_presence    when OnlyFans last saw its members online
--   wb_v_source_texts       the page's mass texts sent without an author, as digests: they are the evidence of nobody's work
--   wb_v_chat_tab           the server's ChatSpace tab, for the pages given to it
--   wb_v_source_health      whether a page's messages reach Hub: its browser, or its webhooks and the archive behind them

-- agency-hub:statement
set lock_timeout = '5s';
-- agency-hub:statement
select wb_track('source_fan_views', '{chat}', wb_all_columns('source_fan_views'), '{}',
  '{"row_id":"binding_id","user_id":"user_id"}');
-- agency-hub:statement
select wb_track('shifts', '{chat,work}',
  '{id,user_id,state,started_at,ended_at,worked_minutes,messages,report_date,pages,pauses,merged_into}',
  '{opened_at,closed_at,updated_at,work,work_revision}',
  '{"row_id":"id","user_id":"user_id","ref":"report_date","at":"started_at"}');
-- agency-hub:statement
select wb_track('message_archive', '{chat,work}',
  '{id,account_id,platform,conversation_ref,message_ref,fan_native_id,sender_role,is_sent_by_me,occurred_at,text_plain,text_html,price_mills,is_tip,tip_amount_mills,in_reply_to_ref,media_metadata,content_pending,deleted_at,tip_text_plain,message_type,correlation_id,native_message_id}',
  '{native_account_ref,source_event_id,backfill_source,archived_at,updated_at,is_opened,is_new,reply_metadata,origin_class,material_observed_at,vendor_changed_at,source_account_seq,serving_contract_version,reply_parent_observed_at,reply_root_observed_at,marker_field_mask}',
  '{"row_id":"id","page_id":"account_id","ref":"conversation_ref","ref2":"message_ref","at":"occurred_at"}');
-- agency-hub:statement
create or replace view wb_v_source_sync as
  select b.id as binding_id, b.platform_account_id as page_id, walks.walked_at, walks.walking, checks.reconciled_at,
         exists (select 1 from page_sync_states s where s.page_id = b.platform_account_id and s.stream = 'dm_conversations'
           and s.started_at > coalesce(s.finished_at, '-infinity'::timestamptz) and s.status::text not in ('idle', 'paused', 'blocked')) as reconciling,
         (select c.value from config_settings c where c.scope_type = 'global' and c.scope_id = 0
           and c.key = 'ofapiDmReconcileIntervalMinutes') as reconcile_minutes
    from traffic_link_bindings b
   cross join lateral (
     select max(w.finished_at) filter (where w.evidential) as walked_at,
            -- The newest one has neither ended nor broken.
            coalesce((array_agg(w.finished_at is null and w.broken_reason is null order by w.started_at desc))[1], false) as walking
       from page_link_fan_walks w
      where w.platform_account_id = b.platform_account_id and w.platform_link_id = b.platform_link_id
        and w.link_kind = 'trial' and w.list_kind = 'subscribers') walks
    -- A scheduler tick may be a no-op. Only a completed OFAPI reconciliation advances this cursor.
    left join lateral (
      select (c.state ->> 'lastReconcileAt')::timestamptz as reconciled_at from page_sync_cursors c
       where c.page_id = b.platform_account_id and c.stream = 'dm_conversations' and c.state ->> 'mode' = 'ofapi') checks on true
   where b.link_kind = 'trial';
-- agency-hub:statement
create or replace view wb_v_source_presence as
  select b.id as binding_id, l.id as member_id, ph.external_presence_at as online_at
    from traffic_link_bindings b
    join page_link_fans l on l.platform_account_id = b.platform_account_id and l.link_kind = b.link_kind
      and l.platform_link_id = b.platform_link_id and l.first_seen_at >= b.valid_from
    join page_fans ph on ph.platform_account_id = l.platform_account_id and ph.fan_id = l.fan_id
   where b.link_kind = 'trial' and ph.external_presence_at is not null;
-- agency-hub:statement
create or replace view wb_v_source_texts as
  select m.account_id as page_id, md5(m.text_plain) as digest from message_archive m
   where m.platform = 'onlyfans' and m.is_sent_by_me and m.deleted_at is null and length(m.text_plain) >= 40
     and not exists (select 1 from client_send_attributions a where a.page_id = m.account_id and a.platform = m.platform
       and a.fan_ref = m.conversation_ref and a.platform_message_id = m.message_ref)
   group by m.account_id, m.text_plain having count(distinct m.conversation_ref) >= 100;
-- agency-hub:statement
create or replace view wb_v_chat_tab as
  select p.id as page_id, u.username, r.reported_at, r.accounts, r.socket,
         (select c.value from config_settings c where c.scope_type = 'global' and c.scope_id = 0
           and c.key = 'chatExtensionHostBindings') as host_bindings
    from users u
    join user_page_assignments a on a.user_id = u.id
    join pages p on p.id = a.platform_account_id and p.platform = 'onlyfans' and p.status = 'active'
    left join lateral (
      select t.reported_at, t.accounts, t.socket from chatspace_tab_reports t where t.user_id = u.id order by t.reported_at desc limit 1) r on true
   where lower(u.username) = 'chatspace-server' and u.deleted_at is null and u.disabled_at is null;
-- agency-hub:statement
create or replace view wb_v_source_health as
  select p.id as page_id, p.platform,
         sp.mode is not distinct from 'live' as collected, coalesce(sp.paused_all, false) as paused,
         (select max(h.until) from sync_holds h where h.page_id = p.id and h.scope = 'page') as held_until,
         b.step, b.down_since, b.owner_stop_at is not null as owner_stopped, b.halt_reason is not null as halted,
         b.events_last_wall as heard_at, b.events_halted_at is not null as buffer_halted, b.buffer_oldest_age_ms as buffer_age_ms,
         p.ofapi_account_id is not null as connected, p.ofapi_auth_status as auth_status, p.ofapi_auth_changed_at as auth_changed_at,
         -- An event learns its page when it is processed; before it is read, not even its account is known.
         (select min(w.received_at) from ofapi_webhook_events w where p.platform = 'onlyfans' and w.processed_at is null
             and (w.ofapi_account_id is null or w.ofapi_account_id = p.ofapi_account_id)) as webhook_waits_since,
         -- By the account's order and the first of them: asked for the least, the database walks every message of the month.
         (select e.created_at from domain_events e where p.platform = 'onlyfans' and e.account_id = p.id
             and e.account_seq > (select m.high_seq from projection_seq_watermarks m where m.projection = 'message_archive' and m.account_id = p.id)
             and e.type in ('message.received', 'message.sent', 'message.deleted', 'message.material_observed', 'message.ppv_unlocked')
           order by e.account_seq limit 1) as archive_waits_since
    from pages p
    left join sync_pages sp on sp.page_id = p.id
    left join page_browsers b on b.page_id = p.id
   where p.status = 'active' and p.deleted_at is null and p.platform in ('fansly', 'onlyfans');
-- agency-hub:statement
grant select on wb_v_source_sync, wb_v_source_presence, wb_v_source_texts, wb_v_chat_tab, wb_v_source_health to wb_projector;
-- agency-hub:statement
reset lock_timeout;
