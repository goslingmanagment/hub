import { afterAll, beforeAll, expect, it } from "vitest";
import { fanPulseListSchema } from "@agency_hub_core/contracts";
import { createFanslyPage, createModel, pulseOperations, savePulseDate } from "@agency_hub_core/db";
import { millsFromDollars } from "@agency_hub_core/shared";
import { peerWeekBounds } from "../apps/runtime/src/services/fan-pulse-calibration.ts";
import { importPulseReviews } from "../apps/runtime/src/services/fan-pulse-review-import.ts";
import { pulseHistory, pulseList, pulsePreviews, readFanPulseCounts, readFanPulsePaged } from "../apps/runtime/src/services/fan-pulse.ts";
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
  const scope = { id, model: "Pulse", account: "pulse", pageLabel: record.label, platform: record.platform };
  const history = await pulseHistory(app, scope, member);
  expect(history.messages.map((m) => m.kind)).toEqual(["fan", "us", "us", "fan", "fundraiser"]);
  const latest = async () => (await pulsePreviews(app, scope, [member])).messages;
  expect(await latest()).toMatchObject([{ member, conversation: "37000", at: iso(10), kind: "fundraiser", text: history.messages.at(-1)!.text }]);

  const sender = (await pool.query("insert into users (username,role) values ('pulse-sender','chatter') returning id")).rows[0].id;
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
  const masks = async (related: number[]) => {
    const ops = await pulseOperations(db, here, { user: 1, related, weeks: bounds, members: [...expected.keys()] }, { asOf: new Date() });
    expect(ops.every((row) => row.platform === "fansly")).toBe(true);
    return new Map(ops.map((row) => [row.member, row.peerMask]));
  };
  expect(await masks([here, other])).toEqual(expected);
  // A page the viewer may not see says nothing.
  expect([...(await masks([here])).values()]).toEqual(moments.map(() => 0));
}, INTEGRATION_TEST_TIMEOUT_MS);

