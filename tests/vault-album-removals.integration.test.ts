import { createHash } from "node:crypto";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  admitFanslyWriteCommand,
  ensureDomainEventPartitions,
  findPageVaultAlbumRefs,
  insertAgentKey,
  insertObservation,
  insertPublication,
  isPageVaultAlbum,
  listPageFanslyVaultAlbums,
  listPageVaultAlbumMediaRefs,
  listPublicationPageMedia,
  settleFanslyWriteCommand,
  type Database,
} from "@agency_hub_core/db";
import { sha256Hex } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { AGENT_KEY_TOKEN_PREFIX, createUserAccount } from "../apps/runtime/src/services/auth.ts";
import { runCanonicalization } from "../apps/runtime/src/services/canonicalize-driver.ts";
import { runFanslyCatalogProjection } from "../apps/runtime/src/services/projections/fansly-catalog.ts";
import { runMediaPlaneProjection } from "../apps/runtime/src/services/projections/media-plane.ts";
import { albumOfListing, albumWalkProofPayload, readAlbumPage, type FanslyAlbumReads } from "../apps/runtime/src/sync/fansly/publish/album-reads.ts";
import { resetIntegrationDatabase, startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { seedSyncPage } from "./helpers/sync-engine-host.ts";

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

/**
 * An agent takes cards out of a Fansly vault album and deletes a whole album
 * (0477): the album among the page's albums Hub knows, the cards among the
 * album's as Hub knows them; ONE command with no publication each; the same
 * ask again answers from it; the outcome only from Hub's own read after
 * Fansly's answer; the files stay in Hub's media of the page; a deleted album
 * is gone for Hub at once. And the readback, journaled as the catalog's own
 * reads, moves the catalog: the cards it did not see and the album the list
 * no longer names go missing, the files do not.
 */

const DAY = 24 * 60 * 60_000;
const HASH = "f".repeat(64);
/** Drafts and approves vault albums, on lilly-1. */
const REMOVER = `${AGENT_KEY_TOKEN_PREFIX}album-remover`;
/** Drafts only, on lilly-1. */
const DRAFTER = `${AGENT_KEY_TOKEN_PREFIX}album-drafter`;
/** Drafts and approves vault albums, on lora-1 only. */
const OUTSIDE = `${AGENT_KEY_TOKEN_PREFIX}album-outside`;
/** Reads the page's datasets, on lilly-1. */
const READER = `${AGENT_KEY_TOKEN_PREFIX}album-reader`;
const REASON = "Дима 21.12: убрать старые фото";

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let pageId = 0;
let ownerId = 0;
let attemptId = 9500;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
}, 120_000);

afterAll(async () => {
  await testDb?.stop();
});

afterEach(async () => {
  await server?.close();
  server = null;
});

async function sql<T extends Record<string, unknown> = Record<string, unknown>>(text: string, values: unknown[] = []) {
  return (await testDb!.pool.query<T>(text, values)).rows;
}

async function seedFile(mediaRef: string) {
  await sql(
    `insert into creator_raw_media (page_id, platform, media_ref, owner_account_ref, mime_type, source_kind, first_origin,
                                    first_observed_at, last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq)
     values ($1, 'fansly', $2, 'own', 'image/jpeg', 'vault_media', 'vault', now() - interval '1 hour', now() - interval '1 hour', $3, 1, 1, 1)`,
    [pageId, mediaRef, HASH],
  );
}

