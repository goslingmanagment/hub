import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createFanslyPage, createModel, createOnlyFansPage, listSaleFacts, upsertTransaction } from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount } from "../apps/runtime/src/services/auth.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// What a purchase of content bought (`listSaleFacts` with `withPurchaseTarget`, purchase-target.ts): a chat's PPV, a
// wall post, or Hub cannot tell. A Fansly purchase names only the content, so a wall purchase at a PPV's price used to
// pass for that PPV; Gengar's card reads this fact instead.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let anya = 0;
let page = 0;
let fanId = 0;

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const HASH = "c".repeat(64);
const FAN_REF = "7600000001";
const CONV = "8600000001";
const t0 = new Date(Math.floor((Date.now() - 3 * DAY) / MIN) * MIN);
const at = (minutes: number) => new Date(t0.getTime() + minutes * MIN);

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);

async function post(input: { pageId?: number; platform?: string; ref: string; minutes: number; attachments: unknown[] | null }) {
  await q(`insert into creator_posts (account_id, platform, platform_post_id, text_plain, published_at, first_observed_at, last_observed_at,
             content_hash, attachment_count, attachment_refs, source_event_id, source_observation_id, source_account_seq)
           values ($1, $2, $3, 'a post', $4, $4, $4, $5, $6, $7::jsonb, 1, 1, 1)`,
    [input.pageId ?? page, input.platform ?? "fansly", input.ref, at(input.minutes), HASH, input.attachments?.length ?? 0,
      input.attachments === null ? null : JSON.stringify(input.attachments)]);
}

async function placement(input: { ref: string; offer?: string; bundle?: string; type: number; carrier: string | null; minutes: number }) {
  await q(`insert into media_offer_locations (page_id, platform, location_ref, media_offer_ref, media_offer_type, bundle_ref, correlation_ref,
             created_at_platform, content_hash, first_observed_at, last_observed_at, source_event_id, source_observation_id, source_account_seq)
           values ($1, 'fansly', $2, $3, $4, $5, $6, $7, $8, $7, $7, 1, 1, 1)`,
    [page, input.ref, input.offer ?? null, input.type, input.bundle ?? null, input.carrier, at(input.minutes), HASH]);
}

