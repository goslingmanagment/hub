import { sql, type SQL } from "drizzle-orm";

import type { Database } from "../client.ts";
import { witnessesFor, type PlaneReadWitness } from "./agent-read-witness.ts";

/**
 * The Agent Read Plane's reads of chargebacks and refunds (0454): a fan's events (`agentPerson`'s money) and the
 * facts `refundState` is decided from — each page's refunds coverage receipts (capture_coverage, plane `refunds`),
 * its events in a window by state, and Fansly's day buckets still waiting to be resolved. Every read returns the
 * witnesses of the stores it touched.
 */

function pageIdList(pageIds: readonly number[]): SQL {
  return pageIds.length === 0 ? sql`(null)` : sql`(${sql.join(pageIds.map((id) => sql`${id}`), sql`, `)})`;
}

const at = (value: unknown): Date | null => (value === null || value === undefined ? null : new Date(value as string | Date));
const big = (value: unknown): bigint | null => (value === null || value === undefined ? null : BigInt(String(value)));

export interface AgentPersonReversal {
  eventId: number;
  pageLabel: string;
  platform: string;
  kind: "chargeback" | "refund";
  state: "linked" | "sale_not_counted" | "unresolved" | "unlinked" | "merged" | "voided";
  isHistorical: boolean;
  grossMills: bigint | null;
  netMills: bigint | null;
  saleAt: Date | null;
  reversedAt: Date | null;
  reversedAtBasis: "platform" | "day_bucket" | "first_seen";
  firstSeenAt: Date;
}

/**
 * A fan's chargebacks and refunds on the pages, newest first (by the platform's date, else when Hub first saw it),
 * at most `limit`; `count` and `lastAt` are of all of them.
 */
export async function loadAgentPersonReversals(
  db: Database,
  input: { pageIds: readonly number[]; fanId: number; limit: number },
): Promise<{ rows: AgentPersonReversal[]; count: number; lastAt: Date | null; witnesses: PlaneReadWitness[] }> {
  if (input.pageIds.length === 0) return { rows: [], count: 0, lastAt: null, witnesses: witnessesFor(["payment_reversals"]) };
  const pages = pageIdList(input.pageIds);
  const [rows, totals] = [
    await db.execute<Record<string, unknown>>(sql`
      select r.id::text as id, p.label as page_label, r.platform, r.kind, r.state, r.is_historical,
             r.gross_mills::text as gross_mills, r.net_mills::text as net_mills, r.sale_at, r.reversed_at,
             r.reversed_at_basis, r.first_seen_at
      from payment_reversals r
      join pages p on p.id = r.platform_account_id
      where r.fan_id = ${input.fanId} and r.platform_account_id in ${pages}
      order by coalesce(r.reversed_at, r.first_seen_at) desc, r.id desc
      limit ${input.limit}
    `),
    await db.execute<{ n: number; last_at: Date | string | null }>(sql`
      select count(*)::int as n, max(coalesce(r.reversed_at, r.first_seen_at)) as last_at
      from payment_reversals r
      where r.fan_id = ${input.fanId} and r.platform_account_id in ${pages}
    `),
  ];
  return {
    rows: rows.rows.map((row) => ({
      eventId: Number(row.id),
      pageLabel: String(row.page_label),
      platform: String(row.platform),
      kind: row.kind as AgentPersonReversal["kind"],
      state: row.state as AgentPersonReversal["state"],
      isHistorical: row.is_historical === true,
      grossMills: big(row.gross_mills),
      netMills: big(row.net_mills),
      saleAt: at(row.sale_at),
      reversedAt: at(row.reversed_at),
      reversedAtBasis: row.reversed_at_basis as AgentPersonReversal["reversedAtBasis"],
      firstSeenAt: at(row.first_seen_at)!,
    })),
    count: Number(totals.rows[0]?.n ?? 0),
    lastAt: at(totals.rows[0]?.last_at ?? null),
    witnesses: witnessesFor(["payment_reversals"]),
  };
}

/** A refunds lane's receipt on a page (capture_coverage, plane `refunds`). */
export interface AgentRefundReceipt {
  scopeRef: string;
  status: string;
  oldestCapturedAt: Date | null;
  newestCapturedAt: Date | null;
  updatedAt: Date;
}

