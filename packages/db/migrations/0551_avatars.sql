-- agency-hub:rollback-compatible — additive avatars table only; previous image never names it.
-- 0551_avatars.sql
--
-- The faces of fans and pages: one small square picture each, made by Hub out of the platform's own avatar. The picture
-- itself lives here (128 px, WebP, ~3-6 KB), never the platform's link: a Fansly link is signed and dies in a week.
--
--   fan_id | page_id   whose it is, exactly one of the two
--   source_ref         which picture the platform showed last: Fansly's avatar id, or OnlyFans' address without a query
--   observed_at        when the platform's answer that named it came; an older answer never replaces a newer one
--   raw                a Fansly picture as its page's sync fetched it, transient: the worker encodes it and drops it
--   image              the encoded picture; image_ref the source_ref it was made of, image_sha256 of its bytes
--   key                its public name in /api/v1/avatars/<key>, random; a new one only when the picture really changed,
--                      so a browser keeps what it has for good
--   tried_at           the worker's last try that ended in no picture; the next one a day later
--
-- The read_only role is deliberately NOT granted: a face is personal data.
set local lock_timeout = '5s';

create table avatars (
  id bigint generated always as identity primary key,
  fan_id bigint unique references fans(id) on delete cascade,
  page_id bigint unique references pages(id) on delete cascade,
  source_ref text not null,
  observed_at timestamptz not null,
  raw bytea,
  image bytea,
  image_ref text,
  image_sha256 text,
  key text unique,
  tried_at timestamptz,
  constraint avatars_owner_check check (num_nonnulls(fan_id, page_id) = 1),
  constraint avatars_raw_check check (raw is null or octet_length(raw) <= 5242880),
  constraint avatars_image_size_check check (image is null or octet_length(image) between 1 and 65536),
  constraint avatars_image_check check (num_nonnulls(image, image_ref, image_sha256, key) in (0, 4)),
  constraint avatars_key_check check (key is null or key ~ '^[0-9a-f]{32}$')
);

-- What the worker still has to do.
create index avatars_waiting on avatars (id) where raw is not null or image_ref is distinct from source_ref;

comment on table avatars is 'The avatar of a fan or of a page, encoded by Hub (128 px WebP). No signed link is stored.';
comment on column avatars.raw is 'The picture as served, transient: nulled as soon as it is encoded or refused.';

select wb_track('avatars', '{chat,work}',
  '{fan_id,page_id,key}',
  '{id,source_ref,observed_at,raw,image,image_ref,image_sha256,tried_at}',
  '{"page_id":"page_id","ref":"fan_id"}');
