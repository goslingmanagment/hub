import { createHash, randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  appendDomainEvents,
  applyClientClaimAction,
  createFanslyPage,
  createModel,
  createOnlyFansPage,
  createUser,
  listAiPersonaOpenerOutcomes,
  listClientSendCustody,
  readClientFanClaimStatus,
  readClientFanClaimSummaries,
  readHeldSendArchiveEvidence,
  readLatestFanSubscriptionEpoch,
  resolveClientSendCustody,
  type ClientClaimActionInput,
  type ClientClaimGroup,
} from "@agency_hub_core/db";

import { executeErasure, planErasure } from "../apps/runtime/src/services/erasure/index.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";

// A fan who comes back to an OnlyFans page is a fan to greet again (owner,
// 2026-12-05): the greeting of the subscription before neither hides them nor
// refuses the new greeting, a phrase written by hand may go to them again, and
// the old greeting is kept (client_greetings_superseded, 0455) for every reader
// of greetings and for erasure. On a real Postgres; the rules themselves are
// tests/client-claim-transition.test.ts.

let harness: StartedTestDatabase;
let pageId: number;
let fsPageId: number;
let me: number;
let other: number;
let owner: number;
let fanSeq = 610_000_000;
const nextFan = () => String(++fanSeq);
let messageSeq = 9_610_000_000;
const nextMessage = () => String(++messageSeq);
const I1 = randomUUID();
const I2 = randomUUID();
const fingerprintOf = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const MANUAL: ClientClaimGroup = { generationRef: `manual:${fingerprintOf("Hey, welcome back!")}`, variant: 0, partCount: 1 };

beforeAll(async () => {
  const started = await startIntegrationTestDatabase();
  if (!started) throw new Error("Docker Postgres is required");
  harness = started;
  const model = (await createModel(harness.db, { slug: "greeting-subscriptions", name: "Greeting subscriptions" }))!;
  pageId = (await createOnlyFansPage(harness.db, { modelId: model.id, label: "greeting-subs-of" }))!.id;
  fsPageId = (await createFanslyPage(harness.db, { modelId: model.id, label: "greeting-subs-fs" }))!.id;
  me = (await createUser(harness.db, { username: "subs-me", role: "chatter" }))!.id;
  other = (await createUser(harness.db, { username: "subs-other", role: "chatter" }))!.id;
  owner = (await createUser(harness.db, { username: "subs-owner", role: "owner" }))!.id;
}, 120_000);
afterAll(async () => { await harness?.stop(); });
// Each test starts outside the previous tests' 60 s preview-send rate window.
beforeEach(async () => {
  await harness.pool.query("update client_send_custody set created_at = created_at - interval '2 minutes'");
});

const query = async (text: string, values: unknown[] = []) => (await harness.pool.query(text, values)).rows;
const act = (input: ClientClaimActionInput) => applyClientClaimAction(harness.db, input);
const dispatch = (fanRef: string, over: Partial<Extract<ClientClaimActionInput, { action: "dispatch" }>> = {}) =>
  act({
    action: "dispatch", pageId, fanRef, userId: me, attemptId: randomUUID(), instanceId: I1, purpose: "greeting",
    group: MANUAL, partIndex: 0, textRevision: 1, leaseToken: null, flagRevision: 3, ...over,
  } as ClientClaimActionInput);
const sent = (fanRef: string, attemptId: string, platformMessageId: string, userId = me, instanceId = I1, page = pageId) =>
  act({ action: "sent", pageId: page, fanRef, userId, attemptId, instanceId, platformMessageId });
const registerNative = (fanRef: string, platformMessageId: string, userId = me, group = MANUAL) => act({
  action: "registerNativeSend", pageId, fanRef, userId, attemptId: randomUUID(), instanceId: I1, purpose: "greeting",
  group, partIndex: 0, platformMessageId,
});
const status = (fanRef: string, userId = me, page = pageId) =>
  readClientFanClaimStatus(harness.db, { pageId: page, fanRef, userId, instanceId: null, leaseToken: null });

