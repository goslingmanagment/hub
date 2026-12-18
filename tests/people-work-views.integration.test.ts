import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createFanslyPage, createModel } from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount } from "../apps/runtime/src/services/auth.ts";
import { readPeopleWork, readPeopleWorkViews } from "../apps/runtime/src/services/chatter-shifts.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// The team's shifts and their colleagues from ONE read (`readPeopleWorkViews`, used by `teamShiftJobs`): the view cut to
// a lead's pages and everyone's on every page are exactly what two reads gave, and a shift of the owner's login is cut to
// the pages BEFORE its sales are taken from it — on a page it held sales on it stays a shift, as a chatter's twin of it.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
const pages = { a: 0, b: 0 };
const users = { owner: 0, twin: 0, other: 0 };
const HOUR = 3_600_000;
let ref = 9_930_000_000;

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);

/** Work on a page: a minute of activity each minute and a message every two minutes. */
async function work(userId: number, pageId: number, from: Date, to: Date) {
  await q(`insert into chatter_activity_minutes (user_id, page_id, minute, input)
           select $1, $2, minute, true from generate_series($3::timestamptz, $4::timestamptz, interval '1 minute') minute
           on conflict do nothing`, [userId, pageId, from, to]);
  const base = ref;
  ref += 1_000;
  await q(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
           select 'fansly', $1, ($2::bigint + n)::text, '7930000099', $3, 'fansly-extension', false, false, $4::timestamptz + interval '2 minutes' * n, 'hand'
           from generate_series(0, 299) n where $4::timestamptz + interval '2 minutes' * n < $5::timestamptz`, [pageId, base, userId, from, to]);
}

describe("everyone's work from one read", () => {
  const now = new Date(Math.floor(Date.now() / 60_000) * 60_000);
  const window = { from: new Date(now.getTime() - 24 * HOUR), to: now, now };

  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    const model = await createModel(app.db, { slug: "views", name: "Views" });
    pages.a = (await createFanslyPage(app.db, { modelId: model!.id, label: "views-a" }))!.id;
    pages.b = (await createFanslyPage(app.db, { modelId: model!.id, label: "views-b" }))!.id;
    for (const [key, username, role] of [["owner", "views-owner", "owner"], ["twin", "views-twin", "chatter"], ["other", "views-other", "chatter"]] as const) {
      await createUserAccount(app, { username, role, ...(role === "owner" ? { password: "views-owner-password" } : {}) }, { source: "cli" });
      users[key] = await fixtureUserId(app, username);
    }
    // Four closed hours on both pages, the owner's login and a chatter alike; another chatter on page b alone.
    const from = new Date(now.getTime() - 7 * HOUR);
    const to = new Date(now.getTime() - 3 * HOUR);
    for (const userId of [users.owner, users.twin]) {
      await work(userId, pages.a, from, to);
      await work(userId, pages.b, from, to);
    }
    await work(users.other, pages.b, from, to);
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("is what the two reads gave: cut to the pages asked, and everyone's on every page", async (context) => {
    if (!testDb) return context.skip();
    for (const scope of [[pages.a], "all"] as const) {
      const views = await readPeopleWorkViews(app.db, { ...window, scope, realm: "live" });
      expect(views.scoped).toEqual(await readPeopleWork(app.db, { ...window, pages: scope, realm: "live" }));
      expect(views.everyone).toEqual(await readPeopleWork(app.db, { ...window, pages: "all", realm: "live" }));
      expect(views.realm).toBe("live");
    }
  });

  it("keeps the owner's shift a shift on the pages it held sales on, holding none of them", async (context) => {
    if (!testDb) return context.skip();
    const { scoped, everyone } = await readPeopleWorkViews(app.db, { ...window, scope: [pages.a] });
    const twin = scoped.get(users.twin)!.work;
    const owner = scoped.get(users.owner)!.work;
    expect(twin.map((one) => one.kind)).toContain("shift");
    expect(twin.find((one) => one.kind === "shift")!.salesSince.has("views-a")).toBe(true);
    expect(owner.map((one) => [one.kind, one.startedAt, one.endedAt])).toEqual(twin.map((one) => [one.kind, one.startedAt, one.endedAt]));
    expect(owner.every((one) => one.salesSince.size === 0)).toBe(true);
    // The page b alone: nothing of it on page a; everyone's has every page.
    expect(scoped.has(users.other)).toBe(false);
    expect(everyone.get(users.other)!.work.some((one) => one.kind === "shift")).toBe(true);
    expect(everyone.get(users.owner)!.work.every((one) => one.salesSince.size === 0)).toBe(true);
  });
});
