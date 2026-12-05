import { createHash } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createFanslyPage,
  createModel,
  createOnlyFansPage,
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
import { runOnlyfansRegistrationBackfill } from "../apps/runtime/src/services/onlyfans-registration-backfill.ts";
import { runOnlyfansRegistrationWatch } from "../apps/runtime/src/services/onlyfans-registration-watch.ts";
import { persistRawPayload, retentionDate } from "../apps/runtime/src/services/sync/shared.ts";
import {
  resetIntegrationDatabase,
  startIntegrationTestDatabase,
  type StartedTestDatabase,
} from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";

// «Регистрация» on OnlyFans on real rows: a stored day is never taken away nor replaced; the chat header's read tells
// the stored day to the fan's own page and an estimate to any other (a fan Hub has no row of included, nothing
// written); the account check and the expired webhook write the day bound to their own profile; the backfill reads
// the archive and writes only rows Hub has, never an erased or a test fan's; the watch's matter opens and closes.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const MODEL_ACCOUNT = "514000001";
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
  await resetIntegrationDatabase(testDb.pool);
  app = createTestAppContext(testDb, {});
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
    const page = await seedOnlyFansPage("lora-of", { externalPageId: MODEL_ACCOUNT });
    const other = await seedOnlyFansPage("mia-of", { externalPageId: "518000002" });
    await seedFans(page.id, [{ id: "1000", day: "2020-05-01" }, { id: "2000" }]);
    await seedFans(other.id, [{ id: "3000", day: "2020-05-21" }, { id: "4000", day: "2020-05-31" }]);
    switches({ "lora-of": { registration: true } });
    const read = (fanRef: string, withChat = true) =>
      readClientDeletedMessages(app, chatter([page.id]), { pageLabel: "lora-of", fanRef, ...(withChat ? { conversationRef: fanRef } : {}) });

    expect((await read("1000")).registration).toEqual({ kind: "exact", on: "2020-05-01" });
    expect((await read("2000")).registration).toEqual({ kind: "estimate", on: "2020-05-11", notEarlier: "2020-05-01", notLater: "2020-05-21" });
    // Another page's fan: its stored day is not this page's to read; the neighbours alone answer.
    expect((await read("3000")).registration).toEqual({ kind: "estimate", on: "2020-05-21", notEarlier: "2020-05-01", notLater: "2020-05-31" });
    // A fan Hub has never seen: an estimate by the number, and still no row.
    const unknown = await read("2500");
    expect(unknown.registration).toEqual({ kind: "estimate", on: "2020-05-16", notEarlier: "2020-05-01", notLater: "2020-05-21" });
    expect(await query(`select id from fans where platform_user_id = '2500'`)).toEqual([]);
    // A number no OnlyFans account has: null.
    expect((await read("999000000001")).registration).toBeNull();
    // Without the open chat the answer is as it was.
    expect(await read("1000", false)).not.toHaveProperty("registration");
    // A test login is told nothing.
    const test = await readClientDeletedMessages(app, chatter([page.id], { test: true, testPageIds: [page.id], livePageIds: null }), {
      pageLabel: "lora-of", fanRef: "1000", conversationRef: "1000",
    });
    expect(test.registration).toBeNull();
  });

  it("leaves the answer as it was with the flag off and on a Fansly page", async () => {
    const page = await seedOnlyFansPage("lora-of", { externalPageId: MODEL_ACCOUNT });
    const fanslyModel = await createModel(app.db, { slug: "model-fansly", name: "Fansly" });
    const fansly = await createFanslyPage(app.db, { modelId: fanslyModel!.id, label: "lora-1" });
    await query(`update pages set external_page_id = '700000000000000009' where id = $1`, [fansly!.id]);
    await seedFans(page.id, [{ id: "1000", day: "2020-05-01" }]);
    switches({ "lora-of": { registration: false }, "lora-1": { registration: true } });
    const off = await readClientDeletedMessages(app, chatter([page.id]), { pageLabel: "lora-of", fanRef: "1000", conversationRef: "1000" });
    expect(off).not.toHaveProperty("registration");
    expect(off).toHaveProperty("chat");
    const onFansly = await readClientDeletedMessages(app, chatter([fansly!.id]), {
      pageLabel: "lora-1", fanRef: "700000000000000001", conversationRef: "800000000000000001",
    });
    expect(onFansly).not.toHaveProperty("registration");
  });
});

