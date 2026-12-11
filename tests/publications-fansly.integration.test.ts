import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { PublicationContentBody } from "@agency_hub_core/contracts";
import {
  admitFanslyWriteCommand,
  listDueFanslyPublications,
  refuseFanslyWriteCommand,
  settleFanslyWriteCommand,
  type Database,
} from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount } from "../apps/runtime/src/services/auth.ts";
import {
  FANSLY_PUBLISHING_LOOP_ACTIVE_MS,
  FANSLY_PUBLISHING_LOOP_IDLE_MS,
  FANSLY_PUBLISHING_LOOP_LOCK_KEY,
  FANSLY_PUBLISHING_LOOP_LOCK_NS,
  FANSLY_STEP_RETRY_GAP_MS,
  nextFanslyPublishingDelayMs,
  runFanslyPublishingTick,
  runFanslyPublishingTickExclusive,
  startFanslyPublishingLoop,
  type FanslyPublishingOptions,
} from "../apps/runtime/src/services/publications-fansly.ts";
import { approvePublications, checkApprovedPublication, createPublicationDraft } from "../apps/runtime/src/services/publications.ts";
import { resetIntegrationDatabase, startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { seedSyncPage } from "./helpers/sync-engine-host.ts";

/**
 * Fansly wall posts (plan PR 9): an approved publication becomes one dispatch
 * and a chain of its page's write commands, each step queued once and only
 * after the one before it answered; five creates per page in a row; a story in
 * its window, urgent; too late, missed without a request; the post's lost
 * answer "unknown" and never queued again; nothing at all while a route is
 * unverified. The engine's side is played here: a command is admitted and
 * settled as its one attempt would.
 */

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const HASH = "f".repeat(64);

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let pageId = 0;
let ownerId = 0;
let attemptId = 1000;

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
}, 120_000);

afterAll(async () => {
  await testDb?.stop();
});

async function sql<T extends Record<string, unknown> = Record<string, unknown>>(text: string, values: unknown[] = []) {
  return (await testDb!.pool.query<T>(text, values)).rows;
}

beforeEach(async (context) => {
  if (!testDb) {
    context.skip();
    return;
  }
  await resetIntegrationDatabase(testDb.pool);
  app = createTestAppContext(testDb);
  app.config.publishingEnabled = true;
  ({ pageId } = await seedSyncPage({ db: app.db as unknown as Database, pool: testDb.pool }, { mode: "live", guard: "fansly_sync_engine" }));
  await sql("update sync_pages set transport = 'browser' where page_id = $1", [pageId]);
  await sql(
    `insert into page_walls (page_id, platform, wall_ref, name, default_wall, main_wall, first_observed_at, last_observed_at,
                             content_hash, source_event_id, source_observation_id, source_account_seq)
     values ($1, 'fansly', 'wall-main', 'Main', true, true, now(), now(), $2, 1, 1, 1)`,
    [pageId, HASH],
  );
  for (let ref = 1; ref <= 9; ref += 1) {
    await sql(
      `insert into creator_raw_media (page_id, platform, media_ref, source_kind, first_origin, first_observed_at,
                                      last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq)
       values ($1, 'fansly', $2, 'vault_media', 'vault', now(), now(), $3, 1, 1, 1)`,
      [pageId, `m${ref}`, HASH],
    );
  }
  await sql("insert into page_publishing_settings (page_id, enabled) values ($1, true)", [pageId]);
  ownerId = (await createUserAccount(app, { username: "owner", role: "owner", password: "owner-password-for-tests" }, { source: "cli" })).id;
});

function body(overrides: Partial<PublicationContentBody> = {}): PublicationContentBody {
  return {
    kind: "fyp_post", text: "new set", media: [{ source: "vault", mediaRef: "m1" }], previews: [],
    publishAt: new Date(Date.now() + 2 * DAY).toISOString(), expiresAt: null, wallRefs: [], tierRefs: [], priceMills: null,
    repost: false, pinWallRefs: [], replyLock: [], subscribersOnly: false, extraAttachments: [], ...overrides,
  };
}

async function approved(overrides: Partial<PublicationContentBody> = {}): Promise<number> {
  const draft = await createPublicationDraft(app.db, { pageId, body: body(overrides), author: { kind: "human", userId: ownerId }, idempotencyKey: null });
  const [result] = await approvePublications(app.db, { items: [{ id: draft.id, version: draft.version }], userId: ownerId });
  expect(result?.outcome, JSON.stringify(result)).toBe("approved");
  return draft.id;
}

