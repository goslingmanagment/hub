import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  admitFanslyWriteCommand,
  createFanslyPage,
  getFanslyWriteCommand,
  getFanslyWriteDispatch,
  insertFanslyPostCommand,
  insertFanslyWriteCommand,
  insertPageChange,
  insertPageChangeSet,
  insertPageChangeStep,
  insertPublication,
  insertPublicationDispatch,
  insertPublicationRevision,
  listFanslyWriteCommandsOfDispatch,
  refuseExpiredQueuedFanslyWriteCommands,
  refuseFanslyWriteCommand,
  requeueFanslyWriteCommand,
  settleFanslyWriteCommand,
  transitionPublication,
  type Database,
  type FanslyWriteRequestRecord,
} from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount } from "../apps/runtime/src/services/auth.ts";
import { enqueueFanslyWriteCommand, FanslyWriteRefusedError } from "../apps/runtime/src/sync/fansly/publish/enqueue.ts";
import { databaseWriteStore } from "../apps/runtime/src/sync/fansly/publish/module.ts";
import { resetIntegrationDatabase, startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { seedSyncPage } from "./helpers/sync-engine-host.ts";

// Wall posts PR 6: the table of a page's Fansly write commands (0300). A
// request of a dispatch is queued once; it leaves `queued` only by its
// admission, with its fingerprint; it comes back only when its attempt never
// left; it is settled once. And no write can be queued while the routes are
// unverified, whatever the switches say.

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let pageId = 0;
let publicationId = 0;
let dispatchId = 0;

const FINGERPRINT = "d".repeat(64);
const REQUEST: FanslyWriteRequestRecord = {
  spec: "publish.post", method: "POST", host: "api", pathAndQuery: "/api/v1/post?ngsw-bypass=true", body: "{}", fingerprint: FINGERPRINT,
};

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
  app = createTestAppContext(testDb);
  ({ pageId } = await seedSyncPage({ db: app.db as unknown as Database, pool: testDb.pool }, { mode: "live", guard: "fansly_sync_engine" }));
  const ownerId = (await createUserAccount(app, { username: "owner", role: "owner", password: "owner-password-for-tests" }, { source: "cli" })).id;
  const modelId = Number((await testDb.pool.query<{ model_id: string }>("select model_id from pages where id = $1", [pageId])).rows[0]!.model_id);
  ({ id: publicationId } = await insertPublication(app.db, {
    pageId, kind: "subscriber_post", text: "hello", publishAt: new Date(Date.now() + 2 * 86_400_000), expiresAt: null,
    wallRefs: ["w1"], tierRefs: [], priceMills: null, repost: false, pinWallRefs: [], replyLock: [], subscribersOnly: false, extraAttachments: [], media: [],
    author: { kind: "human", userId: ownerId }, idempotencyKey: null, findings: [],
  }));
  const revisionId = await insertPublicationRevision(app.db, {
    publicationId, fingerprint: "c".repeat(64), form: { v: 1 }, pageId, platformAccountRef: null, ofapiAccountRef: null,
    ofapiBindingGeneration: 0, modelId, approvedByUserId: ownerId,
  });
  expect(await transitionPublication(app.db, { id: publicationId, from: "draft", to: "approved", actor: { kind: "human", userId: ownerId }, approvedRevisionId: revisionId })).toBe(true);
  const dispatch = await insertPublicationDispatch(app.db, {
    publicationId, revisionId, kind: "create", platform: "fansly", ofapiActionIntentId: null, mode: "scheduled",
  });
  dispatchId = dispatch!.id;
});

const queue = (step: "post" | "account_media" = "post") => insertFanslyWriteCommand(app.db, {
  dispatchId, step, item: "", priority: "background", notBefore: new Date(), notAfter: null,
});