describe("the writers of OnlyFans' day", () => {
  it("the account check writes the day of each profile under its own key that was asked, a deleted stub's too", async () => {
    const page = await seedOnlyFansPage("lora-of", { ofapiAccountId: "acct_check" });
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
    const page = await seedOnlyFansPage("lora-of", { ofapiAccountId: "acct_sub", externalPageId: MODEL_ACCOUNT });
    const project = async (user: Record<string, unknown>, key: string) => {
      const envelope = {
        event: "subscriptions.expired",
        account_id: "acct_sub",
        payload: { user_id: Number(MODEL_ACCOUNT), expiredAt: "2026-12-01T10:00:00+00:00", user },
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
    await project({ id: Number(MODEL_ACCOUNT), username: "model", joinDate: joinDate("2021-01-01") }, "k2");
    expect(await storedDay(MODEL_ACCOUNT)).toBeNull();
  });
});

describe("the backfill from the archive", () => {
  async function seedArchive() {
    const live = await seedOnlyFansPage("lora-of", { ofapiAccountId: "acct_live", externalPageId: MODEL_ACCOUNT });
    const test = await seedOnlyFansPage("test-of", { test: true });
    await seedFans(live.id, [
      { id: "300000001" }, { id: "300000002" }, { id: "300000003" }, { id: "300000004" }, { id: "300000005" },
      { id: "300000006", day: "2020-06-01" }, { id: "300000009" }, { id: MODEL_ACCOUNT },
    ]);
    await seedFans(test.id, [{ id: "300000008" }]);
    // The chats list, journaled as the sync journals it (raw row and observation).
    await persistRawPayload(app.db, {
      platformAccountId: live.id, endpoint: "dm_conversations", requestParams: { limit: 100, offset: 0 },
      responsePayload: { items: [
        { fan: { id: 300000001, joinDate: joinDate("2020-01-01") } },
        { fan: { id: 300000005, joinDate: joinDate("2020-05-01") } },
        { fan: { id: 300000006, joinDate: joinDate("2020-06-02") } },
        { fan: { id: 300000007, joinDate: joinDate("2020-07-01") } },
        { fan: { id: 300000008, joinDate: joinDate("2020-08-01") } },
        { fan: { id: 300000009, joinDate: joinDate("2020-09-01") } },
        { fan: { id: Number(MODEL_ACCOUNT), joinDate: joinDate("2021-01-01") } },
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
    // A gateway capture of the chats.
    const capture = {
      request: { method: "GET", pathname: "/acct_live/chats" },
      response: { status: 200, headers: {}, bodyEncoding: "utf8", body: JSON.stringify({ data: [{ fan: { id: 300000003, joinDate: joinDate("2020-03-01") } }] }) },
    };
    await insertObservation(app.db, {
      source: "ofapi_capture", producer: "ofapi:gateway", platform: "onlyfans", accountId: live.id,
      kind: "ofapi.interactive_response.v1", payload: capture,
      payloadHash: createHash("sha256").update(JSON.stringify(capture)).digest(), idempotencyKey: "gw-1",
    });
    // The expired subscriptions: one day for 300000004, and a second, different day for 300000005.
    for (const [key, id, day] of [["w1", 300000004, "2020-04-01"], ["w2", 300000005, "2020-05-05"]] as const) {
      await query(
        `insert into ofapi_webhook_events (idempotency_key, event_type, ofapi_account_id, payload) values ($1, 'subscriptions.expired', 'acct_live', $2)`,
        [key, JSON.stringify({ event: "subscriptions.expired", account_id: "acct_live", payload: { user_id: Number(MODEL_ACCOUNT), user: { id, joinDate: joinDate(day) } } })],
      );
    }
    // 300000009 was erased.
    const owner = await createUserAccount(app, { username: "owner-backfill", role: "chatter" }, { source: "cli" });
    await query(
      `insert into erasure_log (scope_type, scope_ref, initiated_by, dry_run, plan, completed_at, resolution_kind, resolved_at)
       values ('fan', 'fan:onlyfans:300000009', $1, false, '{}', now(), 'completed', now())`,
      [owner.id],
    );
  }

  it("counts in a dry-run, writes only rows Hub has with no day, and a second run finds nothing to write", async () => {
    await seedArchive();
    const dry = await runOnlyfansRegistrationBackfill(app, { apply: false, chunk: 10 });
    expect(dry).toMatchObject({
      apply: false, conflicting: 1, pageOwnAccounts: 1, testRealm: 1, erased: 1, noRow: 1,
      sameStored: 0, differentStored: 1, toWrite: 4, written: 0, inversions: 0, refused: null,
    });
    expect(await storedDay("300000001")).toBeNull();

    const applied = await runOnlyfansRegistrationBackfill(app, { apply: true, chunk: 10 });
    expect(applied).toMatchObject({ toWrite: 4, written: 4, refused: null });
    expect(await Promise.all(["300000001", "300000002", "300000003", "300000004"].map((id) => storedDay(id))))
      .toEqual(["2020-01-01", "2020-02-01", "2020-03-01", "2020-04-01"]);
    // Told two days: skipped. A stored day: kept. No row: none made. A test fan, an erased one, the model: untouched.
    expect(await storedDay("300000005")).toBeNull();
    expect(await storedDay("300000006")).toBe("2020-06-01");
    expect(await query(`select id from fans where platform_user_id = '300000007'`)).toEqual([]);
    expect(await storedDay("300000008")).toBeNull();
    expect(await storedDay("300000009")).toBeNull();
    expect(await storedDay(MODEL_ACCOUNT)).toBeNull();

    expect(await runOnlyfansRegistrationBackfill(app, { apply: true, chunk: 10 })).toMatchObject({ toWrite: 0, written: 0, sameStored: 4 });
  });

  it("refuses to write when the days would not grow with the numbers", async () => {
    const live = await seedOnlyFansPage("lora-of", { ofapiAccountId: "acct_live" });
    await seedFans(live.id, [{ id: "100", day: "2020-01-10" }, { id: "200" }]);
    await persistRawPayload(app.db, {
      platformAccountId: live.id, endpoint: "dm_conversations", requestParams: {},
      responsePayload: { items: [{ fan: { id: 200, joinDate: joinDate("2020-01-01") } }] },
      mapperVersion: "ofapi-dm-rest-v1", payloadKind: "dm_metadata", retainUntil: retentionDate(),
    }, { platform: "onlyfans" });
    const refused = await runOnlyfansRegistrationBackfill(app, { apply: true });
    expect(refused).toMatchObject({ toWrite: 1, written: 0, severeInversions: 1 });
    expect(refused.refused).toMatch(/out of order/);
    expect(await storedDay("200")).toBeNull();
  });
});

describe("the watch", () => {
  it("opens the owner's matter while the known days are out of order and closes it once they are not", async () => {
    const page = await seedOnlyFansPage("lora-of");
    await seedFans(page.id, [{ id: "1000", day: "2026-11-30" }, { id: "2000", day: "2026-11-20" }]);
    const first = await runOnlyfansRegistrationWatch(app, new Date("2026-12-05T12:00:00Z"));
    expect(first).toMatchObject({ opened: 1, closed: 0, anchors: 2, inversions: 1, quarantined: true });
    expect(await query(`select reason_key as key, state, source from matters where kind like 'registration.%'`))
      .toEqual([{ key: "registration.of_order:onlyfans", state: "open", source: "server" }]);
    await query(`update fans set created_at_external = '2026-11-15T00:00:00Z' where platform_user_id = '1000'`);
    const second = await runOnlyfansRegistrationWatch(app, new Date("2026-12-05T12:00:00Z"));
    expect(second).toMatchObject({ opened: 0, closed: 1, inversions: 0, quarantined: false });
    expect(await query(`select state from matters where kind like 'registration.%'`)).toEqual([{ state: "closed" }]);
  });
});
