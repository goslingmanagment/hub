import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  consumeSyncMediaHandoff,
  createFanslyPage,
  createModel,
  deleteExpiredSyncEngineTelemetry,
  deleteExpiredSyncMediaHandoff,
  ensureSyncPage,
  storeSyncMediaHandoff,
  type Database,
} from "@agency_hub_core/db";

import {
  resetIntegrationDatabase,
  startIntegrationTestDatabase,
  type StartedTestDatabase,
} from "./helpers/db.ts";

// The Fansly Sync Engine's own state that expires: the media handoff buffer (0234) and the nightly telemetry
// retention (0228).

let testDb: StartedTestDatabase | null = null;

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
}, 120_000);

afterAll(async () => {
  await testDb?.stop();
});

beforeEach(async () => {
  if (testDb) await resetIntegrationDatabase(testDb.pool);
});

function db(): Database {
  return testDb!.db as unknown as Database;
}

async function query<T extends Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> {
  return (await testDb!.pool.query<T>(text, values)).rows;
}

async function seedPage(label: string): Promise<number> {
  const model = await createModel(db(), { slug: `model-${label}`, name: label });
  const page = await createFanslyPage(db(), { modelId: model!.id, label });
  await ensureSyncPage(db(), { pageId: page!.id });
  return page!.id;
}

/** jsonb columns get their JSON text; Dates and scalars pass through. */
function sqlValue(value: unknown): unknown {
  return value !== null && typeof value === "object" && !(value instanceof Date) ? JSON.stringify(value) : value;
}

async function insertWork(pageId: number, fields: Record<string, unknown>): Promise<number> {
  const row = {
    page_id: pageId,
    resource: "dm-messages.head",
    subject: "",
    kind: "trigger",
    class: "urgent",
    ...fields,
  };
  const columns = Object.keys(row);
  const values = Object.values(row).map(sqlValue);
  const rows = await query<{ id: string }>(
    `insert into sync_work (${columns.join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")}) returning id::text`,
    values,
  );
  return Number(rows[0]!.id);
}

async function insertAttempt(pageId: number, fields: Record<string, unknown>): Promise<number> {
  const row = {
    page_id: pageId,
    resource: "dm-messages.head",
    subject: "",
    class: "urgent",
    owner_generation: 1,
    setting_ms: 2_000,
    jitter_u: 0.1,
    pause_ms: 2_200,
    operation: "messages.page",
    request: { path: "/api/v1/message", query: {} },
    ...fields,
  };
  const columns = Object.keys(row);
  const values = Object.values(row).map(sqlValue);
  const rows = await query<{ id: string }>(
    `insert into sync_attempts (${columns.join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")}) returning id::text`,
    values,
  );
  return Number(rows[0]!.id);
}

const DAY_MS = 24 * 60 * 60 * 1000;

async function insertDescription(pageId: number, ref: string): Promise<number> {
  const rows = await query<{ id: string }>(
    `insert into ai_media_descriptions (page_id, platform, media_ref, variant, media_kind, sender_role, status)
     values ($1, 'fansly', $2, 'full', 'photo', 'model', 'pending') returning id::text`,
    [pageId, ref],
  );
  return Number(rows[0]!.id);
}

describe("the media handoff buffer (0234, owner decision №17)", () => {
  it("stores bytes for a description that exists, hands them over once, and expires what nobody consumed", async (context) => {
    if (!testDb) return context.skip();
    const pageId = await seedPage("handoff");
    const description = await insertDescription(pageId, "m-1");
    const bytes = Buffer.from([0xff, 0xd8, 0x00, 0x01]);
    const stored = await storeSyncMediaHandoff(db(), { pageId, descriptionId: description, workId: 7, contentType: "image/jpeg", bytes });
    expect(stored).toMatchObject({ byteCount: 4 });
    expect(stored!.expiresAt.getTime() - Date.now()).toBeGreaterThan(DAY_MS - 60_000);
    // Nothing for a description that is gone (or another page's).
    expect(await storeSyncMediaHandoff(db(), { pageId, descriptionId: description + 999, workId: 7, contentType: null, bytes })).toBeNull();
    // Another description's read finds nothing; the right one consumes it once.
    expect(await consumeSyncMediaHandoff(db(), { pageId, descriptionId: description + 1, handoffId: stored!.id })).toBeNull();
    expect(await consumeSyncMediaHandoff(db(), { pageId, descriptionId: description, handoffId: stored!.id }))
      .toMatchObject({ bytes, contentType: "image/jpeg" });
    expect(await consumeSyncMediaHandoff(db(), { pageId, descriptionId: description, handoffId: stored!.id })).toBeNull();

    const fresh = await storeSyncMediaHandoff(db(), { pageId, descriptionId: description, workId: 8, contentType: null, bytes });
    const stale = await storeSyncMediaHandoff(db(), { pageId, descriptionId: description, workId: 9, contentType: null, bytes });
    await query("update sync_media_handoff set created_at = created_at - interval '2 days', expires_at = expires_at - interval '2 days' where id = $1", [stale!.id]);
    expect(await consumeSyncMediaHandoff(db(), { pageId, descriptionId: description, handoffId: stale!.id })).toBeNull();
    expect(await deleteExpiredSyncMediaHandoff(db())).toBe(1);
    expect((await query<{ id: string }>("select id::text from sync_media_handoff")).map((row) => Number(row.id))).toEqual([fresh!.id]);
  });
});

