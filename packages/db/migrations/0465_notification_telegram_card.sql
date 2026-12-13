-- agency-hub:rollback-compatible — earlier workers ignore the nullable delivery receipt.
-- An edit and its resulting membership commit with the outbox lease settlement.
-- No backfill: old message ids are not bound to a known chat and bot.
alter table notification_delivery_outbox add column telegram_card jsonb;
create index notification_telegram_card_latest_idx on notification_delivery_outbox
  ((telegram_card ->> 'target'), (telegram_card ->> 'key'), delivered_at desc, id desc)
  where telegram_card is not null;
