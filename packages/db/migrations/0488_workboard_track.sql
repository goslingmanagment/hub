-- agency-hub:no-transaction
-- agency-hub:rollback-compatible — triggers and grants only; the previous image writes the same tables, its marks are thrown away by the next one.
-- 0488_workboard_track.sql
--
-- What Workboard's rows are computed from: a hundred tables, each of whose writes now leaves a mark (0487, `wb_track`).
-- Per table: the lanes that hear of it, the columns that matter (granted to `wb_projector`, nothing else is), the ones
-- that do not, and what of the row the mark carries:
--
--   row_id   the row's own number, or its parent's when the screens know only the parent (an order's payment: the order;
--            a hand-in's mark: the hand-in; a claim: the transaction; what hangs on a person: the person)
--   page_id, user_id   whose
--   ref, ref2   how the row is named in the data: a chat, a message, a fan, a day
--   at       when it happened, only where a later change does not move it: a row whose scope changed marks both places
--
-- A quiet table is tracked whole (`wb_all_columns`); of a noisy, wide or secret one the columns are named. A column added
-- later is in neither list: the catalogue check finds it (packages/db/src/repositories/workboard-catalog.ts, CI), and it
-- is named here by calling `wb_track` again in the migration that adds it.
--
-- One statement a table, so no transaction holds two locks; the busiest go last. `wb_track` replaces what it made before,
-- so a run that stopped at a busy table is simply run again.
-- agency-hub:statement
set lock_timeout = '5s';
-- agency-hub:statement
select wb_track('account_links', '{work}',
  '{id,user_id,kind,created_at,used_at}',
  '{token_digest,key_prefix,created_by,expires_at,revoked_at,revoked_reason,metadata}',
  '{"row_id":"id","user_id":"user_id"}');
-- agency-hub:statement
select wb_track('agent_keys', '{work}',
  '{id,name,expires_at,revoked_at}',
  '{key_prefix,key_digest,capabilities,page_ids,daily_request_budget,daily_row_budget,created_by,created_at,last_used_at,replaced_at,acts_as_user_id}',
  '{"row_id":"id"}');
-- agency-hub:statement
select wb_track('agent_reports', '{work}', wb_all_columns('agent_reports'), '{}',
  '{"row_id":"id","ref":"slug"}');
-- agency-hub:statement
select wb_track('audit_events', '{work}', wb_all_columns('audit_events'), '{}',
  '{"row_id":"id","page_id":"platform_account_id","user_id":"target_user_id","ref":"event_type","ref2":"actor_user_id","at":"created_at"}');
-- agency-hub:statement
select wb_track('chatter_activity_instances', '{chat}',
  '{user_id,last_beat_at,closed_at}',
  '{instance_id}',
  '{"user_id":"user_id"}');
-- agency-hub:statement
select wb_track('chatter_activity_minutes', '{work}', wb_all_columns('chatter_activity_minutes'), '{}',
  '{"page_id":"page_id","user_id":"user_id","at":"minute"}');
-- agency-hub:statement
select wb_track('chatter_visits', '{work}', wb_all_columns('chatter_visits'), '{}',
  '{"user_id":"user_id","at":"started_at"}');
-- agency-hub:statement
select wb_track('client_fan_leases', '{chat,work}', wb_all_columns('client_fan_leases'), '{}',
  '{"page_id":"page_id","user_id":"user_id","ref":"fan_ref"}');
-- agency-hub:statement
select wb_track('client_greetings', '{work}', wb_all_columns('client_greetings'), '{}',
  '{"page_id":"page_id","user_id":"owner_user_id","ref":"fan_ref","at":"confirmed_at"}');
-- agency-hub:statement
select wb_track('client_greetings_superseded', '{work}', wb_all_columns('client_greetings_superseded'), '{}',
  '{"page_id":"page_id","user_id":"owner_user_id","ref":"fan_ref","at":"confirmed_at"}');
-- agency-hub:statement
select wb_track('client_outreach_fans', '{chat,work}',
  '{fan_ref,page_id,fan_id,send_state,clicked_at,sent_at}',
  '{outreach_id,version,basis,generation_ref,version_at,edit,edited_by_user_id,edited_at,attempt_id,sender_user_id,ticket_until,platform_message_id,failure_code,resolved_by,sent_text,sent_media,observation_id,created_at,updated_at}',
  '{"page_id":"page_id","ref":"fan_ref","ref2":"fan_id"}');
-- agency-hub:statement
select wb_track('client_send_attributions', '{chat,work}', wb_all_columns('client_send_attributions'), '{}',
  '{"page_id":"page_id","user_id":"user_id","ref":"fan_ref","ref2":"platform_message_id","at":"observed_at"}');
-- agency-hub:statement
select wb_track('client_send_custody', '{chat,work}',
  '{attempt_id,page_id,fan_ref,user_id,instance_id,purpose,origin,generation_ref,variant,part_count,part_index,state,ticket_expires_at,platform_message_id,resolved_by_user_id,resolved_at,resolution_note,created_at,updated_at,failure_reason}',
  '{text_revision,request_hash,lease_id,flag_revision,ticket_hash,failure_http_status,subscription_event_ref}',
  '{"page_id":"page_id","user_id":"user_id","ref":"fan_ref","ref2":"attempt_id","at":"created_at"}');
-- agency-hub:statement
select wb_track('creator_post_tips', '{chat,work}',
  '{id,account_id,platform,platform_post_id,platform_tip_id,tip_sender_platform_user_id,post_tip_amount_mills,occurred_at,receiver_transaction_ref,created_at}',
  '{sender_transaction_ref,tip_goal_ref,tip_message_text,first_observed_at,last_observed_at,content_hash,source_event_id,source_observation_id,source_account_seq,updated_at}',
  '{"row_id":"id","page_id":"account_id","ref":"platform_post_id","ref2":"tip_sender_platform_user_id","at":"occurred_at"}');
-- agency-hub:statement
select wb_track('creator_posts', '{chat,work}',
  '{id,account_id,platform,platform_post_id,published_at,first_observed_at,tip_goal_ref,attachment_refs}',
  '{text_plain,last_observed_at,content_hash,attachment_count,source_event_id,source_observation_id,source_account_seq,created_at,updated_at,tip_amount_mills,attachment_tip_amount_mills,post_tip_total_mills,tip_goal_linked,tip_goal_label,tip_goal_target_mills,tip_goal_current_mills,tip_goal_amounts_hidden,like_count,media_like_count,reply_count,fyp_flags,expires_at,in_reply_to_ref,in_reply_to_root_ref,wall_refs,account_mention_refs,hashtags,hashtags_normalized,hashtag_parser_version,engagement_observed_at}',
  '{"row_id":"id","page_id":"account_id","ref":"platform_post_id","at":"published_at"}');
-- agency-hub:statement
select wb_track('custom_findings', '{work}', wb_all_columns('custom_findings'), '{}',
  '{"row_id":"id","page_id":"page_id","ref":"order_id","at":"happened_at"}');
-- agency-hub:statement
select wb_track('custom_order_cards', '{work}', wb_all_columns('custom_order_cards'), '{}',
  '{"row_id":"order_id","ref":"telegram_ref"}');
-- agency-hub:statement
select wb_track('custom_order_messages', '{work}', wb_all_columns('custom_order_messages'), '{}',
  '{"row_id":"order_id","ref":"telegram_ref","ref2":"id"}');
-- agency-hub:statement
select wb_track('custom_order_payments', '{work}', wb_all_columns('custom_order_payments'), '{}',
  '{"row_id":"order_id","ref":"transaction_id"}');
-- agency-hub:statement
select wb_track('custom_order_rejections', '{work}', wb_all_columns('custom_order_rejections'), '{}',
  '{"row_id":"order_id","ref":"ref"}');
-- agency-hub:statement
select wb_track('custom_orders', '{chat,work}', wb_all_columns('custom_orders'), '{}',
  '{"row_id":"id","page_id":"page_id","ref":"fan_id","ref2":"conversation_ref"}');
-- agency-hub:statement
select wb_track('fan_links', '{work}', wb_all_columns('fan_links'), '{}',
  '{"ref":"fan_id","ref2":"other_fan_id"}');
-- agency-hub:statement
select wb_track('fan_pulse_dates', '{chat,work}', wb_all_columns('fan_pulse_dates'), '{}',
  '{"row_id":"thread_id","page_id":"page_id","ref":"fan_id"}');
-- agency-hub:statement
select wb_track('fan_pulse_reviews', '{chat,work}', wb_all_columns('fan_pulse_reviews'), '{}',
  '{"row_id":"thread_id","page_id":"page_id","ref":"fan_id"}');
-- agency-hub:statement
select wb_track('fan_queue_items', '{chat,work}', wb_all_columns('fan_queue_items'), '{}',
  '{"row_id":"id","page_id":"page_id","ref":"fan_id","ref2":"queue_id"}');
-- agency-hub:statement
select wb_track('fan_queues', '{chat,work}', wb_all_columns('fan_queues'), '{}',
  '{"row_id":"id","page_id":"page_id"}');
-- agency-hub:statement
select wb_track('fan_spend_daily', '{chat}', wb_all_columns('fan_spend_daily'), '{}',
  '{"page_id":"platform_account_id","ref":"fan_id","ref2":"business_date"}');
-- agency-hub:statement
select wb_track('fan_spend_lifetime', '{chat}', wb_all_columns('fan_spend_lifetime'), '{}',
  '{"page_id":"platform_account_id","ref":"fan_id"}');
-- agency-hub:statement
select wb_track('fansly_dm_head_debt', '{chat,work}', wb_all_columns('fansly_dm_head_debt'), '{}',
  '{"row_id":"conversation_id","ref":"message_id"}');
-- agency-hub:statement
select wb_track('matters', '{work}',
  '{id,reason_key,kind,source,state,closed_how,title,object_type,object_id,page_ids,owner_user_id,owner_role,watcher_user_ids,money,evidence,link,opened_at,closed_at}',
  '{last_seen_at,updated_at}',
  '{"row_id":"id","user_id":"owner_user_id","ref":"object_type","ref2":"object_id"}');
-- agency-hub:statement
select wb_track('media_offer_locations', '{work}',
  '{page_id,platform,location_ref,media_offer_ref,media_offer_type,bundle_ref,correlation_ref,created_at_platform,first_observed_at}',
  '{media_ref,media_type,preview_ref,owner_account_ref,location_id_ref,content_hash,last_observed_at,source_event_id,source_observation_id,source_account_seq,created_at,updated_at}',
  '{"page_id":"page_id","ref":"media_offer_ref","ref2":"correlation_ref","at":"created_at_platform"}');
-- agency-hub:statement
select wb_track('media_orders', '{work}',
  '{page_id,platform,occurred_at,message_ref}',
  '{media_offer_ref,buyer_platform_user_id,order_ref,bundle_ref,order_type,price_mills,conversation_ref,first_observed_at,last_observed_at,content_hash,source_event_id,source_observation_id,source_account_seq,created_at,updated_at}',
  '{"page_id":"page_id","ref":"message_ref","at":"occurred_at"}');
-- agency-hub:statement
select wb_track('message_media_offers', '{work}',
  '{page_id,message_ref,media_offer_ref,bundle_ref,conversation_ref,fan_platform_user_id,message_created_at,price_mills,purchase_state}',
  '{platform,offer_ordinal,offer_type,mime_type,duration_ms,permission_entries,order_ref,sales_count,sales_net_mills,sales_pending_mills,first_observed_at,last_observed_at,content_hash,source_event_id,source_observation_id,source_account_seq,created_at,updated_at}',
  '{"page_id":"page_id","ref":"conversation_ref","ref2":"message_ref","at":"message_created_at"}');
-- agency-hub:statement
select wb_track('models', '{chat,work}', wb_all_columns('models'), '{}',
  '{"row_id":"id"}');
-- agency-hub:statement
select wb_track('object_events', '{work}', wb_all_columns('object_events'), '{}',
  '{"row_id":"id","ref":"object_type","ref2":"object_id","at":"created_at"}');
-- agency-hub:statement
select wb_track('ofapi_commands', '{work}', wb_all_columns('ofapi_commands'), '{}',
  '{"page_id":"page_id","user_id":"chatter_user_id","ref":"conversation_id","ref2":"platform_message_id","at":"created_at"}');
-- agency-hub:statement
select wb_track('off_platform_sales', '{work}', wb_all_columns('off_platform_sales'), '{}',
  '{"row_id":"id","page_id":"page_id","user_id":"user_id","ref":"handin_id","at":"created_at"}');
-- agency-hub:statement
select wb_track('online_attempts', '{chat}', wb_all_columns('online_attempts'), '{}',
  '{"row_id":"id","page_id":"page_id","user_id":"user_id","ref":"fan_id","ref2":"conversation_ref","at":"attempted_at"}');
-- agency-hub:statement
select wb_track('onlyfans_feed_money_claims', '{work}', wb_all_columns('onlyfans_feed_money_claims'), '{}',
  '{"row_id":"transaction_row_id","page_id":"platform_account_id","ref":"feed_key","at":"created_at"}');
-- agency-hub:statement
select wb_track('page_automated_messages', '{chat,work}',
  '{page_id,platform,message_text,parse_ok}',
  '{automation_ref,trigger_type,trigger_metadata,delay_seconds,cooldown_seconds,template_type,sender_ref,attachment_refs,missing_since,first_observed_at,last_observed_at,content_hash,source_event_id,source_observation_id,source_account_seq,created_at,updated_at,delay_ms,cooldown_ms}',
  '{"page_id":"page_id"}');
-- agency-hub:statement
select wb_track('page_dm_thread_unavailability', '{chat,work}',
  '{thread_id,ended_at}',
  '{id,state,opened_at,established_at,end_reason,refusals,last_refusal_at,last_http_status,retry_not_before,first_attempt_id,last_attempt_id,first_observation_id,first_observation_received_at,last_observation_id,last_observation_received_at,handled_list_head_id,owner_note,owner_note_at,created_at,updated_at}',
  '{"row_id":"thread_id"}');
-- agency-hub:statement
select wb_track('page_link_fan_periods', '{chat}', wb_all_columns('page_link_fan_periods'), '{}',
  '{"row_id":"link_fan_id","page_id":"platform_account_id","ref":"fan_id","ref2":"platform_link_id"}');
-- agency-hub:statement
select wb_track('page_link_fans', '{chat,work}',
  '{id,platform_account_id,link_kind,platform_link_id,fan_id,first_seen_at,last_seen_at,vendor_subscribed_at}',
  '{in_subscriber_list,last_seen_walk_id,last_seen_active,absent_since,absent_walks,vendor_expires_at,vendor_status,vendor_revenue_net_mills,vendor_chargebacks_mills,vendor_revenue_calculated_at,vendor_revenue_seen_at,first_raw_payload_id,last_raw_payload_id,created_at,updated_at}',
  '{"row_id":"id","page_id":"platform_account_id","ref":"fan_id","ref2":"platform_link_id"}');
-- agency-hub:statement
select wb_track('page_link_stat_snapshots', '{chat}',
  '{platform_account_id,link_kind,platform_link_id,name,created_at}',
  '{id,run_id,url,link_created_at,link_ends_at,is_finished,clicks_count,claims_count,subscribers_count,spenders_count,revenue_gross_mills,revenue_is_loading,revenue_calculated_at,revenue_net_mills,revenue_chargebacks_mills,trial_days,tags}',
  '{"page_id":"platform_account_id","ref":"link_kind","ref2":"platform_link_id"}');
-- agency-hub:statement
select wb_track('page_subscriptions', '{chat,work}',
  '{id,platform_account_id,fan_id,auto_renew,source_created_at,ends_at,is_current}',
  '{platform_subscription_id,platform_history_id,subscription_tier_id,subscription_tier_name,subscription_tier_color,plan_id,raw_status,canonical_status,price_mills,renew_price_mills,billing_cycle_days,duration_days,renew_date,source_updated_at,last_seen_generation,last_seen_at,auto_renew_off_detected_at}',
  '{"row_id":"id","page_id":"platform_account_id","ref":"fan_id"}');
-- agency-hub:statement
select wb_track('payment_reversals', '{chat,work}',
  '{id,platform_account_id,platform,kind,state,is_historical,fan_id,original_transaction_row_id,gross_mills,net_mills,reversed_at,reversed_at_basis,first_seen_at,acknowledged_at,created_at}',
  '{event_key,provider_event_ref,match_tier,reversal_transaction_row_id,merged_into_id,currency,sale_at,sources,proof_observation_id,canonicalizer_version,resolve_attempts,next_resolve_at,resolve_reason,telegram_state,telegram_lease_token,telegram_lease_expires_at,telegram_attempts,telegram_next_attempt_at,telegram_sent_at,telegram_message_id,telegram_last_error,acknowledged_by_user_id,metadata,updated_at}',
  '{"row_id":"id","page_id":"platform_account_id","ref":"fan_id","ref2":"original_transaction_row_id","at":"reversed_at"}');
-- agency-hub:statement
select wb_track('people', '{chat,work}', wb_all_columns('people'), '{}',
  '{"row_id":"id"}');
-- agency-hub:statement
select wb_track('person_agent_keys', '{work}', wb_all_columns('person_agent_keys'), '{}',
  '{"row_id":"person_id","ref":"agent_key_id"}');
-- agency-hub:statement
select wb_track('person_logins', '{chat,work}', wb_all_columns('person_logins'), '{}',
  '{"row_id":"person_id","user_id":"user_id"}');
-- agency-hub:statement
select wb_track('person_pay_terms', '{work}', wb_all_columns('person_pay_terms'), '{}',
  '{"row_id":"person_id"}');
-- agency-hub:statement
select wb_track('person_payout_details', '{work}',
  '{person_id}',
  '{details,updated_at,updated_by_user_id}',
  '{"row_id":"person_id"}');
-- agency-hub:statement
select wb_track('person_proposals', '{work}', wb_all_columns('person_proposals'), '{}',
  '{"row_id":"person_id","ref":"id"}');
-- agency-hub:statement
select wb_track('person_rights', '{work}', wb_all_columns('person_rights'), '{}',
  '{"row_id":"person_id"}');
-- agency-hub:statement
select wb_track('person_schedule_leaves', '{work}', wb_all_columns('person_schedule_leaves'), '{}',
  '{"row_id":"person_id","ref":"starts_on","ref2":"ends_on"}');
-- agency-hub:statement
select wb_track('person_schedule_slots', '{work}', wb_all_columns('person_schedule_slots'), '{}',
  '{"row_id":"person_id","page_id":"page_id","ref":"valid_from","ref2":"valid_to"}');
-- agency-hub:statement
select wb_track('person_working_page_periods', '{work}', wb_all_columns('person_working_page_periods'), '{}',
  '{"row_id":"person_id","page_id":"page_id","ref":"from_day","ref2":"to_day"}');
-- agency-hub:statement
select wb_track('person_working_pages', '{chat,work}', wb_all_columns('person_working_pages'), '{}',
  '{"row_id":"person_id","page_id":"page_id"}');
-- agency-hub:statement
select wb_track('person_working_periods', '{work}', wb_all_columns('person_working_periods'), '{}',
  '{"row_id":"person_id","ref":"from_day","ref2":"to_day"}');
-- agency-hub:statement
select wb_track('pot_auto_post_holds', '{work}', wb_all_columns('pot_auto_post_holds'), '{}',
  '{"row_id":"pot_id","ref":"transaction_id"}');
-- agency-hub:statement
select wb_track('pot_charge_absorptions', '{work}', wb_all_columns('pot_charge_absorptions'), '{}',
  '{"row_id":"pot_id","ref":"donor_transaction_id","ref2":"donor_sale_day"}');
-- agency-hub:statement
select wb_track('pot_distribution_parts', '{work}', wb_all_columns('pot_distribution_parts'), '{}',
  '{"row_id":"distribution_id","page_id":"page_id","ref":"transaction_id","ref2":"sale_day"}');
-- agency-hub:statement
select wb_track('pot_distributions', '{work}', wb_all_columns('pot_distributions'), '{}',
  '{"row_id":"pot_id","ref":"id","ref2":"day"}');
-- agency-hub:statement
select wb_track('pot_post_bindings', '{work}', wb_all_columns('pot_post_bindings'), '{}',
  '{"row_id":"pot_id","page_id":"page_id","ref":"platform_post_id","at":"starts_at"}');
-- agency-hub:statement
select wb_track('pots', '{work}', wb_all_columns('pots'), '{}',
  '{"row_id":"id","ref":"opens_on","ref2":"closes_on"}');
-- agency-hub:statement
select wb_track('pots_switch', '{work}', wb_all_columns('pots_switch'), '{}',
  '{"ref":"pots_from"}');
-- agency-hub:statement
select wb_track('reversal_deductions', '{work}', wb_all_columns('reversal_deductions'), '{}',
  '{"row_id":"id","page_id":"page_id","ref":"transaction_id","ref2":"pot_id"}');
-- agency-hub:statement
select wb_track('review_notes', '{work}', wb_all_columns('review_notes'), '{}',
  '{"row_id":"shift_id","user_id":"chatter_user_id","ref":"chat_key","at":"created_at"}');
-- agency-hub:statement
select wb_track('sale_claims', '{work}', wb_all_columns('sale_claims'), '{}',
  '{"row_id":"transaction_id","page_id":"page_id","user_id":"claimant_user_id","ref":"id","ref2":"side_user_id"}');
-- agency-hub:statement
select wb_track('sale_decision_deliveries', '{work}', wb_all_columns('sale_decision_deliveries'), '{}',
  '{"row_id":"decision_id","user_id":"recipient_user_id","ref":"shift_id","ref2":"report_date"}');
-- agency-hub:statement
select wb_track('sale_home_refresh_due', '{work}', wb_all_columns('sale_home_refresh_due'), '{}',
  '{"ref":"day"}');
-- agency-hub:statement
select wb_track('sale_homes', '{work}', wb_all_columns('sale_homes'), '{}',
  '{"row_id":"transaction_id","page_id":"page_id","at":"occurred_at"}');
-- agency-hub:statement
select wb_track('sale_owner_decisions', '{work}', wb_all_columns('sale_owner_decisions'), '{}',
  '{"row_id":"transaction_id","page_id":"page_id","ref":"id","ref2":"replaces_decision_id"}');
-- agency-hub:statement
select wb_track('sale_rule_switch', '{work}', wb_all_columns('sale_rule_switch'), '{}',
  '{"ref":"screens_from"}');
-- agency-hub:statement
select wb_track('sale_sightings', '{work}', wb_all_columns('sale_sightings'), '{}',
  '{"row_id":"id","page_id":"page_id","user_id":"seen_by_user_id","ref":"matched_transaction_id","ref2":"added_handin_id","at":"occurred_at"}');
-- agency-hub:statement
select wb_track('shift_handin_candidates', '{work}', wb_all_columns('shift_handin_candidates'), '{}',
  '{"row_id":"handin_id","ref":"id"}');
-- agency-hub:statement
select wb_track('shift_handin_marks', '{work}', wb_all_columns('shift_handin_marks'), '{}',
  '{"row_id":"handin_id","user_id":"to_user_id","ref":"transaction_id"}');
-- agency-hub:statement
select wb_track('shift_handin_post_copies', '{work}', wb_all_columns('shift_handin_post_copies'), '{}',
  '{"row_id":"handin_id","ref":"model_slug"}');
-- agency-hub:statement
select wb_track('shift_handin_proposals', '{work}', wb_all_columns('shift_handin_proposals'), '{}',
  '{"row_id":"handin_id","user_id":"to_user_id","ref":"transaction_id","ref2":"id"}');
-- agency-hub:statement
select wb_track('shift_handin_versions', '{work}', wb_all_columns('shift_handin_versions'), '{}',
  '{"row_id":"handin_id","ref":"shift_id","ref2":"report_date"}');
-- agency-hub:statement
select wb_track('shift_handins', '{work}', wb_all_columns('shift_handins'), '{}',
  '{"row_id":"id","user_id":"user_id","ref":"shift_id","ref2":"report_date"}');
-- agency-hub:statement
select wb_track('shifts', '{work}',
  '{id,user_id,state,started_at,ended_at,worked_minutes,messages,report_date,pages,pauses,merged_into}',
  '{opened_at,closed_at,updated_at,work,work_revision}',
  '{"row_id":"id","user_id":"user_id","ref":"report_date","at":"started_at"}');
-- agency-hub:statement
select wb_track('source_fan_grants', '{chat}', wb_all_columns('source_fan_grants'), '{}',
  '{"row_id":"binding_id","user_id":"user_id","ref":"person_id"}');
-- agency-hub:statement
select wb_track('source_fan_holds', '{chat,work}', wb_all_columns('source_fan_holds'), '{}',
  '{"row_id":"link_fan_id","user_id":"user_id","ref":"binding_id"}');
-- agency-hub:statement
select wb_track('source_fan_reviews', '{chat}', wb_all_columns('source_fan_reviews'), '{}',
  '{"row_id":"link_fan_id","ref":"binding_id"}');
-- agency-hub:statement
select wb_track('team_questions', '{work}', wb_all_columns('team_questions'), '{}',
  '{"row_id":"id","page_id":"page_id","user_id":"asker_user_id","ref":"decider_user_id"}');
-- agency-hub:statement
select wb_track('team_roles', '{chat,work}', wb_all_columns('team_roles'), '{}',
  '{"row_id":"person_id","ref":"model_id"}');
-- agency-hub:statement
select wb_track('traffic_channels', '{chat}', wb_all_columns('traffic_channels'), '{}',
  '{"row_id":"id"}');
-- agency-hub:statement
select wb_track('traffic_link_bindings', '{chat}', wb_all_columns('traffic_link_bindings'), '{}',
  '{"row_id":"id","page_id":"platform_account_id","ref":"link_kind","ref2":"platform_link_id"}');
-- agency-hub:statement
select wb_track('transaction_tip_contexts', '{work}',
  '{account_id,platform_tip_id,tip_message_text}',
  '{id,platform,captured_conversation_ref,tip_message_source_raw_payload_id,tip_message_captured_at,tip_amount_mills,occurred_at,sender_platform_user_id,receiver_platform_user_id,source_raw_payload_id,captured_at,provenance,created_at,updated_at,source_observation_id,source_observation_received_at,tip_message_source_observation_id,tip_message_source_observation_received_at,targets}',
  '{"page_id":"account_id","ref":"platform_tip_id"}');
-- agency-hub:statement
select wb_track('user_page_assignments', '{chat,work}', wb_all_columns('user_page_assignments'), '{}',
  '{"page_id":"platform_account_id","user_id":"user_id"}');
-- agency-hub:statement
select wb_track('workboard_weekly_guides', '{work}', wb_all_columns('workboard_weekly_guides'), '{}',
  '{"row_id":"person_id","ref":"week_start"}');
-- agency-hub:statement
select wb_track('pages', '{chat,work}',
  '{id,model_id,platform,label,external_page_id,username,display_name,created_at,deleted_at,status,ofapi_account_id}',
  '{commission_rate,follower_count,subscriber_count,egress_endpoint_id,earnings_balance_mills,metadata,last_verified_at,last_light_sync_at,last_follower_sync_at,updated_at,ofapi_auth_status,ofapi_auth_changed_at,transactions_writer,ofapi_binding_generation,default_persona_key,stands_in_for_page_id}',
  '{"row_id":"id","page_id":"id"}');
-- agency-hub:statement
select wb_track('users', '{chat,work}',
  '{id,username,role,disabled_at,deleted_at}',
  '{password_hash,created_at,updated_at,must_change_password,device_token_epoch,ai_daily_limit_micro_usd}',
  '{"row_id":"id","user_id":"id"}');
-- agency-hub:statement
select wb_track('fans', '{chat,work}',
  '{id,platform,platform_user_id,username,display_name,deleted_detected_at,public_checked_at,public_found}',
  '{created_at_external,metadata,first_seen_at,last_seen_at,deleted_last_detected_at}',
  '{"row_id":"id","ref":"platform_user_id"}');
-- agency-hub:statement
select wb_track('page_fans', '{chat,work}',
  '{fan_id,platform_account_id,is_follower,follower_since,is_subscriber,subscription_expires_at,page_alias,account_probe_at,account_probe_resolved,account_contactability,account_miss_since}',
  '{id,total_creator_net_mills,currency,subscriber_since,auto_renew,page_alias_source,page_alias_source_note_id,page_alias_synced_at,last_transaction_at,last_seen_at,external_presence_at,external_presence_observed_at,external_presence_source,auto_renew_off_detected_at,account_lookup_at,platform_spend,platform_spend_observed_at,account_client_seen,account_client_seen_at}',
  '{"page_id":"platform_account_id","ref":"fan_id"}');
-- agency-hub:statement
select wb_track('page_dm_threads', '{chat,work}',
  '{id,platform_account_id,fan_id,platform_conversation_id,partner_platform_user_id,partner_username,partner_display_name,last_message_id,last_message_at,last_fan_message_at,last_model_message_at,stored_message_count,newest_stored_message_id,is_visible,contiguous_count,history_state,last_message_sender_role}',
  '{conversation_flags,unread_count,subscription_tier_id,last_unread_message_id,last_message_sender_id,last_message_preview,oldest_stored_message_id,message_coverage_status,message_backfill_complete,last_message_sync_at,last_seen_generation,first_seen_at,last_seen_at,metadata,created_at,updated_at,head_confirmed_id,head_confirmed_at,contiguous_oldest_id,contiguous_oldest_at,chain_upward_count,chain_epoch,history_proof,history_proven_at,history_proof_observation_id,history_proof_observation_received_at,history_proof_raw_payload_id,chain_source,chain_journal_watermark}',
  '{"row_id":"id","page_id":"platform_account_id","ref":"fan_id","ref2":"platform_conversation_id"}');
-- agency-hub:statement
select wb_track('page_dm_messages', '{work}',
  '{id,conversation_id,platform_account_id,platform_message_id,purchased_at}',
  '{sender_platform_user_id,sender_role,created_at,content,total_tip_amount_cents,in_reply_to_message_id,in_reply_to_root_message_id,synced_at,deleted_at}',
  '{"row_id":"id","page_id":"platform_account_id","ref":"conversation_id","ref2":"platform_message_id","at":"purchased_at"}');
-- agency-hub:statement
select wb_track('dm_live_messages', '{chat,work}',
  '{page_id,platform_message_id,platform_conversation_id,sender_platform_user_id,is_sent_by_page,created_at,content,attachments,message_type,confirm_outcome,deleted_at,in_reply_to_message_id,source_received_at,confirmed_at}',
  '{in_reply_to_root_message_id,correlation_id,field_mask,decoder_version,source_observation_id,first_visible_at,confirm_due_at,confirm_source,mismatch_fields,delete_observation_id,updated_at,confirm_wait_reason}',
  '{"page_id":"page_id","ref":"platform_conversation_id","ref2":"platform_message_id","at":"created_at"}');
-- agency-hub:statement
select wb_track('message_archive', '{chat,work}',
  '{id,account_id,platform,conversation_ref,message_ref,fan_native_id,sender_role,is_sent_by_me,occurred_at,text_plain,price_mills,is_tip,tip_amount_mills,in_reply_to_ref,media_metadata,content_pending,deleted_at,tip_text_plain,message_type,correlation_id}',
  '{native_account_ref,source_event_id,backfill_source,archived_at,updated_at,native_message_id,text_html,is_opened,is_new,reply_metadata,origin_class,material_observed_at,vendor_changed_at,source_account_seq,serving_contract_version,reply_parent_observed_at,reply_root_observed_at,marker_field_mask}',
  '{"row_id":"id","page_id":"account_id","ref":"conversation_ref","ref2":"message_ref","at":"occurred_at"}');
-- agency-hub:statement
select wb_track('transactions', '{chat,work}',
  '{id,platform_account_id,fan_id,transaction_id,account_id,correlation_id,raw_type,canonical_type,transaction_state,gross_amount_mills,creator_net_amount_mills,sender_id,occurred_at,is_active,inactive_reason,created_at,source,currency}',
  '{wallet_id,correlation_account_id,destination,raw_status,source_destination_amount_mills,raw_destination_tax,new_balance_mills,receiver_id,source_updated_at,inactivated_at,scan_token,source_observation_id,platform_fee_mills,vat_amount_mills,tax_amount_mills}',
  '{"row_id":"id","page_id":"platform_account_id","ref":"fan_id","ref2":"transaction_id","at":"occurred_at"}');
-- agency-hub:statement
reset lock_timeout;