beforeEach(async (context) => {
  if (!testDb) {
    context.skip();
    return;
  }
  await resetIntegrationDatabase(testDb.pool);
  app = createTestAppContext(testDb);
  app.config.publishingEnabled = true;
  ({ pageId } = await seedSyncPage({ db: app.db as unknown as Database, pool: testDb.pool }, { label: "lilly-1", mode: "live", guard: "fansly_sync_engine" }));
  const { pageId: otherPageId } = await seedSyncPage({ db: app.db as unknown as Database, pool: testDb.pool }, { label: "lora-1" });
  await sql("update sync_pages set transport = 'browser' where page_id = $1", [pageId]);
  await sql("insert into page_publishing_settings (page_id, enabled) values ($1, true)", [pageId]);
  ownerId = (await createUserAccount(app, { username: "owner", role: "owner", password: "owner-password-for-tests" }, { source: "cli" })).id;
  for (const [token, name, capabilities, pageIds] of [
    [REMOVER, "album-remover", ["write:publication_drafts", "approve:vault_albums"], [pageId]],
    [DRAFTER, "album-drafter", ["write:publication_drafts"], [pageId]],
    [OUTSIDE, "album-outside", ["write:publication_drafts", "approve:vault_albums"], [otherPageId]],
    [READER, "album-reader", ["read:datasets", "read:messages"], [pageId]],
  ] as const) {
    await insertAgentKey(app.db, {
      name,
      keyPrefix: token.slice(0, AGENT_KEY_TOKEN_PREFIX.length + 6),
      keyDigest: sha256Hex(token),
      capabilities: [...capabilities] as never,
      pageIds: [...pageIds],
      expiresAt: new Date(Date.now() + 30 * DAY),
      createdBy: ownerId,
    });
  }
  for (const [ref, title] of [["21", "PPV-018 Белое бельё"], ["22", "SEXTING 1"], ["23", "SEXTING 1 "], ["24", "Customs"]]) {
    await sql(
      `insert into creator_vault_albums (page_id, platform, vault_kind, album_ref, title, description, first_observed_at, last_observed_at,
                                         content_hash, source_event_id, source_observation_id, source_account_seq)
       values ($1, 'fansly', 'creator', $2, $3, '', now() - interval '1 hour', now() - interval '1 hour', $4, 1, 1, 1)`,
      [pageId, ref, title, HASH],
    );
  }
  for (const [album, member, media] of [["21", "8101", "9101"], ["21", "8102", "9102"], ["21", "8103", "9103"], ["24", "8201", "9201"]] as const) {
    await sql(
      `insert into creator_vault_album_members (page_id, platform, album_ref, media_offer_ref, member_ref, media_ref, vault_kind,
                                                first_observed_at, last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq)
       values ($1, 'fansly', $2, null, $3, $4, 'creator', now() - interval '1 hour', now() - interval '1 hour', $5, 1, 1, 1)`,
      [pageId, album, member, media, HASH],
    );
    await seedFile(media);
  }
  server = await buildApiServer(app);
  await server.ready();
});

const call = (token: string, method: "POST" | "GET", path: string, payload?: Record<string, unknown>, page = "lilly-1") =>
  server!.inject({ method, url: `/api/v1/agent/pages/${page}/${path}`, headers: { authorization: `Bearer ${token}` }, ...(payload === undefined ? {} : { payload }) });
const remove = (token: string, payload: Record<string, unknown>, page?: string) => call(token, "POST", "vault-album-removals", payload, page);
const removal = (id: number) => call(REMOVER, "GET", `vault-album-removals/${id}`);
const del = (token: string, payload: Record<string, unknown>) => call(token, "POST", "vault-album-deletions", payload);
const deletion = (id: number) => call(REMOVER, "GET", `vault-album-deletions/${id}`);
const commands = () => sql<{ id: string; step: string; album_ref: string; album_title: string | null; album_media_refs: string[] | null; publication_id: string | null; state: string }>(
  "select id::text, step, album_ref, album_title, album_media_refs, publication_id::text, state from fansly_write_commands order by id",
);
const files = async () => (await listPublicationPageMedia(app.db, { pageId, platform: "fansly", at: new Date(), type: null, afterMediaRef: null, limit: 50 }))
  .map((file) => file.mediaRef).sort();

