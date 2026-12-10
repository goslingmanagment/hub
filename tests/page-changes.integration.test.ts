import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { insertAgentKey, insertModelForbiddenWord, type Database } from "@agency_hub_core/db";
import { sha256Hex } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { AGENT_KEY_TOKEN_PREFIX, createUserAccount } from "../apps/runtime/src/services/auth.ts";
import { managedPageByLabel, switchPageManage } from "../apps/runtime/src/services/page-changes/service.ts";
import { resetIntegrationDatabase, startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { seedSyncPage } from "./helpers/sync-engine-host.ts";

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

/**
 * Page management's doors (0463, docs/plans/2026-12-10-page-management): fail closed on the page's own switch for a
 * prepare and an approval, and on the global one for an approval; a key without the right is 403, a page outside its
 * grant 404; the same key with the same request answers the same set, with another one 409; an approval as shown
 * (its sha256) queues one work row per change of `manage.background`, nothing else; one open change per thing; the
 * model's forbidden words refuse a change before anything is written.
 */

const DAY = 24 * 60 * 60_000;
const WRITER = `${AGENT_KEY_TOKEN_PREFIX}page-writer`;
const APPROVER = `${AGENT_KEY_TOKEN_PREFIX}page-approver`;
const OUTSIDE = `${AGENT_KEY_TOKEN_PREFIX}page-outside`;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let pageId = 0;
let ownerId = 0;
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

beforeEach(async (context) => {
  if (!testDb) {
    context.skip();
    return;
  }
  await resetIntegrationDatabase(testDb.pool);
  app = createTestAppContext(testDb);
  app.config.pageManageEnabled = false;
  ({ pageId } = await seedSyncPage({ db: app.db as unknown as Database, pool: testDb.pool }, { label: "lilly-1", mode: "live", guard: "fansly_sync_engine" }));
  const { pageId: otherPageId } = await seedSyncPage({ db: app.db as unknown as Database, pool: testDb.pool }, { label: "lora-1" });
  await sql("update sync_pages set transport = 'browser' where page_id = $1", [pageId]);
  ownerId = (await createUserAccount(app, { username: "owner", role: "owner", password: "owner-password-for-tests" }, { source: "cli" })).id;
  for (const [token, name, capabilities, pageIds] of [
    [WRITER, "page-writer", ["write:page_changes"], [pageId]],
    [APPROVER, "page-approver", ["write:page_changes", "approve:page_changes"], [pageId]],
    [OUTSIDE, "page-outside", ["write:page_changes", "approve:page_changes"], [otherPageId]],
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
  server = await buildApiServer(app);
  await server.ready();
});

const call = (token: string, method: "GET" | "POST", path: string, payload?: Record<string, unknown>) =>
  server!.inject({ method, url: `/api/v1/agent/pages/${path}`, headers: { authorization: `Bearer ${token}` }, ...(payload === undefined ? {} : { payload }) });
const prepare = (token: string, payload: Record<string, unknown>, page = "lilly-1") => call(token, "POST", `${page}/page-changes`, payload);
const NAME = { changes: [{ kind: "display_name", displayName: "Lily" }], reason: "the brand book's name", idempotencyKey: "k-1" };
const manageOn = async () => switchPageManage(app, await managedPageByLabel(app.db, "lilly-1", "live"), { enabled: true }, ownerId, { source: "cli", actorUserId: ownerId });
const work = () => sql<{ resource: string; subject: string }>("select resource, subject from sync_work where resource = 'manage.background' order by subject");

describe("page changes", () => {
  it("fail closed: the page's management off prepares nothing; no right 403; a page outside the grant 404", async () => {
    const off = await prepare(WRITER, NAME);
    expect(off.statusCode, off.body).toBe(409);
    expect(off.json()).toMatchObject({ reason: "page_manage_off" });
    expect((await prepare(OUTSIDE, NAME)).statusCode).toBe(404);
    expect((await call(WRITER, "POST", "lilly-1/page-changes/1/approve", { setSha256: "a".repeat(64), reason: "go on", idempotencyKey: "a-1" })).statusCode).toBe(403);
    expect(await sql("select id from page_change_sets")).toEqual([]);
  });

  it("prepares against what Hub knows, answers its key, approves only as shown with both switches on: one work row per change", async () => {
    await manageOn();
    const prepared = await prepare(WRITER, NAME);
    expect(prepared.statusCode, prepared.body).toBe(200);
    const set = prepared.json();
    expect(set).toMatchObject({ pageLabel: "lilly-1", status: "draft", source: "agent_key", allowedActions: ["discard"] });
    expect(set.changes).toEqual([expect.objectContaining({ kind: "display_name", entityKey: "display_name", status: "draft", before: null, steps: [expect.objectContaining({ route: "manage.display_name", state: "pending" })] })]);
    // The same key: the same set; with another request: 409.
    expect((await prepare(WRITER, NAME)).json()).toMatchObject({ id: set.id });
    expect((await prepare(WRITER, { ...NAME, changes: [{ kind: "display_name", displayName: "Lilly" }] })).json()).toMatchObject({ reason: "idempotency_key_reused" });
    // One open change of a thing.
    expect((await prepare(WRITER, { ...NAME, idempotencyKey: "k-2", changes: [{ kind: "display_name", displayName: "Lilly" }] })).json()).toMatchObject({ reason: "entity_busy" });

    // The global switch off: nothing approved, nothing queued.
    const approve = (sha: string, key = "a-1") => call(APPROVER, "POST", `lilly-1/page-changes/${set.id}/approve`, { setSha256: sha, reason: "the owner's yes", idempotencyKey: key });
    const blocked = await approve(set.setSha256);
    expect(blocked.statusCode, blocked.body).toBe(409);
    expect(blocked.json()).toMatchObject({ reason: "page_manage_off" });
    expect(await work()).toEqual([]);

    app.config.pageManageEnabled = true;
    const shown = (await call(APPROVER, "GET", `lilly-1/page-changes/${set.id}`)).json();
    expect(shown.allowedActions).toEqual(["approve", "discard"]);
    expect((await approve("b".repeat(64))).json()).toMatchObject({ reason: "set_changed" });
    const approved = await approve(set.setSha256);
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json()).toMatchObject({ status: "approved", approvedBy: { kind: "agent", name: "page-approver" } });
    expect(await work()).toEqual([{ resource: "manage.background", subject: String(set.changes[0].id) }]);
    // Again with its key: as it is; no command is written by an approval (the page's actor writes one per step).
    expect((await approve(set.setSha256)).json()).toMatchObject({ status: "approved" });
    expect(await sql("select id from fansly_write_commands")).toEqual([]);
    expect(await sql("select event from object_events where object_type = 'page_change_set' order by id")).toEqual([{ event: "page_change_set.prepared" }, { event: "page_change_set.approved" }]);
  });

  it("the model's forbidden words refuse a change before anything is written", async () => {
    await manageOn();
    const modelId = Number((await sql<{ model_id: string }>("select model_id::text from pages where id = $1", [pageId]))[0]!.model_id);
    await insertModelForbiddenWord(app.db, { modelId, term: "teen", matchKind: "word", severity: "blocking", note: null, userId: ownerId });
    const refused = await prepare(WRITER, { changes: [{ kind: "tags", tags: ["Teen"] }], reason: "tags", idempotencyKey: "t-1" });
    expect(refused.statusCode, refused.body).toBe(400);
    expect(refused.json()).toMatchObject({ reason: "forbidden_word" });
    expect(await sql("select id from page_change_sets")).toEqual([]);
  });
});
