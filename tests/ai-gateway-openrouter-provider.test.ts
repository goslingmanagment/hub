import { describe, expect, it, vi } from "vitest";

import type { AiGatewayStreamFrame } from "@agency_hub_core/contracts";
import { aiProviderFailureLogFields, classifyAiProviderFailureForFallback, normalizeProviderStreamFailure } from "@agency_hub_core/shared";

import {
  selectAiGatewayProvider,
  type AiGatewayProviderInput,
} from "../apps/runtime/src/services/ai-gateway.ts";
import {
  aiGatewayFirstOutputTimeoutMs,
  buildDirectGatewayStreamRequest,
  buildOpenrouterGatewayStreamRequest,
  createAistarAiGatewayProvider,
  createGoogleAiGatewayProvider,
  createOpenrouterAiGatewayProvider,
  estimateOpenrouterGatewayRequestCost,
  openrouterGatewayRequestEffort,
  openrouterPageSessionId,
  requiresOpenrouterThinking,
  resolveAistarCompletionsUrl,
  resolveOpenrouterGatewayEffort,
} from "../apps/runtime/src/services/ai-gateway-openrouter-provider.ts";
import { estimateAiGatewayUsageCost } from "../apps/runtime/src/services/ai-gateway-pricing.ts";

function gatewayBody(
  overrides: Partial<AiGatewayProviderInput["body"]> = {},
): AiGatewayProviderInput["body"] {
  return {
    clientRequestId: "11111111-1111-4111-8111-111111111111",
    feature: "fast-reply",
    pageLabel: "lora-of",
    platform: "onlyfans",
    platformUserId: "fan-1",
    model: "openrouter:google/gemini-4-neon",
    reasoningEffort: "medium",
    isRegeneration: false,
    prompt: {
      // Blocks carry their own separators, as the prompt builder makes them.
      systemBlocks: [
        { text: "System persona\n\n", cache: "1h" },
        { text: "Style rules", cache: "none" },
      ],
      userBlocks: [
        { text: "Transcript prefix\n\n", cache: "5m" },
        { text: "Now: reply", cache: "none" },
      ],
    },
    ...overrides,
  };
}

function providerInput(
  overrides: Partial<AiGatewayProviderInput> = {},
): AiGatewayProviderInput {
  return {
    requestId: "req-or-1",
    principal: {
      authMethod: "device_token",
      user: {
        id: 7,
        username: "chatter",
        role: "chatter",
        mustChangePassword: false,
        assignedPages: [],
      },
      assignedPageIds: [11],
    },
    page: {
      id: 11,
      label: "lora-of",
      platform: "onlyfans",
      proxy: {
        url: "socks5://proxy.example:1080",
        username: "proxy-user",
        password: "proxy-pass",
      },
      egressKey: "socks5://proxy.example:1080",
    },
    body: gatewayBody(),
    quota: {
      accepted: true,
      remainingRequestsToday: null,
      remainingMicroUsdToday: 5_000_000,
    },
    signal: new AbortController().signal,
    ...overrides,
  };
}

