import { describe, expect, it, vi } from "vitest";

import {
  AI_SETTINGS_MODELS,
  AiProviderFailureError,
  DEFAULT_MODEL_FALLBACKS,
  aiModelFallbacksOf,
  classifyAiProviderFailureForFallback,
  parseAiModelFallbacks,
  validateConfigOverride,
} from "@agency_hub_core/shared";

import { modelWord } from "../apps/dashboard/src/pages/settings/ai/tuningView.ts";
import { createAiGatewayResilienceController } from "../apps/runtime/src/services/ai-gateway-resilience.ts";

describe("aiModelFallbacks config parsing and validation", () => {
  it("allows explicit Reply/Fix and fallback overrides for GLM 5.4 without changing defaults", () => {
    const glm = "openrouter:z-ai/glm-5.4";
    const models = JSON.stringify({ "fast-reply": glm, "improve-draft": glm });
    const fallback = JSON.stringify({ [glm]: ["aistar:gemini-3.8-flash", "aistar:gemini-3.1-pro"] });
    expect(validateConfigOverride("aiFeatureModels", models)).toEqual({ ok: true, value: models });
    expect(validateConfigOverride("aiModelFallbacks", fallback)).toEqual({ ok: true, value: fallback });
    expect(DEFAULT_MODEL_FALLBACKS[glm]).toBeUndefined();
    expect(modelWord(glm)).toBe("GLM 5.4 (OpenRouter)");

    const aistarGlm = "aistar:glm-5.4";
    const aistarDsPro = "aistar:deepseek-v4-pro-0813";
    const aistarDsFlash = "aistar:deepseek-v4.1-flash-1214";
    expect(DEFAULT_MODEL_FALLBACKS[aistarGlm]).toEqual([aistarDsFlash, "aistar:gemini-3.8-flash"]);
    expect(DEFAULT_MODEL_FALLBACKS[aistarDsPro]).toEqual([aistarDsFlash, "aistar:gemini-3.8-flash"]);
    expect(DEFAULT_MODEL_FALLBACKS[aistarDsFlash]).toEqual(["aistar:gemini-3.8-flash", "aistar:gemini-3.1-pro"]);
    expect(modelWord(aistarGlm)).toBe("GLM 5.4 (AI STAR)");
    expect(modelWord(aistarDsPro)).toBe("DeepSeek V4 Pro 0813 (AI STAR)");
    expect(modelWord(aistarDsFlash)).toBe("DeepSeek V4.1 Flash 1214 (AI STAR)");

    const aistarAstra = "aistar:gpt-6.3-astra";
    const aistarAstraFast = "aistar:gpt-6.3-astra-fast";
    const astraFallbacks = [aistarGlm, aistarDsFlash, "aistar:gemini-3.8-flash"];
    expect(DEFAULT_MODEL_FALLBACKS[aistarAstra]).toEqual(astraFallbacks);
    expect(DEFAULT_MODEL_FALLBACKS[aistarAstraFast]).toEqual(astraFallbacks);
    expect(validateConfigOverride("aiFeatureModels", JSON.stringify({ "fast-reply": aistarAstra, "improve-draft": aistarAstraFast })).ok).toBe(true);
    expect(validateConfigOverride("aiModelFallbacks", JSON.stringify({ [aistarAstra]: astraFallbacks, [aistarAstraFast]: astraFallbacks })).ok).toBe(true);
    expect(modelWord(aistarAstra)).toBe("GPT 6.3 Astra (AI STAR)");
    expect(modelWord(aistarAstraFast)).toBe("GPT 6.3 Astra Fast / Priority (AI STAR)");
  });
  it("keeps DEFAULT_MODEL_FALLBACKS strictly inside AI STAR, acyclic, and accepted by parseAiModelFallbacks", () => {
    const raw = JSON.stringify(DEFAULT_MODEL_FALLBACKS);
    const parsed = parseAiModelFallbacks(raw);
    expect(parsed.ok).toBe(true);
    for (const [primary, fallbacks] of Object.entries(DEFAULT_MODEL_FALLBACKS)) {
      expect(primary.startsWith("aistar:")).toBe(true);
      for (const fallback of fallbacks) {
        expect(fallback.startsWith("aistar:")).toBe(true);
        expect(AI_SETTINGS_MODELS).toContain(fallback);
      }
    }
    expect(DEFAULT_MODEL_FALLBACKS["aistar:gemini-4-neon"]).toEqual([
      "aistar:claude-opus-5-5",
      "aistar:gemini-3.8-flash",
      "aistar:gemini-3.1-pro",
    ]);
    // 3.8-flash falls back only to 3.1-pro (never unverified Opus).
    expect(DEFAULT_MODEL_FALLBACKS["aistar:gemini-3.8-flash"]).toEqual(["aistar:gemini-3.1-pro"]);
  });

  it("accepts {} as a global kill-switch and [] as a per-model kill-switch", () => {
    expect(validateConfigOverride("aiModelFallbacks", "{}")).toEqual({ ok: true, value: "{}" });
    expect(aiModelFallbacksOf("{}")).toEqual({});
    expect(parseAiModelFallbacks(JSON.stringify({ "aistar:gemini-4-neon": [] }))).toEqual({
      ok: true,
      value: { "aistar:gemini-4-neon": [] },
    });
    // Malformed value fails safe to disabled ({}), never silently restores defaults.
    expect(aiModelFallbacksOf("not-json")).toEqual({});
    // Undefined falls back to DEFAULT_MODEL_FALLBACKS.
    expect(aiModelFallbacksOf(undefined)["aistar:gemini-4-neon"]).toEqual([
      "aistar:claude-opus-5-5",
      "aistar:gemini-3.8-flash",
      "aistar:gemini-3.1-pro",
    ]);
  });

  it("rejects unknown models, >4 fallbacks, duplicates, self-references, and multi-hop cycles", () => {
    expect(parseAiModelFallbacks(JSON.stringify({ "aistar:unknown": [] })).ok).toBe(false);
    expect(parseAiModelFallbacks(JSON.stringify({ "aistar:gemini-4-neon": ["aistar:unknown"] })).ok).toBe(false);
    expect(parseAiModelFallbacks(JSON.stringify({ "aistar:gemini-4-neon": ["aistar:gemini-4-neon"] })).ok).toBe(false);
    expect(parseAiModelFallbacks(JSON.stringify({
      "aistar:gemini-4-neon": ["aistar:gemini-3.8-flash", "aistar:gemini-3.8-flash"],
    })).ok).toBe(false);
    expect(parseAiModelFallbacks(JSON.stringify({
      "aistar:gemini-4-neon": [
        "aistar:claude-opus-5-5",
        "aistar:gemini-3.8-flash",
        "aistar:gemini-3.1-pro",
        "aistar:gemini-4-hydrogen",
        "openrouter:google/gemini-4-argon",
      ],
    })).ok).toBe(false);
    // 2-node cycle
    const cycle = parseAiModelFallbacks(JSON.stringify({
      "aistar:gemini-4-neon": ["aistar:claude-opus-5-5"],
      "aistar:claude-opus-5-5": ["aistar:gemini-4-neon"],
    }));
    expect(cycle.ok).toBe(false);
    if (!cycle.ok) expect(cycle.error).toContain("cycle");
    // Write-time config validation enforces the same rules and blocks boot-only aistarBaseUrl.
    expect(validateConfigOverride("aiModelFallbacks", JSON.stringify({
      "aistar:gemini-4-neon": ["aistar:gemini-4-neon"],
    })).ok).toBe(false);
    expect(validateConfigOverride("aistarBaseUrl", "https://evil.example/v1").ok).toBe(false);
  });

  it("formats aistar:claude-opus-5-5 nicely for dashboard display", () => {
    expect(modelWord("aistar:claude-opus-5-5")).toBe("Opus 5.5 (AI STAR)");
    expect(modelWord("aistar:gemini-4-neon")).toBe("Gemini 4 Neon (AI STAR)");
  });
});

