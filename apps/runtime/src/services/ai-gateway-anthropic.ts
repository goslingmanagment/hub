import type {
  AiGatewayPromptBlock,
  AiGatewayReasoningEffort,
  AiGatewayStreamBody,
} from "@agency_hub_core/contracts";
import type { AiUsageFeature } from "@agency_hub_core/shared";

import type { AiGatewayCostEstimate, AiGatewayCostUsage } from "./ai-gateway-pricing.ts";
import { estimateAiGatewayUsageCost, resolveAnthropicGatewayModel } from "./ai-gateway-pricing.ts";

type GatewayOperationFeature = AiUsageFeature;

export interface AnthropicGatewayTextBlock {
  type: "text";
  text: string;
  cache_control?: { type: "ephemeral"; ttl?: "1h" };
}

/** Off the wire: a photo the feature lane holds as bytes (chat-extension
 * `liveImages`, context/live-images.ts), already re-encoded by the hub. Sent
 * as a base64 block after every text block; the restricted record keeps only
 * its hash and size, never the bytes. */
export interface AiGatewayInlineImage {
  mediaType: "image/jpeg";
  data: string;
  width: number;
  height: number;
  sha256: string;
}

/** What a provider is handed: the wire body plus the off-wire photos. */
export type AiGatewayProviderBody = AiGatewayStreamBody & {
  inlineImages?: readonly AiGatewayInlineImage[] | undefined;
};

export type AnthropicGatewayImageBlock =
  | { type: "image"; source: { type: "url"; url: string } }
  | { type: "image"; source: { type: "base64"; media_type: "image/jpeg"; data: string } };

export interface AnthropicGatewayStreamRequest {
  model: string;
  stream: true;
  max_tokens: number;
  system: AnthropicGatewayTextBlock[];
  messages: [{
    role: "user";
    content: Array<AnthropicGatewayTextBlock | AnthropicGatewayImageBlock>;
  }];
  temperature?: number;
  thinking?:
    | { type: "adaptive"; display: "summarized" }
    | { type: "disabled" }
    | { type: "between_tools" };
  output_config?: {
    effort?: Exclude<AiGatewayReasoningEffort, "off">;
    format?: AnthropicGatewayOutputFormat;
  };
  /** Server-side refusal fallback: Anthropic re-runs a request its safety
   * classifier declines on the model it recommends for that category, inside
   * the same stream. Needs the SERVER_SIDE_FALLBACK_BETA header. */
  fallbacks?: "default";
}

/** The beta header of `fallbacks: "default"`. */
export const SERVER_SIDE_FALLBACK_BETA = "server-side-fallback-2026-07-01";

// Models whose refusals Anthropic can re-run on another model with
// `fallbacks: "default"` on the Claude API. Opus 5.5 declined 8 of ~100 full
// Recaps in October 2026 mid-answer (`stop_reason: refusal`); Haiku 5.5 has
// no fallback and older models no classifier refusals.
const ANTHROPIC_SERVER_FALLBACK_MODELS = new Set([
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-sonnet-5-5",
  "claude-fable-5-1",
]);

/** Structured-outputs schema (`output_config.format`) for a request whose
 * consumer parses JSON. Off the wire: only the internal lane sets it. */
export interface AnthropicGatewayOutputFormat {
  type: "json_schema";
  schema: Record<string, unknown>;
}

export interface AnthropicGatewayRequestTuning {
  maxTokens: number;
  temperature?: number;
  thinking?: AnthropicGatewayStreamRequest["thinking"];
  outputConfig?: AnthropicGatewayStreamRequest["output_config"];
}

export interface AnthropicGatewayUsageLike {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation?: {
    ephemeral_5m_input_tokens?: number | null;
    ephemeral_1h_input_tokens?: number | null;
  } | null;
  /** A refusal fallback ran: one entry per attempt (the declined one billed
   * too), each with its own model. The top-level fields cover only the last. */
  iterations?: unknown;
}

export interface NormalizedAnthropicGatewayUsage {
  usage: AiGatewayCostUsage;
  cacheHit: boolean;
}

export const FEATURE_MAX_TOKENS: Record<GatewayOperationFeature, number> = {
  "fast-reply": 800,
  "improve-draft": 800,
  "help-me": 1200,
  "fan-summary": 8192,
  "chat-review": 1600,
  "scan": 8192,
  "ping": 800,
  "hi-greeting": 800,
  "coach-chat": 2500,
  // Voice notes: a spoken-message script is a single short line.
  "voice-script": 400,
  // Notes fill: up to 30 `Label: value` lines (mostly Cyrillic). In merge mode
  // (noteValues) an unchanged field is `Label: =`, but each new or rewritten
  // value carries up to three `> «…»` fan quotes and two proposed fields may
  // follow, so an 11-field note with most fields changed runs past 2000. 6000 clears a
  // large, busy questionnaire; it is a ceiling, not a cost.
  "fan-notes-fill": 6000,
};

