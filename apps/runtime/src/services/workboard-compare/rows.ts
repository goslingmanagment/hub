import { setTimeout as sleep } from "node:timers/promises";

import { InvalidArgumentError, type Command } from "commander";
import { sql } from "drizzle-orm";

import { listPeopleCatalogUsers, type Database } from "@agency_hub_core/db";
import { moscowDayOfMs, WB_KIND_LANES, type WbKindName } from "@agency_hub_core/shared";

import { createAppContext, type AppContext } from "../../bootstrap.ts";
import { buildFromRows, inWbSnapshot } from "../../workboard/rows-read.ts";
import { wbViewerOf } from "../../workboard/viewer.ts";
import { principalOfLogin, type HumanAuthPrincipal } from "../auth.ts";
import { errorCode } from "./error-code.ts";
import { differingPaths } from "./paths.ts";
import type { AnyRowsCheck, RowsAsk } from "./rows/check.ts";
import { ROWS_CHECKS } from "./rows/index.ts";

/**
 * `workboard:compare-rows`: every old read of Workboard against the same answer made of its rows, for one reader. Both sides
 * see one snapshot of the database and one moment, the snapshot's own, so what differs is the rule and not the time. A question
 * asked while the projector still has marks to take is asked again in a moment. Paths and counts are printed, never a name or a sum.
 */

export interface RowsReport {
  operation: string;
  asked: number;
  /** Path → in how many places. */
  differs: Map<string, number>;
  known: Map<string, number>;
  /** Questions the rows do not answer: a day before the first, a kind not computed yet, marks still to be taken, what is left to the old address. */
  unanswered: number;
  errors: string[];
}

const BUSY_TRIES = 10;
const BUSY_WAIT_MS = 300;

/** What the kinds of the answer were computed from has changed since, and the projector is still on it. */
async function behind(tx: Database, kinds: Iterable<WbKindName>, now: Date): Promise<boolean> {
  const lanes = [...new Set([...kinds].map((kind) => WB_KIND_LANES[kind]))];
  const result = await tx.execute<{ behind: boolean }>(sql`
    select exists (select 1 from wb_dirty where lane = any(${sql.param(lanes)}::text[]) and marked_at <= ${now.toISOString()}::timestamptz)
        or exists (select 1 from wb_rows where lane = any(${sql.param(lanes)}::text[]) and due_at <= ${now.toISOString()}::timestamptz and not deleted) as behind`);
  return result.rows[0]?.behind === true;
}

/** `read` with the process's clock standing at `now`: the command does nothing else beside it. */
async function atOneMoment<T>(now: number, read: () => Promise<T>): Promise<T> {
  const clock = Date.now;
  Date.now = () => now;
  try {
    return await read();
  } finally {
    Date.now = clock;
  }
}

const onTheWire = (answer: unknown): unknown => (answer === undefined ? null : JSON.parse(JSON.stringify(answer)));

/** A moment that knows of all the snapshot has: the snapshot is the first statement's, and this is it. */
async function momentOf(tx: Database): Promise<Date> {
  await tx.execute(sql`select 1`);
  return new Date();
}

/** One question to both sides. Null — the rows do not answer it. */
export async function compareQuestion(ask: RowsAsk, check: AnyRowsCheck, asked: unknown): Promise<Map<string, number> | null> {
  for (let attempt = 0; attempt < BUSY_TRIES; attempt += 1) {
    const paths = await inWbSnapshot(ask.app.db, async (tx) => {
      const now = ask.live === true ? await momentOf(tx) : ask.now;
      const query = check.at?.(asked, now) ?? asked;
      const straight = await buildFromRows(tx, check.builder, query, ask.viewer, now);
      if (straight === null) return null;
      if (await behind(tx, straight.kinds, now)) return "behind" as const;
      if (straight.value === null && check.nullLeavesIt === true) return null;
      const app: AppContext = { ...ask.app, db: tx, analyticsDb: tx };
      const old = onTheWire(await atOneMoment(now.getTime(), () => check.old(app, ask.principal, query, now)));
      const found = differingPaths(old, onTheWire(straight.value));
      const turned = await buildFromRows(tx, check.builder, query, ask.viewer, now, (rows) => rows.reverse());
      for (const [path, count] of differingPaths(onTheWire(straight.value), onTheWire(turned?.value))) found.set(`(order) ${path}`, count);
      return found;
    });
    if (paths !== "behind") return paths;
    await sleep(BUSY_WAIT_MS);
  }
  return null;
}

