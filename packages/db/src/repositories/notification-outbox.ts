import { randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { livePageSql, testPageSql } from "./realm.ts";
import {
  notificationDeliveryOutbox,
  notificationIncidents,
  pages,
  type NotificationTelegramCard,
  telegramDeliveryAttempts,
  telegramSettings,
} from "../schema.ts";

export type TelegramIncidentCard = NotificationTelegramCard;

export async function notificationDeliveryContext(db: Database, incidentId: number) {
  const [row] = await db.select({
    incident: notificationIncidents,
    pageLabel: pages.label,
  }).from(notificationIncidents)
    .leftJoin(pages, eq(pages.id, notificationIncidents.platformAccountId))
    .where(and(eq(notificationIncidents.id, incidentId), livePageSql(notificationIncidents.platformAccountId)));
  return row ?? null;
}

/** Target is a one-way fingerprint of the exact destination. Never edit pre-migration or other chats' messages. */
export async function lastTelegramCard(db: Database, target: string, key: string, closingId?: number) {
  const group = closingId === undefined ? sql`${key}` : sql`(
    select telegram_card ->> 'key' from notification_delivery_outbox
    where notification_incident_id = ${closingId} and telegram_card is not null
      and telegram_card ->> 'target' = ${target}
    order by delivered_at desc, id desc limit 1
  )`;
  const result = await db.execute<{ card: NotificationTelegramCard; delivered: Date | string }>(sql`
    select telegram_card as card, delivered_at as delivered from notification_delivery_outbox
    where telegram_card is not null and telegram_card ->> 'target' = ${target}
      and telegram_card ->> 'key' = ${group}
    order by delivered_at desc, id desc limit 1
  `);
  const row = result.rows[0];
  return row ? { card: row.card, at: new Date(row.delivered) } : null;
}

export type NotificationDeliveryOutboxRow = typeof notificationDeliveryOutbox.$inferSelect;
/** `reminder`: the incident still waits for the owner. It opens and resolves nothing, so it is never counted as either. */
export type NotificationDeliveryTransition = "opened" | "reopened" | "resolved" | "reminder";
export type NotificationDeliveryChannel = "telegram";
export type NotificationDeliveryOutboxState =
  | "pending"
  | "leased"
  | "delivered"
  | "suppressed"
  | "exhausted";

export interface NotificationDeliveryOutboxRequest {
  channel: NotificationDeliveryChannel;
  messageText: string;
  /** Selects the settings switch that gates delivery: AI-critical or
   * sync-failure alerts. */
  pagingPolicy: "sync_failure" | "ai_critical";
  maxAttempts?: number;
  delayMs?: number;
}

const DEFAULT_MAX_ATTEMPTS = 5;
/**
 * Д2: the delivery horizon of every `sync_failure` row (opening or recovery edit). After the four fast retries (1, 2, 4, 8 min) a row
 * gets at most 8 attempts an hour — one by its own 15-minute backoff ceiling
 * and at most one by a backoff release, itself at most once per
 * RELEASE_AFTER_SILENCE_MS — so 4 + 396 attempts outlast ≥ 49 h of any mix
 * of successes and failures (≈ 99 h of a solid outage, which releases
 * nothing). The count is only a backstop now: whether an opening still
 * matters is the paging sweep's call at recovery time, not the counter's.
 */
export const ALERT_DELIVERY_MAX_ATTEMPTS = 400;
/** Equal to the backoff ceiling: a delivery after this long without any
 * delivered row ends an outage and releases the backed-off alerts. */
export const RELEASE_AFTER_SILENCE_MS = 15 * 60_000;
/**
 * Must outlast the slowest PHYSICAL send a worker can make, or a second runner
 * reclaims a row that is still in flight and Telegram — which has no
 * idempotency primitive — gets the message twice. The Telegram sender can burn
 * `TELEGRAM_SEND_RETRY_WINDOW_MS` (~150s: three 10s requests plus two capped
 * retry delays); `tests/notification-outbox-lease.test.ts` pins this constant
 * above it, since packages/db cannot import the runtime's sender.
 */
export const NOTIFICATION_OUTBOX_LEASE_MS = 300_000;

function notificationDeliveryIdempotencyKey(input: {
  notificationIncidentId: number;
  transition: NotificationDeliveryTransition;
  transitionAt: Date;
  channel: NotificationDeliveryChannel;
}) {
  return [
    "notification",
    input.notificationIncidentId,
    input.transition,
    input.transitionAt.toISOString(),
    input.channel,
  ].join(":");
}

/**
 * Called only inside a transaction that also commits the state the row
 * answers for: the incident transition for the AI critical pair, the paging
 * sweep's paging row for every other kind. The selected paging
 * setting is read in that same transaction: paging-off persists a suppressed
 * outbox row instead of silently omitting delivery state.
 */
export async function enqueueNotificationDeliveryOutbox(
  db: Database,
  input: {
    notificationIncidentId: number;
    transition: NotificationDeliveryTransition;
    transitionAt: Date;
    request: NotificationDeliveryOutboxRequest;
    now?: Date;
  },
): Promise<NotificationDeliveryOutboxRow> {
  const now = input.now ?? new Date();
  const [settings] = await db.select({
    enabled: telegramSettings.enabled,
    syncFailureAlertsEnabled: telegramSettings.syncFailureAlertsEnabled,
    aiCriticalAlertsEnabled: telegramSettings.aiCriticalAlertsEnabled,
  })
    .from(telegramSettings)
    .where(eq(telegramSettings.id, 1))
    .limit(1);

  // The last gate before Telegram (sandbox/realm.ts): a row about a test page is written suppressed, never sent.
  const testRealm = await db.execute(sql`select exists (select 1 from notification_incidents i
    where i.id = ${input.notificationIncidentId} and ${testPageSql(sql`i.platform_account_id`)}) as test`);
  const aboutTestPage = (testRealm.rows[0] as { test?: boolean } | undefined)?.test === true;

  const notificationsEnabled = settings?.enabled ?? true;
  const policyEnabled = input.request.pagingPolicy === "ai_critical"
    ? settings?.aiCriticalAlertsEnabled ?? false
    : settings?.syncFailureAlertsEnabled ?? true;
  const suppressionReason = aboutTestPage
    ? "test_realm"
    : !notificationsEnabled
      ? "notifications_disabled"
      : !policyEnabled
        ? input.request.pagingPolicy === "ai_critical"
          ? "ai_critical_alerts_disabled"
          : "sync_failure_alerts_disabled"
        : null;
  const state: NotificationDeliveryOutboxState = suppressionReason ? "suppressed" : "pending";
  const idempotencyKey = notificationDeliveryIdempotencyKey({
    notificationIncidentId: input.notificationIncidentId,
    transition: input.transition,
    transitionAt: input.transitionAt,
    channel: input.request.channel,
  });

  const [inserted] = await db.insert(notificationDeliveryOutbox)
    .values({
      notificationIncidentId: input.notificationIncidentId,
      transition: input.transition,
      transitionAt: input.transitionAt,
      channel: input.request.channel,
      pagingPolicy: input.request.pagingPolicy,
      idempotencyKey,
      messageText: input.request.messageText,
      state,
      attemptCount: 0,
      maxAttempts: Math.max(1, Math.floor(input.request.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)),
      availableAt: new Date(now.getTime() + (input.request.delayMs ?? 0)),
      suppressionReason,
      updatedAt: now,
    })
    .onConflictDoNothing({
      target: notificationDeliveryOutbox.idempotencyKey,
    })
    .returning();

  if (inserted) {
    return inserted;
  }

  const [existing] = await db.select()
    .from(notificationDeliveryOutbox)
    .where(eq(notificationDeliveryOutbox.idempotencyKey, idempotencyKey))
    .limit(1);
  if (!existing) {
    throw new Error(`Notification delivery outbox row "${idempotencyKey}" could not be read`);
  }
  return existing;
}

/** When the owner was last reminded of what waits for him: the newest `reminder` row, whatever became of it. */
/** When the last reminder of incidents of this kind was queued (each kind's reminders count apart: a ChatSpace tab's
 *  never holds back a Fansly login's). */
export async function getLastNotificationReminderAt(db: Database, input: { incidentKind: string }): Promise<Date | null> {
  const result = await db.execute<{ at: Date | string | null }>(sql`
    select max(o.transition_at) as at
    from notification_delivery_outbox o
    join notification_incidents i on i.id = o.notification_incident_id
    where o.transition = 'reminder' and i.kind::text = ${input.incidentKind}
  `);
  const at = result.rows[0]?.at ?? null;
  return at === null ? null : new Date(at);
}

export async function getNotificationDeliveryOutboxByIncident(
  db: Database,
  notificationIncidentId: number,
): Promise<NotificationDeliveryOutboxRow[]> {
  return db.query.notificationDeliveryOutbox.findMany({
    where: eq(notificationDeliveryOutbox.notificationIncidentId, notificationIncidentId),
    orderBy: [
      notificationDeliveryOutbox.createdAt,
      notificationDeliveryOutbox.id,
    ],
  });
}

/**
 * Claims one due row. An expired lease is reclaimable without consuming an
 * attempt: the crash may have happened before the sender was called.
 *
 * Per-incident FIFO is enforced by the `not exists` fence, not by `order by`
 * alone: the due-filter runs BEFORE the ordering, so a backed-off `opened` row
 * is simply invisible while a freshly enqueued `resolved` row is due. Without
 * the fence one transient Telegram failure on the open alert is enough to page
 * "✅ resolved" first and deliver the stale "🚨 opened" a minute later.
 *
 * Ordering is by `transition_at` — the incident transition time that already
 * identifies the row in the idempotency key — not by insertion time. Terminal
 * states (`delivered`, `suppressed`, `exhausted`) never block a successor.
 * A `reminder` stands outside the fence: it neither holds back its incident's
 * recovery nor waits behind its opening (an outage would pile them up).
 * Delivery can edit a recovery only if it finds an actual opening in the same chat.
 */
export async function leaseNotificationDeliveryOutbox(
  db: Database,
  input?: {
    now?: Date;
    leaseMs?: number;
    /** A Telegram message can now span several incident ids. Fence competing drainers across those ids. */
    serial?: boolean;
  },
): Promise<NotificationDeliveryOutboxRow | null> {
  const now = input?.now ?? new Date();
  const leaseExpiresAt = new Date(now.getTime() + Math.max(1, input?.leaseMs ?? NOTIFICATION_OUTBOX_LEASE_MS));
  const leaseToken = randomUUID();

  return db.transaction(async (tx) => {
    if (input?.serial) {
      // Only serialize the claim. The durable lease covers the network call, without an open transaction.
      await tx.execute(sql`select pg_advisory_xact_lock(58214, 2)`);
      const busy = await tx.execute(sql`select 1 from notification_delivery_outbox
        where state = 'leased' and lease_expires_at > ${now} limit 1`);
      if (busy.rows.length > 0) return null;
    }
    const candidate = await tx.execute<{ id: number | string }>(sql`
      select ${notificationDeliveryOutbox.id} as id
      from ${notificationDeliveryOutbox}
      where (
        (
          ${notificationDeliveryOutbox.state} = 'pending'
          and ${notificationDeliveryOutbox.availableAt} <= ${now}
        ) or (
          ${notificationDeliveryOutbox.state} = 'leased'
          and ${notificationDeliveryOutbox.leaseExpiresAt} <= ${now}
        )
      )
      and (${notificationDeliveryOutbox.transition} = 'reminder' or not exists (
        select 1
        from ${notificationDeliveryOutbox} predecessor
        where predecessor.notification_incident_id
                = ${notificationDeliveryOutbox.notificationIncidentId}
          and predecessor.channel = ${notificationDeliveryOutbox.channel}
          and predecessor.transition <> 'reminder'
          and predecessor.state in ('pending', 'leased')
          and (predecessor.transition_at, predecessor.id)
                < (${notificationDeliveryOutbox.transitionAt}, ${notificationDeliveryOutbox.id})
      ))
      order by ${notificationDeliveryOutbox.transitionAt} asc,
               ${notificationDeliveryOutbox.id} asc
      for update skip locked
      limit 1
    `);
    const candidateId = candidate.rows[0]?.id;
    if (candidateId === undefined) {
      return null;
    }

    const [leased] = await tx.update(notificationDeliveryOutbox)
      .set({
        state: "leased",
        leaseToken,
        leaseExpiresAt,
        updatedAt: now,
      })
      .where(eq(notificationDeliveryOutbox.id, Number(candidateId)))
      .returning();

    return leased ?? null;
  });
}

export async function suppressLeasedNotificationDelivery(
  db: Database,
  input: {
    outboxId: number;
    leaseToken: string;
    reason:
      | "notifications_disabled"
      | "sync_failure_alerts_disabled"
      | "ai_critical_alerts_disabled"
      | "already_recovered"
      | "no_matching_message"
      | "superseded"
      | "digest_only"
      | "test_realm";
    now?: Date;
  },
): Promise<NotificationDeliveryOutboxRow | null> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [suppressed] = await tx.update(notificationDeliveryOutbox)
      .set({
        state: "suppressed",
        suppressionReason: input.reason,
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: now,
      })
      .where(and(
        eq(notificationDeliveryOutbox.id, input.outboxId),
        eq(notificationDeliveryOutbox.state, "leased"),
        eq(notificationDeliveryOutbox.leaseToken, input.leaseToken),
      ))
      .returning();

    if (suppressed?.pagingPolicy === "sync_failure" && ["digest_only", "superseded", "already_recovered"].includes(input.reason)
      && (suppressed.transition === "opened" || suppressed.transition === "reopened")) {
      // The condition may qualify again while the old alarm is still latched.
      await tx.execute(sql`update notification_incident_paging set paged_resolved_at = ${now}
        where notification_incident_id = ${suppressed.notificationIncidentId}
          and paged_at = ${suppressed.createdAt} and paged_resolved_at is null`);
      await tx.execute(sql`update notification_incident_cycles set paged = false
        where notification_incident_id = ${suppressed.notificationIncidentId}
          and resolved_at is null`);
    }
    return suppressed ?? null;
  });
}

