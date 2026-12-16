// The owner's live per-feature AI settings (2026-10-28): the model, the effort
// and the chat window of each AI feature, as JSON objects keyed by the feature
// (`aiFeatureModels`, `aiFeatureEfforts`, `aiFeatureWindows`). A feature the
// object does not name keeps the code's default. A value is checked on write
// (config-registry `format`), so a stored one always parses.

export const AI_SETTINGS_FEATURES = [
  "fast-reply",
  "improve-draft",
  "help-me",
  "fan-summary",
  "chat-review",
  "ping",
  "hi-greeting",
  "coach-chat",
  "voice-script",
  "fan-notes-fill",
] as const;
export type AiSettingsFeature = (typeof AI_SETTINGS_FEATURES)[number];

/** Models Hub prices (ai-gateway-pricing.ts). */
export const AI_SETTINGS_MODELS = [
  "aistar:gemini-4-neon",
  "aistar:gemini-4-hydrogen",
  "aistar:claude-opus-5-5",
  "aistar:gemini-3.8-flash",
  "aistar:gemini-3.1-pro",
  "aistar:glm-5.4",
  "aistar:deepseek-v4-pro-0813",
  "aistar:deepseek-v4.1-flash-1214",
  "aistar:gpt-6.3-astra",
  "aistar:gpt-6.3-astra-fast",
  "google:gemini-4-hydrogen",
  "google:gemini-4-neon",
  "google:gemini-4-argon",
  "openrouter:google/gemini-4-argon",
  "openrouter:google/gemini-4-neon",
  "openrouter:google/gemini-4-hydrogen",
  "openrouter:anthropic/claude-opus-5.5",
  "openrouter:anthropic/claude-sonnet-5.5",
  "openrouter:z-ai/glm-5.4",
  "anthropic:claude-opus-5-5",
  "anthropic:claude-sonnet-5-5",
  "anthropic:claude-sonnet-5",
  "anthropic:claude-sonnet-4-6",
  "anthropic:claude-sonnet-4-5",
  "anthropic:claude-opus-4-8",
  "anthropic:claude-opus-4-6",
  "anthropic:claude-opus-4-5",
  "anthropic:claude-haiku-4-5",
] as const;

export const AI_SETTINGS_EFFORTS = ["off", "low", "medium", "high", "max"] as const;
export type AiSettingsEffort = (typeof AI_SETTINGS_EFFORTS)[number];

/** A window cap: at most this many latest messages. */
export const AI_SETTINGS_WINDOW_MAX = 3000;

export type AiFeatureSettingsMap<T> = Partial<Record<AiSettingsFeature, T>>;
type Parse<T> = { ok: true; value: AiFeatureSettingsMap<T> } | { ok: false; error: string };

function parseFeatureMap<T>(text: string, example: string, valueOf: (raw: unknown) => T | null, expected: string): Parse<T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: `is not JSON: an object keyed by feature, e.g. ${example}` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: `is an object keyed by feature, e.g. ${example}` };
  }
  const value: AiFeatureSettingsMap<T> = {};
  for (const [feature, raw] of Object.entries(parsed)) {
    if (!(AI_SETTINGS_FEATURES as readonly string[]).includes(feature)) {
      return { ok: false, error: `unknown feature "${feature}"; features: ${AI_SETTINGS_FEATURES.join(", ")}` };
    }
    const item = valueOf(raw);
    if (item === null) {
      return { ok: false, error: `"${feature}" must be ${expected}` };
    }
    value[feature as AiSettingsFeature] = item;
  }
  return { ok: true, value };
}

export function parseAiFeatureModels(text: string): Parse<string> {
  return parseFeatureMap(
    text,
    `{"coach-chat": "anthropic:claude-opus-5-5"}`,
    (raw) => (typeof raw === "string" && (AI_SETTINGS_MODELS as readonly string[]).includes(raw) ? raw : null),
    `one of ${AI_SETTINGS_MODELS.join(", ")}`,
  );
}

export function parseAiFeatureEfforts(text: string): Parse<AiSettingsEffort> {
  return parseFeatureMap(
    text,
    `{"fast-reply": "high"}`,
    (raw) => (typeof raw === "string" && (AI_SETTINGS_EFFORTS as readonly string[]).includes(raw) ? (raw as AiSettingsEffort) : null),
    `one of ${AI_SETTINGS_EFFORTS.join(", ")}`,
  );
}

export function parseAiFeatureWindows(text: string): Parse<number> {
  return parseFeatureMap(
    text,
    `{"fast-reply": 25}`,
    (raw) => (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= AI_SETTINGS_WINDOW_MAX ? raw : null),
    `a whole number of messages from 1 to ${AI_SETTINGS_WINDOW_MAX}`,
  );
}

/** The stored value, parsed; an unset or unparsable one reads as no overrides. */
export function aiFeatureSettingsOf<T>(text: string | undefined, parse: (text: string) => Parse<T>): AiFeatureSettingsMap<T> {
  if (text === undefined) return {};
  const parsed = parse(text);
  return parsed.ok ? parsed.value : {};
}

/** Maximum fallback models listed behind one primary model. */
export const AI_MODEL_FALLBACKS_MAX_HOPS = 4;

