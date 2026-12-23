import { isDeepStrictEqual } from "node:util";

import { InvalidArgumentError, type Command } from "commander";
import { sql } from "drizzle-orm";

import { CHATTER_SHIFT_END_IDLE_MINUTES, MASS_SEND_MIN_CHATS } from "@agency_hub_core/contracts";
import {
  createDb,
  createPool,
  listDirectSends,
  listEmptyHours,
  listLivePageIds,
  listPageAuthorshipDays,
  listPulsePages,
  listReplyDelayCounts,
  listTestPageIds,
  pulseOtherPagesSql,
  pulsePeerMaskSql,
  REPLY_DELAY_LOOKBACK_DAYS,
  type Database,
} from "@agency_hub_core/db";
import { loadConfig, moscowDayOfMs } from "@agency_hub_core/shared";

import { readAutomatedSentTexts } from "../automated-texts.ts";
import { peerWeekBounds, pulseSunday } from "../fan-pulse-calibration.ts";
import { saleGaps } from "../send-coverage.ts";
import { DELAY_BOUNDS } from "../team-sales.ts";
import { compareDayHomes } from "./homes.ts";
import { comparePulseViewers, pulseViewersOf } from "./pulse.ts";
import { compareShiftWork, shiftWindows } from "./shifts.ts";
import {
  legacyDirectSends,
  legacyEmptyHours,
  legacyPageAuthorshipDays,
  legacyPeerMask,
  legacyPeerTimesSql,
  legacyReplyDelayCounts,
  legacySaleGaps,
} from "./legacy.ts";

/**
 * `workboard:compare --days N`, temporary: the reads rewritten for speed against their old selves (legacy.ts) on this
 * database, read-only. Each Moscow day is a window of its own, the old and the new read of it in one snapshot (a
 * repeatable read, read only transaction, statements capped at 5 s). A window either read takes longer over is compared
 * in halves, down to an hour. `shifts` is the team's work itself, live against the shift book (shifts.ts): the days whole,
 * and a week from each of them. `homes` is a closed day's homes stored against computed now (homes.ts), `pulse` «Пульс» in
 * parts and counted against its whole list, for two viewers of other pages through one memory (pulse.ts). A difference, or a window that could not be read, is a failure: the exit code is 1.
 * Counts and times only: no message, fan or sum is printed.
 */

const DAY_MS = 86_400_000;
const STATEMENT_TIMEOUT_MS = 5_000;
/** The live side of `shifts` reads a month of everyone's minutes at once: no halves, a piece of work has no half. */
const SHIFTS_STATEMENT_TIMEOUT_MS = 30_000;
/** Nor has a day's homes or a page of «Пульс». */
const WHOLE_STATEMENT_TIMEOUT_MS = 30_000;

export interface CompareResult { rows: number; onlyOld: number; onlyNew: number; oldMs: number; newMs: number }
export interface CheckReport extends CompareResult {
  name: string;
  windows: number;
  errors: string[];
  /** The first difference said short, where the check says one. */
  difference?: string | undefined;
}

const canonical = (row: unknown) => JSON.stringify(row, (_key, value: unknown) => (typeof value === "bigint" ? `${value}n` : value));

/** The rows of one answer missing from the other, each as many times as it is (EXCEPT ALL both ways). Pure. */
export function exceptAll(before: readonly unknown[], after: readonly unknown[]): { onlyOld: number; onlyNew: number } {
  const counts = new Map<string, number>();
  for (const row of before) counts.set(canonical(row), (counts.get(canonical(row)) ?? 0) + 1);
  let onlyNew = 0;
  for (const row of after) {
    const left = counts.get(canonical(row)) ?? 0;
    if (left === 0) onlyNew += 1;
    else counts.set(canonical(row), left - 1);
  }
  return { onlyOld: [...counts.values()].reduce((sum, left) => sum + left, 0), onlyNew };
}

