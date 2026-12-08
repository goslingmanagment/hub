# Copies: the hub, ContentOps, what lives only on the Mac

## All copies

| What | From | To | When | How to restore | Not covered |
|---|---|---|---|---|---|
| Hub business data | agency-de, `agency-hub-postgres-1` (PostgreSQL 16) | Mac `~/Backups/agency-hub/<UTC>/` | **off since 2026-11-17** (owner), the copies deleted; when on: daily 05:20 Moscow, `ru.gosling-agency.hub-backup` | `scripts/backup/restore-drill.sh`; for real: [below](#restoring-for-real) | raw capture and event stream (schema only, a full copy needs bought space), pg-boss backlog; the copy is on the Mac only |
| ContentOps database | VM `contentops-vm` on the owner's PC, compose `db` service (`contentops-db-1`, PostgreSQL 18.6) | Mac `~/Backups/contentops/<UTC>/contentops.dump` + `manifest.json` | **off since 2026-11-17** (owner), the copies deleted; when on: daily 05:45 Moscow, `ru.gosling-agency.contentops-backup` | `scripts/backup/restore-drill-contentops.sh`; for real: [ContentOps](#contentops-database) | the media: 275 GB of blobs and 86 GB of derived files (needs bought space); the copy is on the Mac only |
| Gengar's and Bobr's workspaces, traffic-control | Mac `~/.openclaw/workspace-chat`, `~/.openclaw/workspace`, `~/code/3-traffic/traffic-control/data/` | none: the push to agency-de (`/var/backups/agency-mac`) was **retired on 2026-12-08**, its snapshots deleted | — | nothing to restore from ([below](#what-lives-only-on-the-mac)) | everything: they live only on the Mac |
| ledger, TaskIndex | agency-de | Mac `~/Backups/ledger/`, `~/Backups/taskindex/` | only before and after each release (their repos' `deploy/release.sh`); their scheduled copies (every 6 h, daily 04:30) are **off since 2026-11-17** (owner), the copies deleted | their repos' `deploy/` | between releases only Litestream, on the same server volume; they keep the last 120 / 30 copies |

On 2026-11-17 the owner turned off the hub's and ContentOps' pulls and the scheduled copies of
ledger and TaskIndex, and the copies on the Mac were deleted. So the hub's production database has
no copy anywhere: a destructive change or a lost agency-de disk has no rollback. ContentOps'
database has no copy either. ledger and TaskIndex keep only Litestream on the same server volume,
plus the copies their `deploy/release.sh` takes before and after each release. The push of what
lives only on the Mac to agency-de was retired on 2026-12-08 ([below](#what-lives-only-on-the-mac)).
The pull scripts stay:
`bash scripts/backup/install-backup-launchd.sh hub contentops` turns the two pulls back on
([below](#install-update-remove)); for ledger's and TaskIndex's, see their repos' `deploy/README.md`.

When the pulls are on, how many copies the Mac keeps is the owner's call: the newest one of the hub (`HUB_BACKUP_KEEP`,
~3.6 GB a copy) and the newest 14 of ContentOps (`CONTENTOPS_BACKUP_KEEP`, ~240 MB each), chosen
2026-11-17 when the hub's copies had reached 22 GB in six days. With one hub copy, damage noticed
after the next night's copy cannot be rolled back from the Mac. A pull removes the older ones, oldest first
(`scripts/backup/keep-copies.sh`), only after its own copy has passed its checks and has its dated
name, so a failed run removes nothing. Each run also refuses below a free-space floor: 30 GB on
the Mac for the two pulls.

## Hub business data

The hub's production database has no other copy, and since 2026-11-17 not this one either: the pull is off
([All copies](#all-copies)). When on, once a day the owner's Mac pulls a `pg_dump` of
everything a person or money depends on; the raw capture and the engine's own tables are copied
as schema only (about 67 of the 80 GB, see the list and the reason for each table in
`scripts/backup/business-dump.sh`). The raw rows that unfinished work still needs go into a second
file of the same copy. A full copy of the raw capture needs bought space and is not part of this.

| What | Where |
|---|---|
| The dump | `~/Backups/agency-hub/<UTC>/hub-business.dump` (`pg_dump -Fc`, PostgreSQL 16) |
| Raw inputs of unfinished work | `~/Backups/agency-hub/<UTC>/hub-unfinished-inputs.sql` (psql script of `COPY` blocks) and the selection that chose them, `unfinished-inputs.sql` |
| What it is | `~/Backups/agency-hub/<UTC>/manifest.json`: bytes, tables, tables with data, snapshot time, unfinished work by state, hub revision (the API image's source revision), `/api/v1/health` contract hash, duration |
| How many | none: off since 2026-11-17, the copies deleted. When on, the newest one (`HUB_BACKUP_KEEP`, default 1): once a copy has its dated name, older ones are removed; a failed run removes nothing, so the last good copy stays. Each run prints how many copies there are, their total size and how many it removed, and refuses to start when less than 30 GB is free on the Mac's disk (`HUB_BACKUP_MIN_FREE_GB`) |
| When | off since 2026-11-17 by the owner's decision (`bash scripts/backup/install-backup-launchd.sh hub` turns it back on). When on: daily 05:20 Moscow (02:20 UTC), launchd agent `ru.gosling-agency.hub-backup`, logs in `~/Backups/agency-hub/logs/` |

### How it works

- `scripts/backup/pull-backup.sh` (Mac) opens one read-only psql session on production that
  exports a snapshot and, in it, copies the raw rows named by `unfinished-inputs.sql`. Then it sends
  `business-dump.sh` over ssh (`bash -s`), which runs `pg_dump --snapshot` inside
  `agency-hub-postgres-1` and streams it to stdout, and the session ends. Both files describe the
  same instant. Nothing is written on the server. Everything lands in `.incoming-<UTC>/`; it gets
  its dated name only if the dump is not obviously empty, `pg_restore --list` reads it, the business
  tables carry data and the inputs file is complete. One JSON line on stdout.
- Unfinished work that needs raw rows (`unfinished-inputs.sql` explains each): capture jobs
  awaiting their parse (the paid response), finished steps of unfinished collection jobs, sync
  attempts captured but not applied, parse quarantine, OnlyFans media source bytes, pending
  websocket decode receipts (with the receipts), link-fan journal pages after the projection's
  cursor, and never-parsed observations of the last hour (the canonicalizer's in-flight work).
- Production load: one connection for the dump, one READ ONLY snapshot, the client under `nice`;
  the inputs take about 30 s before it. The dump holds ACCESS SHARE on every table until it ends
  (about 10 minutes): reads and writes go on, DDL waits. Migrations take no `lock_timeout`, so do
  not deploy while a dump runs; the daily slot ends well before the partition job at 03:10 UTC.

### Run by hand

```bash
bash scripts/backup/pull-backup.sh      # one copy now (one at a time; a second run refuses)
bash scripts/backup/restore-drill.sh    # newest copy → throwaway local cluster → counts vs production
```

The drill restores the dump into a PostgreSQL 16 cluster in a temp dir on a free localhost port,
loads `hub-unfinished-inputs.sql` on top, and deletes the cluster afterwards. It prints:

- the row counts of ten business tables restored and on production now (read-only). Production
  keeps writing, so a busy table is ahead by the hours since the dump; an empty restored table fails
  the drill;
- the unfinished work by state as production had it in the dump's snapshot (rows, and rows whose
  raw input production had) next to the restored copy. Any input production had and the copy lacks
  fails the drill.

The only restore errors it accepts are foreign keys into tables whose data is not copied (today the
two lineage keys of `transaction_tip_contexts` into `sync_raw_payloads`; the tip and its text are in
the copy).

### Restoring for real

`pg_restore --no-owner --no-privileges -d <empty database> hub-business.dump`, then
`psql -v ON_ERROR_STOP=1 -d <database> -f hub-unfinished-inputs.sql` (as in the drill). What a
restored copy does not have:

- the raw capture history and the event stream (`domain_events`): replays and repairs over history
  have nothing to read, and reads that go to the stream directly (new-subscriber list, link-fan
  period starts, the agent journal, golden signals) start empty;
- observations below their family's current parse version that were parsed at an older one (the
  replay after a parser bump), and never-parsed observations older than the last hour (mostly kinds
  nothing consumes yet);
- domain events appended in the last seconds before the snapshot and not yet projected;
- the pg-boss backlog and schedules: the app re-creates queues and schedules on start, and no
  queued send is replayed. Turn off the outgoing workers before an app ever runs on a copy.

Then re-apply the erasures the copy predates, before an app or a person reads it: a copy holds every fan,
page or model erased after its snapshot (`snapshotAt` in `manifest.json`) as if nothing were erased. List
them on production, read-only:
`select id, scope_type, scope_ref, plan -> 'resolvedPageIds' as page_ids, completed_at from erasure_log where not dry_run and (completed_at is null or completed_at >= '<snapshotAt>') order by id`
(an execution still open at the snapshot had not committed its deletes into the copy). Run each again on
the copy, in that order, with the owner's user id, through the app's CLI pointed at the copy:
`erasure:run --scope fan --platform <p> --ref <r> --initiated-by-user-id <owner> --execute --confirm 'fan:<p>:<r>'`
(page: `--scope page --page <label>`, the label the copy has for the plan's `page_ids`, since a label can
change; model: `--scope model --model <slug>`). An erasure is re-runnable by design: it reaches whatever
of the scope is still there and completes its own tombstone in the copy; the dry run without `--execute`
shows what it would take first. If production's `erasure_log` is lost with production, the erasures since
the copy are known only to the owner: Hub keeps no other record of them.

The ledger reads Hub by cursors, and a restored Hub's ids start again from the copy's: handed-in report
versions (and their places in the shift reports' feed), decisions, computed sale homes (`sale_home_changes`),
pot distributions (`pot_distributions`, `pot_distribution_changes`), and erasures get ids/places the ledger has already
seen, so it would take new versions for ones it stored and step over new changes behind its cursor. Before the ledger
reads Hub's feeds again, follow the ledger's own note on a Hub restore (the ledger repository's `AGENTS.md`, «Опасно» →
«После восстановления хаба из копии»):

1. Pause the ledger's feed jobs (`hub-homes`, `hub-pots`, and any other Hub-following feed jobs) before exposing the
   restored Hub.
2. In the restored Hub database, bump feed sequence counters (`sale_home_changes_id_seq`, `sale_home_changes.seq` max,
   `pot_distributions_id_seq`, `pot_distribution_changes_id_seq`, `pot_distribution_changes.seq` max, and sibling feed
   sequences) above the maxima of both Hub and the ledger so newly emitted rows never collide with already-consumed
   cursors or distribution ids.
3. Re-read the sale homes and pot distributions feeds from the start (`since` omitted or `since=0`) into separate
   mirrors in the ledger.
4. Reconcile keys, shares, retracts, pot distributions, reversals, `held`, and any records present only in the ledger;
   surface discrepancies on already-paid days to the owner.
5. Atomically switch the ledger's mirrors and cursors, then resume the jobs.

## ContentOps database

ContentOps (a VM on the owner's PC) had no copy of its database: the catalog, the custom orders,
the content plan, the journal. `scripts/backup/pull-contentops-backup.sh` (Mac) copies the whole
`contentops` database, about 240 MB compressed, in half a minute:

- It finds the `db` container of the compose project `/opt/contentops` and the deployed tag
  (`git describe` there), both read-only. One read-only psql session exports a snapshot and counts
  the main tables in it; `pg_dump -Fc` runs on that snapshot (`nice -n 19`, read-only,
  `--lock-wait-timeout=30s`) and streams over ssh into `.incoming-<UTC>/`; the session ends. Nothing
  is written on the VM, which transcodes all day.
- Checks before the dated name: at least 64 MB (`CONTENTOPS_BACKUP_MIN_BYTES`); the VM's own
  `pg_restore --list` reads the table of contents from this copy's bytes (fed over ssh: only the
  header and the TOC are read); every main table has its data in the dump, and the core ones
  (models, pages, people, catalog, blobs, orders, migrations, journal) are not empty.
- `manifest.json`: bytes, sha256, tables, the main tables' row counts in the dump's snapshot,
  ContentOps version, last schema migration, PostgreSQL version, duration. One JSON line on stdout.
- Off since 2026-11-17 by the owner's decision, and its copies on the Mac were deleted: ContentOps'
  database has no copy. `bash scripts/backup/install-backup-launchd.sh contentops` turns it back on.
  When on, the newest 14 copies stay (`CONTENTOPS_BACKUP_KEEP`); older ones are removed, oldest first,
  once this run's copy has its dated name.
- The media are not copied: 275 GB of blobs on the PC's C: and 86 GB of derived files on E:. That
  needs bought space (the owner's list).

```bash
bash scripts/backup/pull-contentops-backup.sh       # one copy now (one at a time)
bash scripts/backup/restore-drill-contentops.sh     # newest copy → throwaway cluster → counts vs copy and VM
```

The VM runs PostgreSQL 18.6; this Mac's Homebrew has 14–16, and a PostgreSQL 16 `pg_restore`
cannot read an 18 archive (`unsupported version (1.16) in file header`). So the drill restores
into a container of the image the VM runs, `postgres:18.6`, which is already on the Mac (the drill
never pulls one; without Docker or the image it says so and stops). The container has no network,
mounts the copy's directory read-only and is removed with its data at the end. It prints the main
tables restored, in the copy's manifest and on the VM now: restored must equal the manifest
exactly (same snapshot); the VM is ahead on busy tables by what was written since.

Restoring for real: on a fresh ContentOps `db` (its first start creates the roles
`contentops_migrate`, `contentops_app` and the empty database, `ops/db/init-roles.sh` of
contentops), `pg_restore -U postgres -d contentops contentops.dump` with a PostgreSQL 18
`pg_restore` (the `db` container's own): owners and grants come back as they were. The drill uses
`--no-owner --no-privileges` only because its cluster has no such roles. The bytes the catalog
points at must be where `/srv/content` was; the database alone shows the catalog with its files
missing.

After a checked copy the script tells ContentOps so (optional): when `~/.config/agency/contentops-backup-report.env`
exists with `CONTENTOPS_URL` and `CONTENTOPS_TOKEN` (a ContentOps staff agent's token), it posts the copy's time, size
and digest to `POST /api/v1/admin/backup-checkpoints`, and ContentOps' «Состояние» says «Копия базы: сегодня 05:45».
A failed report never fails the copy.

## What lives only on the Mac

Gengar's workspace (`~/.openclaw/workspace-chat`), Bobr's (`~/.openclaw/workspace`) and
traffic-control's `data/` (`control.sqlite` and its own daily `backups/`) have no copy off the Mac.

Until 2026-12-08 `scripts/backup/push-mac-backups.sh` (launchd `ru.gosling-agency.mac-backup-push`,
06:05 Moscow) pushed a daily snapshot of them to agency-de, `/var/backups/agency-mac/<UTC>/`. On
2026-12-08 the push was retired to give agency-de's disk back (about 25 GiB of snapshots): the agent
was uninstalled, `/var/backups/agency-mac` deleted on the server, the script removed from the repo.
Before the deletion a manifest of every snapshot's files (path, kind, size, hard-link identity, the
snapshots each version was in, and whether the Mac still had it the same) was written on the Mac to
`~/Library/Application Support/gosling/manifests/agency-mac-<date>.jsonl.gz`. It is a list, not a
copy: it says what was there, nothing can be restored from it. Keep it there, never under
`~/Backups/<name>/<date>/`: the system-state reporter (`scripts/system-state/generate-config.py`,
`copies()`) takes every dated directory there for a copy and would open a red alert for it.

A Mac where the agent is still installed: `bash scripts/backup/install-backup-launchd.sh --uninstall mac-push`
(first drop `mac.launchd.mac-backup-push` from `~/.config/agency/system-state.json` and send one
report, `python3 scripts/system-state/report.py`, so the routine is retired rather than reported as
missing). The script's last version is in git history (`git log -- scripts/backup/push-mac-backups.sh`).

## agency-de's disk: the last lever

The root filesystem (`/dev/vda3`, ext4) keeps its default 4% (about 12.9 GiB) reserved for root. The
reserve is not given away in normal times. If the space a non-root process sees (`df`'s «Avail»,
`stat -f -c %a /` blocks) falls below 30–40 GiB and nothing else can be freed at once, lowering the
reserve to 1% returns about 9.6 GiB immediately, with no restart:

```bash
ssh root@152.53.191.242 'tune2fs -l /dev/vda3 | grep -i "reserved block count"; tune2fs -m 1 /dev/vda3; df -h /'
```

A manual change on production: only on the owner's word. It buys days, not a fix: find what grows (`Система → Состояние`, the database disk alert) the same
day. Back to the default once there is room again: `tune2fs -m 4 /dev/vda3`.

## Install, update, remove

```bash
bash scripts/backup/install-backup-launchd.sh                        # both agents
bash scripts/backup/install-backup-launchd.sh contentops             # only that one
bash scripts/backup/install-backup-launchd.sh --uninstall [<job>...] # removes the agents and the copied scripts, keeps copies and logs
bash scripts/backup/install-backup-launchd.sh --uninstall mac-push   # the retired push (2026-12-08), where it is still installed
```

| Job | Agent | Moscow | Runs the copy in |
|---|---|---|---|
| `hub` | `ru.gosling-agency.hub-backup` | 05:20 | `~/Backups/agency-hub` (`pull-backup.sh`, `business-dump.sh`, `unfinished-inputs.sql`) |
| `contentops` | `ru.gosling-agency.contentops-backup` | 05:45 | `~/Backups/contentops` (`pull-contentops-backup.sh`) |
| `mac-push` | `ru.gosling-agency.mac-backup-push` | retired 2026-12-08: `--uninstall` only | `~/Backups/agency-mac` |

Launchd runs the copies, so re-run the installer for a job after changing its scripts. It converts
the Moscow times into the Mac's local time at install. Logs: `<directory>/logs/<script>.log|.err`.
The drills are run by hand from the repo.
