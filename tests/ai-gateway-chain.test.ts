import { describe, expect, it, vi } from "vitest";

import type { AiGatewayStreamFrame } from "@agency_hub_core/contracts";
import { AiProviderFailureError, normalizeProviderStreamFailure } from "@agency_hub_core/shared";

import {
  AiGatewayTerminalStreamConsumer,
  type AiGatewayProvider,
  type AiGatewayProviderInput,
  type AiGatewayStreamInput,
} from "../apps/runtime/src/services/ai-gateway.ts";
import {
  resolveAiGatewayCandidates,
  selectInitialMetaCandidate,
  streamAiGatewayChain,
  type AiGatewayChainOutcome,
} from "../apps/runtime/src/services/ai-gateway-chain.ts";
import {
  aiGatewayFirstOutputTimeoutMs,
  createGoogleAiGatewayProvider,
  estimateOpenrouterGatewayRequestCost,
} from "../apps/runtime/src/services/ai-gateway-openrouter-provider.ts";
import { createAiGatewayResilienceController } from "../apps/runtime/src/services/ai-gateway-resilience.ts";
import { splitSpendParts } from "../apps/runtime/src/services/ai-spend-report.ts";

const principal = {
  authMethod: "device_token" as const,
  user: { id: 7, username: "chatter", role: "chatter" as const, assignedPages: [], mustChangePassword: false as const },
  assignedPageIds: [1],
};

function streamBody(overrides: Partial<AiGatewayStreamInput> = {}): AiGatewayStreamInput {
  return {
    clientRequestId: "req-1",
    feature: "fast-reply",
    pageLabel: "lora-1",
    platform: "fansly",
    platformUserId: "fan-1",
    model: "aistar:gemini-4-neon",
    reasoningEffort: "medium",
    isRegeneration: false,
    prompt: {
      systemBlocks: [{ text: "System prompt", cache: "none" }],
      userBlocks: [{ text: "Fan: hey babe", cache: "none" }],
    },
    ...overrides,
  };
}

function usageFrame(costMicroUsd: number, inputTokens = 1000, outputTokens = 100, costApproximate = false): AiGatewayStreamFrame {
  return {
    type: "usage",
    providerResponseId: `gen-${costMicroUsd}`,
    cacheHit: false,
    usage: {
      inputTokens,
      outputTokens,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      costMicroUsd,
      costApproximate,
    },
  };
}

async function drain(gen: AsyncIterable<AiGatewayStreamFrame>) {
  const frames: AiGatewayStreamFrame[] = [];
  let error: unknown = null;
  try {
    for await (const frame of gen) {
      frames.push(frame);
    }
  } catch (err) {
    error = err;
  }
  return { frames, error };
}

function makeProvider(
  handlers: Record<string, (input: AiGatewayProviderInput, callCount: number) => AsyncIterable<AiGatewayStreamFrame>>,
  providerId: "openrouter" | "anthropic" = "openrouter",
) {
  const calls: Array<{ model: string; disableRetries: boolean | undefined }> = [];
  const counts = new Map<string, number>();
  const provider: AiGatewayProvider = {
    provider: providerId,
    async *stream(input) {
      const n = (counts.get(input.body.model) ?? 0) + 1;
      counts.set(input.body.model, n);
      calls.push({ model: input.body.model, disableRetries: input.disableRetries });
      const handler = handlers[input.body.model];
      if (!handler) {
        throw new Error(`No handler for model ${input.body.model}`);
      }
      yield* handler(input, n);
    },
  };
  return { provider, calls };
}

describe("resolveAiGatewayCandidates", () => {
  it("runs direct AI STAR primary without page proxy and drops unproxied fallbacks cleanly", () => {
    const aistar = makeProvider({}).provider;
    const openrouter = makeProvider({}).provider;
    const resolvePageProxy = vi.fn(() => ({ proxy: null, egressKey: "direct" }));
    const candidates = resolveAiGatewayCandidates({
      primaryModel: "aistar:gemini-4-neon",
      fallbackModels: ["aistar:claude-opus-5-5", "openrouter:google/gemini-4-argon"],
      modelPinned: false,
      body: streamBody(),
      selectProvider: (model) => (model.startsWith("aistar:") ? aistar : openrouter),
      resolvePageProxy,
      logger: { warn: vi.fn() },
    });

    expect(candidates.map((c) => c.model)).toEqual([
      "aistar:gemini-4-neon",
      "aistar:claude-opus-5-5",
    ]);
    // Page proxy was lazily checked only for the openrouter candidate (once).
    expect(resolvePageProxy).toHaveBeenCalledTimes(1);
  });

  it("ignores fallbacks when modelPinned is true", () => {
    const aistar = makeProvider({}).provider;
    const candidates = resolveAiGatewayCandidates({
      primaryModel: "aistar:claude-opus-5-5",
      fallbackModels: ["aistar:gemini-3.8-flash"],
      modelPinned: true,
      body: streamBody({ model: "aistar:claude-opus-5-5" }),
      selectProvider: () => aistar,
      resolvePageProxy: () => ({ proxy: null, egressKey: "direct" }),
      logger: { warn: vi.fn() },
    });
    expect(candidates.map((c) => c.model)).toEqual(["aistar:claude-opus-5-5"]);
  });
});

