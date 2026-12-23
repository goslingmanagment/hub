import type { WbMatterCheckDoc } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import { KEPT_MATTER_KINDS, matterKindPeriodMs, matterKindRole, matterKindState } from "../../services/matter-kinds.ts";
import type { WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";

const MINUTE = 60_000;
const DAY = 86_400_000;

/**
 * Whether Hub knows a kind of matters now, a row a kind its server keeps. Its source answers every minute or five, and each
 * answer moves only the moments: they are read when the last known one would grow old. That a source failed, or answered
 * after a failure, is marked at once.
 */
export const matterCheckKind: WbKind<WbMatterCheckDoc, null> = {
  kind: "matterCheck",
  lane: "work",
  stage: 3,
  schema: 1,
  inputs: [
    { table: "matter_checks", keysOf: async (marks) => marks.flatMap((mark) => (mark.ref === null ? [] : [mark.ref])) },
    // Whose matters of the kind are open: they read «не проверено» of it too. A matter that is gone does not say its kind.
    { table: "matters", keysOf: (marks, db) => (marks.some((mark) => mark.op === "D") ? everyKind(db) : kindsOf(db, marks.map((mark) => String(mark.rowId)))) },
    { view: "wb_v_matter_checks", feeds: ["doc.checked"] },
  ],
  async compute(db, keys, now) {
    const checks = await checksOf(db, keys);
    const waiting = await waitingFor(db, keys);
    return keys.flatMap((kind) => {
      const check = checks.get(kind);
      if (check === undefined && !KEPT_MATTER_KINDS.includes(kind)) return [];
      const role = matterKindRole(kind);
      return [{
        key: kind, pageId: null, userId: null, day: null,
        doc: { role, ...matterKindState(kind, check, now) },
        ownerDoc: null,
        audience: { owner: true, ...(role === "team_lead" || waiting.get(kind)?.lead === true ? { lead: true } : {}), logins: waiting.get(kind)?.logins ?? [] },
        dueAt: matterCheckDue(kind, check, now),
      }];
    });
  },
  allKeys: (db) => everyKind(db),
  forViewer: (row) => row.doc,
};

export interface MatterCheckMoments {
  attemptedAt: Date;
  answeredAt: Date | null;
  /** The last try failed. */
  failed: boolean;
  applicable: boolean;
}

/** When to look at the moments again. */
export function matterCheckDue(kind: string, check: MatterCheckMoments | undefined, now: Date): Date {
  const period = matterKindPeriodMs(kind);
  const later = new Date(now.getTime() + DAY);
  // Whatever happens to it next leaves a mark: a first answer, an answer after a failure.
  if (check === undefined || check.answeredAt === null || check.failed || period === null) return later;
  // Known until three periods and a minute after the answer (`matterKindChecked`); by then there is a newer one.
  const old = check.answeredAt.getTime() + 3 * period + MINUTE + 1;
  // Silent: nobody asks its source, and the next answer changes nothing but the moments.
  return new Date(old > now.getTime() ? Math.min(old, later.getTime()) : now.getTime() + MINUTE);
}

async function everyKind(db: WbRead): Promise<string[]> {
  const result = await db.execute<{ kind: string }>(sql`select kind from matter_checks`);
  return [...new Set([...KEPT_MATTER_KINDS, ...result.rows.map((row) => row.kind)])];
}

async function kindsOf(db: WbRead, matterIds: readonly string[]): Promise<string[]> {
  const result = await db.execute<{ kind: string }>(sql`select distinct kind from matters where id = any(${sql.param([...matterIds])}::bigint[])`);
  return result.rows.map((row) => row.kind);
}

/** Whom open matters of these kinds wait for, but for the ones with money: those only the owner reads. */
async function waitingFor(db: WbRead, kinds: readonly string[]): Promise<Map<string, { logins: number[]; lead: boolean }>> {
  const result = await db.execute<{ kind: string; logins: string[]; lead: boolean }>(sql`
    select kind, array_remove(array_agg(distinct owner_user_id::text), null) as logins, coalesce(bool_or(owner_role = 'team_lead'), false) as lead
      from matters where state = 'open' and not money and kind = any(${sql.param([...kinds])}::text[]) group by kind`);
  return new Map(result.rows.map((row) => [row.kind, { logins: row.logins.map(Number), lead: row.lead }]));
}

async function checksOf(db: WbRead, kinds: readonly string[]): Promise<Map<string, MatterCheckMoments>> {
  const result = await db.execute<{ kind: string; attempted_at: Date | string; answered_at: Date | string | null; failed: boolean; applicable: boolean }>(sql`
    select c.kind, v.attempted_at, v.answered_at, c.error is not null as failed, c.applicable
      from matter_checks c join wb_v_matter_checks v on v.kind = c.kind where c.kind = any(${sql.param([...kinds])}::text[])`);
  return new Map(result.rows.map((row) => [row.kind, {
    attemptedAt: new Date(row.attempted_at), answeredAt: row.answered_at === null ? null : new Date(row.answered_at),
    failed: row.failed, applicable: row.applicable,
  }]));
}
