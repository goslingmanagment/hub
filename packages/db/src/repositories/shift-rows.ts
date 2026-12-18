import { sql } from "drizzle-orm";
import { moscowDayOfMs } from "@agency_hub_core/shared";

import type { Database } from "../client.ts";
import { lockSaleSettlements, unbindPendingDeliveriesOfShifts } from "./sale-claims.ts";
import { clearHandinGoneKeptVersion } from "./shift-handin-check.ts";
import { SALE_RULE_SINCE_DAY, enqueueSaleHomeRefreshDays, enqueueSaleHomeRefreshForSales } from "./sale-homes.ts";

// A chatter's shift as a row with a stable id (0379): what chatter-shifts.ts
// computes, written by the shift-rows job (apps/runtime services/shift-rows.ts
// plans what changes, this file writes it under one lock). No screen reads it
// yet. Rows are never deleted: a shift late activity unmade is `dropped`, one
// it joined to another is `merged`, and every change after the first write is
// traced in `shift_changes`.

export type ShiftRowState = "going" | "closed" | "dropped" | "merged";
export type ShiftChangeKind = "opened" | "moved" | "closed" | "reopened" | "dropped" | "restored" | "merged";

export interface ShiftRowPage {
  pageLabel: string;
  activeMinutes: number;
  messages: number;
  /** From when the shift holds the page's sales (ISO); null — it worked the page but holds none. */
  salesFrom: string | null;
}

/** A shift as computed: what a row holds. */
export interface ShiftRowFacts {
  userId: number;
  state: "going" | "closed";
  startedAt: Date;
  /** A going shift's: the last time the job looked. */
  endedAt: Date;
  workedMinutes: number;
  messages: number;
  /** YYYY-MM-DD, Moscow. */
  reportDate: string;
  pages: ShiftRowPage[];
  pauses: Array<{ from: string; to: string }>;
}

export interface ShiftRowRecord extends Omit<ShiftRowFacts, "state"> {
  id: number;
  state: ShiftRowState;
  mergedInto: number | null;
}

/** What a sync changes: rows to open, rows that changed (`change` null — a going shift's end moved, not traced), merged, dropped. */
export interface ShiftRowsPlan {
  open: ShiftRowFacts[];
  update: Array<{ id: number; change: ShiftChangeKind | null; before: ShiftRowRecord; after: ShiftRowFacts }>;
  merge: Array<{ id: number; into: number; before: ShiftRowRecord }>;
  drop: Array<{ id: number; before: ShiftRowRecord }>;
}

export interface ShiftRowsSyncResult {
  opened: number;
  updated: number;
  traced: number;
  merged: number;
  dropped: number;
}

/**
 * What a sync wrote that a delivered share may land in (runtime sale-landing.ts): every shift it opened, and every
 * living shift whose report date or working pages (`salesFrom` set) changed; `userIds` — their people, and the people of
 * the shifts it merged or dropped (the shares those held wait unbound). Given to the caller's `landing` step in the
 * sync's own transaction, after the rows are written.
 */
export interface ShiftRowsLanding {
  shiftIds: number[];
  userIds: number[];
}

/** The pages a row holds sales of (`salesFrom` set). Pure. */
export function workingPagesOf(pages: readonly ShiftRowPage[]): string[] {
  return pages.flatMap((page) => (page.salesFrom === null ? [] : [page.pageLabel]));
}

/** Serialises every sync of the rows: the job and a CLI run never interleave. */
const SHIFT_ROWS_LOCK = 9_037_901;

type Row = {
  id: string | number;
  user_id: string | number;
  state: ShiftRowState;
  started_at: Date | string;
  ended_at: Date | string;
  worked_minutes: number;
  messages: number;
  report_date: string | Date;
  pages: ShiftRowPage[];
  pauses: Array<{ from: string; to: string }>;
  merged_into: string | number | null;
};

const SELECT = sql`select id, user_id, state, started_at, ended_at, worked_minutes, messages, to_char(report_date, 'YYYY-MM-DD') as report_date,
  pages, pauses, merged_into from shifts`;

