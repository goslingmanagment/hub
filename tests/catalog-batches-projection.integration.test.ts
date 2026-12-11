// Catalog batch events end to end (canonicalize/catalog-batches.ts): two pages capture the SAME looks at the SAME
// instants; one is canonicalized with `catalogBatchEpochs = []` (singles, as before), the other inside an open
// epoch (batches). Everything below reads the database, because the claims are database claims:
//
//  - THE HEADS ARE THE SAME. creator_raw_media, creator_vault_album_members and creator_vault_album_scans hold the
//    same rows — `last_observed_at`, A → B → A across looks and within one, and the scan's `missing_since` (both
//    reconcile paths: the scan's and each member's own) included.
//  - A REPLAY IS A NO-OP and a run under OTHER epochs appends nothing: the observation's checkpoint is already
//    claimed, so a mismatch is refused rather than minting singles beside batches.
//  - A TRUNCATE-AND-REPLAY reproduces the batched page from its ledger alone.
//  - A CORRUPT BATCH HOLDS THE PROJECTION: the projector throws and its watermark stays below the batch.
//  - A RUN WITHOUT `config` (a `{ db, logger }` caller) still reads the live epochs.

import { createHash, randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  appendProjectionOnlyDomainEvents,
  createFanslyPage,
  createModel,
  ensureDomainEventPartitions,
  getProjectionWatermark,
  insertObservation,
  setConfigOverride,
} from "@agency_hub_core/db";
import type { CatalogBatchEpoch } from "@agency_hub_core/shared";

import {
  resetCanonicalizeSweepRuntime,
  runCanonicalization,
} from "../apps/runtime/src/services/canonicalize-driver.ts";
import {
  ALBUM_MEMBERSHIP_BATCH_EVENT,
  CatalogBatchMalformedError,
  MEDIA_FILES_BATCH_EVENT,
} from "../apps/runtime/src/services/canonicalize/catalog-batches.ts";
import { FANSLY_CATALOG_CANONICALIZER_VERSION } from "../apps/runtime/src/services/canonicalize/fansly-catalog.ts";
import { CANONICALIZER_FAMILIES } from "../apps/runtime/src/services/canonicalize/index.ts";
import {
  FANSLY_CATALOG_PROJECTION,
  rebuildFanslyCatalogProjection,
  runFanslyCatalogProjection,
} from "../apps/runtime/src/services/projections/fansly-catalog.ts";
import {
  rebuildMediaPlaneProjection,
  runMediaPlaneProjection,
} from "../apps/runtime/src/services/projections/media-plane.ts";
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
  resetCanonicalizeSweepRuntime();
});

function appStub() {
  return { db: testDb!.db, logger: { info: () => {}, warn: () => {}, error: () => {} } } as never;
}

const ALBUM = "album-1";
const BASE = Date.now() - 60_000;
const at = (seconds: number) => new Date(BASE + seconds * 1000);
const WALK_COMPLETED = new Date(BASE + 86_400_000 + 60_000).toISOString();
const OPEN: CatalogBatchEpoch[] = [{ from: new Date(BASE - 3_600_000) }];

interface Row { media: string; name: string }

function vaultPage(rows: readonly Row[]) {
  return {
    albumMedia: rows.map((row) => ({
      id: `member-${row.media}`, albumId: ALBUM, mediaId: row.media, customFilename: row.name, createdAt: 1_765_000_000_000,
    })),
    media: rows.map((row) => ({
      id: row.media, accountId: "own", mimetype: "video/mp4", filename: `${row.name}.mp4`,
      createdAt: 1_765_000_000, metadata: JSON.stringify({ duration: 5 }),
    })),
  };
}

/** The same looks, at the same instants, for every page. */
const LOOKS: ReadonlyArray<{ second: number; kind: string; payload: unknown }> = [
  { second: 0, kind: "vault_media", payload: vaultPage([{ media: "m1", name: "A" }, { media: "m2", name: "keep" }]) },
  {
    // A full walk that saw only m1: m2 is marked by the scan's own reconcile, m3 (projected after it) by its member's.
    second: 1,
    kind: "vault_album_walk_completed",
    payload: {
      valid: true, vaultKind: "creator", walkRef: "walk-1", albumRef: ALBUM,
      startedAt: new Date(BASE + 86_400_000).toISOString(), completedAt: WALK_COMPLETED,
      expectedCount: 1, seenMediaRefs: ["m1"], observationRefs: [1], pages: 1, headRef: null,
    },
  },
  { second: 2, kind: "vault_media", payload: vaultPage([{ media: "m1", name: "B" }]) },
  {
    second: 3,
    kind: "vault_media",
    payload: vaultPage([{ media: "m1", name: "A" }, { media: "m3", name: "late" }, { media: "m1", name: "C" }]),
  },
];