/** OnlyFans' notification of a subscription, as the webhook canonicalizer writes it; its event id. */
async function subscribe(fanRef: string, minutesAgo: number, subType = "new_subscriber", page = pageId): Promise<string> {
  const occurredAt = new Date(Date.now() - minutesAgo * 60_000);
  const result = await appendDomainEvents(harness.db, page, [{
    type: "subscription.started", occurredAt, fanIdentityRef: fanRef,
    data: { subType, notificationId: `n-${fanRef}-${minutesAgo}` }, schemaVersion: 1, observationId: 1,
    dedupKey: `sub:started:${fanRef}:${occurredAt.toISOString()}`,
  }]);
  return String(result.events[0]!.eventId);
}

/** Everything of the fan's first subscription moves two hours back: it happened before they came back. */
async function age(fanRef: string, page = pageId) {
  await query("update client_greetings set confirmed_at = confirmed_at - interval '2 hours' where page_id = $1 and fan_ref = $2", [page, fanRef]);
  await query(
    `update client_send_custody set created_at = created_at - interval '2 hours',
       ticket_expires_at = ticket_expires_at - interval '2 hours' where page_id = $1 and fan_ref = $2`,
    [page, fanRef],
  );
}

/** A fan greeted in a first subscription, three hours ago, who came back half an hour ago. */
async function cameBack(fanRef: string, greet: () => Promise<unknown>) {
  const first = await subscribe(fanRef, 180);
  await greet();
  await age(fanRef);
  const second = await subscribe(fanRef, 30, "returning_subscriber");
  return { first, second };
}

const greetings = (fanRef: string) => query(
  `select 'current' as kept, first_message_ref, source, generation_ref from client_greetings where page_id = $1 and fan_ref = $2
   union all
   select 'superseded', first_message_ref, source, generation_ref from client_greetings_superseded where page_id = $1 and fan_ref = $2
   order by 1`,
  [pageId, fanRef],
);
const custodyRows = (fanRef: string) => query(
  `select attempt_id::text, user_id::int, origin, state, platform_message_id, subscription_event_ref::text
   from client_send_custody where page_id = $1 and fan_ref = $2 order by created_at, attempt_id`,
  [pageId, fanRef],
);

