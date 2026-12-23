import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createFanslyPage, createModel, createOnlyFansPage, listWbDayMarks } from "@agency_hub_core/db";
import { sha256Hex } from "@agency_hub_core/shared";
import { sql } from "../packages/db/node_modules/drizzle-orm/index.js";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { computeSaleHomes, refreshSaleHomesForDay, registrySlots, runSaleHomesTick } from "../apps/runtime/src/services/sale-homes.ts";
import { DAY_INPUTS, saleDays } from "../apps/runtime/src/workboard/day-inputs.ts";
import { WbDaySteps, type WbDayStep, type WbDayStepsOptions } from "../apps/runtime/src/workboard/day-loop.ts";
import { SaleDays, saleDaysToCompute } from "../apps/runtime/src/workboard/days.ts";
import { WbLaneSteps } from "../apps/runtime/src/workboard/lane.ts";
import { withProjectorRead } from "../apps/runtime/src/workboard/read.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";

// The days of sales by the marks (workboard/days.ts), on the real triggers. A table the refresh reads and the marks do not
// lead from is a day whose money is wrong until the hourly pass; what is asked for must hold every day that changed.

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
const q = async <Row extends Record<string, unknown> = { id: string }>(text: string, values: unknown[] = []) => (await testDb!.pool.query<Row>(text, values)).rows;
const idOf = async (text: string, values: unknown[] = []) => Number((await q(text, values))[0]!.id);
const msk = (at: string) => new Date(`${at.replace(" ", "T")}:00+03:00`);

/** Tuesday evening. The rule waits for authors since the 18th, the pots go from the 1st. */
let NOW = msk("2026-12-22 18:00");
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const since = (day: string) => saleDays(day, null, NOW);
const EVERY = () => saleDays(null, null, NOW);
/** The days that have sales here. */
const TODAY = "2026-12-22";
const DAYS = ["2026-12-15", "2026-12-19", "2026-12-20", "2026-12-21", TODAY];

const FAN = "7100000001";
const CHAT = "8100000001";
const OF_FAN = "5200001";
const id = { boss: 0, anna: 0, kate: 0, annaPerson: 0, katePerson: 0, mia: 0, fansly: 0, onlyfans: 0, fan: 0, ofFan: 0, thread: 0, pot: 0, tips: {} as Record<string, number>, postTip: 0, ppv: 0, ofPpv: 0, shift: 0, handin: 0, decision: 0 };
let refs = 0;
const ref = () => String(9_000_000_000 + (refs += 1));

async function sale(at: string, over: { page?: number; fan?: number | null; kind?: string; mills?: number; correlation?: string | null } = {}): Promise<number> {
  return idOf(
    `insert into transactions (platform_account_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status, gross_amount_mills,
       source_destination_amount_mills, creator_net_amount_mills, platform_fee_mills, occurred_at, source, currency, correlation_id, fan_id)
     values ($1, $2, $3::text, $3::transaction_type, 'posted', 'ok', $4, $4, $4, 0, $5, 'fansly:rest', 'USD', $6, $7) returning id`,
    [over.page ?? id.fansly, `tx-${ref()}`, over.kind ?? "tip", over.mills ?? 10_000, msk(at), over.correlation ?? null, over.fan === undefined ? id.fan : over.fan],
  );
}

/** A message of the page to the fan, reported by its author. */
async function sent(at: string, by: number | null, over: { page?: number; platform?: string; chat?: string; fan?: string; text?: string } = {}): Promise<string> {
  const message = ref();
  const [page, platform, chat, fan] = [over.page ?? id.fansly, over.platform ?? "fansly", over.chat ?? CHAT, over.fan ?? FAN];
  await q(
    `insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain, message_type)
     values ($1, $2, $3, $4, 'model', true, $5, $6, 1)`, [page, platform, chat, message, msk(at), over.text ?? `words ${message}`]);
  if (by !== null) {
    await q(
      `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, conversation_ref, user_id, source, priced, with_media, observed_at)
       values ($1, $2, $3, $4, $5, $6, 'fansly-extension', false, false, $7)`, [platform, page, message, fan, chat, by, msk(at)]);
  }
  return message;
}

/** A shift worth the name: a minute after a minute, and a message to somebody every other one. */
async function works(user: number, page: number, from: string, to: string): Promise<void> {
  await q("insert into chatter_activity_minutes (user_id, page_id, minute, input) select $1, $2, m, true from generate_series($3::timestamptz, $4::timestamptz, interval '1 minute') m", [user, page, msk(from), msk(to)]);
  await q(
    `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at)
     select 'fansly', $1, $5 || to_char(m, 'YYYYMMDDHH24MI'), '72' || to_char(m, 'HH24MI'), $2, 'fansly-extension', false, false, m
       from generate_series($3::timestamptz, $4::timestamptz, interval '2 minutes') m`, [page, user, msk(from), msk(to), String(user)]);
}

const JOURNAL = `$1, $1, '${"a".repeat(64)}', 1, 1, 1`;

