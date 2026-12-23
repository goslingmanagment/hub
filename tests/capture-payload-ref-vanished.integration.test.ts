// Decision #222: a capture whose catalog object is deleted between its two transactions.
//
//   1. A capture dedups onto an object nobody references: `putPayloadObject` hands back its reference, the CAS
//      transaction COMMITS, and the process pauses before inserting the envelopes.
//   2. Somebody deletes the object: body, location and catalog row.
//   3. The capture inserts its envelope. A pointer-only page writes NO inline body, so a stamped reference would be a
//      captured fact nobody can read, past a CHECK that only asks for a reference.
//
// The envelope writers hold `FOR KEY SHARE` on the object until their insert commits, and write the inline body when the
// object is gone: the captured fact is readable either way.

import { setTimeout as sleep } from "node:timers/promises";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  censusCapturePayloadDanglingRefs,
  createModel,
  createOnlyFansPage,
  insertObservation,
  insertRawPayload,
  putPayloadObject,
} from "@agency_hub_core/db";

import {
  getCaptureCasDualWriteCounters,
  resetCaptureCasDualWriteForTests,
} from "../apps/runtime/src/services/capture-cas-dual-write.ts";
import {
  loadObservationPayload,
  loadRawCaptureBody,
  resetCaptureCasReadForTests,
} from "../apps/runtime/src/services/payload-reader.ts";
import { persistRawPayload, retentionDate } from "../apps/runtime/src/services/sync/shared.ts";
import {
  resetIntegrationDatabase,
  startIntegrationTestDatabase,
  type StartedTestDatabase,
} from "./helpers/db.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";

const FAN = "555000555";
const CAPTURE_INSTANT = new Date("2026-08-14T10:00:00.000Z");
const BUCKET_MONTH = "2026-08-01";

let testDb: StartedTestDatabase | null = null;
let pageId = 0;

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
}, 120_000);

afterAll(async () => {
  await testDb?.stop();
});

afterEach(() => vi.useRealTimers());

beforeEach(async () => {
  resetCaptureCasDualWriteForTests();
  resetCaptureCasReadForTests();
  if (testDb) {
    await resetIntegrationDatabase(testDb.pool);
  }
  pageId = 0;
});