it("gives a page in parts and counts as its list has it, an old task on the rows shown, and says nothing of a page the viewer lacks", async (ctx) => {
  if (!fixture) return ctx.skip();
  const app = createTestAppContext(fixture);
  const { db, pool } = fixture;
  const model = await createModel(db, { slug: "parts", name: "Parts" });
  const here = (await createFanslyPage(db, { modelId: model!.id, label: "parts-1" }))!.id;
  const other = (await createFanslyPage(db, { modelId: model!.id, label: "parts-2" }))!.id;
  const page = { id: here, model: "Parts", account: "parts", pageLabel: "parts-1", platform: "fansly" as const };
  const [mine, theirs] = (await pool.query("insert into users (username,role) values ('parts-one','chatter'),('parts-two','chatter') returning id::int")).rows.map((row) => row.id as number);
  const queue = (await pool.query(`insert into fan_queues (page_id,name,scenario,requested_by_user_id,created_by_user_id)
    values ($1,'Old goal','{}',$2,$2) returning id`, [here, mine])).rows[0].id;
  for (let i = 0; i < 7; i++) {
    const ref = `2730${i}`;
    const fan = Number((await pool.query("insert into fans (platform,platform_user_id,username) values ('fansly',$1,$1) returning id", [ref])).rows[0].id);
    await pool.query("insert into page_fans (fan_id,platform_account_id,account_probe_at,account_probe_resolved) values ($1,$2,now(),true)", [fan, here]);
    await pool.query(`insert into fan_spend_lifetime (platform_account_id,fan_id,gross_amount_mills,creator_net_amount_mills,last_transaction_at)
      values ($1,$2,$3,$3,now())`, [here, fan, millsFromDollars(300 + 100 * (i % 3))]);
    await pool.query(`insert into page_dm_threads (platform_account_id,fan_id,platform_conversation_id,partner_platform_user_id,last_message_at,is_visible,history_state)
      values ($1,$2,$3,$4,now()-interval '3 days',true,'complete'),($5,$2,$6,$4,now()-interval '5 minutes',true,'complete')`, [here, fan, `37${ref}`, ref, other, `38${ref}`]);
    await pool.query(`insert into message_archive (account_id,platform,conversation_ref,message_ref,sender_role,is_sent_by_me,occurred_at,text_plain)
      values ($1,'fansly',$2,$3,'fan',false,now()-interval '4 days','hello there'),($1,'fansly',$2,$4,'model',true,now()-interval '3 days',$8),
        ($5,'fansly',$6,$7,'model',true,now()-interval '5 minutes',$9)`, [here, `37${ref}`, `47${ref}`, `48${ref}`, other, `38${ref}`, `49${ref}`, `How was your day, fan ${i}?`, `on the other page ${i}`]);
    await pool.query(`insert into client_send_attributions (platform,page_id,platform_message_id,fan_ref,conversation_ref,user_id,source,priced,with_media,observed_at,observation_id)
      values ('fansly',$1,$2,$3,$4,$5,'fansly-extension',false,false,now()-interval '3 days',8),('fansly',$6,$7,$3,$8,$9,'fansly-extension',false,false,now()-interval '5 minutes',9)`,
    [here, `48${ref}`, ref, `37${ref}`, mine, other, `49${ref}`, `38${ref}`, theirs]);
    // A task done years before anything a queue weighs.
    await pool.query(`insert into fan_queue_items (page_id,queue_id,fan_id,fan_ref,rank,state,done_at,done_by_user_id,text,observation_id)
      values ($1,$2,$3,$4,$5,'sent','2024-02-01T10:00:00Z',$6,'An old line',4)`, [here, queue, fan, ref, i + 1, mine]);
  }
  const viewers = [{ user: mine!, related: [here, other] }, { user: theirs!, related: [here] }];
  const kept = new Map<string, unknown>();
  const one = async <T>(key: string, load: () => Promise<T>) => {
    if (!kept.has(key)) kept.set(key, await load());
    return kept.get(key) as T;
  };
  const told = [];
  for (const viewer of viewers) {
    const whole = await pulseList(app, page, viewer.user, viewer.related);
    // Two readings, two moments: what the row decides, not the times it counts from now.
    const decided = (rows: typeof whole.rows) => rows.map(({ member, lane, reason, lastByMe, lastTaskAt }) => ({ member, lane, reason, lastByMe, lastTaskAt }));
    const remembered = await pulseList(app, page, viewer.user, viewer.related, { keep: { core: one, recurring: one } });
    expect(decided(remembered.rows)).toEqual(decided(whole.rows));
    expect(whole.rows).toHaveLength(7);
    const rows = [];
    let cursor: string | null | undefined;
    do {
      const part = await readFanPulsePaged(app, page, viewer, { limit: 3, ...(cursor ? { cursor } : {}) });
      rows.push(...part.rows);
      cursor = part.next;
    } while (cursor);
    expect(rows.map((row) => row.member).sort((a, b) => a - b)).toEqual(whole.rows.map((row) => row.member).sort((a, b) => a - b));
    expect(rows.every((row) => row.lastTaskAt === "2024-02-01T10:00:00.000Z")).toBe(true);
    const { pages: [counts] } = await readFanPulseCounts(app, { ...viewer, pages: [page] });
    expect(counts).toMatchObject({ fans: 7, counts: { all: 7, written: viewer.user === mine ? 7 : 0 } });
    told.push(whole);
  }
  // The colleague on the other page is talking to every fan now: the one who works both pages is told, the other is not.
  const reasons = told.map((list) => [...new Set(list.rows.map((row) => row.reason))]);
  const previews = await pulsePreviews(app, page, told[0]!.rows.map((row) => row.member));
  expect(previews.messages).toHaveLength(7);
  for (const row of told[0]!.rows) {
    expect(previews.messages.find((m) => m.member === row.member)).toMatchObject({
      conversation: row.conversation, kind: "us", at: row.lastOut, text: "How was your day, fan " + row.ref.slice(-1) + "?",
    });
  }
  expect(reasons[0]).toEqual(["elsewhere"]);
  expect(reasons[1]).not.toContain("elsewhere");
  expect(told[1]!.rows.every((r) => !r.shift && !r.reconnect && !r.otherContact && !("teamSentAt" in r))).toBe(true);
  await expect(readFanPulsePaged(app, page, viewers[1]!, { limit: 3, cursor: (await readFanPulsePaged(app, page, viewers[0]!, { limit: 3 })).next! }))
    .rejects.toMatchObject({ reason: "cursor_invalid" });
}, INTEGRATION_TEST_TIMEOUT_MS);