/** Every route verified: the stand's session is played as done. */
const tick = (options: FanslyPublishingOptions = {}) => runFanslyPublishingTick(app, { isSendable: () => true, ...options });

interface CommandRow extends Record<string, unknown> {
  id: string;
  step: string;
  state: string;
  priority: string;
  not_before: Date;
  not_after: Date | null;
  work_id: string | null;
}

const commandsOf = (publicationId: number) => sql<CommandRow>(
  "select id::text, step, state, priority, not_before, not_after, work_id::text from fansly_write_commands where publication_id = $1 order by id",
  [publicationId],
);

async function publication(id: number) {
  return (await sql<{ status: string; status_reason: string | null; platform_post_ref: string | null }>(
    "select status, status_reason, platform_post_ref from publications where id = $1", [id],
  ))[0]!;
}

/** The engine's one attempt of a command, settled. */
async function settleCommand(id: string | number, to: "answered" | "rejected" | "unknown", result: Record<string, unknown> | null = null, reason: string | null = null) {
  attemptId += 1;
  expect(await admitFanslyWriteCommand(app.db, {
    id: Number(id), attemptId, workId: 1,
    request: { spec: "publish.post", method: "POST", host: "api", pathAndQuery: "/api/v1/post", body: "{}", fingerprint: "e".repeat(64) },
  })).toBe(true);
  expect(await settleFanslyWriteCommand(app.db, { id: Number(id), attemptId, to, reason, result })).toBe(true);
}

describe("posts weeks ahead (owner 2026-12-01: nothing held a week in Hub)", () => {
  it("a post weeks ahead goes into Fansly's schedule at once; an approved vault album waits for its time", async () => {
    const id = await approved({ publishAt: new Date(Date.now() + 20 * DAY).toISOString() });
    expect((await tick()).dispatched).toBe(1);
    expect(await publication(id)).toMatchObject({ status: "submitting" });

    const album = await approved({ publishAt: new Date(Date.now() + 3 * DAY).toISOString(), media: [{ source: "vault", mediaRef: "m2" }] });
    await sql("update publications set kind = 'vault_album' where id = $1", [album]);
    const due = async () => (await listDueFanslyPublications(app.db, { now: new Date() })).map((one) => one.id);
    expect(await due()).not.toContain(album);
    await sql("update publications set publish_at = now() - interval '1 minute' where id = $1", [album]);
    expect(await due()).toContain(album);
  });
});