async function timed<T>(read: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const started = performance.now();
  const value = await read();
  return { value, ms: performance.now() - started };
}

async function both(before: () => Promise<readonly unknown[]>, after: () => Promise<readonly unknown[]>): Promise<CompareResult> {
  const old = await timed(before);
  const fresh = await timed(after);
  return { rows: old.value.length, ...exceptAll(old.value, fresh.value), oldMs: old.ms, newMs: fresh.ms };
}

type Window = { from: Date; to: Date };
type WindowCheck = { name: string; run(db: Database, window: Window): Promise<CompareResult> };

const WINDOW_CHECKS: readonly WindowCheck[] = [
  {
    name: "listDirectSends",
    async run(db, window) {
      const pages = await listLivePageIds(db);
      const input = { ...window, pages, burstMinFans: MASS_SEND_MIN_CHATS, automatedTexts: await readAutomatedSentTexts(db, { ...window, pages }) };
      return both(() => legacyDirectSends(db, input), () => listDirectSends(db, input));
    },
  },
  {
    name: "listPageAuthorshipDays",
    async run(db, window) {
      const pages = await listLivePageIds(db);
      const input = { ...window, pages, burstMinFans: MASS_SEND_MIN_CHATS, automatedTexts: await readAutomatedSentTexts(db, { ...window, pages }) };
      return both(() => legacyPageAuthorshipDays(db, input), () => listPageAuthorshipDays(db, input));
    },
  },
  {
    name: "listEmptyHours",
    async run(db, window) {
      const input = { ...window, pages: await listLivePageIds(db), burstMinFans: MASS_SEND_MIN_CHATS, idleEndMinutes: CHATTER_SHIFT_END_IDLE_MINUTES };
      return both(() => legacyEmptyHours(db, input), () => listEmptyHours(db, input));
    },
  },
  {
    name: "listReplyDelayCounts",
    async run(db, window) {
      const pages = await listLivePageIds(db);
      const automatedTexts = await readAutomatedSentTexts(db, {
        from: new Date(window.from.getTime() - REPLY_DELAY_LOOKBACK_DAYS * DAY_MS), to: window.to, pages,
      });
      const input = { ...window, pages, burstMinFans: MASS_SEND_MIN_CHATS, delayBounds: DELAY_BOUNDS, automatedTexts };
      return both(() => legacyReplyDelayCounts(db, input), () => listReplyDelayCounts(db, input));
    },
  },
  {
    name: "saleGaps",
    async run(db, window) {
      const sales = (await db.execute<{ ref: string; page_id: string; occurred_at: Date | string }>(sql`
        select t.id::text as ref, t.platform_account_id as page_id, t.occurred_at from transactions t
        where t.is_active and t.gross_amount_mills > 0
          and t.occurred_at >= ${window.from.toISOString()}::timestamptz and t.occurred_at < ${window.to.toISOString()}::timestamptz
        order by t.occurred_at, t.id`)).rows
        .map((row) => ({ ref: row.ref, pageId: Number(row.page_id), occurredAt: new Date(row.occurred_at).getTime() }));
      const testIds = new Set(await listTestPageIds(db));
      const old = await timed(() => legacySaleGaps(db, sales, testIds));
      const fresh = await timed(() => saleGaps(db, sales, testIds));
      // The answer whole, the order of the sales and of the people at the page included.
      const same = isDeepStrictEqual([...old.value], [...fresh.value]);
      const difference = exceptAll([...old.value], [...fresh.value]);
      if (!same && difference.onlyOld + difference.onlyNew === 0) difference.onlyNew = 1;
      return { rows: old.value.size, ...difference, oldMs: old.ms, newMs: fresh.ms };
    },
  },
];

