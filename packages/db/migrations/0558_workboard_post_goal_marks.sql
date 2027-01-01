-- agency-hub:rollback-compatible — the earlier image ignores ref2 for posts.
-- The old and new marks include the goal. Posts without a goal on either side need no Pulse lookup.
-- Outstanding marks from the earlier trigger are covered by the new Pulse rule's complete rebuild.
set local lock_timeout = '2s';
set local statement_timeout = '5s';

select wb_track('creator_posts', '{chat,work}',
  '{id,account_id,platform,platform_post_id,published_at,first_observed_at,tip_goal_ref,attachment_refs}',
  '{text_plain,last_observed_at,content_hash,attachment_count,source_event_id,source_observation_id,source_account_seq,created_at,updated_at,tip_amount_mills,attachment_tip_amount_mills,post_tip_total_mills,tip_goal_linked,tip_goal_label,tip_goal_target_mills,tip_goal_current_mills,tip_goal_amounts_hidden,like_count,media_like_count,reply_count,fyp_flags,expires_at,in_reply_to_ref,in_reply_to_root_ref,wall_refs,account_mention_refs,hashtags,hashtags_normalized,hashtag_parser_version,engagement_observed_at}',
  '{"row_id":"id","page_id":"account_id","ref":"platform_post_id","ref2":"tip_goal_ref","at":"published_at"}');
