import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createModel,
  createOnlyFansPage,
  enqueueNotificationDeliveryOutbox,
  openNotificationIncident,
  recoverAndResolveNotificationIncident,
  type NotificationIncidentKind,
} from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount } from "../apps/runtime/src/services/auth.ts";
import { notifyOfapiAuthIncident, resolveOfapiAuthIncident } from "../apps/runtime/src/services/notification-incidents.ts";
import { runNotificationPagingSweep } from "../apps/runtime/src/services/notification-paging-sweep.ts";
import { saveOfapiWebhookCollectionPolicy, webhookCollectionPolicyStatus } from "../apps/runtime/src/services/ofapi-webhook-recovery.ts";
import { OFAPI_WEBHOOK_EVENTS, buildOfapiWebhookEventSet } from "../apps/runtime/src/services/ofapi-webhooks.ts";
import { resetIntegrationDatabase, startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";

// Fixture passwords hash at minimum cost; sign-in still runs the real argon2
// verify (tests/helpers/cheap-argon2.ts).
vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

// An OnlyFans page's OFAPI login is lost: the owner is paged once and then reminded every two hours while it needs a
// hand, on a clock of its own; an expired session that stops healing by itself is said at once. And the
// `accounts.disconnected` event that tells of it is base now: the retired `account_lifecycle` group keeps reading.

const T0 = Date.UTC(2026, 10, 20, 21, 0);
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

let testDb: StartedTestDatabase;
let app: AppContext;
type Page = { id: number; label: string };

beforeAll(async () => {
  const started = await startIntegrationTestDatabase();
  if (!started) throw new Error("OFAPI login reminder tests require PostgreSQL");
  testDb = started;
}, 120_000);
afterAll(async () => { await testDb?.stop(); });
beforeEach(async () => {
  await resetIntegrationDatabase(testDb.pool);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at(0));
  app = createTestAppContext(testDb);
});
afterEach(() => { vi.useRealTimers(); });

/** The sweep as the worker runs it: with the boot config, OFAPI's key set. */
const sweepApp = (ofapiOn = true) => ({
  db: app.db, logger: app.logger, config: { ...app.config, ofapiApiKey: ofapiOn ? "test-ofapi-key" : null },
});

async function ofPage(label: string): Promise<Page> {
  const model = await createModel(app.db, { slug: `model-${label}`, name: `Model ${label}` });
  const page = (await createOnlyFansPage(app.db, { modelId: model!.id, label }))!;
  await testDb.pool.query("update pages set ofapi_account_id = $1 where id = $2", [`acct_${label}`, page.id]);
  return { id: page.id, label };
}

/** What the accounts.* projection does: the page's state, then its latch. */
async function authEvent(page: Page, authStatus: string, minutes: number) {
  vi.setSystemTime(at(minutes));
  await testDb.pool.query("update pages set ofapi_auth_status = $1, ofapi_auth_changed_at = $2 where id = $3", [authStatus, at(minutes), page.id]);
  await notifyOfapiAuthIncident(app, { platformAccountId: page.id, pageLabel: page.label, platform: "onlyfans", authStatus, occurredAt: at(minutes) });
}

async function sweep(minutes: number, ofapiOn = true) {
  vi.setSystemTime(at(minutes));
  return runNotificationPagingSweep(sweepApp(ofapiOn), { now: at(minutes) });
}

async function ofapiReminders() {
  const { rows } = await testDb.pool.query<{ at: Date; text: string }>(`
    select o.transition_at as at, o.message_text as text
    from notification_delivery_outbox o join notification_incidents i on i.id = o.notification_incident_id
    where o.transition = 'reminder' and i.kind = 'ofapi_auth'
    order by o.transition_at, o.id`);
  return rows.map((row) => ({ at: new Date(row.at).toISOString(), text: row.text }));
}
const reminderTimes = async () => (await ofapiReminders()).map((row) => row.at);

async function incidentOf(page: Page) {
  const { rows } = await testDb.pool.query<{ incident_key: string; metadata: Record<string, unknown> }>(
    "select incident_key, metadata from notification_incidents where kind = 'ofapi_auth' and platform_account_id = $1",
    [page.id],
  );
  return rows[0]!;
}

/** A reminder of another kind, queued at `minutes`: it must not move the OFAPI clock. */
async function otherKindReminder(kind: NotificationIncidentKind, incidentKey: string, minutes: number) {
  const { incident } = await openNotificationIncident(app.db, { incidentKey, kind, platformAccountId: null, now: at(minutes) });
  await enqueueNotificationDeliveryOutbox(app.db, {
    notificationIncidentId: incident.id,
    transition: "reminder",
    transitionAt: at(minutes),
    request: { channel: "telegram", messageText: `${kind} reminder`, pagingPolicy: "sync_failure" },
    now: at(minutes),
  });
}

