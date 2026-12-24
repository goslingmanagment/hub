import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { AdminPersonUpdateBody } from "@agency_hub_core/contracts";
import {
  assignUserToPage, bindPotPosts, createFanslyPage, createModel, createOnlyFansPage, insertPaymentReversal, insertSaleDecision, upsertCreatorPostTip,
} from "@agency_hub_core/db";
import { moscowDayOfMs, sha256Hex } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount, principalOfLogin, setUserPassword, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { applyFeedMoneySighting } from "../apps/runtime/src/services/client-onlyfans-feed-money.ts";
import { voidPaymentReversal } from "../apps/runtime/src/services/payment-reversals.ts";
import { createPerson, updatePerson } from "../apps/runtime/src/services/people/index.ts";
import { closePot, createPagePots, createPot, postPotDistribution, reversePotDistribution, setPotsFromSwitch, updatePotService } from "../apps/runtime/src/services/pots.ts";
import { decideReversalsAs } from "../apps/runtime/src/services/reversal-deductions.ts";
import { cancelSaleDecisionApplied } from "../apps/runtime/src/services/sale-claims.ts";
import { refreshSaleHomesForDay } from "../apps/runtime/src/services/sale-homes.ts";
import { runShiftRowsTick, syncShiftRowsSince } from "../apps/runtime/src/services/shift-rows.ts";
import { saleDays } from "../apps/runtime/src/workboard/day-inputs.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { computeSaleDays, forgetSaleDays } from "./helpers/sale-days.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";

// Nobody asks for a day of sales by name: whoever writes writes its own row, and the row's mark asks (workboard/days.ts).
// Here it is held by what people do, each thing through its own door: once the days its marks ask for are computed, a full
// computation has nothing to change, in the homes or in the pots. The tables one by one: wb-days.integration.test.ts.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const AUDIT = { source: "cli" } as const;
const MINUTE = 60_000;
const DAY = 86_400_000;
const START = Date.now();
/** The Moscow day so many days ago, and a time of it. */
const day = (ago: number) => moscowDayOfMs(START - ago * DAY);
const at = (ago: number, time: string) => new Date(`${day(ago)}T${time}:00+03:00`);

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
let boss: HumanAuthPrincipal;
const q = async <Row extends Record<string, unknown> = { id: string }>(text: string, values: unknown[] = []) => (await testDb!.pool.query<Row>(text, values)).rows;
const idOf = async (text: string, values: unknown[] = []) => Number((await q(text, values))[0]!.id);

const CHATTERS = ["anna", "bella", "cora", "dina"] as const;
type Who = "boss" | (typeof CHATTERS)[number];
const users = {} as Record<Who, number>;
const cookies: Partial<Record<Who, string>> = {};
const id = { mia: 0, page: 0, ofPage: 0, fan: 0, stranger: 0, ofFan: 0 };
const FAN = "7100000001";
const STRANGER = "7100000002";
const OF_FAN = "5200001";
/** The sales by the names the cases call them: a word and how many days ago. */
const sales: Record<string, number> = {};
let refs = 0;
const ref = () => String(9_000_000_000 + (refs += 1));

async function door(who: Who, method: "POST" | "DELETE", url: string, payload?: Record<string, unknown>) {
  const answer = await server!.inject({ method, url: `/api/v1${url}`, headers: { cookie: cookies[who]! }, ...(payload ? { payload } : {}) });
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
}

async function fan(platformRef: string, platform: "fansly" | "onlyfans", page: number): Promise<number> {
  const one = await idOf("insert into fans (platform, platform_user_id, username) values ($1, $2, $3) returning id", [platform, platformRef, `fan-${platformRef}`]);
  await q("insert into page_dm_threads (platform_account_id, fan_id, platform_conversation_id, partner_platform_user_id) values ($1, $2, $3, $4)",
    [page, one, platform === "onlyfans" ? platformRef : `8${platformRef}`, platformRef]);
  return one;
}

