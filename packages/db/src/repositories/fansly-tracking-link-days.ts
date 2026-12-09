// Fansly tracking links' days (0339): the writers of `tracking-links.daily`'s
// typed rows and the reader of the links the sweep walks. A row is replaced
// only by an answer received at the same instant or later.

import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { upsertRows, type CreatorStatsLineage } from "./fansly-creator-stats.ts";

export interface TrackingLinkDayRow {
  day: string;
  clicks: number | null;
  claims: number | null;
  follows: number | null;
  subscriptions: number | null;
}

export interface TrackingLinkRevenueDayRow {
  day: string;
  revenueType: number;
  grossMills: bigint | null;
  netMills: bigint | null;
}

export async function upsertTrackingLinkDays(
  db: Database,
  lineage: CreatorStatsLineage,
  linkRef: string,
  rows: readonly TrackingLinkDayRow[],
): Promise<number> {
  return upsertRows(db, "fansly_tracking_link_days", ["link_ref", "day"], ["link_ref", "day", "clicks", "claims", "follows", "subscriptions"], lineage,
    rows.map((row) => [linkRef, row.day, row.clicks, row.claims, row.follows, row.subscriptions]));
}

export async function upsertTrackingLinkRevenueDays(
  db: Database,
  lineage: CreatorStatsLineage,
  linkRef: string,
  rows: readonly TrackingLinkRevenueDayRow[],
): Promise<number> {
  return upsertRows(db, "fansly_tracking_link_revenue_days", ["link_ref", "day", "revenue_type"], ["link_ref", "day", "revenue_type", "gross_mills", "net_mills"], lineage,
    rows.map((row) => [linkRef, row.day, row.revenueType, row.grossMills, row.netMills]));
}

export interface PageTrackingLinkRef {
  linkRef: string;
  createdAt: Date | null;
}

/** The page's live tracking links: the ones its latest daily snapshot of
 *  `/trackinglinks` names (one answer, the whole list). A link deleted on
 *  Fansly drops out of the list — its rows of earlier days stay — and its stats
 *  answer `invalid tracking link id`, so a link absent from the latest day is
 *  not live. */
export async function listPageTrackingLinkRefs(db: Database, pageId: number): Promise<PageTrackingLinkRef[]> {
  const result = await db.execute<{ link_ref: string; created_at_platform: Date | string | null; missing_since: Date | string | null }>(sql`
    select distinct on (link_ref) link_ref, created_at_platform, missing_since
      from page_promo_links
     where page_id = ${pageId} and link_kind = 'tracking'
       and business_date = (
         select max(business_date) from page_promo_links where page_id = ${pageId} and link_kind = 'tracking'
       )
     order by link_ref
  `);
  return result.rows
    .filter((row) => row.missing_since === null)
    .map((row) => ({
      linkRef: String(row.link_ref),
      createdAt: row.created_at_platform === null ? null : new Date(String(row.created_at_platform instanceof Date ? row.created_at_platform.toISOString() : row.created_at_platform)),
    }));
}

// ── what the links brought over a window, by where they lead from ───────────

/** Where a tracking link's visitors come from: Fansly's own three built-in
 *  links, another built-in one, a link the creator made, or a link whose
 *  metadata Hub never read. */
export type TrackingGroup = "fyp" | "suggestions" | "search" | "fansly_other" | "own" | "unknown";

/** The groups in the order the dashboard shows them. */
export const TRACKING_GROUPS: readonly TrackingGroup[] = ["fyp", "suggestions", "search", "fansly_other", "own", "unknown"];

/**
 * A link's group by its latest metadata. Fansly's built-in links are
 * `linkType` 1 and say which they are by `internalId` ("1" For You, "2"
 * Suggestions, "3" Search); the label decides only when that id is missing.
 * A built-in link with another id is «другая ссылка Fansly», never a guess;
 * any other type is the creator's own; no metadata at all is unknown, never
 * the creator's.
 */
