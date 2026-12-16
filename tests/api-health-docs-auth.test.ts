import { afterEach, describe, expect, it, vi } from "vitest";

import type * as AuthServiceModule from "../apps/runtime/src/services/auth.ts";

import { createLogger } from "@agency_hub_core/shared";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";

const routeMocks = vi.hoisted(() => ({
  authenticateApiKeyToken: vi.fn(),
  authenticateBearerCredential: vi.fn(),
  authenticateSessionToken: vi.fn(),
  getPublicSyncHealth: vi.fn(),
  getSystemHealth: vi.fn(),
}));

vi.mock("../apps/runtime/src/services/auth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof AuthServiceModule>();
  return {
    ...actual,
    authenticateApiKeyToken: routeMocks.authenticateApiKeyToken,
    authenticateBearerCredential: routeMocks.authenticateBearerCredential,
    authenticateSessionToken: routeMocks.authenticateSessionToken,
  };
});

vi.mock("../apps/runtime/src/services/health.ts", () => ({
  getPublicSyncHealth: routeMocks.getPublicSyncHealth,
  getSystemHealth: routeMocks.getSystemHealth,
}));

const { buildApiServer } = await import("../apps/runtime/src/api/server.ts");
const { SESSION_COOKIE_NAME } = await import("../apps/runtime/src/services/auth.ts");

function createRouteTestContext(input?: {
  healthSyncMonitoringToken?: string | null;
  ofapi?: AppContext["ofapi"];
}) {
  const encryptionKey = Buffer.alloc(32, 7);

  return {
    config: {
      databaseUrl: "",
      encryptionKey,
      encryptionKeyVersion: 1,
      encryptionKeysByVersion: new Map([[1, encryptionKey]]),
      logLevel: "silent",
      apiHost: "0.0.0.0",
      apiPort: 3000,
      trustProxy: false,
      sessionTtlDays: 30,
      fanslyBaseUrl: "https://example.invalid",
      syncHttpTraceFile: null,
      fanslyDefaultDelayMs: 2500,
      onlyFansDefaultDelayMs: 1000,
      lakeDir: "lake",
      syncPageExecutorConcurrency: 1,
      syncObservabilityRetentionDays: 30,
      healthSyncLightMaxAgeMinutes: 180,
      healthSyncMonitoringToken: input?.healthSyncMonitoringToken ?? null,
      telegramBotToken: null,
      telegramChatId: null,
      telegramEnabled: false,
      telegramReportHourUtc: 9,
      serviceEgressProxyUrl: null,
      serviceEgressProxyUsername: null,
      serviceEgressProxyPassword: null,
      isProduction: false,
    },
    logger: createLogger("silent"),
    pool: {} as AppContext["pool"],
    db: {} as AppContext["db"],
    ...(input?.ofapi ? { ofapi: input.ofapi } : {}),
    async close() {},
  } satisfies AppContext;
}

const liveOwnerPrincipal = {
  authMethod: "session" as const,
  user: {
    id: 1,
    username: "owner",
    role: "owner" as const,
    mustChangePassword: false,
    assignedPages: [],
  },
  assignedPageIds: [],
  sandbox: { test: false, testPageIds: [2], livePageIds: [1] },
};

const testOwnerPrincipal = {
  ...liveOwnerPrincipal,
  user: { ...liveOwnerPrincipal.user, id: 3, username: "t-owner" },
  sandbox: { test: true, testPageIds: [2], livePageIds: null },
};

const leadPrincipal = {
  authMethod: "session" as const,
  user: {
    id: 2,
    username: "lead",
    role: "team_lead" as const,
    mustChangePassword: false,
    assignedPages: [],
  },
  assignedPageIds: [],
};

describe("health and docs route auth", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("routes duck-typed HTTP-shaped throws through the generic 500 boundary", async () => {
    routeMocks.getSystemHealth.mockRejectedValue({
      statusCode: 418,
      error: "operator_prose",
      message: "arbitrary object text must not cross the boundary",
    });
    const server = await buildApiServer(createRouteTestContext());

    try {
      const response = await server.inject({
        method: "GET",
        url: "/api/v1/health",
      });

      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({
        error: "internal_error",
        message: "Internal Server Error",
        statusCode: 500,
      });
    } finally {
      await server.close();
    }
  });

  it("requires a live owner for OpenAPI, Swagger UI and its static assets, leaving health public", async () => {
    routeMocks.authenticateSessionToken.mockImplementation(async (_app, token: string) => {
      if (token === "owner-token") {
        return liveOwnerPrincipal;
      }
      if (token === "test-owner-token") {
        return testOwnerPrincipal;
      }
      if (token === "lead-token") {
        return leadPrincipal;
      }
      return null;
    });
    const server = await buildApiServer(createRouteTestContext());
    const get = (url: string, token?: string) => server.inject({
      method: "GET",
      url,
      headers: token ? { cookie: `${SESSION_COOKIE_NAME}=${token}` } : {},
    });

    try {
      for (const url of [
        "/documentation",
        "/documentation/",
        "/documentation/json",
        "/documentation/yaml",
        "/documentation/static/swagger-initializer.js",
        "/documentation/static/swagger-ui.css",
        "/api/v1/openapi.json",
      ]) {
        expect((await get(url)).statusCode, `anonymous ${url}`).toBe(401);
        expect((await get(url, "lead-token")).statusCode, `lead ${url}`).toBe(403);
        expect((await get(url, "test-owner-token")).statusCode, `test owner ${url}`).toBe(403);
        const owner = await get(url, "owner-token");
        expect(owner.statusCode, `live owner ${url}`).toBe(200);
        if (url === "/api/v1/openapi.json") {
          expect(owner.json().components.securitySchemes.monitoringTokenAuth).toMatchObject({
            in: "header",
            name: "x-monitoring-token",
          });
        }
      }

      routeMocks.getSystemHealth.mockResolvedValueOnce({
        statusCode: 200,
        body: {
          status: "ok",
          timestamp: new Date().toISOString(),
          contractHash: "a".repeat(64),
          capabilities: [],
          checks: { api: { status: "ok" }, database: { status: "ok", latencyMs: 1, error: null } },
        },
      });
      expect((await get("/api/v1/health")).statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });
});

describe("auth route parsing", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("accepts lowercase bearer authorization schemes", async () => {
    // Decision 349: the request layer resolves bearers through the structured
    // credential path (principal + refusal reason).
    routeMocks.authenticateBearerCredential.mockResolvedValue({ principal: leadPrincipal, failure: null });
    const server = await buildApiServer(createRouteTestContext());

    try {
      const response = await server.inject({
        method: "GET",
        url: "/api/v1/auth/me",
        headers: {
          authorization: "bearer chatter-key",
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().user.username).toBe("lead");
      expect(routeMocks.authenticateBearerCredential).toHaveBeenCalledWith(
        expect.anything(),
        "chatter-key",
        { clientVersion: null },
      );
    } finally {
      await server.close();
    }
  });
});
