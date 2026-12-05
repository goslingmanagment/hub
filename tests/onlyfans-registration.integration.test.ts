import { createHash } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createDb,
  createFanslyPage,
  createModel,
  createOnlyFansPage,
  createPool,
  fillOnlyfansJoinDays,
  insertObservation,
  setPageOfapiAccountId,
  upsertFanPages,
  upsertFans,
} from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { readClientDeletedMessages } from "../apps/runtime/src/services/client-deleted-messages.ts";
import { runOfapiFanAccountCheck } from "../apps/runtime/src/services/ofapi-fan-account-check.ts";
import { runOfapiSubscriptionProjectionForSettledRow } from "../apps/runtime/src/services/ofapi-subscription-projection.ts";
import type { OfapiClient, OfapiListPage } from "../apps/runtime/src/services/ofapi.ts";
import {
  formatOnlyfansRegistrationBackfillError,
  runOnlyfansRegistrationBackfill,
} from "../apps/runtime/src/services/onlyfans-registration-backfill.ts";
import { runOnlyfansRegistrationWatch } from "../apps/runtime/src/services/onlyfans-registration-watch.ts";
import { loadOnlyfansCalibration } from "../apps/runtime/src/services/onlyfans-registration.ts";
import type * as registration from "../apps/runtime/src/services/onlyfans-registration.ts";
import { persistRawPayload, retentionDate } from "../apps/runtime/src/services/sync/shared.ts";
import {
  resetIntegrationDatabase,
  startIntegrationTestDatabase,
  type StartedTestDatabase,
} from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";

// «Регистрация» on OnlyFans on real rows: a stored day is never taken away nor replaced (a batch's duplicate neither);
// the chat header's read tells the stored day to the fan's own page and an estimate to any other (a fan Hub has no row
// of included, nothing written), and a failed registration read never fails the chat's length; the calibration is
// answered from the cache while a fresh one is built; the account check and the expired webhook write the day bound to
// their own profile; the backfill reads the archive (a page's past OFAPI accounts too) and writes only rows Hub has,
// never an erased (by id or name, finished or not) or a test fan's, read-only in a dry-run; the watch's matter opens
// and closes.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

// A switch that makes the registration read fail, for the chat's length to survive it.
const registrationFault = vi.hoisted(() => ({ on: false }));
vi.mock("../apps/runtime/src/services/onlyfans-registration.ts", async (importOriginal) => {
  const original = await importOriginal<typeof registration>();
  return {
    ...original,
    readOnlyfansRegistration: (...args: Parameters<typeof original.readOnlyfansRegistration>) => (
      registrationFault.on ? Promise.reject(new Error("registration read failed")) : original.readOnlyfansRegistration(...args)
    ),
  };
});

const PAGE_ACCOUNT = "514000001";
const d = (day: string) => new Date(`${day}T00:00:00Z`);
const joinDate = (day: string) => `${day}T00:00:00+00:00`;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;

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
  registrationFault.on = false;
  await resetIntegrationDatabase(testDb.pool);
  // A database handle per test: the calibration is cached per handle, and the test context shares one.
  app = { ...createTestAppContext(testDb, {}), db: createDb(testDb.pool) };
});

const query = <Row extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  testDb!.pool.query<Row>(text, values).then((result) => result.rows);

async function storedDay(platformUserId: string, platform = "onlyfans"): Promise<string | null> {
  const [row] = await query<{ day: string | null }>(
    `select to_char(created_at_external at time zone 'UTC', 'YYYY-MM-DD') as day from fans where platform = $1 and platform_user_id = $2`,
    [platform, platformUserId],
  );
  return row?.day ?? null;
}

async function seedOnlyFansPage(label: string, options: { ofapiAccountId?: string; externalPageId?: string; test?: boolean } = {}) {
  // A test model is one from birth (0414).
  const modelId = options.test === true
    ? Number((await query<{ id: string }>(`insert into models (slug, name, is_test) values ($1, $2, true) returning id::text`, [`model-${label}`, label]))[0]!.id)
    : (await createModel(app.db, { slug: `model-${label}`, name: `Model ${label}` }))!.id;
  const page = await createOnlyFansPage(app.db, { modelId, label });
  if (options.ofapiAccountId !== undefined) await setPageOfapiAccountId(app.db, { pageId: page!.id, ofapiAccountId: options.ofapiAccountId });
  if (options.externalPageId !== undefined) await query(`update pages set external_page_id = $1 where id = $2`, [options.externalPageId, page!.id]);
  return page!;
}

