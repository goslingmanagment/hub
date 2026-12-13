import {
  aiFeatureSettingsOf,
  aiModelFallbacksOf,
  parseAiFeatureEfforts,
  parseAiFeatureModels,
  parseAiFeatureWindows,
  type AiFeatureSettingsMap,
  type AiModelFallbacksMap,
  type AiSettingsEffort,
  type AiSettingsFeature,
} from "@agency_hub_core/shared";

import type { AppContext } from "../../bootstrap.ts";
import { loadEffectiveConfig } from "../../services/effective-config.ts";

/** The owner's live per-feature model, effort, chat window, and per-primary
 * model fallback chains (`aiFeatureModels`, `aiFeatureEfforts`,
 * `aiFeatureWindows`, `aiModelFallbacks`). */
export interface AiFeatureSettings {
  model(feature: string, modelFeature: string): string | undefined;
  effort(feature: string, modelFeature: string): AiSettingsEffort | undefined;
  /** Most latest messages the feature reads; undefined = the client's window. */
  window(feature: string): number | undefined;
  /** Ordered fallback models behind `primaryModel` (empty = no fallback). */
  fallbacks(primaryModel: string): readonly string[];
}

const lastKnownGoodByDb = new WeakMap<object, AiFeatureSettings>();

function settingsOf(
  models: AiFeatureSettingsMap<string>,
  efforts: AiFeatureSettingsMap<AiSettingsEffort>,
  windows: AiFeatureSettingsMap<number>,
  fallbacks: AiModelFallbacksMap,
): AiFeatureSettings {
  // A feature named itself wins; Fix, Hi and Voice otherwise follow their model feature (fast-reply).
  const pick = <T>(map: AiFeatureSettingsMap<T>, feature: string, modelFeature: string): T | undefined =>
    map[feature as AiSettingsFeature] ?? map[modelFeature as AiSettingsFeature];
  return {
    model: (feature, modelFeature) => pick(models, feature, modelFeature),
    effort: (feature, modelFeature) => pick(efforts, feature, modelFeature),
    window: (feature) => windows[feature as AiSettingsFeature],
    fallbacks: (primaryModel) => fallbacks[primaryModel] ?? [],
  };
}

export async function loadAiFeatureSettings(app: Pick<AppContext, "db" | "config" | "logger">): Promise<AiFeatureSettings> {
  try {
    const effective = await loadEffectiveConfig(app.db, app.config);
    const loaded = settingsOf(
      aiFeatureSettingsOf(effective.aiFeatureModels, parseAiFeatureModels),
      aiFeatureSettingsOf(effective.aiFeatureEfforts, parseAiFeatureEfforts),
      aiFeatureSettingsOf(effective.aiFeatureWindows, parseAiFeatureWindows),
      aiModelFallbacksOf(effective.aiModelFallbacks),
    );
    lastKnownGoodByDb.set(app.db as object, loaded);
    return loaded;
  } catch (error) {
    const cached = lastKnownGoodByDb.get(app.db as object);
    if (cached !== undefined) {
      app.logger.warn({ err: error }, "ai feature settings lookup failed; reusing last-known-good settings");
      return cached;
    }
    app.logger.warn({ err: error }, "ai feature settings lookup failed; serving code defaults with fallbacks disabled");
    return settingsOf({}, {}, {}, {});
  }
}
