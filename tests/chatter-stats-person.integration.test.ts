import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createFanslyPage, createModel, upsertSaleHomes } from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount } from "../apps/runtime/src/services/auth.ts";
import { computeChatterStats, personStatsPages } from "../apps/runtime/src/services/chatter-stats.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// A person's statistics, of every login of theirs (review 2026-12): in the old count two logins of one person on one page
// at once both kept a sale they held (the person's money twice); a page taken from the reader brought the colleagues still
// working it into the team's comparisons; a short window missed the page of a sale that waited days for its sender.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
const users = { main: 0, alt: 0, colleague: 0, newcomer: 0 };
const pages = { shared: 0, taken: 0 };
const DAY = 86_400_000;
const now = new Date();
/** The Moscow day `n` days back. */
const dayBack = (n: number) => new Date(now.getTime() + 3 * 3_600_000 - n * DAY).toISOString().slice(0, 10);
const at = (day: string, time: string) => new Date(`${day}T${time}:00+03:00`);
let ref = 9_810_000_000;

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);

/** A shift: activity minutes and a message every two minutes to a fan nobody buys from (a shift's least messages and time). */
async function shift(userId: number, pageId: number, day: string, from: string, to: string) {
  await q(`insert into chatter_activity_minutes (user_id, page_id, minute, input)
           select $1, $2, minute, true from generate_series($3::timestamptz, $4::timestamptz, interval '1 minute') minute`,
  [userId, pageId, at(day, from), at(day, to)]);
  const base = ref + 1;
  ref += 1_000;
  await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
           select 'fansly', $1, ($2::bigint + n)::text, '7810000099', $3, 'fansly-extension', false, false, $4::timestamptz + interval '2 minutes' * n, 'hand'
           from generate_series(0, 179) n where $4::timestamptz + interval '2 minutes' * n < $5::timestamptz`,
  [pageId, base, userId, at(day, from), at(day, to)]);
}

/** A message of the page's: by `userId` (its author), or the fan's own (`userId` null). */
async function message(pageId: number, fanRef: string, when: Date, userId: number | null, priceMills: number | null = null) {
  ref += 1;
  const messageRef = String(ref);
  if (userId !== null) {
    await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at)
             values ('fansly', $1, $2, $3, $4, 'fansly-extension', $5, false, $6)`, [pageId, messageRef, fanRef, userId, priceMills !== null, when]);
  }
  await q(`insert into message_archive (account_id, platform, conversation_ref, message_ref, fan_native_id, sender_role, is_sent_by_me, occurred_at,
             text_plain, price_mills, media_metadata, message_type, is_tip, tip_amount_mills)
           values ($1, 'fansly', $2, $3, $2, $4, $5, $6, 'hey', $7, '[]'::jsonb, 1, false, 0)`,
  [pageId, fanRef, messageRef, userId === null ? "fan" : "model", userId !== null, when, priceMills]);
}

async function tip(pageId: number, fanRef: string, net: number, when: Date): Promise<number> {
  const fan = Number((await q("insert into fans (platform, platform_user_id, username) values ('fansly', $1, $1) returning id", [fanRef])).rows[0].id);
  return Number((await q(`insert into transactions (platform_account_id, fan_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
             gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, occurred_at, source)
           values ($1, $2, $3, '7101', 'tip', 'pending', 'test', $4, $4, $4, $5, 'fansly:rest') returning id`, [pageId, fan, `person-${fanRef}`, net, when])).rows[0].id);
}