async function seedFans(pageId: number, specs: Array<{ id: string; day?: string }>) {
  const rows = await upsertFans(app.db, specs.map((spec) => ({
    platform: "onlyfans" as const,
    platformUserId: spec.id,
    username: `u${spec.id}`,
    ...(spec.day === undefined ? {} : { createdAtExternal: d(spec.day) }),
  })));
  await upsertFanPages(app.db, rows.map((fan) => ({ fanId: fan.id, platformAccountId: pageId })));
  return rows;
}

async function erasure(scopeRef: string, state: "completed" | "mid-flight") {
  const [user] = await query<{ id: string }>(`select id::text from users order by id limit 1`);
  const initiatedBy = user === undefined
    ? (await createUserAccount(app, { username: `eraser-${Date.now()}`, role: "chatter" }, { source: "cli" })).id
    : Number(user.id);
  await query(
    state === "completed"
      ? `insert into erasure_log (scope_type, scope_ref, initiated_by, dry_run, plan, completed_at, resolution_kind, resolved_at)
         values ('fan', $1, $2, false, '{}', now(), 'completed', now())`
      : `insert into erasure_log (scope_type, scope_ref, initiated_by, dry_run, plan) values ('fan', $1, $2, false, '{}')`,
    [scopeRef, initiatedBy],
  );
}

describe("upsertFans keeps OnlyFans' registration day", () => {
  it("never takes it away nor replaces it, rewrites no unchanged row, and leaves Fansly's as it was", async () => {
    await upsertFans(app.db, [{ platform: "onlyfans", platformUserId: "500000001", createdAtExternal: d("2023-03-14") }]);
    await upsertFans(app.db, [{ platform: "onlyfans", platformUserId: "500000001", createdAtExternal: null }]);
    expect(await storedDay("500000001")).toBe("2023-03-14");
    await upsertFans(app.db, [{ platform: "onlyfans", platformUserId: "500000001", createdAtExternal: d("2023-03-15") }]);
    expect(await storedDay("500000001")).toBe("2023-03-14");
    // A write that changes nothing is skipped: the row version stays.
    const [before] = await query<{ xmin: string }>(`select xmin::text from fans where platform_user_id = '500000001'`);
    await upsertFans(app.db, [{ platform: "onlyfans", platformUserId: "500000001", createdAtExternal: d("2023-03-15") }], { touchLastSeen: false });
    await upsertFans(app.db, [{ platform: "onlyfans", platformUserId: "500000001", createdAtExternal: null }], { touchLastSeen: false });
    const [after] = await query<{ xmin: string }>(`select xmin::text from fans where platform_user_id = '500000001'`);
    expect(after!.xmin).toBe(before!.xmin);
    // A fan with no day takes the first one told.
    await upsertFans(app.db, [{ platform: "onlyfans", platformUserId: "500000002", username: "fan" }]);
    await upsertFans(app.db, [{ platform: "onlyfans", platformUserId: "500000002", createdAtExternal: d("2024-01-02") }]);
    expect(await storedDay("500000002")).toBe("2024-01-02");
    // Fansly: a new moment replaces the old one, a missing one takes nothing away.
    await upsertFans(app.db, [{ platform: "fansly", platformUserId: "700000000000000001", createdAtExternal: new Date("2022-01-01T10:00:00Z") }]);
    await upsertFans(app.db, [{ platform: "fansly", platformUserId: "700000000000000001", createdAtExternal: null }]);
    expect(await storedDay("700000000000000001", "fansly")).toBe("2022-01-01");
    await upsertFans(app.db, [{ platform: "fansly", platformUserId: "700000000000000001", createdAtExternal: new Date("2022-02-02T10:00:00Z") }]);
    expect(await storedDay("700000000000000001", "fansly")).toBe("2022-02-02");
  });

  it("merges one fan told twice in a batch the same way: no date never wins, OnlyFans keeps its first", async () => {
    await upsertFans(app.db, [
      { platform: "onlyfans", platformUserId: "500000003", createdAtExternal: d("2023-03-14") },
      { platform: "onlyfans", platformUserId: "500000003", createdAtExternal: null },
      { platform: "onlyfans", platformUserId: "500000004", createdAtExternal: d("2023-03-14") },
      { platform: "onlyfans", platformUserId: "500000004", createdAtExternal: d("2023-03-15") },
      { platform: "fansly", platformUserId: "700000000000000002", createdAtExternal: new Date("2022-01-01T10:00:00Z") },
      { platform: "fansly", platformUserId: "700000000000000002", createdAtExternal: null },
      { platform: "fansly", platformUserId: "700000000000000003", createdAtExternal: new Date("2022-01-01T10:00:00Z") },
      { platform: "fansly", platformUserId: "700000000000000003", createdAtExternal: new Date("2022-02-02T10:00:00Z") },
    ]);
    expect(await storedDay("500000003")).toBe("2023-03-14");
    expect(await storedDay("500000004")).toBe("2023-03-14");
    expect(await storedDay("700000000000000002", "fansly")).toBe("2022-01-01");
    expect(await storedDay("700000000000000003", "fansly")).toBe("2022-02-02");
  });
});

