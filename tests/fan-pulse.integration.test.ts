import { afterAll, beforeAll, expect, it } from "vitest";
import { fanPulseListSchema } from "@agency_hub_core/contracts";
import {
  contactEntries, contactRestriction, createFanslyPage, createModel, pulseFacts, pulseOperationAt, saveContact, savePulseDate,
} from "@agency_hub_core/db";
import { fanPulseListBuilder, fanPulsePreviewsBuilder, millsFromDollars } from "@agency_hub_core/shared";
import type { HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { peerWeekBounds } from "../apps/runtime/src/services/fan-pulse-calibration.ts";
import { importPulseReviews } from "../apps/runtime/src/services/fan-pulse-review-import.ts";
import { pulseHistory } from "../apps/runtime/src/services/fan-pulse.ts";
import { fromRows } from "../apps/runtime/src/workboard/rows-read.ts";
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
  const sender = Number((await pool.query("insert into users (username,role) values ('pulse-sender','owner') returning id")).rows[0].id);
  const reader = { authMethod: "session", authSessionId: 1, assignedPageIds: [],
    user: { id: sender, username: "pulse-sender", role: "owner", mustChangePassword: false, assignedPages: [] } } as unknown as HumanAuthPrincipal;
  const list = async () => fanPulseListSchema.parse(await fromRows(app, reader, fanPulseListBuilder, { pageLabel: record.label }));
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
  const scope = { id, model: "Pulse", account: "pulse", pageLabel: record.label, platform: record.platform };
  const history = await pulseHistory(app, scope, member);
  expect(history.messages.map((m) => m.kind)).toEqual(["fan", "us", "us", "fan", "fundraiser"]);
  await pool.query("update message_archive set price_mills=9990 where account_id=$1 and message_ref='47003'", [id]);
  expect((await pulseHistory(app, scope, member)).messages.filter((m) => m.priceMills)).toMatchObject([{ kind: "us", priceMills: 9990 }]);
  await pool.query("update message_archive set price_mills=null where account_id=$1 and message_ref='47003'", [id]);
  const latest = async () => (await fromRows(app, reader, fanPulsePreviewsBuilder, { pageLabel: record.label, members: [member] }))!.messages;
  expect(await latest()).toMatchObject([{ member, conversation: "37000", at: iso(10), kind: "fundraiser", text: history.messages.at(-1)!.text }]);

  // Two tabs may both see the chat without a date. A stale change must not replace
  // the other chatter's choice, including after a deliberate clear.
  const input = { conversation: record.conversation, revision: 0, schedule: { day: "2100-01-02", purpose: "topic" as const } };
  const setDay = (revision: number) => savePulseDate(db, id, member, sender, { ...input, revision });
  expect(await savePulseDate(db, id, member, sender, { ...input, conversation: "37001" })).toBeNull();
  expect(await Promise.all([setDay(0), setDay(0)])).toEqual(expect.arrayContaining([{ revision: 1 }, null]));
  expect((await list()).rows[0]).toMatchObject({ lane: "answer", teamDate: { revision: 1, schedule: input.schedule } });
  expect(await savePulseDate(db, id, member, sender, { ...input, revision: 1, schedule: null })).toEqual({ revision: 2 });
  expect(await setDay(1)).toBeNull();
  expect((await list()).rows[0]?.teamDate).toEqual({ revision: 2, schedule: null });

  // Neither concurrent tabs nor an edited message can silently replace a decision. A reminder is private
  // and a different slot from the shared date, even while the fan is waiting for a reply.
  const otherReader = Number((await pool.query("insert into users (username,role) values ('pulse-second','owner') returning id")).rows[0].id);
  const tail = (await list()).rows[0]!.tail!;
  const current = { conversation: record.conversation, tail, revision: 0 };
  const take = (user: number) => saveContact(db, scope, member, user, false, { asOf: new Date() }, { ...current, slot: "holder", to: user });
  expect(await Promise.all([take(sender), take(otherReader)])).toEqual(expect.arrayContaining([{ revision: 1 }, null]));
  const source = (await pulseHistory(app, scope, member, { contact: true, focus: "47001" })).messages.find((m) => m.ref === "47001")!.source!;
  expect(source.ref).toBe("47001");
  const put = (user: number, entry: Parameters<typeof saveContact>[6]) => saveContact(db, scope, member, user, false, { asOf: new Date() }, entry);
  const remind = { ...current, slot: "remind" as const, day: "2100-01-03" };
  expect(await Promise.all([put(sender, remind), put(otherReader, remind)])).toEqual([{ revision: 1 }, { revision: 1 }]);
  const note = { ...current, slot: "topic" as const, source, memo: "A question" };
  expect(await put(sender, { ...note, source: { ...source, stamp: "0".repeat(32) } })).toBeNull();
  expect(await put(sender, note)).toEqual({ revision: 1 });
  const entries = () => contactEntries(db, id, [record], { asOf: new Date() });
  expect((await entries()).find((e) => e.slot === "topic")).toMatchObject({ line: { ref: "47001" }, memo: note.memo });
  expect(await put(sender, { ...note, slot: "boundary", condition: "stop" })).toEqual({ revision: 1 });
  expect(await put(otherReader, { ...current, slot: "boundary", revision: 1 })).toBeNull();
  expect(await contactRestriction(db, id, member, new Date())).toBe("stop");
  expect(await put(sender, { ...current, slot: "boundary", revision: 1 })).toEqual({ revision: 2 });
  expect(await contactRestriction(db, id, member, new Date())).toBeNull();
  await pool.query("update message_archive set text_plain='New words' where account_id=$1 and message_ref='47001'", [id]);
  const changed = (await entries()).find((e) => e.slot === "topic");
  expect(changed?.missing).toBe(true);
  expect(changed?.memo).toBeUndefined();
  expect(await put(sender, { ...remind, revision: 1 })).toBeNull();
  await pool.query("update message_archive set text_plain='Are you around?' where account_id=$1 and message_ref='47001'", [id]);

  // The queue and the extension journal the same send independently. A greeting
  // before the intact campaign caption is safe to reconcile only for one candidate.
  const queue = (await pool.query(`insert into fan_queues (page_id,name,scenario,requested_by_user_id,created_by_user_id)
    values ($1,'Test goal','{}',$2,$2) returning id`, [id, sender])).rows[0].id;
  const draft = "My list! https://fansly.com/post/8000?ref=abc";
  await pool.query(`insert into fan_queue_items (page_id,queue_id,fan_id,fan_ref,rank,state,done_at,done_by_user_id,text,observation_id)
    values ($1,$2,$3,'27100',1,'sent',to_timestamp($4),$5,$6,4)`, [id, queue, member, now - 9, sender, draft]);
  const attribute = (ref: string) => pool.query(`insert into client_send_attributions
    (platform,page_id,platform_message_id,fan_ref,conversation_ref,user_id,source,priced,with_media,observed_at,observation_id)
    values ('fansly',$1,$2,'27100','37000',$3,'fansly-extension',false,false,to_timestamp($4),8)`, [id, ref, sender, now - 10]);
  const caption = (prefix: string) => pool.query(`update message_archive set text_plain=$2
    where account_id=$1 and message_ref='47004'`, [id, prefix + draft]);
  await attribute("47004");
  for (const prefix of ["Heyy Alex, ", "hey ", "Hello Jo! "]) {
    await caption(prefix);
    expect((await list()).rows[0]).toMatchObject({ dispatch: "post", dispatchedAt: iso(10),
      fundraiser: { similarTask: false }, lane: "answer", lastOut: iso(60) });
  }
  await caption("Hey Alex, can I ask a question? ");
  expect((await list()).rows[0]).toMatchObject({ dispatch: "record", fundraiser: { similarTask: true }, lane: "check" });
  await caption("hey Alex, ");
  await attribute("47003");
  expect((await list()).rows[0]).toMatchObject({ dispatch: "record", dispatchedAt: null, lane: "check" });
  // A deleted last line can expose neither its caption nor an earlier line as the latest one.
  await pool.query("update message_archive set deleted_at=now() where account_id=$1 and message_ref='47004'", [id]);
  expect(await latest()).toMatchObject([{ member, kind: "deleted", sender: null, text: "", media: 0 }]);
  await expect(pulseHistory(app, scope, member, { contact: true, focus: "47004", showDeleted: true })).rejects.toThrow("No current message here");
  expect((await pulseHistory(app, scope, member, { showDeleted: true })).messages.at(-1))
    .toMatchObject({ kind: "deleted", originalKind: "fundraiser", text: "hey Alex, " + draft });

  // A thousand larger spenders must not push this chat out of the list, page totals, history or shared dates.
  await pool.query(`with ahead as (
    insert into fans (platform,platform_user_id) select 'fansly',(980000 + n)::text from generate_series(1,1000) n returning id
  ) insert into fan_spend_lifetime (platform_account_id,fan_id,gross_amount_mills,creator_net_amount_mills,last_transaction_at)
    select s.platform_account_id,a.id,s.gross_amount_mills+1,s.creator_net_amount_mills,now()
    from ahead a cross join fan_spend_lifetime s where s.platform_account_id=$1 and s.fan_id=$2`, [id, member]);
  const expanded = await list();
  expect(expanded).toMatchObject({ total: 1001, loaded: 1001 });
  expect(expanded.rows.at(-1)).toMatchObject({ member, rank: 1001 });
  expect((await pulseHistory(app, scope, member)).messages.at(-1)).toMatchObject({ kind: "deleted", sender: null, text: "", media: 0, priceMills: null });
  expect(await setDay(2)).toEqual({ revision: 3 });
}, INTEGRATION_TEST_TIMEOUT_MS);

