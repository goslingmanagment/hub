import { shiftReviewSummary } from "@agency_hub_core/contracts";
import type { Command } from "commander";

import { createDb, createPool, readWbRows } from "@agency_hub_core/db";
import { moscowDayOfMs, parseWorkKey, type WbWorkDoc } from "@agency_hub_core/shared";

import { readOnlyConnectionString } from "./sale-rule-cli.ts";
import { readScreensRule, ruledWork } from "./sale-rule-screens.ts";
import { giveReview, makeReview } from "./shift-review-ready.ts";
import { computeShiftReview } from "./shift-review.ts";

const DAY_MS = 86_400_000;

/**
 * `shift-reviews:check`: each closed shift's review made ready in memory, given, and compared with the one computed right
 * after it, for the owner and for a team's reader of all its pages. Reads only, and needs no table. A difference is named
 * by its place, never by what stands there.
 */
export function registerShiftReviewsCommands(program: Command): void {
  program
    .command("shift-reviews:check")
    .description("Ready shift reviews against the ones computed now (read-only)")
    .option("--days <n>", "the window, days back from now", "7")
    .option("--limit <n>", "the newest shifts of it at most", "100")
    .action(async (options) => {
      const url = process.env.DATABASE_URL;
      if (url === undefined || url === "") throw new Error("DATABASE_URL is not set");
      const [days, limit] = [Number(options.days), Number(options.limit)];
      if (!Number.isInteger(days) || days < 1 || days > 60) throw new Error("--days: 1 to 60");
      if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit: a whole number from 1");
      console.log(JSON.stringify(await checkShiftReviewsReadOnly(url, { days, limit }), null, 2));
    });
}

/** The first place two answers differ in; null — nowhere. Pure. */
export function placeOfDifference(left: unknown, right: unknown, path = ""): string | null {
  if (Object.is(left, right)) return null;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) return path;
  if (Array.isArray(left) && Array.isArray(right) && left.length !== right.length) return `${path}.length`;
  const [a, b] = [left as Record<string, unknown>, right as Record<string, unknown>];
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const place = placeOfDifference(a[key], b[key], `${path}.${key}`);
    if (place !== null) return place;
  }
  return null;
}

const timesOf = (all: readonly number[]) => {
  const sorted = [...all].sort((a, b) => a - b);
  const at = (part: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))] ?? 0);
  return { p50: at(0.5), p95: at(0.95), max: at(1) };
};

async function checkShiftReviewsReadOnly(url: string, input: { days: number; limit: number }) {
  const pool = createPool(readOnlyConnectionString(url), { applicationName: "hub-shift-reviews-check" });
  try {
    const check = await pool.query<{ default_transaction_read_only: string }>("show default_transaction_read_only");
    if (check.rows[0]?.default_transaction_read_only !== "on") throw new Error("the session is not read-only: refusing to run");
    const db = createDb(pool);
    const app = { db };
    const rule = await readScreensRule(db);
    const days = { from: moscowDayOfMs(Date.now() - input.days * DAY_MS), to: moscowDayOfMs(Date.now()) };
    const shifts = (await readWbRows(db, [{ kind: "work", days }])).flatMap((row) => {
      const doc = row.doc as WbWorkDoc;
      if (doc.kind !== "shift" || doc.endedAt === null || !ruledWork(rule, { kind: "shift", startedAt: Date.parse(doc.startedAt), endedAt: Date.parse(doc.endedAt) })) return [];
      return [{ userId: parseWorkKey(row.key).userId, startedAt: new Date(doc.startedAt), endedAt: new Date(doc.endedAt), pages: doc.pages }];
    }).sort((left, right) => right.endedAt.getTime() - left.endedAt.getTime()).slice(0, input.limit);
    const ms = { computed: [] as number[], made: [] as number[], summary: [] as number[], whole: [] as number[] };
    const bytes: number[] = [];
    const result = { shifts: shifts.length, notMade: 0, moved: {} as Record<string, number>, compared: 0, teamHasOwn: 0, differ: [] as string[] };
    const timed = async <T>(to: number[], run: () => Promise<T>): Promise<T> => {
      const from = performance.now();
      const answer = await run();
      to.push(performance.now() - from);
      return answer;
    };
    for (const shift of shifts) {
      const name = `login ${shift.userId}, ${shift.startedAt.toISOString()}`;
      const made = await timed(ms.made, () => makeReview(app, shift));
      if (made === null) {
        result.notMade += 1;
        continue;
      }
      bytes.push(made.made.length + made.summary.length + made.chats.length + (made.team?.length ?? 0));
      if (made.team !== null) result.teamHasOwn += 1;
      const at = shift.startedAt.getTime();
      const pages = new Set(made.pageIds);
      const query = { userId: shift.userId, at: shift.startedAt.toISOString() };
      for (const reader of ["owner", pages] as const) {
        const who = reader === "owner" ? "owner" : "team";
        await timed(ms.summary, () => giveReview(db, { ...made, chats: null }, { reader, at, now: new Date() }));
        const given = await timed(ms.whole, () => giveReview(db, made, { reader, at, now: new Date() }));
        if ("moved" in given) {
          result.moved[given.moved] = (result.moved[given.moved] ?? 0) + 1;
          continue;
        }
        const { review } = await timed(ms.computed, () => computeShiftReview(app, query, reader === "owner" ? {} : { grantedPageIds: [...pages], hideNobody: true }));
        const summary = shiftReviewSummary(review);
        result.compared += 1;
        const place = placeOfDifference({ ...given.whole, serverNow: "" }, { ...review, serverNow: "" })
          ?? placeOfDifference({ ...given.summary, serverNow: "" }, { ...summary, serverNow: "" }, "summary");
        if (place !== null) result.differ.push(`${name}, ${who}: ${place}`);
      }
    }
    return { ...result, ms: Object.fromEntries(Object.entries(ms).map(([what, all]) => [what, timesOf(all)])), storedBytes: timesOf(bytes) };
  } finally {
    await pool.end();
  }
}
