// OFAPI vault media facts and the `catalogBatchEpochs` contract (projections/ofapi-media.ts recordOfapiMediaFacts):
// inside an epoch one observation's raw-file rows are batch events, as the canonicalize driver mints them; outside
// every epoch, the singles as before. Two pages see the SAME media at the SAME instants — one written under `[]`,
// one inside an open epoch — and every claim below reads the database:
//
//  - THE HEADS ARE THE SAME: creator_raw_media holds the same rows either way.
//  - A REPLAY IS A NO-OP, and an observation the writer already materialized as singles (before it batched)
//    replays to those singles, never to a batch beside them: one observation, one form.
//  - A CDN fact carries no catalog rows; the live setting is read when no epochs are passed.

import { createHash, randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  createModel,
  createOnlyFansPage,
  ensureDomainEventPartitions,
  insertObservation,
  setConfigOverride,
} from "@agency_hub_core/db";
import type { CatalogBatchEpoch } from "@agency_hub_core/shared";

import { MEDIA_FILES_BATCH_EVENT } from "../apps/runtime/src/services/canonicalize/catalog-batches.ts";
import {
  buildOfapiMediaFact,
  OFAPI_MEDIA_EVENT,
  type OfapiMediaFact,
  recordOfapiMediaFacts,
} from "../apps/runtime/src/services/projections/ofapi-media.ts";
import { runMediaPlaneProjection } from "../apps/runtime/src/services/projections/media-plane.ts";
import {
  resetIntegrationDatabase,
  startIntegrationTestDatabase,
  type StartedTestDatabase,
} from "./helpers/db.ts";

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

function appStub() {
  return { db: testDb!.db, logger: { info: () => {}, warn: () => {}, error: () => {} } } as never;
}

const SOURCE_KIND = "ofapi.collection_read_response.v1";
const ACCOUNT = "acct_test";
const RECEIVED = new Date(Date.now() - 60_000);
const OPEN: CatalogBatchEpoch[] = [{ from: new Date(RECEIVED.getTime() - 3_600_000) }];

/** Vault items as OnlyFansAPI lists them (invented ids and names). */
function vaultItem(id: number, filename: string) {
  return {
    id,
    type: "video",
    isReady: true,
    hasError: false,
    canView: true,
    filename,
    mimetype: "video/mp4",
    duration: 5,
    createdAt: "2026-12-01T10:00:00+00:00",
    files: { full: { width: 1080, height: 1920, size: 1_000_000 + id } },
  };
}

const ITEMS = [vaultItem(9001, "first.mp4"), vaultItem(9002, "second.mp4"), vaultItem(9003, "third.mp4")];

async function seedPage(label: string): Promise<number> {
  const model = await createModel(testDb!.db, { slug: `m-${label}`, name: label });
  if (!model) throw new Error("Expected the model");
  const page = await createOnlyFansPage(testDb!.db, { modelId: model.id, label });
  if (!page) throw new Error("Expected the page");
  await ensureDomainEventPartitions(testDb!.db);
  return page.id;
}

/** One vault read observation of the page, and the facts of `items` taken from it. */
async function observe(
  pageId: number,
  items: ReadonlyArray<Record<string, unknown>>,
  materialKind: "vault" | "cdn" = "vault",
): Promise<{ observationId: number; facts: OfapiMediaFact[] }> {
  const payload = { tag: randomUUID() };
  const inserted = await insertObservation(testDb!.db, {
    source: "ofapi_capture",
    producer: "ofapi-collection",
    platform: "onlyfans",
    accountId: pageId,
    nativeAccountRef: ACCOUNT,
    kind: SOURCE_KIND,
    payload,
    payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest(),
    idempotencyKey: randomUUID(),
    receivedAt: RECEIVED,
  });
  const facts = items.map((item) => buildOfapiMediaFact(item, {
    sourceKind: SOURCE_KIND,
    accountId: ACCOUNT,
    materialKind,
    ...(materialKind === "cdn" ? { mediaRef: `cdn_sha256:${"a".repeat(64)}` } : {}),
    observationId: inserted.observationId,
    observedAt: inserted.receivedAt,
  }));
  return { observationId: inserted.observationId, facts };
}

