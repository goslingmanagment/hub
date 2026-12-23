import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "../packages/db/node_modules/drizzle-orm/index.js";

import type { WorkboardLiveResponse } from "@agency_hub_core/contracts";
import { createFanslyPage, createModel, insertPersonLogin, insertPersonRow, readLiveFingerprint, setConfigOverride, type Database } from "@agency_hub_core/db";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import { assignPageToUser, createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { seedSandbox } from "../apps/runtime/src/services/sandbox/seed.ts";
import { LIVE_TICK_MS } from "../apps/runtime/src/services/workboard-live.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";

// Workboard's live door over the real fingerprint: a sale on one page moves the cursor of who sees that page and of
// nobody else; the test team and the live agency never learn of each other; the switch off is a 404.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const PASSWORD = "live-door-secret-1";
const SANDBOX = {
  SANDBOX_PASSWORD_T_OWNER: "sandbox-owner-1", SANDBOX_PASSWORD_T_LEAD: "sandbox-lead-1",
  SANDBOX_PASSWORD_T_CHAT_1: "sandbox-chat-1", SANDBOX_PASSWORD_T_CHAT_2: "sandbox-chat-2",
};

let testDb: StartedTestDatabase | null = null;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
const cookies: Record<string, string> = {};
const pages: Record<string, number> = {};

async function signIn(username: string, password: string) {
  const response = await server!.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username, password } });
  expect(response.statusCode, response.body).toBe(200);
  cookies[username] = String([response.headers["set-cookie"]].flat()[0]).split(";")[0]!;
}

const ask = (who: string, since?: string, path = "/api/v1/workboard/live") => server!.inject({
  method: "GET", url: `${path}?wait=0${since === undefined ? "" : `&since=${encodeURIComponent(since)}`}`, headers: { cookie: cookies[who]! },
});

/** What each reader is told of one change of the database. */
async function toldOf(change: () => Promise<unknown>) {
  const readers = Object.keys(cookies);
  const before = await Promise.all(readers.map(async (who) => (await ask(who)).json<WorkboardLiveResponse>().cursor));
  await change();
  await new Promise((resolve) => setTimeout(resolve, LIVE_TICK_MS + 100));
  const after = await Promise.all(readers.map(async (who, index) => (await ask(who, before[index])).json<WorkboardLiveResponse>()));
  return Object.fromEntries(readers.map((who, index) => [who, after[index]!.changed]));
}

const sell = (db: Database, page: number) => db.execute(sql`insert into transactions (platform_account_id, transaction_id, raw_type, canonical_type,
    transaction_state, raw_status, gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, occurred_at, source, is_active)
  values (${page}, ${randomUUID()}, 'tip', 'tip'::transaction_type, 'posted', 'posted', 5000, 5000, 4000, now(), 'fansly:rest', true)`);

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
  if (!testDb) return;
  const app = createTestAppContext(testDb);
  const db = app.db as Database;
  await createUserAccount(app, { username: "live-owner", role: "owner", password: PASSWORD }, { source: "cli" });
  for (const name of ["one", "two"]) {
    const model = await createModel(db, { slug: `m-${name}`, name });
    pages[name] = (await createFanslyPage(db, { modelId: model.id, label: `page-${name}` })).id;
    const user = await createUserAccount(app, { username: `chatter-${name}`, role: "chatter" }, { source: "cli" });
    await setUserPassword(app, { userId: user.id, password: PASSWORD }, { source: "cli" });
    await assignPageToUser(app, { userId: user.id, pageLabel: `page-${name}` }, { source: "cli" });
    const person = await insertPersonRow(db, {
      code: `p-${name}`, displayName: name, kind: "human", role: "chatter", state: "working", leftOn: null, telegramUserId: null,
      telegramHandle: null, reportTag: null, onboarding: [], note: null, importNotes: [], origin: "owner", createdByUserId: null,
    });
    await insertPersonLogin(db, { personId: person.id, userId: user.id, linkedByUserId: null });
    await db.execute(sql`insert into person_working_pages (person_id, page_id, position) values (${person.id}, ${pages[name]!}, 0)`);
  }
  await seedSandbox(app, { scenarios: [], env: SANDBOX });
  const test = await db.execute<{ id: string }>(sql`select p.id from pages p join models m on m.id = p.model_id
    join user_page_assignments a on a.platform_account_id = p.id join users u on u.id = a.user_id and u.username = 't-chat-1' where m.is_test order by p.id limit 1`);
  pages.test = Number(test.rows[0]!.id);
  server = await buildApiServer(createTestAppContext(testDb));
  for (const [name, password] of [["live-owner", PASSWORD], ["chatter-one", PASSWORD], ["chatter-two", PASSWORD], ["t-owner", SANDBOX.SANDBOX_PASSWORD_T_OWNER], ["t-chat-1", SANDBOX.SANDBOX_PASSWORD_T_CHAT_1]] as const) {
    await signIn(name, password);
  }
}, 300_000);

