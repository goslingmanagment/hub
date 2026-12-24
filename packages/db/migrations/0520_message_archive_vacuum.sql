-- agency-hub:rollback-compatible — a setting of one table; no image reads it.
-- 0520_message_archive_vacuum.sql
--
-- The archive of messages is cleaned at a twentieth of dead rows, not a fifth. By the default nothing is done until 300 000
-- are dead: on 2026-12-24 there were 215 000 beside 1.5 million live ones, and no automatic vacuum was on record. Until one
-- runs, an index-only read of these pages goes to the table for every row, and every read of a chat steps over the dead.
-- When the statistics are read anew stays as 0429 has it: every 5000 rows, more often than any share of the table would be.
set local lock_timeout = '5s';

alter table message_archive set (autovacuum_vacuum_scale_factor = 0.05);