describe("a Fansly create goes once, step by step (spec §5, §8.1)", () => {
  it("one dispatch, the account media first, the post after its answer, scheduled with the post's id", async () => {
    const id = await approved();
    const [first, second] = await Promise.all([tick(), tick()]);
    expect(first.dispatched + second.dispatched).toBe(1);
    expect(await publication(id)).toMatchObject({ status: "submitting" });
    let commands = await commandsOf(id);
    expect(commands.map((row) => `${row.step}:${row.state}:${row.priority}`)).toEqual(["account_media:queued:background"]);
    // The engine runs it under its own work row of the planned class.
    const works = await sql<{ resource: string; subject: string }>("select resource, subject from sync_work where resource like 'publish.%'");
    expect(works).toEqual([{ resource: "publish.background", subject: commands[0]!.id }]);

    // In flight: nothing more is queued, however many minutes pass.
    await tick();
    expect(await commandsOf(id)).toHaveLength(1);

    await settleCommand(commands[0]!.id, "answered", { accountMediaIds: ["a1"] });
    expect((await tick()).queued).toBe(1);
    commands = await commandsOf(id);
    expect(commands.map((row) => `${row.step}:${row.state}`)).toEqual(["account_media:answered", "post:queued"]);
    // A post into Fansly's schedule is sent no later than a minute before its time.
    const publishAt = new Date((await sql<{ publish_at: Date }>("select publish_at from publications where id = $1", [id]))[0]!.publish_at);
    expect(commands[1]!.not_after?.getTime()).toBe(publishAt.getTime() - 5 * MIN);

    await settleCommand(commands[1]!.id, "answered", { postId: "p100" });
    await tick();
    expect(await publication(id)).toMatchObject({ status: "scheduled", platform_post_ref: "p100" });
    await tick();
    expect(await commandsOf(id)).toHaveLength(2);
    expect(await sql("select kind, platform, mode from publication_dispatches")).toEqual([{ kind: "create", platform: "fansly", mode: "scheduled" }]);
  });

  it("nothing at all while a route is unverified or the global switch is off: the publication stays approved", async () => {
    const id = await approved();
    // A route the contract did not verify (as the upload's still are).
    const report = await runFanslyPublishingTick(app, { isSendable: () => false });
    expect(report).toMatchObject({ dispatched: 0, routesUnverified: 1 });
    app.config.publishingEnabled = false;
    expect(await tick()).toMatchObject({ sending: false, dispatched: 0 });
    expect(await publication(id)).toMatchObject({ status: "approved" });
    expect(await sql("select id from publication_dispatches")).toEqual([]);
    expect(await sql("select id from fansly_write_commands")).toEqual([]);
  });

  it("five creates of a page in a row, the next ones 10 minutes later", async () => {
    const ids: number[] = [];
    for (let index = 0; index < 6; index += 1) {
      ids.push(await approved({ media: [], text: `post ${index}`, publishAt: new Date(Date.now() + (index + 1) * DAY / 2).toISOString() }));
    }
    for (let round = 0; round < 6; round += 1) {
      await tick();
      for (const row of await sql<{ id: string }>("select id::text from fansly_write_commands where state = 'queued'")) {
        await settleCommand(row.id, "answered", { postId: `p${row.id}` });
      }
    }
    await tick();
    const statuses = await Promise.all(ids.map(async (id) => (await publication(id)).status));
    expect(statuses).toEqual(["scheduled", "scheduled", "scheduled", "scheduled", "scheduled", "approved"]);
    expect((await sql("select id from publication_dispatches")).length).toBe(5);
  });
});

describe("a Fansly create's outcomes (spec §4, §8.2)", () => {
  it("the post's lost answer is unknown and never queued again", async () => {
    const id = await approved();
    await tick();
    await settleCommand((await commandsOf(id))[0]!.id, "answered", { accountMediaIds: ["a1"] });
    await tick();
    await settleCommand((await commandsOf(id))[1]!.id, "unknown", null, "no_answer:timeout");
    await tick();
    expect(await publication(id)).toMatchObject({ status: "unknown", status_reason: "post:no_answer:timeout" });
    await tick();
    expect((await commandsOf(id)).map((row) => `${row.step}:${row.state}`)).toEqual(["account_media:answered", "post:unknown"]);
  });

  it("a step before the post lost: the post never went — missed; Fansly's refusal: rejected", async () => {
    const lost = await approved();
    await tick();
    await settleCommand((await commandsOf(lost))[0]!.id, "unknown", null, "no_answer:timeout");
    await tick();
    expect(await publication(lost)).toMatchObject({ status: "missed", status_reason: "not_sent:account_media_unknown:no_answer:timeout" });

    const refused = await approved({ media: [{ source: "vault", mediaRef: "m2" }], publishAt: new Date(Date.now() + 3 * DAY).toISOString() });
    await tick();
    await settleCommand((await commandsOf(refused))[0]!.id, "rejected", null, "fansly_http_400");
    await tick();
    expect(await publication(refused)).toMatchObject({ status: "rejected", status_reason: "account_media:fansly_http_400" });
    expect(await commandsOf(refused)).toHaveLength(1);
  });

  it("a step a switch held back is queued again when it is back on, inside its window", async () => {
    const id = await approved();
    await tick();
    const [first] = await commandsOf(id);
    expect(await refuseFanslyWriteCommand(app.db, { id: Number(first!.id), reason: "page_publishing_off" })).toBe(true);
    app.config.publishingEnabled = false;
    await tick();
    // Off: the enqueue refuses before writing anything.
    expect((await commandsOf(id)).map((row) => row.state)).toEqual(["refused"]);
    app.config.publishingEnabled = true;
    await tick();
    expect((await commandsOf(id)).map((row) => `${row.step}:${row.state}`)).toEqual(["account_media:refused", "account_media:queued"]);
    expect(await publication(id)).toMatchObject({ status: "submitting" });
  });
});

