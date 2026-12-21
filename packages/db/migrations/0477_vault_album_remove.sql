-- agency-hub:rollback-compatible — a wider step check, rewritten checks on commands without a publication, one nullable column with its check and three indexes: the previous image never writes an `album_media_remove` or `album_delete` command, and one it finds queued never leaves (its route is in none of its lists, so nothing builds or admits it).
-- 0477_vault_album_remove.sql
--
-- An agent takes cards out of a Fansly vault album and deletes a whole album (owner 2026-12-21, «научи убирать»): two
-- `fansly_write_commands` steps without a dispatch or a publication, as an agent's new title of an album (0451):
--
--   album_media_remove  `POST /vault/albums/media/delete {albumId, mediaIds}`: the album (`album_ref`), its title as Hub
--                       knew it (`album_title`) and the cards (`album_media_refs`, 1..100 media ids), all in one request;
--   album_delete        `POST /vault/albums/delete {albumId}`: the album and its title as Hub knew it.
--
-- Both captured live on the test model 2026-12-21 (docs/plans/2026-10-23-wall-posts/fansly-publish-contract.md §13):
-- the media stay in the vault and in their other albums, a file of no other album too. One attempt, as every write;
-- at most one removal queued or sending per album of a page, and one delete per album ever (a refused one aside: it
-- never left), as a post's delete (0369).

set local lock_timeout = '5s';

alter table fansly_write_commands drop constraint fansly_write_commands_step_check;
alter table fansly_write_commands add constraint fansly_write_commands_step_check check (step in (
  'upload_create', 'upload_part', 'upload_complete', 'upload_status',
  'account_media', 'account_media_bundle', 'post', 'story', 'post_cancel', 'post_delete',
  'album_create', 'album_media', 'album_rename', 'album_read', 'album_edit', 'album_media_remove', 'album_delete',
  'manage_display_name', 'manage_profile_bio', 'manage_tag_add', 'manage_tag_delete', 'manage_automated_create',
  'manage_automated_edit', 'manage_tier_edit', 'manage_tier_order', 'manage_wall_save', 'manage_wall_order',
  'manage_pin_add', 'manage_pin_move', 'manage_pin_remove'));

alter table fansly_write_commands add column album_media_refs text[];

alter table fansly_write_commands
  drop constraint fansly_write_commands_post_only_check,
  -- Without a publication: a cancel or a delete of its named post, an album's new title, cards out of an album or an
  -- album deleted, or a page change's step.
  add constraint fansly_write_commands_post_only_check check (
    dispatch_id is not null
    or (step in ('post_cancel', 'post_delete') and item = '' and post_ref is not null)
    or (step in ('album_edit', 'album_media_remove', 'album_delete') and item = '' and album_ref is not null)
    or (step like 'manage\_%' and item = '' and page_change_step_id is not null)
  ),
  drop constraint fansly_write_commands_album_edit_check,
  add constraint fansly_write_commands_album_check check (
    (step in ('album_edit', 'album_media_remove', 'album_delete')) = (album_ref is not null)
    and (album_ref is null or (dispatch_id is null and album_ref ~ '^[0-9]{1,30}$'))
    -- A new title (0451): the title and the description as Hub knew it.
    and (step <> 'album_edit' or (
      album_title is not null and length(btrim(album_title)) between 1 and 120
      and album_description is not null and length(album_description) <= 2000
    ))
    -- Cards out of an album, or an album deleted: its title as Hub knew it (if any), no description.
    and (step not in ('album_media_remove', 'album_delete') or (
      (album_title is null or length(album_title) <= 500) and album_description is null
    ))
    -- The cards, on a removal only.
    and ((step = 'album_media_remove') = (album_media_refs is not null))
    and (album_media_refs is null or cardinality(album_media_refs) between 1 and 100)
    and (album_ref is not null or (album_title is null and album_description is null))
  );

create unique index fansly_write_commands_album_remove_once_uidx on fansly_write_commands (page_id, album_ref)
  where step = 'album_media_remove' and state in ('queued', 'sending');

create unique index fansly_write_commands_album_delete_once_uidx on fansly_write_commands (page_id, album_ref)
  where step = 'album_delete' and state <> 'refused';

create index fansly_write_commands_album_removal_idx on fansly_write_commands (page_id, step, album_ref, id desc)
  where step in ('album_media_remove', 'album_delete');
