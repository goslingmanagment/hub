import { and, desc, eq, gte, isNull, or, sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import {
  notificationIncidentCycles,
  notificationIncidentPaging,
  notificationIncidents,
  pages,
  telegramDeliveryAttempts,
} from "../schema.ts";
import type { NotificationIncidentKind, NotificationIncidentStatus } from "./notifications.ts";
import { livePageSql } from "./realm.ts";

// The paging sweep's persistence: which latch episodes it has
// seen, which one the owner was paged about, and the episode history the flap
// detector and the daily digest read.

export type NotificationIncidentPagingRow = typeof notificationIncidentPaging.$inferSelect;
export type NotificationPagingMode = "immediate" | "sustained" | "flapping";

export interface NotificationPagingCandidate {
  incidentId: number;
  incidentKey: string;
  kind: NotificationIncidentKind;
  platformAccountId: number | null;
  pageLabel: string | null;
  platform: "fansly" | "onlyfans" | null;
  stream: string | null;
  status: NotificationIncidentStatus;
  openedAt: Date;
  lastSeenAt: Date;
  resolvedAt: Date | null;
  errorSummary: string | null;
  /** `metadata.resolution` of the row: why a resolve that is not the
   *  condition's own recovery happened (the resolve message names it). */
  resolution: string | null;
  paging: NotificationIncidentPagingRow | null;
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

/**
 * Every latch the sweep has to look at: all open incidents, the resolved ones
 * whose recovery is recent enough to still owe an episode row, and any
 * standing page whose recovery has not been announced yet, however old.
 * `excludeKinds` keeps the kinds that page through their own atomic outbox
 * (the AI critical latches) out of this policy entirely.
 */
export async function listNotificationPagingCandidates(
  db: Database,
  input: {
    resolvedSince: Date;
    excludeKinds?: readonly NotificationIncidentKind[];
  },
): Promise<NotificationPagingCandidate[]> {
  const rows = await db
    .select({
      incidentId: notificationIncidents.id,
      incidentKey: notificationIncidents.incidentKey,
      kind: notificationIncidents.kind,
      platformAccountId: notificationIncidents.platformAccountId,
      pageLabel: pages.label,
      platform: pages.platform,
      stream: notificationIncidents.stream,
      status: notificationIncidents.status,
      openedAt: notificationIncidents.openedAt,
      lastSeenAt: notificationIncidents.lastSeenAt,
      resolvedAt: notificationIncidents.resolvedAt,
      errorSummary: notificationIncidents.errorSummary,
      resolution: sql<string | null>`${notificationIncidents.metadata} ->> 'resolution'`,
      paging: notificationIncidentPaging,
    })
    .from(notificationIncidents)
    .leftJoin(pages, eq(notificationIncidents.platformAccountId, pages.id))
    .leftJoin(
      notificationIncidentPaging,
      eq(notificationIncidentPaging.notificationIncidentId, notificationIncidents.id),
    )
    .where(and(
      // Nothing about a test page is ever paged (sandbox/realm.ts), not even the recovery of one opened before the wall.
      livePageSql(notificationIncidents.platformAccountId),
      or(
        eq(notificationIncidents.status, "open"),
        gte(notificationIncidents.resolvedAt, input.resolvedSince),
        and(
          sql`${notificationIncidentPaging.pagedAt} is not null`,
          isNull(notificationIncidentPaging.pagedResolvedAt),
        ),
      ),
      ...(input.excludeKinds && input.excludeKinds.length > 0
        ? [sql`${notificationIncidents.kind} not in (${sql.join(
          input.excludeKinds.map((kind) => sql`${kind}::notification_incident_kind`),
          sql`, `,
        )})`]
        : []),
    ))
    .orderBy(notificationIncidents.openedAt, notificationIncidents.id);

  return rows.map((row) => ({
    incidentId: Number(row.incidentId),
    incidentKey: row.incidentKey,
    kind: row.kind,
    platformAccountId: row.platformAccountId === null ? null : Number(row.platformAccountId),
    pageLabel: row.pageLabel ?? null,
    platform: (row.platform ?? null) as "fansly" | "onlyfans" | null,
    stream: row.stream ?? null,
    status: row.status,
    openedAt: toDate(row.openedAt),
    lastSeenAt: toDate(row.lastSeenAt),
    resolvedAt: row.resolvedAt ? toDate(row.resolvedAt) : null,
    errorSummary: row.errorSummary ?? null,
    resolution: row.resolution ?? null,
    paging: row.paging ?? null,
  }));
}

/** Locks the incident row in the caller's transaction and reads its cause: the opening page says what the latch
 *  holds now, never what it held when the sweep listed it (a later event of it waits for this lock). */
export async function lockNotificationIncidentForPaging(
  db: Database,
  notificationIncidentId: number,
): Promise<{ errorSummary: string | null } | null> {
  const result = await db.execute<{ errorSummary: string | null }>(sql`
    select ${notificationIncidents.errorSummary} as "errorSummary"
    from ${notificationIncidents}
    where ${notificationIncidents.id} = ${notificationIncidentId}
    for update
  `);
  const row = result.rows[0];
  return row === undefined ? null : { errorSummary: row.errorSummary ?? null };
}

/** An open `ofapi_auth` incident of a live, active page with an OFAPI account: what its reminder needs. */
export interface OpenOfapiAuthIncident {
  incidentId: number;
  pageId: number;
  pageLabel: string;
  /** The page's current `accounts.*` state (`pages.ofapi_auth_status`). */
  authStatus: string | null;
  openedAt: Date;
  /** `metadata.actionRequiredAt` / `metadata.escalatedAt` as stored: ISO text or null, read by the policy. */
  actionRequiredAt: string | null;
  escalatedAt: string | null;
  /** When the sweep paged its opening (null: not yet). */
  pagedAt: Date | null;
}

export async function listOpenOfapiAuthIncidents(db: Database): Promise<OpenOfapiAuthIncident[]> {
  const result = await db.execute<{
    incident_id: number | string;
    page_id: number | string;
    page_label: string;
    auth_status: string | null;
    opened_at: Date | string;
    action_required_at: string | null;
    escalated_at: string | null;
    paged_at: Date | string | null;
  }>(sql`
    select i.id as incident_id, p.id as page_id, p.label as page_label,
           p.ofapi_auth_status as auth_status, i.opened_at,
           i.metadata->>'actionRequiredAt' as action_required_at,
           i.metadata->>'escalatedAt' as escalated_at,
           pg.paged_at
    from notification_incidents i
    join pages p on p.id = i.platform_account_id
    left join notification_incident_paging pg on pg.notification_incident_id = i.id
    where i.kind = 'ofapi_auth' and i.status = 'open'
      and ${livePageSql(sql`p.id`)} and p.status = 'active'
      and p.ofapi_account_id is not null
    order by i.opened_at asc, p.id asc
  `);
  return result.rows.map((row) => ({
    incidentId: Number(row.incident_id),
    pageId: Number(row.page_id),
    pageLabel: row.page_label,
    authStatus: row.auth_status ?? null,
    openedAt: toDate(row.opened_at),
    actionRequiredAt: row.action_required_at ?? null,
    escalatedAt: row.escalated_at ?? null,
    pagedAt: row.paged_at === null ? null : toDate(row.paged_at),
  }));
}

export async function upsertNotificationIncidentPaging(
  db: Database,
  input: {
    notificationIncidentId: number;
    observedOpenedAt: Date;
    observedStatus: NotificationIncidentStatus;
    /** Omitted fields keep their stored value on an existing row. */
    pagedOpenedAt?: Date | null;
    pagedAt?: Date | null;
    pagedMode?: NotificationPagingMode | null;
    pagedResolvedAt?: Date | null;
    now?: Date;
  },
): Promise<NotificationIncidentPagingRow> {
  const now = input.now ?? new Date();
  const paged = {
    ...(input.pagedOpenedAt !== undefined ? { pagedOpenedAt: input.pagedOpenedAt } : {}),
    ...(input.pagedAt !== undefined ? { pagedAt: input.pagedAt } : {}),
    ...(input.pagedMode !== undefined ? { pagedMode: input.pagedMode } : {}),
    ...(input.pagedResolvedAt !== undefined ? { pagedResolvedAt: input.pagedResolvedAt } : {}),
  };
  const [row] = await db.insert(notificationIncidentPaging)
    .values({
      notificationIncidentId: input.notificationIncidentId,
      observedOpenedAt: input.observedOpenedAt,
      observedStatus: input.observedStatus,
      pagedOpenedAt: input.pagedOpenedAt ?? null,
      pagedAt: input.pagedAt ?? null,
      pagedMode: input.pagedMode ?? null,
      pagedResolvedAt: input.pagedResolvedAt ?? null,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: notificationIncidentPaging.notificationIncidentId,
      set: {
        observedOpenedAt: input.observedOpenedAt,
        observedStatus: input.observedStatus,
        ...paged,
        updatedAt: now,
      },
    })
    .returning();
  if (!row) {
    throw new Error(
      `Notification paging state for incident ${input.notificationIncidentId} could not be written`,
    );
  }
  return row;
}

/** Idempotent on (incident, opened_at): the latch rewrites opened_at on every
 * reopen, so that pair identifies an episode. */
export async function recordNotificationIncidentCycle(
  db: Database,
  input: {
    notificationIncidentId: number;
    incidentKey: string;
    kind: NotificationIncidentKind;
    platformAccountId: number | null;
    openedAt: Date;
    resolvedAt?: Date | null;
    /** True when a page is already standing: the episode is covered by it. */
    paged?: boolean;
    now?: Date;
  },
): Promise<void> {
  await db.insert(notificationIncidentCycles)
    .values({
      notificationIncidentId: input.notificationIncidentId,
      incidentKey: input.incidentKey,
      kind: input.kind,
      platformAccountId: input.platformAccountId,
      openedAt: input.openedAt,
      resolvedAt: input.resolvedAt ?? null,
      paged: input.paged ?? false,
      createdAt: input.now ?? new Date(),
    })
    .onConflictDoNothing({
      target: [notificationIncidentCycles.notificationIncidentId, notificationIncidentCycles.openedAt],
    });
}

export async function settleNotificationIncidentCycle(
  db: Database,
  input: {
    notificationIncidentId: number;
    openedAt: Date;
    resolvedAt: Date;
  },
): Promise<void> {
  await db.update(notificationIncidentCycles)
    .set({ resolvedAt: input.resolvedAt })
    .where(and(
      eq(notificationIncidentCycles.notificationIncidentId, input.notificationIncidentId),
      eq(notificationIncidentCycles.openedAt, input.openedAt),
      isNull(notificationIncidentCycles.resolvedAt),
    ));
}

/** Settles the incident's episodes that opened before `before` and that no
 * sweep saw resolve: the latch resolved and reopened between two sweeps, and
 * its row keeps only the newest episode. Each one ends at the incident's
 * recovery when that falls before the next recorded episode, else at that
 * episode's opening — the latest it can have ended. Returns how many. */
export async function settleSupersededNotificationIncidentCycles(
  db: Database,
  input: {
    notificationIncidentId: number;
    before: Date;
  },
): Promise<number> {
  const result = await db.execute(sql`
    with superseded as (
      select c.id,
             (select min(n.opened_at) from notification_incident_cycles n
               where n.notification_incident_id = c.notification_incident_id
                 and n.opened_at > c.opened_at) as next_opened_at
        from notification_incident_cycles c
       where c.notification_incident_id = ${input.notificationIncidentId}
         and c.opened_at < ${input.before}
         and c.resolved_at is null
    )
    update notification_incident_cycles c
       set resolved_at = coalesce(
             (select r.recovered_at from notification_incident_recoveries r
               where r.incident_key = c.incident_key
                 and r.recovered_at > c.opened_at
                 and r.recovered_at <= s.next_opened_at),
             s.next_opened_at)
      from superseded s
     where c.id = s.id
       and s.next_opened_at is not null
  `);
  return result.rowCount ?? 0;
}

/** Marks every episode of the incident that started at or after `since` as
 * covered by a page: a flapping page covers the whole storm, not one episode. */
export async function markNotificationIncidentCyclesPaged(
  db: Database,
  input: {
    notificationIncidentId: number;
    since: Date;
  },
): Promise<void> {
  await db.update(notificationIncidentCycles)
    .set({ paged: true })
    .where(and(
      eq(notificationIncidentCycles.notificationIncidentId, input.notificationIncidentId),
      gte(notificationIncidentCycles.openedAt, input.since),
    ));
}

/** The episodes since `since`, and those of them no page covers yet: only
 * uncovered episodes make a new flapping storm. */
export async function summarizeNotificationIncidentCycles(
  db: Database,
  input: {
    notificationIncidentId: number;
    since: Date;
  },
): Promise<{ count: number; unpagedCount: number; earliestUnpagedOpenedAt: Date | null }> {
  const [row] = await db
    .select({
      count: sql<number>`count(*)::int`,
      unpagedCount: sql<number>`(count(*) filter (where not ${notificationIncidentCycles.paged}))::int`,
      earliestUnpagedOpenedAt: sql<Date | string | null>`min(${notificationIncidentCycles.openedAt})
        filter (where not ${notificationIncidentCycles.paged})`,
    })
    .from(notificationIncidentCycles)
    .where(and(
      eq(notificationIncidentCycles.notificationIncidentId, input.notificationIncidentId),
      gte(notificationIncidentCycles.openedAt, input.since),
    ));
  return {
    count: Number(row?.count ?? 0),
    unpagedCount: Number(row?.unpagedCount ?? 0),
    earliestUnpagedOpenedAt: row?.earliestUnpagedOpenedAt ? toDate(row.earliestUnpagedOpenedAt) : null,
  };
}

/** The dashboard's manual resolve sends its own Telegram line; the sweep
 * must not follow it with a second recovery notice. */
export async function hasManualIncidentResolveSince(
  db: Database,
  input: {
    notificationIncidentId: number;
    since: Date;
  },
): Promise<boolean> {
  const [row] = await db
    .select({ id: telegramDeliveryAttempts.id })
    .from(telegramDeliveryAttempts)
    .where(and(
      eq(telegramDeliveryAttempts.notificationIncidentId, input.notificationIncidentId),
      eq(telegramDeliveryAttempts.kind, "incident_manually_resolved"),
      gte(telegramDeliveryAttempts.createdAt, input.since),
    ))
    .limit(1);
  return row !== undefined;
}

export interface NotificationIncidentCycleWithPage {
  incidentId: number;
  incidentKey: string;
  kind: NotificationIncidentKind;
  pageLabel: string | null;
  platform: "fansly" | "onlyfans" | null;
  stream: string | null;
  openedAt: Date;
  resolvedAt: Date | null;
  paged: boolean;
}

/** Digest input: every episode that started in the window, newest first. */
export async function listNotificationIncidentCyclesSince(
  db: Database,
  input: { since: Date; limit?: number },
): Promise<NotificationIncidentCycleWithPage[]> {
  const rows = await db
    .select({
      incidentId: notificationIncidentCycles.notificationIncidentId,
      incidentKey: notificationIncidentCycles.incidentKey,
      kind: notificationIncidentCycles.kind,
      pageLabel: pages.label,
      platform: pages.platform,
      stream: notificationIncidents.stream,
      openedAt: notificationIncidentCycles.openedAt,
      resolvedAt: notificationIncidentCycles.resolvedAt,
      paged: notificationIncidentCycles.paged,
    })
    .from(notificationIncidentCycles)
    .innerJoin(
      notificationIncidents,
      eq(notificationIncidents.id, notificationIncidentCycles.notificationIncidentId),
    )
    .leftJoin(pages, eq(notificationIncidentCycles.platformAccountId, pages.id))
    // The live agency's episodes only (sandbox/realm.ts): the digest goes to the owner's Telegram.
    .where(and(gte(notificationIncidentCycles.openedAt, input.since), livePageSql(notificationIncidentCycles.platformAccountId)))
    .orderBy(desc(notificationIncidentCycles.openedAt), desc(notificationIncidentCycles.id))
    .limit(input.limit ?? 5_000);

  return rows.map((row) => ({
    incidentId: Number(row.incidentId),
    incidentKey: row.incidentKey,
    kind: row.kind,
    pageLabel: row.pageLabel ?? null,
    platform: (row.platform ?? null) as "fansly" | "onlyfans" | null,
    stream: row.stream ?? null,
    openedAt: toDate(row.openedAt),
    resolvedAt: row.resolvedAt ? toDate(row.resolvedAt) : null,
    paged: row.paged,
  }));
}