describe("a fan who came back to an OnlyFans page", () => {
  it("reads as not greeted in the new subscription, a row per subscription in «Новые», and is greeted again", async () => {
    const fanRef = nextFan();
    const firstMessage = nextMessage();
    const { first, second } = await cameBack(fanRef, async () => {
      const attemptId = randomUUID();
      expect((await dispatch(fanRef, { attemptId, userId: other, instanceId: I2 })).ok).toBe(true);
      expect((await sent(fanRef, attemptId, firstMessage, other, I2)).ok).toBe(true);
    });
    const epoch = await readLatestFanSubscriptionEpoch(harness.db, { pageId, fanRef, now: new Date() });
    expect(epoch?.eventId).toBe(BigInt(second));
    // The status read: nobody greeted the fan they are now, and nothing of then holds them.
    expect(await status(fanRef)).toMatchObject({ greeting: { state: "none" }, custody: null, group: null });
    // «Новые»: one row per subscription, each with its own greeting.
    const rows = [
      { eventId: first, fanRef, subscribedAt: new Date(Date.now() - 180 * 60_000) },
      { eventId: second, fanRef, subscribedAt: epoch!.startedAt },
    ];
    const before = await readClientFanClaimSummaries(harness.db, { pageId, rows, userId: me });
    expect(before.get(first)?.greeting).toBe("confirmed");
    expect(before.get(second)).toEqual({ greeting: "none", lease: "none", heldBy: null, custody: null });

    // The same phrase by hand, by someone else than before: a new part of the new subscription.
    const attemptId = randomUUID();
    const again = await dispatch(fanRef, { attemptId });
    expect(again).toMatchObject({ ok: true, view: { custody: { attemptId, state: "dispatching" }, group: { sentParts: [], heldParts: [] } } });
    const secondMessage = nextMessage();
    expect(await sent(fanRef, attemptId, secondMessage)).toMatchObject({
      ok: true, view: { greeting: { state: "confirmed", messageRef: secondMessage }, group: { sentParts: [0] } },
    });
    expect((await custodyRows(fanRef)).map((row) => [row.platform_message_id, row.subscription_event_ref])).toEqual([
      [firstMessage, first], [secondMessage, second],
    ]);
    // The old greeting is kept, the fan's row is the new one.
    expect(await greetings(fanRef)).toEqual([
      { kept: "current", first_message_ref: secondMessage, source: "preview-send", generation_ref: MANUAL.generationRef },
      { kept: "superseded", first_message_ref: firstMessage, source: "preview-send", generation_ref: MANUAL.generationRef },
    ]);
    const after = await readClientFanClaimSummaries(harness.db, { pageId, rows, userId: me });
    expect([after.get(first)?.greeting, after.get(second)?.greeting]).toEqual(["confirmed", "confirmed"]);
    // Once in this subscription: the phrase again, or anyone's greeting, is refused.
    expect(await dispatch(fanRef)).toMatchObject({ ok: false, code: "part_already_sent" });
    expect(await dispatch(fanRef, { userId: other, instanceId: I2 })).toMatchObject({ ok: false, code: "greeting_done" });
  });

  it("a native send of the phrase is recorded in the new subscription; over a held send it replaces the old greeting", async () => {
    // Registered then, registered again now: two rows of one phrase, no unique violation.
    const plain = nextFan();
    const thenMessage = nextMessage();
    await cameBack(plain, async () => expect((await registerNative(plain, thenMessage)).ok).toBe(true));
    const nowMessage = nextMessage();
    expect(await registerNative(plain, nowMessage, other)).toMatchObject({
      ok: true, view: { greeting: { state: "confirmed", messageRef: nowMessage, source: "native-register" } },
    });
    expect((await custodyRows(plain)).map((row) => [row.origin, row.platform_message_id])).toEqual([
      ["native-register", thenMessage], ["native-register", nowMessage],
    ]);
    // A repeat of the old registration only reads: the message is the old send's.
    expect((await registerNative(plain, thenMessage)).ok).toBe(true);
    expect(await custodyRows(plain)).toHaveLength(2);

    // A preview send of the phrase is in flight when the native send's proof comes: the greeting is
    // confirmed on the greeting alone, replacing the old one (client-claim-transition.ts, held branch).
    const held = nextFan();
    const oldMessage = nextMessage();
    await cameBack(held, async () => expect((await registerNative(held, oldMessage)).ok).toBe(true));
    const heldAttempt = randomUUID();
    expect((await dispatch(held, { attemptId: heldAttempt, userId: other, instanceId: I2 })).ok).toBe(true);
    const proof = nextMessage();
    expect((await registerNative(held, proof)).ok).toBe(true);
    expect(await greetings(held)).toEqual([
      { kept: "current", first_message_ref: proof, source: "native-register", generation_ref: MANUAL.generationRef },
      { kept: "superseded", first_message_ref: oldMessage, source: "native-register", generation_ref: MANUAL.generationRef },
    ]);
    expect((await query(
      "select first_attempt_id::text from client_greetings where page_id = $1 and fan_ref = $2", [pageId, held],
    ))[0]).toEqual({ first_attempt_id: heldAttempt });
    expect((await custodyRows(held)).find((row) => row.attempt_id === heldAttempt)).toMatchObject({ state: "dispatching" });
    expect(await status(held, other)).toMatchObject({ greeting: { state: "confirmed", messageRef: proof } });
  });

  it("a late proof of a send of the subscription before closes it and greets nobody now", async () => {
    const fanRef = nextFan();
    const attemptId = randomUUID();
    await cameBack(fanRef, async () => {
      expect((await dispatch(fanRef, { attemptId })).ok).toBe(true);
      await query("update client_send_custody set ticket_expires_at = now() - interval '1 second' where attempt_id = $1", [attemptId]);
    });
    // Held then; nobody is held by it now.
    expect(await status(fanRef, other)).toMatchObject({ greeting: { state: "none" }, custody: null });
    const late = nextMessage();
    expect((await sent(fanRef, attemptId, late)).ok).toBe(true);
    expect((await custodyRows(fanRef))[0]).toMatchObject({ state: "sent", platform_message_id: late });
    // Kept as the greeting it was, dated by its dispatch: before they came back.
    expect(await greetings(fanRef)).toEqual([
      { kept: "current", first_message_ref: late, source: "preview-send", generation_ref: MANUAL.generationRef },
    ]);
    expect(await status(fanRef, other)).toMatchObject({ greeting: { state: "none" } });

    // The owner resolves another such send as sent: the same.
    const resolved = nextFan();
    const resolvedAttempt = randomUUID();
    await cameBack(resolved, async () => {
      expect((await dispatch(resolved, { attemptId: resolvedAttempt })).ok).toBe(true);
      await query("update client_send_custody set ticket_expires_at = now() - interval '1 second' where attempt_id = $1", [resolvedAttempt]);
    });
    expect(await resolveClientSendCustody(harness.db, {
      pageId, attemptId: resolvedAttempt, resolverUserId: owner, outcome: "sent", platformMessageId: nextMessage(), note: "in the chat",
    })).toMatchObject({ ok: true });
    expect(await status(resolved, other)).toMatchObject({ greeting: { state: "none" } });

    // Greeted now, the held list still names the greeting that resolved send confirmed, though replaced.
    const now = randomUUID();
    expect((await dispatch(resolved, { attemptId: now, userId: other, instanceId: I2 })).ok).toBe(true);
    expect((await sent(resolved, now, nextMessage(), other, I2)).ok).toBe(true);
    expect((await greetings(resolved)).map((row) => [row.kept, row.source])).toEqual([["current", "preview-send"], ["superseded", "resolve"]]);
    const list = await listClientSendCustody(harness.db, { state: "resolved", pages: [pageId], limit: 50, offset: 0 });
    expect(list.items.find((item) => item.attemptId === resolvedAttempt)?.greeting)
      .toMatchObject({ source: "resolve", firstPartIsThisAttempt: true });
  });

  it("counts both greetings for the persona's openers", async () => {
    const persona = "subs-persona";
    const generation = async (ref: string) => query(
      `insert into ai_generation_content (generation_ref, feature, model, provider, page_id, conversation_ref,
         prompt_blocks, completion, params)
       values ($1, 'hi-greeting', 'anthropic:test', 'anthropic', $2, null, '[]'::jsonb, 'hey', $3::jsonb)`,
      [ref, pageId, JSON.stringify({ contextManifest: { greetingOpeners: { personaKey: persona, ids: [4101], fan: "bare", mode: "model" } } })],
    );
    const fanRef = nextFan();
    const firstGroup: ClientClaimGroup = { generationRef: `subs-gen-${fanRef}-1`, variant: 0, partCount: 1 };
    const secondGroup: ClientClaimGroup = { generationRef: `subs-gen-${fanRef}-2`, variant: 0, partCount: 1 };
    await generation(firstGroup.generationRef);
    await generation(secondGroup.generationRef);
    await cameBack(fanRef, async () => {
      const attemptId = randomUUID();
      await dispatch(fanRef, { attemptId, group: firstGroup });
      await sent(fanRef, attemptId, nextMessage());
    });
    const attemptId = randomUUID();
    expect((await dispatch(fanRef, { attemptId, group: secondGroup })).ok).toBe(true);
    expect((await sent(fanRef, attemptId, nextMessage())).ok).toBe(true);
    const outcomes = await listAiPersonaOpenerOutcomes(harness.db, { personaKey: persona, now: new Date() });
    expect(outcomes).toEqual([expect.objectContaining({ openerId: 4101, fan: "bare", sent: 2 })]);
  });
});

