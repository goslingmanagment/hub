import { describe, expect, it } from "vitest";

import {
  aiGatewayModelRates,
  estimateAiGatewayUsageCost,
  isAistarModel,
  resolveAnthropicGatewayModel,
  resolveOpenrouterGatewayModel,
} from "../apps/runtime/src/services/ai-gateway-pricing.ts";

describe("AI gateway pricing", () => {
  it("prices GLM 5.4 with the OpenRouter catalog's prompt, output and cache-read rates", () => {
    expect(estimateAiGatewayUsageCost("openrouter:z-ai/glm-5.4", {
      inputTokens: 1_000,
      outputTokens: 1_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 1_000,
    })).toMatchObject({
      provider: "openrouter",
      providerModelId: "z-ai/glm-5.4",
      costMicroUsd: 6_060,
    });
  });
  it("prices Opus 5.5 input, output and both cache TTLs at its published rates", () => {
    expect(estimateAiGatewayUsageCost("anthropic:claude-opus-5-5", {
      inputTokens: 1000,
      outputTokens: 1000,
      cacheWriteTokens: 2000,
      cacheWrite5mTokens: 1000,
      cacheWrite1hTokens: 1000,
      cacheReadTokens: 1000,
    })).toMatchObject({
      provider: "anthropic",
      providerModelId: "claude-opus-5-5",
      costMicroUsd: 37200,
      costApproximate: false,
    });
  });
  it("prices Anthropic prompt-cache usage in integer micro-USD", () => {
    const estimate = estimateAiGatewayUsageCost("anthropic:claude-sonnet-4-6", {
      inputTokens: 100,
      cacheWriteTokens: 15,
      cacheWrite5mTokens: 10,
      cacheWrite1hTokens: 5,
      cacheReadTokens: 20,
      outputTokens: 8,
    });

    expect(estimate).toEqual({
      provider: "anthropic",
      providerModelId: "claude-sonnet-4-6",
      costMicroUsd: 494,
      costApproximate: false,
    });
  });

  it("prices Sonnet 5.5 at Sonnet 5 list rates, but a cache hit at 0.05x input", () => {
    const estimate = estimateAiGatewayUsageCost("anthropic:claude-sonnet-5-5", {
      inputTokens: 100,
      cacheWriteTokens: 15,
      cacheWrite5mTokens: 10,
      cacheWrite1hTokens: 5,
      cacheReadTokens: 20,
      outputTokens: 8,
    });

    expect(estimate).toEqual({
      provider: "anthropic",
      providerModelId: "claude-sonnet-5-5",
      // 100×2 + 10×2.5 + 5×4 + 20×0.1 + 8×10 (Sonnet 5 reads its cache at 0.2).
      costMicroUsd: 327,
      costApproximate: false,
    });
  });

  it("prices Opus 5, a refusal fallback's target, without letting a request ask for it", () => {
    expect(estimateAiGatewayUsageCost("anthropic:claude-opus-5", {
      inputTokens: 1000,
      outputTokens: 1000,
      cacheWriteTokens: 2000,
      cacheWrite5mTokens: 1000,
      cacheWrite1hTokens: 1000,
      cacheReadTokens: 1000,
    })).toMatchObject({
      providerModelId: "claude-opus-5",
      // 1000 × (5 + 25 + 6.25 + 10 + 0.5)
      costMicroUsd: 46750,
      costApproximate: false,
    });
    expect(() => resolveAnthropicGatewayModel("anthropic:claude-opus-5")).toThrow("Unsupported Anthropic gateway model");
  });

  it("prices Sonnet 5 (the media describer default) at its own list rates", () => {
    const estimate = estimateAiGatewayUsageCost("anthropic:claude-sonnet-5", {
      inputTokens: 100,
      cacheWriteTokens: 15,
      cacheWrite5mTokens: 10,
      cacheWrite1hTokens: 5,
      cacheReadTokens: 20,
      outputTokens: 8,
    });

    expect(estimate).toEqual({
      provider: "anthropic",
      providerModelId: "claude-sonnet-5",
      costMicroUsd: 329,
      costApproximate: false,
    });
  });

  it("marks aggregate cache writes as approximate until provider usage gives a ttl breakdown", () => {
    const estimate = estimateAiGatewayUsageCost("anthropic:claude-haiku-4-5", {
      inputTokens: 100,
      cacheWriteTokens: 7,
      cacheReadTokens: 10,
      outputTokens: 20,
    });

    expect(estimate).toEqual({
      provider: "anthropic",
      providerModelId: "claude-haiku-4-5",
      costMicroUsd: 210,
      costApproximate: true,
    });
  });

  it("prices OpenRouter Gemini 4 Neon and Hydrogen at published rates with 95% implicit cache reads", () => {
    expect(resolveOpenrouterGatewayModel("openrouter:google/gemini-4-neon")).toMatchObject({
      providerModelId: "google/gemini-4-neon",
      inputUsdPerMillion: 3,
      cacheReadUsdPerMillion: 0.15,
      outputUsdPerMillion: 15,
    });
    expect(estimateAiGatewayUsageCost("openrouter:google/gemini-4-neon", {
      inputTokens: 1000,
      cacheWriteTokens: 0,
      cacheReadTokens: 10_000,
      outputTokens: 500,
    })).toEqual({
      provider: "openrouter",
      providerModelId: "google/gemini-4-neon",
      // 1000×3 + 10000×0.15 + 500×15 = 3000 + 1500 + 7500 = 12000
      costMicroUsd: 12_000,
      costApproximate: false,
    });
    expect(estimateAiGatewayUsageCost("openrouter:google/gemini-4-hydrogen", {
      inputTokens: 1000,
      cacheWriteTokens: 0,
      cacheReadTokens: 10_000,
      outputTokens: 500,
    })).toEqual({
      provider: "openrouter",
      providerModelId: "google/gemini-4-hydrogen",
      // 1000×1.5 + 10000×0.075 + 500×7.5 = 1500 + 750 + 3750 = 6000
      costMicroUsd: 6_000,
      costApproximate: false,
    });
    expect(estimateAiGatewayUsageCost("openrouter:google/gemini-4-argon", {
      inputTokens: 1000,
      cacheWriteTokens: 0,
      cacheReadTokens: 10_000,
      outputTokens: 500,
    })).toEqual({
      provider: "openrouter",
      providerModelId: "google/gemini-4-argon",
      // 1000×4 + 10000×0.2 + 500×20 = 4000 + 2000 + 10000 = 16000
      costMicroUsd: 16_000,
      costApproximate: false,
    });
    expect(estimateAiGatewayUsageCost("openrouter:anthropic/claude-opus-5.5", {
      inputTokens: 1000,
      cacheWriteTokens: 1000,
      cacheWrite5mTokens: 1000,
      cacheWrite1hTokens: 0,
      cacheReadTokens: 1000,
      outputTokens: 1000,
    })).toEqual({
      provider: "openrouter",
      providerModelId: "anthropic/claude-opus-5.5",
      // 1000×4 + 1000×5 + 1000×0.2 + 1000×20 = 29200
      costMicroUsd: 29_200,
      costApproximate: false,
    });
    expect(aiGatewayModelRates("openrouter:google/gemini-4-neon")).toEqual({
      input: 3,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      cacheRead: 0.15,
      output: 15,
    });
  });

  it("prices AI STAR Gemini models flat per token at their token-pack multipliers", () => {
    expect(isAistarModel("aistar:gemini-4-neon")).toBe(true);
    expect(isAistarModel("openrouter:google/gemini-4-neon")).toBe(false);

    expect(estimateAiGatewayUsageCost("aistar:gemini-4-neon", {
      inputTokens: 6_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 200,
    })).toEqual({
      provider: "openrouter",
      providerModelId: "gemini-4-neon",
      // 6200 × 0.45 = 2790 micro-USD ($0.00279)
      costMicroUsd: 2_790,
      costApproximate: false,
    });

    expect(estimateAiGatewayUsageCost("aistar:gemini-4-hydrogen", {
      inputTokens: 5_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 100,
    })).toEqual({
      provider: "openrouter",
      providerModelId: "gemini-4-hydrogen",
      // 5100 × 0.27 = 1377 micro-USD
      costMicroUsd: 1_377,
      costApproximate: false,
    });

    expect(aiGatewayModelRates("aistar:gemini-3.8-flash")).toEqual({
      input: 0.09,
      cacheWrite5m: 0.09,
      cacheWrite1h: 0.09,
      cacheRead: 0.09,
      output: 0.09,
    });

    expect(estimateAiGatewayUsageCost("aistar:claude-opus-5-5", {
      inputTokens: 5_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 500,
    })).toEqual({
      provider: "openrouter",
      providerModelId: "claude-opus-5-5",
      // 5500 × 0.18 = 990 micro-USD ($0.00099)
      costMicroUsd: 990,
      costApproximate: false,
    });
    expect(aiGatewayModelRates("aistar:claude-opus-5-5")).toEqual({
      input: 0.18,
      cacheWrite5m: 0.18,
      cacheWrite1h: 0.18,
      cacheRead: 0.18,
      output: 0.18,
    });

    expect(estimateAiGatewayUsageCost("aistar:glm-5.4", {
      inputTokens: 5_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 1_000,
      outputTokens: 200,
    })).toEqual({
      provider: "openrouter",
      providerModelId: "glm-5.4",
      // 6200 × 0.045 = 279 micro-USD ($0.000279)
      costMicroUsd: 279,
      costApproximate: false,
    });
    expect(aiGatewayModelRates("aistar:deepseek-v4-pro-0813")).toEqual({
      input: 0.036,
      cacheWrite5m: 0.036,
      cacheWrite1h: 0.036,
      cacheRead: 0.036,
      output: 0.036,
    });
    expect(aiGatewayModelRates("aistar:deepseek-v4.1-flash-1214")).toEqual({
      input: 0.00855,
      cacheWrite5m: 0.00855,
      cacheWrite1h: 0.00855,
      cacheRead: 0.00855,
      output: 0.00855,
    });

    expect(estimateAiGatewayUsageCost("aistar:gpt-6.3-astra", {
      inputTokens: 9_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 500,
      outputTokens: 500,
    })).toEqual({
      provider: "openrouter",
      providerModelId: "gpt-6.3-astra",
      // 10_000 × 0.27 = 2_700 micro-USD ($0.0027)
      costMicroUsd: 2_700,
      costApproximate: false,
    });
    expect(aiGatewayModelRates("aistar:gpt-6.3-astra")).toEqual({
      input: 0.27,
      cacheWrite5m: 0.27,
      cacheWrite1h: 0.27,
      cacheRead: 0.27,
      output: 0.27,
    });
    expect(estimateAiGatewayUsageCost("aistar:gpt-6.3-astra-fast", {
      inputTokens: 9_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 500,
      outputTokens: 500,
    })).toEqual({
      provider: "openrouter",
      providerModelId: "gpt-6.3-astra",
      // 10_000 × 0.675 = 6_750 micro-USD ($0.00675)
      costMicroUsd: 6_750,
      costApproximate: false,
    });
    expect(aiGatewayModelRates("aistar:gpt-6.3-astra-fast")).toEqual({
      input: 0.675,
      cacheWrite5m: 0.675,
      cacheWrite1h: 0.675,
      cacheRead: 0.675,
      output: 0.675,
    });
  });

  it("rejects unsupported models instead of silently underpricing them", () => {
    expect(() => resolveAnthropicGatewayModel("openrouter:some-model")).toThrow(
      "Unsupported Anthropic gateway model",
    );
    expect(() => resolveOpenrouterGatewayModel("openrouter:some-model")).toThrow(
      "Unsupported OpenRouter gateway model",
    );
    expect(() =>
      estimateAiGatewayUsageCost("anthropic:unknown", {
        inputTokens: 1,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 1,
      })
    ).toThrow("Unsupported Anthropic gateway model");
  });
});