function recordOf(row: Row): ShiftRowRecord {
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    state: row.state,
    startedAt: new Date(row.started_at),
    endedAt: new Date(row.ended_at),
    workedMinutes: Number(row.worked_minutes),
    messages: Number(row.messages),
    reportDate: String(row.report_date),
    pages: row.pages,
    pauses: row.pauses,
    mergedInto: row.merged_into === null ? null : Number(row.merged_into),
  };
}

/** A row as its trace keeps it. */
function traceOf(row: Omit<ShiftRowFacts, "userId"> | Omit<ShiftRowRecord, "id" | "userId" | "mergedInto">) {
  return {
    state: row.state,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt.toISOString(),
    workedMinutes: row.workedMinutes,
    messages: row.messages,
    reportDate: row.reportDate,
    pages: row.pages,
  };
}

/** Every row of every state that ended after `endedAfter` (a going one: last looked at after it), oldest first. */
export async function listShiftRowsEndingAfter(db: Database, endedAfter: Date): Promise<ShiftRowRecord[]> {
  const result = await db.execute<Row>(sql`${SELECT} where ended_at > ${endedAfter.toISOString()}::timestamptz order by started_at, id`);
  return result.rows.map(recordOf);
}

/** The rows of shifts that began in [from, to) (of one person, when given), oldest first; dropped and merged ones too. */
export async function listShiftRows(db: Database, input: { from: Date; to: Date; userId?: number }): Promise<ShiftRowRecord[]> {
  const person = input.userId === undefined ? sql`` : sql`and user_id = ${input.userId}`;
  const result = await db.execute<Row>(sql`${SELECT}
    where started_at >= ${input.from.toISOString()}::timestamptz and started_at < ${input.to.toISOString()}::timestamptz ${person}
    order by started_at, id`);
  return result.rows.map(recordOf);
}

/**
 * The shift a person's address names by an instant (`/shifts/:userId/:start`): the row of theirs that held `at`, or
 * whose start was `at` before it moved; a merged row resolves to the one it joined. Null — none.
 */
export async function findShiftRowAt(db: Database, input: { userId: number; at: Date }): Promise<ShiftRowRecord | null> {
  const at = input.at.toISOString();
  const result = await db.execute<Row>(sql`${SELECT}
    where user_id = ${input.userId}
      and ((started_at <= ${at}::timestamptz and ended_at >= ${at}::timestamptz)
        or exists (select 1 from shift_changes c where c.shift_id = shifts.id and (c.before ->> 'startedAt')::timestamptz = ${at}::timestamptz))
    order by (state in ('going', 'closed')) desc, id
    limit 1`);
  let row = result.rows[0] === undefined ? null : recordOf(result.rows[0]);
  for (let hops = 0; row !== null && row.mergedInto !== null && hops < 10; hops += 1) {
    const next = await db.execute<Row>(sql`${SELECT} where id = ${row.mergedInto}`);
    row = next.rows[0] === undefined ? null : recordOf(next.rows[0]);
  }
  return row;
}

/**
 * One sync of the rows: under one lock, the rows that ended after `endedAfter` are read, `plan` says what changes, and
 * it is written with its trace, in one transaction.
 */