/** Default acyclic fallback chains strictly inside AI STAR. */
export const DEFAULT_MODEL_FALLBACKS: Readonly<Record<string, readonly string[]>> = {
  "aistar:gemini-4-neon": [
    "aistar:claude-opus-5-5",
    "aistar:gemini-3.8-flash",
    "aistar:gemini-3.1-pro",
  ],
  "aistar:gemini-4-hydrogen": [
    "aistar:claude-opus-5-5",
    "aistar:gemini-3.8-flash",
    "aistar:gemini-3.1-pro",
  ],
  "aistar:claude-opus-5-5": [
    "aistar:gemini-3.8-flash",
    "aistar:gemini-3.1-pro",
  ],
  "aistar:gemini-3.8-flash": [
    "aistar:gemini-3.1-pro",
  ],
  "aistar:glm-5.4": [
    "aistar:deepseek-v4.1-flash-1214",
    "aistar:gemini-3.8-flash",
  ],
  "aistar:deepseek-v4-pro-0813": [
    "aistar:deepseek-v4.1-flash-1214",
    "aistar:gemini-3.8-flash",
  ],
  "aistar:deepseek-v4.1-flash-1214": [
    "aistar:gemini-3.8-flash",
    "aistar:gemini-3.1-pro",
  ],
  "aistar:gpt-6.3-astra": [
    "aistar:glm-5.4",
    "aistar:deepseek-v4.1-flash-1214",
    "aistar:gemini-3.8-flash",
  ],
  "aistar:gpt-6.3-astra-fast": [
    "aistar:glm-5.4",
    "aistar:deepseek-v4.1-flash-1214",
    "aistar:gemini-3.8-flash",
  ],
};

export type AiModelFallbacksMap = Record<string, string[]>;
type FallbacksParse = { ok: true; value: AiModelFallbacksMap } | { ok: false; error: string };

const KNOWN_AI_SETTINGS_MODEL_SET: ReadonlySet<string> = new Set(AI_SETTINGS_MODELS);

/**
 * Parses `aiModelFallbacks`: JSON object mapping a known primary model to 0..4
 * distinct known fallback models without self-references or cycles. `{}` is a
 * valid kill-switch that turns automatic fallback off globally.
 */
export function parseAiModelFallbacks(text: string): FallbacksParse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      error: `is not JSON: an object keyed by model, e.g. {"aistar:gemini-4-neon": ["aistar:claude-opus-5-5"]}`,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      error: `is an object keyed by model, e.g. {"aistar:gemini-4-neon": ["aistar:claude-opus-5-5"]}`,
    };
  }
  const graph: AiModelFallbacksMap = {};
  for (const [primary, rawList] of Object.entries(parsed)) {
    if (!KNOWN_AI_SETTINGS_MODEL_SET.has(primary)) {
      return { ok: false, error: `unknown primary model "${primary}"` };
    }
    if (!Array.isArray(rawList)) {
      return { ok: false, error: `"${primary}" must be an array of model IDs` };
    }
    if (rawList.length > AI_MODEL_FALLBACKS_MAX_HOPS) {
      return { ok: false, error: `"${primary}" may list at most ${AI_MODEL_FALLBACKS_MAX_HOPS} fallback models` };
    }
    const seen = new Set<string>();
    const list: string[] = [];
    for (const item of rawList) {
      if (typeof item !== "string" || !KNOWN_AI_SETTINGS_MODEL_SET.has(item)) {
        return { ok: false, error: `"${primary}" contains unknown fallback model "${String(item)}"` };
      }
      if (item === primary) {
        return { ok: false, error: `"${primary}" cannot fall back to itself` };
      }
      if (seen.has(item)) {
        return { ok: false, error: `"${primary}" repeats fallback model "${item}"` };
      }
      seen.add(item);
      list.push(item);
    }
    graph[primary] = list;
  }

  // Reject any cycle across the fallback map via 3-color DFS.
  const state = new Map<string, 1 | 2>();
  function visit(node: string): string | null {
    const current = state.get(node);
    if (current === 1) return node;
    if (current === 2) return null;
    state.set(node, 1);
    for (const next of graph[node] ?? []) {
      const cycle = visit(next);
      if (cycle !== null) return cycle;
    }
    state.set(node, 2);
    return null;
  }
  for (const primary of Object.keys(graph)) {
    const cycle = visit(primary);
    if (cycle !== null) {
      return { ok: false, error: `fallback cycle involving "${cycle}"` };
    }
  }
  return { ok: true, value: graph };
}

function cloneDefaultModelFallbacks(): AiModelFallbacksMap {
  const out: AiModelFallbacksMap = {};
  for (const [primary, fallbacks] of Object.entries(DEFAULT_MODEL_FALLBACKS)) {
    out[primary] = [...fallbacks];
  }
  return out;
}

/**
 * The stored fallback map, parsed: undefined falls back to DEFAULT_MODEL_FALLBACKS;
 * valid `{}` returns `{}` (kill-switch); malformed text fails safe to `{}`.
 */
export function aiModelFallbacksOf(text: string | undefined): AiModelFallbacksMap {
  if (text === undefined) {
    return cloneDefaultModelFallbacks();
  }
  const parsed = parseAiModelFallbacks(text);
  return parsed.ok ? parsed.value : {};
}
