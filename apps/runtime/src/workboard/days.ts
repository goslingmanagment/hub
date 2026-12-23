import {
  listWbDayMarks, markWbDays, readWbKinds, readWbMarks, recordWbAudit, rememberWbFormula,
  type Database, type WbMark,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { SENT_TEXTS_TODAY_MS } from "../services/automated-texts.ts";
import { DAY_INPUTS, saleDays, type DayWait } from "./day-inputs.ts";
import { detailOf, inSavepoint, isRowsFault, whatOf } from "./faults.ts";
import type { WbRead } from "./read.ts";
import { wbRuleHash } from "./rule-hashes.ts";

/**
 * Stage 1 of the lane `work`: the days whose sales are to be computed again. `sale_homes` stays a table of its own with
 * its one writer, `refreshSaleHomesForDay` (services/sale-homes.ts); what is here only says which day and when.
 *
 * Inside the lane's step the marks of the tables a day is made of become marks of days (`WB_DAY_MARK`), in the same
 * transaction that deletes them: nothing asked for is lost, and the lane waits for no day. The days are computed by a
 * loop of their own (day-loop.ts), each in the refresh's own transaction under its own locks.
 *
 * IN SHADOW. The writers still queue days by hand (`sale_home_refresh_due`) and the worker's passes still compute them.
 * `wb_audit` hears of every day they knew of and the marks did not (`missed_mark`): a week without one, and the hand-made
 * queue can go.
 */

/** As `wb_kinds` and `wb_audit` know the days. */
export const WB_DAY_KIND = "day";
const SCHEMA = 1;

/** When a day asked for is computed: once, somewhere between. The first bound leaves out a mark that is being taken now. */
const WAITS: Record<Exclude<DayWait, "now">, { from: number; until: number }> = {
  soon: { from: 5_000, until: 60_000 },
  texts: { from: SENT_TEXTS_TODAY_MS + 5_000, until: SENT_TEXTS_TODAY_MS + 60_000 },
};
/** A table whose days cannot be told asks for all of them, this often at most. */
const LOST = { from: 5_000, until: 10 * 60_000 };

/** A day queued by hand is missed when no mark named it this long before, nor this long after the lane heard of it. */
const NAMED_WITHIN_MS = 30_000;
/** More marks than this, and nobody can say in passing which days they name. */
const PASSING_MARKS = 2_000;

const inputOf = new Map(DAY_INPUTS.map((input) => [input.table, input]));

function grouped(marks: readonly WbMark[]): Map<string, WbMark[]> {
  const tables = new Map<string, WbMark[]>();
  for (const mark of marks) if (inputOf.has(mark.src)) tables.set(mark.src, [...(tables.get(mark.src) ?? []), mark]);
  return tables;
}

/** The days the marks of one table lead to, those a sale can be of. */
async function daysOfTable(db: WbRead, table: string, marks: readonly WbMark[], now: Date): Promise<Record<DayWait, Set<string>>> {
  const all = saleDays(null, null, now);
  if (marks.some((mark) => mark.op === "T")) return { now: new Set(all), soon: new Set(), texts: new Set() };
  const real = new Set(all);
  const asked = await inputOf.get(table)!.daysOf(marks, db, now);
  const of = (wait: DayWait) => new Set((asked[wait] ?? []).filter((day) => real.has(day)));
  return { now: of("now"), soon: of("soon"), texts: of("texts") };
}

export interface SaleDaysOptions {
  logger: Pick<AppContext["logger"], "info" | "error">;
  /** What a day is computed by (scripts/wb-rule-hashes.mjs). */
  ruleHash: string;
}

/** The days' part of a step of the lane. The lane is its only caller, so what it remembers is of one process. */
export class SaleDays {
  /** The tables its marks come from: none of them waits for others to gather, the day does. */
  readonly tables: readonly string[] = DAY_INPUTS.map((input) => input.table);
  private readonly failing = new Map<string, string>();
  /** When each day was last named by a mark, a minute of activity aside: it names today whatever happens. */
  private readonly named = new Map<string, number>();
  /** Days queued by hand that no mark has named yet: when they were, and since when the lane knows. */
  private readonly queued = new Map<string, { at: number; seen: number }>();

  constructor(private readonly options: SaleDaysOptions) {}

  /** Another formula, or the first start: every day is computed anew, a day at a time beside what happens now. */
  async prepare(db: WbRead, now: Date): Promise<void> {
    const known = (await readWbKinds(db)).get(WB_DAY_KIND);
    if (known !== undefined && known.ruleHash === this.options.ruleHash && known.schema === SCHEMA) return;
    this.options.logger.info({ days: await this.askAll(db, now) }, "Every day's sales are computed anew");
  }

  async askAll(db: WbRead, now: Date): Promise<number> {
    await rememberWbFormula(db, { kind: WB_DAY_KIND, lane: "work", schema: SCHEMA, ruleHash: this.options.ruleHash });
    const days = saleDays(null, null, now);
    await markWbDays(db, days.map((day) => ({ day, at: now })));
    this.name(days, now.getTime());
    return days.length;
  }

  /** The marks of a step → marks of days. True — some day is to be computed at once. */
  async take(db: WbRead, marks: readonly WbMark[], now: Date): Promise<boolean> {
    const at = now.getTime();
    const atOnce = new Set<string>();
    const later: { day: string; from: number; until: number }[] = [];
    for (const [table, own] of grouped(marks)) {
      try {
        const days = await inSavepoint(db, (inner) => daysOfTable(inner, table, own, now));
        this.failing.delete(table);
        for (const day of days.now) atOnce.add(day);
        for (const wait of ["soon", "texts"] as const) for (const day of days[wait]) later.push({ day, ...WAITS[wait] });
        if (table !== "chatter_activity_minutes") {
          const latest = Math.max(...own.map((mark) => mark.markedAt.getTime()));
          this.name([...days.now, ...days.soon, ...days.texts], latest);
        }
      } catch (error) {
        if (!isRowsFault(error)) throw error;
        const all = saleDays(null, null, now);
        for (const day of all) later.push({ day, ...LOST });
        this.name(all, at);
        await this.journal(db, table, error);
      }
    }
    // Whatever waits past the bound will see this change too: one mark is enough.
    const waiting = later.length === 0 ? [] : (await listWbDayMarks(db)).flatMap((mark) => (mark.alarm ? [] : [{ day: mark.day, at: mark.at.getTime() }]));
    const asked = [...atOnce].map((day) => ({ day, at: now }));
    for (const { day, from, until } of later) {
      if (waiting.some((mark) => mark.day === day && mark.at >= at + from && mark.at <= at + until)) continue;
      waiting.push({ day, at: at + until });
      asked.push({ day, at: new Date(at + until) });
    }
    await markWbDays(db, asked);
    await this.compareQueue(db, marks, at);
    return atOnce.size > 0;
  }

  private name(days: readonly string[], at: number): void {
    for (const day of days) this.named.set(day, Math.max(at, this.named.get(day) ?? 0));
  }

  /** The days queued by hand against the days the marks named. The marks of one write may come in two steps. */
  private async compareQueue(db: WbRead, marks: readonly WbMark[], now: number): Promise<void> {
    for (const mark of marks) {
      if (mark.src === "sale_home_refresh_due" && (mark.op === "I" || mark.op === "U") && mark.ref !== null) this.queued.set(mark.ref, { at: mark.markedAt.getTime(), seen: now });
    }
    for (const [day, { at, seen }] of this.queued) {
      if ((this.named.get(day) ?? -Infinity) >= at - NAMED_WITHIN_MS) this.queued.delete(day);
      else if (now - seen >= NAMED_WITHIN_MS) {
        this.queued.delete(day);
        await recordWbAudit(db, [{ kind: WB_DAY_KIND, key: day, what: "missed_mark", detail: "queued by hand, named by no mark" }]);
      }
    }
  }

  /** Once for each table and reason. */
  private async journal(db: WbRead, table: string, error: unknown): Promise<void> {
    const detail = `${table}: ${detailOf(error)}`;
    if (this.failing.get(table) === detail) return;
    this.failing.set(table, detail);
    await recordWbAudit(db, [{ kind: WB_DAY_KIND, what: whatOf(error, "failed"), detail }]);
    this.options.logger.error({ err: error, table }, "The days a mark leads to could not be told; all of them are computed");
  }
}

/**
 * The days whose sales are not computed since something of them changed, each with the moment it will be computed by: what
 * the rows made of a day's sums read to say «обновляется». Past the moment — it is being computed, or stands in line; a
 * minute ahead — something around it changed that may well move nothing. Null — too many marks to tell.
 */
export async function saleDaysToCompute(db: WbRead, now: Date): Promise<ReadonlyMap<string, Date> | null> {
  const days = new Map<string, Date>();
  const add = (day: string, at: Date) => {
    const known = days.get(day);
    if (known === undefined || at < known) days.set(day, at);
  };
  // The marks of the data first: a step of the lane between the two reads turns them into the marks read second.
  const marks = await readWbMarks(db, "work", PASSING_MARKS + 1);
  if (marks.length > PASSING_MARKS) return null;
  for (const [table, own] of grouped(marks)) {
    const asked = await daysOfTable(db, table, own, now);
    for (const day of asked.now) add(day, now);
    for (const wait of ["soon", "texts"] as const) for (const day of asked[wait]) add(day, new Date(now.getTime() + WAITS[wait].until));
  }
  for (const mark of await listWbDayMarks(db)) if (!mark.alarm || mark.at <= now) add(mark.day, mark.at);
  return days;
}

/**
 * A pass of the worker wrote other homes for a day: did a mark ask for it? Called in the refresh's transaction, after its
 * homes and before its pots, the day's lock held: the mark of whatever the refresh has just read is either here or was
 * answered by a refresh before this one. Nobody can tell while the marks are thrown away or the days are of another
 * build. A failure here is the shadow's alone: the refresh goes on.
 */
export async function noteUnaskedDay(
  db: Database,
  logger: Pick<AppContext["logger"], "warn">,
  input: { day: string; pass: string; written: number; retracted: number; now: Date },
): Promise<void> {
  try {
    // The application's own connection, not the projector's: the same reads, with nothing refused.
    await inSavepoint(db as WbRead, async (inner) => {
      if ((await readWbKinds(inner)).get(WB_DAY_KIND)?.ruleHash !== wbRuleHash(WB_DAY_KIND)) return;
      const asked = await saleDaysToCompute(inner, input.now);
      if (asked === null || asked.has(input.day)) return;
      await recordWbAudit(inner, [{
        kind: WB_DAY_KIND, key: input.day, what: "missed_mark", detail: `the ${input.pass} pass: ${input.written} written, ${input.retracted} retracted`,
      }]);
    });
  } catch (error) {
    if (!isRowsFault(error)) throw error;
    logger.warn({ err: error, day: input.day }, "Whether a mark asked for the day could not be told");
  }
}