describe("the reminder of a lost OFAPI login", () => {
  it("repeats every two hours from the loss, whatever the Fansly login and the ChatSpace tab remind", async () => {
    const page = await ofPage("of-alpha");
    await authEvent(page, "disconnected", 0);
    await sweep(1);
    await otherKindReminder("chatspace_tab", "chatspace_tab:global:signed_out", 60);
    await otherKindReminder("fansly_sync_engine", "fansly_sync_engine:global:stuck", 119);

    await sweep(119);
    expect(await reminderTimes()).toEqual([]);
    await sweep(120);
    expect(await reminderTimes()).toEqual([at(120).toISOString()]);
    expect((await ofapiReminders())[0]!.text).toContain("of-alpha");
    await sweep(239);
    expect(await reminderTimes()).toEqual([at(120).toISOString()]);
    await sweep(240);
    expect(await reminderTimes()).toEqual([at(120).toISOString(), at(240).toISOString()]);
  });

  it("never reminds of an expired session that heals by itself", async () => {
    const page = await ofPage("of-beta");
    await authEvent(page, "session_expired", 0);
    for (const minutes of [1, 120, 240, 360]) await sweep(minutes);
    expect(await reminderTimes()).toEqual([]);
  });

  it("says at once an expired session that stopped healing, then counts two hours from that message", async () => {
    const page = await ofPage("of-gamma");
    await authEvent(page, "session_expired", 0);
    await sweep(1);
    await sweep(20);
    expect(await reminderTimes()).toEqual([]);

    await authEvent(page, "disconnected", 30);
    expect((await incidentOf(page)).metadata).toMatchObject({
      actionRequiredAt: at(30).toISOString(), escalatedAt: at(30).toISOString(),
    });
    await sweep(31);
    expect(await reminderTimes()).toEqual([at(31).toISOString()]);
    expect((await ofapiReminders())[0]!.text).toContain("of-gamma");

    // Another state that needs a hand keeps both clocks: the next reminder is still two hours after 00:31.
    await authEvent(page, "authentication_failed", 90);
    expect((await incidentOf(page)).metadata).toMatchObject({
      actionRequiredAt: at(30).toISOString(), escalatedAt: at(30).toISOString(),
    });
    await sweep(150);
    expect(await reminderTimes()).toEqual([at(31).toISOString()]);
    await sweep(151);
    expect(await reminderTimes()).toEqual([at(31).toISOString(), at(151).toISOString()]);
  });

  it("stops when the owner closes it by hand or the page signs in again", async () => {
    const closed = await ofPage("of-delta");
    const back = await ofPage("of-epsilon");
    await authEvent(closed, "disconnected", 0);
    await authEvent(back, "disconnected", 0);
    await sweep(1);

    vi.setSystemTime(at(30));
    await recoverAndResolveNotificationIncident(app.db, {
      incidentKey: (await incidentOf(closed)).incident_key, recoveredAt: at(30), processedAt: at(30),
    });
    vi.setSystemTime(at(40));
    await testDb.pool.query("update pages set ofapi_auth_status = 'reconnected', ofapi_auth_changed_at = $1 where id = $2", [at(40), back.id]);
    await resolveOfapiAuthIncident(app, { platformAccountId: back.id, pageLabel: back.label, platform: "onlyfans", recoveredAt: at(40) });

    await sweep(120);
    await sweep(240);
    expect(await reminderTimes()).toEqual([]);
  });

  it("is silent while OFAPI is switched off", async () => {
    const page = await ofPage("of-zeta");
    await authEvent(page, "disconnected", 0);
    await sweep(1, false);
    await sweep(120, false);
    await sweep(240, false);
    expect(await reminderTimes()).toEqual([]);
  });
});

describe("the retired account_lifecycle webhook group", () => {
  it("is not offered, a saved policy keeps naming it, and the applied event set reads back unchanged", async () => {
    await testDb.pool.query("insert into ofapi_webhook_collection_policy(id) values(true) on conflict do nothing");
    await createUserAccount(app, { username: "policy-owner", role: "owner", password: "test-owner-password" }, { source: "cli" });
    const ownerId = Number((await testDb.pool.query("select id from users where username = 'policy-owner'")).rows[0].id);
    // What an image before this change chose and applied.
    const legacy = ["account_lifecycle", "engagement", "subscription_expiry"] as const;
    await testDb.pool.query(
      "update ofapi_webhook_collection_policy set version = 4, desired_groups = $1::jsonb, applied_groups = $1::jsonb, apply_state = 'applied'",
      [JSON.stringify(legacy)],
    );

    const status = await webhookCollectionPolicyStatus(app);
    expect(status.groups.map((group) => group.id)).not.toContain("account_lifecycle");
    expect(status.desiredGroups).toEqual(legacy);

    // The screen sends what it shows; the server keeps the retired group named, for an image rolled back to.
    const saved = await saveOfapiWebhookCollectionPolicy(app, { expectedVersion: 4, groups: ["subscription_expiry"], historyEnabled: false, actorUserId: ownerId });
    expect(saved.desiredGroups).toEqual(["account_lifecycle", "subscription_expiry"]);
    // An older screen's choice still saves.
    const older = await saveOfapiWebhookCollectionPolicy(app, { expectedVersion: 5, groups: ["account_lifecycle", "engagement"], historyEnabled: false, actorUserId: ownerId });
    expect(older.desiredGroups).toEqual(["account_lifecycle", "engagement"]);

    // The remote registration applied with the legacy group is what this image wants: its readback matches, no Apply.
    expect(OFAPI_WEBHOOK_EVENTS).toContain("accounts.disconnected");
    expect(buildOfapiWebhookEventSet(legacy).sort())
      .toEqual([...OFAPI_WEBHOOK_EVENTS, "posts.liked", "subscriptions.expired"].sort());
    expect(buildOfapiWebhookEventSet(["engagement", "subscription_expiry"]).sort())
      .toEqual(buildOfapiWebhookEventSet(legacy).sort());
    // A group this image does not know adds nothing.
    expect(buildOfapiWebhookEventSet(["from_a_newer_image"] as unknown as Parameters<typeof buildOfapiWebhookEventSet>[0]).sort()).toEqual([...OFAPI_WEBHOOK_EVENTS].sort());
  });
});
