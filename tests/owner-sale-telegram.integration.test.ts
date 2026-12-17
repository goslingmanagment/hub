import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createFanslyPage, createModel, insertAgentKey, isOwnerTelegramUser, saleDecisionOwnerId } from "@agency_hub_core/db";
import { sha256Hex } from "@agency_hub_core/shared";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { AGENT_KEY_TOKEN_PREFIX, createUserAccount, setUserPassword } from "../apps/runtime/src/services/auth.ts";
import { recordSaleDecision } from "../apps/runtime/src/services/sale-decisions-door.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

describe("owner's second Telegram: own card and sale decisions only", () => {
  let testDb: StartedTestDatabase | null = null;
  let app: AppContext;
  let server: Awaited<ReturnType<typeof buildApiServer>> | null = null;
  let agentKeyId: number;
  let pageId: number;
  const cookies: Record<string, string> = {};
  const request = (who: string, method: "GET" | "PATCH" | "POST", url: string, payload?: Record<string, unknown>) =>
    server!.inject({ method, url, headers: { cookie: cookies[who]! }, ...(payload ? { payload } : {}) });
  const card = "/api/v1/admin/people/boss";
  const bind = (userId: number | null, expectedId: number | null = null) => ({
    saleTelegram: { primaryId: 101, expectedId, userId, confirmed: true },
  });
  const decide = (telegramUserId: number) => recordSaleDecision(app, {
    telegramUserId, agentKeyId, pageIds: [pageId], sourceRef: `chat:${telegramUserId}`,
  }, { pageLabel: "demo-1", fanRef: `fan${telegramUserId}`, kind: "exclude", shares: [], saidBy: "Owner", saidAt: new Date().toISOString() });

  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    server = await buildApiServer(app);
    await server.ready();
    for (const [username, role, userId] of [["boss", "owner", 101], ["other", "owner", 102], ["chat", "chatter", 103]] as const) {
      const password = `${username}-password-for-tests`;
      await createUserAccount(app, { username, role, password: role === "owner" ? password : null }, { source: "cli" });
      if (role === "chatter") await setUserPassword(app, { userId: await fixtureUserId(app, username), password }, { source: "cli" });
      const login = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username, password } });
      expect(login.statusCode, login.body).toBe(200);
      const header = login.headers["set-cookie"];
      cookies[username] = String(Array.isArray(header) ? header[0] : header).split(";")[0]!;
      const created = await request("boss", "POST", "/api/v1/admin/people", {
        code: username, displayName: username, role, state: "working", telegram: { userId }, logins: { add: [await fixtureUserId(app, username)] },
      });
      expect(created.statusCode, created.body).toBe(200);
    }
    const model = await createModel(app.db, { slug: "demo", name: "Demo" });
    pageId = (await createFanslyPage(app.db, { modelId: model!.id, label: "demo-1" }))!.id;
    const token = AGENT_KEY_TOKEN_PREFIX + "sale-decisions-test";
    agentKeyId = (await insertAgentKey(app.db, {
      name: "sale-decisions-test", keyPrefix: token.slice(0, AGENT_KEY_TOKEN_PREFIX.length + 6), keyDigest: sha256Hex(token),
      capabilities: ["write:shift_reports"], pageIds: [pageId], expiresAt: new Date(Date.now() + 86_400_000), createdBy: await fixtureUserId(app, "boss"),
    })).id;
  }, 180_000);

  afterAll(async () => {
    await server?.close();
    await testDb?.stop();
  });

  it("only lets the owner confirm their own sender; keeps it out of ordinary identity, protects decisions and preserves the audit", async (context) => {
    if (!testDb) return context.skip();
    await expect(decide(202)).rejects.toMatchObject({ reason: "owner_only" });
    for (const who of ["other", "chat"]) expect((await request(who, "PATCH", card, bind(202))).statusCode).toBe(403);
    expect((await request("chat", "PATCH", "/api/v1/admin/people/chat", bind(202))).statusCode).toBe(403);
    expect((await request("boss", "PATCH", card, { saleTelegram: { ...bind(202).saleTelegram, confirmed: false } })).statusCode).toBe(400);
    for (const taken of [101, 102, 103]) expect((await request("boss", "PATCH", card, bind(taken))).statusCode).toBe(409);
    const added = await request("boss", "PATCH", card, bind(202));
    expect(added.statusCode, added.body).toBe(200);
    expect(added.json()).toMatchObject({ saleTelegramId: 202, person: { telegram: { userId: 101 } } });
    expect((await request("boss", "GET", card)).json().saleTelegramId).toBe(202);
    expect((await request("other", "GET", card)).json()).not.toHaveProperty("saleTelegramId");
    expect((await request("boss", "GET", "/api/v1/team/people")).body).not.toContain("saleTelegram");
    expect(await isOwnerTelegramUser(app.db, 202)).toBe(false);
    expect((await request("boss", "PATCH", card, bind(204))).statusCode).toBe(409);
    expect((await request("boss", "PATCH", card, { telegram: { userId: 202 } })).statusCode).toBe(409);
    expect((await request("other", "PATCH", "/api/v1/admin/people/other", { saleTelegram: { ...bind(202).saleTelegram, primaryId: 102 } })).statusCode).toBe(409);
    expect((await request("boss", "PATCH", "/api/v1/admin/people/chat", { telegram: { userId: 202 } })).statusCode).toBe(409);
    await expect(decide(103)).rejects.toMatchObject({ reason: "owner_only" });
    await decide(101);
    await decide(202);
    expect((await request("boss", "PATCH", card, bind(null, 202))).statusCode).toBe(200);
    await expect(decide(202)).rejects.toMatchObject({ reason: "owner_only" });
    expect(await isOwnerTelegramUser(app.db, 101)).toBe(true);
    const saved = await testDb.pool.query("select said_by_telegram_id::int as sender, source_link, line from sale_owner_decisions order by id");
    expect(saved.rows).toEqual([{ sender: 101, source_link: "chat:101", line: 3 }, { sender: 202, source_link: "chat:202", line: 3 }]);
    const audit = await testDb.pool.query("select actor_user_id::int as actor, metadata->>'action' as action from audit_events where event_type = 'person.updated' and metadata->'changed' ? 'saleTelegramId' order by id");
    const actor = await fixtureUserId(app, "boss");
    expect(audit.rows).toEqual([{ actor, action: "add" }, { actor, action: "remove" }]);
  });

  it("serializes concurrent claims by an extra and a primary sender; losing the role revokes the grant", async (context) => {
    if (!testDb) return context.skip();
    const results = await Promise.all([
      request("other", "PATCH", "/api/v1/admin/people/other", { saleTelegram: { ...bind(303).saleTelegram, primaryId: 102 } }),
      request("boss", "PATCH", "/api/v1/admin/people/chat", { telegram: { userId: 303 } }),
    ]);
    expect(results.map((result) => result.statusCode).sort()).toEqual([200, 409]);
    const winner = await testDb.pool.query("select id from people where telegram_user_id = 303 or sale_telegram_id = 303");
    expect(winner.rows).toHaveLength(1);
    const change = { ...bind(404, results[0].statusCode === 200 ? 303 : null).saleTelegram, primaryId: 102 };
    expect((await request("other", "PATCH", "/api/v1/admin/people/other", { saleTelegram: change })).statusCode).toBe(200);
    expect(await saleDecisionOwnerId(app.db, 404)).not.toBeNull();
    await testDb.pool.query("update people set role = 'chatter' where code = 'other'");
    await testDb.pool.query("update people set role = 'owner' where code = 'other'");
    expect(await saleDecisionOwnerId(app.db, 404)).toBeNull();
  });
});
