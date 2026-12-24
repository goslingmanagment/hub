import { gunzipSync, gzipSync } from "node:zlib";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { insertPersonScheduleSlot, insertSaleDecision, revokeTeamRole, setSaleRuleSwitch, switchWbTracking } from "@agency_hub_core/db";
import type { TeamShiftReviewResponse } from "@agency_hub_core/contracts";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import type { AuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { readReadyReview, readReadyWhole, refreshShiftReviews } from "../apps/runtime/src/services/shift-review-ready.ts";
import { readShiftReviewSummary, readTeamShiftReview } from "../apps/runtime/src/services/shift-review.ts";
import { WbDaySteps } from "../apps/runtime/src/workboard/day-loop.ts";
import { SaleDays } from "../apps/runtime/src/workboard/days.ts";
import { oldReviews } from "../apps/runtime/src/workboard/reviews.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { WorkFixture } from "./helpers/workboard-work.ts";
import { RowsBench } from "./helpers/workboard-rows.ts";

// The ready review of a closed shift (services/shift-review-ready.ts) is a copy of the computation: whoever is given it is
// given the very answer they would have waited for. So after every change of what it is made of — at once, when the rows
// have it, and when the job has gone by — there is either none, or the same one.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const MINUTE = 60_000;
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let work: WorkFixture;
let bench: RowsBench;
let days: WbDaySteps;
const refs = { late: "", ppv: "", tip: 0 };

const q = async (text: string, values: unknown[] = []) => (await testDb!.pool.query<Record<string, unknown>>(text, values)).rows;
/** Yesterday's shift of anna's, and another moment of it. */
const at = (time: string) => new Date(work.at(1, time)).toISOString();
const query = (time = "12:00") => ({ userId: work.users.anna, at: at(time) });
const ago = (time: string) => (work.minute - work.at(1, time)) / MINUTE;
const principal = (login: "boss" | "lena" | "bob", role: string) =>
  ({ kind: "human", authMethod: "session", user: { id: work.users[login], username: login, role }, assignedPageIds: [] }) as unknown as AuthPrincipal;
const owner = () => principal("boss", "owner");
const lead = () => principal("lena", "team_lead");

/** The projector and its days, till they have nothing to do. */
async function projected(): Promise<void> {
  for (let day = 0; ; day += 1) {
    bench.now = new Date();
    await bench.settle();
    const step = await days.step();
    if (step === null) break;
    if (step.error !== null) throw step.error as Error;
    if (day > 500) throw new Error("The days do not come to rest");
  }
  await q("update wb_state set beat_at = now()");
}

let passes = 0;
/** A pass of the job. One made again and the same is left alone for ten minutes: each pass here is a quarter of an hour after the last. */
const job = () => refreshShiftReviews(app, { now: new Date(Date.now() + (passes += 1) * 15 * MINUTE) });

async function tip(ref: string, fanId: number, at: number, kind = "tip", correlation: string | null = null): Promise<number> {
  return Number((await q(`insert into transactions (platform_account_id, fan_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
      gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, occurred_at, source, correlation_id)
    values ($1, $2, $3, '7101', $4::transaction_type, 'posted', 'ok', 12500, 12500, 10000, $5, 'fansly:rest', $6) returning id`,
  [work.pages.mia, fanId, `ready-${ref}`, kind, new Date(at), correlation]))[0]!.id);
}

const decided = (transactionId: number, kind: "split" | "nobody", shares: { userId: number; percent: number }[]) => insertSaleDecision(app.db, {
  transactionId, pageId: work.pages.mia, kind, shares, pot: null, outcome: kind === "nobody" ? "nobody" : "second", ruleHome: "shift", note: null,
  decidedByUserId: work.users.boss, decidedAt: new Date(), saidBy: null, source: "dispute", ledgerDecisionId: null, ledgerRef: null,
}, new Date());

const settled = ({ serverNow: _, ...review }: TeamShiftReviewResponse) => review;

/** Null — it is not given, or not yet; else the review given, held against the one computed right after it. */
async function given(who: AuthPrincipal, time?: string): Promise<Omit<TeamShiftReviewResponse, "serverNow"> | null> {
  const review = await readReadyReview(app, who, query(time));
  if (review === null || review === "settling") return null;
  const { summary } = review;
  const ready = await readReadyWhole(app, review);
  if (ready === null || ready === "settling") throw new Error("A review given has no conversations");
  expect(settled(ready)).toEqual(settled(await readTeamShiftReview(app, who, query(time))));
  const { serverNow: _given, ...first } = summary;
  const { serverNow: _computed, ...computed } = await readShiftReviewSummary(app, who, query(time));
  expect(first).toEqual(computed);
  return settled(ready);
}

describe("a closed shift's ready review", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    work = new WorkFixture(app, testDb.pool);
    await work.seedTeam();
    await setSaleRuleSwitch(app.db, { screensFrom: work.day(20), setBy: "test", at: new Date() });
    // Lena before her on the same page, bob beside her on his.
    await work.works("lena", "mia", work.at(1, "08:00"), work.at(1, "10:30"));
    await work.works("anna", "mia", work.at(1, "12:00"), work.at(1, "15:00"));
    await work.works("bob", "ada", work.at(1, "12:00"), work.at(1, "16:00"));
    await work.works("anna", "mia", work.at(3, "12:00"), work.at(3, "15:00"));

    const [fan] = await q("insert into fans (platform, platform_user_id, username) values ('fansly', '79501', 'sam') returning id::int");
    await q("insert into page_dm_threads (platform_account_id, platform_conversation_id, partner_platform_user_id, partner_username, fan_id) values ($1, '8879501', '79501', 'sam', $2)",
      [work.pages.mia, fan!.id]);
    await work.said({ page: "mia", fan: 1, ago: ago("12:10"), text: "are you there" });
    await work.said({ page: "mia", fan: 1, ago: ago("12:12"), text: "always here for you", by: "anna" });
    await work.said({ page: "mia", fan: 2, ago: ago("12:30"), text: "what are you doing today" });
    refs.late = await work.said({ page: "mia", fan: 2, ago: ago("12:33"), text: "thinking about you all day", by: "anna" });
    refs.ppv = await work.said({ page: "mia", fan: 1, ago: ago("12:40"), text: "a little something", by: "anna", price: 25_000, media: 1 });
    await q(`insert into message_media_offers (page_id, platform, message_ref, offer_ordinal, media_offer_ref, conversation_ref, fan_platform_user_id, message_created_at, price_mills, purchase_state,
        first_observed_at, last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq)
      values ($1, 'fansly', $2, 0, '9100000001', '8879501', '79501', $3, 25000, 'unpurchased', now(), now(), $4, 1, 1, 1)`,
    [work.pages.mia, refs.ppv, new Date(work.at(1, "12:40")), "a".repeat(64)]);
    refs.tip = await tip("held", Number(fan!.id), work.at(1, "13:00"));
    // Nobody's by the owner's word: he is shown it, the team is not.
    await decided(await tip("nobodys", Number(fan!.id), work.at(1, "13:30")), "nobody", []);

    bench = new RowsBench(testDb.pool, undefined, { work: { days: new SaleDays({ logger, ruleHash: "test" }), beside: oldReviews(logger) } });
    days = new WbDaySteps({ app, now: () => bench.now });
    await projected();
  }, 180_000);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("is what the computation gives, at any moment of it, to the owner and to the page's lead, and nobody else's", async (context) => {
    if (!testDb) return context.skip();
    expect(await given(owner())).toBeNull();
    const pass = await job();
    expect(pass).toMatchObject({ put: 0, left: 0, missed: 0 });
    expect(pass.made).toBe(pass.shifts);
    for (const who of [owner(), lead()]) for (const time of ["12:00", "13:37", "15:00"]) expect(await given(who, time)).not.toBeNull();
    const whole = (await given(owner()))!;
    expect(whole.shift.salesNetMills).toBe(10_000);
    expect(whole.sales).toHaveLength((await given(lead()))!.sales.length + 1);
    expect(whole.chats.map((chat) => chat.conversationRef).sort()).toEqual(expect.arrayContaining(["8879501", "8879502"]));
    // Bob's team is another model's: the review is computed for him, and refused there.
    expect(await given(principal("bob", "chatter"))).toBeNull();
    // Nothing moved: the next pass makes nothing.
    expect(await refreshShiftReviews(app, { now: new Date() })).toMatchObject({ made: 0, put: 0 });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  const CHANGES: ReadonlyArray<{ what: string; change: () => Promise<unknown>; stands?: boolean }> = [
    { what: "a message that came late", change: () => work.said({ page: "mia", fan: 3, ago: ago("13:20"), text: "do you have a minute" }) },
    { what: "a message deleted", change: () => q("update message_archive set deleted_at = occurred_at + interval '5 seconds' where message_ref = $1", [refs.late]) },
    { what: "a decision on a sale", change: () => decided(refs.tip, "split", [{ userId: work.users.lena, percent: 100 }]) },
    { what: "a sale that came late", change: async () => tip("late", Number((await q("select id from fans where platform_user_id = '79501'"))[0]!.id), work.at(1, "14:00")) },
    { what: "a PPV bought after it", change: () => q("update message_media_offers set purchase_state = 'purchased' where message_ref = $1", [refs.ppv]) },
    { what: "the sale of that PPV", change: async () => tip("ppv", Number((await q("select id from fans where platform_user_id = '79501'"))[0]!.id), work.at(1, "17:00"), "message_purchase", "9100000001") },
    { what: "another end", change: () => work.works("anna", "mia", work.at(1, "15:00"), work.at(1, "15:30")) },
    { what: "a slot that hands the page over", change: async () => {
      await work.works("lena", "mia", work.at(1, "14:05"), work.at(1, "16:30"));
      await insertPersonScheduleSlot(app.db, {
        personId: work.people.anna, pageId: work.pages.mia, startMinute: 12 * 60, endMinute: 14 * 60, weekdays: null, validFrom: work.day(2), createdByUserId: work.users.boss,
      });
    } },
    { what: "another name", change: () => q("update users set username = 'anna2' where id = $1", [work.users.anna]) },
    // Of the moment: nothing is made again for it.
    { what: "what the fan has spent in all", stands: true, change: () => q(`insert into fan_spend_lifetime (platform_account_id, fan_id, gross_amount_mills, creator_net_amount_mills, last_transaction_at)
      select $1, id, 900000, 777000, now() from fans where platform_user_id = '79501'`, [work.pages.mia]) },
  ];

  it.each(CHANGES)("after $what there is none or the new one, and the job makes it ready again", async ({ change, stands }) => {
    if (!testDb) return;
    const before = await given(owner());
    expect(before).not.toBeNull();
    await change();
    // Nobody has heard of it yet, the rows have it, the job has gone by.
    await given(owner());
    await projected();
    const heard = await given(owner());
    if (stands) expect(heard).not.toBeNull();
    await given(lead());
    expect(await job()).toMatchObject({ put: 0, missed: 0 });
    const after = await given(owner());
    expect(after).not.toBeNull();
    expect(after).not.toEqual(before);
    expect(await given(lead())).not.toBeNull();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("is given by the rights of the moment", async (context) => {
    if (!testDb) return context.skip();
    expect(await given(lead())).not.toBeNull();
    const [mia] = await q("select model_id::int as id from pages where id = $1", [work.pages.mia]);
    await revokeTeamRole(app.db, { personId: work.people.lena, modelId: Number(mia!.id), kind: "lead", revokedByUserId: null });
    await q("delete from person_working_pages where person_id = $1", [work.people.lena]);
    await projected();
    await job();
    expect(await given(owner())).not.toBeNull();
    expect(await given(lead())).toBeNull();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("is given after a deploy of another formula, till the job has made it again", async (context) => {
    if (!testDb) return context.skip();
    await q("update shift_reviews set rule_hash = 'before'");
    expect(await given(owner())).not.toBeNull();
    expect((await job()).made).toBeGreaterThan(0);
    expect(await q("select 1 from shift_reviews where rule_hash = 'before'")).toHaveLength(0);
    // Told old and begun anew: nobody's till it is made.
    await q("update shift_reviews set rule_hash = null");
    expect(await given(owner())).toBeNull();
    await job();
    // Made when who may be given it was told otherwise: nobody's either, whatever else holds.
    const [row] = await q("select user_id, started_at, made from shift_reviews where user_id = $1 order by started_at desc limit 1", [work.users.anna]);
    const { making: _, ...made } = JSON.parse(gunzipSync(row!.made as Buffer).toString("utf8")) as Record<string, unknown>;
    await q("update shift_reviews set made = $3 where user_id = $1 and started_at = $2", [row!.user_id, row!.started_at, gzipSync(JSON.stringify(made))]);
    expect(await given(owner())).toBeNull();
    expect((await job()).made).toBeGreaterThan(0);
    expect(await given(owner())).not.toBeNull();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("is not given while nobody hears of changes: the marks switched off, the projector silent", async (context) => {
    if (!testDb) return context.skip();
    expect(await given(owner())).not.toBeNull();
    await switchWbTracking(app.db, "message_archive", false);
    expect(await given(owner())).toBeNull();
    await switchWbTracking(app.db, "message_archive", true);
    expect(await given(owner())).not.toBeNull();
    await q("update wb_state set beat_at = now() - interval '2 minutes'");
    expect(await given(owner())).toBeNull();
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