describe("a replaced greeting still binds its message", () => {
  it("the archive proof does not take a message that proved a replaced greeting", async () => {
    // A Fansly greeting held past its ticket, and the report of a send to the fan around its dispatch.
    const fanRef = "5323456789012345001";
    const attemptId = randomUUID();
    const dispatched = await applyClientClaimAction(harness.db, {
      action: "dispatch", pageId: fsPageId, fanRef, userId: me, attemptId, instanceId: I1, purpose: "greeting",
      group: { generationRef: "subs-archive", variant: 0, partCount: 1 }, partIndex: 0, textRevision: 1,
      leaseToken: null, flagRevision: 0,
    });
    expect(dispatched.ok).toBe(true);
    const messageId = "8323456789012345001";
    await query(
      `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, conversation_ref, user_id, source,
         priced, with_media, observed_at, recorded_at, composed_with)
       values ('fansly', $1, $2, $3, $4, $5, 'fansly-extension', false, false, now(), now(), 'hi')`,
      [fsPageId, messageId, fanRef, "6323456789012345001", me],
    );
    const bound = async () => (await readHeldSendArchiveEvidence(harness.db, attemptId))!.attributions
      .find((row) => row.platformMessageId === messageId)?.boundElsewhere;
    expect(await bound()).toBe(false);
    // The message proved a greeting of the fan that a later one replaced.
    await query(
      `insert into client_greetings (page_id, fan_ref, owner_user_id, confirmed_at, first_message_ref, first_attempt_id, source)
       values ($1, $2, $3, now(), null, null, 'resolve')`,
      [fsPageId, fanRef, other],
    );
    await query(
      `insert into client_greetings_superseded (page_id, fan_ref, owner_user_id, confirmed_at, first_message_ref, first_attempt_id, source)
       values ($1, $2, $3, now() - interval '1 day', $4, $5, 'preview-send')`,
      [fsPageId, fanRef, other, messageId, randomUUID()],
    );
    expect(await bound()).toBe(true);
  });
});

