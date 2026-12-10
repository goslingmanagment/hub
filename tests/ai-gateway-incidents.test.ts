import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as DbModule from "@agency_hub_core/db";

import type * as IncidentsModule from "../apps/runtime/src/services/notification-incidents.ts";

const db = vi.hoisted(() => ({
  getAiGatewayPageConsecutiveFailureCount: vi.fn(async () => 0),
  findPageById: vi.fn(async () => null),
}));
const incidents = vi.hoisted(() => ({
  openCriticalNotificationIncident: vi.fn(async () => true),
  resolveCriticalNotificationIncident: vi.fn(async () => undefined),
}));

vi.mock("@agency_hub_core/db", async (importOriginal) => ({
  ...(await importOriginal<typeof DbModule>()),
  ...db,
}));
vi.mock("../apps/runtime/src/services/notification-incidents.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof IncidentsModule>()),
  ...incidents,
}));

const { reconcileAiProviderTerminalIncident } = await import("../apps/runtime/src/services/ai-gateway-incidents.ts");

const AT = new Date("2026-12-10T18:32:01.053Z");
const app = { db: {} as never, logger: { warn: vi.fn() } };

function terminal(overrides: Partial<Parameters<typeof reconcileAiProviderTerminalIncident>[1]> = {}) {
  return {
    provider: "openrouter" as const,
    outcome: "completed" as const,
    pageId: 11,
    pageLabel: "lora-of",
    platform: "onlyfans" as const,
    errorCode: null,
    failurePhase: null,
    providerHttpStatus: null,
    completedAt: AT,
    ...overrides,
  };
}

function subKeysOf(mock: typeof incidents.resolveCriticalNotificationIncident | typeof incidents.openCriticalNotificationIncident, kind: string) {
  return (mock.mock.calls as unknown as [unknown, { kind: string; subKey: string | null }][])
    .filter(([, input]) => input.kind === kind)
    .map(([, input]) => input.subKey);
}

describe("AI provider incidents are kept per provider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("a success resolves its own provider's billing latch and the legacy null latch, the page's proxy and its own provider latch", async () => {
    await reconcileAiProviderTerminalIncident(app, terminal({ provider: "openrouter" }));

    // The legacy global latch (null) resolves too so a pre-split incident cannot stay stranded.
    expect(subKeysOf(incidents.resolveCriticalNotificationIncident, "ai_provider_billing")).toEqual(["openrouter", null]);
    // The legacy page latch ("provider") resolves too: an older build's stays open otherwise.
    expect(subKeysOf(incidents.resolveCriticalNotificationIncident, "ai_provider_failed")).toEqual(["proxy", "openrouter", "provider"]);
    expect(incidents.openCriticalNotificationIncident).not.toHaveBeenCalled();
  });

  it("a billing or auth refusal opens its own provider's latch", async () => {
    await reconcileAiProviderTerminalIncident(app, terminal({
      provider: "anthropic",
      outcome: "failed",
      errorCode: "provider_billing",
      failurePhase: "provider_response",
      providerHttpStatus: 400,
    }));

    expect(subKeysOf(incidents.openCriticalNotificationIncident, "ai_provider_billing")).toEqual(["anthropic"]);
    expect(incidents.resolveCriticalNotificationIncident).not.toHaveBeenCalled();
  });

  it("counts a page's streak within the failing provider and opens that provider's latch", async () => {
    db.getAiGatewayPageConsecutiveFailureCount.mockResolvedValueOnce(3);
    await reconcileAiProviderTerminalIncident(app, terminal({
      provider: "openrouter",
      outcome: "failed",
      errorCode: "provider_rate_limited",
      failurePhase: "provider_response",
      providerHttpStatus: 429,
    }));

    expect(db.getAiGatewayPageConsecutiveFailureCount).toHaveBeenCalledWith({}, { pageId: 11, provider: "openrouter", threshold: 3 });
    expect(subKeysOf(incidents.openCriticalNotificationIncident, "ai_provider_failed")).toEqual(["openrouter"]);
  });

  it("a dead page proxy is one latch for every provider and counts failures across providers", async () => {
    db.getAiGatewayPageConsecutiveFailureCount.mockResolvedValueOnce(3);
    await reconcileAiProviderTerminalIncident(app, terminal({
      provider: "anthropic",
      outcome: "failed",
      errorCode: "provider_proxy_unreachable",
      failurePhase: "connect",
    }));

    expect(db.getAiGatewayPageConsecutiveFailureCount).toHaveBeenCalledWith({}, { pageId: 11, threshold: 3 });
    expect(subKeysOf(incidents.openCriticalNotificationIncident, "ai_provider_failed")).toEqual(["proxy"]);
  });
});