describe("the chat header's read (clientDeletedMessages)", () => {
  function chatter(pageIds: number[], sandbox?: HumanAuthPrincipal["sandbox"]): HumanAuthPrincipal {
    return {
      authMethod: "device_token",
      deviceTokenId: 1,
      assignedPageIds: pageIds,
      user: { id: 900, username: "chatter", role: "chatter", assignedPages: [], mustChangePassword: false },
      ...(sandbox === undefined ? {} : { sandbox }),
    } as HumanAuthPrincipal;
  }

  function switches(features: Record<string, Record<string, boolean>>) {
    Object.assign(app.config, { chatExtensionEnabled: true, chatExtensionFeatures: JSON.stringify(features) });
  }

  it("tells the linked fan's day, estimates any other, a fan with no row included, and writes nothing", async () => {
    const page = await seedOnlyFansPage("page-a", { externalPageId: PAGE_ACCOUNT });
    const other = await seedOnlyFansPage("page-b", { externalPageId: "518000002" });
    await seedFans(page.id, [{ id: "1000", day: "2020-05-01" }, { id: "2000" }]);
    await seedFans(other.id, [{ id: "3000", day: "2020-05-21" }, { id: "4000", day: "2020-05-31" }]);
    switches({ "page-a": { registration: true } });
    const read = (fanRef: string, withChat = true) =>
      readClientDeletedMessages(app, chatter([page.id]), { pageLabel: "page-a", fanRef, ...(withChat ? { conversationRef: fanRef } : {}) });

    expect((await read("1000")).registration).toEqual({ kind: "exact", on: "2020-05-01" });
    expect((await read("2000")).registration).toEqual({ kind: "estimate", on: "2020-05-11", notEarlier: "2020-05-01", notLater: "2020-05-21" });
    // Another page's fan: its stored day is not this page's to read; the neighbours alone answer.
    expect((await read("3000")).registration).toEqual({ kind: "estimate", on: "2020-05-21", notEarlier: "2020-05-01", notLater: "2020-05-31" });
    // A fan Hub has never seen: an estimate by the number, and still no row.
    const unknown = await read("2500");
    expect(unknown.registration).toEqual({ kind: "estimate", on: "2020-05-16", notEarlier: "2020-05-01", notLater: "2020-05-21" });
    expect(await query(`select id from fans where platform_user_id = '2500'`)).toEqual([]);
    // Below the oldest known number: the bounds alone.
    expect((await read("500")).registration).toEqual({ kind: "upper_bound", notEarlier: null, notLater: "2020-05-01" });
    // A number no OnlyFans account has: null.
    expect((await read("999000000001")).registration).toBeNull();
    // Without the open chat the answer is as it was.
    expect(await read("1000", false)).not.toHaveProperty("registration");
    // A test login is told nothing.
    const test = await readClientDeletedMessages(app, chatter([page.id], { test: true, testPageIds: [page.id], livePageIds: null }), {
      pageLabel: "page-a", fanRef: "1000", conversationRef: "1000",
    });
    expect(test.registration).toBeNull();
  });

  it("answers the chat's length when the registration read fails", async () => {
    const page = await seedOnlyFansPage("page-a", { externalPageId: PAGE_ACCOUNT });
    await seedFans(page.id, [{ id: "1000", day: "2020-05-01" }]);
    switches({ "page-a": { registration: true } });
    registrationFault.on = true;
    const answer = await readClientDeletedMessages(app, chatter([page.id]), { pageLabel: "page-a", fanRef: "1000", conversationRef: "1000" });
    expect(answer.registration).toBeNull();
    expect(answer).toHaveProperty("chat");
  });

  it("leaves the answer as it was with the flag off and on a Fansly page", async () => {
    const page = await seedOnlyFansPage("page-a", { externalPageId: PAGE_ACCOUNT });
    const fanslyModel = await createModel(app.db, { slug: "model-fansly", name: "Fansly" });
    const fansly = await createFanslyPage(app.db, { modelId: fanslyModel!.id, label: "page-c" });
    await query(`update pages set external_page_id = '700000000000000009' where id = $1`, [fansly!.id]);
    await seedFans(page.id, [{ id: "1000", day: "2020-05-01" }]);
    switches({ "page-a": { registration: false }, "page-c": { registration: true } });
    const off = await readClientDeletedMessages(app, chatter([page.id]), { pageLabel: "page-a", fanRef: "1000", conversationRef: "1000" });
    expect(off).not.toHaveProperty("registration");
    expect(off).toHaveProperty("chat");
    const onFansly = await readClientDeletedMessages(app, chatter([fansly!.id]), {
      pageLabel: "page-c", fanRef: "700000000000000001", conversationRef: "800000000000000001",
    });
    expect(onFansly).not.toHaveProperty("registration");
  });
});