const FEATURE_TEMPERATURES: Record<GatewayOperationFeature, number> = {
  "fast-reply": 0.65,
  "improve-draft": 0.65,
  "help-me": 0.45,
  "fan-summary": 0.4,
  "chat-review": 0.25,
  "scan": 0.4,
  "ping": 0.65,
  "hi-greeting": 0.7,
  "coach-chat": 0.5,
  "voice-script": 0.4,
  // Extraction, not writing: stay close to what the chat says. (Sent only to
  // models that still take sampling parameters; Sonnet 5.5 takes none.)
  "fan-notes-fill": 0.2,
};

// Pre-4.6 request surface: no adaptive thinking, sampling params accepted.
// Every model NOT listed here is treated as adaptive-only, so adding a model
// to the pricing catalog needs no edit here unless it is a legacy one.
const ANTHROPIC_LEGACY_SAMPLING_MODELS = new Set([
  "claude-haiku-4-5",
  "claude-sonnet-4-5",
  "claude-opus-4-5",
]);

// 4.6 family: adaptive thinking available, `temperature` still accepted while
// thinking is off. Opus 4.7+, Opus 5, Sonnet 5 and Sonnet 5.5 return 400 on any
// sampling parameter, so the default for an unlisted adaptive model is "omit".
const ANTHROPIC_SAMPLING_TOLERANT_MODELS = new Set(["claude-sonnet-4-6", "claude-opus-4-6"]);

// Omitting `thinking` means thinking ON here, so "off" needs an explicit
// switch; otherwise thinking spends the non-adaptive max_tokens cap and the
// answer truncates (stopReason 'max_tokens'). Sonnet 5.5 rejects `disabled`
// with a 400; `between_tools` is its lowest setting (no effort is sent on this
// path, so the API default `high` stays within its effort limit).
const ANTHROPIC_THINKING_OFF_SWITCHES: Record<string, NonNullable<AnthropicGatewayStreamRequest["thinking"]>> = {
  "claude-opus-5": { type: "disabled" },
  "claude-sonnet-5": { type: "disabled" },
  "claude-sonnet-5-5": { type: "between_tools" },
};

export const ANTHROPIC_ADAPTIVE_MAX_TOKENS: Record<GatewayOperationFeature, number> = {
  "fast-reply": 8000,
  "improve-draft": 8000,
  "help-me": 16000,
  "fan-summary": 24000,
  "chat-review": 16000,
  "scan": 24000,
  "ping": 8000,
  "hi-greeting": 8000,
  "coach-chat": 16000,
  // Adaptive thinking counts against max_tokens, so voice-script needs the same
  // ~10x headroom every peer on this model+effort gets (fast-reply 800→8000):
  // at 800 the thinking budget alone truncates the script → stopReason
  // 'max_tokens' → the voice-notes admission guard rejects the source
  // unrecoverably. The non-adaptive FEATURE_MAX_TOKENS cap stays 400.
  "voice-script": 8000,
  // Thinking headroom over the visible cap (high effort on Opus 5.5 by
  // default), sized for merge mode's quotes like the visible cap above: a
  // truncated note is an error for the client, never a result.
  "fan-notes-fill": 16000,
};

const APPROX_CHARS_PER_TOKEN = 4;

function isAdaptiveAnthropicModel(providerModelId: string) {
  return !ANTHROPIC_LEGACY_SAMPLING_MODELS.has(providerModelId);
}

/** Accepts either the gateway model ID or the provider ID. */
export function requiresAnthropicThinking(model: string) {
  return model === "claude-opus-5-5" || model === "anthropic:claude-opus-5-5";
}

function hasRemovedSamplingParams(providerModelId: string) {
  return isAdaptiveAnthropicModel(providerModelId)
    && !ANTHROPIC_SAMPLING_TOLERANT_MODELS.has(providerModelId);
}

function thinkingOffSwitch(providerModelId: string) {
  const thinking = ANTHROPIC_THINKING_OFF_SWITCHES[providerModelId];
  return thinking ? { thinking } : {};
}

