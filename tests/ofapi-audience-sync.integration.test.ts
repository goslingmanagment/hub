import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createModel,
  deletePageByLabel,
  createOnlyFansPage,
  ensurePageSyncStates,
  findPageById,
  findPageSubscription,
  getCheckpoint,
  getPageSyncState,
  finishSyncRun,
  openNotificationIncidentWithRecoveryGuard,
  getOfapiCreditState,
  recordOfapiPhysicalCreditUsage,
  requestPageSync as requestPageSyncRows,
  setPageOfapiAccountId,
  startSyncRun,
  upsertFanPages,
  upsertFans,
  upsertArchivedPageSubscriptions,
  upsertOfapiWebhookConfig,
  upsertPageSubscription,
  upsertPageSubscriptions,
} from "@agency_hub_core/db";
import { encryptJson } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { processOfapiWebhookEvent } from "../apps/runtime/src/services/ofapi-events.ts";
import { OFAPI_WEBHOOK_EVENTS } from "../apps/runtime/src/services/ofapi-webhooks.ts";
import { getPageSubscribersReport } from "../apps/runtime/src/services/reporting.ts";
import type { OfapiClient, OfapiListPage } from "../apps/runtime/src/services/ofapi.ts";
import { SyncChunkBudget } from "../apps/runtime/src/services/sync/chunk-budget.ts";
import { executeOfapiAudienceChunk } from "../apps/runtime/src/services/sync/ofapi-audience-sync.ts";
import { executeNextSyncPageChunk } from "../apps/runtime/src/services/sync/executor.ts";
import { getSyncMonitorSnapshot } from "../apps/runtime/src/services/sync-monitor.ts";
import { getSyncStatusSummarySnapshot } from "../apps/runtime/src/services/sync-summary.ts";
import { incidentKey } from "../apps/runtime/src/services/notification-incidents.ts";
import {
  resetIntegrationDatabase,
  startIntegrationTestDatabase,
  type StartedTestDatabase,
} from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";

const OFAPI_ACCOUNT = "acct_audience_test";
const SIGNING_SECRET = "test-signing-secret";
const ENCRYPTION_KEY = Buffer.alloc(32, 7);
const FIXTURES_DIR = path.resolve("tests/fixtures/ofapi-webhooks");

let testDb: StartedTestDatabase | null = null;
let appContext: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
let idempotencyCounter = 0;

function nextIdempotencyKey() {
  idempotencyCounter += 1;
  return `evt_${String(idempotencyCounter).padStart(40, "0")}`;
}

function fansPage(items: Record<string, unknown>[], hasMore: boolean): OfapiListPage {
  return {
    items,
    hasNextPage: hasMore,
    meta: { creditsUsed: 1, creditBalance: 20_000, isCached: false, rateRemainingMinute: 999 },
  };
}

function activeFanItem(input: {
  id: number;
  username?: string;
  name?: string;
  price?: number;
  /** A creator-fan's OWN page price (item.subscribePrice): never the price of ours. */
  ownPagePrice?: number;
  /** false: subscribedOnData carries no price at all. */
  withPrice?: boolean;
  /** The renew price; null: subscribedOnData carries none. Default: the price. */
  regularPrice?: number | null;
  subscribeAt?: string;
  expiredAt?: string;
  status?: string;
  lastSeen?: string;
}): Record<string, unknown> {
  const price = input.price ?? 4.99;
  return {
    id: input.id,
    username: input.username ?? `fan${input.id}`,
    name: input.name ?? `Fan ${input.id}`,
    displayName: "",
    subscribePrice: input.ownPagePrice ?? 0,
    lastSeen: input.lastSeen ?? "2026-06-11T10:00:00+00:00",
    subscribedOnData: {
      ...(input.withPrice === false ? {} : {
        price,
        ...(input.regularPrice === null ? {} : { regularPrice: input.regularPrice ?? price }),
      }),
      subscribeAt: input.subscribeAt ?? "2026-05-01T00:00:00+00:00",
      expiredAt: input.expiredAt ?? "2026-07-01T00:00:00+00:00",
      renewedAt: null,
      status: input.status ?? "Active",
    },
  };
}

function fakeAudienceClient(pagesByOffset: Map<number, OfapiListPage>) {
  const listActiveFans = vi.fn(async (
    _context: unknown,
    _accountId: string,
    params: { offset?: number },
  ) => {
    const page = pagesByOffset.get(params.offset ?? 0);
    if (!page) {
      throw new Error(`Unexpected fans/active offset ${params.offset}`);
    }
    return page;
  });

  const client: OfapiClient = {
    createWebhook: vi.fn(async () => ({ id: "wh" })),
    updateWebhook: vi.fn(async () => ({ id: "wh" })),
    listAccounts: vi.fn(async () => []),
    listChats: vi.fn(async () => ({ items: [], hasNextPage: false, meta: null })),
    listActiveFans: listActiveFans as never,
    pingBalance: vi.fn(async () => ({ items: [], hasNextPage: false, meta: null })),
  };
  return { client, listActiveFans };
}