async function seedPage(label: string) {
  const model = await createModel(testDb!.db, { slug: `m-${label}`, name: label });
  if (!model) throw new Error("Expected the model");
  const page = await createFanslyPage(testDb!.db, { modelId: model.id, label });
  if (!page) throw new Error("Expected the page");
  await ensureDomainEventPartitions(testDb!.db);
  for (const [index, look] of LOOKS.entries()) {
    await insertObservation(testDb!.db, {
      source: "pull",
      producer: "fansly-sync:vault",
      platform: "fansly",
      accountId: page.id,
      kind: look.kind,
      payload: look.payload,
      payloadHash: createHash("sha256").update(`${label}:${index}`).digest(),
      idempotencyKey: `catalog-batches:${label}:${index}`,
      receivedAt: at(look.second),
    });
  }
  return page.id;
}

async function canonicalize(pageId: number, epochs: readonly CatalogBatchEpoch[], belowParseVersion?: number) {
  return runCanonicalization(appStub(), {
    accountId: pageId,
    catalogBatchEpochs: epochs,
    ...(belowParseVersion === undefined ? {} : { belowParseVersion }),
  });
}

async function project(pageId: number) {
  await runMediaPlaneProjection(appStub(), { accountId: pageId });
  await runFanslyCatalogProjection(appStub(), { accountId: pageId });
}

async function rows(sql: string, params: unknown[]): Promise<Array<Record<string, unknown>>> {
  return (await testDb!.pool.query(sql, params)).rows as Array<Record<string, unknown>>;
}

/** Every projected row of the page, lineage dropped (new events, new ids); observation times KEPT. */
async function snapshot(pageId: number) {
  const out: Record<string, string[]> = {};
  for (const table of ["creator_raw_media", "creator_vault_album_members", "creator_vault_album_scans"]) {
    out[table] = (await rows(`select * from ${table} where page_id = $1`, [pageId])).map((row) => {
      const copy: Record<string, unknown> = {};
      for (const key of Object.keys(row).sort()) {
        if (["id", "page_id", "source_event_id", "source_observation_id", "source_account_seq", "created_at",
          "updated_at"].includes(key)) continue;
        copy[key] = row[key];
      }
      return JSON.stringify(copy, (_key, value) => (typeof value === "bigint" ? value.toString() : value));
    }).sort();
  }
  return out;
}

async function eventTypes(pageId: number) {
  return (await rows(
    `select type, count(*)::int as n from domain_events where account_id = $1 group by type order by type`,
    [pageId],
  )).map((row) => `${String(row.type)}×${String(row.n)}`);
}

async function seedBoth() {
  const singles = await seedPage("singles");
  const batches = await seedPage("batches");
  await canonicalize(singles, []);
  await canonicalize(batches, OPEN);
  await project(singles);
  await project(batches);
  return { singles, batches };
}