describe("engine telemetry retention", () => {
  it("expires closed work and terminal non-evidence attempts, keeping open, evidence and unfinished rows", async (context) => {
    if (!testDb) return context.skip();
    const pageId = await seedPage("retention");
    const old = new Date(Date.now() - 40 * DAY_MS);
    const recent = new Date(Date.now() - DAY_MS);
    const work = {
      oldDone: await insertWork(pageId, { subject: "a", state: "done", closed_at: old, created_at: old }),
      oldSuperseded: await insertWork(pageId, { subject: "b", shadow: true, state: "superseded", closed_at: old }),
      recentDone: await insertWork(pageId, { subject: "c", state: "done", closed_at: recent }),
      oldOpen: await insertWork(pageId, { subject: "d", created_at: old, due_at: old }),
      oldQuarantined: await insertWork(pageId, { subject: "e", state: "quarantined", created_at: old }),
      oldRunning: await insertWork(pageId, { subject: "f", state: "running", created_at: old }),
    };
    const attempts = {
      oldResponse: await insertAttempt(pageId, { admitted_at: old, completed_at: old, outcome: "response", apply_state: "applied" }),
      oldShadow: await insertAttempt(pageId, {
        shadow: true, admitted_at: old, completed_at: old, outcome: "shadow", send_mark: "shadow", apply_state: "skipped",
      }),
      oldAborted: await insertAttempt(pageId, { admitted_at: old, completed_at: old, outcome: "aborted_before_send" }),
      oldEvidence: await insertAttempt(pageId, {
        admitted_at: old, completed_at: old, outcome: "response", apply_state: "applied", evidence: true,
      }),
      oldAdmitted: await insertAttempt(pageId, { admitted_at: old }),
      oldSent: await insertAttempt(pageId, { admitted_at: old, outcome: "sent", sent_at: old }),
      oldCaptured: await insertAttempt(pageId, {
        admitted_at: old, completed_at: old, outcome: "response", apply_state: "captured",
        observation_id: 1, observation_received_at: old,
      }),
      oldDeferred: await insertAttempt(pageId, { admitted_at: old, completed_at: old, outcome: "response", apply_state: "deferred" }),
      oldQuarantined: await insertAttempt(pageId, { admitted_at: old, completed_at: old, outcome: "response", apply_state: "quarantined" }),
      lateCompletion: await insertAttempt(pageId, { admitted_at: old, completed_at: recent, outcome: "unknown" }),
      recent: await insertAttempt(pageId, { admitted_at: recent, completed_at: recent, outcome: "response", apply_state: "applied" }),
    };
    const cutoff = new Date(Date.now() - 30 * DAY_MS);

    const starved = await deleteExpiredSyncEngineTelemetry(db(), cutoff, { budgetMs: 0 });
    expect(starved).toMatchObject({ deletedWork: 0, deletedAttempts: 0, budgetExhausted: true });

    const result = await deleteExpiredSyncEngineTelemetry(db(), cutoff, { batchRows: 1 });
    expect(result).toMatchObject({ deletedWork: 2, deletedAttempts: 3, budgetExhausted: false });
    expect(result.steps.map((step) => [step.table, step.batches])).toEqual([["sync_work", 3], ["sync_attempts", 4]]);

    const leftWork = new Set((await query<{ id: string }>("select id::text from sync_work")).map((row) => Number(row.id)));
    expect([...leftWork].sort((a, b) => a - b)).toEqual(
      [work.recentDone, work.oldOpen, work.oldQuarantined, work.oldRunning].sort((a, b) => a - b),
    );
    const leftAttempts = new Set((await query<{ id: string }>("select id::text from sync_attempts")).map((row) => Number(row.id)));
    expect([...leftAttempts].sort((a, b) => a - b)).toEqual([
      attempts.oldEvidence, attempts.oldAdmitted, attempts.oldSent, attempts.oldCaptured, attempts.oldDeferred,
      attempts.oldQuarantined, attempts.lateCompletion, attempts.recent,
    ].sort((a, b) => a - b));
  });
});