export async function settleNotificationDeliveryOutboxAttempt(
  db: Database,
  input: {
    outboxId: number;
    leaseToken: string;
    telegramCard?: NotificationTelegramCard;
    sentText?: string;
    editing?: boolean;
    delivery:
      | { status: "sent"; messageId: number | null }
      | { status: "failed"; error: string }
      | { status: "skipped"; error: string };
    now?: Date;
    retryDelayMs?: number;
  },
): Promise<NotificationDeliveryOutboxRow | null> {
  const now = input.now ?? new Date();

  return db.transaction(async (tx) => {
    const lockedResult = await tx.execute<{
      id: number | string;
      notificationIncidentId: number | string;
      transition: NotificationDeliveryTransition;
      attemptCount: number | string;
      maxAttempts: number | string;
    }>(sql`
      select ${notificationDeliveryOutbox.id} as id,
             ${notificationDeliveryOutbox.notificationIncidentId} as "notificationIncidentId",
             ${notificationDeliveryOutbox.transition} as transition,
             ${notificationDeliveryOutbox.attemptCount} as "attemptCount",
             ${notificationDeliveryOutbox.maxAttempts} as "maxAttempts"
      from ${notificationDeliveryOutbox}
      where ${notificationDeliveryOutbox.id} = ${input.outboxId}
        and ${notificationDeliveryOutbox.state} = 'leased'
        and ${notificationDeliveryOutbox.leaseToken} = ${input.leaseToken}
      for update
    `);
    const locked = lockedResult.rows[0];
    if (!locked) {
      return null;
    }

    const attemptCount = Number(locked.attemptCount) + 1;
    const maxAttempts = Number(locked.maxAttempts);
    const delivery = input.delivery;
    const delivered = delivery.status === "sent";
    // A deleted message must never turn into a standalone recovery or block future incidents for days.
    const exhausted = !delivered && attemptCount >= (input.editing ? Math.min(3, maxAttempts) : maxAttempts);
    const retryDelayMs = Math.max(
      0,
      input.retryDelayMs ?? Math.min(15 * 60_000, 60_000 * 2 ** (attemptCount - 1)),
    );
    const nextState: NotificationDeliveryOutboxState = delivered
      ? "delivered"
      : exhausted
        ? "exhausted"
        : "pending";
    const lastError = delivery.status === "sent" ? null : delivery.error;

    await tx.insert(telegramDeliveryAttempts).values({
      kind: locked.transition === "resolved"
        ? "incident_resolved"
        : locked.transition === "reminder" ? "incident_reminder" : "incident_opened",
      status: delivery.status,
      notificationIncidentId: Number(locked.notificationIncidentId),
      messageId: delivery.status === "sent" ? delivery.messageId : null,
      error: lastError,
    });

    const [updated] = await tx.update(notificationDeliveryOutbox)
      .set({
        state: nextState,
        ...(delivered && input.telegramCard ? { telegramCard: input.telegramCard } : {}),
        ...(delivered && input.sentText !== undefined ? { messageText: input.sentText } : {}),
        attemptCount,
        availableAt: delivered || exhausted
          ? now
          : new Date(now.getTime() + retryDelayMs),
        leaseToken: null,
        leaseExpiresAt: null,
        lastError,
        deliveredAt: delivered ? now : null,
        exhaustedAt: exhausted ? now : null,
        updatedAt: now,
      })
      .where(eq(notificationDeliveryOutbox.id, Number(locked.id)))
      .returning();

    return updated ?? null;
  });
}