function appStub() {
  return {
    db: testDb!.db,
    pool: testDb!.pool,
    config: { telegramEnabled: false },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as never;
}

async function seedPage(label: string) {
  const model = await createModel(testDb!.db, { slug: `race-${label}`, name: label });
  const page = await createOnlyFansPage(testDb!.db, { modelId: model!.id, label: `race-${label}` });
  pageId = page!.id;
  return page!;
}

function body(note: string) {
  return { messages: [{ fromUser: { id: FAN }, text: note }], response: { total: 1 } };
}

/** Exactly what the capture seam does first: the CAS write, in its own
 *  transaction, which COMMITS before any envelope exists. */
async function casCommit(payload: unknown) {
  const stored = await putPayloadObject(testDb!.db, {
    representation: "canonical_json",
    json: payload,
    captureInstant: CAPTURE_INSTANT,
    lane: "platform_capture",
    platformAccountId: pageId,
  });
  return { bucketMonth: stored.bucketMonth, objectId: stored.objectId };
}

/** Somebody deletes the object: its body, its location and its catalog row. */
async function deleteObject(client: Pick<StartedTestDatabase["pool"], "query">, ref: { bucketMonth: string; objectId: number }) {
  for (const table of ["capture_json_hot_bodies", "capture_payload_locations", "capture_payload_objects"]) {
    const gone = await client.query(`delete from ${table} where bucket_month = $1::date and object_id = $2`, [ref.bucketMonth, ref.objectId]);
    expect(gone.rowCount, table).toBe(1);
  }
}

async function objectExists(objectId: number) {
  const rows = await testDb!.pool.query<{ n: string }>(
    `select count(*)::text as n from capture_payload_objects
     where bucket_month = $1::date and object_id = $2`,
    [BUCKET_MONTH, objectId],
  );
  return Number(rows.rows[0]?.n ?? 0) === 1;
}

async function observationRow(id: number) {
  const rows = await testDb!.pool.query<{
    payload: unknown;
    payload_object_id: string | null;
  }>(
    `select o.payload, o.payload_object_id::text as payload_object_id
     from observations o where o.id = $1`,
    [id],
  );
  return rows.rows[0]!;
}

async function rawPayloadRow(id: number) {
  const rows = await testDb!.pool.query<{
    response_payload: unknown;
    payload_object_id: string | null;
  }>(
    `select rp.response_payload, rp.payload_object_id::text as payload_object_id
     from sync_raw_payloads rp where rp.id = $1`,
    [id],
  );
  return rows.rows[0]!;
}

let observationSeq = 0;

/** The second half of a pointer-only capture: the envelope inserts, carrying the
 *  reference the CAS write handed back. */
async function insertEnvelopes(input: {
  payload: unknown;
  ref: { bucketMonth: string; objectId: number };
}) {
  observationSeq += 1;
  const raw = await insertRawPayload(testDb!.db, {
    platformAccountId: pageId,
    endpoint: "dm_messages",
    requestParams: {},
    responsePayload: input.payload,
    mapperVersion: "test-v1",
    payloadKind: "dm_messages",
    retainUntil: retentionDate(),
    payloadRef: input.ref,
    omitInlinePayload: true,
  });
  const observation = await insertObservation(testDb!.db, {
    source: "pull",
    producer: "sync:onlyfans:dm_messages",
    platform: "onlyfans",
    accountId: pageId,
    kind: "dm_messages",
    payload: input.payload,
    payloadHash: Buffer.alloc(32),
    idempotencyKey: `race:${observationSeq}`,
    payloadRef: input.ref,
    omitInlinePayload: true,
  });
  return { raw, observation };
}

describe("a capture whose catalog object is gone (#222)", () => {
  it("keeps a pointer-only fact readable when the object was deleted first", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }
    await seedPage("pointer-only");
    const payload = body("you up?");

    // The CAS transaction commits and the process pauses; the object goes.
    const ref = await casCommit(payload);
    await deleteObject(testDb.pool, ref);
    expect(await objectExists(ref.objectId)).toBe(false);

    // The capture resumes with a reference to a hole, and asks for the
    // pointer-only treatment: no inline body at all.
    const { raw, observation } = await insertEnvelopes({ payload, ref });
    expect(raw.payloadRefVanished).toBe(true);
    expect(observation.payloadRefVanished).toBe(true);

    // The reference was DROPPED and the inline body written instead — the
    // pre-G5 shape of a capture, which is always readable.
    const rawRow = await rawPayloadRow(raw.id);
    expect(rawRow.payload_object_id).toBeNull();
    expect(rawRow.response_payload).toEqual(payload);
    const obsRow = await observationRow(observation.observationId);
    expect(obsRow.payload_object_id).toBeNull();
    expect(obsRow.payload).toEqual(payload);

    // …and readable END TO END, through the real seam every reader goes through.
    expect((await loadRawCaptureBody(appStub(), raw.id))?.payload).toEqual(payload);
    expect(
      (await loadObservationPayload(appStub(), observation.observationId))?.payload,
    ).toEqual(payload);

    // No lie is left behind for the hourly job to find, either.
    expect((await censusCapturePayloadDanglingRefs(testDb.db)).dangling).toBe(0);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("runs the whole interleaving through the real capture seam, and the fact survives", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }
    // persistRawPayload takes new Date() for the CAS bucket. Keep it in the
    // fixture's month, otherwise September captures never dedup onto August's
    // object and this test stops exercising the race at the month boundary.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(CAPTURE_INSTANT);
    await seedPage("real-seam");
    const payload = body("through the seam");

    // `persistRawPayload` — the function every pull capture in the system goes
    // through — against a deletion not committed yet: the capture's CAS write
    // (plain reads) still DEDUPS onto the object, and its envelope insert then
    // waits for the row the deletion holds.
    const ref = await casCommit(payload);
    const deleting = await testDb.pool.connect();
    let capturing: ReturnType<typeof persistRawPayload>;
    try {
      await deleting.query("begin");
      await deleteObject(deleting, ref);

      capturing = persistRawPayload(testDb.db, {
        platformAccountId: pageId,
        endpoint: "dm_messages",
        requestParams: {},
        responsePayload: payload,
        mapperVersion: "test-v1",
        payloadKind: "dm_messages",
        retainUntil: retentionDate(),
      }, { platform: "onlyfans" });

      // Observe the actual barrier instead of guessing how fast the CI runner is.
      let blocked = false;
      for (let attempt = 0; attempt < 200 && !blocked; attempt++) {
        const activity = await testDb.pool.query<{ blocked: boolean }>(`
          select exists (select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
              and query ilike '%capture_payload_objects%' and query ilike '%for key share%') as blocked
        `);
        blocked = activity.rows[0]?.blocked === true;
        if (!blocked) await sleep(25);
      }
      expect(blocked, "capture must wait for the deletion").toBe(true);
    } finally {
      await deleting.query("commit");
      deleting.release();
    }
    const receipt = await capturing;

    // The capture completed, its reference was dropped, its body is inline, and
    // BOTH envelopes are readable end to end.
    expect(receipt.payloadRefVanished).toBe(true);
    expect(await objectExists(ref.objectId)).toBe(false);
    expect((await rawPayloadRow(receipt.id)).payload_object_id).toBeNull();
    expect((await loadRawCaptureBody(appStub(), receipt.id))?.payload).toEqual(payload);

    const observations = await testDb.pool.query<{ id: string; object_id: string | null }>(
      `select o.id::text as id, o.payload_object_id::text as object_id from observations o`,
    );
    expect(observations.rows).toHaveLength(1);
    expect(observations.rows[0]!.object_id).toBeNull();
    expect(
      (await loadObservationPayload(appStub(), Number(observations.rows[0]!.id)))?.payload,
    ).toEqual(payload);

    // The seam counted the race — once per envelope — and paged nothing: the
    // read/write paths own no alarm (#217), the hourly census does.
    expect(getCaptureCasDualWriteCounters().refVanished).toBe(2);
    expect((await censusCapturePayloadDanglingRefs(testDb.db)).dangling).toBe(0);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