describe("classifyAiProviderFailureForFallback", () => {
  it("preserves vendor billing/rate-limit priority over generic HTTP status", () => {
    // Anthropic 400 credit balance -> vendor_billing_or_auth (NOT generic 400 stop)
    const anthropicLowCredit = new AiProviderFailureError({
      provider: "anthropic",
      failurePhase: "provider_response",
      providerHttpStatus: 400,
      providerErrorType: "invalid_request_error",
      providerErrorMessage: "Your credit balance is too low to access the Anthropic API.",
    });
    expect(classifyAiProviderFailureForFallback(anthropicLowCredit)).toMatchObject({
      action: "vendor_billing_or_auth",
      code: "provider_billing",
    });

    // OpenRouter 402 in-flight budget -> vendor_rate_limited (NOT vendor_billing_or_auth)
    const orInFlight = new AiProviderFailureError({
      provider: "openrouter",
      failurePhase: "provider_response",
      providerHttpStatus: 402,
      providerErrorType: "openrouter_in_flight_budget",
      retryAfterHeader: "2",
    });
    expect(classifyAiProviderFailureForFallback(orInFlight)).toMatchObject({
      action: "vendor_rate_limited",
      retryAfterMs: 2_000,
    });

    // AI STAR 429 insufficient_user_quota -> vendor_billing_or_auth (NOT rate limit)
    const aistarQuota = new AiProviderFailureError({
      provider: "openrouter",
      failurePhase: "provider_response",
      providerHttpStatus: 429,
      providerErrorType: "insufficient_user_quota",
      direct: true,
    });
    expect(classifyAiProviderFailureForFallback(aistarQuota)).toMatchObject({
      action: "vendor_billing_or_auth",
      code: "provider_billing",
    });

    // Generic 400 -> stop (no fallback, no breaker trip)
    const badReq = new AiProviderFailureError({
      provider: "openrouter",
      failurePhase: "provider_response",
      providerHttpStatus: 400,
      providerErrorType: "invalid_request_error",
      providerErrorMessage: "context length exceeded",
      direct: true,
    });
    expect(classifyAiProviderFailureForFallback(badReq)).toMatchObject({ action: "stop" });
  });

  it("classifies 503, 504, 524, 404, direct 403, and pre-output SSE 5xx accurately", () => {
    expect(classifyAiProviderFailureForFallback(new AiProviderFailureError({
      provider: "openrouter",
      failurePhase: "provider_response",
      providerHttpStatus: 503,
      direct: true,
    }))).toMatchObject({
      action: "fallback_model",
      indeterminate: false,
      breakerKind: "hard",
      retryOnLastHop: true,
    });

    expect(classifyAiProviderFailureForFallback(new AiProviderFailureError({
      provider: "openrouter",
      failurePhase: "provider_response",
      providerHttpStatus: 504,
      direct: true,
    }))).toMatchObject({
      action: "fallback_model",
      indeterminate: true,
      breakerKind: "timeout_504",
      retryOnLastHop: false,
    });

    expect(classifyAiProviderFailureForFallback(new AiProviderFailureError({
      provider: "openrouter",
      failurePhase: "provider_response",
      providerHttpStatus: 524,
      direct: true,
    }))).toMatchObject({
      action: "fallback_model",
      indeterminate: true,
      breakerKind: "hard",
      retryOnLastHop: false,
    });

    expect(classifyAiProviderFailureForFallback(new AiProviderFailureError({
      provider: "openrouter",
      failurePhase: "provider_response",
      providerHttpStatus: 404,
      direct: true,
    }))).toMatchObject({
      action: "fallback_model",
      indeterminate: false,
      breakerKind: "model_unavailable_long",
      retryOnLastHop: false,
    });

    expect(classifyAiProviderFailureForFallback(new AiProviderFailureError({
      provider: "openrouter",
      failurePhase: "provider_response",
      providerHttpStatus: 403,
      providerErrorCode: "route_denied",
      direct: true,
    }))).toMatchObject({
      action: "fallback_model",
      indeterminate: false,
      breakerKind: "soft",
      retryOnLastHop: false,
    });

    expect(classifyAiProviderFailureForFallback(new AiProviderFailureError({
      provider: "openrouter",
      failurePhase: "provider_response",
      providerHttpStatus: 503,
      direct: true,
      fromSse: true,
    }))).toMatchObject({
      action: "fallback_model",
      indeterminate: true,
      breakerKind: "hard",
      retryOnLastHop: false,
    });
  });
});