describe("Fansly is not split by subscriptions", () => {
  it("a greeted Fansly fan stays greeted, whatever events name them", async () => {
    const fanRef = "5323456789012345002";
    const attemptId = randomUUID();
    await applyClientClaimAction(harness.db, {
      action: "dispatch", pageId: fsPageId, fanRef, userId: me, attemptId, instanceId: I1, purpose: "greeting",
      group: MANUAL, partIndex: 0, textRevision: 1, leaseToken: null, flagRevision: 0,
    });
    expect((await sent(fanRef, attemptId, "8323456789012345002", me, I1, fsPageId)).ok).toBe(true);
    await age(fanRef, fsPageId);
    await subscribe(fanRef, 30, "returning_subscriber", fsPageId);
    expect(await readLatestFanSubscriptionEpoch(harness.db, { pageId: fsPageId, fanRef, now: new Date() })).toBeNull();
    expect(await status(fanRef, other, fsPageId)).toMatchObject({ greeting: { state: "confirmed" } });
    expect(await applyClientClaimAction(harness.db, {
      action: "dispatch", pageId: fsPageId, fanRef, userId: other, attemptId: randomUUID(), instanceId: I2,
      purpose: "greeting", group: MANUAL, partIndex: 0, textRevision: 1, leaseToken: null, flagRevision: 0,
    })).toMatchObject({ ok: false, code: "greeting_done" });
    expect((await query(
      "select subscription_event_ref from client_send_custody where page_id = $1 and fan_ref = $2", [fsPageId, fanRef],
    ))).toEqual([{ subscription_event_ref: null }]);
  });
});

describe("erasure", () => {
  it("takes a fan's replaced greetings with the fan's, and a page's with the page's", async () => {
    const greetTwice = async (fanRef: string) => {
      await cameBack(fanRef, async () => expect((await registerNative(fanRef, nextMessage())).ok).toBe(true));
      expect((await registerNative(fanRef, nextMessage(), other)).ok).toBe(true);
    };
    const fanA = nextFan();
    const fanB = nextFan();
    await greetTwice(fanA);
    await greetTwice(fanB);
    const app = {
      db: harness.db, pool: harness.pool, config: { lakeDir: "/nonexistent-greeting-subs-lake" },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    } as never;
    const count = async (fanRef: string) => (await query(`
      select (select count(*) from client_greetings where fan_ref = $1)::int as greetings,
             (select count(*) from client_greetings_superseded where fan_ref = $1)::int as superseded`, [fanRef]))[0];
    expect(await count(fanA)).toEqual({ greetings: 1, superseded: 1 });
    const scope = { scopeType: "fan", platform: "onlyfans", fanRef: fanA } as const;
    const plan = await planErasure(app, scope);
    for (const [target, rows] of [["client_greetings_superseded", 1], ["client_greetings", 1]] as const) {
      expect(plan.targets.find((entry) => entry.target === target)).toMatchObject({ rows, action: "delete" });
    }
    const targets = plan.targets.map((entry) => entry.target);
    expect(targets.indexOf("client_greetings_superseded")).toBeLessThan(targets.indexOf("client_greetings"));
    await executeErasure(app, scope, { initiatedBy: owner });
    expect(await count(fanA)).toEqual({ greetings: 0, superseded: 0 });
    expect(await count(fanB)).toEqual({ greetings: 1, superseded: 1 });
    await executeErasure(app, { scopeType: "page", pageLabel: "greeting-subs-of" }, { initiatedBy: owner });
    expect(await count(fanB)).toEqual({ greetings: 0, superseded: 0 });
  });
});
