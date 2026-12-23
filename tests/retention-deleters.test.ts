import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import { PROJECTION_REGISTRY } from "../apps/runtime/src/services/projections/registry.ts";

// Captured facts are never deleted. Every other table (caches, sessions, drafts, queues, projections) may be, and no
// list of those is kept here. The one relation of captured rows that is ever dropped is a partition superseded by a
// swap: what `capture:drop-parked` may reach is proved in tests/capture-drop-parked.test.ts.
const FACT_TABLES = [
  "observations", "observation_keys", "domain_events", "domain_event_keys", "transactions", "sync_raw_payloads",
  "ofapi_webhook_events", "message_archive", "dm_message_archive",
  // The bodies of `observations`: since `pointer_only` the inline payload is NULL and these are the only copy.
  "capture_payload_objects", "capture_payload_locations",
  "capture_json_hot_bodies", "capture_json_zstd_bodies", "capture_byte_hot_bodies",
];

const camel = (table: string) => table.replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase());
const DESTROYS_A_FACT = new RegExp([
  // SQL, a table alone or in a TRUNCATE list, a monthly partition included.
  String.raw`(?:delete\s+from|truncate(?:\s+table)?|drop\s+table(?:\s+if\s+exists)?)\s+(?:only\s+)?(?:[\w."\\]+\s*,\s*)*`
    + String.raw`(?:[\w"\\]+\.)?[\\"]*(?:${FACT_TABLES.join("|")})(?:_(?:\d{4}_\d{2}|pre_\d{4}|future)\w*)?(?!\w)`,
  // Drizzle.
  String.raw`\.delete\(\s*(?:\w+\.)?(?:${FACT_TABLES.map(camel).join("|")})\b`,
  // A table named at run time: nobody can tell which from the text.
  String.raw`(?:delete\s+from|truncate\s+table)\s+(?:only\s+)?[\w."\\]*\$\{[^}]*\}`,
].join("|"), "gi");

// Comment lines (`//`, `--`, a block comment's opening and `*` lines) and a trailing `//`; a URL in a string is not one.
const COMMENT = /^[ \t]*(?:--.*|\/\*.*?(?:\*\/|$)|\*(?:[ \t/].*)?$)|(?:^|[ \t])\/\/.*$/gm;

function statements(pattern: RegExp, source: string): string[] {
  return [...source.replace(COMMENT, "").matchAll(pattern)].map(([hit]) => hit.replace(/\s+/g, " ").toLowerCase());
}

const root = join(__dirname, "..");
// readdirSync and readFileSync throw: a scan that failed is never "nothing found".
const sources = ["apps", "packages", "scripts"]
  .flatMap((directory) => readdirSync(join(root, directory), { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile() && /\.(?:[cm]?[jt]s|tsx|sql|sh)$/.test(entry.name))
  .map((entry) => relative(root, join(entry.parentPath, entry.name)))
  .filter((file) => !/(?:^|\/)(?:node_modules|dist)\//.test(file))
  .map((file) => ({ file, source: readFileSync(join(root, file), "utf8") }));
const found = (pattern: RegExp, files = sources) =>
  files.flatMap(({ file, source }) => statements(pattern, source).map((statement) => `${file}: ${statement}`)).sort();

describe("captured facts are never deleted", () => {
  it("only projection rebuilds touch them", () => {
    const projections = "apps/runtime/src/services/projections";
    expect(
      found(DESTROYS_A_FACT),
      "Captured facts are never deleted. A table named at run time is allowed only in a projection's rebuild.",
    ).toEqual([
      // The tables these name are constants, checked against the registry below.
      `${projections}/fansly-catalog.ts: delete from \${sql.identifier(table)}`,
      `${projections}/fansly-engagement.ts: delete from \${sql.identifier(table)}`,
      `${projections}/fansly-payouts.ts: delete from \${sql.identifier(table)}`,
      `${projections}/fansly-stats.ts: delete from \${sql.identifier(table)}`,
      // resetMessageArchiveProjection: replayed from domain_events; no command reaches it (the live path is the shadow rebuild).
      "packages/db/src/repositories/message-archive.ts: delete from message_archive",
    ].flatMap((rebuild) => [rebuild, rebuild])); // Each deletes twice: one account's rows, or all of them.

    const rebuilt = PROJECTION_REGISTRY.filter((projection) => projection.rebuildKind === "truncate_replay");
    expect(rebuilt.flatMap((projection) => projection.tables).filter((table) => FACT_TABLES.includes(table))).toEqual([]);
  });

  it("only capture:drop-parked drops a table, and only the swap parks one for it", () => {
    const reclaim = "apps/runtime/src/services/capture-rewrite/reclaim.ts";
    const code = sources.filter(({ file }) => !file.startsWith("packages/db/migrations/"));
    expect(found(/drop\s+table/gi, code)).toEqual([`${reclaim}: drop table`]);
    expect(found(/set\s+schema/gi)).toEqual([`${reclaim}: set schema`]);
  });

  it.each([
    "delete from observations where id = 1",
    "DELETE FROM public.\"observations\" o USING doomed",
    "with gone as (delete from\n  sync_raw_payloads returning id) select 1",
    "TRUNCATE transactions",
    "truncate table page_dm, domain_events_2026_07 cascade",
    "drop table if exists capture_json_zstd_bodies_2026_08;",
    "await tx\n  .delete(schema.syncRawPayloads)",
    "sql`delete from ${sql.identifier(table)}`",
    "fetch(\"https://hub\"); sql`delete from message_archive`",
  ])("the scan sees %j", (source) => {
    expect(statements(DESTROYS_A_FACT, source)).toHaveLength(1);
  });

  it.each([
    "delete from shift_handin_drafts where id = 1",
    "delete from message_archive_shadow",
    "drop table if exists domain_events_smoke_checkpoint;",
    "transactions.delete(id); seen.delete(transactionId);",
    "// delete from observations",
    "run(); // never delete from observations",
    "/**\n * A single `delete from observations` holds its locks.\n */",
    "-- truncate transactions",
  ])("the scan passes %j", (source) => {
    expect(statements(DESTROYS_A_FACT, source)).toEqual([]);
  });
});