/** An SSE body as OpenRouter writes it: each event ends with a blank line. */
function sseResponse(events: string[], status = 200, headers: Record<string, string> = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`${event}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(body, { status, headers });
}

/** A raw byte stream, split wherever the test says. */
function bytesResponse(chunks: Uint8Array[]) {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }), { status: 200 });
}

function data(event: unknown) {
  return `data: ${JSON.stringify(event)}`;
}

function errorResponse(status: number, error: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify({ error }), { status, headers });
}

async function collect(stream: AsyncIterable<AiGatewayStreamFrame>) {
  const frames: AiGatewayStreamFrame[] = [];
  for await (const frame of stream) {
    frames.push(frame);
  }
  return frames;
}

/** Runs a stream that must fail: the frames it sent first, and the failure. */
async function collectFailure(stream: AsyncIterable<AiGatewayStreamFrame>) {
  const frames: AiGatewayStreamFrame[] = [];
  try {
    for await (const frame of stream) {
      frames.push(frame);
    }
  } catch (error) {
    return { frames, error };
  }
  throw new Error("the stream was expected to fail");
}

const PROMPT_CHARS = "System persona\n\n".length + "Style rules".length + "Transcript prefix\n\n".length + "Now: reply".length;

describe("OpenRouter gateway request builder (GLM 5.4)", () => {
  it.each([
    ["off", "low"],
    ["low", "low"],
    ["medium", "high"],
    ["high", "high"],
    ["max", "max"],
  ] as const)("maps %s to a supported effort (%s) and budgets room to reason", (reasoningEffort, effort) => {
    const body = gatewayBody({ model: "openrouter:z-ai/glm-5.4", reasoningEffort });
    const request = buildOpenrouterGatewayStreamRequest(body);
    expect(request).toMatchObject({
      model: "z-ai/glm-5.4",
      reasoning: { effort },
      stream: true,
    });
    expect(request).not.toHaveProperty("temperature");
    expect(request).not.toHaveProperty("provider");
    expect(request.max_tokens).toBeGreaterThan(1_000);
    expect(openrouterGatewayRequestEffort(request)).toBe(effort);
    expect(estimateOpenrouterGatewayRequestCost(body).costMicroUsd).toBeGreaterThan(request.max_tokens * 4.4);
  });

  it("uses low effort when disabling adaptive thinking on a mandatory model", () => {
    expect(resolveOpenrouterGatewayEffort("openrouter:z-ai/glm-5.4", "max", true)).toBe("low");
  });
});

describe("OpenRouter gateway request builder (Gemini 4)", () => {
  it("recognizes mandatory-thinking OpenRouter models by gateway or provider ID", () => {
    expect(requiresOpenrouterThinking("openrouter:google/gemini-4-argon")).toBe(true);
    expect(requiresOpenrouterThinking("google/gemini-4-argon")).toBe(true);
    expect(requiresOpenrouterThinking("openrouter:google/gemini-4-neon")).toBe(true);
    expect(requiresOpenrouterThinking("google/gemini-4-neon")).toBe(true);
    expect(requiresOpenrouterThinking("openrouter:google/gemini-4-hydrogen")).toBe(true);
    expect(requiresOpenrouterThinking("google/gemini-4-hydrogen")).toBe(true);
    expect(requiresOpenrouterThinking("openrouter:anthropic/claude-opus-5.5")).toBe(true);
    expect(requiresOpenrouterThinking("openrouter:anthropic/claude-sonnet-5.5")).toBe(true);
    expect(requiresOpenrouterThinking("anthropic:claude-opus-5-5")).toBe(false);
  });

  it("builds Gemini 4 Neon requests with thinking headroom, mapped effort, no temperature, sticky session_id and AI Studio first", () => {
    const request = buildOpenrouterGatewayStreamRequest(
      gatewayBody({ feature: "fast-reply", reasoningEffort: "medium" }),
      { sessionId: openrouterPageSessionId(11) },
    );

    expect(request).toEqual({
      model: "google/gemini-4-neon",
      stream: true,
      max_tokens: 8000,
      reasoning: { effort: "medium" },
      messages: [
        // Joined as the builder flattens them: no separator added.
        { role: "system", content: "System persona\n\nStyle rules" },
        { role: "user", content: "Transcript prefix\n\nNow: reply" },
      ],
      usage: { include: true },
      session_id: "hub:page:11",
      provider: { order: ["google-ai-studio", "google-vertex"], allow_fallbacks: true },
    });
    expect("temperature" in request).toBe(false);
    expect(openrouterGatewayRequestEffort(request)).toBe("medium");
  });

  it("routes only Gemini through the Google provider order", () => {
    const claude = buildOpenrouterGatewayStreamRequest(gatewayBody({ model: "openrouter:anthropic/claude-opus-5.5" }));
    expect(claude).not.toHaveProperty("provider");
    const argon = buildOpenrouterGatewayStreamRequest(gatewayBody({ model: "openrouter:google/gemini-4-argon" }));
    expect(argon.provider).toEqual({ order: ["google-ai-studio", "google-vertex"], allow_fallbacks: true });
  });

  it("maps off and disableAdaptiveThinking to low effort (never omits reasoning)", () => {
    const offReq = buildOpenrouterGatewayStreamRequest(gatewayBody({ reasoningEffort: "off" }));
    expect(offReq.reasoning).toEqual({ effort: "low" });
    expect(openrouterGatewayRequestEffort(offReq)).toBe("low");

    const disabledReq = buildOpenrouterGatewayStreamRequest(
      gatewayBody({ feature: "fan-summary", reasoningEffort: "high", maxTokens: 4096 }),
      { disableAdaptiveThinking: true },
    );
    expect(disabledReq.max_tokens).toBe(4096);
    expect(disabledReq.reasoning).toEqual({ effort: "low" });
    expect(openrouterGatewayRequestEffort(disabledReq)).toBe("low");
  });

  it.each([
    ["openrouter:google/gemini-4-argon", "high"],
    ["openrouter:google/gemini-4-neon", "xhigh"],
    ["openrouter:google/gemini-4-hydrogen", "xhigh"],
    ["openrouter:anthropic/claude-opus-5.5", "max"],
    ["openrouter:anthropic/claude-sonnet-5.5", "max"],
  ] as const)("maps max on %s to its own top effort (%s)", (model, effort) => {
    const request = buildOpenrouterGatewayStreamRequest(gatewayBody({ model, reasoningEffort: "max" }));
    expect(request.reasoning).toEqual({ effort });
    // The ledger's effort comes from the same mapping, without building the request.
    expect(resolveOpenrouterGatewayEffort(model, "max")).toBe(effort);
  });

  it("resolves the ledger's effort without a request: low for off, null for a model that does not think", () => {
    expect(resolveOpenrouterGatewayEffort("openrouter:google/gemini-4-argon", "off")).toBe("low");
    expect(resolveOpenrouterGatewayEffort("google/gemini-4-argon", "high", true)).toBe("low");
    expect(resolveOpenrouterGatewayEffort("openrouter:x-ai/grok-4.3", "high")).toBeNull();
  });

  it("attaches remote URLs and inline JPEG photos after user text blocks", () => {
    const request = buildOpenrouterGatewayStreamRequest(
      gatewayBody({
        prompt: {
          systemBlocks: [{ text: "Sys", cache: "1h" }],
          userBlocks: [{ text: "User", cache: "none" }],
          images: [{ url: "https://cdn.example/avatar.jpg" }],
        },
        inlineImages: [
          { mediaType: "image/jpeg", data: "QUJD", width: 280, height: 280, sha256: "abc" },
        ],
      }),
    );

    expect(request.messages[1]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "User" },
        { type: "image_url", image_url: { url: "https://cdn.example/avatar.jpg" } },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJD" } },
      ],
    });
  });

  it("preserves explicit cache_control blocks for OpenRouter Claude 5.5 models and tracks cache_write_tokens", async () => {
    const req = buildOpenrouterGatewayStreamRequest(
      gatewayBody({ model: "openrouter:anthropic/claude-opus-5.5", reasoningEffort: "medium" }),
      { sessionId: openrouterPageSessionId(11) },
    );
    expect(req.messages).toEqual([
      {
        role: "system",
        content: [
          { type: "text", text: "System persona\n\n", cache_control: { type: "ephemeral", ttl: "1h" } },
          { type: "text", text: "Style rules" },
        ],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "Transcript prefix\n\n", cache_control: { type: "ephemeral" } },
          { type: "text", text: "Now: reply" },
        ],
      },
    ]);

    let cacheSplit: unknown = "unset";
    const provider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => sseResponse([
        data({ id: "gen-cl", choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] }),
        data({
          id: "gen-cl",
          choices: [],
          usage: {
            prompt_tokens: 10_000,
            completion_tokens: 100,
            prompt_tokens_details: { cached_tokens: 6_000, cache_write_tokens: 2_000 },
            cost: 0.0212,
          },
        }),
        "data: [DONE]",
      ]),
    });

    const frames = await collect(provider.stream(providerInput({
      body: gatewayBody({ model: "openrouter:anthropic/claude-opus-5.5" }),
      onProviderCacheWrites: (split) => { cacheSplit = split; },
    })));
    expect(cacheSplit).toBeNull();
    expect(frames.find((frame) => frame.type === "usage")).toEqual({
      type: "usage",
      providerResponseId: "gen-cl",
      cacheHit: true,
      usage: {
        inputTokens: 2_000,
        outputTokens: 100,
        cacheWriteTokens: 2_000,
        cacheReadTokens: 6_000,
        costMicroUsd: 21_200,
        costApproximate: false,
      },
    });
  });

  it("estimates conservative preflight cost using thinking max_tokens headroom", () => {
    const estimate = estimateOpenrouterGatewayRequestCost(gatewayBody({
      feature: "fast-reply",
      model: "openrouter:google/gemini-4-neon",
    }));
    expect(estimate.provider).toBe("openrouter");
    expect(estimate.providerModelId).toBe("google/gemini-4-neon");
    expect(estimate.costApproximate).toBe(true);
    // 8000 output tokens at $15/M = 120_000 micro-USD plus small input.
    expect(estimate.costMicroUsd).toBeGreaterThan(120_000);
  });

  it("prices Claude 5.5's cold cache: the whole prefix up to each breakpoint at its TTL's write rate", () => {
    const body = gatewayBody({
      model: "openrouter:anthropic/claude-opus-5.5",
      maxTokens: 1,
      prompt: {
        systemBlocks: [
          { text: "p".repeat(4000), cache: "none" },
          { text: "s".repeat(40_000), cache: "1h" },
        ],
        userBlocks: [
          { text: "c".repeat(8000), cache: "none" },
          { text: "t".repeat(4000), cache: "5m" },
          { text: "q".repeat(400), cache: "none" },
        ],
      },
    });
    // 1000 + 10_000 tokens through the 1h breakpoint, 2000 + 1000 through
    // the 5m one, 100 after it, 1 out.
    expect(estimateOpenrouterGatewayRequestCost(body)).toEqual({
      ...estimateAiGatewayUsageCost("openrouter:anthropic/claude-opus-5.5", {
        inputTokens: 100,
        outputTokens: 1,
        cacheWriteTokens: 14_000,
        cacheReadTokens: 0,
        cacheWrite5mTokens: 3_000,
        cacheWrite1hTokens: 11_000,
      }),
      costApproximate: true,
    });
  });
});

describe("Google Cloud Gemini direct billing and routing", () => {
  const model = "google:gemini-4-neon";
  const request = () => providerInput({
    body: gatewayBody({ model, reasoningEffort: "off" }),
    page: { ...providerInput().page, proxy: null, egressKey: "direct" },
  });

  it.each([
    ["global", "aiplatform.googleapis.com", 750],
    ["eu", "aiplatform.eu.rep.googleapis.com", 825],
    ["us", "aiplatform.us.rep.googleapis.com", 825],
  ] as const)("isolates the key and prices uncached, cached and generated tokens in %s", async (location, host, price) => {
    const google = createGoogleAiGatewayProvider({
      apiKey: "google-test",
      projectId: "test-project",
      ...(location === "global" ? {} : { location }),
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe(`https://${host}/v1/projects/test-project/locations/${location}/endpoints/openapi/chat/completions`);
        expect(init?.redirect).toBe("error");
        expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("google-test");
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        const body = JSON.parse(String(init?.body));
        expect(body).toMatchObject({ model: "google/gemini-4-neon", reasoning_effort: "low", stream: true });
        expect(body).not.toHaveProperty("provider");
        expect(body).not.toHaveProperty("session_id");
        return sseResponse([
          data({ id: "answer", choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] }),
          data({ choices: [], usage: {
            prompt_tokens: 1100, prompt_tokens_details: { cached_tokens: 1000 },
            completion_tokens: 4, completion_tokens_details: { reasoning_tokens: 16 }, total_tokens: 1120, cost: 0,
          } }),
          "data: [DONE]",
        ]);
      },
    });
    const app = { aiGatewayProvider: undefined, aiGatewayOpenrouterProvider: createOpenrouterAiGatewayProvider({ apiKey: "unused" }) };
    expect(selectAiGatewayProvider(app, model)).toBeUndefined();
    expect(selectAiGatewayProvider({ ...app, aiGatewayGoogleProvider: google }, model)).toBe(google);
    const frames = await collect(google.stream(request()));
    expect(frames).toMatchObject([
      { type: "content_delta", text: "OK" },
      { type: "usage", usage: { inputTokens: 100, cacheReadTokens: 1000, outputTokens: 20, costMicroUsd: price, costApproximate: true } },
      { type: "done", stopReason: "stop" },
    ]);
    await expect(collect(google.stream(providerInput()))).rejects.toThrow("provider do not match");
  });

  it("does not construct a request for a non-Google destination, including on retry", () => {
    const options = { projectId: "test-project", apiKey: "test-key" };
    const invalid = "invalid.example/path" as "eu";
    expect(() => createGoogleAiGatewayProvider({ ...options, location: invalid })).toThrow("location");
    expect(() => createGoogleAiGatewayProvider({ ...options, retryLocation: invalid })).toThrow("location");
  });

  it.each([
    { completion_tokens: 2, total_tokens: 65 },
    { completion_tokens: 20, total_tokens: 65 },
    { completion_tokens: 2 },
  ])("counts reasoning only once for a Google stream with %j", async (counters) => {
    const google = createGoogleAiGatewayProvider({
      projectId: "test-project",
      fetchImpl: async () => sseResponse([data({
        choices: [{ delta: { content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 45, completion_tokens_details: { reasoning_tokens: 18 }, ...counters },
      }), "data: [DONE]"]),
    });
    const usage = (await collect(google.stream(request()))).find((frame) => frame.type === "usage");
    expect(usage).toMatchObject({ usage: { inputTokens: 45, outputTokens: 20, costMicroUsd: 435 } });
  });

  it.each([503, 504, 524])("never charges a rejected short Google request (HTTP %i)", async (status) => {
    const google = createGoogleAiGatewayProvider({
      projectId: "test-project",
      fetchImpl: async () => errorResponse(status, { code: status, status: "DEADLINE_EXCEEDED" }),
    });
    const { error, frames } = await collectFailure(google.stream({ ...request(), disableRetries: true }));
    expect(error).toMatchObject({ providerHttpStatus: status, unbilledResponse: true });
    expect(frames).toEqual([]);
  });

  it("does not price Google by a foreign cost field or lose counters to a partial trailer", async () => {
    const google = (usage: unknown[]) => createGoogleAiGatewayProvider({
      projectId: "test-project",
      fetchImpl: async () => sseResponse([
        data({ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] }),
        ...usage.map(item => data({ choices: [], usage: item })),
        "data: [DONE]",
      ]),
    });
    const counters = { prompt_tokens: 45, total_tokens: 65 };
    const complete = await collect(google([counters, { prompt_tokens: 45 }, { cost: 0 }]).stream(request()));
    expect(complete.find(f => f.type === "usage")).toMatchObject({ usage: { costMicroUsd: 435 } });
    const missing = await collect(google([{ cost: 0 }]).stream(request()));
    expect(missing.find(f => f.type === "usage")).toBeUndefined();
  });

  it("keeps a model eligibility denial out of the account-wide billing gate", async () => {
    const provider = createGoogleAiGatewayProvider({
      projectId: "test-project",
      fetchImpl: async () => errorResponse(403, {
        code: 403, status: "PERMISSION_DENIED",
        message: "Access requires an eligible paid billing account in a supported region.",
      }),
    });
    const { error } = await collectFailure(provider.stream(request()));
    expect(normalizeProviderStreamFailure(error).code).toBe("provider_unavailable");
    expect(classifyAiProviderFailureForFallback(error)).toMatchObject({
      action: "fallback_model", reason: "model_access_denied", retryOnLastHop: false,
    });
  });

  it.each([
    ["BILLING_DISABLED", "provider_billing"],
    ["IAM_PERMISSION_DENIED", "provider_auth"],
    ["SERVICE_DISABLED", "provider_auth"],
    ["CONSUMER_SUSPENDED", "provider_auth"],
    ["ACCESS_TOKEN_SCOPE_INSUFFICIENT", "provider_auth"],
    ["API_KEY_SERVICE_BLOCKED", "provider_auth"],
  ])("recognizes %s without retaining Google diagnostic text", async (reason, code) => {
    const provider = createGoogleAiGatewayProvider({
      projectId: "test-project",
      fetchImpl: async () => new Response(JSON.stringify([{ error: {
        code: 403, status: "PERMISSION_DENIED", message: "private details", details: [{ reason }],
      } }]), { status: 403 }),
    });
    const { error, frames } = await collectFailure(provider.stream(request()));
    expect(frames).toEqual([]);
    expect(normalizeProviderStreamFailure(error).code).toBe(code);
    expect(error).toMatchObject({ direct: true, providerErrorMessage: null });
  });
});

