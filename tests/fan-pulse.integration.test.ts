import { afterAll, beforeAll, expect, it } from "vitest";
import { fanPulseListSchema } from "@agency_hub_core/contracts";
import { createFanslyPage, createModel } from "@agency_hub_core/db";
import { millsFromDollars } from "@agency_hub_core/shared";
import { importPulseReviews } from "../apps/runtime/src/services/fan-pulse-review.ts";
import { pulseHistory, pulseList } from "../apps/runtime/src/services/fan-pulse.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";

let fixture: StartedTestDatabase | null = null;
beforeAll(async () => { fixture = await startIntegrationTestDatabase(); }, INTEGRATION_TEST_TIMEOUT_MS);
afterAll(async () => { await fixture?.stop(); });

it("binds a historic assessment to its exact thread and keeps the original cohort after a later review", async (ctx) => {
  if (!fixture) return ctx.skip();
  const app = createTestAppContext(fixture);
  const { db, pool } = fixture;
  const model = await createModel(db, { slug: "pulse", name: "Pulse" });
  const page = await createFanslyPage(db, { modelId: model!.id, label: "pulse-1" });
  const id = page!.id;
  const member = Number((await pool.query(
    "insert into fans (platform,platform_user_id,username,first_seen_at) values ('fansly','27100','pulse',now()) returning id",
  )).rows[0].id);
  await pool.query(`insert into page_fans (fan_id,platform_account_id,account_probe_at,account_probe_resolved)
    values ($1,$2,now(),true)`, [member, id]);
  await pool.query(`insert into fan_spend_lifetime (platform_account_id,fan_id,gross_amount_mills,creator_net_amount_mills,last_transaction_at)
    values ($1,$2,$3,$3,now())`, [id, member, millsFromDollars(650)]);
  const now = Math.floor(Date.now() / 1000);
  const incoming = now - 9000;
  await pool.query(`insert into page_dm_threads (platform_account_id,fan_id,platform_conversation_id,partner_platform_user_id,
      last_message_at,is_visible,history_state) values ($1,$2,'37000','27100',to_timestamp($3),true,'complete')`, [id, member, now - 30]);
  await pool.query(`insert into message_archive (account_id,platform,conversation_ref,message_ref,sender_role,is_sent_by_me,occurred_at,text_plain)
    values ($1,'fansly','37000','47000','fan',false,to_timestamp($2),'hello'),
      ($1,'fansly','37000','47001','fan',false,to_timestamp($3),'Are you around?')`, [id, incoming, now - 30]);
  const checkpoint = { at: now - 4000, prior: "skip", outcome: "care" };
  const assessment = { at: now - 3600, incoming, outgoing: 0, caution: null, guarded: false, scope: "normal",
    disposition: "back", kind: "topic", intent: "conversation", ack: null, checkpoint };
  const record = { page: id, label: "pulse-1", platform: "fansly" as const, member, conversation: "37000", assessment };
  const list = async () => fanPulseListSchema.parse(await pulseList(app,
    { id, model: "Pulse", account: "pulse", pageLabel: record.label, platform: record.platform }, 1, [id]));
  await expect(importPulseReviews(db, [{ ...record, conversation: "37001" }], true)).rejects.toThrow("Matched 0/1");
  await expect(importPulseReviews(db, [{ ...record, assessment: { ...assessment, incoming: incoming - 1 } }], true))
    .rejects.toThrow("Matched 0/1");
  expect(await importPulseReviews(db, [record], false)).toMatchObject({ verified: 1, inserted: 0 });
  expect((await list()).rows[0]?.review).toBeNull();
  expect(await importPulseReviews(db, [record], true)).toMatchObject({ inserted: 1 });
  expect(await importPulseReviews(db, [record], true)).toMatchObject({ present: 1, inserted: 0 });
  await expect(importPulseReviews(db, [{ ...record, assessment: { ...assessment, guarded: true } }], true)).rejects.toThrow("1 conflicts");
  await importPulseReviews(db, [{ ...record, assessment: { ...assessment, at: now - 100, checkpoint: null, disposition: "hold" } }], true);
  expect((await list()).rows).toMatchObject([{ member, lane: "answer", verifiedTopic: false,
    review: { changed: true, disposition: "hold", checkpoint: { first: "fan", outcome: "care" } } }]);

  // Only an outgoing link to this page's actual goal can be removed from the personal thread.
  await pool.query(`insert into creator_posts (account_id,platform,platform_post_id,published_at,first_observed_at,
      last_observed_at,content_hash,source_event_id,source_observation_id,source_account_seq,tip_goal_linked,tip_goal_ref)
    values ($1,'fansly','8000',now(),now(),now(),repeat('a',64),1,1,1,true,'8123')`, [id]);
  await pool.query(`insert into message_archive (account_id,platform,conversation_ref,message_ref,sender_role,is_sent_by_me,occurred_at,text_plain)
    values ($1,'fansly','37000','47002','model',true,to_timestamp($2),'https://onlyfans.com/8000'),
           ($1,'fansly','37000','47003','model',true,to_timestamp($3),'https://fansly.com/post/80001'),
           ($1,'fansly','37000','47004','model',true,to_timestamp($4),'My list! https://fansly.com/post/8000?ref=abc')`,
  [id, now - 80, now - 60, now - 10]);
  const iso = (offset: number) => new Date((now - offset) * 1000).toISOString();
  expect((await list()).rows[0]).toMatchObject({ lane: "answer", lastOut: iso(60), lastIn: iso(30), attempts: 0,
    fundraiser: { at: iso(10), afterDialogue: true, similarTask: false }, metrics: { pendingSince: iso(30) } });
  const history = await pulseHistory(app, { id, model: "Pulse", account: "pulse", pageLabel: record.label, platform: record.platform }, member);
  expect(history.messages.map((m) => m.kind)).toEqual(["fan", "us", "us", "fan", "fundraiser"]);
}, INTEGRATION_TEST_TIMEOUT_MS);