/** The roster's fans of each page, the old times and the new mask of each read in one statement a page. */
async function comparePeerMask(db: Database, page: number, related: readonly number[], now: number): Promise<CompareResult> {
  const others = related.filter((id) => id !== page);
  const roster = sql`select s.fan_id from fan_spend_lifetime s where s.platform_account_id = ${page} order by s.gross_amount_mills desc, s.fan_id limit 1000`;
  const old = await timed(() => db.execute<{ member: string; times: number[] }>(sql`
    with ${pulseOtherPagesSql(page, others)} select c.fan_id::text as member, ${legacyPeerTimesSql(sql`c.fan_id`)} as times from (${roster}) c`));
  const fresh = await timed(() => db.execute<{ member: string; mask: number }>(sql`
    with ${pulseOtherPagesSql(page, others)} select c.fan_id::text as member, ${pulsePeerMaskSql(sql`c.fan_id`, peerWeekBounds(now))} as mask from (${roster}) c`));
  return {
    rows: old.value.rows.length,
    ...exceptAll(
      old.value.rows.map(({ member, times }) => ({ member, mask: legacyPeerMask(times, pulseSunday(now)) })),
      fresh.value.rows.map(({ member, mask }) => ({ member, mask })),
    ),
    oldMs: old.ms, newMs: fresh.ms,
  };
}

/** The last `days` Moscow days, the newest first and cut at `now`. Pure. */
export function moscowWindows(days: number, now: Date): Window[] {
  const today = Date.parse(`${moscowDayOfMs(now.getTime())}T00:00:00+03:00`);
  return Array.from({ length: days }, (_, back) => {
    const from = today - back * DAY_MS;
    return { from: new Date(from), to: new Date(Math.min(from + DAY_MS, now.getTime())) };
  }).filter((window) => window.from < window.to);
}

const STATEMENT_TIMEOUT = "57014";
const SHORTEST_SPLIT_MS = 2 * 3_600_000;