describe("the calibration the server holds", () => {
  it("answers an old calibration at once while it builds a fresh one behind it", async () => {
    const page = await seedOnlyFansPage("page-a");
    await seedFans(page.id, [{ id: "1000", day: "2020-05-01" }, { id: "2000", day: "2020-05-11" }]);
    // A database handle of its own: the cache is one per handle, and the test context shares one across tests.
    const own = { db: createDb(testDb!.pool), logger: app.logger };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const first = await loadOnlyfansCalibration(own);
      expect(first?.anchorUids).toEqual([1000, 2000]);
      await seedFans(page.id, [{ id: "3000", day: "2020-05-21" }]);
      expect(await loadOnlyfansCalibration(own)).toBe(first);
      vi.setSystemTime(Date.now() + 21 * 60_000);
      // Stale: the old one at once, the rebuild behind it.
      expect(await loadOnlyfansCalibration(own)).toBe(first);
      await vi.waitFor(async () => {
        expect((await loadOnlyfansCalibration(own))?.anchorUids).toEqual([1000, 2000, 3000]);
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the writers of OnlyFans' day", () => {
  it("the account check writes the day of each profile under its own key that was asked, a deleted stub's too", async () => {
    const page = await seedOnlyFansPage("page-a", { ofapiAccountId: "acct_check" });
    await seedFans(page.id, [{ id: "101" }, { id: "102" }, { id: "103" }, { id: "104", day: "2018-01-01" }]);
    await query(`update page_fans set total_creator_net_mills = 1000 where platform_account_id = $1`, [page.id]);
    const data = {
      101: { id: 101, username: "u101", canReceiveChatMessage: true, joinDate: joinDate("2024-01-02") },
      102: { id: 102, username: "", isDeleted: true, joinDate: joinDate("2019-05-06") },
      103: { id: 999, username: "someone", joinDate: joinDate("2020-01-01") },
      104: { id: 104, username: "u104", joinDate: joinDate("2018-02-02") },
    };
    const client = {
      async getUserDetailsList(): Promise<OfapiListPage> {
        return { items: Object.values(data), hasNextPage: false, meta: null, rawBody: { data } };
      },
    } as unknown as OfapiClient;
    app = { ...app, ofapi: client };
    await runOfapiFanAccountCheck(app);
    expect(await storedDay("101")).toBe("2024-01-02");
    expect(await storedDay("102")).toBe("2019-05-06");
    expect(await storedDay("103")).toBeNull();
    expect(await storedDay("104")).toBe("2018-01-01");
    // The deleted stub's day is written; its shared deleted mark and its name are not touched.
    expect(await query(`select username, deleted_detected_at from fans where platform_user_id = '102'`))
      .toEqual([{ username: "u102", deleted_detected_at: null }]);
  });

  it("the expired subscription writes payload.user's day, never the page's own account's", async () => {
    const page = await seedOnlyFansPage("page-a", { ofapiAccountId: "acct_sub", externalPageId: PAGE_ACCOUNT });
    const project = async (user: Record<string, unknown>, key: string) => {
      const envelope = {
        event: "subscriptions.expired",
        account_id: "acct_sub",
        payload: { user_id: Number(PAGE_ACCOUNT), expiredAt: "2026-12-01T10:00:00+00:00", user },
      };
      const [row] = await query<{ id: string }>(
        `insert into ofapi_webhook_events (idempotency_key, event_type, ofapi_account_id, platform_account_id, payload, projection_status)
         values ($1, 'subscriptions.expired', 'acct_sub', $2, $3, 'pending') returning id::text`,
        [key, page.id, JSON.stringify(envelope)],
      );
      await runOfapiSubscriptionProjectionForSettledRow(app, {
        id: Number(row!.id), eventType: "subscriptions.expired", ofapiAccountId: "acct_sub",
        payload: envelope, projectionStatus: "pending", receivedAt: new Date(),
      });
    };
    await project({ id: 42_000_001, username: "fan", joinDate: joinDate("2025-07-08") }, "k1");
    expect(await storedDay("42000001")).toBe("2025-07-08");
    await project({ id: Number(PAGE_ACCOUNT), username: "model", joinDate: joinDate("2021-01-01") }, "k2");
    expect(await storedDay(PAGE_ACCOUNT)).toBeNull();
  });

  it("never writes onto a fan an erasure was run for, finished or not, by id or by name", async () => {
    const page = await seedOnlyFansPage("page-a");
    await seedFans(page.id, [{ id: "600000001" }, { id: "600000002" }, { id: "600000003" }]);
    await erasure("fan:onlyfans:600000001", "mid-flight");
    await erasure("fan:onlyfans:U600000002", "completed");
    const written = await fillOnlyfansJoinDays(app.db, ["600000001", "600000002", "600000003"].map((platformUserId) => ({
      platformUserId, day: d("2020-01-01"),
    })));
    expect(written).toEqual(["600000003"]);
  });
});

describe("the backfill from the archive", () => {
  async function seedArchive() {
    const live = await seedOnlyFansPage("page-a", { ofapiAccountId: "acct_live", externalPageId: PAGE_ACCOUNT });
    // An account the page had before (custody history): its webhooks count too.
    await query(`insert into ofapi_account_bindings (account_id, page_id, generation, evidence) values ('acct_old', $1, 1, '{}')`, [live.id]);
    const test = await seedOnlyFansPage("test-page", { test: true });
    await seedFans(live.id, [
      { id: "300000001" }, { id: "300000002" }, { id: "300000003" }, { id: "300000004" }, { id: "300000005" },
      { id: "300000006", day: "2020-06-01" }, { id: "300000009" }, { id: "300000010" }, { id: "300000011" },
      { id: "300000012" }, { id: PAGE_ACCOUNT },
    ]);
    await seedFans(test.id, [{ id: "300000008" }]);
    // The chats list, journaled as the sync journals it (raw row and observation).
    await persistRawPayload(app.db, {
      platformAccountId: live.id, endpoint: "dm_conversations", requestParams: { limit: 100, offset: 0 },
      responsePayload: { items: [
        { fan: { id: 300000001, joinDate: joinDate("2020-01-01"), name: "Fan" } },
        { fan: { id: 300000005, joinDate: joinDate("2020-05-01") } },
        { fan: { id: 300000006, joinDate: joinDate("2020-06-02") } },
        { fan: { id: 300000007, joinDate: joinDate("2020-07-01") } },
        { fan: { id: 300000008, joinDate: joinDate("2020-08-01") } },
        { fan: { id: 300000009, joinDate: joinDate("2020-09-01") } },
        { fan: { id: 300000010, joinDate: joinDate("2020-10-01") } },
        { fan: { id: 300000011, joinDate: joinDate("2020-11-01") } },
        { fan: { id: Number(PAGE_ACCOUNT), joinDate: joinDate("2021-01-01") } },
      ] },
      mapperVersion: "ofapi-dm-rest-v1", payloadKind: "dm_metadata", retainUntil: retentionDate(),
    }, { platform: "onlyfans" });
    // An account check, journaled.
    await persistRawPayload(app.db, {
      platformAccountId: live.id, endpoint: "ofapi_users_list", requestParams: { ids: ["300000002"] },
      responsePayload: { ofapiAccountId: "acct_live", userIds: ["300000002"], body: { data: {
        300000002: { id: 300000002, username: "u", joinDate: joinDate("2020-02-01") },
      } } },
      mapperVersion: "ofapi-users-list-v1", payloadKind: "mapping_critical", retainUntil: retentionDate(),
    }, { platform: "onlyfans" });
    // A gateway capture of the chats, and one of the page's own profile (filtered out in SQL).
    for (const [key, pathname, body] of [
      ["gw-1", "/acct_live/chats", { data: [{ fan: { id: 300000003, joinDate: joinDate("2020-03-01") } }] }],
      ["gw-2", "/acct_live/me", { id: 300000013, joinDate: joinDate("2020-12-15") }],
    ] as const) {
      const capture = {
        request: { method: "GET", pathname },
        response: { status: 200, headers: {}, bodyEncoding: "utf8", body: JSON.stringify(body) },
      };
      await insertObservation(app.db, {
        source: "ofapi_capture", producer: "ofapi:gateway", platform: "onlyfans", accountId: live.id,
        kind: "ofapi.interactive_response.v1", payload: capture,
        payloadHash: createHash("sha256").update(JSON.stringify(capture)).digest(), idempotencyKey: key,
      });
    }
    // The expired subscriptions: 300000004; a second, different day for 300000005; 300000012 through the old account.
    for (const [key, account, id, day] of [
      ["w1", "acct_live", 300000004, "2020-04-01"], ["w2", "acct_live", 300000005, "2020-05-05"], ["w3", "acct_old", 300000012, "2020-12-01"],
    ] as const) {
      await query(
        `insert into ofapi_webhook_events (idempotency_key, event_type, ofapi_account_id, payload) values ($1, 'subscriptions.expired', $2, $3)`,
        [key, account, JSON.stringify({ event: "subscriptions.expired", account_id: account, payload: { user_id: Number(PAGE_ACCOUNT), user: { id, joinDate: joinDate(day) } } })],
      );
    }
    // Erased: 300000009 (finished), 300000010 (died mid-flight), 300000011 (by its name).
    await erasure("fan:onlyfans:300000009", "completed");
    await erasure("fan:onlyfans:300000010", "mid-flight");
    await erasure("fan:onlyfans:u300000011", "completed");
  }

  function readOnlyApp() {
    const pool = createPool(testDb!.connectionString, { readOnly: true });
    return { pool, app: { db: createDb(pool) } };
  }

  it("counts in a read-only dry-run, writes only rows Hub has with no day, and a second run finds nothing to write", async () => {
    await seedArchive();
    const readOnly = readOnlyApp();
    try {
      const dry = await runOnlyfansRegistrationBackfill(readOnly.app, { apply: false, chunk: 10 });
      expect(dry).toMatchObject({
        apply: false, conflicting: 1, pageOwnAccounts: 1, testRealm: 1, erased: 3, noRow: 1,
        sameStored: 0, differentStored: 1, toWrite: 5, written: 0, inversions: 0, orderRefusal: null, refused: false,
      });
      // The read-only session refuses a write in the database itself, and the failure names only its step and code.
      const failure = await runOnlyfansRegistrationBackfill(readOnly.app, { apply: true, chunk: 10 }).catch((error: unknown) => error);
      const printed = formatOnlyfansRegistrationBackfillError(failure);
      expect(printed).toMatch(/at write.*25006/);
      expect(printed).not.toMatch(/30000000|2020-/);
    } finally {
      await readOnly.pool.end();
    }
    expect(await storedDay("300000001")).toBeNull();

    const applied = await runOnlyfansRegistrationBackfill(app, { apply: true, chunk: 10 });
    expect(applied).toMatchObject({ toWrite: 5, written: 5, refused: false });
    expect(await Promise.all(["300000001", "300000002", "300000003", "300000004", "300000012"].map((id) => storedDay(id))))
      .toEqual(["2020-01-01", "2020-02-01", "2020-03-01", "2020-04-01", "2020-12-01"]);
    // Told two days: skipped. A stored day: kept. No row: none made. A test fan, the erased ones, the model: untouched.
    expect(await storedDay("300000005")).toBeNull();
    expect(await storedDay("300000006")).toBe("2020-06-01");
    expect(await query(`select id from fans where platform_user_id = '300000007'`)).toEqual([]);
    for (const id of ["300000008", "300000009", "300000010", "300000011", PAGE_ACCOUNT]) expect(await storedDay(id), id).toBeNull();
    expect(await query(`select id from fans where platform_user_id = '300000013'`)).toEqual([]);

    expect(await runOnlyfansRegistrationBackfill(app, { apply: true, chunk: 10 })).toMatchObject({ toWrite: 0, written: 0, sameStored: 5 });
  });

  it("refuses to write when the days would not grow with the numbers, and a dry-run says it would", async () => {
    const live = await seedOnlyFansPage("page-a", { ofapiAccountId: "acct_live" });
    await seedFans(live.id, [{ id: "100", day: "2020-01-10" }, { id: "200" }]);
    await persistRawPayload(app.db, {
      platformAccountId: live.id, endpoint: "dm_conversations", requestParams: {},
      responsePayload: { items: [{ fan: { id: 200, joinDate: joinDate("2020-01-01") } }] },
      mapperVersion: "ofapi-dm-rest-v1", payloadKind: "dm_metadata", retainUntil: retentionDate(),
    }, { platform: "onlyfans" });
    const dry = await runOnlyfansRegistrationBackfill(app, { apply: false });
    expect(dry).toMatchObject({ toWrite: 1, severeInversions: 1, refused: false });
    expect(dry.orderRefusal).toMatch(/out of order/);
    const refused = await runOnlyfansRegistrationBackfill(app, { apply: true });
    expect(refused).toMatchObject({ toWrite: 1, written: 0, severeInversions: 1, refused: true });
    expect(await storedDay("200")).toBeNull();
  });
});

describe("the watch", () => {
  it("opens the owner's matter while the known days are out of order and closes it once they are not", async () => {
    const page = await seedOnlyFansPage("page-a");
    await seedFans(page.id, [{ id: "1000", day: "2026-11-30" }, { id: "2000", day: "2026-11-20" }]);
    const first = await runOnlyfansRegistrationWatch(app, new Date("2026-12-05T12:00:00Z"));
    expect(first).toMatchObject({ opened: 1, closed: 0, anchors: 2, inversions: 1, quarantined: true });
    expect(await query(`select reason_key as key, state, source, evidence from matters where kind like 'registration.%'`))
      .toEqual([{
        key: "registration.of_order:onlyfans", state: "open", source: "server",
        evidence: { anchors: 2, inversions: 1, severeInversions: 1, estimateOff: true },
      }]);
    await query(`update fans set created_at_external = '2026-11-15T00:00:00Z' where platform_user_id = '1000'`);
    const second = await runOnlyfansRegistrationWatch(app, new Date("2026-12-05T12:00:00Z"));
    expect(second).toMatchObject({ opened: 0, closed: 1, inversions: 0, quarantined: false });
    expect(await query(`select state from matters where kind like 'registration.%'`)).toEqual([{ state: "closed" }]);
  });
});
