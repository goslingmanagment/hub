import { describe, expect, it } from "vitest";

import type { AiGatewayStreamFrame } from "@agency_hub_core/contracts";
import { normalizeProviderStreamFailure } from "@agency_hub_core/shared";

import type { AiGatewayProviderInput } from "../apps/runtime/src/services/ai-gateway.ts";
import {
  buildOpenrouterGatewayStreamRequest,
  createOpenrouterAiGatewayProvider,
  estimateOpenrouterGatewayRequestCost,
  openrouterGatewayRequestEffort,
  openrouterPageSessionId,
  requiresOpenrouterThinking,
} from "../apps/runtime/src/services/ai-gateway-openrouter-provider.ts";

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
      systemBlocks: [
        { text: "System persona", cache: "1h" },
        { text: "Style rules", cache: "none" },
      ],
      userBlocks: [
        { text: "Transcript prefix", cache: "5m" },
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

function sseResponse(lines: string[], status = 200, headers: Record<string, string> = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(`${line}\n`));
      }
      controller.close();
    },
  });
  return new Response(body, { status, headers });
}

async function collect(stream: AsyncIterable<AiGatewayStreamFrame>) {
  const frames: AiGatewayStreamFrame[] = [];
  for await (const frame of stream) {
    frames.push(frame);
  }
  return frames;
}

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

  it("builds Gemini 4 Neon requests with thinking headroom, mapped effort, omitted temperature, and sticky session_id", () => {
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
        { role: "system", content: "System persona\n\nStyle rules" },
        { role: "user", content: "Transcript prefix\n\nNow: reply" },
      ],
      usage: { include: true },
      session_id: "hub:page:11",
    });
    expect("temperature" in request).toBe(false);
    expect(openrouterGatewayRequestEffort(request)).toBe("medium");
  });

  it("maps off and disableAdaptiveThinking to low effort (never omits reasoning) and max to xhigh", () => {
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

    const maxReq = buildOpenrouterGatewayStreamRequest(gatewayBody({ reasoningEffort: "max" }));
    expect(maxReq.reasoning).toEqual({ effort: "xhigh" });
    expect(openrouterGatewayRequestEffort(maxReq)).toBe("xhigh");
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
          { type: "text", text: "System persona", cache_control: { type: "ephemeral", ttl: "1h" } },
          { type: "text", text: "Style rules" },
        ],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "Transcript prefix", cache_control: { type: "ephemeral" } },
          { type: "text", text: "Now: reply" },
        ],
      },
    ]);

    let cacheSplit: unknown = "unset";
    const provider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => sseResponse([
        `data: ${JSON.stringify({ id: "gen-cl", choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] })}`,
        `data: ${JSON.stringify({
          id: "gen-cl",
          choices: [],
          usage: {
            prompt_tokens: 10_000,
            completion_tokens: 100,
            prompt_tokens_details: { cached_tokens: 6_000, cache_write_tokens: 2_000 },
            cost: 0.0212,
          },
        })}`,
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
          `data: ${JSON.stringify({ id: "gen-1", choices: [{ delta: { reasoning: "thinking..." } }] })}`,
          `data: ${JSON.stringify({ id: "gen-1", choices: [{ delta: { reasoning_details: [{ type: "reasoning.summary", summary: " more" }] } }] })}`,
          `data: ${JSON.stringify({ id: "gen-1", choices: [{ delta: { content: "hey " } }] })}`,
          `data: ${JSON.stringify({ id: "gen-1", choices: [{ delta: { content: "babe" }, finish_reason: "stop" }] })}`,
          `data: ${JSON.stringify({
            id: "gen-1",
            choices: [],
            usage: {
              prompt_tokens: 10_000,
              completion_tokens: 200,
              prompt_tokens_details: { cached_tokens: 8_000 },
              cost: 0.0102,
            },
          })}`,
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

  it("falls back to catalog pricing when OpenRouter omits usage.cost", async () => {
    const provider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => sseResponse([
        `data: ${JSON.stringify({ id: "gen-2", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}`,
        `data: ${JSON.stringify({
          id: "gen-2",
          choices: [],
          usage: {
            prompt_tokens: 5_000,
            completion_tokens: 100,
            prompt_tokens_details: { cached_tokens: 4_000 },
          },
        })}`,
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
        costApproximate: false,
      },
    });
  });

  it("maps content_filter finish_reason to refusal and reports provider stop metadata", async () => {
    let stop: unknown;
    const provider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => sseResponse([
        `data: ${JSON.stringify({ id: "gen-ref", choices: [{ delta: {}, finish_reason: "content_filter" }] })}`,
        "data: [DONE]",
      ]),
    });

    const frames = await collect(provider.stream(providerInput({
      onProviderStop: (info) => { stop = info; },
    })));

    expect(stop).toEqual({ fallbackModel: null, refusalCategory: "content_filter" });
    expect(frames).toEqual([{ type: "done", stopReason: "refusal" }]);
  });

  it("classifies HTTP 402 from OpenRouter as provider_billing and surfaces mid-stream errors", async () => {
    const billingProvider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => new Response(
        JSON.stringify({ error: { code: 402, message: "Insufficient credits" } }),
        { status: 402 },
      ),
    });

    await expect(collect(billingProvider.stream(providerInput()))).rejects.toSatisfy((error: unknown) => {
      const classified = normalizeProviderStreamFailure(error, { provider: "openrouter" });
      return classified.code === "provider_billing" && classified.providerHttpStatus === 402;
    });

    const streamErrorProvider = createOpenrouterAiGatewayProvider({
      apiKey: "sk-or-test",
      fetchImpl: async () => sseResponse([
        `data: ${JSON.stringify({ id: "gen-err", choices: [{ delta: { content: "hi" } }] })}`,
        `data: ${JSON.stringify({ error: { code: 502, message: "Upstream provider error" } })}`,
      ]),
    });

    await expect(collect(streamErrorProvider.stream(providerInput()))).rejects.toSatisfy((error: unknown) => {
      const classified = normalizeProviderStreamFailure(error, { provider: "openrouter" });
      return classified.code === "provider_stream_failed" && classified.failurePhase === "stream";
    });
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
});
