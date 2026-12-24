# PostgreSQL on agency-de: settings changed online

Production's PostgreSQL (`agency-hub-postgres-1`, PostgreSQL 16) runs with a few settings changed by
`ALTER SYSTEM` (they live in the data directory's `postgresql.auto.conf`, not in the repository) to
write less to the disk (fewer checkpoints, so fewer full-page images in the WAL, and the WAL and new
TOAST values compressed better) and to plan for the disk it has: an SSD. Each one takes effect on `SELECT pg_reload_conf()`: no restart.

| Setting | Before | Live now (`2026-12-24`) | Why |
|---|---|---|---|
| `checkpoint_timeout` | `30min` (`postgresql.auto.conf`) | `60min` | half the timed checkpoints; every page touched after a checkpoint is written whole into the WAL once |
| `max_wal_size` | default `1GB` | `2GB` | no checkpoint forced by WAL volume between the timed ones |
| `min_wal_size` | default `80MB` | `1GB` | WAL segments recycled instead of created and removed |
| `wal_compression` | `lz4` (`postgresql.auto.conf`) | `zstd` | smaller full-page images in the WAL (applied `2026-12-09`) |
| `default_toast_compression` | default `pglz` | `lz4` | new TOAST values only; nothing stored is rewritten (applied `2026-12-09`) |
| `random_page_cost` | default `4` | `1.1` | a page read by an index costs an SSD what the next one in a row does; at `4` the planner read whole tables instead (applied `2026-12-24`) |
| `effective_io_concurrency` | default `1` | `200` | a bitmap scan asks the SSD for many pages at once (applied `2026-12-24`) |

The connections of the heavy reads had both before (`SSD_PLANNER_OPTIONS`, `packages/db/src/client.ts`), now all
of them do. A table's own settings are not here but in the migrations (`message_archive`: `0429`, `0520`).

Not changed on purpose: `fsync`, `full_page_writes`, `synchronous_commit` (durability),
`bgwriter_lru_*`, `work_mem` and `maintenance_work_mem` globally (the first is set for the connections that
need it, the second only in a manual `VACUUM`'s own session: the host swaps).

## Reading them (free, read-only)

```bash
ssh root@152.53.191.242 "docker exec agency-hub-postgres-1 psql -U postgres -d agency_hub_core -X -c \"
  select name, setting, unit, source, sourcefile, reset_val, pending_restart from pg_settings
  where name in ('checkpoint_timeout','max_wal_size','min_wal_size','wal_compression','default_toast_compression',
                 'random_page_cost','effective_io_concurrency','synchronous_commit','fsync','full_page_writes')\""
```

Whether they work: `pg_stat_bgwriter` (`checkpoints_timed` about 24 a day, `checkpoints_req` 0) and
`pg_stat_wal` (`wal_fpi`, `wal_bytes` per day), compared across a day.

## Changing them

A change of production: only on the owner's word. One statement at a time, outside `BEGIN` (`ALTER
SYSTEM` cannot run in a transaction block), then `SELECT pg_reload_conf();` and read them back as above.
Write the values here in the same task.

## Rolling back

Never a blind `ALTER SYSTEM RESET` or `RESET ALL`: it drops `checkpoint_timeout` to the built-in `5min`
and `wal_compression` to `off`, which were not the values before. Back to exactly what was there:

```sql
ALTER SYSTEM SET checkpoint_timeout = '30min';
ALTER SYSTEM RESET max_wal_size;
ALTER SYSTEM RESET min_wal_size;
ALTER SYSTEM SET wal_compression = 'lz4';
ALTER SYSTEM RESET default_toast_compression;
ALTER SYSTEM RESET random_page_cost;
ALTER SYSTEM RESET effective_io_concurrency;
SELECT pg_reload_conf();
```

`default_toast_compression` only chooses for values written from then on: values compressed with
`lz4` stay readable after a rollback, PostgreSQL 16 reads both.