export function trackingGroupOf(linkType: number | null, internalRef: string | null, label: string | null): TrackingGroup {
  if (linkType === null) return "unknown";
  if (linkType !== 1) return "own";
  if (internalRef === "1") return "fyp";
  if (internalRef === "2") return "suggestions";
  if (internalRef === "3") return "search";
  if (!internalRef?.trim()) {
    const name = (label ?? "").toLowerCase();
    if (/\bfyp\b|for you/.test(name)) return "fyp";
    if (name.includes("suggest")) return "suggestions";
    if (name.includes("search")) return "search";
  }
  return "fansly_other";
}

export interface TrackingLinkGroupRow {
  group: TrackingGroup;
  /** Links of the group with a row in the window. */
  links: number;
  /** Visits as Fansly counts them on its built-in links (claims) and on the creator's (clicks). */
  clicks: number | null;
  claims: number | null;
  follows: number | null;
  subscriptions: number | null;
  /** Revenue before commission (Fansly serves no net per link). */
  grossMills: number | null;
}

export interface TrackingLinkGroups {
  fromDay: string;
  toDay: string;
  groups: TrackingLinkGroupRow[];
}

function count(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function plus(left: number | null, right: number | null): number | null {
  return left === null ? right : right === null ? left : left + right;
}

/**
 * The page's tracking links over a window of UTC days, by group. Each table
 * is summed per link first (a day with two revenue types never doubles that
 * day's clicks), the two are joined by link (a day with money and no counters
 * counts, and the other way round), and a link's group is its latest tracking
 * metadata (a gift code is `link_type` 1 too, so only `link_kind = 'tracking'`).
 * A link deleted on Fansly keeps its days. Null: the page has neither a
 * tracking link nor a day of one.
 */
export async function readTrackingLinkGroups(
  db: Database,
  input: { pageId: number; fromDay: string; toDay: string },
): Promise<TrackingLinkGroups | null> {
  const { pageId, fromDay, toDay } = input;
  const result = await db.execute<Record<string, unknown>>(sql`
    with counters as (
      select link_ref, sum(clicks) as clicks, sum(claims) as claims, sum(follows) as follows, sum(subscriptions) as subscriptions
        from fansly_tracking_link_days
       where page_id = ${pageId} and day between ${fromDay}::date and ${toDay}::date
       group by link_ref
    ), money as (
      select link_ref, sum(gross_mills) as gross_mills
        from fansly_tracking_link_revenue_days
       where page_id = ${pageId} and day between ${fromDay}::date and ${toDay}::date
       group by link_ref
    ), activity as (
      select coalesce(c.link_ref, m.link_ref) as link_ref, c.clicks, c.claims, c.follows, c.subscriptions, m.gross_mills
        from counters c
        full outer join money m on m.link_ref = c.link_ref
    ), meta as (
      select distinct on (link_ref) link_ref, link_type, internal_ref, label
        from page_promo_links
       where page_id = ${pageId} and platform = 'fansly' and link_kind = 'tracking'
       order by link_ref, business_date desc
    )
    select k.known_links, x.*
      from (select count(*)::int as known_links from meta) k
      left join (
        select a.*, m.link_type, m.internal_ref, m.label
          from activity a
          left join meta m on m.link_ref = a.link_ref
      ) x on true
  `);
  const rows = result.rows.filter((row) => row.link_ref !== null && row.link_ref !== undefined);
  if (rows.length === 0 && (count(result.rows[0]?.known_links) ?? 0) === 0) return null;
  const groups = new Map<TrackingGroup, TrackingLinkGroupRow>();
  for (const row of rows) {
    const group = trackingGroupOf(count(row.link_type), row.internal_ref === null || row.internal_ref === undefined ? null : String(row.internal_ref),
      row.label === null || row.label === undefined ? null : String(row.label));
    const sum = groups.get(group) ?? { group, links: 0, clicks: null, claims: null, follows: null, subscriptions: null, grossMills: null };
    groups.set(group, {
      group,
      links: sum.links + 1,
      clicks: plus(sum.clicks, count(row.clicks)),
      claims: plus(sum.claims, count(row.claims)),
      follows: plus(sum.follows, count(row.follows)),
      subscriptions: plus(sum.subscriptions, count(row.subscriptions)),
      grossMills: plus(sum.grossMills, count(row.gross_mills)),
    });
  }
  return { fromDay, toDay, groups: TRACKING_GROUPS.flatMap((group) => groups.get(group) ?? []) };
}