describe("OpenRouter gateway provider stream", () => {
  it("streams reasoning, text, sticky session header, cached usage and OpenRouter reported cost", async () => {
    let seenUrl = "";
    let seenHeaders: Record<string, string> = {};
    let seenBody: Record<string, unknown> = {};
    let cacheSplit: unknown;

    const provider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async (url, init) => {
        seenUrl = String(url);
        seenHeaders = (init?.headers ?? {}) as Record<string, string>;
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return sseResponse([
          ": OPENROUTER PROCESSING",
          data({ id: "gen-1", choices: [{ delta: { reasoning: "thinking..." } }] }),
          data({ id: "gen-1", choices: [{ delta: { reasoning_details: [{ type: "reasoning.summary", summary: " more" }] } }] }),
          data({ id: "gen-1", choices: [{ delta: { content: "hey " } }] }),
          data({ id: "gen-1", choices: [{ delta: { content: "babe" }, finish_reason: "stop" }] }),
          data({
            id: "gen-1",
            choices: [],
            usage: {
              prompt_tokens: 10_000,
              completion_tokens: 200,
              prompt_tokens_details: { cached_tokens: 8_000 },
              cost: 0.0102,
            },
          }),
          "data: [DONE]",
        ]);
      },
    });

    const frames = await collect(provider.stream(providerInput({
      onProviderCacheWrites: (split) => { cacheSplit = split; },
    })));

    expect(seenUrl).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(seenHeaders["authorization"]).toBe("Bearer sk-or-test");
    expect(seenHeaders["x-session-id"]).toBe("hub:page:11");
    expect(seenBody["session_id"]).toBe("hub:page:11");
    expect(seenBody["reasoning"]).toEqual({ effort: "medium" });
    expect(cacheSplit).toEqual({ cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 });
    expect(frames).toEqual([
      { type: "reasoning_delta", text: "thinking..." },
      { type: "reasoning_delta", text: " more" },
      { type: "content_delta", text: "hey " },
      { type: "content_delta", text: "babe" },
      {
        type: "usage",
        providerResponseId: "gen-1",
        cacheHit: true,
        usage: {
          inputTokens: 2_000,
          outputTokens: 200,
          cacheWriteTokens: 0,
          cacheReadTokens: 8_000,
          costMicroUsd: 10_200,
          costApproximate: false,
        },
      },
      { type: "done", stopReason: "stop" },
    ]);
  });

  it("falls back to catalog pricing, marked approximate, when OpenRouter omits usage.cost", async () => {
    const provider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => sseResponse([
        data({ id: "gen-2", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }),
        data({
          id: "gen-2",
          choices: [],
          usage: {
            prompt_tokens: 5_000,
            completion_tokens: 100,
            prompt_tokens_details: { cached_tokens: 4_000 },
          },
        }),
        "data: [DONE]",
      ]),
    });

    const frames = await collect(provider.stream(providerInput({
      body: gatewayBody({ model: "openrouter:google/gemini-4-hydrogen" }),
    })));
    const usage = frames.find((frame) => frame.type === "usage");
    // 1000 × 1.5 + 4000 × 0.075 + 100 × 7.5 = 1500 + 300 + 750 = 2550 micro-USD.
    expect(usage).toEqual({
      type: "usage",
      providerResponseId: "gen-2",
      cacheHit: true,
      usage: {
        inputTokens: 1_000,
        outputTokens: 100,
        cacheWriteTokens: 0,
        cacheReadTokens: 4_000,
        costMicroUsd: 2_550,
        costApproximate: true,
      },
    });
  });

  it("takes OpenRouter's zero charge (Zero Completion Insurance) as the price, tokens and all", async () => {
    const provider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => sseResponse([
        data({ id: "gen-zero", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }),
        data({ id: "gen-zero", choices: [], usage: { prompt_tokens: 5_000, completion_tokens: 0, cost: 0 } }),
        "data: [DONE]",
      ]),
    });

    const frames = await collect(provider.stream(providerInput()));
    expect(frames.find((frame) => frame.type === "usage")).toMatchObject({
      usage: { inputTokens: 5_000, costMicroUsd: 0, costApproximate: false },
    });
  });

  it("does not take an empty usage object for a free completed answer", async () => {
    const provider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => sseResponse([
        data({ id: "gen-empty", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: {} }),
        "data: [DONE]",
      ]),
    });

    const frames = await collect(provider.stream(providerInput()));
    expect(frames.filter((frame) => frame.type === "usage")).toEqual([]);
    expect(frames.at(-1)).toEqual({ type: "done", stopReason: "stop" });
  });

  it("maps content_filter finish_reason to refusal and reports provider stop metadata", async () => {
    let stop: unknown;
    const provider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => sseResponse([
        data({ id: "gen-ref", choices: [{ delta: {}, finish_reason: "content_filter" }] }),
        "data: [DONE]",
      ]),
    });

    const frames = await collect(provider.stream(providerInput({
      onProviderStop: (info) => { stop = info; },
    })));

    expect(stop).toEqual({ fallbackModel: null, refusalCategory: "content_filter" });
    expect(frames).toEqual([{ type: "done", stopReason: "refusal" }]);
  });

  it("reads a refusal from Gemini's native finish reason and names it", async () => {
    let stop: unknown;
    const provider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => sseResponse([
        data({ id: "gen-safety", choices: [{ delta: {}, finish_reason: "stop", native_finish_reason: "PROHIBITED_CONTENT" }] }),
        data({ id: "gen-safety", choices: [], usage: { prompt_tokens: 100, completion_tokens: 0, cost: 0.0001 } }),
        "data: [DONE]",
      ]),
    });

    const frames = await collect(provider.stream(providerInput({ onProviderStop: (info) => { stop = info; } })));
    expect(stop).toEqual({ fallbackModel: null, refusalCategory: "PROHIBITED_CONTENT" });
    expect(frames.at(-1)).toEqual({ type: "done", stopReason: "refusal" });
  });

  it("fails a stream whose choice carries an error or finish_reason error, after its estimated usage", async () => {
    for (const lastEvent of [
      data({ id: "gen-ce", choices: [{ delta: {}, error: { code: 502, message: "Upstream provider error" } }] }),
      data({ id: "gen-ce", choices: [{ delta: {}, finish_reason: "error" }] }),
    ]) {
      const provider = createOpenrouterAiGatewayProvider({
        apiKey: "sk-or-test",
        fetchImpl: async () => sseResponse([
          data({ id: "gen-ce", choices: [{ delta: { content: "hello" } }] }),
          lastEvent,
        ]),
      });

      const { frames, error } = await collectFailure(provider.stream(providerInput()));
      expect(frames.map((frame) => frame.type)).toEqual(["content_delta", "usage"]);
      expect(frames.at(-1)).toMatchObject({ providerResponseId: "gen-ce", usage: { costApproximate: true } });
      expect(normalizeProviderStreamFailure(error, { provider: "openrouter" })).toMatchObject({
        code: "provider_stream_failed",
        failurePhase: "stream",
      });
    }
  });

  it("bills a stream cancelled mid-answer for its prompt and the text it had sent, with its id", async () => {
    const abort = new AbortController();
    const encoder = new TextEncoder();
    const provider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async (_url, init) => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`${data({ id: "gen-cut", choices: [{ delta: { reasoning: "r".repeat(40) } }] })}\n\n`));
          controller.enqueue(encoder.encode(`${data({ id: "gen-cut", choices: [{ delta: { content: "y".repeat(80) } }] })}\n\n`));
          // Still writing: the body stays open until the request is aborted.
          init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
        },
      }), { status: 200 }),
    });

    const frames: AiGatewayStreamFrame[] = [];
    await expect((async () => {
      for await (const frame of provider.stream(providerInput({ signal: abort.signal }))) {
        frames.push(frame);
        if (frame.type === "content_delta") abort.abort();
      }
    })()).rejects.toMatchObject({ name: "AiProviderFailureError", failurePhase: "stream" });

    // The prompt uncached, 120 streamed characters ≈ 30 output tokens.
    const inputTokens = Math.ceil(PROMPT_CHARS / 4);
    expect(frames.map((frame) => frame.type)).toEqual(["reasoning_delta", "content_delta", "usage"]);
    expect(frames.at(-1)).toEqual({
      type: "usage",
      providerResponseId: "gen-cut",
      cacheHit: false,
      usage: {
        inputTokens,
        outputTokens: 30,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        costMicroUsd: estimateAiGatewayUsageCost("openrouter:google/gemini-4-neon", {
          inputTokens,
          outputTokens: 30,
          cacheWriteTokens: 0,
          cacheReadTokens: 0,
        }).costMicroUsd,
        costApproximate: true,
      },
    });
  });

  it("throws on our abort even when the body ends quietly, after the estimated usage", async () => {
    const abort = new AbortController();
    const provider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => {
        abort.abort();
        return sseResponse([data({ id: "gen-quiet", choices: [{ delta: { content: "par" } }] })]);
      },
    });

    const { frames, error } = await collectFailure(provider.stream(providerInput({ signal: abort.signal })));
    expect(frames.map((frame) => frame.type)).toEqual(["content_delta", "usage"]);
    expect(error).toMatchObject({ name: "AiProviderFailureError", failurePhase: "stream" });
  });

  it("estimates the usage of a stream cut before its usage chunk, and leaves it without a stop reason", async () => {
    const provider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => sseResponse([data({ id: "gen-eof", choices: [{ delta: { content: "half an ans" } }] })]),
    });

    const frames = await collect(provider.stream(providerInput()));
    expect(frames.map((frame) => frame.type)).toEqual(["content_delta", "usage", "done"]);
    expect(frames[1]).toMatchObject({ providerResponseId: "gen-eof", usage: { costApproximate: true } });
    expect(frames[2]).toEqual({ type: "done", stopReason: null });
  });

  it("joins an event's data lines, keeps a character split across chunks, and fails on a malformed event", async () => {
    const encoder = new TextEncoder();
    const event = `data: {"id":"gen-ml","choices":[{"delta":\ndata: {"content":"Привет"},"finish_reason":"stop"}]}\n\n`;
    const bytes = encoder.encode(event + `${data({ id: "gen-ml", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.000001 } })}\n\ndata: [DONE]\n\n`);
    // Split inside the two bytes of «П».
    const cut = encoder.encode(event.slice(0, event.indexOf("Привет"))).length + 1;
    const provider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => bytesResponse([bytes.slice(0, cut), bytes.slice(cut)]),
    });
    const frames = await collect(provider.stream(providerInput()));
    expect(frames[0]).toEqual({ type: "content_delta", text: "Привет" });
    expect(frames.at(-1)).toEqual({ type: "done", stopReason: "stop" });

    // A multi-byte character split at EOF still comes out whole.
    const tail = encoder.encode(`${data({ id: "gen-eofb", choices: [{ delta: { content: "ё" }, finish_reason: "stop" }] })}`);
    const eofProvider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => bytesResponse([tail.slice(0, tail.length - 20), tail.slice(tail.length - 20)]),
    });
    expect((await collect(eofProvider.stream(providerInput())))[0]).toEqual({ type: "content_delta", text: "ё" });

    const malformed = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => sseResponse([
        data({ id: "gen-bad", choices: [{ delta: { content: "hi" } }] }),
        "data: {\"choices\": [{\"delta\": {\"content\": \"lost text",
      ]),
    });
    const { error } = await collectFailure(malformed.stream(providerInput()));
    expect(error).toMatchObject({ name: "AiProviderFailureError", failurePhase: "stream", providerErrorType: "malformed_sse_event" });
    expect(String((error as Error).message)).not.toContain("lost text");
  });

  it("cancels the response body when it stops reading early", async () => {
    const cancel = vi.fn();
    const encoder = new TextEncoder();
    const provider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`${data({ error: { code: 500, message: "boom" } })}\n\n`));
        },
        cancel,
      }), { status: 200 }),
    });

    await collectFailure(provider.stream(providerInput()));
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("classifies HTTP 402 from OpenRouter as provider_billing and surfaces mid-stream errors", async () => {
    const billingProvider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => errorResponse(402, { code: 402, message: "Insufficient credits" }),
    });

    await expect(collect(billingProvider.stream(providerInput()))).rejects.toSatisfy((error: unknown) => {
      const classified = normalizeProviderStreamFailure(error, { provider: "openrouter" });
      return classified.code === "provider_billing" && classified.providerHttpStatus === 402;
    });

    const streamErrorProvider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => sseResponse([
        data({ id: "gen-err", choices: [{ delta: { content: "hi" } }] }),
        data({ error: { code: 502, message: "Upstream provider error" } }),
      ]),
    });

    await expect(collect(streamErrorProvider.stream(providerInput()))).rejects.toSatisfy((error: unknown) => {
      const classified = normalizeProviderStreamFailure(error, { provider: "openrouter" });
      return classified.code === "provider_stream_failed" && classified.failurePhase === "stream";
    });
  });

  it("ends a 403 moderation as a refusal of the chat, never keeping the flagged text", async () => {
    let stop: unknown;
    const fetchImpl = vi.fn(async () => errorResponse(403, {
      code: 403,
      message: "anthropic/claude-opus-5.5 requires moderation on Anthropic. Your input was flagged for \"sexual\". No credits were charged.",
      metadata: { reasons: ["sexual"], flagged_input: "the fan's own words", provider_name: "Anthropic", model_slug: "anthropic/claude-opus-5.5" },
    }));
    const provider = createOpenrouterAiGatewayProvider({ apiKey: "sk-or-test", fetchImpl });

    const frames = await collect(provider.stream(providerInput({ onProviderStop: (info) => { stop = info; } })));
    expect(frames).toEqual([{ type: "done", stopReason: "refusal" }]);
    expect(stop).toEqual({ fallbackModel: null, refusalCategory: "moderation" });
    expect(JSON.stringify(stop)).not.toContain("the fan's own words");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a key limit (403)", 403, { limit_source: "openrouter_key_limit" }, "Key limit exceeded", "provider_billing"],
    ["a workspace budget (403)", 403, { limit_source: "openrouter_workspace_budget" }, "Budget exceeded", "provider_billing"],
    ["a banned model (403)", 403, {}, "The model google/gemini-4-neon is banned for this account", "provider_unavailable"],
    ["a banned model by type (403)", 403, { error_type: "model_banned" }, "Not allowed", "provider_unavailable"],
    ["a real key rejection (403)", 403, {}, "Forbidden", "provider_auth"],
  ] as const)("classifies %s", async (_name, status, metadata, message, code) => {
    const provider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => errorResponse(status, { code: status, message, metadata }),
    });
    const { error } = await collectFailure(provider.stream(providerInput()));
    expect(normalizeProviderStreamFailure(error, { provider: "openrouter" })).toMatchObject({ code, providerHttpStatus: status });
  });

  it("names the provider's reason and upstream in the log fields, never the flagged input or raw body", async () => {
    const provider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => errorResponse(400, {
        code: 400,
        message: "Provider returned error",
        metadata: { provider_name: "Google AI Studio", raw: "{\"prompt\":\"the fan's own words\"}" },
      }),
    });
    const { error } = await collectFailure(provider.stream(providerInput()));
    const fields = aiProviderFailureLogFields(error);
    expect(fields).toEqual({ providerErrorType: null, providerErrorMessage: "Provider returned error (upstream: Google AI Studio)" });
    expect(JSON.stringify(fields)).not.toContain("the fan's own words");
  });

  it("asks again after a 429 before any output, honoring Retry-After", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn()
        .mockResolvedValueOnce(errorResponse(429, { code: 429, message: "Rate limited upstream" }, { "retry-after": "1" }))
        .mockResolvedValueOnce(errorResponse(503, { code: 503, message: "No instances" }))
        .mockResolvedValueOnce(sseResponse([
          data({ id: "gen-retry", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }),
          data({ id: "gen-retry", choices: [], usage: { prompt_tokens: 10, completion_tokens: 1, cost: 0.00001 } }),
          "data: [DONE]",
        ]));
      const provider = createOpenrouterAiGatewayProvider({ apiKey: "sk-or-test", fetchImpl: fetchImpl as typeof fetch });

      const run = collect(provider.stream(providerInput()));
      await vi.advanceTimersByTimeAsync(999);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1000);
      const frames = await run;
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      expect(frames.at(-1)).toEqual({ type: "done", stopReason: "stop" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a 402 in-flight budget as a rate limit, and gives up after two retries with Retry-After kept", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(async () => errorResponse(
        402,
        { code: 402, message: "In-flight budget exceeded", metadata: { limit_source: "openrouter_in_flight_budget" } },
        { "retry-after": "2" },
      ));
      const provider = createOpenrouterAiGatewayProvider({ apiKey: "sk-or-test", fetchImpl });

      const run = collectFailure(provider.stream(providerInput()));
      await vi.advanceTimersByTimeAsync(5_000);
      const { error } = await run;
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      expect(normalizeProviderStreamFailure(error, { provider: "openrouter", now: 0 })).toEqual({
        code: "provider_rate_limited",
        failurePhase: "provider_response",
        providerHttpStatus: 402,
        retryAfterMs: 2_000,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry when the trim pass forbids it, when Retry-After is long, or on a plain 402", async () => {
    const limited = () => errorResponse(429, { code: 429, message: "slow down" });
    const noRetries = vi.fn(async () => limited());
    await collectFailure(createOpenrouterAiGatewayProvider({ apiKey: "k", fetchImpl: noRetries })
      .stream(providerInput({ disableRetries: true })));
    expect(noRetries).toHaveBeenCalledTimes(1);

    const longWait = vi.fn(async () => errorResponse(429, { code: 429, message: "slow down" }, { "retry-after": "60" }));
    const { error } = await collectFailure(createOpenrouterAiGatewayProvider({ apiKey: "k", fetchImpl: longWait })
      .stream(providerInput()));
    expect(longWait).toHaveBeenCalledTimes(1);
    expect(normalizeProviderStreamFailure(error, { provider: "openrouter", now: 0 }).retryAfterMs).toBe(60_000);

    const billing = vi.fn(async () => errorResponse(402, { code: 402, message: "Insufficient credits" }));
    await collectFailure(createOpenrouterAiGatewayProvider({ apiKey: "k", fetchImpl: billing }).stream(providerInput()));
    expect(billing).toHaveBeenCalledTimes(1);

    // 402 in-flight budget without Retry-After must not burn extra retries.
    const inFlightNoHeader = vi.fn(async () => errorResponse(402, {
      code: 402,
      message: "In-flight budget exceeded",
      metadata: { limit_source: "openrouter_in_flight_budget" },
    }));
    await collectFailure(createOpenrouterAiGatewayProvider({ apiKey: "k", fetchImpl: inFlightNoHeader }).stream(providerInput()));
    expect(inFlightNoHeader).toHaveBeenCalledTimes(1);
  });

  it("keeps the final cumulative usage chunk, and honors Zero Completion Insurance on pre-output SSE errors", async () => {
    const multiUsage = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => sseResponse([
        data({ id: "gen-multi", choices: [{ delta: { content: "hi" } }], usage: { prompt_tokens: 100, completion_tokens: 1, cost: 0.0001 } }),
        data({ id: "gen-multi", choices: [{ delta: { content: " there" }, finish_reason: "stop" }] }),
        data({ id: "gen-multi", choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, cost: 0.0005 } }),
        "data: [DONE]",
      ]),
    });
    const multiFrames = await collect(multiUsage.stream(providerInput()));
    expect(multiFrames.filter((frame) => frame.type === "usage")).toEqual([
      expect.objectContaining({
        providerResponseId: "gen-multi",
        usage: expect.objectContaining({ outputTokens: 5, costMicroUsd: 500, costApproximate: false }),
      }),
    ]);

    // Pre-output SSE error with no usage emits NO phantom approximate prompt spend.
    const preOutputErr = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => sseResponse([
        data({ error: { code: 502, message: "Upstream provider error" } }),
      ]),
    });
    const noUsageRes = await collectFailure(preOutputErr.stream(providerInput()));
    expect(noUsageRes.frames).toEqual([]);
    expect(noUsageRes.error).toMatchObject({ failurePhase: "provider_response", providerHttpStatus: 502 });

    // Pre-output SSE error carrying ZCI cost: 0 keeps the exact $0 usage frame.
    const zciErr = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => sseResponse([
        data({
          id: "gen-zci",
          usage: { prompt_tokens: 5_000, completion_tokens: 0, cost: 0 },
          error: { code: 502, message: "Upstream provider error" },
        }),
      ]),
    });
    const zciRes = await collectFailure(zciErr.stream(providerInput()));
    expect(zciRes.frames).toEqual([
      expect.objectContaining({
        type: "usage",
        providerResponseId: "gen-zci",
        usage: expect.objectContaining({ inputTokens: 5_000, costMicroUsd: 0, costApproximate: false }),
      }),
    ]);
  });

  it("estimates spend and throws on silent abort between finish_reason stop and trailing usage, using x-generation-id", async () => {
    const abort = new AbortController();
    const provider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => {
        abort.abort();
        return new Response(
          `${data({ choices: [{ delta: { content: "done text" }, finish_reason: "stop" }] })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream", "x-generation-id": "gen-hdr-1" } },
        );
      },
    });

    const { frames, error } = await collectFailure(provider.stream(providerInput({ signal: abort.signal })));
    expect(frames.map((frame) => frame.type)).toEqual(["content_delta", "usage"]);
    expect(frames[1]).toMatchObject({ providerResponseId: "gen-hdr-1", usage: { costApproximate: true } });
    expect(error).toMatchObject({ name: "AiProviderFailureError", failurePhase: "stream" });
  });

  it("handles >8KB 403 moderation payloads, guardrail patterns, mid-stream SSE 403 moderation, and scrubs URLs/quotes from log fields", async () => {
    // 1) Large metadata.raw (>8KB) before metadata.patterns still classifies as refusal.
    const bigRaw = "x".repeat(12_000);
    let stop: unknown;
    const bigMod = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => errorResponse(403, {
        code: 403,
        message: "Guardrail blocked request",
        metadata: { raw: bigRaw, patterns: ["explicit_content"] },
      }),
    });
    const bigFrames = await collect(bigMod.stream(providerInput({ onProviderStop: (info) => { stop = info; } })));
    expect(bigFrames).toEqual([{ type: "done", stopReason: "refusal" }]);
    expect(stop).toEqual({ fallbackModel: null, refusalCategory: "moderation" });

    // 2) Mid-stream SSE 403 moderation ends cleanly as refusal with approximate spend, never provider_auth.
    let midStop: unknown;
    const midMod = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => sseResponse([
        data({ id: "gen-mid-mod", choices: [{ delta: { content: "partial" } }] }),
        data({
          id: "gen-mid-mod",
          error: {
            code: 403,
            message: "Output flagged by moderation",
            metadata: { reasons: ["sexual"], flagged_input: "secret fan line" },
          },
        }),
      ]),
    });
    const midFrames = await collect(midMod.stream(providerInput({ onProviderStop: (info) => { midStop = info; } })));
    expect(midFrames.map((frame) => frame.type)).toEqual(["content_delta", "usage", "done"]);
    expect(midFrames[1]).toMatchObject({ providerResponseId: "gen-mid-mod", usage: { costApproximate: true } });
    expect(midFrames[2]).toEqual({ type: "done", stopReason: "refusal" });
    expect(midStop).toEqual({ fallbackModel: null, refusalCategory: "moderation" });

    // 3) aiProviderFailureLogFields scrubs signed URLs and long quoted fan text in provider error messages.
    const leaky = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => errorResponse(400, {
        code: 400,
        message: "Input \"very long private fan message excerpt that must not leak\" rejected at https://cdn.example.test/p.jpg?Signature=secret123",
      }),
    });
    const { error } = await collectFailure(leaky.stream(providerInput()));
    const fields = aiProviderFailureLogFields(error);
    expect(fields.providerErrorMessage).not.toContain("very long private fan message");
    expect(fields.providerErrorMessage).not.toContain("Signature=secret123");
    expect(fields.providerErrorMessage).toContain("[url]");
  });

  it("stops waiting to retry when the client leaves", async () => {
    const abort = new AbortController();
    const fetchImpl = vi.fn(async () => {
      setTimeout(() => abort.abort(), 0);
      return errorResponse(503, { code: 503, message: "No instances" }, { "retry-after": "3" });
    });
    const provider = createOpenrouterAiGatewayProvider({ apiKey: "k", fetchImpl });
    const startedAt = Date.now();
    await collectFailure(provider.stream(providerInput({ signal: abort.signal })));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it("requires a page proxy when constructed from an API key without injected fetch", async () => {
    const provider = createOpenrouterAiGatewayProvider({ apiKey: "sk-or-test" });

    await expect(collect(provider.stream(providerInput({
      page: {
        id: 11,
        label: "lora-of",
        platform: "onlyfans",
        proxy: null,
        egressKey: "direct",
      },
    })))).rejects.toThrow("OpenRouter AI gateway requires a configured page proxy");
  });

  it("builds and streams AI STAR requests with reasoning_effort, reasoning_content and exact pack pricing", async () => {
    const built = buildDirectGatewayStreamRequest(gatewayBody({
      model: "aistar:gemini-4-neon",
      reasoningEffort: "max",
    }));
    expect(built).toEqual({
      model: "gemini-4-neon",
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 8_000,
      reasoning_effort: "xhigh",
      messages: [
        { role: "system", content: "System persona\n\nStyle rules" },
        { role: "user", content: "Transcript prefix\n\nNow: reply" },
      ],
    });
    expect(openrouterGatewayRequestEffort(built)).toBe("xhigh");
    expect(requiresOpenrouterThinking("aistar:gemini-4-neon")).toBe(true);
    expect(resolveOpenrouterGatewayEffort("aistar:gemini-4-neon", "off")).toBe("low");

    let seenUrl = "";
    let seenHeaders: Record<string, string> = {};
    let seenBody: Record<string, unknown> = {};
    const provider = createAistarAiGatewayProvider({
      apiKey: "sk-star-test",
      fetchImpl: async (url, init) => {
        seenUrl = String(url);
        seenHeaders = (init?.headers ?? {}) as Record<string, string>;
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return sseResponse([
          data({ id: "chatcmpl-1", choices: [{ delta: { role: "assistant" }, finish_reason: null }] }),
          data({ id: "chatcmpl-1", choices: [{ delta: { reasoning_content: "Drafting reply" }, finish_reason: null }] }),
          data({ id: "chatcmpl-1", choices: [{ delta: { content: "Hey babe" }, finish_reason: null }] }),
          data({
            id: "chatcmpl-1",
            choices: [{ delta: {}, finish_reason: null }],
            usage: { prompt_tokens: 6_000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 0 } },
          }),
          data({ id: "chatcmpl-1", choices: [{ delta: {}, finish_reason: "stop" }], usage: null }),
          data({
            id: "chatcmpl-1",
            choices: [],
            usage: { prompt_tokens: 6_000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 0 } },
          }),
          "data: [DONE]",
        ]);
      },
    });

    const frames = await collect(provider.stream(providerInput({
      body: gatewayBody({ model: "aistar:gemini-4-neon", reasoningEffort: "medium" }),
    })));
    expect(seenUrl).toBe("https://ai.starimg.ru/v1/chat/completions");
    expect(seenHeaders["authorization"]).toBe("Bearer sk-star-test");
    expect(seenHeaders["x-session-id"]).toBeUndefined();
    expect(seenBody["model"]).toBe("gemini-4-neon");
    expect(seenBody["reasoning_effort"]).toBe("medium");
    expect(seenBody["stream_options"]).toEqual({ include_usage: true });
    expect(seenBody["provider"]).toBeUndefined();
    expect(seenBody["session_id"]).toBeUndefined();
    expect(frames).toEqual([
      { type: "reasoning_delta", text: "Drafting reply" },
      { type: "content_delta", text: "Hey babe" },
      {
        type: "usage",
        providerResponseId: "chatcmpl-1",
        cacheHit: false,
        usage: {
          inputTokens: 6_000,
          outputTokens: 200,
          cacheWriteTokens: 0,
          cacheReadTokens: 0,
          costMicroUsd: 2_790,
          costApproximate: false,
        },
      },
      { type: "done", stopReason: "stop" },
    ]);

    const openrouterStub = createOpenrouterAiGatewayProvider({ apiKey: "sk-or-test" });
    expect(selectAiGatewayProvider({
      aiGatewayProvider: undefined,
      aiGatewayOpenrouterProvider: openrouterStub,
      aiGatewayAistarProvider: provider,
    }, "aistar:gemini-4-neon")).toBe(provider);
    expect(selectAiGatewayProvider({
      aiGatewayProvider: undefined,
      aiGatewayOpenrouterProvider: openrouterStub,
      aiGatewayAistarProvider: undefined,
    }, "aistar:gemini-4-neon")).toBeUndefined();
  });

  it("omits remote https:// image_url entries for AI STAR while keeping base64 inlineImages", async () => {
    const remoteAvatarUrl = "https://cdn3.fansly.com/avatars/fan-42.png";
    const builtTextOnly = buildDirectGatewayStreamRequest(gatewayBody({
      model: "aistar:gemini-4-neon",
      feature: "hi-greeting",
      prompt: {
        systemBlocks: [{ text: "System", cache: "1h" }],
        userBlocks: [{ text: "Say hi", cache: "none" }],
        images: [{ url: remoteAvatarUrl }],
      },
    }));
    expect(builtTextOnly.messages[1]?.content).toBe("Say hi");

    const builtWithInline = buildDirectGatewayStreamRequest(gatewayBody({
      model: "aistar:gemini-4-neon",
      feature: "fast-reply",
      prompt: {
        systemBlocks: [{ text: "System", cache: "1h" }],
        userBlocks: [{ text: "Reply", cache: "none" }],
        images: [{ url: remoteAvatarUrl }],
      },
      inlineImages: [{
        mediaType: "image/jpeg",
        data: "/9j/4AAQ",
        width: 100,
        height: 100,
        sha256: "abc",
      }],
    }));
    expect(builtWithInline.messages[1]?.content).toEqual([
      { type: "text", text: "Reply" },
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,/9j/4AAQ" } },
    ]);

    const seenUrls: string[] = [];
    let capturedBody: Record<string, unknown> = {};
    const provider = createAistarAiGatewayProvider({
      apiKey: "sk-star-test",
      fetchImpl: async (url, init) => {
        seenUrls.push(String(url));
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return sseResponse([
          data({ id: "chatcmpl-hi-1", choices: [{ delta: { content: "heyy :3" }, finish_reason: "stop" }] }),
          data({ id: "chatcmpl-hi-1", choices: [], usage: { prompt_tokens: 150, completion_tokens: 10 } }),
          "data: [DONE]",
        ]);
      },
    });
    const frames = await collect(provider.stream(providerInput({
      body: gatewayBody({
        model: "aistar:gemini-4-neon",
        feature: "hi-greeting",
        prompt: {
          systemBlocks: [{ text: "System", cache: "1h" }],
          userBlocks: [{ text: "Say hi", cache: "none" }],
          images: [{ url: remoteAvatarUrl }],
        },
      }),
    })));
    expect(seenUrls).toEqual(["https://ai.starimg.ru/v1/chat/completions"]);
    expect(capturedBody["messages"]).toEqual([
      { role: "system", content: "System" },
      { role: "user", content: "Say hi" },
    ]);
    expect(frames.at(-1)).toEqual({ type: "done", stopReason: "stop" });

    // Preflight cost estimate also excludes dropped https:// prompt.images for AI STAR.
    const estWithoutAvatar = estimateOpenrouterGatewayRequestCost(gatewayBody({
      model: "aistar:gemini-4-neon",
      feature: "hi-greeting",
      prompt: {
        systemBlocks: [{ text: "System", cache: "1h" }],
        userBlocks: [{ text: "Say hi", cache: "none" }],
      },
    }));
    const estWithAvatar = estimateOpenrouterGatewayRequestCost(gatewayBody({
      model: "aistar:gemini-4-neon",
      feature: "hi-greeting",
      prompt: {
        systemBlocks: [{ text: "System", cache: "1h" }],
        userBlocks: [{ text: "Say hi", cache: "none" }],
        images: [{ url: remoteAvatarUrl }],
      },
    }));
    expect(estWithAvatar.costMicroUsd).toBe(estWithoutAvatar.costMicroUsd);
  });

  it("handles AI STAR direct connect errors, quota errors without retries, flat pricing guards, and pre-header aborts", async () => {
    // 1) Direct TCP failure classifies as provider_unavailable (not provider_proxy_unreachable).
    const connErr = Object.assign(new Error("connect ECONNREFUSED 203.0.113.10:443"), { code: "ECONNREFUSED" });
    const connectProvider = createAistarAiGatewayProvider({
      apiKey: "sk-star-test",
      fetchImpl: async () => {
        throw connErr;
      },
    });
    const { error: connectFailure } = await collectFailure(connectProvider.stream(providerInput({
      body: gatewayBody({ model: "aistar:gemini-4-neon" }),
    })));
    expect(normalizeProviderStreamFailure(connectFailure)).toEqual({
      code: "provider_unavailable",
      failurePhase: "connect",
      providerHttpStatus: null,
      retryAfterMs: null,
    });

    // 2) New-API insufficient_user_quota on 429 classifies as provider_billing and does not retry.
    const quotaFetch = vi.fn(async () => errorResponse(429, {
      type: "new_api_error",
      code: "insufficient_user_quota",
      message: "Quota exhausted",
    }));
    const quotaProvider = createAistarAiGatewayProvider({ apiKey: "sk-star-test", fetchImpl: quotaFetch });
    const { error: quotaFailure } = await collectFailure(quotaProvider.stream(providerInput({
      body: gatewayBody({ model: "aistar:gemini-4-neon" }),
    })));
    expect(quotaFetch).toHaveBeenCalledTimes(1);
    expect(normalizeProviderStreamFailure(quotaFailure)).toMatchObject({
      code: "provider_billing",
      failurePhase: "provider_response",
      providerHttpStatus: 429,
    });

    // 3) Flat pricing ignores foreign usage.cost=0, bills cache_write_tokens flat, preserves tokens against cost-only chunks, and marks incomplete usage approximate.
    const flatProvider = createAistarAiGatewayProvider({
      apiKey: "sk-star-test",
      fetchImpl: async () => sseResponse([
        data({ id: "chatcmpl-flat", choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] }),
        data({
          id: "chatcmpl-flat",
          choices: [],
          usage: {
            prompt_tokens: 1_000,
            completion_tokens: 100,
            cost: 0,
            prompt_tokens_details: { cached_tokens: 100, cache_write_tokens: 100 },
          },
        }),
        data({ id: "chatcmpl-flat", choices: [], usage: { cost: 0 } }),
        "data: [DONE]",
      ]),
    });
    const flatFrames = await collect(flatProvider.stream(providerInput({
      body: gatewayBody({ model: "aistar:gemini-4-neon" }),
    })));
    expect(flatFrames[1]).toMatchObject({
      type: "usage",
      usage: { costMicroUsd: 495, costApproximate: false },
    });

    const partialProvider = createAistarAiGatewayProvider({
      apiKey: "sk-star-test",
      fetchImpl: async () => sseResponse([
        data({ id: "chatcmpl-partial", choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] }),
        data({ id: "chatcmpl-partial", choices: [], usage: { completion_tokens: 100 } }),
        "data: [DONE]",
      ]),
    });
    const partialFrames = await collect(partialProvider.stream(providerInput({
      body: gatewayBody({ model: "aistar:gemini-4-neon" }),
    })));
    expect(partialFrames[1]).toMatchObject({
      type: "usage",
      usage: { costMicroUsd: 45, costApproximate: true },
    });

    // 4) Pre-header client cancel after fetch started emits approximateUsageFrame; already-aborted signal does not.
    const abortInFlight = new AbortController();
    const waitProvider = createAistarAiGatewayProvider({
      apiKey: "sk-star-test",
      fetchImpl: async (_url, init) => {
        abortInFlight.abort(new DOMException("aborted", "AbortError"));
        throw init?.signal?.reason;
      },
    });
    const { frames: inFlightFrames } = await collectFailure(waitProvider.stream(providerInput({
      body: gatewayBody({ model: "aistar:gemini-4-neon" }),
      signal: abortInFlight.signal,
    })));
    expect(inFlightFrames).toHaveLength(1);
    expect(inFlightFrames[0]).toMatchObject({
      type: "usage",
      providerResponseId: null,
      usage: { costApproximate: true },
    });

    const alreadyAborted = new AbortController();
    alreadyAborted.abort(new DOMException("aborted", "AbortError"));
    const neverCalled = vi.fn();
    const preAbortedProvider = createAistarAiGatewayProvider({ apiKey: "sk-star-test", fetchImpl: neverCalled });
    const { frames: preAbortedFrames } = await collectFailure(preAbortedProvider.stream(providerInput({
      body: gatewayBody({ model: "aistar:gemini-4-neon" }),
      signal: alreadyAborted.signal,
    })));
    expect(neverCalled).not.toHaveBeenCalled();
    expect(preAbortedFrames).toEqual([]);
  });

  it("supports aistar:claude-opus-5-5 effort caps, custom base URL, delta.refusal, direct 403, and 504/524/SSE-5xx input estimates", async () => {
    // 1) Effort caps match AI STAR catalog capabilities (Opus 5.5 conservative high until smoke; 3.8-flash/3.1-pro high).
    expect(requiresOpenrouterThinking("aistar:claude-opus-5-5")).toBe(true);
    expect(resolveOpenrouterGatewayEffort("aistar:claude-opus-5-5", "off")).toBe("low");
    expect(resolveOpenrouterGatewayEffort("aistar:claude-opus-5-5", "max")).toBe("high");
    expect(resolveOpenrouterGatewayEffort("aistar:gemini-3.8-flash", "max")).toBe("high");
    expect(resolveOpenrouterGatewayEffort("aistar:gemini-3.1-pro", "max")).toBe("high");
    expect(requiresOpenrouterThinking("aistar:glm-5.4")).toBe(true);
    expect(requiresOpenrouterThinking("aistar:deepseek-v4-pro-0813")).toBe(true);
    expect(requiresOpenrouterThinking("aistar:deepseek-v4.1-flash-1214")).toBe(true);
    expect(resolveOpenrouterGatewayEffort("aistar:glm-5.4", "off")).toBe("low");
    expect(resolveOpenrouterGatewayEffort("aistar:glm-5.4", "low")).toBe("low");
    expect(resolveOpenrouterGatewayEffort("aistar:glm-5.4", "medium")).toBe("medium");
    expect(resolveOpenrouterGatewayEffort("aistar:glm-5.4", "max")).toBe("high");
    expect(resolveOpenrouterGatewayEffort("aistar:deepseek-v4-pro-0813", "max")).toBe("high");
    expect(resolveOpenrouterGatewayEffort("aistar:deepseek-v4.1-flash-1214", "max")).toBe("high");
    const glmReq = buildDirectGatewayStreamRequest(gatewayBody({ model: "aistar:glm-5.4", reasoningEffort: "low" }));
    expect(glmReq.model).toBe("glm-5.4");
    expect(glmReq.reasoning_effort).toBe("low");
    // One AI STAR upstream of GLM 5.4 thinks at "low" anyway: the lowest effort switches thinking off outright.
    expect(glmReq.thinking).toEqual({ type: "disabled" });
    expect(buildDirectGatewayStreamRequest(gatewayBody({ model: "aistar:glm-5.4", reasoningEffort: "medium" })).thinking).toBeUndefined();
    const dsFlashReq = buildDirectGatewayStreamRequest(gatewayBody({ model: "aistar:deepseek-v4.1-flash-1214", reasoningEffort: "medium" }));
    expect(dsFlashReq.model).toBe("deepseek-v4.1-flash-1214");
    expect(dsFlashReq.reasoning_effort).toBe("medium");
    const opusReq = buildDirectGatewayStreamRequest(gatewayBody({ model: "aistar:claude-opus-5-5", reasoningEffort: "medium" }));
    expect(opusReq.model).toBe("claude-opus-5-5");
    expect(opusReq.reasoning_effort).toBe("medium");

    for (const astraModel of ["aistar:gpt-6.3-astra", "aistar:gpt-6.3-astra-fast"] as const) {
      expect(requiresOpenrouterThinking(astraModel)).toBe(true);
      expect(resolveOpenrouterGatewayEffort(astraModel, "off")).toBe("low");
      expect(resolveOpenrouterGatewayEffort(astraModel, "low")).toBe("low");
      expect(resolveOpenrouterGatewayEffort(astraModel, "medium")).toBe("medium");
      expect(resolveOpenrouterGatewayEffort(astraModel, "high")).toBe("high");
      expect(resolveOpenrouterGatewayEffort(astraModel, "max")).toBe("xhigh");
      expect(aiGatewayFirstOutputTimeoutMs(astraModel, "low")).toBeNull();
    }
    const astraLowReq = buildDirectGatewayStreamRequest(gatewayBody({ model: "aistar:gpt-6.3-astra", reasoningEffort: "low" }));
    expect(astraLowReq.model).toBe("gpt-6.3-astra");
    expect(astraLowReq.reasoning_effort).toBe("low");
    expect(astraLowReq.service_tier).toBeUndefined();
    expect(astraLowReq.thinking).toBeUndefined();
    const astraMedReq = buildDirectGatewayStreamRequest(gatewayBody({ model: "aistar:gpt-6.3-astra", reasoningEffort: "medium" }));
    expect(astraMedReq.model).toBe("gpt-6.3-astra");
    expect(astraMedReq.reasoning_effort).toBe("medium");
    expect(astraMedReq.service_tier).toBeUndefined();
    expect(astraMedReq.thinking).toBeUndefined();
    const astraFastLowReq = buildDirectGatewayStreamRequest(gatewayBody({ model: "aistar:gpt-6.3-astra-fast", reasoningEffort: "low" }));
    expect(astraFastLowReq.model).toBe("gpt-6.3-astra");
    expect(astraFastLowReq.reasoning_effort).toBe("low");
    expect(astraFastLowReq.service_tier).toBe("priority");
    expect(astraFastLowReq.thinking).toBeUndefined();
    const astraFastMedReq = buildDirectGatewayStreamRequest(gatewayBody({ model: "aistar:gpt-6.3-astra-fast", reasoningEffort: "medium" }));
    expect(astraFastMedReq.model).toBe("gpt-6.3-astra");
    expect(astraFastMedReq.reasoning_effort).toBe("medium");
    expect(astraFastMedReq.service_tier).toBe("priority");
    expect(astraFastMedReq.thinking).toBeUndefined();

    // End-to-end wire payload + priority billing for aistar:gpt-6.3-astra-fast.
    let capturedAstraFastBody: Record<string, unknown> = {};
    const astraFastProvider = createAistarAiGatewayProvider({
      apiKey: "sk-star-test",
      fetchImpl: async (_url, init) => {
        capturedAstraFastBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return sseResponse([
          data({ id: "cmpl-astra-fast", choices: [{ delta: { content: "hey" }, finish_reason: "stop" }] }),
          data({ id: "cmpl-astra-fast", choices: [], usage: { prompt_tokens: 9_000, completion_tokens: 1_000 } }),
          "data: [DONE]",
        ]);
      },
    });
    const astraFastFrames = await collect(astraFastProvider.stream(providerInput({
      body: gatewayBody({ model: "aistar:gpt-6.3-astra-fast", reasoningEffort: "medium" }),
    })));
    expect(capturedAstraFastBody["model"]).toBe("gpt-6.3-astra");
    expect(capturedAstraFastBody["service_tier"]).toBe("priority");
    expect(capturedAstraFastBody["reasoning_effort"]).toBe("medium");
    expect(capturedAstraFastBody["thinking"]).toBeUndefined();
    expect(astraFastFrames[1]).toMatchObject({
      type: "usage",
      usage: { costMicroUsd: 6_750, costApproximate: false },
    });

    // 2) Custom AI STAR baseUrl normalization + HTTPS production enforcement.
    expect(resolveAistarCompletionsUrl("https://backup.starimg.ru/v1/", true)).toBe("https://backup.starimg.ru/v1/chat/completions");
    expect(() => resolveAistarCompletionsUrl("http://insecure.example/v1", true)).toThrow(/https/);
    expect(() => resolveAistarCompletionsUrl("https://user:pass@backup.starimg.ru/v1", true)).toThrow(/credentials/);

    // 3) delta.refusal maps to stopReason="refusal" without emitting content_delta.
    let recordedStop: unknown = null;
    const refusalProvider = createAistarAiGatewayProvider({
      apiKey: "sk-star-test",
      fetchImpl: async () => sseResponse([
        data({ id: "cmpl-ref", choices: [{ delta: { refusal: "I cannot assist with that." }, finish_reason: "stop" }] }),
        data({ id: "cmpl-ref", choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } }),
        "data: [DONE]",
      ]),
    });
    const refusalFrames = await collect(refusalProvider.stream(providerInput({
      body: gatewayBody({ model: "aistar:claude-opus-5-5" }),
      onProviderStop: (stop) => {
        recordedStop = stop;
      },
    })));
    expect(refusalFrames.some((f) => f.type === "content_delta")).toBe(false);
    expect(refusalFrames.at(-1)).toEqual({ type: "done", stopReason: "refusal" });
    expect(recordedStop).toEqual({ fallbackModel: null, refusalCategory: "refusal" });

    // 4) Bare direct AI STAR 403 classifies as provider_unavailable (model-scoped), while auth 403 stays provider_auth.
    const bare403Provider = createAistarAiGatewayProvider({
      apiKey: "sk-star-test",
      fetchImpl: async () => errorResponse(403, { code: "model_access_denied", message: "Route unavailable for tier" }),
    });
    const { error: bare403Err } = await collectFailure(bare403Provider.stream(providerInput({
      body: gatewayBody({ model: "aistar:claude-opus-5-5" }),
      disableRetries: true,
    })));
    expect(normalizeProviderStreamFailure(bare403Err)).toMatchObject({
      code: "provider_unavailable",
      providerHttpStatus: 403,
    });
    expect(aiProviderFailureLogFields(bare403Err)).toMatchObject({
      providerErrorCode: "model_access_denied",
    });

    const auth403Provider = createAistarAiGatewayProvider({
      apiKey: "sk-star-test",
      fetchImpl: async () => errorResponse(403, { type: "invalid_api_key", message: "API key revoked" }),
    });
    const { error: auth403Err } = await collectFailure(auth403Provider.stream(providerInput({
      body: gatewayBody({ model: "aistar:claude-opus-5-5" }),
      disableRetries: true,
    })));
    expect(normalizeProviderStreamFailure(auth403Err)).toMatchObject({
      code: "provider_auth",
      providerHttpStatus: 403,
    });

    // 5) AI STAR 504/524 and pre-output SSE 503 emit input-only approximateUsageFrame so abandoned spend is never $0.
    for (const status of [504, 524]) {
      const timeoutProvider = createAistarAiGatewayProvider({
        apiKey: "sk-star-test",
        fetchImpl: async () => errorResponse(status, { message: "Gateway timeout" }),
      });
      const { frames, error } = await collectFailure(timeoutProvider.stream(providerInput({
        body: gatewayBody({ model: "aistar:gemini-4-neon" }),
        disableRetries: true,
      })));
      expect(error).toBeDefined();
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({
        type: "usage",
        usage: { outputTokens: 0, costApproximate: true },
      });
    }

    const sse503Provider = createAistarAiGatewayProvider({
      apiKey: "sk-star-test",
      fetchImpl: async () => sseResponse([
        data({ error: { code: 503, message: "Upstream dropped" } }),
      ]),
    });
    const { frames: sse503Frames, error: sse503Err } = await collectFailure(sse503Provider.stream(providerInput({
      body: gatewayBody({ model: "aistar:gemini-4-neon" }),
      disableRetries: true,
    })));
    expect(sse503Err).toBeDefined();
    expect(sse503Frames).toHaveLength(1);
    expect(sse503Frames[0]).toMatchObject({
      type: "usage",
      usage: { outputTokens: 0, costApproximate: true },
    });
  });
});