describe("fansly_write_commands", () => {
  it("queues one request per dispatch, step and item; a refused one may be queued again", async () => {
    const first = await queue();
    expect(first).toMatchObject({ pageId, publicationId, dispatchId, step: "post", item: "", state: "queued", attemptId: null });
    expect(await queue()).toBeNull();
    const media = await queue("account_media");
    expect(await refuseFanslyWriteCommand(app.db, { id: media!.id, reason: "publishing_off" })).toBe(true);
    expect(await refuseFanslyWriteCommand(app.db, { id: media!.id, reason: "again" })).toBe(false);
    const again = await queue("account_media");
    expect(again).not.toBeNull();
    expect((await listFanslyWriteCommandsOfDispatch(app.db, dispatchId)).map((row) => `${row.step}:${row.state}`))
      .toEqual(["post:queued", "account_media:refused", "account_media:queued"]);
    expect(await getFanslyWriteDispatch(app.db, dispatchId)).toMatchObject({ publicationId, pageId, kind: "create", platform: "fansly" });
  });

  it("leaves queued only by its admission with its fingerprint, comes back only unsent, and settles once", async () => {
    const command = (await queue())!;
    expect(await admitFanslyWriteCommand(app.db, { id: command.id, attemptId: 8, workId: 1, request: REQUEST })).toBe(true);
    // One admission: a second one finds it sending.
    expect(await admitFanslyWriteCommand(app.db, { id: command.id, attemptId: 9, workId: 1, request: REQUEST })).toBe(false);
    expect(await getFanslyWriteCommand(app.db, command.id)).toMatchObject({ state: "sending", attemptId: 8, requestFingerprint: FINGERPRINT, request: REQUEST });
    // Only its own attempt moves it.
    expect(await requeueFanslyWriteCommand(app.db, { id: command.id, attemptId: 9, reason: "not_sent" })).toBe(false);
    expect(await requeueFanslyWriteCommand(app.db, { id: command.id, attemptId: 8, reason: "not_sent:pace" })).toBe(true);
    expect(await getFanslyWriteCommand(app.db, command.id)).toMatchObject({ state: "queued", attemptId: null, notSentCount: 1 });
    expect(await admitFanslyWriteCommand(app.db, { id: command.id, attemptId: 10, workId: 1, request: REQUEST })).toBe(true);
    expect(await settleFanslyWriteCommand(app.db, { id: command.id, attemptId: 10, to: "answered", reason: null, result: { postId: "p1" }, httpStatus: 200, observationId: 5 })).toBe(true);
    expect(await settleFanslyWriteCommand(app.db, { id: command.id, attemptId: 10, to: "unknown", reason: "late" })).toBe(false);
    expect(await requeueFanslyWriteCommand(app.db, { id: command.id, attemptId: 10, reason: "not_sent" })).toBe(false);
    expect(await getFanslyWriteCommand(app.db, command.id)).toMatchObject({ state: "answered", result: { postId: "p1" }, httpStatus: 200, observationId: 5 });
  });

  it("refuses a row that went without its attempt and fingerprint", async () => {
    const command = (await queue())!;
    await expect(testDb!.pool.query("update fansly_write_commands set state = 'sending' where id = $1", [command.id])).rejects.toThrow(/fansly_write_commands_attempt_check/);
    await expect(testDb!.pool.query("update fansly_write_commands set state = 'unknown', settled_at = now(), attempt_id = 3, admitted_at = now() where id = $1", [command.id]))
      .rejects.toThrow(/fansly_write_commands_attempt_check/);
  });

  it("reads the approval without consequences: a changed publication stays where it is", async () => {
    const command = (await queue())!;
    // The revision's fingerprint is not the publication's: the check says so, and moves nothing.
    expect(await databaseWriteStore.readDeriveContext(app.db, command)).toMatchObject({ ok: false, reason: expect.stringMatching(/^approval_(content|account)_changed$/) });
    const status = await testDb!.pool.query<{ status: string }>("select status from publications where id = $1", [publicationId]);
    expect(status.rows[0]!.status).toBe("approved");
  });
});

describe("no write can be queued while its route is unverified", () => {
  it("every switch on: still refused, nothing written", async () => {
    await testDb!.pool.query("insert into page_publishing_settings (page_id, enabled) values ($1, true)", [pageId]);
    // A route the contract did not verify (every route of today's chains is).
    const enqueue = () => enqueueFanslyWriteCommand(app.db, {
      dispatchId, step: "post", item: "", priority: "background", notBefore: new Date(), notAfter: null, config: { publishingEnabled: true }, isSendable: () => false,
    });
    await expect(enqueue()).rejects.toThrow(FanslyWriteRefusedError);
    await expect(enqueue()).rejects.toThrow(/route_unverified/);
    const rows = await testDb!.pool.query<{ n: number }>("select count(*)::int as n from fansly_write_commands");
    const works = await testDb!.pool.query<{ n: number }>("select count(*)::int as n from sync_work where resource like 'publish.%'");
    expect(rows.rows[0]!.n).toBe(0);
    expect(works.rows[0]!.n).toBe(0);
  });
});

