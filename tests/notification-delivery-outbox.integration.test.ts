import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ALERT_DELIVERY_MAX_ATTEMPTS,
  enqueueNotificationDeliveryOutbox,
  getNotificationDeliveryOutboxByIncident,
  getNotificationIncidentByKey,
  getTelegramSettings,
  leaseNotificationDeliveryOutbox,
  listDeliveryAttempts,
  openNotificationIncident,
  recoverAndResolveNotificationIncident,
  recoverAndResolveNotificationIncidents,
  updateTelegramSettings,
} from "@agency_hub_core/db";

import { runNotificationDeliveryOutbox } from "../apps/runtime/src/services/notification-delivery-outbox.ts";
import {
  resetIntegrationDatabase,
  startIntegrationTestDatabase,
  type StartedTestDatabase,
} from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";

let testDb: StartedTestDatabase | null = null;

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
}, 120_000);

afterAll(async () => {
  await testDb?.stop();
});

beforeEach(async (context) => {
  if (!testDb) {
    context.skip();
    return;
  }
  await resetIntegrationDatabase(testDb.pool);
});

async function enableCriticalPaging(db: StartedTestDatabase["db"]) {
  await getTelegramSettings(db);
  await updateTelegramSettings(db, {
    enabled: true,
    aiCriticalAlertsEnabled: true,
  });
}

const TIMEOUT = {
  status: "failed" as const,
  error: "Telegram API request timed out through the service proxy.",
};

/** A `sync_failure` row as the paging sweep enqueues it (Д2 horizon). */
async function syncFailureRow(db: StartedTestDatabase["db"], name: string, at: Date, incident = name) {
  const { incident: row } = await openNotificationIncident(db, {
    incidentKey: `proxy_failed:global:${incident}`,
    kind: "proxy_failed",
    platformAccountId: null,
    now: at,
  });
  return enqueueNotificationDeliveryOutbox(db, {
    notificationIncidentId: row.id,
    transition: "opened",
    transitionAt: at,
    request: {
      channel: "telegram",
      messageText: `🚨 ${name}`,
      pagingPolicy: "sync_failure",
      maxAttempts: ALERT_DELIVERY_MAX_ATTEMPTS,
    },
    now: at,
  });
}

async function outboxRow(id: number) {
  const { rows } = await testDb!.pool.query<{
    state: string;
    attempt_count: number;
    available_at: Date;
    delivered_at: Date | null;
  }>("select state, attempt_count, available_at, delivered_at from notification_delivery_outbox where id = $1", [id]);
  return rows[0]!;
}

function criticalOutbox(messageText: string, maxAttempts = 5) {
  return {
    channel: "telegram" as const,
    messageText,
    pagingPolicy: "ai_critical" as const,
    maxAttempts,
  };
}

