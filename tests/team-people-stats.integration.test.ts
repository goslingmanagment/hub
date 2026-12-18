import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createFanslyPage, createModel, insertPersonLogin, insertPersonRow } from "@agency_hub_core/db";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// Workboard «Команда» in two reads (team-people-stats.ts), cut from the window of «Смены»: a login's card is its row of
// `teamShiftSales` to the mill; a person's line sums their logins, and a sale two logins of one person held at once
// (the old count) is theirs once; a look-in's sale is the look-in's, never the shifts'; a login unknown or out of the
// viewer's sight is one 404; the AI spend is the owner's alone.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
const users = { owner: 0, main: 0, alt: 0, other: 0, outsider: 0 };
const cookies: Record<string, string> = {};
const pages = { a: 0, b: 0 };
const DAY = 86_400_000;
const now = new Date();
/** The Moscow day `n` days back. */
const dayBack = (n: number) => new Date(now.getTime() + 3 * 3_600_000 - n * DAY).toISOString().slice(0, 10);
const at = (day: string, time: string) => new Date(`${day}T${time}:00+03:00`);
const NET = { overlap: 10_001, other: 5_003, visit: 3_007 };
let ref = 9_930_000_000;

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);

/** Work: activity minutes and a message every two minutes to a fan nobody buys from (`messages` false — none). */
async function work(userId: number, pageId: number, day: string, from: string, to: string) {
  await q(`insert into chatter_activity_minutes (user_id, page_id, minute, input)
           select $1, $2, minute, true from generate_series($3::timestamptz, $4::timestamptz, interval '1 minute') minute`,
  [userId, pageId, at(day, from), at(day, to)]);
  const base = ref + 1;
  ref += 1_000;
  await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
           select 'fansly', $1, ($2::bigint + n)::text, '9930000099', $3, 'fansly-extension', false, false, $4::timestamptz + interval '2 minutes' * n, 'hand'
           from generate_series(0, 299) n where $4::timestamptz + interval '2 minutes' * n < $5::timestamptz`,
  [pageId, base, userId, at(day, from), at(day, to)]);
}

/** A message of a login to a fan: the last writer of a sale. */
async function wrote(userId: number, pageId: number, fanRef: string, when: Date) {
  ref += 1;
  await q(`insert into page_dm_threads (platform_account_id, platform_conversation_id, partner_platform_user_id)
           values ($1, $2, $2) on conflict (platform_account_id, platform_conversation_id) do nothing`, [pageId, fanRef]);
  await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, conversation_ref, user_id,
             source, priced, with_media, observed_at, recorded_at)
           values ('fansly', $1, $2, $3, $3, $4, 'fansly-extension', false, false, $5, $5::timestamptz + interval '10 seconds')`,
  [pageId, String(ref), fanRef, userId, when]);
  await q(`insert into message_archive (account_id, platform, conversation_ref, message_ref, fan_native_id, sender_role, is_sent_by_me, occurred_at,
             text_plain, price_mills, media_metadata, message_type, is_tip, tip_amount_mills)
           values ($1, 'fansly', $2, $3, null, 'model', true, $4, 'hey', null, '[]'::jsonb, 1, false, 0)`, [pageId, fanRef, String(ref), when]);
}

async function tip(pageId: number, fanRef: string, net: number, when: Date) {
  const fan = Number((await q("insert into fans (platform, platform_user_id, username) values ('fansly', $1, $1) returning id", [fanRef])).rows[0].id);
  await q(`insert into transactions (platform_account_id, fan_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
             gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, occurred_at, source)
           values ($1, $2, $3, '7101', 'tip', 'pending', 'test', $4, $4, $4, $5, 'fansly:rest')`, [pageId, fan, `people-stats-${fanRef}`, net, when]);
}

async function person(code: string, userIds: readonly number[]) {
  const row = await insertPersonRow(app.db, {
    code, displayName: code, kind: "human", role: "chatter", state: "working", leftOn: null, telegramUserId: null,
    telegramHandle: null, reportTag: null, onboarding: [], note: null, importNotes: [], origin: "owner", createdByUserId: null,
  });
  for (const userId of userIds) await insertPersonLogin(app.db, { personId: row.id, userId, linkedByUserId: null });
}

const period = `from=${dayBack(4)}&to=${dayBack(0)}`;