async function sale(name: string, when: Date, over: { fan?: number; kind?: string; mills?: number; correlation?: string } = {}): Promise<void> {
  sales[name] = await idOf(
    `insert into transactions (platform_account_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status, gross_amount_mills,
       source_destination_amount_mills, creator_net_amount_mills, platform_fee_mills, occurred_at, source, currency, correlation_id, fan_id)
     values ($1, $2, $3::text, $3::transaction_type, 'posted', 'ok', $4, $4, $4, 0, $5, 'fansly:rest', 'USD', $6, $7) returning id`,
    [id.page, `tx-${ref()}`, over.kind ?? "tip", over.mills ?? 10_000, when, over.correlation ?? null, over.fan ?? id.fan]);
}

/** A tip under the page's post, as the platform lists it. */
const postTip = (name: string, when: Date, mills: number) => upsertCreatorPostTip(app.db, {
  accountId: id.page, platform: "fansly", platformPostId: "600", platformTipId: `tip-${name}`, tipSenderPlatformUserId: FAN, postTipAmountMills: BigInt(mills),
  occurredAt: when, observedAt: new Date(), receiverTransactionRef: null, senderTransactionRef: null, tipGoalRef: null, tipGoalAttribution: "unknown",
  tipMessageText: null, contentHash: sha256Hex(name), sourceEventId: 1, sourceObservationId: 1, sourceAccountSeq: (refs += 1),
});

/** A message of the page to the fan, reported by its author. */
async function sent(when: Date, by: number): Promise<string> {
  const message = ref();
  await q(
    `insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain, message_type)
     values ($1, 'fansly', $2, $3, 'model', true, $4, $5, 1)`, [id.page, `8${FAN}`, message, when, `words ${message}`]);
  await q(
    `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, conversation_ref, user_id, source, priced, with_media, observed_at)
     values ('fansly', $1, $2, $3, $4, $5, 'fansly-extension', false, false, $6)`, [id.page, message, FAN, `8${FAN}`, by, when]);
  return message;
}

/** Minutes and messages enough for a shift, to nobody in particular. */
async function works(user: number, from: Date, to: Date): Promise<void> {
  await q(
    `insert into chatter_activity_minutes (user_id, page_id, minute, input)
     select $1, $2, date_trunc('minute', m), true from generate_series($3::timestamptz, $4::timestamptz, interval '1 minute') m`, [user, id.page, from, to]);
  await q(
    `insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at)
     select 'fansly', $1, $5 || to_char(m, 'MMDDHH24MI'), '72' || to_char(m, 'HH24MI'), $2, 'fansly-extension', false, false, m
       from generate_series($3::timestamptz, $4::timestamptz, interval '2 minutes') m`, [id.page, user, from, to, String(user)]);
}

const register = (code: Who) => createPerson(app, {
  code, displayName: code, role: "chatter", state: "working", rights: ["submits_shift"], logins: { add: [users[code]] }, workingPageLabels: ["mia-1", "mia-of"],
}, AUDIT, new Date("2026-01-01T09:00:00Z"));