describe("a Fansly story (spec §3.5)", () => {
  it("goes at its time as urgent work that ends 30 minutes after it", async () => {
    const publishAt = new Date(Date.now() + 2 * MIN);
    const id = await approved({ kind: "story", text: "", publishAt: publishAt.toISOString() });
    expect((await tick({ now: new Date(publishAt.getTime() - MIN) })).dispatched).toBe(0);
    expect((await tick({ now: new Date(publishAt.getTime() + MIN) })).dispatched).toBe(1);
    const [command] = await commandsOf(id);
    expect(command).toMatchObject({ step: "account_media", priority: "urgent" });
    expect(command!.not_after?.getTime()).toBe(publishAt.getTime() + 30 * MIN);
    expect(await sql("select resource from sync_work where resource like 'publish.%'")).toEqual([{ resource: "publish.urgent" }]);
    expect(await sql("select mode from publication_dispatches")).toEqual([{ mode: "story" }]);
  });

  it("too late is missed without a request", async () => {
    const publishAt = new Date(Date.now() + 2 * MIN);
    const id = await approved({ kind: "story", text: "", media: [{ source: "vault", mediaRef: "m3" }], publishAt: publishAt.toISOString() });
    expect((await tick({ now: new Date(publishAt.getTime() + 31 * MIN) })).missed).toBe(1);
    expect(await publication(id)).toMatchObject({ status: "missed", status_reason: "window_passed" });
    expect(await sql("select id from publication_dispatches")).toEqual([]);
    expect(await sql("select id from fansly_write_commands")).toEqual([]);
  });
});

/** The engine's answer to a vault album's media request, its body as the plan derived it (last first). */
async function settleAlbumMedia(id: string | number, albumId: string, mediaIds: string[]) {
  attemptId += 1;
  const body = JSON.stringify({ albumId, mediaIds: [...mediaIds].reverse() });
  expect(await admitFanslyWriteCommand(app.db, {
    id: Number(id), attemptId, workId: 1,
    request: { spec: "publish.vault_album_media", method: "POST", host: "api", pathAndQuery: "/api/v1/vault/albums/media", body, fingerprint: "e".repeat(64) },
  })).toBe(true);
  expect(await settleFanslyWriteCommand(app.db, { id: Number(id), attemptId, to: "answered", reason: null, result: { albumId, added: mediaIds.length } })).toBe(true);
}

/** The album's page as its read back showed it: these media, top first. */
const albumPage = (albumId: string, mediaIds: string[]) => ({
  albumId, before: "0", cards: mediaIds.map((mediaId, index) => ({ id: `e${index}`, mediaId, customFilename: null })),
});