async function seed(): Promise<void> {
  const user = (name: string, role: string) => idOf("insert into users (username, role, password_hash) values ($1, $2::text::user_role, 'x') returning id", [name, role]);
  [id.boss, id.anna, id.kate] = [await user("boss", "owner"), await user("anna", "chatter"), await user("kate", "chatter")];
  const person = async (code: string, login: number) => {
    const one = await idOf("insert into people (code, display_name, role, state) values ($1, $1, 'chatter', 'working') returning id", [code]);
    await q("insert into person_logins (user_id, person_id) values ($1, $2)", [login, one]);
    return one;
  };
  [id.annaPerson, id.katePerson] = [await person("anna", id.anna), await person("kate", id.kate)];
  id.mia = (await createModel(app.db, { slug: "mia", name: "Mia" }))!.id;
  id.fansly = (await createFanslyPage(app.db, { modelId: id.mia, label: "mia-1" }))!.id;
  id.onlyfans = (await createOnlyFansPage(app.db, { modelId: id.mia, label: "mia-of" }))!.id;
  for (const [position, page] of [id.fansly, id.onlyfans].entries()) {
    await q("insert into person_working_pages (person_id, page_id, position) values ($1, $2, $3)", [id.annaPerson, page, position]);
  }
  id.fan = await idOf("insert into fans (platform, platform_user_id, username) values ('fansly', $1, 'fan') returning id", [FAN]);
  id.ofFan = await idOf("insert into fans (platform, platform_user_id, username) values ('onlyfans', $1, 'of-fan') returning id", [OF_FAN]);
  id.thread = await idOf("insert into page_dm_threads (platform_account_id, fan_id, platform_conversation_id, partner_platform_user_id) values ($1, $2, $3, $4) returning id", [id.fansly, id.fan, CHAT, FAN]);
  const ofThread = await idOf("insert into page_dm_threads (platform_account_id, fan_id, platform_conversation_id, partner_platform_user_id) values ($1, $2, $3, $3) returning id", [id.onlyfans, id.ofFan, OF_FAN]);
  // Anna works the 15th and the 19th to the 22nd, today still; the fan tips her in the middle of each shift.
  for (const day of DAYS) {
    const [from, wrote, tip, to] = day === TODAY ? ["15:00", "16:50", "17:00", "17:55"] : ["11:00", "11:50", "12:00", "14:00"];
    await works(id.anna, id.fansly, `${day} ${from}`, `${day} ${to}`);
    await sent(`${day} ${wrote}`, id.anna);
    id.tips[day] = await sale(`${day} ${tip}`);
  }
  // A PPV of hers bought on both platforms on the 20th.
  const ppv = await sent("2026-12-20 11:30", id.anna);
  await q(
    `insert into message_media_offers (first_observed_at, last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq,
       page_id, platform, message_ref, offer_ordinal, media_offer_ref, conversation_ref, fan_platform_user_id, message_created_at)
     values (${JOURNAL}, $2, 'fansly', $3, 0, 'offer-1', $4, $5, $6)`, [msk("2026-12-20 11:30"), id.fansly, ppv, CHAT, FAN, msk("2026-12-20 11:30")]);
  id.ppv = await sale("2026-12-20 12:20", { kind: "message_purchase", correlation: "offer-1" });
  const of = { page: id.onlyfans, platform: "onlyfans", chat: OF_FAN, fan: OF_FAN };
  const ofPpv = await sent("2026-12-20 11:40", id.anna, of);
  await q("update message_archive set price_mills = 12500 where message_ref = $1", [ofPpv]);
  await q("insert into page_dm_messages (conversation_id, platform_account_id, platform_message_id, created_at, purchased_at) values ($1, $2, $3, $4, $5)",
    [ofThread, id.onlyfans, ofPpv, msk("2026-12-20 11:40"), msk("2026-12-20 12:30")]);
  id.ofPpv = await sale("2026-12-20 12:30", { page: id.onlyfans, fan: id.ofFan, kind: "message_purchase", mills: 12_500 });
  // Nobody's message on the OnlyFans page in the two hours before: a gap of authors to look into.
  await sent("2026-12-20 12:10", null, of);
  await sent("2026-12-20 12:15", null, of);

  await q("insert into pots_switch (id, pots_from, set_by, set_at) values (true, '2026-12-01', 'test', $1) on conflict (id) do update set pots_from = excluded.pots_from", [msk("2026-12-01 00:00")]);
  // The pot of the page's post tips, a tip under its post on the 21st.
  id.pot = await idOf(
    `insert into pots (code, name, model_id, page_ids, intake_reasons, opens_on, participants_mode, formula, auto_post, state)
     values ('posts', 'Posts', $1, $2::bigint[], '{}', '2026-12-10', 'page_workers', '{"kind":"equal","params":{}}', true, 'open') returning id`, [id.mia, [id.fansly]]);
  await q("insert into pot_post_bindings (page_id, platform_post_id, pot_id, starts_at) values ($1, 'post-1', $2, $3)", [id.fansly, id.pot, msk("2026-12-10 00:00")]);
  id.postTip = await sale("2026-12-21 15:00", { correlation: "tip-1", mills: 30_000 });
  await postTip("tip-1", "post-1", "2026-12-21 15:00");
  // The register opened with these people long ago.
  await q("update person_working_periods set from_day = '2026-11-01'");
  await q("update person_working_page_periods set from_day = '2026-11-01'");

  // Her shift of the 20th, handed in with its tip; the owner's word on the tip of the 19th.
  id.shift = await idOf(
    `insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages)
     values ($1, 'closed', $2, $3, 180, 90, '2026-12-20', $4::jsonb) returning id`,
    [id.anna, msk("2026-12-20 11:00"), msk("2026-12-20 14:00"), JSON.stringify([{ pageLabel: "mia-1", activeMinutes: 180, messages: 90, salesFrom: msk("2026-12-20 11:00").toISOString() }])]);
  id.handin = await idOf(
    `insert into shift_handins (shift_id, user_id, person_id, report_date, state, phase, current_version, submitted_at)
     values ($1, $2, $3, '2026-12-20', 'submitted', 'counted', 1, $4) returning id`, [id.shift, id.anna, id.annaPerson, msk("2026-12-20 14:05")]);
  await version(1, "2026-12-20");
  id.decision = await decide(id.tips["2026-12-19"]!, id.kate);
  await q("insert into sale_decision_deliveries (decision_id, recipient_user_id, state) values ($1, $2, 'pending')", [id.decision, id.kate]);
}