describe("durable notification delivery outbox", () => {
  it("rolls back the incident transition when its outbox insert fails", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }

    const incidentKey = "ai_provider_failed:global:atomicity-fixture";
    await expect(openNotificationIncident(testDb.db, {
      incidentKey,
      kind: "ai_provider_failed",
      platformAccountId: null,
      outbox: {
        channel: "telegram",
        messageText: "fixture",
        // Deliberately violate the database check after the incident insert;
        // the test proves both writes share one transaction.
        pagingPolicy: "invalid-fixture" as never,
      },
    })).rejects.toThrow();

    expect(await getNotificationIncidentByKey(testDb.db, incidentKey)).toBeNull();
    const outboxCount = await testDb.pool.query<{ count: number }>(
      "select count(*)::int as count from notification_delivery_outbox",
    );
    expect(outboxCount.rows[0]?.count).toBe(0);
  });

  it("batch resolve: tombstones every key, resolves only open latches seen at or before the recovery", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }

    const recoveredAt = new Date("2026-11-10T12:00:00Z");
    const older = "golden_signal_lag:global:batch-older";
    const newer = "golden_signal_lag:global:batch-newer";
    const absent = "golden_signal_lag:global:batch-absent";
    for (const [incidentKey, at] of [[older, "2026-11-10T11:59:00Z"], [newer, "2026-11-10T12:00:01Z"]] as const) {
      await openNotificationIncident(testDb.db, {
        incidentKey,
        kind: "golden_signal_lag",
        platformAccountId: null,
        now: new Date(at),
      });
    }
    // An older tombstone advances; a newer one is kept (greatest).
    await testDb.pool.query(
      `insert into notification_incident_recoveries (incident_key, recovered_at, metadata, updated_at)
       values ($1, '2026-11-10T13:00:00Z', '{}', now())`,
      [newer],
    );

    const resolved = await recoverAndResolveNotificationIncidents(testDb.db, {
      incidentKeys: [older, newer, absent, older],
      recoveredAt,
      metadata: { pageLabel: null },
    });

    expect(resolved.map((row) => row.incidentKey)).toEqual([older]);
    expect(await getNotificationIncidentByKey(testDb.db, older)).toMatchObject({
      status: "resolved",
      resolvedAt: recoveredAt,
      lastSeenAt: recoveredAt,
    });
    expect(await getNotificationIncidentByKey(testDb.db, newer)).toMatchObject({ status: "open", resolvedAt: null });
    expect(await getNotificationIncidentByKey(testDb.db, absent)).toBeNull();
    const tombstones = await testDb.pool.query<{ incident_key: string; recovered_at: Date }>(
      "select incident_key, recovered_at from notification_incident_recoveries order by incident_key",
    );
    expect(tombstones.rows.map((row) => [row.incident_key, row.recovered_at.toISOString()])).toEqual([
      [absent, recoveredAt.toISOString()],
      [newer, "2026-11-10T13:00:00.000Z"],
      [older, recoveredAt.toISOString()],
    ]);
    const outboxCount = await testDb.pool.query<{ count: number }>(
      "select count(*)::int as count from notification_delivery_outbox",
    );
    expect(outboxCount.rows[0]?.count).toBe(0);
  });

  it("dedupes a transition and recovers a lease crash before send exactly once", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }

    await enableCriticalPaging(testDb.db);
    const transitionAt = new Date("2026-07-24T11:00:00.000Z");
    const incidentKey = "ai_provider_failed:global:anthropic";
    const opened = await openNotificationIncident(testDb.db, {
      incidentKey,
      kind: "ai_provider_failed",
      platformAccountId: null,
      errorCode: "provider_failed",
      errorSummary: "Provider generation failed",
      now: transitionAt,
      outbox: criticalOutbox("AI provider generation failed"),
    });
    const duplicate = await openNotificationIncident(testDb.db, {
      incidentKey,
      kind: "ai_provider_failed",
      platformAccountId: null,
      errorCode: "provider_failed",
      errorSummary: "Provider generation failed",
      now: transitionAt,
      outbox: criticalOutbox("AI provider generation failed"),
    });
    expect(duplicate.transition).toBe("existing");

    const rows = await getNotificationDeliveryOutboxByIncident(testDb.db, opened.incident.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toBe("pending");

    // Simulate process death after the durable row was leased, before the
    // sender was called or an attempt was journaled.
    const abandonedLease = await leaseNotificationDeliveryOutbox(testDb.db, {
      now: transitionAt,
      leaseMs: 1_000,
    });
    expect(abandonedLease?.id).toBe(rows[0]?.id);
    expect(await listDeliveryAttempts(testDb.db)).toEqual([]);

    const sender = vi.fn(async () => ({
      status: "sent" as const,
      chatId: "123",
      messageId: 77,
    }));
    const app = createTestAppContext(testDb);
    const recovered = await runNotificationDeliveryOutbox(app, {
      now: new Date(transitionAt.getTime() + 1_001),
      maxRows: 1,
      sender,
    });

    expect(recovered).toMatchObject({
      leased: 1,
      delivered: 1,
      retrying: 0,
      exhausted: 0,
    });
    expect(sender).toHaveBeenCalledTimes(1);
    expect(sender).toHaveBeenCalledWith({
      text: expect.any(String),
      idempotencyKey: rows[0]?.idempotencyKey,
    });

    const delivered = await getNotificationDeliveryOutboxByIncident(testDb.db, opened.incident.id);
    expect(delivered[0]).toMatchObject({
      state: "delivered",
      attemptCount: 1,
      lastError: null,
    });
    expect(await listDeliveryAttempts(testDb.db)).toEqual([
      expect.objectContaining({
        kind: "incident_opened",
        status: "sent",
        notificationIncidentId: opened.incident.id,
        messageId: 77,
      }),
    ]);

    await runNotificationDeliveryOutbox(app, {
      now: new Date(transitionAt.getTime() + 2_000),
      maxRows: 1,
      sender,
    });
    expect(sender).toHaveBeenCalledTimes(1);
  });

  it("rechecks before delivery and only edits the opening accepted for the current target", async (context) => {
    if (!testDb) return context.skip();
    await enableCriticalPaging(testDb.db);
    const app = createTestAppContext(testDb);
    const sender = vi.fn(async () => ({ status: "sent" as const, chatId: "123", messageId: 55 }));
    const at = (second: number) => new Date(Date.UTC(2026, 11, 12, 12, 0, second));
    const incidentKey = "ai_provider_billing:global:anthropic";
    const open = (second: number) => openNotificationIncident(app.db, {
      incidentKey, kind: "ai_provider_billing", platformAccountId: null, now: at(second), outbox: criticalOutbox("opening"),
    });
    const close = (second: number) => recoverAndResolveNotificationIncident(app.db, {
      incidentKey, recoveredAt: at(second), processedAt: at(second), outbox: criticalOutbox("closing"),
    });
    await open(0);
    await close(1);
    expect((await runNotificationDeliveryOutbox(app, { now: at(2), sender })).suppressed).toBe(2);
    expect(sender).not.toHaveBeenCalled();
    await open(3);
    await runNotificationDeliveryOutbox(app, { now: at(4), sender });
    await close(5);
    await runNotificationDeliveryOutbox(app, { now: at(6), sender });
    expect(sender).toHaveBeenCalledTimes(2);
    expect(sender).toHaveBeenNthCalledWith(2, expect.objectContaining({ editMessageId: 55 }));
  });

  it("records every failed attempt and enters explicit exhaustion", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }

    await enableCriticalPaging(testDb.db);
    const transitionAt = new Date("2026-07-24T12:00:00.000Z");
    const opened = await openNotificationIncident(testDb.db, {
      incidentKey: "ai_provider_failed:global:openrouter",
      kind: "ai_provider_failed",
      platformAccountId: null,
      errorCode: "provider_failed",
      errorSummary: "Provider generation failed",
      now: transitionAt,
      outbox: criticalOutbox("AI provider generation failed", 2),
    });
    const app = createTestAppContext(testDb);
    const sender = vi.fn(async () => ({
      status: "failed" as const,
      error: "Telegram unavailable",
    }));

    await runNotificationDeliveryOutbox(app, {
      now: transitionAt,
      maxRows: 1,
      retryDelayMs: 1_000,
      sender,
    });
    await runNotificationDeliveryOutbox(app, {
      now: new Date(transitionAt.getTime() + 1_000),
      maxRows: 1,
      retryDelayMs: 1_000,
      sender,
    });

    const outbox = await getNotificationDeliveryOutboxByIncident(testDb.db, opened.incident.id);
    expect(outbox[0]).toMatchObject({
      state: "exhausted",
      attemptCount: 2,
      lastError: "Telegram unavailable",
    });
    const attempts = await listDeliveryAttempts(testDb.db);
    expect(attempts).toHaveLength(2);
    expect(attempts.every((attempt) => attempt.status === "failed")).toBe(true);
  });

  // Д2: a pass used to go on through every due row while Telegram was down —
  // ~40 s a failed send, older rows burning their attempts and newer ones
  // never reached. The first send that does not go through ends the pass.
  it("stops the pass at the first failed send and leaves the other due rows untouched", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }

    await getTelegramSettings(testDb.db);
    const app = createTestAppContext(testDb);
    const at = new Date("2026-10-05T15:30:00.000Z");
    const rows = [
      await syncFailureRow(testDb.db, "socket", at),
      await syncFailureRow(testDb.db, "stopped", new Date(at.getTime() + 1_000)),
      await syncFailureRow(testDb.db, "freshness", new Date(at.getTime() + 2_000)),
    ];
    const sender = vi.fn(async () => TIMEOUT);

    const pass = await runNotificationDeliveryOutbox(app, { now: new Date(at.getTime() + 3_000), sender });

    expect(sender).toHaveBeenCalledTimes(1);
    expect(pass).toMatchObject({ leased: 1, retrying: 1, delivered: 0, stoppedOnFailure: true });
    expect(await outboxRow(rows[0]!.id)).toMatchObject({ state: "pending", attempt_count: 1 });
    for (const row of rows.slice(1)) {
      expect(await outboxRow(row.id)).toMatchObject({ state: "pending", attempt_count: 0 });
    }
    expect(await listDeliveryAttempts(testDb.db)).toHaveLength(1);
  });
});
