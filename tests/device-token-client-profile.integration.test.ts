import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { errorResponseSchema } from "@agency_hub_core/contracts";
import {
  createFanslyPage,
  createModel,
  createOnlyFansPage,
  storeProxyConfig,
} from "@agency_hub_core/db";

import { buildApiServer } from "../apps/runtime/src/api/server.ts";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import {
  assignPageToUser,
  createUserAccount,
  setUserPassword,
} from "../apps/runtime/src/services/auth.ts";
import { connectivityReport } from "./helpers/connectivity-report.ts";
import {
  resetIntegrationDatabase,
  startIntegrationTestDatabase,
  type StartedTestDatabase,
} from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";

// Fixture passwords hash at minimum cost; sign-in still runs the real argon2
// verify (tests/helpers/cheap-argon2.ts).
vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

// chat-extension H-3: the narrow device token, issued through the real
// password sign-in with `client: "chat-extension"`: its page scope, its end,
// and the operations it alone reaches. What an owner's may do is
// tests/signin-handoff.integration.test.ts; the profile's static half,
// tests/client-token-scopes.test.ts.

const PASSWORDS = { owner: "owner-secret", chatter: "chatter-secret" } as const;
const AUDIT = { source: "cli" } as const;
const EXTENSION_VERSION = "chat-extension/1.4.2";

type ApiServer = Awaited<ReturnType<typeof buildApiServer>>;

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let server: ApiServer | null = null;
let narrowToken = "";
let fullToken = "";
const pageIds: Record<string, number> = {};

async function signIn(body: Record<string, unknown>, clientVersion = EXTENSION_VERSION) {
  return server!.inject({
    method: "POST",
    url: "/api/v1/auth/device-tokens/password",
    headers: { "x-client-version": clientVersion },
    payload: { username: "grisha", password: PASSWORDS.chatter, label: "Firefox · macOS · ChatSpace", ...body },
  });
}

function bearer(token: string) {
  return { authorization: `Bearer ${token}`, "x-client-version": EXTENSION_VERSION };
}

async function call(token: string, method: "GET" | "DELETE", url: string) {
  return server!.inject({ method, url, headers: bearer(token) });
}

describe("narrow chat-extension device token (H-3)", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
  }, 120_000);

  beforeEach(async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }
    await resetIntegrationDatabase(testDb.pool);
    app = createTestAppContext(testDb);
    await createUserAccount(app, { username: "owner", role: "owner", password: PASSWORDS.owner }, AUDIT);
    await createUserAccount(app, { username: "grisha", role: "chatter" }, AUDIT);
    const chatterId = await fixtureUserId(app, "grisha");
    await setUserPassword(app, { userId: chatterId, password: PASSWORDS.chatter }, AUDIT);

    const lora = await createModel(app.db, { slug: "lora", name: "Lora" });
    for (const [label, create] of [
      ["lora-of", createOnlyFansPage],
      ["mia-of", createOnlyFansPage],
      ["lora-fansly", createFanslyPage],
    ] as const) {
      const page = await create(app.db, { modelId: lora!.id, label });
      pageIds[label] = page!.id;
      await storeProxyConfig(app.db, page!.id, {
        url: "socks5://proxy.example:1080",
        encryptedAuth: null,
        keyVersion: null,
        rateLimitScopeKey: "shared-ai-proxy",
      });
    }
    await testDb.pool.query(`update pages set external_page_id = '100000001' where id = $1`, [pageIds["lora-of"]]);
    await testDb.pool.query(`update pages set external_page_id = '100000002' where id = $1`, [pageIds["mia-of"]]);
    for (const label of ["lora-of", "lora-fansly"]) {
      await assignPageToUser(app, { userId: chatterId, pageLabel: label }, AUDIT);
    }

    server = await buildApiServer(app);
    await server.ready();

    const narrow = await signIn({ mode: "active", client: "chat-extension" });
    expect(narrow.statusCode, narrow.body).toBe(200);
    narrowToken = narrow.json<{ token: string }>().token;
    const full = await signIn({ mode: "active" }, "2.7.1");
    expect(full.statusCode, full.body).toBe(200);
    fullToken = full.json<{ token: string }>().token;
  }, 120_000);

  afterEach(async () => {
    await server?.close();
    server = null;
  });

  afterAll(async () => {
    await testDb?.stop();
  });

  it("keeps the page scope; a revoked narrow token says token_revoked", async (context) => {
    if (!server) return context.skip();
    expect((await call(narrowToken, "GET", "/api/v1/auth/me")).statusCode).toBe(200);
    expect((await call(narrowToken, "GET", "/api/v1/pages/lora-of/spender-autolists")).statusCode).toBe(200);
    // An unassigned page: the ordinary page refusal, for this token as for a full one.
    for (const token of [narrowToken, fullToken]) {
      const foreign = await call(token, "GET", "/api/v1/pages/mia-of/spender-autolists");
      expect(foreign.statusCode, foreign.body).toBe(403);
    }

    const revoked = await call(narrowToken, "DELETE", "/api/v1/auth/device-tokens/current");
    expect(revoked.statusCode, revoked.body).toBe(200);
    // A dead token is a 401 with its reason everywhere.
    for (const url of ["/api/v1/auth/me", "/api/v1/pages"]) {
      const response = await call(narrowToken, "GET", url);
      expect(response.statusCode, `${url} ${response.body}`).toBe(401);
      expect(errorResponseSchema.parse(response.json())).toMatchObject({ reason: "token_revoked" });
    }
    expect((await call(fullToken, "GET", "/api/v1/auth/me")).statusCode).toBe(200);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("two operations take the narrow token alone: a full token of the same person is refused by name", async (context) => {
    if (!server) return context.skip();
    Object.assign(app.config, { chatExtensionEnabled: true, chatExtensionConnectivityEnabled: true });
    for (const [url, payload] of [
      ["/api/v1/client/connectivity-reports", connectivityReport()],
      ["/api/v1/client/connectivity-ticket", {}],
    ] as const) {
      const send = (token: string) => server!.inject({ method: "POST", url, headers: bearer(token), payload });
      expect((await send(narrowToken)).statusCode, url).toBe(201);
      const refused = await send(fullToken);
      expect(refused.statusCode, url).toBe(403);
      expect(refused.json<{ message: string }>().message).toBe("Connection reports are the chat extension's own");
    }
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