/**
 * Д2: ends an outage. The delivery pass calls it on its first delivered row:
 * when no other row was delivered in the RELEASE_AFTER_SILENCE_MS before it,
 * every backed-off `sync_failure` row becomes due at once, so the alerts that
 * are still open go out in this pass or the next instead of each waiting out
 * its own backoff (up to the 15-minute ceiling). The silence condition sits
 * in the same statement, so there is at most one release per
 * RELEASE_AFTER_SILENCE_MS, and a row that fails after the channel is back
 * waits its ordinary backoff — together with the 15-minute ceiling that keeps
 * a row at ≤ 8 attempts an hour (ALERT_DELIVERY_MAX_ATTEMPTS). The AI critical
 * pair is never released: its own horizon (5 attempts, ≈ 15 min) would burn
 * in minutes. A row another transaction holds (the paging sweep settling its
 * page) is skipped, not waited for.
 */
export async function releaseNotificationDeliveryBackoff(
  db: Database,
  input: { now: Date; deliveredOutboxId: number },
): Promise<number> {
  const silentSince = new Date(input.now.getTime() - RELEASE_AFTER_SILENCE_MS);
  const released = await db.execute<{ id: number | string }>(sql`
    update ${notificationDeliveryOutbox}
       set available_at = ${input.now},
           updated_at = ${input.now}
     where id in (
       select backed_off.id
         from notification_delivery_outbox backed_off
        where backed_off.state = 'pending'
          and backed_off.paging_policy = 'sync_failure'
          and backed_off.attempt_count > 0
          and backed_off.available_at > ${input.now}
          and not exists (
            select 1
              from notification_delivery_outbox recent
             where recent.state = 'delivered'
               and recent.delivered_at > ${silentSince}
               and recent.id <> ${input.deliveredOutboxId}
          )
        for update of backed_off skip locked
     )
    returning id
  `);
  return released.rows.length;
}

