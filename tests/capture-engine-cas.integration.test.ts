// Disk plan phase 3, end to end: the Sync Engine's capture writes a `hot_zstd` catalog copy behind the live
// settings, the payload seam serves the same JSON from it, and `capture:verify-engine-cas` proves it — and
// catches a tampered frame and turns the writer off.
//
// The engine is the real one (a test actor on a seeded page, `tipgoals.account` answered by a scripted
// transport), and so are the settings (config_settings rows read through the effective-config source), the
// catalog, the reader and the verifier.

import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  getConfigOverride,
  insertOpsMetricSamples,
  setConfigOverride,
  upsertDemand,
  type Database,
} from "@agency_hub_core/db";
import type { AppConfig } from "@agency_hub_core/shared";

import {
  getCaptureEngineCasCounters,
  prepareCaptureEngineCas,
  resetCaptureEngineCasForTests,
} from "../apps/runtime/src/services/capture-engine-cas.ts";
import {
  CAPTURE_ENGINE_CAS_VERIFY_SUBKEY,
  runCaptureEngineCasVerify,
} from "../apps/runtime/src/services/capture-engine-cas-verify.ts";
import {
  drainCaptureCasHotZstdFallbackDelta,
  getCaptureCasReadCounters,
  loadObservationPayload,
  resetCaptureCasReadForTests,
} from "../apps/runtime/src/services/payload-reader.ts";
import { createEffectiveConfigSettingsSource } from "../apps/runtime/src/sync/engine/ports.ts";
import type { ResourceModule } from "../apps/runtime/src/sync/engine/resource.ts";
import {
  resetIntegrationDatabase,
  startIntegrationTestDatabase,
  type StartedTestDatabase,
} from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import {
  countRows,
  makeTestActor,
  okResponse,
  pollsRequest,
  ScriptedLiveTransport,
  seedSyncPage,
  testConfig,
  testRegistry,
  testSpec,
  waitFor,
} from "./helpers/sync-engine-host.ts";

let testDb: StartedTestDatabase | null = null;
let config: AppConfig;

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
  if (testDb) config = testConfig(testDb.connectionString);
}, 120_000);

afterAll(async () => {
  await testDb?.stop();
});

beforeEach(async () => {
  resetCaptureEngineCasForTests();
  resetCaptureCasReadForTests();
  if (testDb) await resetIntegrationDatabase(testDb.pool);
});

function db(): Database {
  return testDb!.db as unknown as Database;
}

const TIPGOALS = "test.tipgoals";
const POLLS = "test.polls";

function registry() {
  const tipgoals: ResourceModule = {
    plan: async () => ({ kind: "request", request: { spec: "tipgoals.account", params: {} } }),
    apply: async () => ({ work: { satisfiesRevision: true, close: "done" }, followups: [] }),
  };
  const polls: ResourceModule = {
    plan: async () => ({ kind: "request", request: pollsRequest }),
    apply: async () => ({ work: { satisfiesRevision: true, close: "done" }, followups: [] }),
  };
  return testRegistry([testSpec(TIPGOALS, tipgoals), testSpec(POLLS, polls)]);
}

/** Over 4 KiB, and zstd shrinks it a lot. */
function goals(tag: string) {
  return {
    tipGoals: Array.from({ length: 80 }, (_, i) => ({
      id: `${tag}-${1_000 + i}`,
      label: "a goal the fans can tip towards",
      goalAmount: 50_000 + i,
      currentAmount: i * 10,
    })),
  };
}

async function setSetting(key: string, value: string): Promise<void> {
  await setConfigOverride(db(), { key, value, userId: null, note: "test", groupId: randomUUID() });
  // Every capture of the next run reads the settings afresh.
  resetCaptureEngineCasForTests();
}

interface JournalRow {
  id: string;
  kind: string;
  payload: unknown;
  inline_null: boolean;
  payload_hash: Buffer;
  bucket: string | null;
  object_id: string | null;
  tier: string | null;
  zstd: boolean;
  jsonb: boolean;
}