/** The shifts: Anna's on five days, Bella's beside her on one, Cora's and Dina's one each. */
async function seed(): Promise<void> {
  users.boss = (await createUserAccount(app, { username: "boss", role: "owner", password: "boss-password-for-tests" }, AUDIT)).id;
  for (const name of CHATTERS) {
    users[name] = (await createUserAccount(app, { username: name, role: "chatter" }, AUDIT)).id;
    await setUserPassword(app, { userId: users[name], password: `${name}-password-for-tests` }, AUDIT);
  }
  id.mia = (await createModel(app.db, { slug: "mia", name: "Mia" }))!.id;
  id.page = (await createFanslyPage(app.db, { modelId: id.mia, label: "mia-1" }))!.id;
  id.ofPage = (await createOnlyFansPage(app.db, { modelId: id.mia, label: "mia-of" }))!.id;
  for (const name of CHATTERS) for (const page of [id.page, id.ofPage]) await assignUserToPage(app.db, users[name], page);
  for (const name of ["anna", "bella", "cora"] as const) await register(name);
  await q(`update person_rights set granted_at = '2026-11-01T00:00:00Z' where "right" = 'submits_shift'`);
  [id.fan, id.stranger, id.ofFan] = [await fan(FAN, "fansly", id.page), await fan(STRANGER, "fansly", id.page), await fan(OF_FAN, "onlyfans", id.ofPage)];

  for (const ago of [6, 5, 4]) {
    await works(users.anna, at(ago, "11:00"), at(ago, "14:00"));
    await sent(at(ago, "11:50"), users.anna);
    await sale(`tip${ago}`, at(ago, "12:00"));
  }
  // Nobody works in the evening.
  await sale("evening4", at(4, "22:00"), { fan: id.stranger });
  // Two at work, and neither wrote to the fan.
  await works(users.anna, at(3, "15:00"), at(3, "18:00"));
  await works(users.bella, at(3, "15:00"), at(3, "18:00"));
  await sale("either3", at(3, "16:30"), { fan: id.stranger });
  // Cora's PPV is bought two days later, and she has not worked since.
  await works(users.cora, at(5, "15:00"), at(5, "18:00"));
  const ppv = await sent(at(5, "15:30"), users.cora);
  await q(
    `insert into message_media_offers (first_observed_at, last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq,
       page_id, platform, message_ref, offer_ordinal, media_offer_ref, conversation_ref, fan_platform_user_id, message_created_at)
     values ($1, $1, $2, 1, 1, 1, $3, 'fansly', $4, 0, 'offer-1', $5, $6, $1)`, [at(5, "15:30"), sha256Hex("offer"), id.page, ppv, `8${FAN}`, FAN]);
  await sale("ppv3", at(3, "12:20"), { kind: "message_purchase", correlation: "offer-1" });
  // Dina has a login and work, and no card.
  await works(users.dina, at(2, "11:00"), at(2, "14:00"));
  await sale("dinas2", at(2, "12:00"), { fan: id.stranger });
  // Two tips under a post; nothing says yet that they are.
  await works(users.anna, at(2, "15:00"), at(2, "18:00"));
  await sale("post2", at(2, "16:00"), { correlation: "tip-post2", mills: 30_000 });
  await sale("other2", at(2, "17:00"), { correlation: "tip-other2", mills: 20_000 });
  await syncShiftRowsSince(app.db, { from: new Date(START - 10 * DAY), now: new Date() });

  server = await buildApiServer(app);
  await server.ready();
  for (const name of ["boss", "anna", "bella"] as const) {
    const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: name, password: `${name}-password-for-tests` } });
    expect(login.statusCode, login.body).toBe(200);
    cookies[name] = String(login.headers["set-cookie"]).split(";")[0]!;
  }
  boss = (await principalOfLogin(app, users.boss))!;
}

/** Every home there is: the sale's day, and all of it that somebody reads. */
const homes = async () => new Map((await q<{ id: string; day: string; said: string }>(
  `select transaction_id as id, to_char(occurred_at at time zone 'Europe/Moscow', 'YYYY-MM-DD') as day,
          jsonb_build_array(home, reason, pot, shares, net_mills, waits_until)::text as said from sale_homes`)).map((row) => [Number(row.id), row]));
const homeOf = async (name: string) => (await q<{ home: string; reason: string; who: Who[] }>(
  `select home, reason, array(select u.username from jsonb_array_elements(shares) as s join users u on u.id = (s ->> 'userId')::bigint order by 1) as who
     from sale_homes where transaction_id = $1`, [sales[name]]))[0];
/** What the pots have given out, and the sales that pay a chargeback instead: `sale:mills`, those that stand. */
const pots = async () => {
  const name = (transaction: string) => Object.keys(sales).find((one) => sales[one] === Number(transaction));
  const given = await q<{ sale: string; mills: string }>(
    `select p.transaction_id as sale, sum(p.base_mills) as mills from pot_distributions d join pot_distribution_parts p on p.distribution_id = d.id where d.reversed_at is null group by 1 order by 1`);
  const pays = await q<{ sale: string; mills: string }>("select donor_transaction_id as sale, sum(base_mills) as mills from pot_charge_absorptions where released_at is null group by 1 order by 1");
  return { given: given.map((row) => `${name(row.sale)}:${row.mills}`), pays: pays.map((row) => `${name(row.sale)}:${row.mills}`) };
};

/**
 * Somebody does something, and the days the marks ask for are computed. `moves` — the sales whose homes are others now,
 * each on a day a mark asked for, whoever else computed it. Then every day anew: nothing is left to change.
 */