describe("catalog batch events — the projections", () => {
  it("land on exactly the heads the singles make", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }
    const { singles, batches } = await seedBoth();

    expect(await eventTypes(batches)).toEqual(expect.arrayContaining([
      `${MEDIA_FILES_BATCH_EVENT}×3`,
      // Look 3: [A, late] then C — the same member again closes the batch.
      `${ALBUM_MEMBERSHIP_BATCH_EVENT}×4`,
    ]));
    expect((await eventTypes(batches)).some((type) => type.startsWith("media.file_observed×"))).toBe(false);
    expect(await eventTypes(singles)).toEqual(expect.arrayContaining([
      "media.file_observed×5",
      "vault.album_membership_observed×6",
    ]));

    expect(await snapshot(batches)).toEqual(await snapshot(singles));

    const members = await rows(
      `select media_ref, custom_filename, last_observed_at, missing_since from creator_vault_album_members
        where page_id = $1 order by media_ref`, [batches]);
    expect(members.map((row) => [row.media_ref, row.custom_filename])).toEqual([["m1", "C"], ["m2", "keep"], ["m3", "late"]]);
    expect(members[0]!.last_observed_at).toEqual(at(3));
    expect(members[0]!.missing_since).toBeNull();
    expect(members[1]!.missing_since).toEqual(new Date(WALK_COMPLETED));
    expect(members[2]!.missing_since).toEqual(new Date(WALK_COMPLETED));
    const files = await rows(
      `select media_ref, filename, last_observed_at from creator_raw_media where page_id = $1 order by media_ref`, [batches]);
    // A → B → A across looks: the third look's A is the head, as fresh as the look.
    expect(files.map((row) => [row.media_ref, row.filename])).toEqual([["m1", "A.mp4"], ["m2", "keep.mp4"], ["m3", "late.mp4"]]);
    expect(files[0]!.last_observed_at).toEqual(at(3));
  });

  it("replays to nothing, refuses other epochs and rebuilds from the ledger alone", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }
    const { batches } = await seedBoth();
    const before = await snapshot(batches);
    const keys = async () => Number((await rows(
      `select count(*)::int as n from domain_event_keys where account_id = $1`, [batches]))[0]!.n);
    const keysBefore = await keys();

    // A real family.version bump (new checkpoint key) under the same epochs re-mints the exact same dedup keys.
    const catalogFamily = CANONICALIZER_FAMILIES.find((family) => family.lane === "catalog")!;
    const bumped = { ...catalogFamily, version: FANSLY_CATALOG_CANONICALIZER_VERSION + 1 };
    const replay = await runCanonicalization(appStub(), {
      families: [bumped],
      accountId: batches,
      catalogBatchEpochs: OPEN,
    });
    expect(replay.appended).toBe(0);
    // Re-running under the same version with other epochs hits the observation's claimed checkpoint: nothing appended.
    const other = await canonicalize(batches, [], FANSLY_CATALOG_CANONICALIZER_VERSION + 2);
    expect(other.appended).toBe(0);
    expect(await keys()).toBe(keysBefore);

    await rebuildMediaPlaneProjection(appStub(), { accountId: batches });
    await rebuildFanslyCatalogProjection(appStub(), { accountId: batches });
    expect(await snapshot(batches)).toEqual(before);
  });

  it("holds the projection at a corrupt batch instead of skipping it", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }
    const { batches } = await seedBoth();
    const stored = (await rows(
      `select data, observation_id from domain_events where account_id = $1 and type = $2 order by account_seq limit 1`,
      [batches, ALBUM_MEMBERSHIP_BATCH_EVENT],
    ))[0]!;
    const data = structuredClone(stored.data) as { items: Array<Record<string, unknown>> };
    data.items[0]!.contentHash = "not-a-hash";
    const observationId = Number(stored.observation_id);
    await appendProjectionOnlyDomainEvents(testDb.db, batches, [{
      type: ALBUM_MEMBERSHIP_BATCH_EVENT, occurredAt: at(4), data, schemaVersion: 1, observationId,
      dedupKey: "catalog-batches:corrupt",
    }], { occurredAt: at(4), observationId, dedupKey: "catalog-batches:corrupt:checkpoint" });

    const watermark = await getProjectionWatermark(testDb.db, FANSLY_CATALOG_PROJECTION, batches);
    await expect(runFanslyCatalogProjection(appStub(), { accountId: batches }))
      .rejects.toBeInstanceOf(CatalogBatchMalformedError);
    expect(await getProjectionWatermark(testDb.db, FANSLY_CATALOG_PROJECTION, batches)).toBe(watermark);
  });
});

describe("catalog batch events — the live setting", () => {
  it("a run without config reads the live epochs", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }
    await setConfigOverride(testDb.db, {
      key: "catalogBatchEpochs",
      value: JSON.stringify([{ from: new Date(BASE - 3_600_000).toISOString() }]),
      userId: null,
      note: "test",
      groupId: randomUUID(),
    });
    const pageId = await seedPage("live");
    // `appStub()` is `{ db, logger }`: no config, no epochs passed.
    await runCanonicalization(appStub(), { accountId: pageId });
    const types = await eventTypes(pageId);
    expect(types).toEqual(expect.arrayContaining([`${MEDIA_FILES_BATCH_EVENT}×3`]));
    expect(types.some((type) => type.startsWith("media.file_observed×"))).toBe(false);
  });
});