describe("a person's statistics, every login of theirs", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    const model = await createModel(app.db, { slug: "person-stats", name: "Person stats" });
    pages.shared = (await createFanslyPage(app.db, { modelId: model!.id, label: "person-a" }))!.id;
    pages.taken = (await createFanslyPage(app.db, { modelId: model!.id, label: "person-b" }))!.id;
    for (const [key, username] of [["main", "person-main"], ["alt", "person-alt"], ["colleague", "person-colleague"], ["newcomer", "person-new"]] as const) {
      await createUserAccount(app, { username, role: "chatter" }, { source: "cli" });
      users[key] = await fixtureUserId(app, username);
    }
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("counts a sale two of the person's logins held at once once, on the writer's shift, else the earlier", async (context) => {
    if (!testDb) return context.skip();
    const written = dayBack(4);
    const silent = dayBack(3);
    for (const day of [written, silent]) {
      await shift(users.main, pages.shared, day, "10:00", "14:30");
      await shift(users.alt, pages.shared, day, "10:30", "13:30");
    }
    // The second login wrote to the buyer five minutes before; nobody wrote to the other day's buyer.
    await message(pages.shared, "7810000001", at(written, "11:55"), users.alt);
    await tip(pages.shared, "7810000001", 10_001, at(written, "12:00"));
    await tip(pages.shared, "7810000002", 10_001, at(silent, "12:00"));

    const statsOf = (until: string) => computeChatterStats(app.db, {
      userId: users.main, username: "person-main", userIds: [users.main, users.alt],
      pages: [{ pageId: pages.shared, label: "person-a", platform: "fansly" }], days: 1, until, now, rule: null,
    });
    for (const [day, keeper] of [[written, users.alt], [silent, users.main]] as const) {
      const stats = await statsOf(day);
      expect(stats.totals).toMatchObject({ salesNetMills: 10_001, sales: 1 });
      expect(stats.pages.find((one) => one.pageLabel === "person-a")).toMatchObject({ salesNetMills: 10_001, sales: 1 });
      expect(stats.daily.find((one) => one.date === day)?.salesNetMills).toBe(10_001);
      expect(stats.shifts.map((one) => [one.userId, one.salesNetMills]).sort()).toEqual([[users.main, keeper === users.main ? 10_001 : 0], [users.alt, keeper === users.alt ? 10_001 : 0]].sort());
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("compares a person with nothing of their own with nobody on a page taken from the reader", async (context) => {
    if (!testDb) return context.skip();
    const day = dayBack(2);
    // The colleague works the page: a fan writes, the colleague answers, then sends a PPV.
    await message(pages.taken, "7810000011", at(day, "12:00"), null);
    await message(pages.taken, "7810000011", at(day, "12:05"), users.colleague);
    await message(pages.taken, "7810000011", at(day, "12:10"), users.colleague, 15_000);
    const statsOf = (detailPageIds: ReadonlySet<number> | null) => computeChatterStats(app.db, {
      userId: users.newcomer, username: "person-new", pages: [{ pageId: pages.taken, label: "person-b", platform: "fansly" }],
      detailPageIds, days: 7, now, rule: null,
    });
    const teamOf = (stats: Awaited<ReturnType<typeof statsOf>>) => ({
      sent: stats.ppv.byPrice.reduce((sum, cell) => sum + cell.teamSent, 0),
      replies: stats.replies.byDelay.reduce((sum, cell) => sum + cell.teamReplies, 0),
    });
    // The reader has the page: the colleague's work is the team's beside the person's.
    expect(teamOf(await statsOf(null))).toEqual({ sent: 1, replies: 1 });
    // Taken from the reader: none of the colleague's, and nothing of the person's own either.
    const taken = await statsOf(new Set());
    expect(teamOf(taken)).toEqual({ sent: 0, replies: 0 });
    expect({ sent: taken.ppv.sent, replies: taken.replies.replies }).toEqual({ sent: 0, replies: 0 });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("reads the page of a share whose sale waited days for its sender, in a window of a day or two", async (context) => {
    if (!testDb) return context.skip();
    // A PPV bought five days back, the person's once their work came: no work of theirs on that page in the window.
    await upsertSaleHomes(app.db, [{
      transactionId: 9_810_000_501, pageId: pages.taken, occurredAt: at(dayBack(5), "12:00"), netMills: 30_000, home: "shift", reason: "ppv_sender",
      pot: null, waitsUntil: null, ruleVersion: "test",
      shares: [{ userId: users.newcomer, shiftId: null, workRef: null, reportDate: dayBack(0), daySource: "sale_day", percent: 100, mills: 30_000 }],
    }], now);
    for (const days of [1, 2]) {
      const { pages: read } = await personStatsPages(app, { userIds: [users.newcomer], assigned: [], days, now, realm: "live" });
      expect(read.map((one) => one.label)).toContain("person-b");
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