const postTip = (tip: string, post: string, at: string) => q(
  `insert into creator_post_tips (first_observed_at, last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq,
     account_id, platform, platform_post_id, platform_tip_id, tip_sender_platform_user_id, post_tip_amount_mills, occurred_at)
   values ($1, $1, $2, 1, 1, $3, $4, 'fansly', $5, $6, $7, 30000, $1)`, [msk(at), sha256Hex(tip), (refs += 1), id.fansly, post, tip, FAN]);

/** The report of the 20th as handed in: the day's tip counted. */
const version = (at: number, day: string) => q(
  `insert into shift_handin_versions (handin_id, version, door, actor_user_id, total_mills, lines, rule_version, report_date, shift_id, submitted_at)
   values ($1, $2, 'workboard', $3, 10000, $4::jsonb, 'test', $5::date, $6, $7)`,
  [id.handin, at, id.anna, JSON.stringify([{
    transactionId: id.tips["2026-12-20"], offPlatformId: null, group: "mine", pageLabel: "mia-1", kind: "tip", occurredAt: msk("2026-12-20 12:00").toISOString(), netMills: 10_000,
    rule: { home: "shift", reason: "holder", shareMills: 10_000, toUserId: null, senderUserId: null }, alreadyIn: null, statement: null, shareWithUserId: null, note: null, amountMills: 10_000, added: true,
  }]), day, id.shift, msk("2026-12-20 14:05")]);

const decide = (transaction: number, to: number) => idOf(
  `insert into sale_owner_decisions (transaction_id, page_id, kind, shares, outcome, source, state, decided_at)
   values ($1, $2, 'split', $3::jsonb, 'said', 'agent', 'active', $4) returning id`, [transaction, id.fansly, JSON.stringify([{ userId: to, percent: 100 }]), NOW]);

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const saleDaysOf = (ruleHash = "sources") => new SaleDays({ logger, ruleHash });
/** The lane `work` with no rows but the days. */
const laneOf = (days: SaleDays, now = () => NOW) => new WbLaneSteps({ lane: "work", pool: testDb!.pool, logger, kinds: [], ruleHashOf: () => "sources", days, now });
const loopOf = (over: Partial<WbDayStepsOptions> = {}) => new WbDaySteps({ app: { db: app.db, logger: app.logger }, now: () => NOW, ...over });
async function drain(lane: WbLaneSteps): Promise<void> {
  while ((await lane.step()).more);
}
async function computeAll(steps = loopOf()): Promise<WbDayStep[]> {
  const done: WbDayStep[] = [];
  for (let step = await steps.step(); step !== null && done.length < 200; step = await steps.step()) done.push(step);
  return done;
}
/** The days asked for: at once, and those that may gather. */
async function asked(): Promise<{ now: string[]; later: string[] }> {
  const marks = await listWbDayMarks(testDb!.db);
  const of = (some: typeof marks) => [...new Set(some.map((mark) => mark.day))].sort();
  return { now: of(marks.filter((mark) => mark.at <= NOW)), later: of(marks.filter((mark) => mark.at > NOW && !mark.alarm)) };
}
const refresh = (day: string) => refreshSaleHomesForDay(app.db, day, NOW, { asProjector: true });
const audit = () => q<{ kind: string; key: string | null; what: string; detail: string | null }>("select kind, key, what, detail from wb_audit order by id");
const homeOf = async (transaction: number) => (await q<{ home: string; reason: string; who: string | null; day: string }>(
  `select home, reason, shares -> 0 ->> 'userId' as who, to_char(occurred_at at time zone 'Europe/Moscow', 'YYYY-MM-DD') as day from sale_homes where transaction_id = $1`, [transaction]))[0];

