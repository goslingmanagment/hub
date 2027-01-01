import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import type { StartedTestContainer } from "testcontainers";

import type { createPool } from "../../packages/db/src/client.ts";
import { READ_ONLY_ROLE_PASSWORD, TEMPLATE_DATABASE, TEST_DB_ADMIN_URL_KEY } from "./db-context.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./timeouts.ts";

async function waitForDatabaseReady(pool: ReturnType<typeof createPool>) {
  const deadline = Date.now() + 30_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      await pool.query("select 1");
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error("Postgres did not accept queries in time", {
    cause: lastError instanceof Error ? lastError : undefined,
  });
}

// Imported when they are needed and not at the top of the file: a run without a
// database (HUB_TEST_POSTGRES=off) loads none of this, 2.4 s of every start of
// the unit tests in CI, and a run with one loads it while Docker starts the cluster.
const loadMigrator = () => Promise.all([
  import("../../packages/db/src/client.ts"),
  import("../../packages/db/src/migrate-runner.ts"),
  import("../../packages/db/src/repositories/observations.ts"),
  import("../../packages/db/src/repositories/domain-events.ts"),
]);

/** Where the container sees the directory of `socketDirectory`. */
const SOCKETS_IN_CONTAINER = "/hub-test-sockets";

/**
 * A directory the cluster puts its unix socket in, for the tests to reach it
 * by; null where a container's socket cannot be used from outside (macOS: it
 * is in Docker's virtual machine). A published port goes through docker-proxy,
 * a process that copies every byte both ways: 0.13-0.18 ms and as much CPU for
 * an empty question against 0.06 ms by the socket, and a full run asks more
 * than a million. The sale and report files' tests took a quarter less time
 * for it (measured on the CI runner, 2026-12-27).
 */
function socketDirectory(): string | null {
  if (process.platform !== "linux") return null;
  const directory = mkdtempSync(path.join(tmpdir(), "hub-test-pg-"));
  // The server is another user, and writes here.
  chmodSync(directory, 0o777);
  return directory;
}

function answersAt(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const tried = connect(socket, () => {
      tried.destroy();
      resolve(true);
    }).on("error", () => resolve(false));
  });
}

/** One Postgres per vitest run (per CI shard). The 145 migrations are applied
 * ONCE, by the PRODUCTION runner — so the template build is now also the only
 * place that proves the real migrator installs the whole chain (the retired
 * `applyTestMigrations` was a hand-kept fork without its safety asserts).
 * Test databases are then `CREATE DATABASE ... TEMPLATE` clones: ~0.1s against
 * ~6.5s for a private container plus a full migrate, 309 times per full run.
 *
 * Docker being unavailable is NOT fatal here: the container failure is
 * swallowed and no admin URL is provided, which leaves `acquireTestPrerequisite`
 * in helpers/prerequisites.ts to skip-or-throw exactly as it did before. */