export async function syncShiftRows(
  db: Database,
  input: {
    endedAfter: Date; now: Date;
    plan: (existing: ShiftRowRecord[], tx: Database) => ShiftRowsPlan | Promise<ShiftRowsPlan>;
    /**
     * Run in the sync's transaction after the rows are written, under the settlements' turn when anything a share may
     * land in changed (`ShiftRowsLanding`): it binds the pending deliveries that now land in a shift and unbinds the ones
     * whose shift no longer takes them. Absent — nothing lands here (a test of the rows alone).
     */
    landing?: (tx: Database, changed: ShiftRowsLanding) => Promise<void>;
    /**
     * Run last in the sync's transaction, after the rows and their landing: the derived cache of the work computed for
     * the plan (runtime shift-book.ts `writeShiftBook`) — it writes only its own columns and tables. Absent — none.
     */
    cache?: (tx: Database) => Promise<void>;
  },
): Promise<ShiftRowsSyncResult> {
  return db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    await tx.execute(sql`select pg_advisory_xact_lock(${SHIFT_ROWS_LOCK})`);
    // The plan now reads hand-ins. Take the same turn as a submit or a gone-report decision before reading
    // them, in the usual order (shift rows, settlements, then individual shifts).
    await lockSaleSettlements(tx);
    const plan = await input.plan(await listShiftRowsEndingAfter(tx, input.endedAfter), tx);
    const now = input.now.toISOString();
    const result: ShiftRowsSyncResult = { opened: 0, updated: 0, traced: 0, merged: 0, dropped: 0 };
    const trace = async (shiftId: number, change: ShiftChangeKind, before: unknown, after: unknown) => {
      await tx.execute(sql`insert into shift_changes (shift_id, changed_at, change, before, after)
        values (${shiftId}, ${now}::timestamptz, ${change}, ${before === null ? null : JSON.stringify(before)}::jsonb, ${JSON.stringify(after)}::jsonb)`);
      result.traced += 1;
    };
    const retiredIds = [...plan.merge, ...plan.drop].map((shift) => shift.id);
    // A retired shift's pending deliveries wait unbound (the feed hears of each by the deliveries' trigger, 0452).
    if (retiredIds.length > 0) await unbindPendingDeliveriesOfShifts(tx, retiredIds);
    for (const one of plan.merge) {
      await tx.execute(sql`update shifts set state = 'merged', merged_into = ${one.into}, updated_at = ${now}::timestamptz where id = ${one.id}`);
      await trace(one.id, "merged", traceOf(one.before), { ...traceOf(one.before), state: "merged", mergedInto: one.into });
      result.merged += 1;
    }
    for (const one of plan.drop) {
      await tx.execute(sql`update shifts set state = 'dropped', updated_at = ${now}::timestamptz where id = ${one.id}`);
      await trace(one.id, "dropped", traceOf(one.before), { ...traceOf(one.before), state: "dropped" });
      result.dropped += 1;
    }
    for (const one of plan.update) {
      const after = one.after;
      await tx.execute(sql`update shifts set
          state = ${after.state}, merged_into = null, started_at = ${after.startedAt.toISOString()}::timestamptz,
          ended_at = ${after.endedAt.toISOString()}::timestamptz, worked_minutes = ${after.workedMinutes}, messages = ${after.messages},
          report_date = ${after.reportDate}::date, pages = ${JSON.stringify(after.pages)}::jsonb, pauses = ${JSON.stringify(after.pauses)}::jsonb,
          closed_at = case when ${after.state} = 'closed' then coalesce(closed_at, ${now}::timestamptz) else null end,
          updated_at = ${now}::timestamptz
        where id = ${one.id}`);
      result.updated += 1;
      if (one.change !== null) await trace(one.id, one.change, traceOf(one.before), traceOf(after));
      // A gone shift back (going or closed): the owner's «оставить в силе» of its report was about a shift that is gone.
      if (one.before.state === "dropped" || one.before.state === "merged") await clearHandinGoneKeptVersion(tx, { shiftId: one.id });
    }
    const landed: ShiftRowsLanding = { shiftIds: [], userIds: [] };
    // A retired shift's shares, unbound above, land again in the same sync: in its person's shift that stays (a merge's
    // own), else their next (review 2026-12, P1-12).
    for (const one of [...plan.merge, ...plan.drop]) landed.userIds.push(one.before.userId);
    const newPages: string[] = [];
    for (const one of plan.update) {
      const before = workingPagesOf(one.before.pages);
      const after = workingPagesOf(one.after.pages);
      if (one.before.reportDate !== one.after.reportDate || before.join("\u0000") !== after.join("\u0000") || one.before.state !== one.after.state) {
        landed.shiftIds.push(one.id);
        landed.userIds.push(one.after.userId);
      }
      newPages.push(...after.filter((label) => !before.includes(label)));
    }
    for (const after of plan.open) {
      const inserted = await tx.execute<{ id: string | number }>(sql`insert into shifts
          (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages, pauses, opened_at, closed_at, updated_at)
        values (${after.userId}, ${after.state}, ${after.startedAt.toISOString()}::timestamptz, ${after.endedAt.toISOString()}::timestamptz,
          ${after.workedMinutes}, ${after.messages}, ${after.reportDate}::date, ${JSON.stringify(after.pages)}::jsonb,
          ${JSON.stringify(after.pauses)}::jsonb, ${now}::timestamptz, ${after.state === "closed" ? now : null}::timestamptz, ${now}::timestamptz)
        returning id`);
      const id = Number(inserted.rows[0]!.id);
      await trace(id, "opened", null, traceOf(after));
      result.opened += 1;
      landed.shiftIds.push(id);
      landed.userIds.push(after.userId);
      newPages.push(...workingPagesOf(after.pages));
    }
    // A share waiting in a shift whose report date moved now lands on that date: the feed and `sale_homes` hear of it.
    const moved = plan.update.filter((one) => one.before.reportDate !== one.after.reportDate).map((one) => one.id);
    if (moved.length > 0) await touchPendingDeliveriesOfShifts(tx, moved);
    // A visit's sale has no shift id. Recompute the days of a restored shift even if its working pages stayed
    // the same, so the existing share points back at its shift without writing another report version.
    await enqueueSaleHomeRefreshDays(tx, plan.update.flatMap(({ change, after }) => change === "restored"
      ? [moscowDayOfMs(after.startedAt.getTime()), moscowDayOfMs(after.endedAt.getTime() - 1)] : []));
    // A PPV waiting for its sender takes the shift that just began on a page of its model: its day is computed again
    // within the due pass (minutes), not at the hourly job.
    if (newPages.length > 0) await enqueueWaitingPpvDays(tx, { pageLabels: [...new Set(newPages)], now: input.now });
    if (input.landing !== undefined && landed.userIds.length > 0) {
      await input.landing(tx, { shiftIds: [...new Set(landed.shiftIds)], userIds: [...new Set(landed.userIds)] });
    }
    if (input.cache !== undefined) await input.cache(tx);
    return result;
  });
}