describe("AiGatewayResilienceController", () => {
  it("replaces an expired Google billing probe with rate limiting without clearing a newer denial", () => {
    const controller = createAiGatewayResilienceController();
    const model = "google:gemini-4-neon";
    controller.recordVendorBillingOrAuth("google", "provider_billing", 0);
    const attempt = controller.tryAcquireAttempt(model, "google", 31_000);
    expect(attempt.ok && attempt.lease.isProbe).toBe(true);
    controller.recordVendorRateLimit("google", null, 31_000);
    if (attempt.ok) attempt.lease.release();
    expect(controller.peekEligibility(model, "google", 34_000)).toEqual({ allowed: true, isProbe: false });
    controller.recordVendorBillingOrAuth("google", "provider_auth", 35_000);
    controller.recordVendorRateLimit("google", null, 36_000);
    expect(controller.peekEligibility(model, "google", 39_000)).toMatchObject({ allowed: false, reason: "vendor_auth" });
  });

  it("keeps a long Retry-After across overlapping calls with shorter retry hints", () => {
    const controller = createAiGatewayResilienceController();
    expect(controller.recordVendorRateLimit("google", 120_000, 0)).toBe(120_000);
    expect(controller.recordVendorRateLimit("google", 1_000, 10_000)).toBe(110_000);
    expect(controller.vendorRateLimitRemainingMs("google", 61_000)).toBe(59_000);
    expect(controller.vendorRateLimitRemainingMs("aistar", 61_000)).toBe(0);
    expect(controller.vendorRateLimitRemainingMs("google", 120_000)).toBe(0);
  });

  it("opens on first hard failure with escalating backoff, enforces single-flight half-open probe, and resets on success", () => {
    let nowMs = 100_000;
    // random() = 0.5 -> jitter factor 1.0 (exact base ladder values)
    const controller = createAiGatewayResilienceController({ now: () => nowMs, random: () => 0.5 });

    const first = controller.tryAcquireAttempt("aistar:gemini-4-neon", "aistar");
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    first.lease.fail("hard", "http_503");

    // Immediately open for 30s.
    expect(controller.peekModel("aistar:gemini-4-neon")).toMatchObject({
      state: "open",
      openUntilMs: 130_000,
      level: 1,
    });
    const blocked = controller.tryAcquireAttempt("aistar:gemini-4-neon", "aistar");
    expect(blocked).toEqual({
      ok: false,
      eligibility: { allowed: false, reason: "breaker_open", retryAfterMs: 30_000 },
    });

    // At 30s: single-flight half-open probe allowed once; concurrent request sees probe_in_flight.
    nowMs = 130_000;
    const probe = controller.tryAcquireAttempt("aistar:gemini-4-neon", "aistar");
    expect(probe.ok).toBe(true);
    if (!probe.ok) return;
    expect(probe.lease.isProbe).toBe(true);

    const concurrent = controller.tryAcquireAttempt("aistar:gemini-4-neon", "aistar");
    expect(concurrent).toEqual({
      ok: false,
      eligibility: { allowed: false, reason: "breaker_probe_in_flight", retryAfterMs: 2_000 },
    });

    // Releasing a cancelled probe frees the slot WITHOUT advancing backoff.
    probe.lease.release();
    expect(controller.peekModel("aistar:gemini-4-neon")).toMatchObject({
      state: "open",
      openUntilMs: 130_000,
      level: 1,
      probeInFlight: false,
    });

    // Failed probe escalates to 60s -> 120s -> 300s.
    const probe2 = controller.tryAcquireAttempt("aistar:gemini-4-neon", "aistar");
    expect(probe2.ok).toBe(true);
    if (!probe2.ok) return;
    probe2.lease.fail("hard", "http_503");
    expect(controller.peekModel("aistar:gemini-4-neon")?.openUntilMs).toBe(190_000);

    // Succeeding on probe closes the breaker and resets level to 0.
    nowMs = 190_000;
    const probe3 = controller.tryAcquireAttempt("aistar:gemini-4-neon", "aistar");
    expect(probe3.ok).toBe(true);
    if (!probe3.ok) return;
    probe3.lease.succeed();
    expect(controller.peekModel("aistar:gemini-4-neon")).toMatchObject({
      state: "closed",
      level: 0,
      openUntilMs: 0,
      softFailures: 0,
    });
  });

  it("uses 120s ladder for 504, 15m ladder for 404/model_banned, and 3-strike threshold for soft failures", () => {
    const nowMs = 1_000;
    const controller = createAiGatewayResilienceController({ now: () => nowMs, random: () => 0.5 });

    const a = controller.tryAcquireAttempt("aistar:gemini-4-neon", "aistar");
    expect(a.ok).toBe(true);
    if (a.ok) a.lease.fail("timeout_504", "http_504");
    expect(controller.peekModel("aistar:gemini-4-neon")?.openUntilMs).toBe(121_000);

    const b = controller.tryAcquireAttempt("aistar:claude-opus-5-5", "aistar");
    expect(b.ok).toBe(true);
    if (b.ok) b.lease.fail("model_unavailable_long", "http_404_model");
    expect(controller.peekModel("aistar:claude-opus-5-5")?.openUntilMs).toBe(901_000);

    // Soft failures: 2 misses keep closed, 3rd opens for 30s.
    for (let k = 1; k <= 2; k += 1) {
      const s = controller.tryAcquireAttempt("aistar:gemini-3.8-flash", "aistar");
      expect(s.ok).toBe(true);
      if (s.ok) s.lease.fail("soft", "provider_output_empty");
      expect(controller.peekModel("aistar:gemini-3.8-flash")?.state).toBe("closed");
    }
    const s3 = controller.tryAcquireAttempt("aistar:gemini-3.8-flash", "aistar");
    expect(s3.ok).toBe(true);
    if (s3.ok) s3.lease.fail("soft", "provider_output_empty");
    expect(controller.peekModel("aistar:gemini-3.8-flash")).toMatchObject({
      state: "open",
      openUntilMs: 31_000,
    });
  });

  it("reuses last-known-good settings or disables fallbacks on DB failure in loadAiFeatureSettings", async () => {
    const { loadAiFeatureSettings } = await import("../apps/runtime/src/modules/ai/feature-settings.ts");
    const db = {} as never;
    const logger = { warn: vi.fn() } as never;

    // Fresh DB with read failure (never loaded): fallbacks disabled fail-safe.
    const throwingDb = new Proxy({}, {
      get() {
        throw new Error("db down");
      },
    }) as never;
    const firstFail = await loadAiFeatureSettings({
      db: throwingDb,
      config: { aiFeatureModels: "{}", aiModelFallbacks: JSON.stringify(DEFAULT_MODEL_FALLBACKS) } as never,
      logger,
    });
    expect(firstFail.fallbacks("aistar:gemini-4-neon")).toEqual([]);
    void db;
  });
});