describe("a vault album's album is one (audit, 2026-11-04)", () => {
  const album = (overrides: Partial<PublicationContentBody> = {}) => body({
    kind: "vault_album", text: "Pack", media: [{ source: "vault", mediaRef: "m1" }], publishAt: new Date(Date.now() - MIN).toISOString(), ...overrides,
  });

  const albumOf = async (id: number) => (await sql<{ vault_album_ref: string | null }>("select vault_album_ref from publications where id = $1", [id]))[0]!.vault_album_ref;

  /** An album of the page as the listing collected it. */
  async function listed(ref: string, title: string, gone = false) {
    await sql(
      `insert into creator_vault_albums (page_id, platform, vault_kind, album_ref, title, missing_since, first_observed_at, last_observed_at,
                                         content_hash, source_event_id, source_observation_id, source_account_seq)
       values ($1, 'fansly', 'creator', $2, $3, $4, now(), now(), $5, 1, 1, 1)`,
      [pageId, ref, title, gone ? new Date() : null, HASH],
    );
  }

  const steps = async (id: number) => (await commandsOf(id)).map((row) => `${row.step}:${row.state}`);

  it("the album its create made is recorded at once; one of that title drafted before it existed goes there too — never a second create", async () => {
    const first = await approved(album());
    const second = await approved(album({ media: [{ source: "vault", mediaRef: "m2" }] }));
    // Drafted before the page had an album of that title: neither names one.
    expect([await albumOf(first), await albumOf(second)]).toEqual([null, null]);
    await tick();
    expect(await steps(first)).toEqual(["album_create:queued"]);
    await settleCommand((await commandsOf(first))[0]!.id, "answered", { albumId: "al1" });
    await tick();
    // Recorded before its files go in, whatever comes after.
    expect(await albumOf(first)).toBe("al1");
    expect(await steps(first)).toEqual(["album_create:answered", "album_media:queued"]);
    // Its next step still stands on its approval: the album its create made is no change to it.
    const { approved_revision_id: revisionId } = (await sql<{ approved_revision_id: string }>("select approved_revision_id::text from publications where id = $1", [first]))[0]!;
    expect(await checkApprovedPublication(app.db, first, { statuses: ["approved", "submitting"], revisionId: Number(revisionId) })).toMatchObject({ ok: true });
    await settleAlbumMedia((await commandsOf(first))[1]!.id, "al1", ["m1"]);
    await tick();
    // Read back before it is called published (0352).
    expect(await steps(first)).toEqual(["album_create:answered", "album_media:answered", "album_read:queued"]);
    await settleCommand((await commandsOf(first))[2]!.id, "answered", albumPage("al1", ["m1"]));
    await tick();
    expect(await publication(first)).toMatchObject({ status: "published" });
    // The second: right before it would make an album, it finds the first one's and fills it.
    expect(await albumOf(second)).toBe("al1");
    expect(await steps(second)).toEqual(["album_media:queued"]);
    await settleAlbumMedia((await commandsOf(second))[0]!.id, "al1", ["m2"]);
    await tick();
    await settleCommand((await commandsOf(second))[1]!.id, "answered", albumPage("al1", ["m2", "m1"]));
    await tick();
    expect(await publication(second)).toMatchObject({ status: "published" });
    expect(await albumOf(second)).toBe("al1");
  });

  it("a create refused before it left looks again before it goes again; two albums of the title: it stops and makes none", async () => {
    const later = await approved(album({ text: "Later" }));
    await tick();
    const [create] = await commandsOf(later);
    expect(await refuseFanslyWriteCommand(app.db, { id: Number(create!.id), reason: "page_publishing_off" })).toBe(true);
    // Meanwhile the listing collected an album of that title.
    await listed("al3", "Later");
    await tick();
    expect(await albumOf(later)).toBe("al3");
    await tick();
    expect(await steps(later)).toEqual(["album_create:refused", "album_media:queued"]);
    await settleAlbumMedia((await commandsOf(later))[1]!.id, "al3", ["m1"]);
    await tick();
    await settleCommand((await commandsOf(later))[2]!.id, "answered", albumPage("al3", ["m1"]));
    await tick();
    expect(await publication(later)).toMatchObject({ status: "published" });

    const twin = await approved(album({ text: "Twin" }));
    await listed("al8", "Twin");
    await listed("al9", "Twin");
    await tick();
    expect(await publication(twin)).toMatchObject({ status: "missed", status_reason: "not_sent:album_title_ambiguous:2:al8,al9" });
    expect(await commandsOf(twin)).toEqual([]);
  });

  it("is published only once read back as approved; a file the album does not hold: unknown, named (0352)", async () => {
    const pack = await approved(album({ text: "Read", media: [{ source: "vault", mediaRef: "m4" }, { source: "vault", mediaRef: "m5" }] }));
    await tick();
    await settleCommand((await commandsOf(pack))[0]!.id, "answered", { albumId: "al4" });
    await tick();
    await settleAlbumMedia((await commandsOf(pack))[1]!.id, "al4", ["m4", "m5"]);
    await tick();
    const [read] = (await commandsOf(pack)).filter((row) => row.step === "album_read");
    expect(read).toMatchObject({ state: "queued" });
    // The album shows the first file and then an older card, not the second.
    await settleCommand(read!.id, "answered", albumPage("al4", ["m4", "m-old"]));
    await tick();
    expect(await publication(pack)).toMatchObject({ status: "unknown", status_reason: "files_missing:1:m5" });
    expect(await albumOf(pack)).toBe("al4");
  });

  it("a create whose answer was lost may have made the album: unknown, never a second create", async () => {
    const lost = await approved(album());
    await tick();
    await settleCommand((await commandsOf(lost))[0]!.id, "unknown", null, "no_answer:timeout");
    await tick();
    expect(await publication(lost)).toMatchObject({ status: "unknown", status_reason: "album_create:no_answer:timeout" });
    expect(await steps(lost)).toEqual(["album_create:unknown"]);
  });

  it("a draft names its album by id: one the listing or a publication of the page knows, whatever its title now", async () => {
    await listed("al5", "Old title");
    const draft = (vaultAlbumRef: string, text = "New title") =>
      createPublicationDraft(app.db, { pageId, body: album({ text, vaultAlbumRef }), author: { kind: "human", userId: ownerId }, idempotencyKey: null });
    expect(await draft("al5")).toMatchObject({ vaultAlbumRef: "al5", text: "New title" });
    await expect(draft("al404")).rejects.toThrow(/not an album of this page Hub knows/);
    // One only a publication of the page knows yet: the album its create made.
    const made = await approved(album({ text: "Made" }));
    await tick();
    await settleCommand((await commandsOf(made))[0]!.id, "answered", { albumId: "al6" });
    await tick();
    expect(await draft("al6", "Renamed")).toMatchObject({ vaultAlbumRef: "al6" });
    // Gone from the last full listing: no more.
    await listed("al6", "Renamed", true);
    await expect(draft("al6", "Renamed again")).rejects.toThrow(/not an album of this page Hub knows/);
  });
});