async function rows(text: string, params: unknown[]): Promise<Array<Record<string, unknown>>> {
  return (await testDb!.pool.query(text, params)).rows as Array<Record<string, unknown>>;
}

async function eventTypes(pageId: number): Promise<Record<string, number>> {
  const counted = await rows(
    `select type, count(*)::int as n from domain_events where account_id = $1 group by type`,
    [pageId],
  );
  return Object.fromEntries(counted.map((row) => [String(row.type), Number(row.n)]));
}

async function keyCount(pageId: number): Promise<number> {
  return Number((await rows(`select count(*)::int as n from domain_event_keys where account_id = $1`, [pageId]))[0]!.n);
}

/** creator_raw_media of the page, lineage dropped (other events, other ids); observation times kept. */
async function snapshot(pageId: number): Promise<string[]> {
  return (await rows(`select * from creator_raw_media where page_id = $1`, [pageId])).map((row) => {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(row).sort()) {
      if (["id", "page_id", "source_event_id", "source_observation_id", "source_account_seq", "created_at",
        "updated_at"].includes(key)) continue;
      copy[key] = row[key];
    }
    return JSON.stringify(copy, (_key, value) => (typeof value === "bigint" ? value.toString() : value));
  }).sort();
}

describe("OFAPI vault media facts inside a catalog batch epoch", () => {
  it("write one batch per observation and project the heads the singles make", async (context) => {
    if (!testDb) return context.skip();
    const singles = await seedPage("singles");
    const batches = await seedPage("batches");
    const single = await observe(singles, ITEMS);
    const batched = await observe(batches, ITEMS);
    await recordOfapiMediaFacts(testDb.db, singles, single.facts, { catalogBatchEpochs: [] });
    await recordOfapiMediaFacts(testDb.db, batches, batched.facts, { catalogBatchEpochs: OPEN });

    expect(await eventTypes(batches)).toEqual({
      [OFAPI_MEDIA_EVENT]: 3,
      [MEDIA_FILES_BATCH_EVENT]: 1,
      "stream.projection_checkpoint": 3,
    });
    const batch = (await rows(
      `select data, dedup_key from domain_events where account_id = $1 and type = $2`,
      [batches, MEDIA_FILES_BATCH_EVENT],
    ))[0]!;
    expect((batch.data as { count: number }).count).toBe(3);
    expect(String(batch.dedup_key)).toContain(`:obs:${batched.observationId}:0:`);

    // Outside every epoch: the singles, under their old keys.
    expect(await eventTypes(singles)).toEqual({
      [OFAPI_MEDIA_EVENT]: 3,
      "media.file_observed": 3,
      "stream.projection_checkpoint": 3,
    });
    const singleKeys = await rows(
      `select dedup_key from domain_events where account_id = $1 and type = 'media.file_observed'`,
      [singles],
    );
    for (const row of singleKeys) {
      expect(String(row.dedup_key)).toMatch(new RegExp(`^rawmedia:v1:${singles}:\\d+:[0-9a-f]{64}:obs:${single.observationId}$`));
    }

    await runMediaPlaneProjection(appStub(), { accountId: singles });
    await runMediaPlaneProjection(appStub(), { accountId: batches });
    expect(await snapshot(batches)).toHaveLength(3);
    expect(await snapshot(batches)).toEqual(await snapshot(singles));
  });

  it("replays an observation to nothing", async (context) => {
    if (!testDb) return context.skip();
    const pageId = await seedPage("replay");
    const { facts } = await observe(pageId, ITEMS);
    await recordOfapiMediaFacts(testDb.db, pageId, facts, { catalogBatchEpochs: OPEN });
    const before = await keyCount(pageId);
    await recordOfapiMediaFacts(testDb.db, pageId, facts, { catalogBatchEpochs: OPEN });
    expect(await keyCount(pageId)).toBe(before);
  });

  it("replays an observation materialized as singles before the writer batched to those singles", async (context) => {
    if (!testDb) return context.skip();
    const pageId = await seedPage("before");
    const { facts } = await observe(pageId, ITEMS);
    await recordOfapiMediaFacts(testDb.db, pageId, facts, { catalogBatchEpochs: [] });
    const before = await keyCount(pageId);
    await recordOfapiMediaFacts(testDb.db, pageId, facts, { catalogBatchEpochs: OPEN });
    expect(await keyCount(pageId)).toBe(before);
    expect((await eventTypes(pageId))[MEDIA_FILES_BATCH_EVENT]).toBeUndefined();
  });

  it("takes one file listed twice in one observation without a claimed checkpoint, and projects the later look", async (context) => {
    if (!testDb) return context.skip();
    const singles = await seedPage("twice-singles");
    const batches = await seedPage("twice-batches");
    // The same file twice as it was, then once more renamed: one identity, three facts.
    const twice = [ITEMS[0]!, ITEMS[0]!, { ...ITEMS[0]!, filename: "renamed.mp4" }, ITEMS[1]!];
    const single = await observe(singles, twice);
    const batched = await observe(batches, twice);
    await recordOfapiMediaFacts(testDb.db, singles, single.facts, { catalogBatchEpochs: [] });
    await recordOfapiMediaFacts(testDb.db, batches, batched.facts, { catalogBatchEpochs: OPEN });
    // The renamed look closes the first batch: no batch names one identity twice.
    expect((await eventTypes(batches))[MEDIA_FILES_BATCH_EVENT]).toBe(2);
    expect((await eventTypes(batches))["media.file_observed"]).toBeUndefined();

    const before = await keyCount(batches);
    await recordOfapiMediaFacts(testDb.db, batches, batched.facts, { catalogBatchEpochs: OPEN });
    expect(await keyCount(batches)).toBe(before);

    await runMediaPlaneProjection(appStub(), { accountId: singles });
    await runMediaPlaneProjection(appStub(), { accountId: batches });
    expect(await snapshot(batches)).toEqual(await snapshot(singles));
    const head = await rows(`select filename from creator_raw_media where page_id = $1 and media_ref = '9001'`, [batches]);
    expect(head.map((row) => row.filename)).toEqual(["renamed.mp4"]);
  });

  it("writes a CDN fact with no catalog rows, as before", async (context) => {
    if (!testDb) return context.skip();
    const pageId = await seedPage("cdn");
    const { facts } = await observe(pageId, [{ type: "photo", mimetype: "image/jpeg" }], "cdn");
    await recordOfapiMediaFacts(testDb.db, pageId, facts, { catalogBatchEpochs: OPEN });
    expect(await eventTypes(pageId)).toEqual({ [OFAPI_MEDIA_EVENT]: 1, "stream.projection_checkpoint": 1 });
  });

  it("reads the live setting when no epochs are passed", async (context) => {
    if (!testDb) return context.skip();
    await setConfigOverride(testDb.db, {
      key: "catalogBatchEpochs",
      value: JSON.stringify([{ from: new Date(RECEIVED.getTime() - 3_600_000).toISOString() }]),
      userId: null,
      note: "test",
      groupId: randomUUID(),
    });
    const pageId = await seedPage("live");
    const { facts } = await observe(pageId, ITEMS);
    await recordOfapiMediaFacts(testDb.db, pageId, facts);
    const types = await eventTypes(pageId);
    expect(types[MEDIA_FILES_BATCH_EVENT]).toBe(1);
    expect(types["media.file_observed"]).toBeUndefined();
  });
});