/** One trigger of `resource` on the page, answered with `response`, run to done; its observation. */
async function captureOnce(pageId: number, resource: string, response: unknown, kind: string): Promise<JournalRow> {
  const before = await countRows(testDb!.pool, "select count(*)::int as n from observations where kind = $1", [kind]);
  await upsertDemand(db(), { pageId, resource, kind: "trigger", class: "urgent" });
  const transport = new ScriptedLiveTransport();
  transport.respond = () => okResponse(response);
  const { actor, stop, abort } = await makeTestActor({
    db: db(),
    pageId,
    registry: registry(),
    transport,
    settings: createEffectiveConfigSettingsSource(db(), config),
  });
  const run = actor.run({ stop: stop.signal, abort: abort.signal });
  try {
    await waitFor(async () => {
      const journaled = await countRows(testDb!.pool, "select count(*)::int as n from observations where kind = $1", [kind]);
      const pending = await countRows(testDb!.pool,
        "select count(*)::int as n from sync_attempts where outcome in ('admitted','sent') or apply_state in ('captured','deferred')");
      return journaled > before && pending === 0 ? true : null;
    }, 20_000, `the ${kind} capture`);
  } finally {
    stop.abort();
    await run;
  }
  const result = await testDb!.pool.query<JournalRow>(`
    select o.id::text as id, o.kind, o.payload, (o.payload is null) as inline_null, o.payload_hash,
           to_char(o.payload_bucket_month, 'YYYY-MM-DD') as bucket, o.payload_object_id::text as object_id,
           l.storage_tier as tier,
           exists (select 1 from capture_json_zstd_bodies z
                    where z.bucket_month = o.payload_bucket_month and z.object_id = o.payload_object_id) as zstd,
           exists (select 1 from capture_json_hot_bodies j
                    where j.bucket_month = o.payload_bucket_month and j.object_id = o.payload_object_id) as jsonb
      from observations o
      left join capture_payload_locations l
        on l.bucket_month = o.payload_bucket_month and l.object_id = o.payload_object_id
     where o.kind = $1 and o.account_id = $2
     order by o.id desc limit 1`, [kind, pageId]);
  return result.rows[0]!;
}

function appContext() {
  return createTestAppContext(testDb!);
}