/**
 * The pending deliveries bound to the shifts named are told again (their shift's report date moved): a 'changed' of each
 * decision for the feed, and the sales' days queued for `sale_homes`, in day order. In the caller's transaction.
 */
async function touchPendingDeliveriesOfShifts(db: Database, shiftIds: readonly number[]): Promise<void> {
  const result = await db.execute<{ decision_id: string | number }>(sql`
    select distinct x.decision_id from sale_decision_deliveries x join sale_owner_decisions d on d.id = x.decision_id
    where x.state = 'pending' and d.state = 'active' and x.shift_id = any(${sql.param(shiftIds.map(String))}::bigint[])`);
  const decisions = result.rows.map((row) => Number(row.decision_id));
  if (decisions.length === 0) return;
  await db.execute(sql`
    insert into sale_decision_changes (decision_id, change)
    select unnest(${sql.param(decisions.map(String))}::bigint[]), 'changed'`);
  const sales = await db.execute<{ transaction_id: string | number }>(sql`
    select distinct transaction_id from sale_owner_decisions where id = any(${sql.param(decisions.map(String))}::bigint[]) and transaction_id is not null`);
  await enqueueSaleHomeRefreshForSales(db, sales.rows.map((row) => Number(row.transaction_id)));
}

/**
 * The Moscow days of the last week with a PPV waiting for its sender (`sale_homes.home = 'waiting'`) on a page of the
 * models of `pageLabels`: queued for the due pass, in day order (as every writer of the queue: never a deadlock with a
 * day's refresh lock). In the caller's transaction.
 */
export async function enqueueWaitingPpvDays(db: Database, input: { pageLabels: readonly string[]; now: Date }): Promise<void> {
  if (input.pageLabels.length === 0) return;
  const since = new Date(input.now.getTime() - 7 * 86_400_000).toISOString();
  await db.execute(sql`
    insert into sale_home_refresh_due (day, generation, queued_at)
    select d.day, 1, statement_timestamp()
    from (
      select distinct (h.occurred_at at time zone 'Europe/Moscow')::date as day
      from sale_homes h
      join pages p on p.id = h.page_id
      where h.home = 'waiting' and h.occurred_at >= ${since}::timestamptz
        and p.model_id in (select m.model_id from pages m where m.label = any(${sql.param([...input.pageLabels])}::text[]) and m.model_id is not null)
    ) d
    where d.day >= ${SALE_RULE_SINCE_DAY}::date
    order by d.day
    on conflict (day) do update set
      generation = sale_home_refresh_due.generation + 1,
      queued_at = clock_timestamp()`);
}