/** What one page's `refundState` is decided from, for a window. */
export interface AgentRefundPageFacts {
  pageId: number;
  pageLabel: string;
  platform: string;
  receipts: AgentRefundReceipt[];
  /** Events in the window the platform tied to a sale: a chargeback that counted, or a sale it bounced in the hold. */
  confirmed: number;
  /** Events in the window whose sale is not found yet (the resolver tries again). */
  unresolved: number;
  /** Events in the window the platform did not tie to a sale or a fan it disclosed. */
  unlinked: number;
  /** Fansly day buckets in the window that name refunds Hub has not resolved yet. */
  pendingBuckets: number;
}

/**
 * The facts of `refundState` per page over `[from, to]` (`from` null: from the beginning), the events of one fan
 * when `fanId` is given. A merged or voided event is no event. Reads `payment_reversals`, `capture_coverage` and
 * `fansly_refund_buckets`.
 */
export async function readAgentRefundFacts(
  db: Database,
  input: { pageIds: readonly number[]; fanId?: number | null; from: Date | null; to: Date },
): Promise<{ pages: AgentRefundPageFacts[]; witnesses: PlaneReadWitness[] }> {
  if (input.pageIds.length === 0) return { pages: [], witnesses: witnessesFor(["payment_reversals", "capture_coverage"]) };
  const pages = pageIdList(input.pageIds);
  const fan = input.fanId === undefined || input.fanId === null ? sql`` : sql`and r.fan_id = ${input.fanId}`;
  const since = input.from === null ? sql`` : sql`and coalesce(r.reversed_at, r.first_seen_at) >= ${input.from}`;
  const bucketSince = input.from === null ? sql`` : sql`and b.bucket_start >= ${input.from}`;
  const [pageRows, receipts, events, buckets] = [
    await db.execute<{ id: string; label: string; platform: string }>(sql`
      select p.id::text as id, p.label, p.platform::text as platform from pages p where p.id in ${pages} order by p.id
    `),
    await db.execute<{ page_id: string; scope_ref: string; status: string; oldest: Date | string | null; newest: Date | string | null; updated_at: Date | string }>(sql`
      select c.page_id::text as page_id, c.scope_ref, c.status, c.oldest_captured_at as oldest, c.newest_captured_at as newest, c.updated_at
      from capture_coverage c
      where c.page_id in ${pages} and c.plane = 'refunds'
    `),
    await db.execute<{ page_id: string; confirmed: number; unresolved: number; unlinked: number }>(sql`
      select r.platform_account_id::text as page_id,
             count(*) filter (where r.state in ('linked', 'sale_not_counted'))::int as confirmed,
             count(*) filter (where r.state = 'unresolved')::int as unresolved,
             count(*) filter (where r.state = 'unlinked')::int as unlinked
      from payment_reversals r
      where r.platform_account_id in ${pages} and coalesce(r.reversed_at, r.first_seen_at) <= ${input.to} ${since} ${fan}
      group by 1
    `),
    await db.execute<{ page_id: string; pending: number }>(sql`
      select b.page_id::text as page_id, count(*)::int as pending
      from fansly_refund_buckets b
      where b.page_id in ${pages} and b.status = 'pending' and b.bucket_start <= ${input.to} ${bucketSince}
      group by 1
    `),
  ];
  const receiptsOf = new Map<number, AgentRefundReceipt[]>();
  for (const row of receipts.rows) {
    const list = receiptsOf.get(Number(row.page_id)) ?? [];
    list.push({
      scopeRef: row.scope_ref,
      status: row.status,
      oldestCapturedAt: at(row.oldest),
      newestCapturedAt: at(row.newest),
      updatedAt: new Date(row.updated_at),
    });
    receiptsOf.set(Number(row.page_id), list);
  }
  const eventsOf = new Map(events.rows.map((row) => [Number(row.page_id), row]));
  const bucketsOf = new Map(buckets.rows.map((row) => [Number(row.page_id), Number(row.pending)]));
  return {
    pages: pageRows.rows.map((row) => {
      const id = Number(row.id);
      const counted = eventsOf.get(id);
      return {
        pageId: id,
        pageLabel: row.label,
        platform: row.platform,
        receipts: receiptsOf.get(id) ?? [],
        confirmed: Number(counted?.confirmed ?? 0),
        unresolved: Number(counted?.unresolved ?? 0),
        unlinked: Number(counted?.unlinked ?? 0),
        pendingBuckets: bucketsOf.get(id) ?? 0,
      };
    }),
    witnesses: witnessesFor(["payment_reversals", "capture_coverage"]),
  };
}