describe("refuseExpiredQueuedFanslyWriteCommands", () => {
  it("refuses expired queued publication and standalone commands past grace, leaving active, sending, manage, and test-realm rows alone", async () => {
    const now = Date.now();
    const expired = await insertFanslyWriteCommand(app.db, {
      dispatchId, step: "post", item: "", priority: "background",
      notBefore: new Date(now - 10 * 60_000), notAfter: new Date(now - 5 * 60_000),
    });
    const standalone = await insertFanslyPostCommand(app.db, {
      pageId, step: "post_delete", postRef: "post-99",
      notBefore: new Date(now - 10 * 60_000), notAfter: new Date(now - 5 * 60_000),
    });
    const withinGrace = await insertFanslyWriteCommand(app.db, {
      dispatchId, step: "account_media", item: "media:0", priority: "background",
      notBefore: new Date(now - 10 * 60_000), notAfter: new Date(now - 10_000),
    });
    const sending = await insertFanslyWriteCommand(app.db, {
      dispatchId, step: "account_media", item: "media:1", priority: "background",
      notBefore: new Date(now - 10 * 60_000), notAfter: new Date(now - 5 * 60_000),
    });
    expect(await admitFanslyWriteCommand(app.db, { id: sending!.id, attemptId: 42, workId: 1, request: REQUEST })).toBe(true);

    // A test-realm page's expired command is ignored by the live sweeper.
    const testModelId = Number((await testDb!.pool.query<{ id: string }>(
      "insert into models (slug, name, is_test) values ('t-sweeper', 'T Sweeper', true) returning id",
    )).rows[0]!.id);
    const testPage = await createFanslyPage(app.db, { modelId: testModelId, label: "t-sweeper-1" });
    const testCmd = await insertFanslyPostCommand(app.db, {
      pageId: testPage!.id, step: "post_delete", postRef: "post-test",
      notBefore: new Date(now - 10 * 60_000), notAfter: new Date(now - 5 * 60_000),
    });

    // A page change's step (0463): its own module settles it, never the publications' sweeper — even past a window.
    const ownerId = Number((await testDb!.pool.query<{ id: string }>("select id::text as id from users where username = 'owner'")).rows[0]!.id);
    const set = await insertPageChangeSet(app.db, {
      pageId, title: null, source: "owner_ui", parentChangeSetId: null, idempotencyKey: "sweeper-manage", reason: "a tag for the sweeper test",
      preparedByUserId: ownerId, preparedByAgentKeyId: null,
    });
    const change = await insertPageChange(app.db, {
      pageId, changeSetId: set!.id, seqNo: 1, kind: "tags", entityKey: "tags", entityRef: null,
      beforeSnapshot: { tags: [] }, desired: { tags: ["a"] }, desiredSha256: "e".repeat(64), undoOfChangeId: null,
    });
    const step = await insertPageChangeStep(app.db, {
      pageId, changeId: change.id, seqNo: 1, stepKind: "manage.tag_add", targetRef: null, intent: { tag: "a" }, expectedIntermediate: undefined,
    });
    const manage = Number((await testDb!.pool.query<{ id: string }>(
      `insert into fansly_write_commands (page_id, dispatch_id, publication_id, step, item, priority, not_before, not_after, page_change_step_id)
       values ($1, null, null, 'manage_tag_add', '', 'background', $2, $3, $4) returning id::text as id`,
      [pageId, new Date(now - 10 * 60_000), new Date(now - 5 * 60_000), step.id],
    )).rows[0]!.id);

    const refused = await refuseExpiredQueuedFanslyWriteCommands(app.db, { graceMs: 60_000, limit: 200 });
    expect(refused).toBe(2);
    expect(await getFanslyWriteCommand(app.db, expired!.id)).toMatchObject({ state: "refused", stateReason: "window_passed" });
    expect(await getFanslyWriteCommand(app.db, standalone!.id)).toMatchObject({ state: "refused", stateReason: "window_passed" });
    expect(await getFanslyWriteCommand(app.db, withinGrace!.id)).toMatchObject({ state: "queued" });
    expect(await getFanslyWriteCommand(app.db, sending!.id)).toMatchObject({ state: "sending" });
    expect(await getFanslyWriteCommand(app.db, testCmd!.id)).toMatchObject({ state: "queued" });
    expect(await getFanslyWriteCommand(app.db, manage)).toMatchObject({ state: "queued", pageChangeStepId: step.id });
  });
});