async function does(action: () => Promise<unknown>, moves: readonly string[] = []): Promise<string[]> {
  const before = await homes();
  await forgetSaleDays(testDb!.pool);
  await action();
  const asked = await computeSaleDays(app, testDb!.pool);
  const after = await homes();
  const moved = Object.keys(sales).filter((name) => after.get(sales[name]!)?.said !== before.get(sales[name]!)?.said);
  expect(moved.sort()).toEqual([...moves].sort());
  expect(moved.map((name) => (after.get(sales[name]!) ?? before.get(sales[name]!))!.day).filter((one) => !asked.includes(one))).toEqual([]);

  const settled = await pots();
  for (const one of saleDays(day(7), null, new Date())) {
    expect(await refreshSaleHomesForDay(app.db, one, new Date(), { asProjector: true }), one).toMatchObject({ written: 0, retracted: 0 });
  }
  expect(await pots()).toEqual(settled);
  expect(await q("select day from sale_home_refresh_due")).toEqual([]);
  return asked;
}

describe("what people do moves the sales by its marks", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await seed();
    await computeSaleDays(app, testDb.pool);
  }, 180_000);
  beforeEach((context) => {
    if (!testDb) context.skip();
  });
  afterAll(async () => {
    await server?.close();
    await testDb?.stop();
  });

  it("a report handed in, a sale moved between two and back, one taken by a word and refused", async () => {
    const shift = await idOf("select id from shifts where user_id = $1 and report_date = $2 and state = 'closed'", [users.anna, day(5)]);
    await does(async () => {
      const handed = await door("anna", "POST", `/shift-reports/${shift}/submit`);
      expect(await door("anna", "POST", `/shift-reports/${shift}/confirm`, { candidateId: handed.board.candidate.id })).toMatchObject({ confirmed: true });
    }, ["tip5"]);
    await does(() => door("anna", "POST", `/shift-reports/${shift}/moves`, {
      transactionId: sales.tip5, expectedDecisionId: null, shares: [{ userId: users.anna, percent: 50 }, { userId: users.bella, percent: 50 }],
    }), ["tip5"]);
    expect((await homeOf("tip5"))!.who).toEqual(["anna", "bella"]);
    await does(() => door("anna", "DELETE", `/shift-reports/${shift}/moves/${sales.tip5}`), ["tip5"]);
    expect((await homeOf("tip5"))!.who).toEqual(["anna"]);

    // Bella's shift of the hour, with no work seen in it: the sale is near her, so she may say it is hers.
    const hers = await idOf(
      `insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages) values ($1, 'closed', $2, $3, 55, 20, $4, $5::jsonb) returning id`,
      [users.bella, at(6, "10:00"), at(6, "13:00"), day(6), JSON.stringify([{ pageLabel: "mia-1", activeMinutes: 55, messages: 20, salesFrom: at(6, "10:00").toISOString() }])]);
    await does(() => door("bella", "POST", `/shift-reports/${hers}/asks`, { transactionId: sales.tip6, statement: "mine", note: "He is mine" }), ["tip6"]);
    expect((await homeOf("tip6"))!.who).toEqual(["bella"]);
    const claim = await idOf("select id from sale_claims where transaction_id = $1", [sales.tip6]);
    await does(() => door("anna", "POST", `/sale-claims/${claim}/answer`, { answer: "disagree", note: "He is not" }), ["tip6"]);
    expect((await homeOf("tip6"))!.who).toEqual(["anna"]);
  }, 2 * INTEGRATION_TEST_TIMEOUT_MS);

  it("nobody's sale given by the owner, and the word taken back", async () => {
    let decisionId = 0;
    await does(async () => {
      ({ decisionId } = await door("boss", "POST", "/sale-nobody/give", { transactionId: sales.evening4, userId: users.bella }));
    }, ["evening4"]);
    expect((await homeOf("evening4"))!.who).toEqual(["bella"]);
    await does(() => cancelSaleDecisionApplied(app, {
      decisionId, note: "Not hers", by: { door: "workboard", actorUserId: users.boss, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null },
      check: async (row) => row!,
    }, new Date()), ["evening4"]);
    expect((await homeOf("evening4"))!.home).toBe("nobody");
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("a schedule, a swap, pages of work, somebody who left, came back or is new", async () => {
    const edit = (code: Who, body: AdminPersonUpdateBody) => () => updatePerson(app, code, body, AUDIT);
    // The two at work are told apart by whose slot it was.
    await does(edit("bella", { schedule: { from: day(4), slot: { start: "15:00", end: "23:00" } } }), ["either3"]);
    expect((await homeOf("either3"))!.who).toEqual(["bella"]);
    await does(edit("bella", { schedule: { from: day(3), slot: null } }), ["either3"]);
    expect(await does(edit("bella", { workingPageLabels: ["mia-of"] }))).toContain(day(3));
    await does(edit("bella", { workingPageLabels: ["mia-1", "mia-of"] }));

    await does(edit("cora", { state: "left", leftOn: day(4) }), ["ppv3"]);
    await does(edit("cora", { state: "working", leftOn: null }), ["ppv3"]);
    expect((await homeOf("ppv3"))!.home).toBe("waiting");

    await does(() => register("dina"), ["dinas2"]);
    await does(edit("dina", { role: "team_lead" }));
    await does(edit("dina", { logins: { remove: [users.dina] } }), ["dinas2"]);

    await does(edit("anna", { schedule: { from: day(1), slot: { start: "16:00", end: "00:00" } } }));
    // Tomorrow's night, asked back to today.
    const { question } = await door("anna", "POST", "/team/questions", {
      pageLabel: "mia-1", kind: "swap", text: "I cannot", swap: { date: day(-1), pageLabels: ["mia-1"], start: "16:00", end: "00:00", coverPersonCode: "bella" },
    });
    expect(await does(() => door("boss", "POST", `/team/questions/${question.id}/answer`, { answer: "yes" }))).toContain(day(0));
    expect(await does(() => door("boss", "POST", `/team/questions/${question.id}/swap/revoke`))).toContain(day(0));
  }, 2 * INTEGRATION_TEST_TIMEOUT_MS);

  it("a shift that opens takes the PPV that waited for it", async () => {
    await works(users.cora, new Date(Date.now() - 100 * MINUTE), new Date());
    await does(async () => expect(await runShiftRowsTick(app)).toMatchObject({ opened: 1 }), ["ppv3"]);
    expect(await homeOf("ppv3")).toMatchObject({ home: "shift", who: ["cora"] });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("pots: the first day, a post tip, a pot opened, edited, given out and taken back, and chargebacks that it pays", async () => {
    await does(() => setPotsFromSwitch(app.db, { potsFrom: day(6), setBy: "test", at: new Date() }));
    await does(async () => {
      await postTip("post2", at(2, "16:00"), 30_000);
      await postTip("other2", at(2, "17:00"), 20_000);
    }, ["post2", "other2"]);
    const participants = [{ personCode: "anna", fromDay: day(6), toDay: null }];
    const pot = async (code: string, over: Partial<Parameters<typeof createPot>[2]>) => (await createPot(app, boss, {
      code, name: code, modelId: id.mia, pageIds: [id.page], intakeReasons: [], opensOn: day(5), closesOn: null,
      participantsMode: "listed", participants, formula: { kind: "equal", params: {} }, autoPost: false, ...over,
    })).pot.id;
    let posts = 0;
    expect(await does(async () => { posts = await pot("posts", { intakeReasons: ["post_tip"] }); })).toContain(day(2));
    let given = 0;
    expect(await does(async () => {
      given = (await postPotDistribution(app, boss, posts, { day: day(2), parts: [{ transactionId: sales.other2!, baseMills: 20_000 }] })).distribution.id;
    })).toContain(day(2));
    expect(await does(() => reversePotDistribution(app, boss, given, { reason: "Not that" }))).toContain(day(2));
    expect(await pots()).toEqual({ given: [], pays: [] });
    // It opens later than the tips came, then again before them.
    expect(await does(() => updatePotService(app, boss, posts, { opensOn: day(1) }))).toContain(day(2));
    expect(await does(() => updatePotService(app, boss, posts, { opensOn: day(5) }))).toContain(day(2));
    // What was taken back by hand stays so.
    await does(() => updatePotService(app, boss, posts, { autoPost: true }));
    expect(await pots()).toEqual({ given: ["post2:30000"], pays: [] });

    const chargedBack = async (key: string) => {
      const { id: reversalId } = await insertPaymentReversal(app.db, {
        pageId: id.page, platform: "fansly", kind: "chargeback", eventKey: key, providerEventRef: null, state: "linked", matchTier: "exact_id", isHistorical: false,
        fanId: id.fan, originalRowId: sales.post2!, reversalRowId: null, grossMills: 30_000n, netMills: 30_000n, saleAt: at(2, "16:00"), reversedAt: new Date(),
        reversedAtBasis: "platform", firstSeenAt: new Date(), source: "ofapi", proofObservationId: null, resolveReason: null, nextResolveAt: null,
        telegramState: "sent", telegramNextAttemptAt: null, metadata: {},
      });
      await decideReversalsAs(app, boss, { decisions: [{ reversalId, mode: "deduct" }] }, { actor: { door: "workboard", userId: users.boss }, pingLedger: false });
      return reversalId;
    };
    const tipped = (name: string, time: string, mills: number) => async () => {
      await sale(name, at(1, time), { correlation: `tip-${name}`, mills });
      await postTip(name, at(1, time), mills);
    };
    // What was not given out yet and the next tip pay for the one charged back; the dispute won, the tip is given out whole.
    let reversal = 0;
    await does(async () => { reversal = await chargedBack("first"); });
    await does(tipped("next1", "12:00", 25_000), ["next1"]);
    expect(await pots()).toEqual({ given: ["post2:30000", "next1:15000"], pays: ["other2:20000", "next1:10000"] });
    expect(await does(() => voidPaymentReversal(app, { id: reversal, reason: "won" }))).toContain(day(1));
    expect(await pots()).toEqual({ given: ["post2:30000", "next1:25000"], pays: [] });
    // Charged back again, and then the sale leaves the pot by the owner's word: it owes nothing any more.
    await does(() => chargedBack("second"));
    await does(tipped("last1", "13:00", 24_000), ["last1"]);
    expect((await pots()).pays).toEqual(["other2:20000", "last1:10000"]);
    await does(() => insertSaleDecision(app.db, {
      transactionId: sales.post2!, pageId: id.page, kind: "split", shares: [{ userId: users.anna, percent: 100 }], pot: null, outcome: "said", ruleHome: "pot", note: null,
      decidedByUserId: users.boss, decidedAt: new Date(), saidBy: "owner", source: "dispute", ledgerDecisionId: null, ledgerRef: null,
    }, new Date()), ["post2"]);
    expect(await pots()).toEqual({ given: ["next1:25000", "last1:24000"], pays: [] });

    // A post bound from now on to a pot of its own, the pots of the pages, and the end of one.
    await pot("event", { opensOn: day(2), autoPost: true });
    await q(
      `insert into creator_posts (first_observed_at, last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq, account_id, platform, platform_post_id, published_at)
       values ($2, $2, $3, 1, 1, 1, $1, 'fansly', '600', $2)`, [id.page, at(1, "12:30"), sha256Hex("post")]);
    expect(await does(() => bindPotPosts(app.db, "event", [{ pageLabel: "mia-1", postRef: "600" }]))).toContain(day(0));
    expect(await does(() => createPagePots(app, boss, { opensOn: day(3) }))).toContain(day(3));
    expect(await does(() => closePot(app, boss, posts))).toContain(day(1));
  }, 4 * INTEGRATION_TEST_TIMEOUT_MS);

  it("an OnlyFans tip the page sees live, then as the ledger writes it", async () => {
    const seen = { fanRef: OF_FAN, fanId: id.ofFan, kind: "tip", grossMills: 5_000n, chargeback: false, observationId: 1, seenAt: new Date() } as const;
    await does(async () => {
      const live = await applyFeedMoneySighting(app.db, id.ofPage, {
        ...seen, sighting: "ws", feedKey: "ws:tip:1", transactionId: "ws-1", netMills: 4_000n, occurredAt: at(3, "12:00"), rawType: "ws:tip", rawStatus: "seen",
      });
      expect(live).toMatchObject({ status: "written" });
      sales.live3 = (live as { rowId: number }).rowId;
    }, ["live3"]);
    await does(async () => expect(await applyFeedMoneySighting(app.db, id.ofPage, {
      ...seen, sighting: "ledger", feedKey: "ledger:1", transactionId: "ledger-1", netMills: 4_100n, occurredAt: at(3, "12:01"), rawType: "tip", rawStatus: "done",
    })).toMatchObject({ status: "claimed" }), ["live3"]);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