describe("streamAiGatewayChain", () => {
  const logger = { warn: vi.fn(), info: vi.fn() };
  const quota = { accepted: true, remainingRequestsToday: null, remainingMicroUsdToday: 10_000_000, personal: null };

  function buildCandidates(
    provider: AiGatewayProvider,
    models: readonly string[],
    opts?: { modelPinned?: boolean; openrouterProvider?: AiGatewayProvider },
  ) {
    return resolveAiGatewayCandidates({
      primaryModel: models[0]!,
      fallbackModels: models.slice(1),
      modelPinned: opts?.modelPinned ?? false,
      body: streamBody({ model: models[0]! }),
      selectProvider: (m) => (m.startsWith("aistar:") ? provider : opts?.openrouterProvider),
      resolvePageProxy: () => ({
        proxy: { url: "socks5://proxy.example:1080", username: null, password: null },
        egressKey: "proxy-1",
      }),
      logger,
    });
  }

  it("fails over immediately on 503 with 0 retries on non-last hops, opens primary breaker, and skips primary on next call", async () => {
    const nowMs = 10_000;
    const resilience = createAiGatewayResilienceController({ now: () => nowMs, random: () => 0.5 });
    const { provider, calls } = makeProvider({
      "aistar:gemini-4-neon": async function* () {
        yield* [];
        throw new AiProviderFailureError({
          provider: "openrouter",
          failurePhase: "provider_response",
          providerHttpStatus: 503,
          providerErrorCode: "capacity_unavailable",
          direct: true,
        });
      },
      "aistar:claude-opus-5-5": async function* () {
        yield { type: "content_delta", text: "hey cutie" };
        yield usageFrame(990, 5_000, 500);
        yield { type: "done", stopReason: "stop" };
      },
    });
    const candidates = buildCandidates(provider, [
      "aistar:gemini-4-neon",
      "aistar:claude-opus-5-5",
      "aistar:gemini-3.8-flash",
    ]);

    let outcome1!: AiGatewayChainOutcome;
    const res1 = await drain(streamAiGatewayChain({
      requestId: "r1",
      principal,
      page: { id: 1, label: "lora-1", platform: "fansly" },
      body: streamBody(),
      quota,
      requestMicroUsdLimit: 5_000_000,
      remainingMicroUsdBudget: 10_000_000,
      candidates,
      modelPinned: false,
      resilience,
      signal: new AbortController().signal,
      logger,
      onProviderAccount: vi.fn(),
      onProviderStop: vi.fn(),
      onProviderCacheWrites: vi.fn(),
      onOutcome: (o) => {
        outcome1 = o;
      },
      now: () => nowMs,
      random: () => 0.5,
    }));

    expect(res1.error).toBeNull();
    expect(calls).toEqual([
      { model: "aistar:gemini-4-neon", disableRetries: true },
      { model: "aistar:claude-opus-5-5", disableRetries: true },
    ]);
    expect(outcome1.servedCandidate.model).toBe("aistar:claude-opus-5-5");
    expect(outcome1.attempts.map((a) => [a.model, a.outcome])).toEqual([
      ["aistar:gemini-4-neon", "failed"],
      ["aistar:claude-opus-5-5", "completed"],
    ]);
    // Next request sees Opus as initial meta candidate and skips Neon without hitting network.
    expect(selectInitialMetaCandidate(candidates, resilience, false, nowMs).model).toBe("aistar:claude-opus-5-5");

    let outcome2!: AiGatewayChainOutcome;
    const res2 = await drain(streamAiGatewayChain({
      requestId: "r2",
      principal,
      page: { id: 1, label: "lora-1", platform: "fansly" },
      body: streamBody(),
      quota,
      requestMicroUsdLimit: 5_000_000,
      remainingMicroUsdBudget: 10_000_000,
      candidates,
      modelPinned: false,
      resilience,
      signal: new AbortController().signal,
      logger,
      onProviderAccount: vi.fn(),
      onProviderStop: vi.fn(),
      onProviderCacheWrites: vi.fn(),
      onOutcome: (o) => {
        outcome2 = o;
      },
      now: () => nowMs,
      random: () => 0.5,
    }));
    expect(res2.error).toBeNull();
    expect(calls).toHaveLength(3);
    expect(calls[2]!.model).toBe("aistar:claude-opus-5-5");
    expect(outcome2.attempts.map((a) => [a.model, a.outcome, a.reason])).toEqual([
      ["aistar:gemini-4-neon", "skipped", "breaker_open"],
      ["aistar:claude-opus-5-5", "completed", undefined],
    ]);
  });

  it("retries the last hop once with jitter on 503 and fails fast with retryAfterMs when all breakers are open", async () => {
    vi.useFakeTimers();
    try {
      const resilience = createAiGatewayResilienceController({ now: () => Date.now(), random: () => 0.5 });
      const err503 = () => new AiProviderFailureError({
        provider: "openrouter",
        failurePhase: "provider_response",
        providerHttpStatus: 503,
        direct: true,
      });
      const { provider, calls } = makeProvider({
        "aistar:gemini-4-neon": async function* () {
          yield* [];
          throw err503();
        },
        "aistar:gemini-3.1-pro": async function* () {
          yield* [];
          throw err503();
        },
      });
      const candidates = buildCandidates(provider, ["aistar:gemini-4-neon", "aistar:gemini-3.1-pro"]);

      const run1 = drain(streamAiGatewayChain({
        requestId: "r-all-fail",
        principal,
        page: { id: 1, label: "lora-1", platform: "fansly" },
        body: streamBody(),
        quota,
        requestMicroUsdLimit: 5_000_000,
        remainingMicroUsdBudget: 10_000_000,
        candidates,
        modelPinned: false,
        resilience,
        signal: new AbortController().signal,
        logger,
        onProviderAccount: vi.fn(),
        onProviderStop: vi.fn(),
        onProviderCacheWrites: vi.fn(),
        onOutcome: vi.fn(),
        random: () => 0.5,
      }));
      await vi.advanceTimersByTimeAsync(1_500);
      const res1 = await run1;
      expect(res1.error).toBeInstanceOf(AiProviderFailureError);
      // Neon tried once (non-last), 3.1 Pro tried twice (last hop jitter retry).
      expect(calls.map((c) => c.model)).toEqual([
        "aistar:gemini-4-neon",
        "aistar:gemini-3.1-pro",
        "aistar:gemini-3.1-pro",
      ]);

      // Next request sees all breakers open -> fails fast without touching provider, carrying retryAfterMs.
      const res2 = await drain(streamAiGatewayChain({
        requestId: "r-all-open",
        principal,
        page: { id: 1, label: "lora-1", platform: "fansly" },
        body: streamBody(),
        quota,
        requestMicroUsdLimit: 5_000_000,
        remainingMicroUsdBudget: 10_000_000,
        candidates,
        modelPinned: false,
        resilience,
        signal: new AbortController().signal,
        logger,
        onProviderAccount: vi.fn(),
        onProviderStop: vi.fn(),
        onProviderCacheWrites: vi.fn(),
        onOutcome: vi.fn(),
        random: () => 0.5,
      }));
      expect(calls).toHaveLength(3);
      const classified = normalizeProviderStreamFailure(res2.error);
      expect(classified.code).toBe("provider_unavailable");
      expect(classified.retryAfterMs).toBeGreaterThanOrEqual(25_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops same-vendor hops on 401/402 without opening model breakers and records vendorBillingEvents", async () => {
    const resilience = createAiGatewayResilienceController({ random: () => 0.5 });
    const { provider, calls } = makeProvider({
      "aistar:gemini-4-neon": async function* () {
        yield* [];
        throw new AiProviderFailureError({
          provider: "openrouter",
          failurePhase: "provider_response",
          providerHttpStatus: 402,
          direct: true,
        });
      },
      "aistar:claude-opus-5-5": async function* () {
        yield { type: "content_delta", text: "should not be called" };
      },
    });
    const candidates = buildCandidates(provider, ["aistar:gemini-4-neon", "aistar:claude-opus-5-5"]);
    let outcome!: AiGatewayChainOutcome;
    const res = await drain(streamAiGatewayChain({
      requestId: "r-402",
      principal,
      page: { id: 1, label: "lora-1", platform: "fansly" },
      body: streamBody(),
      quota,
      requestMicroUsdLimit: 5_000_000,
      remainingMicroUsdBudget: 10_000_000,
      candidates,
      modelPinned: false,
      resilience,
      signal: new AbortController().signal,
      logger,
      onProviderAccount: vi.fn(),
      onProviderStop: vi.fn(),
      onProviderCacheWrites: vi.fn(),
      onOutcome: (o) => {
        outcome = o;
      },
    }));
    expect(calls.map((c) => c.model)).toEqual(["aistar:gemini-4-neon"]);
    expect(normalizeProviderStreamFailure(res.error).code).toBe("provider_billing");
    expect(resilience.peekModel("aistar:gemini-4-neon")?.state).toBe("closed");
    expect(outcome.vendorBillingEvents).toHaveLength(1);
    expect(outcome.vendorBillingEvents[0]).toMatchObject({ vendor: "aistar", code: "provider_billing", httpStatus: 402 });
  });

  it("budgets the more expensive regional destination before allowing a global request with EU retry", () => {
    const model = "google:gemini-4-neon";
    const provider = createGoogleAiGatewayProvider({ apiKey: "test-key", projectId: "test-project", retryLocation: "eu" });
    const [candidate] = buildCandidates(provider, [model], { openrouterProvider: provider });
    const body = streamBody({ model });
    expect(candidate!.estimatedWorstCaseMicroUsd).toBe(estimateOpenrouterGatewayRequestCost(body, "eu").costMicroUsd);
    expect(candidate!.estimatedWorstCaseMicroUsd).toBeGreaterThan(estimateOpenrouterGatewayRequestCost(body).costMicroUsd);
  });

  it.each([
    { status: 429, after: null, second: 200, winner: "google", locations: ["eu", "global"] },
    { status: 429, after: "1", second: 429, winner: "aistar", locations: ["eu", "global"] },
    { status: 429, after: "6", second: 200, winner: "aistar", locations: ["eu"] },
    { status: 403, after: null, second: 200, winner: "aistar", locations: ["eu"] },
  ])("routes Google capacity failures within the existing retry budget: %j", async ({ status, after, second, winner, locations }) => {
    vi.useFakeTimers();
    try {
      const model = "google:gemini-4-neon";
      const backup = "aistar:glm-5.4";
      const urls: string[] = [];
      const google = createGoogleAiGatewayProvider({
        apiKey: "test-key", projectId: "test-project", location: "eu", retryLocation: "global",
        fetchImpl: async (url, init) => {
          urls.push(String(url));
          expect(init?.redirect).toBe("error");
          expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("test-key");
          const code = urls.length === 1 ? status : second;
          if (code !== 200) return Response.json({ error: {
            code, status: code === 429 ? "RESOURCE_EXHAUSTED" : "PERMISSION_DENIED",
            message: code === 429 ? "Resource exhausted." : "Access requires an eligible paid billing account.",
          } }, { status: code, headers: after ? { "retry-after": after } : {} });
          return new Response(`data: ${JSON.stringify({
            choices: [{ delta: { content: "OK" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 8, total_tokens: 11, completion_tokens: 1 },
          })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
        },
      });
      const { provider, calls } = makeProvider({
        [backup]: async function* () {
          yield { type: "content_delta", text: "backup" };
          yield usageFrame(30);
          yield { type: "done", stopReason: "stop" };
        },
      });
      const outcomes: AiGatewayChainOutcome[] = [];
      const resilience = createAiGatewayResilienceController();
      const run = drain(streamAiGatewayChain({
        requestId: "capacity", principal, page: { id: 1, label: "test", platform: "fansly" },
        body: streamBody({ model }), quota, requestMicroUsdLimit: 5_000_000, remainingMicroUsdBudget: 10_000_000,
        candidates: buildCandidates(provider, [model, backup], { openrouterProvider: google }), modelPinned: false,
        resilience, signal: new AbortController().signal, logger,
        onProviderAccount: vi.fn(), onProviderStop: vi.fn(), onProviderCacheWrites: vi.fn(),
        onOutcome: (outcome) => outcomes.push(outcome),
      }));
      await vi.advanceTimersByTimeAsync(2_100);
      const result = await run;
      expect(result.error).toBeNull();
      expect(result.frames.filter(f => f.type === "usage")).toHaveLength(1);
      expect(urls).toEqual(locations.map(loc => `https://${loc === "eu" ? "aiplatform.eu.rep" : "aiplatform"}.googleapis.com/v1/projects/test-project/locations/${loc}/endpoints/openapi/chat/completions`));
      expect(calls).toHaveLength(winner === "google" ? 0 : 1);
      const outcome = outcomes.at(-1)!;
      expect(outcome.servedCandidate.vendor).toBe(winner);
      expect(outcome.attempts.filter(a => a.vendor === "google").map(a => a.location)).toEqual(locations);
      expect(outcome.vendorBillingEvents).toEqual([]);
      if (second === 429) expect(resilience.peekModel(model)?.softFailures).toBe(1);
      if (winner === "google") {
        expect(outcome.servedCandidate.provider.location).toBe("global");
        expect(result.frames.find(f => f.type === "usage")).toMatchObject({ usage: { costMicroUsd: 69 } });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes a ready backup on unhinted Google 429s and backs off between single recovery probes", async () => {
    vi.useFakeTimers();
    try {
      const model = "google:gemini-4-neon";
      const backup = "aistar:glm-5.4";
      const fetchImpl = vi.fn(async () => Response.json({ error: {
        status: "RESOURCE_EXHAUSTED", message: "private details",
      } }, { status: 429 }));
      const google = createGoogleAiGatewayProvider({ projectId: "test-project", fetchImpl });
      const { provider } = makeProvider({
        [backup]: async function* () {
          yield { type: "content_delta", text: "backup" };
          yield usageFrame(30);
          yield { type: "done", stopReason: "stop" };
        },
      });
      const resilience = createAiGatewayResilienceController({ random: () => 0.5 });
      const candidates = buildCandidates(provider, [model, backup], { openrouterProvider: google });
      const run = async () => {
        let outcome!: AiGatewayChainOutcome;
        const pending = drain(streamAiGatewayChain({
          requestId: "capacity", principal, page: { id: 1, label: "test", platform: "fansly" },
          body: streamBody({ model }), quota, requestMicroUsdLimit: 5_000_000, remainingMicroUsdBudget: 10_000_000,
          candidates, modelPinned: false, resilience, signal: new AbortController().signal, logger,
          onProviderAccount: vi.fn(), onProviderStop: vi.fn(), onProviderCacheWrites: vi.fn(),
          onOutcome: value => { outcome = value; },
        }));
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(0);
        expect((await pending).error).toBeNull();
        expect(outcome.servedCandidate.model).toBe(backup);
        expect(JSON.stringify(outcome.attempts)).not.toContain("private details");
        return outcome.attempts[0];
      };
      expect(await run()).toMatchObject({
        httpStatus: 429, providerErrorCode: "RESOURCE_EXHAUSTED", retryAfterMs: null, location: "global",
      });
      expect(await run()).toMatchObject({ outcome: "skipped", reason: "vendor_rate_limited" });
      await vi.advanceTimersByTimeAsync(3_000);
      await run();
      await vi.advanceTimersByTimeAsync(3_000);
      await run();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await run()).toMatchObject({ outcome: "skipped", reason: "breaker_open" });
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(27_000);
      await run();
      expect(resilience.peekModel(model)?.openUntilMs).toBe(Date.now() + 60_000);
      expect(fetchImpl).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits and retries once on 429 with Retry-After <= 2s, and stops same vendor on Retry-After > 2s", async () => {
    vi.useFakeTimers();
    try {
      const resilience = createAiGatewayResilienceController({ now: () => Date.now(), random: () => 0.5 });
      const { provider, calls } = makeProvider({
        "aistar:gemini-4-neon": async function* (_input, callCount) {
          if (callCount === 1) {
            throw new AiProviderFailureError({
              provider: "openrouter",
              failurePhase: "provider_response",
              providerHttpStatus: 429,
              retryAfterHeader: "1",
              direct: true,
            });
          }
          yield { type: "content_delta", text: "recovered after 1s" };
          yield usageFrame(450, 900, 100);
          yield { type: "done", stopReason: "stop" };
        },
        "aistar:claude-opus-5-5": async function* () {
          yield { type: "content_delta", text: "unused" };
        },
      });
      const candidates = buildCandidates(provider, ["aistar:gemini-4-neon", "aistar:claude-opus-5-5"]);
      const runShort = drain(streamAiGatewayChain({
        requestId: "r-429-short",
        principal,
        page: { id: 1, label: "lora-1", platform: "fansly" },
        body: streamBody(),
        quota,
        requestMicroUsdLimit: 5_000_000,
        remainingMicroUsdBudget: 10_000_000,
        candidates,
        modelPinned: false,
        resilience,
        signal: new AbortController().signal,
        logger,
        onProviderAccount: vi.fn(),
        onProviderStop: vi.fn(),
        onProviderCacheWrites: vi.fn(),
        onOutcome: vi.fn(),
      }));
      await vi.advanceTimersByTimeAsync(1_200);
      const resShort = await runShort;
      expect(resShort.error).toBeNull();
      expect(calls.map((c) => c.model)).toEqual(["aistar:gemini-4-neon", "aistar:gemini-4-neon"]);

      // Long Retry-After (5s > 2s): does NOT wait, does NOT try same-vendor Opus, does NOT open model breaker.
      const res2 = createAiGatewayResilienceController({ now: () => Date.now(), random: () => 0.5 });
      const { provider: longProv, calls: longCalls } = makeProvider({
        "aistar:gemini-4-neon": async function* () {
          yield* [];
          throw new AiProviderFailureError({
            provider: "openrouter",
            failurePhase: "provider_response",
            providerHttpStatus: 429,
            retryAfterHeader: "5",
            direct: true,
          });
        },
        "aistar:claude-opus-5-5": async function* () {
          yield { type: "content_delta", text: "should not run" };
        },
      });
      const longResult = await drain(streamAiGatewayChain({
        requestId: "r-429-long",
        principal,
        page: { id: 1, label: "lora-1", platform: "fansly" },
        body: streamBody(),
        quota,
        requestMicroUsdLimit: 5_000_000,
        remainingMicroUsdBudget: 10_000_000,
        candidates: buildCandidates(longProv, ["aistar:gemini-4-neon", "aistar:claude-opus-5-5"]),
        modelPinned: false,
        resilience: res2,
        signal: new AbortController().signal,
        logger,
        onProviderAccount: vi.fn(),
        onProviderStop: vi.fn(),
        onProviderCacheWrites: vi.fn(),
        onOutcome: vi.fn(),
      }));
      expect(longCalls.map((c) => c.model)).toEqual(["aistar:gemini-4-neon"]);
      expect(normalizeProviderStreamFailure(longResult.error)).toMatchObject({
        code: "provider_rate_limited",
        retryAfterMs: 5_000,
      });
      expect(res2.peekModel("aistar:gemini-4-neon")?.state).toBe("closed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps indeterminate 504/524 fallbacks to at most 1 hop and accounts abandoned cost without negative splitSpendParts", async () => {
    // Cheaper primary (3.8-flash $0.09/M) fails with 504 (input estimate 180 uUSD), falls back to pricier Neon ($0.45/M).
    const { provider } = makeProvider({
      "aistar:gemini-3.8-flash": async function* () {
        yield usageFrame(180, 2_000, 0, true);
        throw new AiProviderFailureError({
          provider: "openrouter",
          failurePhase: "provider_response",
          providerHttpStatus: 504,
          direct: true,
        });
      },
      "aistar:gemini-4-neon": async function* () {
        yield { type: "content_delta", text: "served by neon" };
        // Neon served 1000 in + 100 out = 1100 * 0.45 = 495 uUSD
        yield usageFrame(495, 1_000, 100, false);
        yield { type: "done", stopReason: "stop" };
      },
    });
    const candidates = buildCandidates(provider, ["aistar:gemini-3.8-flash", "aistar:gemini-4-neon"]);
    const res = await drain(streamAiGatewayChain({
      requestId: "r-504-split",
      principal,
      page: { id: 1, label: "lora-1", platform: "fansly" },
      body: streamBody({ model: "aistar:gemini-3.8-flash" }),
      quota,
      requestMicroUsdLimit: 5_000_000,
      remainingMicroUsdBudget: 10_000_000,
      candidates,
      modelPinned: false,
      resilience: createAiGatewayResilienceController({ random: () => 0.5 }),
      signal: new AbortController().signal,
      logger,
      onProviderAccount: vi.fn(),
      onProviderStop: vi.fn(),
      onProviderCacheWrites: vi.fn(),
      onOutcome: vi.fn(),
    }));
    expect(res.error).toBeNull();
    const uFrame = res.frames.find((f) => f.type === "usage");
    expect(uFrame).toBeDefined();
    if (uFrame && uFrame.type === "usage") {
      // Tokens strictly from served Neon; abandoned Flash cost added only to costMicroUsd.
      expect(uFrame.usage).toEqual({
        inputTokens: 1_000,
        outputTokens: 100,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        costMicroUsd: 495 + 180,
        costApproximate: true,
      });
      const parts = splitSpendParts("aistar:gemini-4-neon", {
        calls: 1,
        costMicroUsd: uFrame.usage.costMicroUsd,
        approximateMicroUsd: uFrame.usage.costMicroUsd,
        regenerationCalls: 0,
        regenerationMicroUsd: 0,
        failedCalls: 0,
        failedMicroUsd: 0,
        inputTokens: uFrame.usage.inputTokens,
        outputTokens: uFrame.usage.outputTokens,
        cacheReadTokens: 0,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
        cacheWriteUnsplitTokens: 0,
      });
      expect(parts.otherMicroUsd).toBe(180);
      expect(parts.otherMicroUsd).toBeGreaterThanOrEqual(0);
    }

    // Two consecutive indeterminate hops (504 -> 524) MUST stop and NOT try hop 3.
    const { provider: doubleIndet, calls: indetCalls } = makeProvider({
      "aistar:gemini-4-neon": async function* () {
        yield usageFrame(300, 1000, 0, true);
        throw new AiProviderFailureError({
          provider: "openrouter",
          failurePhase: "provider_response",
          providerHttpStatus: 504,
          direct: true,
        });
      },
      "aistar:claude-opus-5-5": async function* () {
        yield usageFrame(120, 1000, 0, true);
        throw new AiProviderFailureError({
          provider: "openrouter",
          failurePhase: "provider_response",
          providerHttpStatus: 524,
          direct: true,
        });
      },
      "aistar:gemini-3.8-flash": async function* () {
        yield { type: "content_delta", text: "must not run" };
      },
    });
    const doubleRes = await drain(streamAiGatewayChain({
      requestId: "r-double-indet",
      principal,
      page: { id: 1, label: "lora-1", platform: "fansly" },
      body: streamBody(),
      quota,
      requestMicroUsdLimit: 5_000_000,
      remainingMicroUsdBudget: 10_000_000,
      candidates: buildCandidates(doubleIndet, [
        "aistar:gemini-4-neon",
        "aistar:claude-opus-5-5",
        "aistar:gemini-3.8-flash",
      ]),
      modelPinned: false,
      resilience: createAiGatewayResilienceController({ random: () => 0.5 }),
      signal: new AbortController().signal,
      logger,
      onProviderAccount: vi.fn(),
      onProviderStop: vi.fn(),
      onProviderCacheWrites: vi.fn(),
      onOutcome: vi.fn(),
    }));
    expect(doubleRes.error).toBeInstanceOf(AiProviderFailureError);
    expect(indetCalls.map((c) => c.model)).toEqual([
      "aistar:gemini-4-neon",
      "aistar:claude-opus-5-5",
    ]);
    // Accumulated abandoned cost (300 + 120) is emitted as a zero-token usage frame before throwing.
    expect(doubleRes.frames).toEqual([
      {
        type: "usage",
        providerResponseId: null,
        cacheHit: false,
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheWriteTokens: 0,
          cacheReadTokens: 0,
          costMicroUsd: 420,
          costApproximate: true,
        },
      },
    ]);
  });

  it("asks a silent model once more, and hands the request to the next model when it is silent twice", async () => {
    // AI STAR took the request and sends nothing: the adapter hears of the abort, charges the prompt and fails.
    async function* silentUntilAborted(input: AiGatewayProviderInput): AsyncGenerator<AiGatewayStreamFrame> {
      await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
      yield usageFrame(200, 4_000, 0, true);
      throw new AiProviderFailureError({
        provider: "openrouter",
        failurePhase: "provider_response",
        direct: true,
        cause: input.signal.reason,
      });
    }
    async function run(silentCalls: number) {
      const resilience = createAiGatewayResilienceController({ random: () => 0.5 });
      const { provider } = makeProvider({
        "aistar:glm-5.4": async function* (input, call) {
          if (call <= silentCalls) {
            yield* silentUntilAborted(input);
          }
          yield { type: "content_delta", text: "hey from glm" };
          yield usageFrame(40, 4_000, 20);
          yield { type: "done", stopReason: "stop" };
        },
        "aistar:deepseek-v4.1-flash-1214": async function* () {
          yield { type: "content_delta", text: "hey from deepseek" };
          yield usageFrame(10, 4_000, 20);
          yield { type: "done", stopReason: "stop" };
        },
      });
      const caller = new AbortController();
      let outcome!: AiGatewayChainOutcome;
      const res = await drain(streamAiGatewayChain({
        requestId: `r-silent-${silentCalls}`,
        principal,
        page: { id: 1, label: "lora-1", platform: "fansly" },
        body: streamBody({ model: "aistar:glm-5.4", reasoningEffort: "low" }),
        quota,
        requestMicroUsdLimit: 5_000_000,
        remainingMicroUsdBudget: 10_000_000,
        candidates: buildCandidates(provider, ["aistar:glm-5.4", "aistar:deepseek-v4.1-flash-1214"]),
        modelPinned: false,
        resilience,
        signal: caller.signal,
        logger,
        onProviderAccount: vi.fn(),
        onProviderStop: vi.fn(),
        onProviderCacheWrites: vi.fn(),
        onOutcome: (o) => {
          outcome = o;
        },
        random: () => 0.5,
        firstOutputTimeoutMs: (model) => (model === "aistar:glm-5.4" ? 20 : null),
      }));
      const usage = res.frames.find((frame) => frame.type === "usage");
      return {
        error: res.error,
        callerAborted: caller.signal.aborted,
        route: outcome.attempts.map((a) => [a.model, a.outcome, a.reason]),
        text: res.frames.flatMap((frame) => (frame.type === "content_delta" ? [frame.text] : [])).join(""),
        costMicroUsd: usage?.type === "usage" ? usage.usage.costMicroUsd : null,
        breaker: resilience.peekModel("aistar:glm-5.4"),
      };
    }

    // Silent once: the same model answers the second request, and what the abandoned prompt cost is kept.
    expect(await run(1)).toMatchObject({
      error: null,
      callerAborted: false,
      route: [
        ["aistar:glm-5.4", "failed", "first_output_timeout"],
        ["aistar:glm-5.4", "completed", undefined],
      ],
      text: "hey from glm",
      costMicroUsd: 240,
    });
    // Silent twice: the next model serves; one such request does not take the model out of rotation.
    expect(await run(2)).toMatchObject({
      error: null,
      callerAborted: false,
      route: [
        ["aistar:glm-5.4", "failed", "first_output_timeout"],
        ["aistar:glm-5.4", "failed", "first_output_timeout"],
        ["aistar:deepseek-v4.1-flash-1214", "completed", undefined],
      ],
      text: "hey from deepseek",
      costMicroUsd: 410,
      breaker: { state: "closed", softFailures: 1 },
    });

    // Only a request that answers at once has a window: a model that thinks first is silent while it thinks.
    expect(aiGatewayFirstOutputTimeoutMs("aistar:glm-5.4", "low")).toBe(9_500);
    expect(aiGatewayFirstOutputTimeoutMs("aistar:glm-5.4", "medium")).toBeNull();
    expect(aiGatewayFirstOutputTimeoutMs("aistar:gemini-4-neon", "low")).toBeNull();
  });

  it("never masks provider_usage_missing on served attempt with an earlier abandoned hop's estimate", async () => {
    const { provider } = makeProvider({
      "aistar:gemini-4-neon": async function* () {
        yield usageFrame(250, 500, 0, true);
        throw new AiProviderFailureError({
          provider: "openrouter",
          failurePhase: "provider_response",
          providerHttpStatus: 504,
          direct: true,
        });
      },
      "aistar:claude-opus-5-5": async function* () {
        yield { type: "content_delta", text: "partial without usage" };
        yield { type: "done", stopReason: "stop" };
      },
    });
    const res = await drain(streamAiGatewayChain({
      requestId: "r-usage-missing",
      principal,
      page: { id: 1, label: "lora-1", platform: "fansly" },
      body: streamBody(),
      quota,
      requestMicroUsdLimit: 5_000_000,
      remainingMicroUsdBudget: 10_000_000,
      candidates: buildCandidates(provider, ["aistar:gemini-4-neon", "aistar:claude-opus-5-5"]),
      modelPinned: false,
      resilience: createAiGatewayResilienceController({ random: () => 0.5 }),
      signal: new AbortController().signal,
      logger,
      onProviderAccount: vi.fn(),
      onProviderStop: vi.fn(),
      onProviderCacheWrites: vi.fn(),
      onOutcome: vi.fn(),
    }));
    expect(res.error).toBeNull();
    const consumer = new AiGatewayTerminalStreamConsumer();
    for (const frame of res.frames) {
      consumer.note(frame);
    }
    const finished = consumer.finish();
    expect(finished.usageMissing).toBe(true);
    expect(consumer.outcome).toBe("failed");
    expect(consumer.failureDetail?.errorCode).toBe("provider_usage_missing");
  });

  it("falls back on pre-output refusal without opening breaker, and fails closed on mid-stream refusal", async () => {
    const resilience = createAiGatewayResilienceController({ random: () => 0.5 });
    const { provider } = makeProvider({
      "aistar:claude-opus-5-5": async function* (input) {
        input.onProviderStop?.({ fallbackModel: null, refusalCategory: "refusal" });
        yield usageFrame(180, 1000, 10);
        yield { type: "done", stopReason: "refusal" };
      },
      "aistar:gemini-3.8-flash": async function* () {
        yield { type: "content_delta", text: "clean answer" };
        yield usageFrame(99, 1000, 100);
        yield { type: "done", stopReason: "stop" };
      },
    });
    const onStop = vi.fn();
    const res = await drain(streamAiGatewayChain({
      requestId: "r-refusal-pre",
      principal,
      page: { id: 1, label: "lora-1", platform: "fansly" },
      body: streamBody({ model: "aistar:claude-opus-5-5" }),
      quota,
      requestMicroUsdLimit: 5_000_000,
      remainingMicroUsdBudget: 10_000_000,
      candidates: buildCandidates(provider, ["aistar:claude-opus-5-5", "aistar:gemini-3.8-flash"]),
      modelPinned: false,
      resilience,
      signal: new AbortController().signal,
      logger,
      onProviderAccount: vi.fn(),
      onProviderStop: onStop,
      onProviderCacheWrites: vi.fn(),
      onOutcome: vi.fn(),
    }));
    expect(res.error).toBeNull();
    // Opus breaker stays closed (content refusal is not a provider outage).
    expect(resilience.peekModel("aistar:claude-opus-5-5")?.state).toBe("closed");
    // Isolated callback: refused Opus's onProviderStop did not leak onto Flash's success.
    expect(onStop).not.toHaveBeenCalled();
    expect(res.frames.some((f) => f.type === "content_delta" && f.text === "clean answer")).toBe(true);

    // Mid-stream refusal MUST NOT fall back.
    const { provider: midProvider, calls: midCalls } = makeProvider({
      "aistar:claude-opus-5-5": async function* (input) {
        yield { type: "content_delta", text: "started answering..." };
        input.onProviderStop?.({ fallbackModel: null, refusalCategory: "refusal" });
        yield usageFrame(200, 1000, 50);
        yield { type: "done", stopReason: "refusal" };
      },
      "aistar:gemini-3.8-flash": async function* () {
        yield { type: "content_delta", text: "must not run" };
      },
    });
    const midRes = await drain(streamAiGatewayChain({
      requestId: "r-refusal-mid",
      principal,
      page: { id: 1, label: "lora-1", platform: "fansly" },
      body: streamBody({ model: "aistar:claude-opus-5-5" }),
      quota,
      requestMicroUsdLimit: 5_000_000,
      remainingMicroUsdBudget: 10_000_000,
      candidates: buildCandidates(midProvider, ["aistar:claude-opus-5-5", "aistar:gemini-3.8-flash"]),
      modelPinned: false,
      resilience,
      signal: new AbortController().signal,
      logger,
      onProviderAccount: vi.fn(),
      onProviderStop: vi.fn(),
      onProviderCacheWrites: vi.fn(),
      onOutcome: vi.fn(),
    }));
    expect(midCalls.map((c) => c.model)).toEqual(["aistar:claude-opus-5-5"]);
    const consumer = new AiGatewayTerminalStreamConsumer();
    for (const f of midRes.frames) consumer.note(f);
    consumer.finish();
    expect(consumer.outcome).toBe("failed");
    expect(consumer.failureDetail?.errorCode).toBe("provider_refused");
  });

  it("stops immediately on HTTP 400 without falling back or tripping breakers", async () => {
    const resilience = createAiGatewayResilienceController({ random: () => 0.5 });
    const { provider, calls } = makeProvider({
      "aistar:gemini-4-neon": async function* () {
        yield* [];
        throw new AiProviderFailureError({
          provider: "openrouter",
          failurePhase: "provider_response",
          providerHttpStatus: 400,
          providerErrorMessage: "bad payload",
          direct: true,
        });
      },
      "aistar:claude-opus-5-5": async function* () {
        yield { type: "content_delta", text: "should not run" };
      },
    });
    const res = await drain(streamAiGatewayChain({
      requestId: "r-400",
      principal,
      page: { id: 1, label: "lora-1", platform: "fansly" },
      body: streamBody(),
      quota,
      requestMicroUsdLimit: 5_000_000,
      remainingMicroUsdBudget: 10_000_000,
      candidates: buildCandidates(provider, ["aistar:gemini-4-neon", "aistar:claude-opus-5-5"]),
      modelPinned: false,
      resilience,
      signal: new AbortController().signal,
      logger,
      onProviderAccount: vi.fn(),
      onProviderStop: vi.fn(),
      onProviderCacheWrites: vi.fn(),
      onOutcome: vi.fn(),
    }));
    expect(res.error).toBeInstanceOf(AiProviderFailureError);
    expect(calls.map((c) => c.model)).toEqual(["aistar:gemini-4-neon"]);
    expect(resilience.peekModel("aistar:gemini-4-neon")?.state).toBe("closed");
  });

  it("enforces the cap when Neon recovers between the GLM reservation and the first call", async () => {
    const model = "google:gemini-4-neon";
    const backup = "aistar:glm-5.4";
    const { provider, calls } = makeProvider({
      [model]: async function* () {
        yield { type: "content_delta", text: "over cap" };
        yield usageFrame(100);
        yield { type: "done", stopReason: "stop" };
      },
      [backup]: async function* () {
        yield { type: "content_delta", text: "within cap" };
        yield usageFrame(30);
        yield { type: "done", stopReason: "stop" };
      },
    });
    const candidates = buildCandidates(provider, [model, backup], { openrouterProvider: provider });
    let time = 0;
    const resilience = createAiGatewayResilienceController({ now: () => time, random: () => 0.5 });
    resilience.recordVendorBillingOrAuth("google", "provider_billing");
    const admitted = selectInitialMetaCandidate(candidates, resilience, false, time);
    expect(admitted.model).toBe(backup);
    const cap = admitted.estimatedWorstCaseMicroUsd;
    expect(candidates[0]!.estimatedWorstCaseMicroUsd).toBeGreaterThan(cap);
    time += 31_000;
    expect(resilience.peekEligibility(model, "google").allowed).toBe(true);
    const result = await drain(streamAiGatewayChain({
      requestId: "budget-recovery", principal, page: { id: 1, label: "test", platform: "fansly" },
      body: streamBody({ model }), quota, requestMicroUsdLimit: cap, remainingMicroUsdBudget: 10_000_000,
      candidates, modelPinned: false, resilience, now: () => time, signal: new AbortController().signal, logger,
      onProviderAccount: vi.fn(), onProviderStop: vi.fn(), onProviderCacheWrites: vi.fn(), onOutcome: vi.fn(),
    }));
    expect(result.error).toBeNull();
    expect(calls.map(c => c.model)).toEqual([backup]);
  });

  it("skips a fallback candidate that exceeds the per-request cost ceiling", async () => {
    // Primary 3.8-flash ($0.09/M) fails 503; fallback Neon ($0.45/M) exceeds tight requestMicroUsdLimit -> skipped; 3.1-pro ($0.09/M) runs.
    const { provider, calls } = makeProvider({
      "aistar:gemini-3.8-flash": async function* () {
        yield* [];
        throw new AiProviderFailureError({
          provider: "openrouter",
          failurePhase: "provider_response",
          providerHttpStatus: 503,
          direct: true,
        });
      },
      "aistar:gemini-4-neon": async function* () {
        yield { type: "content_delta", text: "too expensive" };
      },
      "aistar:gemini-3.1-pro": async function* () {
        yield { type: "content_delta", text: "within budget" };
        yield usageFrame(100, 1000, 100);
        yield { type: "done", stopReason: "stop" };
      },
    });
    const candidates = buildCandidates(provider, [
      "aistar:gemini-3.8-flash",
      "aistar:gemini-4-neon",
      "aistar:gemini-3.1-pro",
    ]);
    // Set limit between 3.8-flash/3.1-pro worst case and Neon worst case.
    const flashCost = candidates[0]!.estimatedWorstCaseMicroUsd;
    const neonCost = candidates[1]!.estimatedWorstCaseMicroUsd;
    expect(neonCost).toBeGreaterThan(flashCost);

    let outcome!: AiGatewayChainOutcome;
    const res = await drain(streamAiGatewayChain({
      requestId: "r-budget",
      principal,
      page: { id: 1, label: "lora-1", platform: "fansly" },
      body: streamBody({ model: "aistar:gemini-3.8-flash" }),
      quota,
      requestMicroUsdLimit: Math.floor((flashCost + neonCost) / 2),
      remainingMicroUsdBudget: 10_000_000,
      candidates,
      modelPinned: false,
      resilience: createAiGatewayResilienceController({ random: () => 0.5 }),
      signal: new AbortController().signal,
      logger,
      onProviderAccount: vi.fn(),
      onProviderStop: vi.fn(),
      onProviderCacheWrites: vi.fn(),
      onOutcome: (o) => {
        outcome = o;
      },
    }));
    expect(res.error).toBeNull();
    expect(calls.map((c) => c.model)).toEqual(["aistar:gemini-3.8-flash", "aistar:gemini-3.1-pro"]);
    expect(outcome.attempts.find((a) => a.model === "aistar:gemini-4-neon")).toMatchObject({
      outcome: "skipped",
      reason: "budget_exceeded",
    });
  });
});
