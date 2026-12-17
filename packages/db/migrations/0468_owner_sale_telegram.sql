-- agency-hub:rollback-compatible — nullable, no backfill; old readers only use the primary id.
-- An owner can confirm a second sender for sale decisions. Not a contact, login or delivery address.
alter table people add column sale_telegram_id bigint,
  add constraint people_sale_telegram_check check (
    sale_telegram_id is null or (
      not is_test and kind = 'human' and role = 'owner' and state <> 'left'
      and telegram_user_id is not null and sale_telegram_id <> telegram_user_id
      and sale_telegram_id between 1 and 9007199254740991
    )
  );

-- One namespace, including departed people. Two singleton ranges (NOT the interval between ids).
-- Unlike a check-then-write, EXCLUDE serializes conflicting concurrent writes in either direction.
alter table people add constraint people_telegram_ids_excl exclude using gist (
  (nummultirange(numrange(telegram_user_id, telegram_user_id, '[]'),
    case when sale_telegram_id is null then 'empty'::numrange
         else numrange(sale_telegram_id, sale_telegram_id, '[]') end)) with &&
) where (telegram_user_id is not null);

-- Do not revive a former grant on rehire, promotion or replacement of the primary account.
create function revoke_sale_telegram_on_identity_change() returns trigger language plpgsql as $$
begin
  if new.telegram_user_id = old.sale_telegram_id then
    raise exception 'Unlink the sale sender before using it as a primary Telegram'
      using errcode = '23P01', constraint = 'people_telegram_ids_excl';
  end if;
  if new.telegram_user_id is distinct from old.telegram_user_id or new.role <> 'owner'
     or new.state = 'left' or new.kind <> 'human' or new.is_test then
    new.sale_telegram_id := null;
  end if;
  return new;
end;
$$;
create trigger people_revoke_sale_telegram before update of telegram_user_id, role, state, kind, is_test on people
  for each row when (old.sale_telegram_id is not null) execute function revoke_sale_telegram_on_identity_change();