export async function runRowsChecks(ask: RowsAsk, checks: readonly AnyRowsCheck[] = ROWS_CHECKS): Promise<RowsReport[]> {
  const reports: RowsReport[] = [];
  for (const check of checks) {
    const report: RowsReport = { operation: check.builder.operation, asked: 0, differs: new Map(), known: new Map(), unanswered: 0, errors: [] };
    reports.push(report);
    try {
      for (const query of await check.questions(ask)) {
        report.asked += 1;
        try {
          const paths = await compareQuestion(ask, check, query);
          if (paths === null) report.unanswered += 1;
          for (const [path, count] of paths ?? []) {
            const into = check.known?.[path] === undefined ? report.differs : report.known;
            into.set(path, (into.get(path) ?? 0) + count);
          }
        } catch (error) {
          report.errors.push(errorCode(error));
        }
      }
    } catch (error) {
      report.errors.push(`the questions: ${errorCode(error)}`);
    }
  }
  return reports;
}

export const rowsPassed = (report: RowsReport) => report.differs.size === 0 && report.errors.length === 0;

export function formatRowsReports(reports: readonly RowsReport[], checks: readonly AnyRowsCheck[] = ROWS_CHECKS): string {
  const why = new Map(checks.map((check) => [check.builder.operation, check.known ?? {}]));
  const lines = reports.flatMap((report) => [
    `${rowsPassed(report) ? "PASS" : "FAIL"} ${report.operation}: ${report.asked} questions${report.unanswered > 0 ? `, ${report.unanswered} not answered by the rows` : ""}`,
    ...[...report.differs].sort((left, right) => right[1] - left[1]).slice(0, 20).map(([path, count]) => `     ${path} × ${count}`),
    ...[...report.known].map(([path, count]) => `     meant: ${path} × ${count} (${why.get(report.operation)?.[path]})`),
    ...(report.errors.length === 0 ? [] : [`     failed (${report.errors.length}): ${[...new Set(report.errors)].slice(0, 5).join("; ")}`]),
  ]);
  return [...lines, reports.every(rowsPassed) ? "PASS: no difference" : "FAIL"].join("\n");
}

const ROLES = { owner: ["owner"], lead: ["team_lead"], chatter: ["chatter"] } as const;
export type RowsReader = keyof typeof ROLES;

/** A living login of the role that sees the most pages. */
export async function readerOfRole(app: AppContext, reader: RowsReader): Promise<HumanAuthPrincipal | null> {
  const users = (await listPeopleCatalogUsers(app.db))
    .filter((user) => (ROLES[reader] as readonly string[]).includes(user.role) && !user.disabledAt && !user.deletedAt)
    .sort((left, right) => right.pageLabels.length - left.pageLabels.length || left.id - right.id);
  for (const user of users) {
    const principal = await principalOfLogin(app, user.id);
    if (principal !== null) return principal;
  }
  return null;
}

/** The login as its own cookie session would be: some screens ask for one. */
export async function rowsAskOf(app: AppContext, login: HumanAuthPrincipal, input: { days: number; now: Date }): Promise<RowsAsk> {
  const principal = { ...login, authSessionId: login.authSessionId ?? 0 };
  const days = Array.from({ length: input.days }, (_, back) => moscowDayOfMs(input.now.getTime() - back * 86_400_000));
  return { app, principal, viewer: await wbViewerOf(app, principal), days, now: input.now };
}

export function registerRowsCompareCommand(program: Command): void {
  program
    .command("workboard:compare-rows")
    .description("Every read of Workboard made of its rows against the old read, for one reader (read-only; exit 1 on any difference)")
    .option("--days <n>", "how many Moscow days back, 1 to 62", (value: string) => {
      const days = Number(value);
      if (!Number.isInteger(days) || days < 1 || days > 62) throw new InvalidArgumentError("1 to 62 days");
      return days;
    }, 7)
    .option("--viewer <role>", `${Object.keys(ROLES).join(" | ")}: a living login of the role`, (value: string) => {
      if (!(value in ROLES)) throw new InvalidArgumentError(Object.keys(ROLES).join(" | "));
      return value as RowsReader;
    }, "owner" as RowsReader)
    .option("--operation <names...>", "only these reads")
    .action(async (options: { days: number; viewer: RowsReader; operation?: string[] }) => {
      const app = await createAppContext();
      try {
        const principal = await readerOfRole(app, options.viewer);
        if (principal === null) throw new Error(`No living login of the role ${options.viewer}`);
        const checks = ROWS_CHECKS.filter((check) => options.operation?.includes(check.builder.operation) ?? true);
        const reports = await runRowsChecks({ ...await rowsAskOf(app, principal, { days: options.days, now: new Date() }), live: true }, checks);
        console.log(formatRowsReports(reports, checks));
        if (!reports.every(rowsPassed)) process.exitCode = 1;
      } finally {
        await app.close();
      }
    });
}
