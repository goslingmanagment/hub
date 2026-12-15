import type { AiProviderFallbackBreakerKind } from "@agency_hub_core/shared";

import type { AiGatewayVendor } from "./ai-gateway-pricing.ts";

// Per-model backoff ladders (jittered ±15% so concurrent cooldowns do not
// synchronize).
const HARD_BREAKER_LADDER_MS = [30_000, 60_000, 120_000, 300_000] as const;
const TIMEOUT_504_BREAKER_LADDER_MS = [120_000, 240_000, 300_000] as const;
const MODEL_UNAVAILABLE_LONG_LADDER_MS = [900_000, 1_800_000] as const;
const SOFT_FAILURE_OPEN_THRESHOLD = 3;

const VENDOR_RATE_LIMIT_DEFAULT_MS = 2_000;
const VENDOR_BILLING_OR_AUTH_COOLDOWN_MS = 30_000;
const PROBE_IN_FLIGHT_RETRY_AFTER_MS = 2_000;

interface ModelBreakerEntry {
  state: "closed" | "open";
  openUntilMs: number;
  level: number;
  softFailures: number;
  probeInFlight: boolean;
  reason: string | null;
}

interface VendorGateEntry {
  rateLimitedUntilMs: number;
  billingOrAuthUntilMs: number;
  billingOrAuthCode: "provider_billing" | "provider_auth" | null;
  billingProbeInFlight: boolean;
}

export type ModelEligibility =
  | { allowed: true; isProbe: boolean }
  | {
    allowed: false;
    reason:
      | "breaker_open"
      | "breaker_probe_in_flight"
      | "vendor_billing"
      | "vendor_auth"
      | "vendor_billing_probe_in_flight";
    retryAfterMs: number;
  };

export interface ModelAttemptLease {
  readonly isProbe: boolean;
  succeed(): void;
  fail(breakerKind: AiProviderFallbackBreakerKind, reason: string): void;
  /** Release any held probe slot without changing backoff state (e.g. client cancel). */
  release(): void;
}

export interface ModelBreakerSnapshot {
  state: "closed" | "open";
  openUntilMs: number;
  level: number;
  softFailures: number;
  probeInFlight: boolean;
  reason: string | null;
}

export interface VendorGateSnapshot {
  rateLimitedUntilMs: number;
  billingOrAuthUntilMs: number;
  billingOrAuthCode: "provider_billing" | "provider_auth" | null;
  billingProbeInFlight: boolean;
}

export interface AiGatewayResilienceController {
  /** Read-only check used for choosing the initial candidate before streaming starts. */
  peekEligibility(model: string, vendor: AiGatewayVendor, nowMs?: number): ModelEligibility;
  /** Remaining ms on the vendor's active 429 Retry-After window (0 when clear). */
  vendorRateLimitRemainingMs(vendor: AiGatewayVendor, nowMs?: number): number;
  /**
   * Atomically claim an attempt slot for `(model, vendor)` when circuit breakers
   * are active. Returns null if the model/vendor is currently cooling down or
   * already has a single-flight half-open probe running.
   */
  tryAcquireAttempt(
    model: string,
    vendor: AiGatewayVendor,
    nowMs?: number,
  ): { ok: true; lease: ModelAttemptLease } | { ok: false; eligibility: Extract<ModelEligibility, { allowed: false }> };
  recordVendorRateLimit(vendor: AiGatewayVendor, retryAfterMs: number | null, nowMs?: number): number;
  recordVendorBillingOrAuth(
    vendor: AiGatewayVendor,
    code: "provider_billing" | "provider_auth",
    nowMs?: number,
  ): void;
  recordVendorSuccess(vendor: AiGatewayVendor): void;
  peekModel(model: string): ModelBreakerSnapshot | null;
  peekVendor(vendor: AiGatewayVendor): VendorGateSnapshot | null;
  reset(): void;
}

export interface CreateAiGatewayResilienceControllerOptions {
  now?: () => number;
  /** Deterministic test seam returning [0, 1). Defaults to Math.random. */
  random?: () => number;
}

function jitter(baseMs: number, random: () => number): number {
  const factor = 0.85 + Math.min(1, Math.max(0, random())) * 0.30;
  return Math.max(1_000, Math.round(baseMs * factor));
}