function fakeTelemetry() {
  return {
    recordPhaseStarted: vi.fn(async () => {}),
    recordCheckpointLoaded: vi.fn(async () => {}),
    recordCheckpointAdvanced: vi.fn(async () => {}),
    addAnomaly: vi.fn(async () => {}),
    addNote: vi.fn(async () => {}),
    getRequestObserver: () => null,
  } as never;
}

async function seedMappedPage(label = "lora-of") {
  const model = await createModel(appContext.db, {
    slug: `model-${label}`,
    name: `Model ${label}`,
  });
  const page = await createOnlyFansPage(appContext.db, { modelId: model.id, label });
  await setPageOfapiAccountId(appContext.db, { pageId: page.id, ofapiAccountId: OFAPI_ACCOUNT });
  await ensurePageSyncStates(appContext.db, { pageId: page.id });
  return page;
}

async function buildChunkInput(page: { id: number }, options?: { maxRequests?: number }) {
  const run = await startSyncRun(appContext.db, {
    platformAccountId: page.id,
    stream: "subscribers",
    trigger: "manual",
  });
  const stored = await findPageById(appContext.db, page.id);
  if (!stored) {
    throw new Error(`page ${page.id} missing`);
  }
  return {
    pageContext: {
      page: stored.page,
      platform: "onlyfans" as const,
      auth: { token: "unused" },
      proxy: null,
      egressKey: "direct",
    } as never,
    streamState: { stream: "subscribers" } as never,
    syncRunId: run.id,
    telemetry: fakeTelemetry(),
    budget: new SyncChunkBudget(options?.maxRequests ?? 10, 60_000),
  };
}

async function listSubscriptions(pageId: number) {
  const { rows } = await testDb!.pool.query<{
    platform_subscription_id: string;
    canonical_status: string;
    is_current: boolean;
    price_mills: string;
    auto_renew: boolean | null;
    renew_date: string | null;
    ends_at: string | null;
  }>(
    `select platform_subscription_id, canonical_status, is_current, price_mills::text,
            auto_renew, renew_date::text, ends_at::text
     from page_subscriptions where platform_account_id = $1
     order by platform_subscription_id`,
    [pageId],
  );
  return rows;
}

async function seedWebhookConfigAndServer() {
  await upsertOfapiWebhookConfig(appContext.db, {
    externalWebhookId: "wh_test",
    endpointUrl: "https://hub.example.com/api/v1/ofapi/webhook",
    accountScope: "global",
    events: [...OFAPI_WEBHOOK_EVENTS],
    encryptedSigningSecret: JSON.stringify(encryptJson(SIGNING_SECRET, ENCRYPTION_KEY, 1)),
  });
  server = await buildApiServer(appContext);
  await server.ready();
}

async function deliverAndProcess(envelope: Record<string, unknown>) {
  if (!server) {
    throw new Error("server not started");
  }

  const body = JSON.stringify(envelope);
  const response = await server.inject({
    method: "POST",
    url: "/api/v1/ofapi/webhook",
    payload: body,
    headers: {
      "content-type": "application/json",
      signature: createHmac("sha256", SIGNING_SECRET).update(body).digest("hex"),
      "x-ofapi-idempotency-key": nextIdempotencyKey(),
    },
  });
  expect(response.statusCode).toBe(200);

  const { rows } = await testDb!.pool.query<{ id: number }>(
    "select max(id)::int as id from ofapi_webhook_events",
  );
  const eventId = rows[0]!.id;
  await processOfapiWebhookEvent(appContext, eventId);
  return eventId;
}

function loadFixtureEnvelope(name: string): Record<string, unknown> {
  const raw = JSON.parse(readFileSync(path.join(FIXTURES_DIR, name), "utf8")) as Record<string, unknown>;
  delete raw._meta;
  return raw;
}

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
  appContext = createTestAppContext(testDb, {
  });
});

afterEach(async () => {
  await server?.close();
  server = null;
});