/** Fansly's answer to the command, as the engine settles it. */
async function answer(id: number, spec: string, path: string, result: Record<string, unknown>) {
  attemptId += 1;
  expect(await admitFanslyWriteCommand(app.db, {
    id, attemptId, workId: 1,
    request: { spec, method: "POST", host: "api", pathAndQuery: `/api/v1${path}`, body: "", fingerprint: "e".repeat(64) },
  })).toBe(true);
  expect(await settleFanslyWriteCommand(app.db, { id, attemptId, to: "answered", reason: null, result })).toBe(true);
}

/** The page's engine finished Hub's reads after the command (`publish.verify`), with what they found. */
async function readsTaken(commandId: number, reads: Partial<FanslyAlbumReads>) {
  const subject = `vault-album:${commandId}`;
  expect(await sql("select state from sync_work where resource = 'publish.verify' and subject = $1", [subject])).toEqual([{ state: "open" }]);
  await sql(
    "update sync_work set state = 'done', closed_at = now(), close_reason = 'reads_taken', result = $2::jsonb where resource = 'publish.verify' and subject = $1",
    [subject, JSON.stringify({ v: 1, kind: "album", commandId, albumRef: "21", mode: "cards", ...reads })],
  );
}

describe("vault-album-remove", () => {
  it("one command for the cards of the album named by its title; the same ask again answers from it; removed only by Hub's read after Fansly's answer", async () => {
    const first = await remove(REMOVER, { album: "PPV-018 Белое бельё", mediaRefs: ["9101", "9102"], reason: REASON });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({
      pageLabel: "lilly-1", albumRef: "21", albumTitle: "PPV-018 Белое бельё", mediaRefs: ["9101", "9102"],
      outcome: "accepted", repeat: false, command: { state: "queued" },
    });
    const commandId = first.json().commandId as number;
    expect(await commands()).toEqual([expect.objectContaining({
      step: "album_media_remove", album_ref: "21", album_title: "PPV-018 Белое бельё", album_media_refs: ["9101", "9102"], publication_id: null, state: "queued",
    })]);
    expect(await sql("select resource, subject from sync_work where resource = 'publish.background'")).toEqual([{ resource: "publish.background", subject: String(commandId) }]);
    // The same cards again, in any order: answered from it; others wait for it.
    expect((await remove(REMOVER, { albumRef: "21", mediaRefs: ["9102", "9101"], reason: REASON })).json()).toMatchObject({ outcome: "accepted", repeat: true, commandId });
    expect((await remove(REMOVER, { albumRef: "21", mediaRefs: ["9103"], reason: REASON })).json()).toMatchObject({ outcome: "refused", reason: "remove_in_progress" });
    expect(await commands()).toHaveLength(1);

    await answer(commandId, "publish.vault_album_media_remove", "/vault/albums/media/delete", { albumId: "21", named: 2 });
    // Fansly's answer names what was asked, not what went: Hub reads the album first.
    expect((await removal(commandId)).json()).toMatchObject({ outcome: "accepted", reason: "remove_answered_read_pending", stillInAlbum: null });
    await readsTaken(commandId, { listing: { listed: true, itemCount: 2, lastItemRef: "8103" }, cards: ["9103", "9102"], ended: true, pages: 2 });
    expect((await removal(commandId)).json()).toMatchObject({ outcome: "unknown", reason: "still_in_album:1", stillInAlbum: ["9102"], check: expect.stringContaining("never sends") });

    // Nothing more is sent for it; the album's files stay in Hub's media of the page.
    expect((await remove(REMOVER, { albumRef: "21", mediaRefs: ["9101", "9102"], reason: REASON })).json()).toMatchObject({ outcome: "unknown", repeat: true, commandId });
    expect(await commands()).toHaveLength(1);
    expect(await files()).toEqual(["9101", "9102", "9103", "9201"]);
    expect(await sql("select metadata->>'albumRef' as album, metadata->>'outcome' as outcome, metadata->>'removeReason' as why from audit_events where event_type = 'admin.vault_album_remove' order by id limit 1"))
      .toEqual([{ album: "21", outcome: "accepted", why: REASON }]);
  });

  it("is removed when the whole album read after the answer shows none of the cards", async () => {
    const commandId = (await remove(REMOVER, { albumRef: "24", mediaRefs: ["9201"], reason: REASON })).json().commandId as number;
    await answer(commandId, "publish.vault_album_media_remove", "/vault/albums/media/delete", { albumId: "24", named: 1 });
    expect((await removal(commandId)).json()).toMatchObject({ outcome: "accepted" });
    await readsTaken(commandId, { albumRef: "24", listing: { listed: true, itemCount: 0, lastItemRef: null }, cards: [], ended: true, pages: 1 });
    expect((await removal(commandId)).json()).toMatchObject({ outcome: "removed", reason: "removed_confirmed_by_read", albumRef: "24", mediaRefs: ["9201"] });
    expect(await files()).toContain("9201");
  });

  it("refuses an album it cannot tell, a card Hub does not know in it, and a key or page without the right: nothing queued", async () => {
    expect((await remove(REMOVER, { albumRef: "99", mediaRefs: ["9101"], reason: REASON })).json()).toMatchObject({ outcome: "refused", reason: "album_not_found" });
    const twins = (await remove(REMOVER, { album: "SEXTING 1", mediaRefs: ["9101"], reason: REASON })).json();
    expect(twins).toMatchObject({ outcome: "refused", reason: "album_title_ambiguous" });
    expect(twins.albums.map((album: { albumRef: string }) => album.albumRef)).toEqual(["22", "23"]);
    expect((await remove(REMOVER, { albumRef: "21", mediaRefs: ["9101", "9201", "9999"], reason: REASON })).json())
      .toMatchObject({ outcome: "refused", reason: "media_not_in_album", albumRef: "21", notInAlbum: ["9201", "9999"] });
    expect((await remove(REMOVER, { albumRef: "21", mediaRefs: Array.from({ length: 101 }, (_, i) => String(9000 + i)), reason: REASON })).statusCode).toBe(400);
    expect((await remove(REMOVER, { albumRef: "21", mediaRefs: ["9101"] })).statusCode).toBe(400);
    expect((await remove(REMOVER, { mediaRefs: ["9101"], reason: REASON })).statusCode).toBe(400);
    expect((await remove(DRAFTER, { albumRef: "21", mediaRefs: ["9101"], reason: REASON })).statusCode).toBe(403);
    expect((await remove(OUTSIDE, { albumRef: "21", mediaRefs: ["9101"], reason: REASON })).statusCode).toBe(404);
    // Publishing off: the switch a create needs says no before anything is written.
    app.config.publishingEnabled = false;
    expect((await remove(REMOVER, { albumRef: "21", mediaRefs: ["9101"], reason: REASON })).json()).toMatchObject({ outcome: "refused", reason: "publishing_off" });
    expect(await commands()).toEqual([]);
  });
});

