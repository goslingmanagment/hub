-- agency-hub:rollback-compatible — refresh triggers and projector grants only. Both versions use the same columns.
-- An omitted account advances the lookup clock without touching the preceding answer.
-- A chat can change its permission or pause history without advancing its head.
-- Keep last-seen on its independent clock (0511).
set local lock_timeout = '5s';

select wb_track('page_fans', '{chat,work}',
  '{fan_id,platform_account_id,is_follower,follower_since,is_subscriber,subscription_expires_at,page_alias,account_probe_at,account_probe_resolved,account_contactability,account_miss_since,account_lookup_at}',
  '{id,total_creator_net_mills,currency,subscriber_since,auto_renew,page_alias_source,page_alias_source_note_id,page_alias_synced_at,last_transaction_at,last_seen_at,external_presence_at,external_presence_observed_at,external_presence_source,auto_renew_off_detected_at,platform_spend,platform_spend_observed_at,account_client_seen,account_client_seen_at}',
  '{"page_id":"platform_account_id","ref":"fan_id"}');
update wb_tracked set mode = 'timer' where table_name = 'page_fans' and column_name = 'external_presence_at';

select wb_track('page_dm_threads', '{chat,work}',
  '{id,platform_account_id,fan_id,platform_conversation_id,partner_platform_user_id,partner_username,partner_display_name,last_message_id,last_message_at,last_fan_message_at,last_model_message_at,stored_message_count,newest_stored_message_id,is_visible,contiguous_count,history_state,last_message_sender_role,metadata}',
  '{conversation_flags,unread_count,subscription_tier_id,last_unread_message_id,last_message_sender_id,last_message_preview,oldest_stored_message_id,message_coverage_status,message_backfill_complete,last_message_sync_at,last_seen_generation,first_seen_at,last_seen_at,created_at,updated_at,head_confirmed_id,head_confirmed_at,contiguous_oldest_id,contiguous_oldest_at,chain_upward_count,chain_epoch,history_proof,history_proven_at,history_proof_observation_id,history_proof_observation_received_at,history_proof_raw_payload_id,chain_source,chain_journal_watermark}',
  '{"row_id":"id","page_id":"platform_account_id","ref":"fan_id","ref2":"platform_conversation_id"}');
