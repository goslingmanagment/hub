-- agency-hub:rollback-compatible — one more tracked column of a tracked table; the previous image reads and writes it as before.
-- 0491_workboard_track_receipts.sql
--
-- A day's sales read one column 0488 left out: the receipt of a Campaign tip names its post only in the message's HTML
-- (`listPostPotCodes`), and the post says which pot the tip goes to.
set local lock_timeout = '5s';

select wb_track('message_archive', '{chat,work}',
  '{id,account_id,platform,conversation_ref,message_ref,fan_native_id,sender_role,is_sent_by_me,occurred_at,text_plain,text_html,price_mills,is_tip,tip_amount_mills,in_reply_to_ref,media_metadata,content_pending,deleted_at,tip_text_plain,message_type,correlation_id}',
  '{native_account_ref,source_event_id,backfill_source,archived_at,updated_at,native_message_id,is_opened,is_new,reply_metadata,origin_class,material_observed_at,vendor_changed_at,source_account_seq,serving_contract_version,reply_parent_observed_at,reply_root_observed_at,marker_field_mask}',
  '{"row_id":"id","page_id":"account_id","ref":"conversation_ref","ref2":"message_ref","at":"occurred_at"}');