describe("vault-album-delete", () => {
  it("refuses an album a Hub publication would still fill; one delete of an album ever; gone for Hub at once, deleted by Hub's read", async () => {
    const draft = await insertPublication(app.db, {
      pageId, author: { kind: "human", userId: ownerId }, idempotencyKey: null, findings: [],
      kind: "vault_album", text: "Customs", publishAt: new Date(Date.now() + DAY), expiresAt: null, wallRefs: [], tierRefs: [],
      priceMills: null, repost: false, pinWallRefs: [], replyLock: [], subscribersOnly: false, extraAttachments: [], media: [],
    });
    const busy = (await del(REMOVER, { album: "Customs", reason: REASON })).json();
    expect(busy).toMatchObject({ outcome: "refused", reason: "album_in_use", albumRef: "24", publications: [{ id: draft.id, status: "draft", title: "Customs" }] });

    const first = await del(REMOVER, { albumRef: "21", reason: "Дима 21.12: удалить старый PPV-018" });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({ albumRef: "21", albumTitle: "PPV-018 Белое бельё", outcome: "accepted", repeat: false });
    const commandId = first.json().commandId as number;
    expect(await commands()).toEqual([expect.objectContaining({ step: "album_delete", album_ref: "21", album_media_refs: null, publication_id: null, state: "queued" })]);
    expect((await del(REMOVER, { album: "PPV-018 Белое бельё", reason: REASON })).json()).toMatchObject({ outcome: "accepted", repeat: true, commandId });

    await answer(commandId, "publish.vault_album_delete", "/vault/albums/delete", { albumId: "21", deletedAtMs: 1797867603509 });
    // Gone for Hub at once: a vault-album draft of its title finds none (it makes a new one), and it is no album of the page.
    expect(await findPageVaultAlbumRefs(app.db, pageId, "PPV-018 Белое бельё")).toEqual([]);
    expect((await listPageFanslyVaultAlbums(app.db, pageId)).map((album) => album.albumRef)).not.toContain("21");
    expect(await isPageVaultAlbum(app.db, pageId, "21")).toBe(false);
    expect((await remove(REMOVER, { albumRef: "21", mediaRefs: ["9101"], reason: REASON })).json()).toMatchObject({ outcome: "refused", reason: "album_not_found" });

    expect((await deletion(commandId)).json()).toMatchObject({ outcome: "accepted", reason: "delete_answered_read_pending" });
    await readsTaken(commandId, { mode: "listed", listing: { listed: false, itemCount: null, lastItemRef: null } });
    expect((await deletion(commandId)).json()).toMatchObject({ outcome: "deleted", reason: "deleted_confirmed_by_read" });
    // Asked again, by its title or its id: answered from the one delete.
    expect((await del(REMOVER, { album: "PPV-018 Белое бельё", reason: REASON })).json()).toMatchObject({ outcome: "deleted", repeat: true, commandId });
    expect((await del(REMOVER, { albumRef: "21", reason: REASON })).json()).toMatchObject({ outcome: "deleted", repeat: true, commandId });
    expect(await commands()).toHaveLength(1);
    // Its files stay in Hub's media of the page.
    expect(await files()).toEqual(["9101", "9102", "9103", "9201"]);
    expect(await sql("select metadata->>'albumRef' as album, metadata->>'removeReason' as why from audit_events where event_type = 'admin.vault_album_delete' order by id limit 2"))
      .toEqual([{ album: "24", why: REASON }, { album: "21", why: "Дима 21.12: удалить старый PPV-018" }]);
  });
});