it("shows the socket's messages in the open chat, over an archive walked by its own ids", async (ctx) => {
  if (!fixture) return ctx.skip();
  const app = createTestAppContext(fixture);
  const { db, pool } = fixture;
  const model = await createModel(db, { slug: "open", name: "Open" });
  const id = (await createFanslyPage(db, { modelId: model!.id, label: "open-1" }))!.id;
  const scope = { id, model: "Open", account: "open", pageLabel: "open-1", platform: "fansly" as const };
  const start = Math.floor(Date.now() / 1000) - 100_000;
  const chat = async (ref: string, lines: number) => {
    const member = Number((await pool.query("insert into fans (platform,platform_user_id,username) values ('fansly',$1,$1) returning id", [ref])).rows[0].id);
    await pool.query(`insert into fan_spend_lifetime (platform_account_id,fan_id,gross_amount_mills,creator_net_amount_mills,last_transaction_at)
      values ($1,$2,1000,1000,now())`, [id, member]);
    await pool.query(`insert into page_dm_threads (platform_account_id,fan_id,platform_conversation_id,partner_platform_user_id,is_visible)
      values ($1,$2,$3,$3,true)`, [id, member, ref]);
    // A line a minute: the first of them is number 1.
    await pool.query(`insert into message_archive (account_id,platform,conversation_ref,message_ref,sender_role,is_sent_by_me,occurred_at,text_plain)
      select $1,'fansly',$2,(4800000+n)::text,'fan',false,to_timestamp($3::bigint+n*60),'line '||n from generate_series(1,$4::int) n`, [id, ref, start, lines]);
    return member;
  };
  const live = (ref: string, message: number, seconds: number, content: string, deleted = false) => pool.query(`insert into dm_live_messages
    (page_id,platform_message_id,platform_conversation_id,sender_platform_user_id,is_sent_by_page,created_at,content,message_type,source_received_at,decoder_version,deleted_at)
    values ($1,$2,$3,$3,false,to_timestamp($4::bigint)+interval '300 milliseconds',$5,1,now(),1,case when $6 then now() end)`, [id, String(message), ref, start + seconds, content, deleted]);
  const said = ({ messages }: Awaited<ReturnType<typeof pulseHistory>>) => messages.map(({ kind, text }) => (kind === "deleted" ? kind : text));

  const member = await chat("27300", 80);
  await live("27300", 4_900_001, 81 * 60, "just now");
  await live("27300", 4_800_080, 80 * 60, "line 80");
  // Behind the seventieth archived line, and a deletion the archive has yet to hear of on either page.
  await live("27300", 4_900_002, 5 * 60 + 30, "never archived");
  await live("27300", 4_800_078, 78 * 60, "line 78", true);
  await live("27300", 4_800_003, 3 * 60, "line 3", true);
  const first = await pulseHistory(app, scope, member);
  expect(said(first)).toEqual([...Array.from({ length: 70 }, (_, i) => (i === 67 ? "deleted" : `line ${11 + i}`)), "just now"]);
  // The cursor is the archive's id of the oldest line shown, and the line of the socket goes by its own.
  const { rows: [oldest] } = await pool.query("select id from message_archive where account_id=$1 and message_ref='4800011'", [id]);
  expect(first).toMatchObject({ before: String(oldest.id), messages: expect.arrayContaining([expect.objectContaining({ id: "4900001", kind: "fan" })]) });
  const second = await pulseHistory(app, scope, member, { before: first.before! });
  expect(said(second)).toEqual(["line 1", "line 2", "deleted", "line 4", "line 5", "never archived", "line 6", "line 7", "line 8", "line 9", "line 10"]);
  expect(second.before).toBeNull();
  const older = await pulseHistory(app, scope, member, { before: first.before!, showDeleted: true });
  expect(older.messages.filter((m) => m.kind === "deleted")).toMatchObject([{ originalKind: "fan", text: "line 3" }]);

  // A chat the archive has nothing of yet.
  const fresh = await chat("27301", 0);
  await live("27301", 4_900_010, 60, "hello");
  await live("27301", 4_900_011, 60, "are you there?");
  await live("27301", 4_900_012, 65, "sent too soon", true);
  const only = await pulseHistory(app, scope, fresh);
  expect([said(only), only.before]).toEqual([["hello", "are you there?"], null]);
  expect((await pulseHistory(app, scope, fresh, { showDeleted: true })).messages.at(-1))
    .toMatchObject({ kind: "deleted", originalKind: "fan", text: "sent too soon" });
}, INTEGRATION_TEST_TIMEOUT_MS);