describe("the Sync Engine's compressed catalog copy", () => {
  it("off: inline only, and not one catalog row", async (context) => {
    if (!testDb) return context.skip();
    const { pageId } = await seedSyncPage({ db: db(), pool: testDb.pool }, { mode: "live", guard: "fansly_sync_engine" });
    const row = await captureOnce(pageId, TIPGOALS, goals("off"), "account_tip_goals");
    expect(row).toMatchObject({ inline_null: false, object_id: null });
    expect(await countRows(testDb.pool, "select count(*)::int as n from capture_payload_objects")).toBe(0);
    expect(getCaptureEngineCasCounters().engineCasAttempted).toBe(0);
  });

  it("dual then pointer_only: one zstd frame, the same hash, the same JSON through the seam, proved by the verifier", async (context) => {
    if (!testDb) return context.skip();
    const { pageId } = await seedSyncPage({ db: db(), pool: testDb.pool }, { mode: "live", guard: "fansly_sync_engine" });
    const off = await captureOnce(pageId, TIPGOALS, goals("same"), "account_tip_goals");

    await setSetting("captureEngineCasMode", "dual");
    await setSetting("captureEngineCasPages", String(pageId));
    const dual = await captureOnce(pageId, TIPGOALS, goals("same"), "account_tip_goals");
    expect(dual).toMatchObject({ inline_null: false, tier: "hot_zstd", zstd: true, jsonb: false });
    expect(dual.object_id).not.toBeNull();
    // The hash of the journaled object, whichever way its bytes are stored.
    expect(dual.payload_hash.equals(off.payload_hash)).toBe(true);
    expect(JSON.stringify(dual.payload)).toBe(JSON.stringify(off.payload));

    const servedDual = await loadObservationPayload(appContext(), Number(dual.id));
    expect(JSON.stringify(servedDual?.payload)).toBe(JSON.stringify(dual.payload));
    expect(getCaptureCasReadCounters()).toMatchObject({ served: 1, servedHotZstd: 1, serveFellBackHotZstd: 0 });

    await setSetting("captureEngineCasMode", "pointer_only");
    const pointer = await captureOnce(pageId, TIPGOALS, goals("same"), "account_tip_goals");
    expect(pointer).toMatchObject({ inline_null: true, tier: "hot_zstd", zstd: true, jsonb: false });
    // The same content in the same month dedups onto the dual row's object.
    expect(pointer.object_id).toBe(dual.object_id);
    expect(pointer.payload_hash.equals(off.payload_hash)).toBe(true);
    const servedPointer = await loadObservationPayload(appContext(), Number(pointer.id));
    expect(JSON.stringify(servedPointer?.payload)).toBe(JSON.stringify(off.payload));
    // Counted since the last settings change (`setSetting` resets the counters with the cache).
    expect(getCaptureEngineCasCounters()).toMatchObject({ engineCasStoredZstd: 1, engineCasPointerOnly: 1 });

    const verified = await runCaptureEngineCasVerify(appContext(), {
      from: new Date(Date.now() - 3_600_000),
      to: new Date(Date.now() + 60_000),
    });
    expect(verified.verdict).toBe("ok");
    expect(verified.overall).toMatchObject({
      totalInScope: 3,
      inlineOnly: 1,
      hotZstdMatched: 1,
      pointerOnlyProved: 1,
      hotZstdMismatch: 0,
      hotZstdCorrupt: 0,
      hotZstdMissing: 0,
      serveFellBackHotZstd: 0,
    });
    expect(verified.perPage[String(pageId)]?.hotZstdMatched).toBe(1);
    expect(verified.perKind.account_tip_goals?.totalInScope).toBe(3);
  });

  it("writes nothing for another page or a kind outside the list", async (context) => {
    if (!testDb) return context.skip();
    const { pageId } = await seedSyncPage({ db: db(), pool: testDb.pool }, { mode: "live", guard: "fansly_sync_engine" });
    await setSetting("captureEngineCasMode", "pointer_only");
    await setSetting("captureEngineCasPages", String(pageId + 1_000));
    const elsewhere = await captureOnce(pageId, TIPGOALS, goals("elsewhere"), "account_tip_goals");
    expect(elsewhere).toMatchObject({ inline_null: false, object_id: null });

    await setSetting("captureEngineCasPages", "*");
    const polls = await captureOnce(pageId, POLLS, { polls: goals("polls").tipGoals }, "polls");
    expect(polls).toMatchObject({ inline_null: false, object_id: null });
    expect(await countRows(testDb.pool, "select count(*)::int as n from capture_payload_objects")).toBe(0);
  });

  it("falls open to inline when the catalog write fails, and the capture still commits", async (context) => {
    if (!testDb) return context.skip();
    const { pageId } = await seedSyncPage({ db: db(), pool: testDb.pool }, { mode: "live", guard: "fansly_sync_engine" });
    await setSetting("captureEngineCasMode", "pointer_only");
    await setSetting("captureEngineCasPages", "*");
    await testDb.pool.query(`
      create or replace function test_refuse_catalog() returns trigger language plpgsql as $$
      begin raise exception 'catalog refused for the test'; end $$;
      create trigger test_refuse_catalog before insert on capture_payload_objects
        for each row execute function test_refuse_catalog();
    `);
    try {
      const row = await captureOnce(pageId, TIPGOALS, goals("broken"), "account_tip_goals");
      expect(row).toMatchObject({ inline_null: false, object_id: null });
      expect(getCaptureEngineCasCounters()).toMatchObject({ engineCasFailedInline: 1, engineCasPointerOnly: 0 });
    } finally {
      await testDb.pool.query(`
        drop trigger if exists test_refuse_catalog on capture_payload_objects;
        drop function if exists test_refuse_catalog();
      `);
    }
  });

  it("refuses U+0000 before any catalog statement, with no database error", async (context) => {
    if (!testDb) return context.skip();
    const { pageId } = await seedSyncPage({ db: db(), pool: testDb.pool }, { mode: "live", guard: "fansly_sync_engine" });
    await setSetting("captureEngineCasMode", "dual");
    await setSetting("captureEngineCasPages", "*");
    const write = await prepareCaptureEngineCas(db(), {
      pageId,
      kind: "account_tip_goals",
      payload: { ...goals("nul"), note: "a\u0000b" },
    }, { settings: createEffectiveConfigSettingsSource(db(), config) });
    expect(write).toBeNull();
    expect(getCaptureEngineCasCounters().engineCasRefusedBy.postgres_unstorable).toBe(1);
    expect(await countRows(testDb.pool, "select count(*)::int as n from capture_payload_objects")).toBe(0);
  });

  it("the verifier catches a tampered frame and turns the writer off", async (context) => {
    if (!testDb) return context.skip();
    const { pageId } = await seedSyncPage({ db: db(), pool: testDb.pool }, { mode: "live", guard: "fansly_sync_engine" });
    await setSetting("captureEngineCasMode", "dual");
    await setSetting("captureEngineCasPages", "*");
    const dual = await captureOnce(pageId, TIPGOALS, goals("tamper"), "account_tip_goals");
    expect(dual.tier).toBe("hot_zstd");
    // One flipped byte inside the frame: zstd's checksum or the sha256 must catch it.
    await testDb.pool.query(`
      update capture_json_zstd_bodies
         set body = overlay(body placing decode(lpad(to_hex(get_byte(body, length(body) - 6) # 255), 2, '0'), 'hex')
                            from length(body) - 5 for 1)
       where bucket_month = $1::date and object_id = $2`, [dual.bucket, dual.object_id]);

    const readOnly = await runCaptureEngineCasVerify(appContext(), {
      from: new Date(Date.now() - 3_600_000),
      to: new Date(Date.now() + 60_000),
    });
    expect(readOnly).toMatchObject({ verdict: "failed", autoDisabled: false });
    expect(readOnly.overall.hotZstdCorrupt).toBe(1);
    expect((await getConfigOverride(db(), "captureEngineCasMode"))?.value).toBe("dual");

    const disabling = await runCaptureEngineCasVerify(appContext(), {
      from: new Date(Date.now() - 3_600_000),
      to: new Date(Date.now() + 60_000),
      autoDisable: true,
    });
    expect(disabling).toMatchObject({ verdict: "failed", autoDisabled: true, modeBefore: "dual" });
    expect((await getConfigOverride(db(), "captureEngineCasMode"))?.value).toBe("off");
    expect(await countRows(testDb.pool,
      "select count(*)::int as n from audit_events where event_type = 'admin.config_update'")).toBe(1);

    // The dual row still reads: its frame is unusable, the seam falls back to its inline body.
    const served = await loadObservationPayload(appContext(), Number(dual.id));
    expect(JSON.stringify(served?.payload)).toBe(JSON.stringify(dual.payload));
    expect(getCaptureCasReadCounters().serveFellBackHotZstd).toBeGreaterThan(0);

    // And the next capture journals inline only.
    resetCaptureEngineCasForTests();
    const after = await captureOnce(pageId, TIPGOALS, goals("after"), "account_tip_goals");
    expect(after).toMatchObject({ inline_null: false, object_id: null });
  });

  it("catches cross-process hot_zstd fallbacks persisted in ops_metric_samples and opens/resolves the incident", async (context) => {
    if (!testDb) return context.skip();
    const { pageId } = await seedSyncPage({ db: db(), pool: testDb.pool }, { mode: "live", guard: "fansly_sync_engine" });
    await setSetting("captureEngineCasMode", "dual");
    await setSetting("captureEngineCasPages", "*");
    const dual = await captureOnce(pageId, TIPGOALS, goals("cross-proc"), "account_tip_goals");
    expect(dual.tier).toBe("hot_zstd");

    // Simulate another container (`sync`) persisting a hot_zstd fallback sample into ops_metric_samples.
    const sampleAt = new Date();
    await insertOpsMetricSamples(db(), [{
      metric: "counter_capture_read_hot_zstd_fallback{role=sync}",
      quantile: "p95",
      valueMs: 2,
      sampledAt: sampleAt,
    }]);
    expect(drainCaptureCasHotZstdFallbackDelta()).toBe(0);

    const failed = await runCaptureEngineCasVerify(appContext(), {
      from: new Date(sampleAt.getTime() - 60_000),
      to: new Date(sampleAt.getTime() + 60_000),
      autoDisable: true,
      notifyIncident: true,
    });
    expect(failed).toMatchObject({
      verdict: "failed",
      autoDisabled: true,
      processFallbacksByRole: { sync: 2 },
    });
    expect(failed.overall.serveFellBackHotZstd).toBe(2);
    expect((await getConfigOverride(db(), "captureEngineCasMode"))?.value).toBe("off");
    const openIncidents = await countRows(
      testDb.pool,
      "select count(*)::int as n from notification_incidents where incident_key = $1 and status = 'open'",
      [`capture_payload_parity:global:${CAPTURE_ENGINE_CAS_VERIFY_SUBKEY}`],
    );
    expect(openIncidents).toBe(1);

    // A later clean window with the writer still off resolves nothing: the incident waits for the owner.
    const quiet = await runCaptureEngineCasVerify(appContext(), {
      from: new Date(sampleAt.getTime() + 60_000),
      to: new Date(sampleAt.getTime() + 120_000),
      autoDisable: true,
      notifyIncident: true,
    });
    expect(quiet.verdict).toBe("ok");
    const stillOpen = await countRows(
      testDb.pool,
      "select count(*)::int as n from notification_incidents where incident_key = $1 and status = 'open'",
      [`capture_payload_parity:global:${CAPTURE_ENGINE_CAS_VERIFY_SUBKEY}`],
    );
    expect(stillOpen).toBe(1);

    // The owner turns the writer back on; a window that proves a new row (and leaves the fallback sample out)
    // resolves it.
    await setSetting("captureEngineCasMode", "dual");
    const fresh = await captureOnce(pageId, TIPGOALS, goals("cross-proc-after"), "account_tip_goals");
    expect(fresh.tier).toBe("hot_zstd");
    const proved = await runCaptureEngineCasVerify(appContext(), {
      from: new Date(sampleAt.getTime() + 1),
      to: new Date(Date.now() + 60_000),
      autoDisable: true,
      notifyIncident: true,
    });
    expect(proved.verdict).toBe("ok");
    expect(proved.overall.hotZstdMatched).toBe(1);
    const remainingOpen = await countRows(
      testDb.pool,
      "select count(*)::int as n from notification_incidents where incident_key = $1 and status = 'open'",
      [`capture_payload_parity:global:${CAPTURE_ENGINE_CAS_VERIFY_SUBKEY}`],
    );
    expect(remainingOpen).toBe(0);
  });
});
