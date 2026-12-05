// 0454, «Был чарджбэк» / «Был возврат» on the fan's screens, through the real server. The person (the fan and the
// accounts joined to it) is read across the pages the reader may know of: a Workboard session only the pages it
// reaches (the owner every live page), ChatGoose's device token every live page, never a test page's event; never a
// sum, never another page's name. Synthetic pages, fans and sums only.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createModel, createOnlyFansPage, insertPaymentReversal } from "@agency_hub_core/db";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { assignPageToUser, createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const AUDIT = { source: "cli" } as const;
const VERSION = "chat-extension/3.15.0";
const FAN = "700300";

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
const cookies: Record<string, string> = {};
let token = "";

const q = (text: string, values: unknown[] = []) => testDb!.pool.query(text, values);

describe("a fan's chargeback risk on the screens", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "boss", role: "owner", password: "boss-password-for-tests" }, AUDIT);
    await createUserAccount(app, { username: "anna", role: "chatter" }, AUDIT);
    const annaId = Number((await q("select id from users where username = 'anna'")).rows[0].id);
    await setUserPassword(app, { userId: annaId, password: "anna-password-for-tests" }, AUDIT);
    const model = await createModel(app.db, { slug: "demo", name: "Demo" });
    const own = (await createOnlyFansPage(app.db, { modelId: model!.id, label: "demo-of" }))!.id;
    const other = (await createOnlyFansPage(app.db, { modelId: model!.id, label: "demo-vip-of" }))!.id;
    const testModel = Number((await q("insert into models (slug, name, is_test) values ('t-demo', 'T Demo', true) returning id")).rows[0].id);
    const testPage = (await createOnlyFansPage(app.db, { modelId: testModel, label: "t-demo-of" }))!.id;
    await assignPageToUser(app, { userId: Number((await q("select id from users where username = 'anna'")).rows[0].id), pageLabel: "demo-of" }, AUDIT);

    // One person, two accounts: the asked one on demo-of, the other on demo-vip-of.
    const fanId = Number((await q("insert into fans (platform, platform_user_id, username) values ('onlyfans', $1, 'fan_main') returning id", [FAN])).rows[0].id);
    const twin = Number((await q("insert into fans (platform, platform_user_id, username) values ('onlyfans', '700301', 'fan_twin') returning id")).rows[0].id);
    await q(`insert into fan_links (fan_id, other_fan_id, decision, reason_kind, decided_by_user_id)
             select $1, $2, 'same', 'same_username', id from users where username = 'boss'`, [Math.min(fanId, twin), Math.max(fanId, twin)]);
    await q("insert into page_fans (fan_id, platform_account_id, last_seen_at, total_creator_net_mills) values ($1, $2, now(), 40000)", [fanId, own]);
    await q(`insert into transactions (platform_account_id, fan_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status,
               gross_amount_mills, source_destination_amount_mills, creator_net_amount_mills, occurred_at, source, is_active)
             values ($1, $2, 'risk-sale-1', 'tip', 'tip', 'posted', 'done', 50000, 50000, 40000, now() - interval '3 days', 'chatspace:ws', true)`, [own, fanId]);
    let seq = 0;
    const event = (pageId: number, fan: number, state: "linked" | "sale_not_counted" = "linked") => insertPaymentReversal(app.db, {
      pageId, platform: "onlyfans", kind: "chargeback", eventKey: `risk:${++seq}`, providerEventRef: `risk-pay-${seq}`, state, matchTier: "exact_id",
      isHistorical: false, fanId: fan, originalRowId: null, reversalRowId: null, grossMills: 60_000n, netMills: 48_000n,
      saleAt: new Date(Date.now() - 5 * 86_400_000), reversedAt: new Date(Date.now() - 2 * 86_400_000), reversedAtBasis: "platform",
      firstSeenAt: new Date(Date.now() - 86_400_000), source: "ofapi", proofObservationId: null, resolveReason: null, nextResolveAt: null,
      telegramState: "sent", telegramNextAttemptAt: null, metadata: {},
    });
    await event(own, fanId);
    await event(other, twin, "sale_not_counted");
    // A test page's event of the same person: never anyone's live warning.
    await event(testPage, twin);

    server = await buildApiServer(app);
    await server.ready();
    for (const user of ["boss", "anna"]) {
      const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: user, password: `${user}-password-for-tests` } });
      expect(login.statusCode, login.body).toBe(200);
      const header = login.headers["set-cookie"];
      cookies[user] = String(Array.isArray(header) ? header[0] : header).split(";")[0]!;
    }
    const signIn = await server.inject({
      method: "POST", url: "/api/v1/auth/device-tokens/password", headers: { "x-client-version": VERSION },
      payload: { username: "anna", password: "anna-password-for-tests", label: "Firefox", mode: "active", client: "chat-extension" },
    });
    token = signIn.json<{ token: string }>().token;
  }, 180_000);

  afterAll(async () => {
    await server?.close();
    await testDb?.stop();
  });

  const card = (who: string) => server!.inject({ method: "GET", url: `/api/v1/pages/demo-of/fans/${FAN}`, headers: { cookie: cookies[who]! } });
  const money = (headers: Record<string, string>) => server!.inject({
    method: "GET", url: `/api/v2/spenders/onlyfans/${FAN}?scope=page&pageLabel=demo-of&period=lifetime`, headers,
  });

  it("tells a chatter's Workboard only of the pages the chatter works", async (context) => {
    if (!testDb || !server) return context.skip();
    const response = await card("anna");
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().chargebackRisk).toEqual({ count: 1, onThisPageCount: 1, onOtherPages: false, lastAt: expect.any(String), kind: "chargeback" });
    const session = await money({ cookie: cookies.anna! });
    expect(session.statusCode, session.body).toBe(200);
    expect(session.json().chargebackRisk).toMatchObject({ count: 1, onOtherPages: false });
  });

  it("tells the owner of every live page, never of a test page's event", async (context) => {
    if (!testDb || !server) return context.skip();
    const response = await card("boss");
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().chargebackRisk).toMatchObject({ count: 2, onThisPageCount: 1, onOtherPages: true, kind: "chargeback" });
  });

  it("tells ChatGoose of the person across every live page, with no page named and no sum", async (context) => {
    if (!testDb || !server) return context.skip();
    const response = await money({ authorization: `Bearer ${token}`, "x-client-version": VERSION });
    expect(response.statusCode, response.body).toBe(200);
    const risk = response.json().chargebackRisk;
    expect(risk).toMatchObject({ count: 2, onThisPageCount: 1, onOtherPages: true, kind: "chargeback" });
    expect(Object.keys(risk).sort()).toEqual(["count", "kind", "lastAt", "onOtherPages", "onThisPageCount"]);
    expect(JSON.stringify(risk)).not.toContain("demo-vip-of");
  });
});