describe("the days of sales by their marks", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await seed();
  }, 180_000);
  beforeEach(async (context) => {
    if (!testDb) return context.skip();
    NOW = msk("2026-12-22 18:00");
    for (const day of DAYS) await refresh(day);
    await q("delete from wb_dirty");
    await q("delete from wb_audit");
    await q("delete from sale_home_refresh_due");
  });
  afterAll(async () => {
    await testDb?.stop();
  });

  it("leads from every table a day is read from", async () => {
    /** The days' refresh with these tables taken from the projector's role: what it is refused, by table. */
    const refusedWithout = async (tables: readonly string[]): Promise<string[]> => {
      const refused = new Set<string>();
      await app.db.transaction(async (raw) => {
        const tx = raw as unknown as typeof app.db;
        await tx.execute(sql.raw(`revoke select on ${tables.join(", ")} from wb_projector`));
        for (const day of DAYS) {
          await refreshSaleHomesForDay(tx, day, NOW, { asProjector: true }).catch((error: unknown) => {
            const said = /permission denied for table (\w+)/.exec(String((error as { cause?: unknown }).cause ?? error));
            if (said === null) throw error;
            refused.add(said[1]!);
          });
        }
        throw new Error("not to be kept");
      }).catch((error: unknown) => {
        if ((error as Error).message !== "not to be kept") throw error;
      });
      return [...refused].sort();
    };
    const readable = (await q<{ name: string }>(
      "select distinct table_name as name from information_schema.column_privileges where grantee = 'wb_projector' and privilege_type = 'SELECT' order by 1")).map((row) => row.name);
    const inputs = DAY_INPUTS.map((input) => input.table);
    // The day's own tables, written by the refresh and by those who ask for it by hand.
    const own = ["sale_homes", "sale_home_refresh_due"];
    expect(await refusedWithout(readable.filter((table) => !inputs.includes(table) && !own.includes(table)))).toEqual([]);

    const read: string[] = [];
    for (const table of inputs) read.push(...await refusedWithout([table]));
    expect(inputs.filter((table) => !read.includes(table)).sort()).toEqual([
      // Told with the sale's figures: only a day queued by hand is explained by it.
      "onlyfans_feed_money_claims",
      // Read after the homes are written, as the application: how the day's pots are settled.
      "payment_reversals", "person_working_page_periods", "person_working_periods", "pot_auto_post_holds", "pot_distributions", "reversal_deductions",
    ]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("asks for the days a write can change: at once, or gathered", async () => {
    const signed = (message: string, at: string) => q(
      `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, conversation_ref, user_id, source, priced, with_media, observed_at)
       values ('fansly', $1, $2, $3, $4, $5, 'fansly-extension', false, false, $6)`, [id.fansly, message, FAN, CHAT, id.kate, msk(at)]);
    // She wrote first on the 20th, holds a share of the 19th; the sales of nobody are later than both.
    const sinceKate = since("2026-12-19");
    let unsigned = "";
    let going = 0;
    let deduction = 0;
    interface Write { write: () => Promise<unknown>; now?: string[]; later?: string[]; changes?: string[] }
    const cases: Record<string, Write[]> = {
      transactions: [
        { write: () => sale("2026-12-19 13:00"), now: ["2026-12-19"], changes: ["2026-12-19"] },
        // Beside midnight both days are asked: a mark's instant is the platform's, a few minutes either way are not told apart.
        { write: () => sale("2026-12-20 00:05"), now: ["2026-12-19", "2026-12-20"], changes: ["2026-12-20"] },
        { write: () => q("update transactions set creator_net_amount_mills = 9000 where id = $1", [id.tips["2026-12-20"]]), now: ["2026-12-20"], changes: ["2026-12-20"] },
        { write: () => sale("2026-10-20 12:00") },
      ],
      creator_post_tips: [{ write: () => postTip("tip-2", "post-1", "2026-12-19 12:00"), now: ["2026-12-19"] }],
      onlyfans_feed_money_claims: [{
        write: () => q("insert into onlyfans_feed_money_claims (platform_account_id, feed_key, sighting, transaction_row_id) values ($1, 'key', 'ws', $2)", [id.onlyfans, id.ofPpv]), now: ["2026-12-20"],
      }],
      page_dm_messages: [{ write: () => q("update page_dm_messages set purchased_at = $1", [msk("2026-12-20 12:31")]), now: ["2026-12-20"] }],
      message_media_offers: [{ write: () => q("update message_media_offers set bundle_ref = 'offer-1'"), now: ["2026-12-20"] }],
      fans: [
        { write: () => q("update fans set username = 'renamed' where id = $1", [id.fan]) },
        { write: () => q("update fans set platform_user_id = '7100000099' where id = $1", [id.fan]), now: DAYS },
        { write: () => q("update fans set platform_user_id = $2 where id = $1", [id.fan, FAN]), now: DAYS },
      ],
      page_dm_threads: [
        { write: () => q("update page_dm_threads set fan_id = $2 where id = $1", [id.thread, id.ofFan]), now: DAYS },
        { write: () => q("update page_dm_threads set fan_id = $2 where id = $1", [id.thread, id.fan]), now: DAYS },
      ],
      message_archive: [
        // The page's words are read for two days after them; whoever they were to, the page's sales of the next hours look at them.
        { write: async () => { unsigned = await sent("2026-12-20 11:10", null); }, now: ["2026-12-20", "2026-12-21"], later: ["2026-12-20"] },
        {
          write: () => q(
            `insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain, message_type)
             values ($1, 'fansly', $2, $3, 'fan', false, $4, 'hey', 1)`, [id.fansly, CHAT, ref(), msk("2026-12-21 11:58")]),
          now: ["2026-12-21"],
        },
      ],
      client_send_attributions: [{ write: () => signed(unsigned, "2026-12-20 11:10"), now: ["2026-12-20", "2026-12-21"], later: ["2026-12-20"] }],
      ofapi_commands: [{
        write: () => q(
          `insert into ofapi_commands (id, client_command_id, page_id, chatter_user_id, ofapi_account_id, conversation_id, kind, payload, payload_hash, state, platform_message_id, dedupe_expires_at, created_at)
           values (gen_random_uuid(), gen_random_uuid(), $1, $2, 'acct_1', $3, 'send_text_message_v1', '{}', $4, 'confirmed', '123', $5::timestamptz + interval '1 day', $5)`,
          [id.onlyfans, id.anna, OF_FAN, "b".repeat(64), msk("2026-12-20 12:10")]),
        later: ["2026-12-20"],
      }],
      page_subscriptions: [{
        write: () => q(
          `insert into page_subscriptions (platform_subscription_id, platform_account_id, fan_id, raw_status, canonical_status, price_mills, renew_price_mills, source_created_at)
           values ('sub-1', $1, $2, 1, 'active', 0, 0, $3)`, [id.onlyfans, id.ofFan, msk("2026-12-20 12:14")]),
        later: ["2026-12-20"],
      }],
      page_automated_messages: [{
        write: () => q(
          `insert into page_automated_messages (first_observed_at, last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq, page_id, platform, automation_ref, message_text)
           values (${JOURNAL}, $2, 'fansly', 'welcome', 'Thank you for following me here')`, [NOW, id.fansly]),
        later: since("2026-12-18"),
      }],
      chatter_activity_minutes: [
        { write: () => q("insert into chatter_activity_minutes (user_id, page_id, minute, input) values ($1, $2, $3, true)", [id.kate, id.fansly, msk("2026-12-21 12:00")]), later: ["2026-12-21"] },
        // A night's minute belongs to the work that began the day before as much as to the next one.
        { write: () => q("insert into chatter_activity_minutes (user_id, page_id, minute, input) values ($1, $2, $3, true)", [id.anna, id.fansly, msk("2026-12-21 00:30")]), later: ["2026-12-20", "2026-12-21"] },
      ],
      shifts: [
        {
          write: async () => {
            going = await idOf(
              `insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages) values ($1, 'going', $2, $3, 100, 50, '2026-12-22', $4::jsonb) returning id`,
              [id.anna, msk("2026-12-22 15:00"), msk("2026-12-22 17:40"), JSON.stringify([{ pageLabel: "mia-1", activeMinutes: 100, messages: 50, salesFrom: msk("2026-12-22 15:00").toISOString() }])]);
          },
          now: [TODAY], changes: [TODAY],
        },
        { write: () => q("update shifts set ended_at = $2, worked_minutes = 110 where id = $1", [going, msk("2026-12-22 17:55")]), later: [TODAY] },
        { write: () => q("update shifts set state = 'closed', closed_at = $2 where id = $1", [going, NOW]), now: [TODAY] },
        // The day it is reported on moved: the days it holds sales of, and both dates.
        { write: () => q("update shifts set report_date = '2026-12-21' where id = $1", [id.shift]), now: ["2026-12-20", "2026-12-21"] },
        { write: () => q("update shifts set report_date = '2026-12-20' where id = $1", [id.shift]), now: ["2026-12-20", "2026-12-21"] },
      ],
      shift_handins: [{ write: () => q("update shift_handins set comment = 'words' where id = $1", [id.handin]), later: ["2026-12-20"] }],
      shift_handin_versions: [{ write: () => version(2, "2026-12-21"), now: ["2026-12-20", "2026-12-21"] }],
      shift_handin_marks: [{ write: () => q("insert into shift_handin_marks (handin_id, transaction_id, statement) values ($1, $2, 'not_mine')", [id.handin, id.tips["2026-12-21"]]), now: ["2026-12-21"] }],
      sale_claims: [{
        write: () => q("insert into sale_claims (transaction_id, page_id, kind, asked_of, state, question, claimed_at, needs_link) values ($1, $2, 'question', 'owner', 'owner', 'whose?', $3, false)", [id.tips["2026-12-15"], id.fansly, NOW]),
        now: ["2026-12-15"],
      }],
      sale_owner_decisions: [
        { write: () => q("update sale_owner_decisions set state = 'cancelled', cancelled_at = $2 where id = $1", [id.decision, NOW]), now: ["2026-12-19"], changes: ["2026-12-19"] },
        { write: async () => { id.decision = await decide(id.tips["2026-12-19"]!, id.kate); }, now: ["2026-12-19"], changes: ["2026-12-19"] },
      ],
      sale_decision_deliveries: [{
        write: () => q("insert into sale_decision_deliveries (decision_id, recipient_user_id, state, shift_id, report_date) values ($1, $2, 'applied', $3, '2026-12-20')", [id.decision, id.kate, id.shift]), now: ["2026-12-19"],
      }],
      person_schedule_slots: [
        // A night's slot runs into the next day, so a day is asked on each side.
        { write: () => q("insert into person_schedule_slots (person_id, page_id, start_minute, end_minute, valid_from, valid_to) values ($1, $2, 600, 900, '2026-12-20', '2026-12-20')", [id.annaPerson, id.fansly]), now: ["2026-12-19", "2026-12-20", "2026-12-21"] },
        { write: () => q("update person_schedule_slots set valid_to = null"), now: since("2026-12-19") },
      ],
      person_schedule_leaves: [{ write: () => q("insert into person_schedule_leaves (person_id, starts_on, ends_on) values ($1, '2026-12-20', '2026-12-20')", [id.katePerson]), now: ["2026-12-19", "2026-12-20", "2026-12-21"] }],
      person_working_periods: [{ write: () => q("update person_working_periods set to_day = '2026-12-10', from_day = '2026-12-09' where person_id = $1", [id.katePerson]), now: EVERY() }],
      person_working_page_periods: [{ write: () => q("insert into person_working_page_periods (person_id, page_id, from_day, to_day) values ($1, $2, '2026-12-20', '2026-12-21')", [id.katePerson, id.fansly]), now: ["2026-12-20", "2026-12-21"] }],
      person_working_pages: [{ write: () => q("insert into person_working_pages (person_id, page_id, position) values ($1, $2, 0)", [id.katePerson, id.fansly]), now: sinceKate }],
      person_logins: [{ write: () => q("delete from person_logins where user_id = $1", [id.kate]), now: sinceKate }, { write: () => q("insert into person_logins (user_id, person_id) values ($1, $2)", [id.kate, id.katePerson]), now: sinceKate }],
      people: [{ write: () => q("update people set state = 'left', left_on = '2026-12-20' where id = $1", [id.katePerson]), now: sinceKate }],
      audit_events: [
        { write: () => q("insert into audit_events (source, event_type, metadata) values ('test', 'person.updated', '{\"code\":\"kate\"}')"), now: sinceKate },
        { write: () => q("insert into audit_events (source, event_type) values ('test', 'something.else')") },
      ],
      users: [
        { write: () => q("insert into users (username, role) values ('new', 'chatter')") },
        { write: () => q("update users set disabled_at = $2 where id = $1", [id.kate, msk("2026-12-21 00:00")]), now: sinceKate },
      ],
      pages: [
        { write: () => createFanslyPage(app.db, { modelId: id.mia, label: "mia-new" }) },
        { write: () => q("update pages set label = 'mia-one' where id = $1", [id.fansly]), now: EVERY() },
        { write: () => q("update pages set label = 'mia-1' where id = $1", [id.fansly]), now: EVERY() },
      ],
      models: [{ write: () => q("update models set name = 'Mia M' where id = $1", [id.mia]), now: EVERY() }],
      pots: [{ write: () => q("update pots set name = 'Posts of hers' where id = $1", [id.pot]), now: since("2026-12-01") }],
      pots_switch: [{ write: () => q("update pots_switch set pots_from = '2026-12-05'"), now: since("2026-12-01") }],
      pot_post_bindings: [{ write: () => q("insert into pot_post_bindings (page_id, platform_post_id, pot_id, starts_at) values ($1, 'post-2', $2, $3)", [id.fansly, id.pot, msk("2026-12-20 10:00")]), now: since("2026-12-20") }],
      pot_distributions: [{
        write: async () => {
          const one = await idOf(`insert into pot_distributions (pot_id, day, formula, base_mills, lines) values ($1, '2026-12-19', '{"kind":"manual","params":{}}', 5, '[]') returning id`, [id.pot]);
          await q("insert into pot_distribution_parts (distribution_id, transaction_id, page_id, base_mills, sale_day) values ($1, $2, $3, 5, '2026-12-15')", [one, id.tips["2026-12-15"], id.fansly]);
        },
        now: ["2026-12-19"],
      }],
      pot_distribution_parts: [{
        write: async () => {
          const one = await idOf(`insert into pot_distributions (pot_id, day, formula, base_mills, lines) values ($1, '2026-12-19', '{"kind":"manual","params":{}}', 5, '[]') returning id`, [id.pot]);
          await q("insert into pot_distribution_parts (distribution_id, transaction_id, page_id, base_mills, sale_day) values ($1, $2, $3, 5, '2026-12-20')", [one, id.tips["2026-12-20"], id.fansly]);
        },
        now: ["2026-12-20"],
      }],
      pot_auto_post_holds: [{ write: () => q("insert into pot_auto_post_holds (transaction_id, pot_id, participants) values ($1, $2, '{}') on conflict do nothing", [id.tips["2026-12-15"], id.pot]), now: ["2026-12-15"] }],
      payment_reversals: [{
        write: () => q(
          `insert into payment_reversals (platform_account_id, platform, kind, event_key, state, match_tier, original_transaction_row_id, gross_mills, net_mills, reversed_at_basis)
           values ($1, 'fansly', 'refund', 'back', 'linked', 'fansly_tx', $2, 10000, 10000, 'platform')`, [id.fansly, id.tips["2026-12-15"]]), now: ["2026-12-15"],
      }],
      reversal_deductions: [{
        write: async () => {
          deduction = await idOf(
            `insert into reversal_deductions (reversal_id, transaction_id, page_id, target, pot_id, counted_base_mills, base_mills, decided_by_user_id)
             select id, original_transaction_row_id, platform_account_id, 'pot', $1, 10, 10, $2 from payment_reversals returning id`, [id.pot, id.boss]);
        },
        now: ["2026-12-15"],
      }],
      pot_charge_absorptions: [{
        write: () => q("insert into pot_charge_absorptions (deduction_id, pot_id, donor_transaction_id, donor_sale_day, base_mills) values ($1, $2, $3, '2026-12-21', 10)", [deduction, id.pot, id.postTip]), now: ["2026-12-21"],
      }],
    };
    expect(Object.keys(cases).sort()).toEqual(DAY_INPUTS.map((input) => input.table).sort());

    /** The marks of the other tables aside, or back. */
    const others = (table: string, from: string, to: string) => q("update wb_dirty set lane = $1 where src not in ($2, 'day') and lane = $3", [to, table, from]);
    for (const [table, writes] of Object.entries(cases)) {
      for (const [at, one] of writes.entries()) {
        const name = `${table} ${at}`;
        const lane = laneOf(saleDaysOf());
        await drain(lane);
        await q("delete from wb_dirty");
        await one.write();
        await others(table, "work", "chat");
        await drain(lane);
        expect({ name, ...await asked() }).toEqual({ name, now: one.now ?? [], later: one.later ?? [] });
        await others(table, "chat", "work");
        await drain(lane);
        const all = await asked();
        const changed: string[] = [];
        for (const day of DAYS) {
          const { written, retracted } = await refresh(day);
          if (written + retracted > 0) changed.push(day);
        }
        expect({ name, unasked: changed.filter((day) => !all.now.includes(day) && !all.later.includes(day)) }).toEqual({ name, unasked: [] });
        if (one.changes !== undefined) expect({ name, changed }).toEqual({ name, changed: one.changes });
      }
    }
  }, 4 * INTEGRATION_TEST_TIMEOUT_MS);

  it("computes the days asked for, each once, and leaves the homes a refresh by hand would", async () => {
    const lane = laneOf(saleDaysOf());
    await drain(lane);
    await q("delete from wb_dirty");
    // A sale moves to another day: both are computed.
    const moved = await sale("2026-12-19 12:30");
    await drain(lane);
    expect((await computeAll()).map((step) => [step.day, step.error])).toEqual([["2026-12-19", null]]);
    expect(await homeOf(moved)).toMatchObject({ home: "shift", who: String(id.anna), day: "2026-12-19" });
    await drain(lane);
    await q("update transactions set occurred_at = $2 where id = $1", [moved, msk("2026-12-21 12:30")]);
    await drain(lane);
    expect((await computeAll()).map((step) => step.day)).toEqual(["2026-12-21", "2026-12-19"]);
    expect(await homeOf(moved)).toMatchObject({ home: "shift", who: String(id.anna), day: "2026-12-21" });
    // A sale that is gone takes its home with it.
    await q("update transactions set is_active = false where id = $1", [moved]);
    await drain(lane);
    await computeAll();
    expect(await homeOf(moved)).toBeUndefined();

    // Every day: the same homes the rule gives, read as an auditor reads (no write, no clock in the SQL).
    for (const day of DAYS) {
      const from = msk(`${day} 00:00`);
      const to = new Date(Math.min(from.getTime() + 86_400_000, NOW.getTime()));
      const { answer, homes } = await withProjectorRead(testDb!.pool, (db) => computeSaleHomes(db, { from, to, now: NOW, slots: registrySlots(db) }), { readOnly: true });
      const stored = await q<{ id: string; home: string; reason: string; shares: { userId: number; percent: number }[] }>(
        "select transaction_id as id, home, reason, shares from sale_homes where occurred_at >= $1 and occurred_at < $2 order by transaction_id", [from, to]);
      expect(stored.map((row) => [Number(row.id), row.home, row.reason, row.shares.map((share) => [share.userId, share.percent])])).toEqual(
        answer.sales.map((one, at) => [Number(one.transactionRef), homes[at]!.kind, homes[at]!.reason, homes[at]!.shares.map((share) => [share.userId, share.percent])])
          .sort((left, right) => Number(left[0]) - Number(right[0])));
      expect(await refresh(day)).toMatchObject({ written: 0, retracted: 0 });
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("computes a day again for what changed meanwhile, and when time alone changes it", async () => {
    const lane = laneOf(saleDaysOf());
    await sale("2026-12-19 13:10");
    await drain(lane);
    let meanwhile = 0;
    const steps = loopOf({
      refresh: async (...args) => {
        const result = await refreshSaleHomesForDay(...args);
        if (meanwhile === 0) {
          meanwhile = await sale("2026-12-19 13:20");
          await drain(lane);
        }
        return result;
      },
    });
    expect((await computeAll(steps)).map((step) => step.day)).toEqual(["2026-12-19", "2026-12-19"]);
    expect(await homeOf(meanwhile)).toMatchObject({ home: "shift" });

    // Today's shift goes on: an hour after its last action it is over, and the day is looked at then.
    await q("insert into wb_dirty (lane, src, op, ref, marked_at) values ('work', 'day', 'U', $1, $2)", [TODAY, NOW]);
    await computeAll();
    const alarm = (await listWbDayMarks(app.db)).filter((mark) => mark.alarm);
    expect(alarm.map((mark) => [mark.day, mark.at])).toEqual([[TODAY, msk("2026-12-22 18:55")]]);
    // Not a day somebody is waiting for.
    expect(await withProjectorRead(testDb!.pool, (db) => saleDaysToCompute(db, NOW))).toEqual(new Map());
    NOW = msk("2026-12-22 18:55");
    expect((await withProjectorRead(testDb!.pool, (db) => saleDaysToCompute(db, NOW)))?.has(TODAY)).toBe(true);
    expect((await computeAll()).map((step) => step.day)).toEqual([TODAY]);
    expect((await listWbDayMarks(app.db)).filter((mark) => mark.alarm)).toEqual([]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("lets the others go on when a day fails, says so once, and tries it again in a minute", async () => {
    const lane = laneOf(saleDaysOf());
    const steps = loopOf();
    await q(`create function refuse_home() returns trigger language plpgsql as $$ begin
      if (new.occurred_at at time zone 'Europe/Moscow')::date = '2026-12-20' then raise exception 'a word of the data'; end if; return new; end $$`);
    await q("create trigger refuse_home before insert or update on sale_homes for each row execute function refuse_home()");
    try {
      const [bad, good] = [await sale("2026-12-20 13:10"), await sale("2026-12-19 13:30")];
      await drain(lane);
      const done = await computeAll(steps);
      expect(done.map((step) => [step.day, step.error === null])).toEqual([["2026-12-20", false], ["2026-12-19", true]]);
      expect([await homeOf(bad), (await homeOf(good))?.home]).toEqual([undefined, "shift"]);
      // The journal names the day and the code, never the data.
      const failed = [{ kind: "day", key: "2026-12-20", what: "failed", detail: "P0001" }];
      expect(await audit()).toEqual(failed);
      expect((await withProjectorRead(testDb!.pool, (db) => saleDaysToCompute(db, NOW)))?.has("2026-12-20")).toBe(true);
      NOW = later(1.1);
      expect((await computeAll(steps)).map((step) => step.day)).toEqual(["2026-12-20"]);
      expect(await audit()).toEqual(failed);
      await q("drop trigger refuse_home on sale_homes");
      NOW = later(1.1);
      expect((await computeAll(steps)).map((step) => [step.day, step.error])).toEqual([["2026-12-20", null]]);
      expect((await homeOf(bad))?.home).toBe("shift");
      expect((await asked()).now).toEqual([]);
    } finally {
      await q("drop function refuse_home cascade");
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("tells of a day the passes changed and no mark asked for, and of no other", async () => {
    const days = saleDaysOf();
    const lane = laneOf(days);
    const pass = () => runSaleHomesTick(app, NOW);
    await lane.prepare();
    await computeAll();
    await pass();
    expect(await audit()).toEqual([]);

    // A mark not yet turned into a day, and a day not yet computed: the pass is only first.
    await sale("2026-12-20 13:20");
    expect((await pass()).written).toBe(1);
    await sale("2026-12-20 13:22");
    await drain(lane);
    expect((await pass()).written).toBe(1);
    expect(await audit()).toEqual([]);
    await computeAll();

    // A write past the triggers.
    const unmarked = async (at: string) => {
      const client = await testDb!.pool.connect();
      try {
        await client.query("begin");
        await client.query("alter table transactions disable trigger user");
        await client.query(
          `insert into transactions (platform_account_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status, gross_amount_mills,
             source_destination_amount_mills, creator_net_amount_mills, platform_fee_mills, occurred_at, source, currency, fan_id)
           values ($1, $2, 'tip', 'tip', 'posted', 'ok', 7000, 7000, 7000, 0, $3, 'fansly:rest', 'USD', $4)`, [id.fansly, `tx-${ref()}`, msk(at), id.fan]);
        await client.query("alter table transactions enable trigger user");
        await client.query("commit");
      } finally {
        client.release();
      }
    };
    await unmarked("2026-12-21 13:00");
    await pass();
    expect(await audit()).toEqual([{ kind: "day", key: "2026-12-21", what: "missed_mark", detail: "the hourly pass: 1 written, 0 retracted" }]);

    // Queued by hand: named by a mark of its own write, or by nobody half a minute later.
    await q("delete from wb_audit");
    await q("insert into sale_home_refresh_due (day, generation, queued_at) values ('2026-12-19', 1, now()), ('2026-12-20', 1, now())");
    await sale("2026-12-20 13:24");
    await drain(lane);
    expect(await audit()).toEqual([]);
    NOW = later(1);
    await lane.step();
    expect(await audit()).toEqual([{ kind: "day", key: "2026-12-19", what: "missed_mark", detail: "queued by hand, named by no mark" }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("asks for every day when it starts or computes otherwise, and for nothing while switched off", async () => {
    const lane = laneOf(saleDaysOf());
    await q("delete from wb_kinds");
    await lane.prepare();
    expect((await asked()).now).toEqual(EVERY());
    await q("delete from wb_dirty");
    await laneOf(saleDaysOf()).prepare();
    expect((await asked()).now).toEqual([]);
    await laneOf(saleDaysOf("another")).prepare();
    expect((await asked()).now).toEqual(EVERY());

    await sale("2026-12-20 13:40");
    await lane.idle();
    expect(await q("select 1 as id from wb_dirty where lane = 'work'")).toEqual([]);
    expect(await computeAll()).toEqual([]);
    // Nobody can say what the marks would have asked for: the pass is not a witness against them.
    expect((await runSaleHomesTick(app, NOW)).written).toBe(1);
    expect(await audit()).toEqual([]);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
