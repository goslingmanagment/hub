import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { AiGatewayStreamBody } from "@agency_hub_core/contracts";

import {
  buildAnthropicGatewayStreamRequest,
  estimateAnthropicGatewayRequestCost,
  normalizeAnthropicGatewayUsage,
  toAnthropicGatewayTextBlocks,
} from "../apps/runtime/src/services/ai-gateway-anthropic.ts";
import { estimateAiGatewayUsageCost } from "../apps/runtime/src/services/ai-gateway-pricing.ts";

function body(overrides: Partial<AiGatewayStreamBody> = {}): AiGatewayStreamBody {
  const base: AiGatewayStreamBody = {
    clientRequestId: randomUUID(),
    feature: "fast-reply",
    pageLabel: "lora-of",
    platform: "onlyfans",
    platformUserId: "123456789",
    conversationId: "123456789",
    model: "anthropic:claude-sonnet-4-6",
    reasoningEffort: "off",
    isRegeneration: false,
    prompt: {
      systemBlocks: [
        { text: "safety", cache: "none" },
        { text: "personality", cache: "1h" },
      ],
      userBlocks: [
        { text: "transcript", cache: "5m" },
        { text: "task", cache: "none" },
      ],
    },
  };
  return { ...base, ...overrides };
}

describe("Anthropic AI gateway request builder", () => {
  it("maps gateway prompt blocks to Anthropic cache-control text blocks", () => {
    expect(toAnthropicGatewayTextBlocks([
      { text: "plain", cache: "none" },
      { text: "dynamic", cache: "5m" },
      { text: "static", cache: "1h" },
    ])).toEqual([
      { type: "text", text: "plain" },
      { type: "text", text: "dynamic", cache_control: { type: "ephemeral" } },
      { type: "text", text: "static", cache_control: { type: "ephemeral", ttl: "1h" } },
    ]);
  });

  it("uses low effort for a short Opus 5.5 recap and prices the whole thinking-plus-text cap", () => {
    const input = body({
      model: "anthropic:claude-opus-5-5",
      feature: "fan-summary",
      reasoningEffort: "medium",
      maxTokens: 4096,
    });
    const request = buildAnthropicGatewayStreamRequest(input, { disableAdaptiveThinking: true });
    expect(request).toMatchObject({
      max_tokens: 4096,
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "low" },
    });
    expect(request).not.toHaveProperty("temperature");
    const estimate = estimateAnthropicGatewayRequestCost(input);
    const withoutOutput = estimateAnthropicGatewayRequestCost({ ...input, maxTokens: 1 });
    expect(estimate.costMicroUsd - withoutOutput.costMicroUsd).toBe((4096 - 1) * 20);
  });

  it("gives 'off' on an adaptive model that switches thinking off the visible cap, not the thinking headroom", () => {
    expect(buildAnthropicGatewayStreamRequest(body({ model: "anthropic:claude-sonnet-5-5", reasoningEffort: "off" }))).toMatchObject({
      max_tokens: 800,
      thinking: { type: "between_tools" },
    });
    expect(buildAnthropicGatewayStreamRequest(body({ model: "anthropic:claude-sonnet-5-5", reasoningEffort: "medium" }))).toMatchObject({
      max_tokens: 8000,
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "medium" },
    });
  });

  it("estimates with the thinking the request runs at: a disabled one prices the visible cap", () => {
    const input = body({ model: "anthropic:claude-sonnet-5-5", reasoningEffort: "medium" });
    const thinking = estimateAnthropicGatewayRequestCost(input);
    const disabled = estimateAnthropicGatewayRequestCost(input, { disableAdaptiveThinking: true });
    // Sonnet 5.5 output at $10/M: 8000 vs 800 tokens.
    expect(thinking.costMicroUsd - disabled.costMicroUsd).toBe((8000 - 800) * 10);
  });

  it("prices a cold cache as Anthropic bills it: the whole prefix through each breakpoint", () => {
    const input = body({
      model: "anthropic:claude-sonnet-4-6",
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
    expect(estimateAnthropicGatewayRequestCost(input)).toEqual({
      ...estimateAiGatewayUsageCost("anthropic:claude-sonnet-4-6", {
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

  it("fails closed for unsupported Anthropic gateway models", () => {
    expect(() =>
      buildAnthropicGatewayStreamRequest(body({
        model: "openrouter:x-ai/grok-4.3",
      }))
    ).toThrow("Unsupported Anthropic gateway model");
  });

  it("estimates worst-case request cost from prompt cache writes and output cap", () => {
    expect(estimateAnthropicGatewayRequestCost(body({
      model: "anthropic:claude-opus-4-8",
      maxTokens: 100_000,
    }))).toMatchObject({
      provider: "anthropic",
      providerModelId: "claude-opus-4-8",
      // safety+personality (2+3) through the 1h breakpoint at $10, the
      // transcript (3) at the 5m $6.25, the task (1) at $5, 100k out at $25.
      costMicroUsd: 2_500_074,
      costApproximate: true,
    });
  });
});

describe("Anthropic AI gateway usage normalization", () => {
  it("normalizes provider usage and preserves cache-write TTL breakdown for pricing", () => {
    const normalized = normalizeAnthropicGatewayUsage({
      input_tokens: 100,
      output_tokens: 8,
      cache_creation_input_tokens: 15,
      cache_read_input_tokens: 20,
      cache_creation: {
        ephemeral_5m_input_tokens: 10,
        ephemeral_1h_input_tokens: 5,
      },
    });

    expect(normalized).toEqual({
      cacheHit: true,
      usage: {
        inputTokens: 100,
        outputTokens: 8,
        cacheWriteTokens: 15,
        cacheReadTokens: 20,
        cacheWrite5mTokens: 10,
        cacheWrite1hTokens: 5,
      },
    });
    expect(estimateAiGatewayUsageCost("anthropic:claude-sonnet-4-6", normalized.usage))
      .toMatchObject({
        costMicroUsd: 494,
        costApproximate: false,
      });
  });

  it("keeps missing or malformed usage fields at zero for terminal error rows", () => {
    expect(normalizeAnthropicGatewayUsage({
      input_tokens: null,
      output_tokens: -1,
      cache_creation_input_tokens: Number.NaN,
      cache_read_input_tokens: 0,
    })).toEqual({
      cacheHit: false,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
      },
    });
  });
});