describe("Hub's knowledge follows its reads after a removal and a delete", () => {
  const at = (minutes: number) => new Date(Date.now() - 60 * 60_000 + minutes * 60_000);
  const media = (id: string) => ({ id, accountId: "own", mimetype: "image/jpeg", filename: `${id}.jpeg`, createdAt: 1_765_000_000, metadata: "{}" });
  const albumPage = (album: string, rows: Array<[string, string]>) => ({
    albumMedia: rows.map(([member, mediaId]) => ({ id: member, mediaId, albumId: album, createdAt: 1_765_000_000_000, customFilename: `${mediaId}.jpeg` })),
    media: rows.map(([, mediaId]) => media(mediaId)),
  });
  let looks = 0;
  async function look(kind: string, payload: unknown, receivedAt: Date): Promise<number> {
    looks += 1;
    const inserted = await insertObservation(app.db, {
      source: "pull", producer: "fansly-sync:publish", platform: "fansly", accountId: pageId, kind, payload,
      payloadHash: createHash("sha256").update(`look:${looks}`).digest(), idempotencyKey: `vault-album-removals:${looks}`, receivedAt,
    });
    return inserted.observationId;
  }
  async function catalog() {
    await runCanonicalization(app, { accountId: pageId, catalogBatchEpochs: [] });
    await runMediaPlaneProjection(app, { accountId: pageId });
    await runFanslyCatalogProjection(app, { accountId: pageId });
  }

  it("the cards its whole read did not see leave the album, the album its list no longer names is gone, the files stay", async () => {
    await ensureDomainEventPartitions(app.db);
    // What the catalog knew: two albums, three cards in the first, one in the second.
    await look("vault_albums", { albums: [{ id: "31", title: "PPV-031", type: null, itemCount: 3, lastItemId: "m-3" }, { id: "32", title: "PPV-032", type: null, itemCount: 1, lastItemId: "m-4" }], aggregationData: {} }, at(0));
    await look("vault_media", albumPage("31", [["m-3", "9303"], ["m-2", "9302"], ["m-1", "9301"]]), at(1));
    await look("vault_media", albumPage("32", [["m-4", "9304"]]), at(1));
    await catalog();
    expect((await listPageVaultAlbumMediaRefs(app.db, { pageId, albumRef: "31" })).sort()).toEqual(["9301", "9302", "9303"]);

    // Hub's reads after it took 9301 and 9302 out of the first and deleted the second.
    const listing = { albums: [{ id: "31", title: "PPV-031", type: null, itemCount: 1, lastItemId: "m-3" }], aggregationData: {} };
    await look("vault_albums", listing, at(10));
    let reads: FanslyAlbumReads = { v: 1, kind: "album", commandId: 1, albumRef: "31", mode: "cards", startedAt: at(10).toISOString(), listing: albumOfListing(listing, "31")! };
    const top = albumPage("31", [["m-3", "9303"]]);
    reads = readAlbumPage(reads, { response: top, before: "0", observationId: await look("vault_media", top, at(11)) });
    const end = albumPage("31", []);
    reads = readAlbumPage(reads, { response: end, before: "m-3", observationId: await look("vault_media", end, at(12)) });
    const completedAt = at(12).toISOString();
    const proof = albumWalkProofPayload(reads, completedAt);
    expect(proof).not.toBeNull();
    await look("vault_album_walk_completed", proof, at(12));
    await catalog();

    const members = await sql<{ media_ref: string; missing_since: Date | null }>(
      "select media_ref, missing_since from creator_vault_album_members where page_id = $1 and album_ref = '31' order by media_ref", [pageId]);
    expect(members.map((row) => [row.media_ref, row.missing_since?.toISOString() ?? null])).toEqual([["9301", completedAt], ["9302", completedAt], ["9303", null]]);
    expect(await listPageVaultAlbumMediaRefs(app.db, { pageId, albumRef: "31" })).toEqual(["9303"]);
    const albums = await sql<{ album_ref: string; missing_since: Date | null }>(
      "select album_ref, missing_since from creator_vault_albums where page_id = $1 and album_ref in ('31', '32') order by album_ref", [pageId]);
    expect(albums.map((row) => [row.album_ref, row.missing_since !== null])).toEqual([["31", false], ["32", true]]);
    expect(await findPageVaultAlbumRefs(app.db, pageId, "PPV-032")).toEqual([]);
    // The dataset agents read says the same: the card of the deleted album reads
    // missing since the album went, though no walk will ever mark the card itself.
    const gone = albums[1]!.missing_since!.toISOString();
    const vault = await server!.inject({
      method: "POST", url: "/api/v1/agent/pages/lilly-1/datasets/vault_media/query",
      headers: { authorization: `Bearer ${READER}` }, payload: { from: at(-60).toISOString(), to: new Date().toISOString() },
    });
    expect(vault.statusCode, vault.body).toBe(200);
    const rows = (vault.json() as { items: Array<{ fields: { albumRef: string; mediaRef: string; missingSince: string | null } }> }).items
      .map(({ fields }) => [fields.albumRef, fields.mediaRef, fields.missingSince])
      .filter(([album]) => album === "31" || album === "32")
      .sort((a, b) => `${a[0]}:${a[1]}`.localeCompare(`${b[0]}:${b[1]}`));
    expect(rows).toEqual([["31", "9301", completedAt], ["31", "9302", completedAt], ["31", "9303", null], ["32", "9304", gone]]);
    // Never a file: every one stays in Hub's media of the page.
    expect(await files()).toEqual(expect.arrayContaining(["9301", "9302", "9303", "9304"]));
  });
});