/** The cause a driver's error carries under drizzle's «Failed query» (whose text holds the query's parameters). */
function errorCode(error: unknown): string {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  const code = (cause as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : cause instanceof Error ? cause.name : "error";
}

const added = (one: CompareResult, two: CompareResult): CompareResult => ({
  rows: one.rows + two.rows, onlyOld: one.onlyOld + two.onlyOld, onlyNew: one.onlyNew + two.onlyNew,
  oldMs: one.oldMs + two.oldMs, newMs: one.newMs + two.newMs,
});

/** What signs the cursors of «Пульс»' parts: this process's own, nobody else reads them. */
export type CompareConfig = Parameters<typeof comparePulseViewers>[1]["config"];

export async function runWorkboardCompare(db: Database, input: { days: number; now: Date; config: CompareConfig }): Promise<CheckReport[]> {
  const reports: CheckReport[] = [];
  const inSnapshot = <T extends CompareResult>(read: (tx: Database) => Promise<T>, timeoutMs = STATEMENT_TIMEOUT_MS): Promise<T> => db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('statement_timeout', ${String(timeoutMs)}, true)`);
    return read(tx);
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
  const inWindow = async (one: WindowCheck, window: Window): Promise<CompareResult> => {
    try {
      return await inSnapshot((tx) => one.run(tx, window));
    } catch (error) {
      const length = window.to.getTime() - window.from.getTime();
      if (errorCode(error) !== STATEMENT_TIMEOUT || length < SHORTEST_SPLIT_MS) throw error;
      const middle = new Date(window.from.getTime() + Math.floor(length / 2));
      return added(await inWindow(one, { from: window.from, to: middle }), await inWindow(one, { from: middle, to: window.to }));
    }
  };
  const check = async (name: string, reads: ReadonlyArray<{ label: string; read: () => Promise<CompareResult & { difference?: string | undefined }> }>) => {
    const report: CheckReport = { name, windows: reads.length, rows: 0, onlyOld: 0, onlyNew: 0, oldMs: 0, newMs: 0, errors: [] };
    for (const { label, read } of reads) {
      try {
        const one = await read();
        Object.assign(report, added(report, one));
        if (one.difference !== undefined) report.difference ??= `${label}: ${one.difference}`;
      } catch (error) {
        report.errors.push(`${label}: ${errorCode(error)}`);
      }
    }
    reports.push(report);
  };

  const windows = moscowWindows(input.days, input.now);
  for (const one of WINDOW_CHECKS) {
    await check(one.name, windows.map((window) => ({ label: moscowDayOfMs(window.from.getTime()), read: () => inWindow(one, window) })));
  }
  await check("shifts", shiftWindows(input.days, input.now).map((window) => ({
    label: window.from.toISOString(), read: () => inSnapshot((tx) => compareShiftWork(tx, { ...window, now: input.now }), SHIFTS_STATEMENT_TIMEOUT_MS),
  })));
  // The closed days: a day still going on is computed now on the screens, whatever its rows say.
  await check("homes", windows.filter((window) => window.to.getTime() - window.from.getTime() === DAY_MS).map((window) => ({
    label: moscowDayOfMs(window.from.getTime()), read: () => inSnapshot((tx) => compareDayHomes(tx, { ...window, now: input.now }), WHOLE_STATEMENT_TIMEOUT_MS),
  })));
  const pages = await listPulsePages(db, undefined);
  const related = pages.map((page) => page.id);
  await check("peerMask", pages.map((page) => ({ label: page.pageLabel, read: () => inSnapshot((tx) => comparePeerMask(tx, page.id, related, input.now.getTime())) })));
  await check("pulse", pages.map((page) => ({
    label: page.pageLabel,
    read: () => inSnapshot(async (tx) => comparePulseViewers(tx, {
      page, viewers: await pulseViewersOf(tx, page.id, related), config: input.config, now: input.now.getTime(),
    }), WHOLE_STATEMENT_TIMEOUT_MS),
  })));
  return reports;
}

export const passed = (report: CheckReport) => report.onlyOld + report.onlyNew === 0 && report.errors.length === 0;

export function formatWorkboardCompare(reports: readonly CheckReport[]): string {
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  const lines = reports.flatMap((report) => [
    `${passed(report) ? "PASS" : "FAIL"} ${report.name}: ${report.windows} windows, ${report.rows} rows, only old ${report.onlyOld}, only new ${report.onlyNew}; old ${seconds(report.oldMs)}, new ${seconds(report.newMs)}`,
    ...(report.difference === undefined ? [] : [`     first difference: ${report.difference}`]),
    ...(report.errors.length === 0 ? [] : [`     not compared (${report.errors.length}): ${report.errors.slice(0, 5).join("; ")}${report.errors.length > 5 ? "; …" : ""}`]),
  ]);
  return [...lines, reports.every(passed) ? "PASS: no difference" : "FAIL"].join("\n");
}

export function registerWorkboardCompareCommand(program: Command): void {
  program
    .command("workboard:compare")
    .description("Workboard's rewritten reads against their old selves, a Moscow day at a time (read-only; exit 1 on any difference)")
    .requiredOption("--days <n>", "how many Moscow days back, 1 to 62", (value: string) => {
      const days = Number(value);
      if (!Number.isInteger(days) || days < 1 || days > 62) throw new InvalidArgumentError("1 to 62 days");
      return days;
    })
    .action(async (options: { days: number }) => {
      const config = loadConfig();
      const pool = createPool(config.databaseUrl, {
        applicationName: "hub-workboard-compare",
        readOnly: true,
        ssdPlanner: true,
        max: 1,
        timeouts: {
          connectionTimeoutMillis: 10_000, statementTimeoutMs: STATEMENT_TIMEOUT_MS, lockTimeoutMs: 2_000, idleInTransactionSessionTimeoutMs: 60_000,
        },
      });
      try {
        const reports = await runWorkboardCompare(createDb(pool), { days: options.days, now: new Date(), config });
        console.log(formatWorkboardCompare(reports));
        if (!reports.every(passed)) process.exitCode = 1;
      } finally {
        await pool.end();
      }
    });
}
