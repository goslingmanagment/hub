import type { Pool } from "pg";
import { assertUniqueMigrationPrefixes, resolveMigrationFiles } from "./migrations-dir.ts";

function driftError(detail: string) {
  return new Error(
    "Database schema for this runtime is behind or inconsistent. " +
      "Run `pnpm db:migrate` against the same DATABASE_URL used by this process. " +
      `Detail: ${detail}`,
  );
}

export async function assertRuntimeSchemaReady(
  pool: Pick<Pool, "query">,
  input?: {
    migrationsDir?: string;
  },
) {
  const { files: migrationFiles, migrationsDir } = await resolveMigrationFiles({
    ...(input?.migrationsDir === undefined ? {} : { migrationsDir: input?.migrationsDir }),
  });
  assertUniqueMigrationPrefixes(migrationFiles);
  const latestMigration = migrationFiles.at(-1);

  if (!latestMigration) {
    throw new Error(`No SQL migrations were found in ${migrationsDir}`);
  }

  const migrationTable = await pool.query<{ name: string | null }>(
    "select to_regclass('public.schema_migrations') as name",
  );

  if (migrationTable.rows[0]?.name !== "schema_migrations") {
    throw driftError("schema_migrations table is missing");
  }

  const appliedMigration = await pool.query<{ id: string }>(
    "select id from schema_migrations where id = $1 limit 1",
    [latestMigration],
  );

  if (!appliedMigration.rows[0]?.id) {
    throw driftError(`missing latest migration ${latestMigration}`);
  }
}