describe("the minute's job follows its creates each second, not once a minute", () => {
  /** A clock the loop's waits move on; each wait plays the page's engine: what is queued and due is answered. */
  function engine(answer: (step: string) => Record<string, unknown> | null) {
    let at = Date.now();
    const waits: number[] = [];
    return {
      waits,
      clock: () => new Date(at),
      sleep: async (ms: number) => {
        waits.push(ms);
        at += ms;
        const due = await sql<{ id: string; step: string }>(
          "select id::text, step from fansly_write_commands where state = 'queued' and not_before <= $1 order by id", [new Date(at)],
        );
        for (const row of due) {
          const result = answer(row.step);
          if (result !== null) await settleCommand(row.id, "answered", result);
        }
      },
    };
  }

  it("a post's chain advances across consecutive loop passes in seconds without waiting for a minute boundary", async () => {
    const id = await approved();
    const played = engine((step) => (step === "post" ? { postId: "p7" } : { accountMediaIds: ["a1"] }));
    const first = await tick({ now: played.clock() });
    expect(first).toMatchObject({ dispatched: 1, inFlight: 1 });
    expect(nextFanslyPublishingDelayMs(first, played.clock())).toBe(FANSLY_PUBLISHING_LOOP_ACTIVE_MS);

    let queued = 0;
    let settled = 0;
    for (let step = 0; step < 5; step += 1) {
      await played.sleep(FANSLY_PUBLISHING_LOOP_ACTIVE_MS);
      const pass = await tick({ now: played.clock() });
      queued += pass.queued;
      settled += pass.settled;
      if (settled > 0) break;
    }
    expect(await publication(id)).toMatchObject({ status: "scheduled", platform_post_ref: "p7" });
    expect((await commandsOf(id)).map((row) => `${row.step}:${row.state}`)).toEqual(["account_media:answered", "post:answered"]);
    expect({ queued, settled }).toEqual({ queued: 1, settled: 1 });
    expect(played.waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThan(5_000);
  });

  it("a refused step goes again a minute after its refusal, and holds its page meanwhile", async () => {
    const first = await approved();
    const second = await approved({ media: [], text: "next one", publishAt: new Date(Date.now() + 3 * DAY).toISOString() });
    const played = engine(() => null);
    expect((await tick({ now: played.clock() })).dispatched).toBe(1);
    const [queued] = await commandsOf(first);
    expect(await refuseFanslyWriteCommand(app.db, { id: Number(queued!.id), reason: "not_sent:not_sent:write_refused" })).toBe(true);
    const requeued = await tick({ now: played.clock() });
    expect(requeued).toMatchObject({ queued: 1, inFlight: 1 });
    const rows = await sql<{ state: string; not_before: Date; settled_at: Date | null }>(
      "select state, not_before, settled_at from fansly_write_commands where publication_id = $1 order by id", [first],
    );
    expect(rows.map((row) => row.state)).toEqual(["refused", "queued"]);
    expect(new Date(rows[1]!.not_before).getTime() - new Date(rows[0]!.settled_at!).getTime()).toBeGreaterThanOrEqual(FANSLY_STEP_RETRY_GAP_MS);
    // Waiting for the 1-minute retry backoff: idle cadence (5 s), and the page is still held by the first publication.
    const waiting = await tick({ now: new Date(played.clock().getTime() + MIN / 2) });
    expect(nextFanslyPublishingDelayMs(waiting, new Date(played.clock().getTime() + MIN / 2))).toBe(FANSLY_PUBLISHING_LOOP_IDLE_MS);
    expect(await publication(second)).toMatchObject({ status: "approved" });
  });

  it("runFanslyPublishingTickExclusive skips when another session holds the advisory lock and runs once released", async () => {
    const id = await approved({ media: [] });
    const holder = await app.pool.connect();
    try {
      const locked = await holder.query<{ locked: boolean }>(
        "select pg_try_advisory_lock($1, $2) as locked",
        [FANSLY_PUBLISHING_LOOP_LOCK_NS, FANSLY_PUBLISHING_LOOP_LOCK_KEY],
      );
      expect(locked.rows[0]?.locked).toBe(true);
      expect(await runFanslyPublishingTickExclusive(app, { isSendable: () => true })).toBeNull();
      expect(await publication(id)).toMatchObject({ status: "approved" });
      await holder.query("select pg_advisory_unlock($1, $2)", [FANSLY_PUBLISHING_LOOP_LOCK_NS, FANSLY_PUBLISHING_LOOP_LOCK_KEY]);
    } finally {
      holder.release();
    }
    const report = await runFanslyPublishingTickExclusive(app, { isSendable: () => true });
    expect(report).toMatchObject({ dispatched: 1, inFlight: 1 });
    expect(await publication(id)).toMatchObject({ status: "submitting" });

    // Loop starts and stops cleanly without lingering timers.
    const loop = startFanslyPublishingLoop(app, { isSendable: () => true });
    await loop.stop();
  });

  it("isolates a failing dispatch in followAll: keeps its page busy without stalling another page", async () => {
    const brokenId = await approved({ media: [] });
    const secondOnBrokenPage = await approved({ media: [], text: "second on broken page", publishAt: new Date(Date.now() + 3 * DAY).toISOString() });
    const otherPage = await seedSyncPage({ db: app.db as unknown as Database, pool: testDb!.pool }, { mode: "live", guard: "fansly_sync_engine" });
    await sql("update sync_pages set transport = 'browser' where page_id = $1", [otherPage.pageId]);
    await sql(
      `insert into page_walls (page_id, platform, wall_ref, name, default_wall, main_wall, first_observed_at, last_observed_at,
                               content_hash, source_event_id, source_observation_id, source_account_seq)
       values ($1, 'fansly', 'wall-main', 'Main', true, true, now(), now(), $2, 1, 1, 1)`,
      [otherPage.pageId, HASH],
    );
    await sql("insert into page_publishing_settings (page_id, enabled) values ($1, true)", [otherPage.pageId]);
    const otherDraft = await createPublicationDraft(app.db, {
      pageId: otherPage.pageId,
      body: body({ text: "other page post", media: [] }),
      author: { kind: "human", userId: ownerId },
      idempotencyKey: null,
    });
    const [otherApproved] = await approvePublications(app.db, {
      items: [{ id: otherDraft.id, version: otherDraft.version }],
      userId: ownerId,
    });
    expect(otherApproved?.outcome, JSON.stringify(otherApproved)).toBe("approved");

    // Dispatch both pages so both are submitting.
    expect((await tick()).dispatched).toBe(2);
    expect(await publication(brokenId)).toMatchObject({ status: "submitting" });
    expect(await publication(otherDraft.id)).toMatchObject({ status: "submitting" });
    const otherCmds = await commandsOf(otherDraft.id);
    await settleCommand(otherCmds[0]!.id, "answered", { postId: "p-other" });

    // Inject a failure only when reading commands of brokenId's dispatch.
    const brokenDispatchId = Number((await sql<{ id: string }>("select id::text from publication_dispatches where publication_id = $1", [brokenId]))[0]!.id);
    const originalExecute = app.db.execute.bind(app.db);
    let injected = 0;
    const renderChunks = (query: unknown): string => {
      if (typeof query === "string") return query;
      if (typeof query !== "object" || query === null || !("queryChunks" in query)) return "";
      return (query as { queryChunks: unknown[] }).queryChunks.map((chunk) => {
        if (typeof chunk === "object" && chunk !== null && "value" in chunk) {
          const val = (chunk as { value: unknown }).value;
          return Array.isArray(val) ? val.join("") : String(val);
        }
        return String(chunk);
      }).join("");
    };
    const faultApp: AppContext = {
      ...app,
      db: Object.assign(Object.create(Object.getPrototypeOf(app.db)), app.db, {
        execute: ((query: unknown) => {
          const rendered = renderChunks(query);
          if (rendered.includes("fansly_write_commands") && rendered.includes(`dispatch_id = ${brokenDispatchId}`) && injected === 0) {
            injected += 1;
            return Promise.reject(new Error("simulated dispatch failure"));
          }
          return originalExecute(query as never);
        }) as typeof app.db.execute,
      }),
    };

    const report = await runFanslyPublishingTick(faultApp, { isSendable: () => true });
    expect(injected).toBe(1);
    expect(report.settled).toBe(1);
    // Other page settled cleanly despite the failure on brokenId.
    expect(await publication(otherDraft.id)).toMatchObject({ status: "scheduled", platform_post_ref: "p-other" });
    // Broken page stayed marked busy, so its queued second post was NOT dispatched beside it.
    expect(await publication(secondOnBrokenPage)).toMatchObject({ status: "approved" });
  });

  it("isolates a due publication whose create fails to begin: its page stays busy, another page's still goes", async () => {
    const first = await approved({ media: [], text: "first on page A", publishAt: new Date(Date.now() + 2 * DAY).toISOString() });
    const later = await approved({ media: [], text: "later on page A", publishAt: new Date(Date.now() + 4 * DAY).toISOString() });
    const otherPage = await seedSyncPage({ db: app.db as unknown as Database, pool: testDb!.pool }, { mode: "live", guard: "fansly_sync_engine" });
    await sql("update sync_pages set transport = 'browser' where page_id = $1", [otherPage.pageId]);
    await sql(
      `insert into page_walls (page_id, platform, wall_ref, name, default_wall, main_wall, first_observed_at, last_observed_at,
                               content_hash, source_event_id, source_observation_id, source_account_seq)
       values ($1, 'fansly', 'wall-main', 'Main', true, true, now(), now(), $2, 1, 1, 1)`,
      [otherPage.pageId, HASH],
    );
    await sql("insert into page_publishing_settings (page_id, enabled) values ($1, true)", [otherPage.pageId]);
    const otherDraft = await createPublicationDraft(app.db, {
      pageId: otherPage.pageId,
      body: body({ text: "other page post", media: [], publishAt: new Date(Date.now() + 3 * DAY).toISOString() }),
      author: { kind: "human", userId: ownerId },
      idempotencyKey: null,
    });
    const [otherApproved] = await approvePublications(app.db, { items: [{ id: otherDraft.id, version: otherDraft.version }], userId: ownerId });
    expect(otherApproved?.outcome, JSON.stringify(otherApproved)).toBe("approved");
    expect((await listDueFanslyPublications(app.db, { now: new Date() })).map((one) => one.id)).toEqual([first, otherDraft.id, later]);

    // The first create's transaction (due[0]'s) breaks before anything is written.
    const originalTransaction = app.db.transaction.bind(app.db);
    let broken = 0;
    const faultApp: AppContext = {
      ...app,
      db: Object.assign(Object.create(Object.getPrototypeOf(app.db)), app.db, {
        transaction: ((...args: Parameters<typeof app.db.transaction>) => {
          if (broken === 0) {
            broken += 1;
            return Promise.reject(new Error("simulated begin failure"));
          }
          return originalTransaction(...args);
        }) as typeof app.db.transaction,
      }),
    };

    const report = await runFanslyPublishingTick(faultApp, { isSendable: () => true });
    expect(broken).toBe(1);
    expect(report.dispatched).toBe(1);
    // Page A: the broken one left as it was, its later one not begun beside it this pass.
    expect(await publication(first)).toMatchObject({ status: "approved" });
    expect(await publication(later)).toMatchObject({ status: "approved" });
    expect(await commandsOf(first)).toEqual([]);
    // Page B went all the same.
    expect(await publication(otherDraft.id)).toMatchObject({ status: "submitting" });
    // The next pass begins page A's first again.
    expect((await tick()).dispatched).toBe(1);
    expect(await publication(first)).toMatchObject({ status: "submitting" });
    expect(await publication(later)).toMatchObject({ status: "approved" });
  });
});