export const MISSED_ALERT_ERROR = "Not delivered: the page resolved before Telegram accepted it";
export const MANUALLY_RESOLVED_ALERT_ERROR = "Not delivered: manually resolved from the dashboard";

export type UndeliveredPageSettlement =
  /** An opening reached Telegram, or the page has no outbox row (the 0205
   *  seed): the recovery is announced as usual. */
  | { outcome: "delivered" }
  /** Every opening was suppressed (alerts were off): settled silently. */
  | { outcome: "suppressed" }
  /** An opening is being sent right now: nothing was written; the next sweep
   *  decides once the send has settled. */
  | { outcome: "deferred" }
  | { outcome: "retired" };

/** Lock the opening before closing it. Never send a separate missed-alert summary.
 * Exhausted rows remain visible in the dashboard and the daily digest. */
export async function settleUndeliveredPage(
  tx: Database,
  input: {
    incidentId: number;
    pagedAt: Date;
    mode: "manual" | "digest";
    now: Date;
  },
): Promise<UndeliveredPageSettlement> {
  const { now } = input;
  // An opening already reported in a summary belongs to an earlier page.
  const locked = await tx.execute<{ id: number | string; state: NotificationDeliveryOutboxState }>(sql`
    select id, state
      from ${notificationDeliveryOutbox}
     where notification_incident_id = ${input.incidentId}
       and transition in ('opened', 'reopened')
       and created_at >= ${input.pagedAt}
       and reported_in_outbox_id is null
     order by id
     for update
  `);
  const openings = locked.rows.map((row) => ({ id: Number(row.id), state: row.state }));
  if (openings.length === 0 || openings.some((row) => row.state === "delivered")) {
    return { outcome: "delivered" };
  }
  if (openings.some((row) => row.state === "leased")) {
    return { outcome: "deferred" };
  }
  if (openings.every((row) => row.state === "suppressed")) {
    return { outcome: "suppressed" };
  }
  const pendingIds = openings.filter((row) => row.state === "pending").map((row) => row.id);
  if (pendingIds.length > 0) {
    await tx.update(notificationDeliveryOutbox)
      .set({
        state: "exhausted",
        availableAt: now,
        lastError: input.mode === "manual" ? MANUALLY_RESOLVED_ALERT_ERROR : MISSED_ALERT_ERROR,
        exhaustedAt: now,
        updatedAt: now,
      })
      .where(and(inArray(notificationDeliveryOutbox.id, pendingIds), eq(notificationDeliveryOutbox.state, "pending")));
  }
  return { outcome: "retired" };
}

/**
 * Д2: the digest's page counts — the `sync_failure` openings created since
 * `since` (suppressed ones were never meant to go out), by where they ended:
 * delivered, retired before delivery, and still in the queue. Edits are not new messages.
 */
export async function summarizeNotificationPageDelivery(
  db: Database,
  input: { since: Date },
): Promise<{ delivered: number; missed: number; queued: number }> {
  const result = await db.execute<{ delivered: number | string; missed: number | string; queued: number | string }>(sql`
    select count(*) filter (where state = 'delivered' and (telegram_card ->> 'edited') is distinct from 'true') as delivered,
           count(*) filter (where state = 'exhausted') as missed,
           count(*) filter (where state in ('pending', 'leased')) as queued
      from ${notificationDeliveryOutbox}
     where paging_policy = 'sync_failure'
       and transition in ('opened', 'reopened')
       and state <> 'suppressed'
       and created_at >= ${input.since}
  `);
  const row = result.rows[0];
  return {
    delivered: Number(row?.delivered ?? 0),
    missed: Number(row?.missed ?? 0),
    queued: Number(row?.queued ?? 0),
  };
}