it("marks the weeks a fan was active on the model's other page, each from its Sunday to the next one", async (ctx) => {
  if (!fixture) return ctx.skip();
  const { db, pool } = fixture;
  const model = await createModel(db, { slug: "weeks", name: "Weeks" });
  const here = (await createFanslyPage(db, { modelId: model!.id, label: "weeks-1" }))!.id;
  const other = (await createFanslyPage(db, { modelId: model!.id, label: "weeks-2" }))!.id;
  const bounds = peerWeekBounds(Date.now());
  // Each bound a millisecond before, at it: the week it closes, the week it opens (outside the five: none).
  const moments = bounds.flatMap((bound, i) => [
    { at: bound - 1, mask: i === 0 ? 0 : 1 << (5 - i) },
    { at: bound, mask: i === 5 ? 0 : 1 << (4 - i) },
  ]);
  const expected = new Map<number, number>();
  for (const [i, { at, mask }] of moments.entries()) {
    const ref = `2720${String(i).padStart(2, "0")}`;
    const fan = Number((await pool.query("insert into fans (platform,platform_user_id,username) values ('fansly',$1,$1) returning id", [ref])).rows[0].id);
    await pool.query(`insert into fan_spend_lifetime (platform_account_id,fan_id,gross_amount_mills,creator_net_amount_mills,last_transaction_at)
      values ($1,$2,1000,1000,now())`, [here, fan]);
    await pool.query("insert into page_dm_threads (platform_account_id,fan_id,platform_conversation_id) values ($1,$2,$3)", [other, fan, ref]);
    await pool.query(`insert into message_archive (account_id,platform,conversation_ref,message_ref,sender_role,is_sent_by_me,occurred_at,text_plain)
      values ($1,'fansly',$2,$3,'fan',false,$4,'hey')`, [other, ref, `48${ref}`, new Date(at)]);
    expected.set(fan, mask);
  }
  const now = Date.now();
  const facts = await pulseFacts(db, here, { asOf: new Date(now) }, { weeks: bounds, members: [...expected.keys()], bursts: [] });
  const nobody = { logins: new Set<number>(), elsewhere: false, otherContact: null };
  expect(new Map(facts.map((fan) => [fan.member, pulseOperationAt(fan, now, nobody).peerMask]))).toEqual(expected);
}, INTEGRATION_TEST_TIMEOUT_MS);