export default async function setup({ provide }: {
  provide: (key: string, value: unknown) => void;
}) {
  // HUB_TEST_POSTGRES=off (`pnpm test:unit` sets it): no file of that run
  // opens a database, so no cluster and no migration chain. Provides what the
  // "Docker unavailable" branch below provides, so a unit-named test that does
  // need a database fails with "no test Postgres was provided" (in CI always:
  // helpers/prerequisites.ts never skips there) instead of passing.
  if (process.env.HUB_TEST_POSTGRES === "off") {
    provide("testDbContainerId", null);
    provide(TEST_DB_ADMIN_URL_KEY, null);
    return async () => undefined;
  }

  let container: StartedTestContainer | null = null;
  let migrator: ReturnType<typeof loadMigrator>;
  const sockets = socketDirectory();
  const cleanUp = async () => {
    await container?.stop().catch(() => undefined);
    if (sockets !== null) rmSync(sockets, { recursive: true, force: true });
  };
  provide("testDbContainerId", null);

  // One reaper (Ryuk) per test process. Testcontainers otherwise shares one
  // between every process on a Docker daemon, behind a lock file in
  // os.tmpdir(). The PC's runners share the daemon but each has its own
  // TMPDIR, so the jobs of one CI run raced for it: a job could take a
  // sibling's reaper while that container was running but not yet listening.
  // Docker's port proxy accepts such a connection and drops it, and
  // Testcontainers never waits for the reaper's ACK, so the job labelled its
  // cluster with a session whose reaper had never counted it. 10 s after that
  // reaper's real clients finished, it removed the cluster under the running
  // shard: "Connection terminated unexpectedly", then ECONNREFUSED for every
  // later file (8 of 89 full PC runs, 03-08.10). A reaper started under this
  // variable carries a label, and Testcontainers never offers a labelled
  // reaper to another process, so this one and each worker that starts a
  // container itself start their own, as a hosted runner's job does. A
  // running reaper of a process without the variable is still taken. The
  // variable is undocumented and no test watches it: look for it in
  // testcontainers' reaper.js after an upgrade.
  process.env.TESTCONTAINERS_RYUK_TEST_LABEL ??= "true";

  try {
    const { GenericContainer } = await import("testcontainers");
    // HUB_TEST_PG_TMPFS=1 (ci.yml sets it on every shard step): PGDATA, pg_wal
    // included, lives in a tmpfs instead of the image's volume on disk. Same
    // cluster, same tests; only where its files are written, and a WAL cap
    // that fits the tmpfs. The default max_wal_size (1GB) equals the tmpfs:
    // a burst of WAL could fill it, and Postgres PANICs on ENOSPC, which
    // fails the whole shard like a flake. 256MB keeps the WAL well inside it
    // beside the cluster's ~270 MiB peak; fsync is off, so the extra
    // checkpoints cost little.
    const tmpfs = process.env.HUB_TEST_PG_TMPFS === "1";
    const postgres = new GenericContainer("postgres:16")
      .withEnvironment({
        POSTGRES_DB: "postgres",
        POSTGRES_USER: "postgres",
        POSTGRES_PASSWORD: "postgres",
      })
      // Durability is worthless here — the cluster is thrown away at the end of
      // the run — and its cost is not: a shared, long-lived cluster answers a
      // write slower than the fresh container each file used to get, which
      // showed up as egress-resolver's pacing test seeing 1 of 6 pacers claim a
      // slot in 60ms instead of 6. #188 measured this class of tuning at ~40%
      // and dropped it only because stopping a container under a live pool
      // raised FATAL 57P01 into a pool with no listener; createPool absorbs
      // that now, which is the same precondition #239 rests on.
      //
      // autovacuum=off: resetIntegrationDatabase empties tables with DELETE,
      // and a vacuum or analyze fired by its dead tuples would change heap
      // layout and planner stats at an arbitrary point in a file. Its lock
      // would also hold the next reset for deadlock_timeout.
      .withCommand([
        "postgres",
        "-c", "fsync=off",
        "-c", "synchronous_commit=off",
        "-c", "full_page_writes=off",
        "-c", "autovacuum=off",
        // A fixture's tables were never analyzed, so the planner takes each
        // for ten pages, and a report's joins of a dozen of them look dear
        // enough (jit_above_cost) for every query to be compiled first: 40-85
        // ms before a millisecond of work, ~55 s of a full run's settles. The
        // compiled code answers what the interpreter does.
        "-c", "jit=off",
        ...(tmpfs ? ["-c", "max_wal_size=256MB"] : []),
        ...(sockets === null ? [] : ["-c", `unix_socket_directories=/var/run/postgresql,${SOCKETS_IN_CONTAINER}`]),
      ])
      .withStartupTimeout(INTEGRATION_TEST_TIMEOUT_MS)
      .withExposedPorts(5432);
    // The size only caps the tmpfs: a shard's cluster peaked at ~270 MiB, and
    // the memory counts against the CI slice as shmem while it is used.
    if (tmpfs) {
      postgres.withTmpFs({ "/var/lib/postgresql/data": "rw,size=1024m" });
    }
    if (sockets !== null) postgres.withBindMounts([{ source: sockets, target: SOCKETS_IN_CONTAINER }]);
    const starting = postgres.start();
    migrator = loadMigrator();
    // It is awaited after the cluster: a failure until then has its listener.
    migrator.catch(() => undefined);
    container = await starting;
    // Docker's events carry the same id and session label: a cluster that
    // disappears mid-run can be traced from the job log to what ended it.
    console.log(
      `[global-setup] test Postgres ${container.getId().slice(0, 12)}, Testcontainers session ${container.getLabels()["org.testcontainers.session-id"] ?? "unknown"}`,
    );
  } catch (error) {
    // Not fatal: helpers/prerequisites.ts turns a missing cluster into the same
    // skip-or-throw it always did. Logged so a real Docker fault is visible
    // instead of surfacing later as "no test Postgres was provided".
    console.warn(
      `[global-setup] no test Postgres: ${error instanceof Error ? error.message : String(error)}`,
    );
    provide(TEST_DB_ADMIN_URL_KEY, null);
    return cleanUp;
  }

  provide("testDbContainerId", container.getId());
  // Nobody at the socket: this Docker runs its containers on another machine.
  const address = sockets !== null && await answersAt(path.join(sockets, ".s.PGSQL.5432"))
    ? encodeURIComponent(sockets)
    : `${container.getHost()}:${container.getMappedPort(5432)}`;
  const base = `postgres://postgres:postgres@${address}`;
  const adminUrl = `${base}/postgres`;
  const [{ createPool, createDb }, { runMigrations }, { ensureObservationPartitions }, { ensureDomainEventPartitions }] = await migrator;
  const adminPool = createPool(adminUrl);

  try {
    await waitForDatabaseReady(adminPool);
    await adminPool.query(`create database "${TEMPLATE_DATABASE}" template template0`);

    const templatePool = createPool(`${base}/${TEMPLATE_DATABASE}`);
    // A single session, not the pool: withMigrationLock holds a session-scoped
    // advisory lock, so a pool that spread the lock and the unlock across two
    // connections would never release it.
    try {
      const templateClient = await templatePool.connect();
      try {
        await runMigrations({
          db: templateClient,
          migrationsDir: path.resolve("packages/db/migrations"),
        });
      } finally {
        templateClient.release();
      }
      // The scheduler adds the current and upcoming months after the last month
      // shipped in the migrations. No scheduler runs in a clone of this database.
      const db = createDb(templatePool);
      const now = new Date();
      await ensureObservationPartitions(db, { now });
      await ensureDomainEventPartitions(db, { now });
    } finally {
      await templatePool.end();
    }

    // The production `read_only` role, created once for the whole run: two
    // test files may share this cluster at the same time, and a suite that
    // created, re-passworded or dropped a cluster-wide role would pull it out
    // from under the other. Created AFTER the template is migrated, so clones
    // start with no grants to it, exactly as before.
    await adminPool.query(`create role read_only login password '${READ_ONLY_ROLE_PASSWORD}'`);
  } catch (error) {
    await adminPool.end().catch(() => undefined);
    await cleanUp();
    throw error;
  }

  await adminPool.end();
  provide(TEST_DB_ADMIN_URL_KEY, adminUrl);

  return cleanUp;
}