function ladderDelayMs(
  ladder: readonly number[],
  level: number,
  random: () => number,
): number {
  const index = Math.min(Math.max(0, level), ladder.length - 1);
  return jitter(ladder[index]!, random);
}

export function createAiGatewayResilienceController(
  options: CreateAiGatewayResilienceControllerOptions = {},
): AiGatewayResilienceController {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const models = new Map<string, ModelBreakerEntry>();
  const vendors = new Map<AiGatewayVendor, VendorGateEntry>();

  function getOrCreateModel(model: string): ModelBreakerEntry {
    let entry = models.get(model);
    if (!entry) {
      entry = {
        state: "closed",
        openUntilMs: 0,
        level: 0,
        softFailures: 0,
        probeInFlight: false,
        reason: null,
      };
      models.set(model, entry);
    }
    return entry;
  }

  function getOrCreateVendor(vendor: AiGatewayVendor): VendorGateEntry {
    let entry = vendors.get(vendor);
    if (!entry) {
      entry = {
        rateLimitedUntilMs: 0,
        billingOrAuthUntilMs: 0,
        billingOrAuthCode: null,
        billingProbeInFlight: false,
      };
      vendors.set(vendor, entry);
    }
    return entry;
  }

  function checkEligibility(model: string, vendor: AiGatewayVendor, currentMs: number): ModelEligibility {
    const vendorGate = vendors.get(vendor);
    if (vendorGate && vendorGate.billingOrAuthCode !== null) {
      if (currentMs < vendorGate.billingOrAuthUntilMs) {
        return {
          allowed: false,
          reason: vendorGate.billingOrAuthCode === "provider_auth" ? "vendor_auth" : "vendor_billing",
          retryAfterMs: Math.max(1_000, vendorGate.billingOrAuthUntilMs - currentMs),
        };
      }
      if (vendorGate.billingProbeInFlight) {
        return {
          allowed: false,
          reason: "vendor_billing_probe_in_flight",
          retryAfterMs: PROBE_IN_FLIGHT_RETRY_AFTER_MS,
        };
      }
    }

    const entry = models.get(model);
    if (!entry || entry.state === "closed") {
      return {
        allowed: true,
        isProbe: Boolean(vendorGate && vendorGate.billingOrAuthCode !== null),
      };
    }
    if (currentMs < entry.openUntilMs) {
      return {
        allowed: false,
        reason: "breaker_open",
        retryAfterMs: Math.max(1_000, entry.openUntilMs - currentMs),
      };
    }
    if (entry.probeInFlight) {
      return {
        allowed: false,
        reason: "breaker_probe_in_flight",
        retryAfterMs: PROBE_IN_FLIGHT_RETRY_AFTER_MS,
      };
    }
    return { allowed: true, isProbe: true };
  }

  function openModelBreaker(
    entry: ModelBreakerEntry,
    kind: AiProviderFallbackBreakerKind,
    reason: string,
    currentMs: number,
  ) {
    if (kind === "none") {
      return;
    }
    if (kind === "soft") {
      entry.softFailures += 1;
      if (entry.softFailures < SOFT_FAILURE_OPEN_THRESHOLD) {
        return;
      }
      entry.softFailures = 0;
      const delayMs = ladderDelayMs(HARD_BREAKER_LADDER_MS, entry.level, random);
      entry.state = "open";
      entry.openUntilMs = currentMs + delayMs;
      entry.level = Math.min(entry.level + 1, HARD_BREAKER_LADDER_MS.length - 1);
      entry.reason = reason;
      return;
    }

    entry.softFailures = 0;
    const ladder = kind === "timeout_504"
      ? TIMEOUT_504_BREAKER_LADDER_MS
      : kind === "model_unavailable_long"
        ? MODEL_UNAVAILABLE_LONG_LADDER_MS
        : HARD_BREAKER_LADDER_MS;
    const delayMs = ladderDelayMs(ladder, entry.level, random);
    entry.state = "open";
    entry.openUntilMs = currentMs + delayMs;
    entry.level = Math.min(entry.level + 1, ladder.length - 1);
    entry.reason = reason;
  }

  return {
    peekEligibility(model, vendor, nowMs = now()) {
      return checkEligibility(model, vendor, nowMs);
    },

    vendorRateLimitRemainingMs(vendor, nowMs = now()) {
      const gate = vendors.get(vendor);
      if (!gate || gate.rateLimitedUntilMs <= nowMs) {
        return 0;
      }
      return gate.rateLimitedUntilMs - nowMs;
    },

    tryAcquireAttempt(model, vendor, nowMs = now()) {
      const eligibility = checkEligibility(model, vendor, nowMs);
      if (!eligibility.allowed) {
        return { ok: false, eligibility };
      }

      const modelEntry = getOrCreateModel(model);
      const vendorGate = getOrCreateVendor(vendor);
      const claimedModelProbe = modelEntry.state === "open";
      const claimedBillingProbe = vendorGate.billingOrAuthCode !== null;
      if (claimedModelProbe) {
        modelEntry.probeInFlight = true;
      }
      if (claimedBillingProbe) {
        vendorGate.billingProbeInFlight = true;
      }

      let settled = false;
      const clearProbes = () => {
        if (claimedModelProbe) {
          modelEntry.probeInFlight = false;
        }
        if (claimedBillingProbe) {
          vendorGate.billingProbeInFlight = false;
        }
      };

      const lease: ModelAttemptLease = {
        isProbe: claimedModelProbe || claimedBillingProbe,
        succeed() {
          if (settled) return;
          settled = true;
          clearProbes();
          modelEntry.state = "closed";
          modelEntry.openUntilMs = 0;
          modelEntry.level = 0;
          modelEntry.softFailures = 0;
          modelEntry.reason = null;
          vendorGate.billingOrAuthUntilMs = 0;
          vendorGate.billingOrAuthCode = null;
        },
        fail(breakerKind, reason) {
          if (settled) return;
          settled = true;
          clearProbes();
          // A half-open probe already follows three failures. Making it
          // collect three more leaves the expired breaker open to new calls.
          const kind = claimedModelProbe && breakerKind === "soft" ? "hard" : breakerKind;
          openModelBreaker(modelEntry, kind, reason, now());
        },
        release() {
          if (settled) return;
          settled = true;
          clearProbes();
        },
      };
      return { ok: true, lease };
    },

    recordVendorRateLimit(vendor, retryAfterMs, nowMs = now()) {
      const gate = getOrCreateVendor(vendor);
      // An expired account probe that got a Google rate limit is now
      // governed by that limit. Never cancel a newer auth/billing cooldown.
      if (vendor === "google" && gate.billingProbeInFlight && gate.billingOrAuthUntilMs <= nowMs) {
        gate.billingOrAuthCode = null;
        gate.billingOrAuthUntilMs = 0;
      }
      // The chain bounds how long a chat waits. The provider's deadline
      // still applies to future calls and concurrent, shorter retry hints.
      const waitMs = Math.max(0, retryAfterMs ?? VENDOR_RATE_LIMIT_DEFAULT_MS);
      gate.rateLimitedUntilMs = Math.max(gate.rateLimitedUntilMs, nowMs + waitMs);
      return gate.rateLimitedUntilMs - nowMs;
    },

    recordVendorBillingOrAuth(vendor, code, nowMs = now()) {
      const gate = getOrCreateVendor(vendor);
      gate.billingOrAuthCode = code;
      gate.billingOrAuthUntilMs = Math.max(gate.billingOrAuthUntilMs, nowMs + VENDOR_BILLING_OR_AUTH_COOLDOWN_MS);
    },

    recordVendorSuccess(vendor) {
      const gate = vendors.get(vendor);
      if (!gate) return;
      gate.billingOrAuthUntilMs = 0;
      gate.billingOrAuthCode = null;
      gate.billingProbeInFlight = false;
    },

    peekModel(model) {
      const entry = models.get(model);
      return entry ? { ...entry } : null;
    },

    peekVendor(vendor) {
      const entry = vendors.get(vendor);
      return entry ? { ...entry } : null;
    },

    reset() {
      models.clear();
      vendors.clear();
    },
  };
}