async function get(who: keyof typeof cookies, url: string) {
  return server!.inject({ method: "GET", url, headers: { cookie: cookies[who]! } });
}

describe("«Команда»: a person's card and the team's list", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "ps-owner", role: "owner", password: "ps-owner-password-for-tests" }, { source: "cli" });
    users.owner = await fixtureUserId(app, "ps-owner");
    for (const [key, username] of [["main", "ps-main"], ["alt", "ps-alt"], ["other", "ps-other"], ["outsider", "ps-outsider"]] as const) {
      await createUserAccount(app, { username, role: "chatter" }, { source: "cli" });
      users[key] = await fixtureUserId(app, username);
    }
    for (const key of ["main", "outsider"] as const) {
      await setUserPassword(app, { userId: users[key], password: `ps-${key}-password-for-tests` }, { source: "cli" });
    }
    const model = await createModel(app.db, { slug: "people-stats", name: "People stats" });
    pages.a = (await createFanslyPage(app.db, { modelId: model!.id, label: "ps-a" }))!.id;
    pages.b = (await createFanslyPage(app.db, { modelId: model!.id, label: "ps-b" }))!.id;
    // One person, two logins; another person, one.
    await person("ps-person", [users.main, users.alt]);
    await person("ps-other", [users.other]);

    // Both logins of the person on one page at once (the old count, before the rule): nobody wrote to the buyer.
    const overlapDay = dayBack(3);
    await work(users.main, pages.a, overlapDay, "10:00", "14:30");
    await work(users.alt, pages.a, overlapDay, "10:30", "13:30");
    await tip(pages.a, "9930000001", NET.overlap, at(overlapDay, "12:00"));
    // Another person's shift with a sale, and the next day a look-in whose sale is the look-in's (it wrote last).
    await work(users.other, pages.b, dayBack(2), "10:00", "14:00");
    await tip(pages.b, "9930000002", NET.other, at(dayBack(2), "12:00"));
    await q(`insert into chatter_activity_minutes (user_id, page_id, minute, input)
             select $1, $2, minute, true from generate_series($3::timestamptz, $4::timestamptz, interval '1 minute') minute`,
    [users.other, pages.b, at(dayBack(1), "18:00"), at(dayBack(1), "18:20")]);
    await wrote(users.other, pages.b, "9930000003", at(dayBack(1), "18:05"));
    await tip(pages.b, "9930000003", NET.visit, at(dayBack(1), "18:10"));

    server = await buildApiServer(app);
    await server.ready();
    for (const [key, username] of [["owner", "ps-owner"], ["main", "ps-main"], ["outsider", "ps-outsider"]] as const) {
      const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username, password: `ps-${key}-password-for-tests` } });
      expect(login.statusCode, login.body).toBe(200);
      const header = login.headers["set-cookie"];
      cookies[key] = String(Array.isArray(header) ? header[0] : header).split(";")[0]!;
    }
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    await testDb?.stop();
  });

  it("gives a login's card its row of «Смены» to the mill, and a sale two logins of one person held once", async (context) => {
    if (!testDb || !server) return context.skip();
    const sales = await get("owner", "/api/v1/team/shift-sales?days=5");
    expect(sales.statusCode, sales.body).toBe(200);
    const rows = sales.json<{ chatters: Array<{ userId: number; shifts: number; workedMinutes: number; salesNetMills: number; perHourMills: number | null; overlapNetMills: number; previous: unknown }> }>().chatters;
    for (const key of ["main", "alt", "other"] as const) {
      const card = await get("owner", `/api/v1/team/person-shifts?userId=${users[key]}&${period}`);
      expect(card.statusCode, card.body).toBe(200);
      const { work, previous } = card.json<{ work: Record<string, unknown>; previous: unknown }>();
      const row = rows.find((one) => one.userId === users[key])!;
      expect({ ...work, key }).toMatchObject({
        key, shifts: row.shifts, workedMinutes: row.workedMinutes, salesNetMills: row.salesNetMills, perHourMills: row.perHourMills, overlapNetMills: row.overlapNetMills,
      });
      expect(previous).toEqual(row.previous);
    }
    // The person's sale counts once: on the earlier login's shift, the other's shift holds none of it, no «overlap».
    expect(rows.find((one) => one.userId === users.main)).toMatchObject({ salesNetMills: NET.overlap, overlapNetMills: 0 });
    expect(rows.find((one) => one.userId === users.alt)).toMatchObject({ salesNetMills: 0, overlapNetMills: 0 });
    const main = (await get("owner", `/api/v1/team/person-shifts?userId=${users.main}&${period}`)).json<{
      shifts: Array<{ salesNetMills: number; saleList: Array<{ netMills: number; overlap: boolean }>; quality: { status: string } }>;
      now: { onShiftSince: string | null }; ai?: unknown;
    }>();
    expect(main.shifts).toHaveLength(1);
    expect(main.shifts[0]!.saleList).toEqual([expect.objectContaining({ netMills: NET.overlap, overlap: false })]);
    // The table has no numbers in this database: a card counts its finished shift itself.
    expect(main.shifts[0]!.quality.status).toBe("live");
    expect(main.now.onShiftSince).toBeNull();
    // The owner's alone: the AI spend of the period, none here (never a made-up zero).
    expect(main.ai).toEqual({ status: "ready", microUsd: null });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("keeps a look-in's sale the look-in's: in its visit, never in the shifts' money", async (context) => {
    if (!testDb || !server) return context.skip();
    const card = await get("owner", `/api/v1/team/person-shifts?userId=${users.other}&${period}`);
    expect(card.statusCode, card.body).toBe(200);
    const body = card.json<{ work: { salesNetMills: number; shiftSalesNetMills: number }; visits: Array<{ salesNetMills: number; sales: number }> }>();
    expect(body.work).toMatchObject({ salesNetMills: NET.other, shiftSalesNetMills: NET.other });
    expect(body.visits).toEqual([expect.objectContaining({ salesNetMills: NET.visit, sales: 1 })]);
    const sales = (await get("owner", "/api/v1/team/shift-sales?days=5")).json<{ outside: { visitsNetMills: number } }>();
    expect(sales.outside.visitsNetMills).toBe(NET.visit);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("sums a person's logins on the list, the numbers from the table only", async (context) => {
    if (!testDb || !server) return context.skip();
    const response = await get("owner", `/api/v1/team/people-summary?${period}`);
    expect(response.statusCode, response.body).toBe(200);
    type Line = { personCode: string | null; userIds: number[]; work: { shifts: number; salesNetMills: number; perHourMills: number | null } | null; quality: { status: string; value: unknown }; ai?: unknown };
    const people = response.json<{ people: Line[] }>().people;
    const line = people.find((one) => one.personCode === "ps-person")!;
    expect(line.userIds).toEqual([users.main, users.alt].sort((a, b) => a - b));
    expect(line.work).toMatchObject({ shifts: 2, salesNetMills: NET.overlap });
    // A finished shift with no stored numbers yet: «считаются», no average of the rest.
    expect(line.quality).toEqual({ status: "pending", value: null });
    expect(line.ai).toEqual({ status: "ready", microUsd: null });
    expect(people.find((one) => one.personCode === "ps-other")?.work).toMatchObject({ salesNetMills: NET.other });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("answers a login unknown or out of the viewer's sight with one 404, and nobody but the owner the AI spend", async (context) => {
    if (!testDb || !server) return context.skip();
    const unknown = await get("owner", `/api/v1/team/person-shifts?userId=${Number.MAX_SAFE_INTEGER}&${period}`);
    const unseen = await get("outsider", `/api/v1/team/person-shifts?userId=${users.other}&${period}`);
    expect(unknown.statusCode, unknown.body).toBe(404);
    expect(unseen.statusCode, unseen.body).toBe(404);
    expect(unseen.json<{ message: string }>().message).toBe(unknown.json<{ message: string }>().message);
    // The chatter's own card: theirs, without the owner's AI spend.
    const own = await get("main", `/api/v1/team/person-shifts?userId=${users.main}&${period}`);
    expect(own.statusCode, own.body).toBe(200);
    expect("ai" in own.json<object>()).toBe(false);
    const list = await get("main", `/api/v1/team/people-summary?${period}`);
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json<{ people: object[] }>().people.every((one) => !("ai" in one))).toBe(true);
    // A period that begins after today, or longer than Hub reads, is refused.
    expect((await get("owner", `/api/v1/team/people-summary?from=${dayBack(-1)}&to=${dayBack(-1)}`)).statusCode).toBe(400);
    expect((await get("owner", `/api/v1/team/people-summary?from=${dayBack(40)}&to=${dayBack(0)}`)).statusCode).toBe(400);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
