import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

// Every test file of one vitest run shares ONE Postgres cluster (tests/helpers/global-setup.ts): each acquisition clones
// its own database, but files run side by side, and a clone does not isolate what belongs to the cluster. Two rules:
//  - pg_locks and pg_stat_activity show every database, so a query on them names its own (`= current_database()`): a
//    sibling file's sessions and locks are never counted or killed;
//  - roles, database settings and server settings belong to everybody: only the statements listed below change them.

const TESTS = import.meta.dirname;
const CLUSTER_VIEW = /\bpg_(?:locks|stat_activity)\b/i;
const OWN_DATABASE = /=\s*current_database\s*\(\s*\)/i;
const CLUSTER_DDL = new RegExp([
  String.raw`\b(?:create|alter|drop)\s+(?:role|user|group)\s+(?:if\s+exists\s+)?[^\s;]+`,
  String.raw`\balter\s+(?:database|system)\b`,
  // The session's role outlives the query on a pooled connection; SET LOCAL ROLE ends with its transaction, and
  // `update users set role = …` is a column.
  String.raw`\bset\s+(?:session\s+)?role\s+(?![\s=])[^\s;]+`,
  // Role membership: a GRANT or REVOKE with no ON.
  String.raw`(?:^|;|\bthen\b|\bbegin\b|\belse\b)\s*(?:grant|revoke)\s+(?![^;]*\bon\b)[^;]*\b(?:to|from)\s+[^\s;]+`,
].join("|"), "gim");

/** Cluster-wide statements the setup needs; a new one is reviewed for files running beside it, then listed. */
const ALLOWED_DDL: Record<string, readonly string[]> = {
  // Once for the run, before any file.
  "helpers/global-setup.ts": ["create role read_only"],
  // Shared by the earnings-audit files; the block tolerates a concurrent creator.
  "helpers/earnings-audit-fixture.ts": ["create role earnings_audit_test_reader"],
};

/** What breaks the rules in one source. Literals joined by `+` are one query; comments, TypeScript's and SQL's, are not read. */
function violations(source: string, allowed: readonly string[] = []): string[] {
  const file = ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest);
  const textOf = (node: ts.Node): string | null => {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) return node.getText(file);
    if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.PlusToken) return null;
    const [left, right] = [textOf(node.left), textOf(node.right)];
    return left === null && right === null ? null : (left ?? node.left.getText(file)) + (right ?? node.right.getText(file));
  };
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const text = textOf(node);
    if (text === null) return ts.forEachChild(node, visit);
    const sql = text.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, " ");
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    if (CLUSTER_VIEW.test(sql) && !OWN_DATABASE.test(sql)) found.push(`${line}: reads ${CLUSTER_VIEW.exec(sql)![0]} of every database`);
    for (const [statement] of sql.matchAll(CLUSTER_DDL)) {
      const words = statement.replace(/^[;\s]+/, "").replace(/\s+/g, " ").toLowerCase();
      if (!allowed.includes(words)) found.push(`${line}: ${words}`);
    }
  };
  visit(file);
  return found;
}

describe("DB isolation policy", () => {
  it("holds in every test file and helper", () => {
    const files = readdirSync(TESTS, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && file !== path.basename(import.meta.filename));
    expect(files).toEqual(expect.arrayContaining(Object.keys(ALLOWED_DDL)));
    expect(
      files.flatMap((file) => violations(readFileSync(path.join(TESTS, file), "utf8"), ALLOWED_DDL[file]).map((found) => `tests/${file}:${found}`)),
      "Test files share one Postgres cluster: add `datname = current_database()` to the query; for a role, reuse read_only (tests/helpers/global-setup.ts)",
    ).toEqual([]);
  });

  it("wants a cluster-wide view scoped to this database, in the query itself", () => {
    expect(violations("q(`select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()`)")).toEqual([]);
    expect(violations('q("select mode from pg_locks " + /* x */ "where database = (select oid from pg_database where datname = current_database())")')).toEqual([]);
    expect(violations("// select * from pg_locks\nconst re = /[\"'`]/;\nq(sql`select ${column} from a, pg_locks -- = current_database()\n where granted`)"))
      .toEqual(["3: reads pg_locks of every database"]);
    expect(violations("q('select pg_terminate_backend(pid) from pg_stat_activity where datname <> current_database()')")).toHaveLength(1);
  });

  it("finds cluster-wide DDL, not columns, object grants or a transaction's own role", () => {
    expect(violations([
      "q(`do $$ begin if true then create role r; end if; end $$; alter user ${name} password 'x'`);",
      "q('DROP ROLE IF EXISTS other'); q('alter system set fsync = off'); q('set role reader'); q('grant read_only to reader');",
    ].join("\n"), ["create role r"])).toEqual([
      "1: alter user ${name}", "2: drop role if exists other", "2: alter system", "2: set role reader", "2: grant read_only to reader",
    ]);
    expect(violations("q(\"update users set role = 'owner'\"); q('set local role read_only'); q(`grant usage on schema public to read_only`); // create role x")).toEqual([]);
  });
});
