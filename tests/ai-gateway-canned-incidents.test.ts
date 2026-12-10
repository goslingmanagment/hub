import { randomUUID } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AiGatewayStreamFrame } from "@agency_hub_core/contracts";
import type * as DbModule from "@agency_hub_core/db";

import type { AiGatewayProvider, AiGatewayStreamInput } from "../apps/runtime/src/services/ai-gateway.ts";

const db = vi.hoisted(() => ({
  findPageByLabel: vi.fn(async () => ({
    page: { id: 11, label: "lora-of", platform: "onlyfans" },
    proxy: { url: "socks5://proxy.example:1080", encryptedAuth: null, rateLimitScopeKey: null },
  })),
  isTestPage: vi.fn(async () => false),
  markStaleAiGatewayReservationsFailed: vi.fn(async () => 0),
  getAiGatewayDailyUsageTotals: vi.fn(async () => ({ requestCount: 0, costMicroUsd: 0 })),
  getAiGatewayFeatureDailyTotals: vi.fn(async () => ({ requestCount: 0, costMicroUsd: 0 })),
  reserveAiGatewayUsageEvent: vi.fn(async () => true),
  recordAiGatewayQuotaDenied: vi.fn(async () => undefined),
  finalizeAiGatewayUsageEvent: vi.fn(async () => 140_885),
  insertAiGenerationContent: vi.fn(async () => undefined),
}));
const reconcile = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("@agency_hub_core/db", async (importOriginal) => ({
  ...(await importOriginal<typeof DbModule>()),
  ...db,
}));
vi.mock("../apps/runtime/src/services/ai-gateway-incidents.ts", () => ({
  reconcileAiProviderTerminalIncident: reconcile,
}));
vi.mock("../apps/runtime/src/services/ai-chatter-limits.ts", () => ({
  evaluatePersonalAiLimit: vi.fn(async () => null),
}));

const {
  AiGatewayTerminalStreamConsumer,
  buildAiGatewayTerminalRecord,
  prepareAiGatewayStream,
} = await import("../apps/runtime/src/services/ai-gateway.ts");

const provider = {
  provider: "openrouter",
  stream: vi.fn(async function* (): AsyncIterable<AiGatewayStreamFrame> {
    yield { type: "content_delta", text: "hey you" };
    yield {
      type: "usage",
      providerResponseId: "gen-1",
      cacheHit: false,
      usage: { inputTokens: 10, outputTokens: 2, cacheWriteTokens: 0, cacheReadTokens: 0, costMicroUsd: 30, costApproximate: false },
    };
    yield { type: "done", stopReason: "stop" };
  }),
} satisfies AiGatewayProvider;

const app = {
  db: {},
  config: { chatMuseAiGatewayEnabled: true },
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
  aiGatewayOpenrouterProvider: provider,
} as never;

const principal = {
  authMethod: "device_token" as const,
  user: { id: 7, username: "chatter", role: "chatter" as const, mustChangePassword: false, assignedPages: [] },
  assignedPageIds: [11],
};

function body(): AiGatewayStreamInput {
  return {
    clientRequestId: randomUUID(),
    feature: "hi-greeting",
    pageLabel: "lora-of",
    platform: "onlyfans",
    platformUserId: "fan-1",
    model: "openrouter:google/gemini-4-argon",
    reasoningEffort: "medium",
    isRegeneration: false,
    prompt: { systemBlocks: [{ text: "sys", cache: "1h" }], userBlocks: [{ text: "user", cache: "none" }] },
  };
}

async function runAndRecord(internal?: { cannedCompletion: string }) {
  const prepared = await prepareAiGatewayStream(app, principal as never, body(), internal);
  const consumer = new AiGatewayTerminalStreamConsumer();
  for await (const frame of prepared.stream(new AbortController().signal)) {
    consumer.note(frame);
  }
  consumer.finish();
  await prepared.recordTerminal(buildAiGatewayTerminalRecord(consumer, {
    outcome: consumer.outcome,
    failure: null,
    durationMs: 1,
    completedAt: new Date(),
  }));
  return consumer;
}

describe("a canned answer and the provider latches", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("moves no provider latch: no provider was asked", async () => {
    const consumer = await runAndRecord({ cannedCompletion: "hi there" });

    expect(consumer.outcome).toBe("completed");
    expect(provider.stream).not.toHaveBeenCalled();
    expect(db.finalizeAiGatewayUsageEvent).toHaveBeenCalledTimes(1);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("a provider's answer still reconciles its own latches", async () => {
    await runAndRecord();

    expect(provider.stream).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledWith(app, expect.objectContaining({ provider: "openrouter", outcome: "completed" }));
  });
});