describe("OFAPI audience sweep", () => {
  async function seedExistingSubscriber(pageId: number, id = "555") {
    const [fan] = await upsertFans(appContext.db, [{ platform: "onlyfans", platformUserId: id }]);
    await upsertPageSubscription(appContext.db, {
      platformSubscriptionId: id, platformAccountId: pageId, fanId: fan!.id,
      rawStatus: 0, canonicalStatus: "active", priceMills: 0n, renewPriceMills: 0n, lastSeenGeneration: 0,
    });
    await testDb!.pool.query("update page_subscriptions set last_seen_at=now()-interval '1 day' where platform_account_id=$1", [pageId]);
  }

  it("TRIAGE 15 preserves existing audience after an all-empty paginated sweep", async () => {
    const page = (await seedMappedPage())!;
    await seedExistingSubscriber(page.id);
    const { client } = fakeAudienceClient(new Map([[0, fansPage([], true)], [20, fansPage([], false)]]));
    appContext = { ...appContext, ofapi: client };
    const input = await buildChunkInput(page);
    const result = await executeOfapiAudienceChunk(appContext, input);
    expect(result).toMatchObject({ satisfied: true, qualityHold: "subscribers_empty_sweep_guard",
      stats: { fullSweepCompleted: true, destructiveFinalizationSkipped: true, observedFans: 0 } });
    expect(result).not.toHaveProperty("gatedSkip");
    expect((await listSubscriptions(page.id))[0]).toMatchObject({ is_current: true });
    const checkpoint = await getCheckpoint(appContext.db, page.id, "subscribers");
    expect(checkpoint?.cursorLastSucceededRunId).toBeNull();
    expect(checkpoint?.state).toMatchObject({ observedFans: 0, sweepStartedAt: null,
      lastSweepCompletedAt: expect.any(String), lastSweepUnverifiedAt: expect.any(String) });
    expect((input.telemetry as { addAnomaly: ReturnType<typeof vi.fn> }).addAnomaly)
      .toHaveBeenCalledWith(expect.objectContaining({ code: "subscribers_empty_sweep_guard", severity: "warn" }));
  });

  it("certifies an empty final chunk when earlier chunks saw fans", async () => {
    const page = (await seedMappedPage())!;
    await seedExistingSubscriber(page.id);
    const { client } = fakeAudienceClient(new Map([
      [0, fansPage([activeFanItem({ id: 101 }), activeFanItem({ id: 102 })], true)],
      [20, fansPage([], false)],
    ]));
    appContext = { ...appContext, ofapi: client, config: { ...appContext.config, ofapiAudienceMaxRequestsPerRun: 1 } };
    const first = await executeOfapiAudienceChunk(appContext, await buildChunkInput(page));
    expect(first.satisfied).toBe(false);
    expect((await getCheckpoint(appContext.db, page.id, "subscribers"))?.state).toMatchObject({ observedFans: 2, offset: 20 });
    const input = await buildChunkInput(page);
    const second = await executeOfapiAudienceChunk(appContext, input);
    expect(second).toMatchObject({ satisfied: true, qualityHold: null, stats: { observedFans: 2 } });
    expect((await listSubscriptions(page.id)).find((row) => row.platform_subscription_id === "555")?.is_current).toBe(false);
    expect(await getCheckpoint(appContext.db, page.id, "subscribers")).toMatchObject({
      cursorLastSucceededRunId: input.syncRunId, state: { observedFans: 2, lastSweepUnverifiedAt: null },
    });
  });

  it("keeps freshness, failures, incidents and both read paths unverified until certification", async () => {
    const page = (await seedMappedPage())!;
    await seedExistingSubscriber(page.id);
    const { client, listActiveFans } = fakeAudienceClient(new Map([[0, fansPage([], true)], [20, fansPage([], false)]]));
    appContext = { ...appContext, ofapi: client };
    await testDb!.pool.query("update page_sync_states set applied_seq=request_seq, status='idle', succeeded_at='2026-07-17T14:25:00Z' where page_id=$1", [page.id]);
    await requestPageSyncRows(appContext.db, { pageId: page.id, streams: ["subscribers"], source: "scheduled" });
    await testDb!.pool.query(`update page_sync_states set progressed_at='2026-07-17T14:25:00Z',
      consecutive_failures=2, last_error_code='http_500', last_error_summary='upstream blew up'
      where page_id=$1 and stream='subscribers'`, [page.id]);
    const key = incidentKey({ kind: "stream_failed_threshold", platformAccountId: page.id, stream: "subscribers" });
    await openNotificationIncidentWithRecoveryGuard(appContext.db, {
      incidentKey: key, kind: "stream_failed_threshold", platformAccountId: page.id, stream: "subscribers",
      occurredAt: new Date("2026-07-17T14:26:00Z"),
    });
    const list = () => getPageSubscribersReport(appContext, page.label, { limit: 1, offset: 0 });
    async function assertHold() {
      const state = await getPageSyncState(appContext.db, page.id, "subscribers");
      expect(state).toMatchObject({ status: "idle", leasedSeq: null, leaseToken: null,
        consecutiveFailures: 2, lastErrorCode: "http_500", lastErrorSummary: "upstream blew up" });
      expect(state?.appliedSeq).toBe(state?.requestSeq);
      expect(state?.succeededAt?.toISOString()).toBe("2026-07-17T14:25:00.000Z");
      expect(state?.progressedAt?.toISOString()).toBe("2026-07-17T14:25:00.000Z");
      expect((await testDb!.pool.query("select status from notification_incidents where incident_key=$1", [key])).rows[0]?.status).toBe("open");
      const monitor = await getSyncMonitorSnapshot(appContext, { pageLabel: page.label });
      expect(monitor.pages[0]?.streams.find((row) => row.stream === "subscribers")?.syncUx)
        .toMatchObject({ state: "attention", label: "Unverified", requiresAction: false });
      const summary = await getSyncStatusSummarySnapshot(appContext, { pageIds: [page.id] });
      expect(summary.pages[0]?.syncUx).toMatchObject({ state: "attention", label: "Unverified", requiresAction: false });
      expect((await list()).syncDelayed).toBe(true);
      expect((await listSubscriptions(page.id))[0]?.is_current).toBe(true);
      expect((await getCheckpoint(appContext.db, page.id, "subscribers"))?.cursorLastSucceededRunId).toBeNull();
    }
    const held = await executeNextSyncPageChunk(appContext, page.id);
    expect(held).toMatchObject({ kind: "skipped", stream: "subscribers" });
    const heldRun = (await testDb!.pool.query("select outcome, stats from sync_runs where id=$1", [held.runId])).rows[0];
    expect(heldRun).toMatchObject({ outcome: "skipped", stats: { qualityHold: "subscribers_empty_sweep_guard" } });
    expect(heldRun.stats).not.toHaveProperty("gatedSkip");
    await assertHold();

    await requestPageSyncRows(appContext.db, { pageId: page.id, streams: ["subscribers"], source: "scheduled" });
    const notDue = await executeNextSyncPageChunk(appContext, page.id);
    expect(notDue.kind).toBe("skipped");
    expect((await testDb!.pool.query("select stats from sync_runs where id=$1", [notDue.runId])).rows[0]?.stats)
      .toMatchObject({ skipped: "sweep_not_due", qualityHold: "subscribers_empty_sweep_guard" });
    expect(listActiveFans).toHaveBeenCalledTimes(2);
    await assertHold();

    // A stale worker may finish after the hold without its structured stats.
    const foreignRun = await startSyncRun(appContext.db, { platformAccountId: page.id, stream: "subscribers", trigger: "scheduled" });
    await finishSyncRun(appContext.db, foreignRun!.id, { status: "skipped", stats: {}, errorSummary: "Page sync lease lost" });
    await assertHold();

    // Next daily sweep supplies real membership; it alone clears the hold.
    await testDb!.pool.query(`update page_sync_cursors set state=jsonb_set(state, '{lastSweepCompletedAt}', to_jsonb('2026-07-17T14:25:00Z'::text))
      where page_id=$1 and stream='subscribers'`, [page.id]);
    appContext = { ...appContext, ofapi: fakeAudienceClient(new Map([[0, fansPage([activeFanItem({ id: 555 })], false)]])).client };
    await requestPageSyncRows(appContext.db, { pageId: page.id, streams: ["subscribers"], source: "scheduled" });
    const certified = await executeNextSyncPageChunk(appContext, page.id);
    expect(certified).toMatchObject({ kind: "success", stream: "subscribers" });
    const after = await getPageSyncState(appContext.db, page.id, "subscribers");
    expect(after).toMatchObject({ consecutiveFailures: 0, lastErrorCode: null });
    expect(after?.succeededAt?.toISOString()).not.toBe("2026-07-17T14:25:00.000Z");
    expect(await getCheckpoint(appContext.db, page.id, "subscribers")).toMatchObject({
      cursorLastSucceededRunId: certified.runId, state: { observedFans: 1, lastSweepUnverifiedAt: null },
    });
    expect((await testDb!.pool.query("select status from notification_incidents where incident_key=$1", [key])).rows[0]?.status).toBe("resolved");
    const monitor = await getSyncMonitorSnapshot(appContext, { pageLabel: page.label });
    expect(monitor.pages[0]?.streams.find((row) => row.stream === "subscribers")?.syncUx.state).toBe("healthy");
    const summary = await getSyncStatusSummarySnapshot(appContext, { pageIds: [page.id] });
    expect(summary.pages[0]?.syncUx.state).toBe("healthy");
    expect((await list()).syncDelayed).toBeUndefined();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("sweeps fans/active into page_subscriptions with the Fansly generational expiry", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }

    const page = await seedMappedPage();

    // A previously-synced subscriber who no longer appears in the sweep.
    const [staleFan] = await upsertFans(appContext.db, [{
      platform: "onlyfans",
      platformUserId: "999",
      username: "gone-fan",
    }]);
    await upsertPageSubscription(appContext.db, {
      platformSubscriptionId: "999",
      platformAccountId: page.id,
      fanId: staleFan!.id,
      rawStatus: 0,
      canonicalStatus: "active",
      priceMills: 4990n,
      renewPriceMills: 4990n,
      lastSeenGeneration: 0,
    });
    await upsertFanPages(appContext.db, [{
      fanId: staleFan!.id,
      platformAccountId: page.id,
      isSubscriber: true,
    }]);

    const { client, listActiveFans } = fakeAudienceClient(new Map([
      [0, fansPage([
        activeFanItem({ id: 101, price: 4.99, ownPagePrice: 19.99, status: "Active" }),
        activeFanItem({ id: 102, price: 10, status: "Set to Expire" }),
      ], true)],
      [20, fansPage([
        activeFanItem({ id: 103, price: 0 }),
        // A creator-fan whose relationship shows no price: his own page's price is not ours.
        activeFanItem({ id: 104, ownPagePrice: 25, withPrice: false }),
      ], false)],
    ]));
    appContext = { ...appContext, ofapi: client };

    const result = await executeOfapiAudienceChunk(appContext, await buildChunkInput(page));
    expect(result.satisfied).toBe(true);
    expect(result.stats).toMatchObject({ fullSweepCompleted: true, processedFans: 4 });
    expect(listActiveFans).toHaveBeenCalledTimes(2);

    const subscriptions = await listSubscriptions(page.id);
    expect(subscriptions).toHaveLength(5);
    const byId = new Map(subscriptions.map((row) => [row.platform_subscription_id, row]));
    expect(byId.get("101")).toMatchObject({
      canonical_status: "active",
      is_current: true,
      price_mills: "4990",
      auto_renew: true,
    });
    expect(byId.get("102")).toMatchObject({
      is_current: true,
      price_mills: "10000",
      auto_renew: false,
    });
    expect(byId.get("103")).toMatchObject({ is_current: true, price_mills: "0" });
    expect(byId.get("104")).toMatchObject({ is_current: true, price_mills: "0" });
    // The stale subscription was expired by the generational sweep.
    expect(byId.get("999")).toMatchObject({ is_current: false });

    // page_fans subscriber state + presence landed for swept fans, cleared for the stale one.
    const { rows: fanPages } = await testDb.pool.query<{
      platform_user_id: string;
      is_subscriber: boolean;
      external_presence_at: string | null;
    }>(
      `select f.platform_user_id, pf.is_subscriber, pf.external_presence_at::text
       from page_fans pf join fans f on f.id = pf.fan_id
       where pf.platform_account_id = $1
       order by f.platform_user_id`,
      [page.id],
    );
    const fanPageById = new Map(fanPages.map((row) => [row.platform_user_id, row]));
    expect(fanPageById.get("101")?.is_subscriber).toBe(true);
    expect(fanPageById.get("101")?.external_presence_at).not.toBeNull();
    expect(fanPageById.get("999")?.is_subscriber).toBe(false);
    expect((await findPageById(appContext.db, page!.id))?.page.subscriberCount).toBe(4);

    // Checkpoint records the completed sweep; credits were recorded per request.
    const checkpoint = await getCheckpoint(appContext.db, page.id, "subscribers");
    expect(checkpoint?.state).toMatchObject({
      mode: "ofapi_audience",
      generation: 1,
      sweepStartedAt: null,
    });
    const credit = await getOfapiCreditState(appContext.db);
    expect(credit.spentToday).toBe(2);
    expect(credit.lastBalance).toBe(20_000);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("an unknown price keeps the stored one, a free one is a known 0, a new row starts at 0", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }

    const page = await seedMappedPage("price-of");
    const fans = await upsertFans(appContext.db, ["201", "202", "204"].map((platformUserId) => ({
      platform: "onlyfans" as const,
      platformUserId,
    })));
    for (const fan of fans) {
      await upsertPageSubscription(appContext.db, {
        platformSubscriptionId: fan.platformUserId,
        platformAccountId: page.id,
        fanId: fan.id,
        rawStatus: 0,
        canonicalStatus: "active",
        priceMills: 9_990n,
        renewPriceMills: 14_990n,
        lastSeenGeneration: 0,
      });
    }

    const { client } = fakeAudienceClient(new Map([
      [0, fansPage([
        // No price of ours at all (a creator-fan's own page price is not ours).
        activeFanItem({ id: 201, ownPagePrice: 25, withPrice: false }),
        // Free now, renew price not given.
        activeFanItem({ id: 202, price: 0, regularPrice: null }),
        // A new fan without a price.
        activeFanItem({ id: 203, withPrice: false }),
        // Both known.
        activeFanItem({ id: 204, price: 3, regularPrice: 14.99 }),
      ], false)],
    ]));
    appContext = { ...appContext, ofapi: client };

    const result = await executeOfapiAudienceChunk(appContext, await buildChunkInput(page));
    expect(result.stats).toMatchObject({ fullSweepCompleted: true, processedFans: 4 });

    const prices = async (platformSubscriptionId: string) => {
      const row = await findPageSubscription(appContext.db, { platformAccountId: page.id, platformSubscriptionId });
      return { priceMills: row?.priceMills, renewPriceMills: row?.renewPriceMills, isCurrent: row?.isCurrent };
    };
    expect(await prices("201")).toEqual({ priceMills: 9_990n, renewPriceMills: 14_990n, isCurrent: true });
    expect(await prices("202")).toEqual({ priceMills: 0n, renewPriceMills: 14_990n, isCurrent: true });
    expect(await prices("203")).toEqual({ priceMills: 0n, renewPriceMills: 0n, isCurrent: true });
    expect(await prices("204")).toEqual({ priceMills: 3_000n, renewPriceMills: 14_990n, isCurrent: true });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("a batch writes only each subscription's known prices, current and archived, all or nothing", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }

    const page = await seedMappedPage("price-of");
    const fanRows = await upsertFans(appContext.db, ["a", "b", "c", "d", "e", "f", "g", "h"].map((ref) => ({
      platform: "onlyfans" as const,
      platformUserId: `fan-${ref}`,
    })));
    const fanId = new Map(fanRows.map((fan) => [fan.platformUserId.slice(4), fan.id] as const));
    const input = (ref: string, priceMills: bigint | null, renewPriceMills: bigint | null) => ({
      platformSubscriptionId: `sub-${ref}`,
      platformAccountId: page.id,
      fanId: fanId.get(ref)!,
      rawStatus: 0,
      canonicalStatus: "active",
      priceMills,
      renewPriceMills,
      lastSeenGeneration: 1,
    });
    const read = async (ref: string) => {
      const row = await findPageSubscription(appContext.db, { platformAccountId: page.id, platformSubscriptionId: `sub-${ref}` });
      return row && {
        priceMills: row.priceMills,
        renewPriceMills: row.renewPriceMills,
        isCurrent: row.isCurrent,
        lastSeenAt: row.lastSeenAt,
      };
    };

    for (const ref of ["a", "b", "c", "d", "g"]) {
      await upsertPageSubscription(appContext.db, input(ref, 9_990n, 14_990n));
    }
    await upsertPageSubscription(appContext.db, { ...input("f", 9_990n, 14_990n), canonicalStatus: "expired", isCurrent: false });

    // A failing row in the last bucket undoes the whole batch.
    await expect(upsertPageSubscriptions(appContext.db, [
      input("a", 1_000n, 2_000n),
      { ...input("h", null, null), fanId: 2_000_000_000 },
    ])).rejects.toThrow();
    expect(await read("a")).toMatchObject({ priceMills: 9_990n, renewPriceMills: 14_990n });
    expect(await read("h")).toBeNull();

    // All four buckets, and a duplicate whose known prices merge.
    await upsertPageSubscriptions(appContext.db, [
      input("a", 1_000n, 2_000n),
      input("b", 1_000n, null),
      input("c", null, 2_000n),
      input("d", null, null),
      input("e", 5_000n, null),
      input("e", null, 6_000n),
    ]);
    expect(await read("a")).toMatchObject({ priceMills: 1_000n, renewPriceMills: 2_000n, isCurrent: true });
    expect(await read("b")).toMatchObject({ priceMills: 1_000n, renewPriceMills: 14_990n, isCurrent: true });
    expect(await read("c")).toMatchObject({ priceMills: 9_990n, renewPriceMills: 2_000n, isCurrent: true });
    expect(await read("d")).toMatchObject({ priceMills: 9_990n, renewPriceMills: 14_990n, isCurrent: true });
    expect(await read("e")).toMatchObject({ priceMills: 5_000n, renewPriceMills: 6_000n, isCurrent: true });

    // The archive: an unknown price and the retirement stamp stay, a current
    // row is never touched, a new archived row starts at 0.
    const archivedBefore = await read("f");
    const currentBefore = await read("g");
    await upsertArchivedPageSubscriptions(appContext.db, [
      { ...input("f", null, null), canonicalStatus: "expired" },
      { ...input("g", 1_000n, 2_000n), canonicalStatus: "expired" },
      { ...input("h", null, 7_000n), canonicalStatus: "expired" },
    ]);
    expect(await read("f")).toEqual(archivedBefore);
    expect(await read("g")).toEqual(currentBefore);
    expect(await read("h")).toMatchObject({ priceMills: 0n, renewPriceMills: 7_000n, isCurrent: false });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("seeds a post-reset sweep above the persisted subscription generation", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }

    const page = await seedMappedPage("audience-high-water");
    if (!page) {
      throw new Error("test setup: page creation failed");
    }
    const [staleFan] = await upsertFans(appContext.db, [{
      platform: "onlyfans",
      platformUserId: "999",
      username: "stale-high-water",
    }]);
    await upsertPageSubscription(appContext.db, {
      platformSubscriptionId: "999",
      platformAccountId: page.id,
      fanId: staleFan!.id,
      rawStatus: 0,
      canonicalStatus: "active",
      priceMills: 4_990n,
      renewPriceMills: 4_990n,
      lastSeenGeneration: 861,
    });

    const { client } = fakeAudienceClient(new Map([
      [0, fansPage([activeFanItem({ id: 101 })], false)],
    ]));
    appContext = { ...appContext, ofapi: client };

    const result = await executeOfapiAudienceChunk(appContext, await buildChunkInput(page));
    expect(result).toMatchObject({
      satisfied: true,
      stats: { generation: 862, fullSweepCompleted: true },
    });
    expect(await getCheckpoint(appContext.db, page.id, "subscribers")).toMatchObject({
      state: { generation: 862 },
    });
    expect((await listSubscriptions(page.id)).find(
      (subscription) => subscription.platform_subscription_id === "999",
    )).toMatchObject({ is_current: false });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("yields on the audience request cap and resumes the walk mid-sweep", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }

    appContext = createTestAppContext(testDb, {
      ofapiAudienceMaxRequestsPerRun: 1,
    });
    const page = await seedMappedPage();
    const { client, listActiveFans } = fakeAudienceClient(new Map([
      [0, fansPage([activeFanItem({ id: 101 }), activeFanItem({ id: 102 })], true)],
      [20, fansPage([activeFanItem({ id: 103 })], false)],
    ]));
    appContext = { ...appContext, ofapi: client };

    const first = await executeOfapiAudienceChunk(appContext, await buildChunkInput(page));
    expect(first.satisfied).toBe(false);
    expect(first.yieldReason).toBe("request_budget");
    expect(first.stats).toMatchObject({ ofapiBudgetBlock: "ofapi_request_budget" });
    expect(listActiveFans).toHaveBeenCalledTimes(1);

    // No expiry ran mid-sweep: the first page's fans are current, nothing else.
    expect((await listSubscriptions(page.id)).every((row) => row.is_current)).toBe(true);

    const second = await executeOfapiAudienceChunk(appContext, await buildChunkInput(page));
    expect(second.satisfied).toBe(true);
    expect(second.stats).toMatchObject({ fullSweepCompleted: true });
    expect(listActiveFans).toHaveBeenCalledTimes(2);
    expect(await listSubscriptions(page.id)).toHaveLength(3);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("walks the api.onlyfansapi.com continuation and closes the stream incident on the first advancing chunk", async () => {
    appContext = createTestAppContext(testDb!, {
      ofapiAudienceMaxRequestsPerRun: 1,
    });
    const page = (await seedMappedPage())!;
    // Prod shape since 2026-09-30 (lora-of, lora-vip-of): 19 fans and an
    // absolute next_page on api. while the configured base stays on app.
    const firstPage: OfapiListPage = {
      ...fansPage(Array.from({ length: 19 }, (_, index) => activeFanItem({ id: 101 + index })), true),
      nextPageUrl: `https://api.onlyfansapi.com/api/${OFAPI_ACCOUNT}/fans/active?limit=20&offset=20`,
    };
    const { client, listActiveFans } = fakeAudienceClient(new Map([
      [0, firstPage],
      [20, { ...fansPage([activeFanItem({ id: 200 })], false), nextPageUrl: null }],
    ]));
    appContext = { ...appContext, ofapi: client };
    await testDb!.pool.query("update page_sync_states set applied_seq=request_seq, status='idle' where page_id=$1", [page.id]);
    await requestPageSyncRows(appContext.db, { pageId: page.id, streams: ["subscribers"], source: "scheduled" });
    await testDb!.pool.query(`update page_sync_states set consecutive_failures=12,
      last_error_summary='OFAPI audience pagination invalid or not advancing'
      where page_id=$1 and stream='subscribers'`, [page.id]);
    const key = incidentKey({ kind: "stream_failed_threshold", platformAccountId: page.id, stream: "subscribers" });
    await openNotificationIncidentWithRecoveryGuard(appContext.db, {
      incidentKey: key, kind: "stream_failed_threshold", platformAccountId: page.id, stream: "subscribers",
      occurredAt: new Date(Date.now() - 60_000),
    });
    const incidentStatus = async () =>
      (await testDb!.pool.query("select status from notification_incidents where incident_key=$1", [key])).rows[0]?.status;

    const first = await executeNextSyncPageChunk(appContext, page.id);
    expect(await getPageSyncState(appContext.db, page.id, "subscribers")).toMatchObject({
      consecutiveFailures: 0, lastErrorSummary: null,
    });
    expect(first).toMatchObject({ kind: "yielded", stream: "subscribers" });
    expect(listActiveFans).toHaveBeenCalledTimes(1);
    expect((await getCheckpoint(appContext.db, page.id, "subscribers"))?.state).toMatchObject({ offset: 20, observedFans: 19 });
    // The first chunk that advances is the recovery: no need to finish the sweep.
    expect(await incidentStatus()).toBe("resolved");

    await requestPageSyncRows(appContext.db, { pageId: page.id, streams: ["subscribers"], source: "scheduled" });
    const second = await executeNextSyncPageChunk(appContext, page.id);
    expect(second).toMatchObject({ kind: "success", stream: "subscribers" });
    expect(listActiveFans).toHaveBeenCalledTimes(2);
    expect(listActiveFans.mock.calls.map(([, , params]) => params.offset)).toEqual([0, 20]);
    expect((await listSubscriptions(page.id)).filter((row) => row.is_current)).toHaveLength(20);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("parks the stream when the audience daily credit budget is exhausted", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }

    appContext = createTestAppContext(testDb, {
      ofapiMirrorGlobalDailyCreditBudget: 5,
    });
    const page = await seedMappedPage();
    // Today's audience spend already passed the lane's budget.
    await recordOfapiPhysicalCreditUsage(appContext.db, { creditsUsed: 10, balance: 20_000, budgetScope: "audience" });

    const { client, listActiveFans } = fakeAudienceClient(new Map());
    appContext = { ...appContext, ofapi: client };

    const result = await executeOfapiAudienceChunk(appContext, await buildChunkInput(page));
    expect(result.satisfied).toBe(false);
    expect(result.stats).toMatchObject({ ofapiBudgetBlock: "ofapi_daily_credit_budget" });
    expect(result.continuationRetryAt).toBeInstanceOf(Date);
    expect(result.continuationRequestSource).toBe("scheduled");
    expect(listActiveFans).not.toHaveBeenCalled();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("refuses destructive finalization when the first page is unexpectedly empty", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }

    const page = await seedMappedPage();
    const [fan] = await upsertFans(appContext.db, [{
      platform: "onlyfans",
      platformUserId: "555",
    }]);
    await upsertPageSubscription(appContext.db, {
      platformSubscriptionId: "555",
      platformAccountId: page.id,
      fanId: fan!.id,
      rawStatus: 0,
      canonicalStatus: "active",
      priceMills: 0n,
      renewPriceMills: 0n,
      lastSeenGeneration: 0,
    });

    const { client } = fakeAudienceClient(new Map([[0, fansPage([], false)]]));
    appContext = { ...appContext, ofapi: client };

    await expect(
      executeOfapiAudienceChunk(appContext, await buildChunkInput(page)),
    ).rejects.toThrow("refusing destructive finalization");
    expect((await listSubscriptions(page.id))[0]).toMatchObject({ is_current: true });
  }, INTEGRATION_TEST_TIMEOUT_MS);
});

describe("OFAPI live subscription projection", () => {
  it("TRIAGE 10 refuses subscription projection after page tombstone", async () => {
    const page = await seedMappedPage();
    await seedWebhookConfigAndServer();
    await deletePageByLabel(appContext.db, "lora-of");
    const envelope = loadFixtureEnvelope("subscriptions_new.json");
    envelope.account_id = OFAPI_ACCOUNT;
    await deliverAndProcess(envelope);
    expect(await findPageSubscription(appContext.db, { platformAccountId: page!.id, platformSubscriptionId: "1000032" })).toBeNull();
  });
  it("projects subscriptions.new into page_subscriptions without a sweep", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }

    const page = await seedMappedPage();
    await seedWebhookConfigAndServer();

    const envelope = loadFixtureEnvelope("subscriptions_new.json");
    envelope.account_id = OFAPI_ACCOUNT;
    await deliverAndProcess(envelope);

    const subscription = await findPageSubscription(appContext.db, {
      platformAccountId: page.id,
      platformSubscriptionId: "1000032",
    });
    expect(subscription).not.toBeNull();
    expect(subscription).toMatchObject({
      canonicalStatus: "active",
      isCurrent: true,
    });
    expect(subscription?.sourceCreatedAt).toEqual(new Date("2026-06-10T18:40:00+00:00"));
    expect((await findPageById(appContext.db, page!.id))?.page.subscriberCount).toBe(1);

    // The journal row is marked projected (audience flag on).
    const { rows } = await testDb.pool.query<{ projection_status: string }>(
      "select projection_status from ofapi_webhook_events order by id desc limit 1",
    );
    expect(rows[0]!.projection_status).toBe("projected");

    // page_fans flips isSubscriber and presence lands from user.lastSeen.
    const { rows: fanPages } = await testDb.pool.query<{
      is_subscriber: boolean;
      external_presence_at: string | null;
    }>(
      `select pf.is_subscriber, pf.external_presence_at::text
       from page_fans pf join fans f on f.id = pf.fan_id
       where pf.platform_account_id = $1 and f.platform_user_id = '1000032'`,
      [page.id],
    );
    expect(fanPages[0]).toMatchObject({ is_subscriber: true });
    expect(fanPages[0]!.external_presence_at).not.toBeNull();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("applies renewals forward-only and prices from the formatted pair", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }

    const page = await seedMappedPage();
    await seedWebhookConfigAndServer();

    const renewed = loadFixtureEnvelope("unverified_subscriptions_renewed.json");
    renewed.account_id = OFAPI_ACCOUNT;
    await deliverAndProcess(renewed);

    const subscription = await findPageSubscription(appContext.db, {
      platformAccountId: page.id,
      platformSubscriptionId: "34547118",
    });
    expect(subscription).not.toBeNull();
    expect(subscription?.priceMills).toBe(4000n);
    const updatedAfterFirst = subscription!.sourceUpdatedAt;

    // Replaying the same (older) event never regresses the timestamp.
    const replay = loadFixtureEnvelope("unverified_subscriptions_renewed.json");
    replay.account_id = OFAPI_ACCOUNT;
    await deliverAndProcess(replay);
    const after = await findPageSubscription(appContext.db, {
      platformAccountId: page.id,
      platformSubscriptionId: "34547118",
    });
    expect(after?.sourceUpdatedAt).toEqual(updatedAfterFirst);
    expect(after?.isCurrent).toBe(true);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("a missing {PRICE} keeps the paid price; a free one zeroes it and keeps the renewal price", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }

    const page = await seedMappedPage();
    await seedWebhookConfigAndServer();
    const [fan] = await upsertFans(appContext.db, [{ platform: "onlyfans", platformUserId: "1000032" }]);
    const before = new Date("2026-06-01T00:00:00Z");
    await upsertPageSubscription(appContext.db, {
      platformSubscriptionId: "1000032",
      platformAccountId: page.id,
      fanId: fan!.id,
      rawStatus: 0,
      canonicalStatus: "active",
      priceMills: 9_990n,
      renewPriceMills: 14_990n,
      sourceCreatedAt: before,
      sourceUpdatedAt: before,
      lastSeenGeneration: 0,
    });

    // The fixture's subscriber made a creator: his own page costs $25.
    const event = (notificationId: string, createdAt: string, price?: string) => {
      const envelope = loadFixtureEnvelope("subscriptions_new.json");
      envelope.account_id = OFAPI_ACCOUNT;
      const payload = envelope.payload as Record<string, unknown>;
      const { "{PRICE}": _fixturePrice, ...pairs } = payload.replacePairs as Record<string, unknown>;
      payload.id = notificationId;
      payload.createdAt = createdAt;
      payload.replacePairs = price === undefined ? pairs : { ...pairs, "{PRICE}": price };
      (payload.user as Record<string, unknown>).subscribePrice = 25;
      return envelope;
    };
    const read = () => findPageSubscription(appContext.db, {
      platformAccountId: page.id,
      platformSubscriptionId: "1000032",
    });

    await deliverAndProcess(event("2000101", "2026-06-10T18:40:00+00:00"));
    expect(await read()).toMatchObject({ priceMills: 9_990n, renewPriceMills: 14_990n });

    await deliverAndProcess(event("2000102", "2026-06-10T19:00:00+00:00", "free"));
    expect(await read()).toMatchObject({ priceMills: 0n, renewPriceMills: 14_990n });
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
