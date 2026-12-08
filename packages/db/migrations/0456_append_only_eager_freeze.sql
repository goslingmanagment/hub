-- agency-hub:rollback-compatible — reloptions only; the old image ignores them
-- 0456_append_only_eager_freeze.sql
--
-- Append-only tables freeze their pages at the first vacuum after the write,
-- not in an anti-wraparound wave months later.
--
-- A row of these tables is written once and never changed: the capture
-- journal (observations), the event ledger (domain_events), the content-
-- addressed JSON bodies (capture_json_hot_bodies) and the two dedup key
-- tables beside the first two. With the cluster default
-- autovacuum_freeze_min_age (50M transactions) the ordinary vacuum that
-- follows the insert leaves every tuple unfrozen, and the whole month is read
-- and written again when its age crosses vacuum_freeze_table_age: on
-- production (2026-12-06) 36 GiB of closed partitions waited for that wave.
-- With freeze_min_age = 0 the same ordinary vacuum freezes the page while it
-- is still in the buffer cache: one write instead of two.
--
-- WHICH RELATIONS. Only the current month's and the future months' leaf
-- partitions: closed months are a separate, owner-paced job (their freeze is
-- a large write, done at night). The `*_future` catch-alls stay as they are,
-- and so do capture_payload_objects and capture_payload_locations, whose rows
-- are updated (a tier move) and gain nothing from an eager freeze. The
-- partition creators (observations.ts, domain-events.ts, capture-payloads.ts)
-- give every month created from now on the same options.
--
-- toast.* only where the relation has a TOAST table.
--
-- LOCKING: ALTER TABLE ... SET (...) takes SHARE UPDATE EXCLUSIVE on each
-- relation, which writers do not wait for; lock_timeout bounds the wait for
-- a running vacuum or DDL.

SET LOCAL lock_timeout = '2s';

DO $$
DECLARE
  target record;
  current_month text := to_char(now() AT TIME ZONE 'UTC', 'YYYY_MM');
BEGIN
  FOR target IN
    SELECT format('%I.%I', n.nspname, c.relname) AS rel, c.reltoastrelid <> 0 AS has_toast
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_class p ON p.oid = i.inhparent
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND p.relname IN ('observations', 'domain_events', 'capture_json_hot_bodies')
      AND c.relkind = 'r'
      AND c.relname ~ ('^' || p.relname || '_[0-9]{4}_[0-9]{2}$')
      AND right(c.relname, 7) >= current_month
    UNION ALL
    SELECT format('%I.%I', n.nspname, c.relname), c.reltoastrelid <> 0
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'r'
      AND c.relname IN ('domain_event_keys', 'observation_keys')
    ORDER BY 1
  LOOP
    IF target.has_toast THEN
      EXECUTE format(
        'ALTER TABLE %s SET (autovacuum_freeze_min_age = 0, toast.autovacuum_freeze_min_age = 0)',
        target.rel
      );
    ELSE
      EXECUTE format('ALTER TABLE %s SET (autovacuum_freeze_min_age = 0)', target.rel);
    END IF;
  END LOOP;
END
$$;