function nonnegativeInt(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function estimateTextTokens(text: string) {
  return Math.max(1, Math.ceil(text.length / APPROX_CHARS_PER_TOKEN));
}

/**
 * A cold request's prompt as Anthropic bills it: a cache breakpoint writes the
 * WHOLE prefix up to it (every block since the previous breakpoint, uncached
 * ones included) at its own TTL's rate, and only what follows the last
 * breakpoint is plain input. `blocks` is the prompt in wire order: the system
 * blocks, then the user blocks.
 */
export function estimatePromptCacheCostTokens(blocks: readonly AiGatewayPromptBlock[]) {
  let inputTokens = 0;
  let cacheWrite5mTokens = 0;
  let cacheWrite1hTokens = 0;
  let pendingTokens = 0;

  for (const block of blocks) {
    pendingTokens += estimateTextTokens(block.text);
    if (block.cache === "5m") {
      cacheWrite5mTokens += pendingTokens;
      pendingTokens = 0;
    } else if (block.cache === "1h") {
      cacheWrite1hTokens += pendingTokens;
      pendingTokens = 0;
    }
  }
  inputTokens += pendingTokens;

  return { inputTokens, cacheWrite5mTokens, cacheWrite1hTokens };
}

export function toAnthropicGatewayTextBlocks(
  blocks: readonly AiGatewayPromptBlock[],
): AnthropicGatewayTextBlock[] {
  return blocks.map((block) => {
    if (block.cache === "1h") {
      return {
        type: "text" as const,
        text: block.text,
        cache_control: { type: "ephemeral" as const, ttl: "1h" as const },
      };
    }
    if (block.cache === "5m") {
      return {
        type: "text" as const,
        text: block.text,
        cache_control: { type: "ephemeral" as const },
      };
    }
    return { type: "text" as const, text: block.text };
  });
}

export function getAnthropicGatewayFeatureTemperature(feature: GatewayOperationFeature) {
  return FEATURE_TEMPERATURES[feature];
}

export function resolveAnthropicGatewayRequestTuning(input: {
  providerModelId: string;
  feature: GatewayOperationFeature;
  temperature: number;
  reasoningEffort: AiGatewayReasoningEffort;
  /** Per-request off-switch for adaptive summarized thinking. Anthropic counts
   * thinking tokens inside `max_tokens`, so a caller enforcing a tight output
   * budget (fan-summary short recap: 2048) sets this to keep the cap a PURE
   * output budget. Models with mandatory thinking use low effort instead;
   * the caller must include thinking headroom in its explicit token cap. */
  disableAdaptiveThinking?: boolean | undefined;
}): AnthropicGatewayRequestTuning {
  // Opus 5.5 rejects disabled/between_tools thinking. Even an older client's
  // "off" preference must become low adaptive effort, never the API default.
  if (requiresAnthropicThinking(input.providerModelId)) {
    return {
      maxTokens: ANTHROPIC_ADAPTIVE_MAX_TOKENS[input.feature],
      thinking: { type: "adaptive", display: "summarized" },
      outputConfig: {
        effort: input.disableAdaptiveThinking || input.reasoningEffort === "off"
          ? "low"
          : input.reasoningEffort,
      },
    };
  }
  // "off" on an adaptive model that may switch thinking off runs without
  // thinking, so it needs no thinking headroom: the visible cap, not 10× it.
  const adaptive = isAdaptiveAnthropicModel(input.providerModelId)
    && !input.disableAdaptiveThinking
    && input.reasoningEffort !== "off";
  const maxTokens = adaptive
    ? ANTHROPIC_ADAPTIVE_MAX_TOKENS[input.feature]
    : FEATURE_MAX_TOKENS[input.feature];
  if (!adaptive || input.reasoningEffort === "off") {
    const thinkingOff = thinkingOffSwitch(input.providerModelId);
    if (hasRemovedSamplingParams(input.providerModelId)) {
      return { maxTokens, ...thinkingOff };
    }
    return { maxTokens, temperature: input.temperature, ...thinkingOff };
  }

  return {
    maxTokens,
    thinking: { type: "adaptive", display: "summarized" },
    outputConfig: { effort: input.reasoningEffort },
  };
}

export function buildAnthropicGatewayStreamRequest(
  input: AiGatewayProviderBody,
  options?: {
    disableAdaptiveThinking?: boolean | undefined;
    outputFormat?: AnthropicGatewayOutputFormat | undefined;
  },
): AnthropicGatewayStreamRequest {
  const model = resolveAnthropicGatewayModel(input.model);
  const temperature = input.temperature ?? getAnthropicGatewayFeatureTemperature(input.feature);
  const tuning = resolveAnthropicGatewayRequestTuning({
    providerModelId: model.providerModelId,
    feature: input.feature,
    temperature,
    reasoningEffort: input.reasoningEffort,
    disableAdaptiveThinking: options?.disableAdaptiveThinking,
  });

  return {
    model: model.providerModelId,
    stream: true,
    max_tokens: input.maxTokens ?? tuning.maxTokens,
    system: toAnthropicGatewayTextBlocks(input.prompt.systemBlocks),
    messages: [{
      role: "user",
      content: [
        ...toAnthropicGatewayTextBlocks(input.prompt.userBlocks),
        // Fan-specific images must remain after every cached text prefix.
        ...(input.prompt.images ?? []).map(({ url }) => ({ type: "image" as const, source: { type: "url" as const, url } })),
        ...(input.inlineImages ?? []).map(({ mediaType, data }) => ({
          type: "image" as const,
          source: { type: "base64" as const, media_type: mediaType, data },
        })),
      ],
    }],
    ...(tuning.thinking ? { thinking: tuning.thinking } : {}),
    ...(tuning.outputConfig || options?.outputFormat
      ? {
          output_config: {
            ...(tuning.outputConfig ?? {}),
            ...(options?.outputFormat ? { format: options.outputFormat } : {}),
          },
        }
      : {}),
    ...(tuning.temperature !== undefined ? { temperature: tuning.temperature } : {}),
    ...(ANTHROPIC_SERVER_FALLBACK_MODELS.has(model.providerModelId) ? { fallbacks: "default" as const } : {}),
  };
}

/** The effort a built request runs at, as the ledger records it: Opus 5.5's
 * mandatory thinking turns a requested "off" into low; "off" where thinking
 * is switched off or the model has none. */
export function anthropicGatewayRequestEffort(request: Pick<AnthropicGatewayStreamRequest, "output_config">): string {
  return request.output_config?.effort ?? "off";
}

/** Anthropic's documented visual-token estimate for an image of w×h pixels. */
export function estimateInlineImageTokens(images: readonly AiGatewayInlineImage[] | undefined) {
  return (images ?? []).reduce(
    (sum, image) => sum + Math.ceil(Math.max(1, image.width) / 28) * Math.ceil(Math.max(1, image.height) / 28),
    0,
  );
}

export function estimateAnthropicGatewayRequestCost(
  input: AiGatewayProviderBody,
  options?: { disableAdaptiveThinking?: boolean | undefined },
): AiGatewayCostEstimate {
  const model = resolveAnthropicGatewayModel(input.model);
  const temperature = input.temperature ?? getAnthropicGatewayFeatureTemperature(input.feature);
  const tuning = resolveAnthropicGatewayRequestTuning({
    providerModelId: model.providerModelId,
    feature: input.feature,
    temperature,
    reasoningEffort: input.reasoningEffort,
    disableAdaptiveThinking: options?.disableAdaptiveThinking,
  });
  const { inputTokens, cacheWrite5mTokens, cacheWrite1hTokens } = estimatePromptCacheCostTokens([
    ...input.prompt.systemBlocks,
    ...input.prompt.userBlocks,
  ]);
  const estimate = estimateAiGatewayUsageCost(input.model, {
    inputTokens: inputTokens + (input.prompt.images?.length ?? 0) * 4096
      + estimateInlineImageTokens(input.inlineImages),
    outputTokens: input.maxTokens ?? tuning.maxTokens,
    cacheWriteTokens: cacheWrite5mTokens + cacheWrite1hTokens,
    cacheReadTokens: 0,
    cacheWrite5mTokens,
    cacheWrite1hTokens,
  });

  return {
    ...estimate,
    costApproximate: true,
  };
}

export function normalizeAnthropicGatewayUsage(
  usage: AnthropicGatewayUsageLike | null | undefined,
): NormalizedAnthropicGatewayUsage {
  const inputTokens = nonnegativeInt(usage?.input_tokens);
  const outputTokens = nonnegativeInt(usage?.output_tokens);
  const cacheWriteTokens = nonnegativeInt(usage?.cache_creation_input_tokens);
  const cacheReadTokens = nonnegativeInt(usage?.cache_read_input_tokens);
  const cacheWrite5mTokens = usage?.cache_creation
    ? nonnegativeInt(usage.cache_creation.ephemeral_5m_input_tokens)
    : undefined;
  const cacheWrite1hTokens = usage?.cache_creation
    ? nonnegativeInt(usage.cache_creation.ephemeral_1h_input_tokens)
    : undefined;

  return {
    usage: {
      inputTokens,
      outputTokens,
      cacheWriteTokens,
      cacheReadTokens,
      ...(cacheWrite5mTokens !== undefined ? { cacheWrite5mTokens } : {}),
      ...(cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens } : {}),
    },
    cacheHit: cacheReadTokens > 0,
  };
}