afterAll(async () => {
  await server?.close();
  await testDb?.stop();
});

describe("Workboard's live door", () => {
  it("is a 404 while the switch is off, then answers everybody who is let in", async (context) => {
    if (!server || !testDb) return context.skip();
    expect((await ask("live-owner")).statusCode).toBe(404);
    expect((await ask("live-owner", undefined, "/api/v1/shift-reports/live")).statusCode).toBe(404);
    await setConfigOverride(testDb.db, { key: "workboardLive", value: true, userId: null, note: "test", groupId: randomUUID() });
    for (const who of Object.keys(cookies)) {
      const answer = await ask(who, undefined, "/api/v1/shift-reports/live");
      expect(answer.statusCode, `${who}: ${answer.body}`).toBe(200);
      expect(answer.json<WorkboardLiveResponse>().changed).toEqual([]);
      const nav = await server.inject({ method: "GET", url: "/api/v1/workboard/nav", headers: { cookie: cookies[who]! } });
      expect(nav.statusCode, `${who}: ${nav.body}`).toBe(200);
    }
  });

  it("tells of a sale those who see its page, of its realm, and nobody else", async (context) => {
    if (!server || !testDb) return context.skip();
    const db = testDb.db;
    expect(await toldOf(() => sell(db, pages.one!))).toEqual({ "live-owner": ["sales"], "chatter-one": ["sales"], "chatter-two": [], "t-owner": [], "t-chat-1": [] });
    expect(await toldOf(() => sell(db, pages.test!))).toEqual({ "live-owner": [], "chatter-one": [], "chatter-two": [], "t-owner": ["sales"], "t-chat-1": ["sales"] });
  });

  it("tells who is online by who they are: in one order, and nothing when a minute passes", async (context) => {
    if (!server || !testDb) return context.skip();
    const db = testDb.db;
    const seen = (username: string, minutesAgo: number) => db.execute(sql`insert into chatter_activity_minutes (user_id, page_id, minute, input)
      select u.id, ${pages.two!}, date_trunc('minute', now()) - ${minutesAgo}::int * interval '1 minute', true from users u where u.username = ${username}
      on conflict do nothing`);
    const online = async () => (await readLiveFingerprint(db)).filter((row) => row.source === "online" && row.pageId === pages.two)
      .map((row) => ({ tag: row.tag, stamp: row.stamp }));
    const ids = (await db.execute<{ id: string }>(sql`select id::text as id from users where username in ('chatter-one', 'chatter-two')`)).rows.map((row) => row.id).sort();
    expect(await online()).toEqual([{ tag: null, stamp: "" }]);
    const nobodyElse = { "chatter-one": [], "t-owner": [], "t-chat-1": [] };
    expect(await toldOf(async () => { await seen("chatter-two", 2); await seen("chatter-one", 2); }))
      .toEqual({ ...nobodyElse, "live-owner": ["shifts"], "chatter-two": ["shifts"] });
    expect(await online()).toEqual([{ tag: ids.join(","), stamp: "" }]);
    // Their next minutes are nobody's news; a third person's would be.
    expect(await toldOf(async () => { await seen("chatter-one", 1); await seen("chatter-two", 0); }))
      .toEqual({ ...nobodyElse, "live-owner": [], "chatter-two": [] });
    expect((await toldOf(() => seen("live-owner", 0)))["chatter-two"]).toEqual(["shifts"]);
  });

  it("tells of a matter about money the owner alone", async (context) => {
    if (!server || !testDb) return context.skip();
    const db = testDb.db;
    const told = await toldOf(() => db.execute(sql`insert into matters (reason_key, kind, source, title, page_ids, owner_role, money, opened_at, last_seen_at, updated_at)
      values ('live.money:1', 'live.money', 'server', 'Money', array[${pages.one!}]::bigint[], 'owner', true, now(), now(), now())`));
    expect(told).toEqual({ "live-owner": ["matters"], "chatter-one": [], "chatter-two": [], "t-owner": [], "t-chat-1": [] });
  });
});