/** A PPV in the fan's chat carrying the media, sent by Аня. */
async function chatOffer(input: { messageRef: string; offer: string; minutes: number }) {
  await q(`insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain,
             media_metadata, price_mills, message_type)
           values ($1, 'fansly', $2, $3, 'model', true, $4, 'just for you', '[]'::jsonb, 32000, 1)`, [page, CONV, input.messageRef, at(input.minutes)]);
  await q(`insert into message_media_offers (page_id, platform, message_ref, offer_ordinal, media_offer_ref, conversation_ref, fan_platform_user_id,
             message_created_at, offer_type, mime_type, duration_ms, price_mills, purchase_state, first_observed_at, last_observed_at,
             content_hash, source_event_id, source_observation_id, source_account_seq)
           values ($1, 'fansly', $2, 0, $3, $4, $5, $6, 1, 'video/mp4', 1000, 32000, 'purchased', now(), now(), $7, 1, 1, 1)`,
    [page, input.messageRef, input.offer, CONV, FAN_REF, at(input.minutes), HASH]);
  await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at)
           values ('fansly', $1, $2, $3, $4, 'fansly-extension', true, true, $5)`, [page, input.messageRef, FAN_REF, anya, at(input.minutes)]);
}

async function sale(input: {
  ref: string; minutes: number; rawType: string; kind?: "message_purchase" | "post_purchase" | "tip"; correlationId?: string | null;
  pageId?: number; fan?: number; source?: "fansly:rest" | "ofapi:webhook";
}): Promise<number> {
  await upsertTransaction(app.db, {
    platformAccountId: input.pageId ?? page, source: input.source ?? "fansly:rest", fanId: input.fan ?? fanId, transactionId: input.ref,
    rawType: input.rawType, canonicalType: input.kind ?? "message_purchase", transactionState: "posted", rawStatus: "ok",
    grossAmountMills: 32_000n, sourceDestinationAmountMills: 32_000n, creatorNetAmountMills: 25_600n, occurredAt: at(input.minutes),
    correlationId: input.correlationId ?? null,
  });
  return Number((await q("select id from transactions where transaction_id = $1", [input.ref])).rows[0].id);
}

async function targets(ids: number[]) {
  const facts = await listSaleFacts(app.db, { transactionIds: ids, withPurchaseTarget: true });
  return ids.map((id) => facts.find((fact) => fact.transactionId === id)?.purchaseTarget);
}

describe("what a purchase of content bought", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "anya", role: "chatter" }, { source: "cli" });
    anya = await fixtureUserId(app, "anya");
    const model = await createModel(app.db, { slug: "mia", name: "Mia" });
    page = (await createFanslyPage(app.db, { modelId: model!.id, label: "mia-1" }))!.id;
    fanId = Number((await q("insert into fans (platform, platform_user_id, username) values ('fansly', $1, 'buyer') returning id", [FAN_REF])).rows[0].id);
    await q("insert into page_dm_threads (platform_account_id, fan_id, platform_conversation_id, partner_platform_user_id) values ($1, $2, $3, $4)",
      [page, fanId, CONV, FAN_REF]);
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("finds a wall post carrying the bought media or set, of its own kind, posted by the time of the purchase", async (context) => {
    if (!testDb) return context.skip();
    await post({ ref: "p-single", minutes: -60, attachments: [{ pos: 0, contentId: "m-single", contentType: 1 }] });
    await post({ ref: "p-set", minutes: -50, attachments: [{ pos: 0, contentId: "b-set", contentType: 2 }] });
    // The same id as a set on a post: a single media purchase is not that post's.
    await post({ ref: "p-kind", minutes: -40, attachments: [{ pos: 0, contentId: "m-kind", contentType: 2 }] });
    // Posted an hour after the purchase: it takes nothing back.
    await post({ ref: "p-later", minutes: 60, attachments: [{ pos: 0, contentId: "m-later", contentType: 1 }] });
    const ids = [
      await sale({ ref: "w-single", minutes: 0, rawType: "2110", correlationId: "m-single" }),
      await sale({ ref: "w-set", minutes: 0, rawType: "2116", correlationId: "b-set" }),
      await sale({ ref: "w-legacy", minutes: 0, rawType: "2010", correlationId: "m-single" }),
      await sale({ ref: "w-kind", minutes: 0, rawType: "2110", correlationId: "m-kind" }),
      await sale({ ref: "w-later", minutes: 0, rawType: "2110", correlationId: "m-later" }),
    ];
    expect(await targets(ids)).toEqual([
      { kind: "wall_post", postRef: "p-single", publishedAt: at(-60), source: "creator_posts" },
      { kind: "wall_post", postRef: "p-set", publishedAt: at(-50), source: "creator_posts" },
      { kind: "wall_post", postRef: "p-single", publishedAt: at(-60), source: "creator_posts" },
      { kind: "unknown", reason: "offer_not_captured" },
      { kind: "unknown", reason: "offer_not_captured" },
    ]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("falls back to the offer's wall placement by its media id, and by its set id for a set purchase", async (context) => {
    if (!testDb) return context.skip();
    // A post Hub knows, whose attachments it does not: the placement on it proves the wall.
    await post({ ref: "p-known", minutes: -90, attachments: null });
    await placement({ ref: "loc-1", offer: "m-loc", type: 2001, carrier: "p-unknown", minutes: -80 });
    await placement({ ref: "loc-2", offer: "m-nopost", type: 2003, carrier: null, minutes: -80 });
    await placement({ ref: "loc-3", offer: "m-other", bundle: "b-loc", type: 2003, carrier: "p-set-unknown", minutes: -70 });
    await placement({ ref: "loc-4", offer: "m-carrier", type: 1, carrier: "p-known", minutes: -60 });
    // A chat placement (not a wall type, its carrier no post) is not the wall's.
    await placement({ ref: "loc-5", offer: "m-chat", type: 1, carrier: "9800000001", minutes: -60 });
    // A set's id as a media id: only a set purchase looks it up by the set.
    const ids = [
      await sale({ ref: "l-single", minutes: 0, rawType: "2110", correlationId: "m-loc" }),
      await sale({ ref: "l-nopost", minutes: 0, rawType: "2110", correlationId: "m-nopost" }),
      await sale({ ref: "l-set", minutes: 0, rawType: "2116", correlationId: "b-loc" }),
      await sale({ ref: "l-set-as-media", minutes: 0, rawType: "2110", correlationId: "b-loc" }),
      await sale({ ref: "l-carrier", minutes: 0, rawType: "2110", correlationId: "m-carrier" }),
      await sale({ ref: "l-chat", minutes: 0, rawType: "2110", correlationId: "m-chat" }),
      await sale({ ref: "l-before", minutes: -100, rawType: "2110", correlationId: "m-loc" }),
    ];
    expect(await targets(ids)).toEqual([
      { kind: "wall_post", postRef: "p-unknown", publishedAt: at(-80), source: "media_offer_locations" },
      { kind: "wall_post", postRef: null, publishedAt: at(-80), source: "media_offer_locations" },
      { kind: "wall_post", postRef: "p-set-unknown", publishedAt: at(-70), source: "media_offer_locations" },
      { kind: "unknown", reason: "offer_not_captured" },
      { kind: "wall_post", postRef: "p-known", publishedAt: at(-90), source: "media_offer_locations" },
      { kind: "unknown", reason: "offer_not_captured" },
      { kind: "unknown", reason: "offer_not_captured" },
    ]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("keeps a chat's PPV the chat's, and says when its media was on the wall by then too", async (context) => {
    if (!testDb) return context.skip();
    await chatOffer({ messageRef: "9700000001", offer: "m-dm", minutes: -30 });
    await chatOffer({ messageRef: "9700000002", offer: "m-dual", minutes: -30 });
    await post({ ref: "p-dual", minutes: -120, attachments: [{ pos: 0, contentId: "m-dual", contentType: 1 }] });
    await chatOffer({ messageRef: "9700000003", offer: "m-dual-nopost", minutes: -30 });
    await placement({ ref: "loc-dual", offer: "m-dual-nopost", type: 2001, carrier: null, minutes: -120 });
    const ids = [
      await sale({ ref: "d-only", minutes: 0, rawType: "2110", correlationId: "m-dm" }),
      await sale({ ref: "d-dual", minutes: 0, rawType: "2110", correlationId: "m-dual" }),
      await sale({ ref: "d-dual-nopost", minutes: 0, rawType: "2110", correlationId: "m-dual-nopost" }),
    ];
    const dm = { kind: "dm_offer", sentAt: at(-30), senderUserId: anya, senderUsername: "anya" };
    expect(await targets(ids)).toEqual([
      { ...dm, messageRef: "9700000001", alsoOnWall: false, wallPostRef: null },
      { ...dm, messageRef: "9700000002", alsoOnWall: true, wallPostRef: "p-dual" },
      { ...dm, messageRef: "9700000003", alsoOnWall: true, wallPostRef: null },
    ]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("says why it cannot tell, gives nothing for a sale of no content, and a post purchase is the wall's", async (context) => {
    if (!testDb) return context.skip();
    await post({ ref: "p-locked", minutes: -200, attachments: [] });
    const ids = [
      await sale({ ref: "u-none", minutes: 0, rawType: "2110", correlationId: null }),
      await sale({ ref: "u-lost", minutes: 0, rawType: "2110", correlationId: "m-nowhere" }),
      await sale({ ref: "n-tip", minutes: 0, rawType: "7101", kind: "tip" }),
      await sale({ ref: "pp-known", minutes: 0, rawType: "32101", kind: "post_purchase", correlationId: "p-locked" }),
      await sale({ ref: "pp-unknown", minutes: 0, rawType: "32101", kind: "post_purchase", correlationId: "p-never-seen" }),
    ];
    expect(await targets(ids)).toEqual([
      { kind: "unknown", reason: "no_correlation" },
      { kind: "unknown", reason: "offer_not_captured" },
      null,
      { kind: "wall_post", postRef: "p-locked", publishedAt: at(-200), source: "post_purchase" },
      { kind: "wall_post", postRef: null, publishedAt: null, source: "post_purchase" },
    ]);
    // Not asked: the sale rule's facts carry no target at all.
    const plain = await listSaleFacts(app.db, { transactionIds: ids });
    expect(plain.every((fact) => !("purchaseTarget" in fact))).toBe(true);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("on OnlyFans: the unlocked message is the chat's, never the wall's; a post purchase finds its post", async (context) => {
    if (!testDb) return context.skip();
    const model = await createModel(app.db, { slug: "mia-of", name: "Mia OF" });
    const ofPage = (await createOnlyFansPage(app.db, { modelId: model!.id, label: "mia-of" }))!.id;
    const ofFan = Number((await q("insert into fans (platform, platform_user_id, username) values ('onlyfans', '610001', 'buyer-of') returning id")).rows[0].id);
    const thread = Number((await q(
      `insert into page_dm_threads (platform_account_id, fan_id, platform_conversation_id, partner_platform_user_id, stored_message_count,
         message_coverage_status, last_message_at, oldest_stored_message_id, newest_stored_message_id)
       values ($1, $2, '610001', '610001', 1, 'complete', $3, '7110000001', '7110000001') returning id`, [ofPage, ofFan, at(0)])).rows[0].id);
    await q(`insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain, price_mills)
             values ($1, 'onlyfans', '610001', '7110000001', 'model', true, $2, 'ppv', 32000)`, [ofPage, at(-60)]);
    await q(`insert into page_dm_messages (conversation_id, platform_account_id, platform_message_id, sender_platform_user_id, sender_role, created_at,
               content, purchased_at)
             values ($1, $2, '7110000001', '1', 'model', $3, 'ppv', $4)`, [thread, ofPage, at(-60), at(0)]);
    await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at)
             values ('onlyfans', $1, '7110000001', '610001', $2, 'chatspace-extension', true, true, $3)`, [ofPage, anya, at(-60)]);
    // The same content id on a Fansly-like post of the page changes nothing: the wall look-up is Fansly's.
    await post({ pageId: ofPage, platform: "onlyfans", ref: "of-post", minutes: -300, attachments: [{ pos: 0, contentId: "of-media", contentType: 1 }] });
    const ids = [
      await sale({ ref: "of-unlock", pageId: ofPage, fan: ofFan, source: "ofapi:webhook", minutes: 0.3, rawType: "message", correlationId: "of-media" }),
      await sale({ ref: "of-post-buy", pageId: ofPage, fan: ofFan, source: "ofapi:webhook", minutes: 5, rawType: "post", kind: "post_purchase", correlationId: "of-post" }),
    ];
    expect(await targets(ids)).toEqual([
      { kind: "dm_offer", messageRef: "7110000001", sentAt: at(-60), senderUserId: anya, senderUsername: "anya", alsoOnWall: false, wallPostRef: null },
      { kind: "wall_post", postRef: "of-post", publishedAt: at(-300), source: "post_purchase" },
    ]);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
