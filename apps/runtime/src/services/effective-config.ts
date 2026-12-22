// Live effective-config provider (Stage B1). It overlays the overrides that are
// ACTUALLY wired to a runtime read-site (`runtimeApply === 'live'` in the registry)
// onto the boot AppConfig, so every wired read-site and the heartbeat both consume
// the same value. Gating the overlay on the live set means a key that is not yet
// wired (boot/none) is never reported as "applied" — the heartbeat's `running`
// snapshot stays an honest reflection of what the process reads.
//
// The merge is split into a PURE helper (`applyEffectiveOverrides`) so the gating,
// clamping and source rules are unit-testable without a database; `loadEffectiveConfig`
// is the single impure entry point and performs exactly one getConfigOverrides read.

import type { ConfigOverrideRecord, Database } from "@agency_hub_core/db";
import { getConfigOverride, getConfigOverrides } from "@agency_hub_core/db";
import type { AppConfig } from "@agency_hub_core/shared";
import { CONFIG_DESCRIPTORS, getDescriptor, validateConfigOverride } from "@agency_hub_core/shared";

/** The keys wired to the live runtime overlay, DERIVED from the registry as exactly the
 *  descriptors with `runtimeApply === 'live'` — the single source of truth. An override
 *  only takes live effect (and only counts as applied in the heartbeat) for a key in
 *  this set. Widen by flipping a descriptor to 'live' (and wiring its read-site), not by
 *  editing a hardcoded list. Kept exported as a Set for its existing consumers. */
export const LIVE_CONFIG_KEYS = new Set<string>(
  CONFIG_DESCRIPTORS.filter((descriptor) => descriptor.runtimeApply === "live").map((d) => d.key),
);

/** PURE overlay: clone `config` and, for each `runtimeApply === 'live'` key that has a
 *  (re-validated, clamped) override, write the validated value into the matching
 *  AppConfig field. An override the validator rejects — including a hand-written
 *  out-of-range value of an `outOfRange: 'reject'` key such as the Fansly pause — is
 *  skipped, so the env value stays. Boot-mode and non-overridable (none) keys are ignored
 *  so they never appear applied via the live overlay. Returns `config` unchanged when
 *  nothing applies. */
export function applyEffectiveOverrides(
  config: AppConfig,
  overrides: Map<string, ConfigOverrideRecord>,
): AppConfig {
  if (overrides.size === 0) {
    return config;
  }

  let merged: AppConfig | null = null;
  for (const key of LIVE_CONFIG_KEYS) {
    const override = overrides.get(key);
    if (override === undefined) continue;

    const descriptor = getDescriptor(key);
    if (!descriptor || descriptor.runtimeApply !== "live") {
      continue;
    }
    if (descriptor.configField == null) continue;

    const validated = validateConfigOverride(key, override.value);
    if (!validated.ok) continue;

    merged ??= { ...config };
    (merged as unknown as Record<string, unknown>)[descriptor.configField as string] = validated.value;
  }

  return merged ?? config;
}

/** A stored override the process could not read. */
export interface StoredOverrideProblem {
  key: string;
  error: string;
}

/**
 * The stored overrides of these keys that no longer validate. Pure.
 *
 * The write refuses a value that does not parse, but a row can still go bad later: a hand-written SQL fix, or a parser a
 * later PR makes stricter. The overlay above skips such a row silently and serves the environment value in its place,
 * which for a switch is failing OPEN. So a switch looks at its stored rows itself.
 */
export function storedOverrideProblems(
  keys: readonly string[],
  overrides: ReadonlyMap<string, { value: unknown }>,
): StoredOverrideProblem[] {
  return keys.flatMap((key) => {
    const override = overrides.get(key);
    if (override === undefined) {
      return [];
    }
    const validated = validateConfigOverride(key, override.value);
    return validated.ok ? [] : [{ key, error: `the stored override is refused: ${validated.error}` }];
  });
}

type BooleanConfigKey = {
  [K in keyof AppConfig]-?: NonNullable<AppConfig[K]> extends boolean ? K : never;
}[keyof AppConfig] & string;

/**
 * Off-by-default switches that fail CLOSED: on only when the effective value is `true` and the stored override, if there
 * is one, is readable. A broken row reads `false` even while the environment says `true`. `effective` is
 * `applyEffectiveOverrides(config, overrides)` of the same read. Pure; the problems are for the caller to log.
 */
export function readFailClosedSwitches<K extends BooleanConfigKey>(
  keys: readonly K[],
  effective: Partial<Pick<AppConfig, K>>,
  overrides: ReadonlyMap<string, { value: unknown }>,
): { switches: Record<K, boolean>; problems: StoredOverrideProblem[] } {
  const problems = storedOverrideProblems(keys, overrides);
  const unreadable = new Set(problems.map((problem) => problem.key));
  const switches = Object.fromEntries(
    keys.map((key) => [key, !unreadable.has(key) && effective[key] === true]),
  ) as Record<K, boolean>;
  return { switches, problems };
}

/** Load the live effective config: one getConfigOverrides read layered over the boot
 *  config via the pure overlay above. The heartbeat and every wired read-site call
 *  this so `running` == what the process actually consumes. */
export async function loadEffectiveConfig(db: Database, config: AppConfig): Promise<AppConfig> {
  const overrides = await getConfigOverrides(db);
  return applyEffectiveOverrides(config, overrides);
}

/** One live field of the effective config, read through its single override row
 *  instead of the whole scope. The row goes through the same pure overlay, so for
 *  every stored state the result equals `(await loadEffectiveConfig(db, config))[key]`:
 *  no row → the boot value; a valid row → the validated value; a row the validator
 *  rejects (an out-of-range Fansly pause) → the boot value. Read fresh on every call,
 *  no cache; a database error throws. `key` must be a live registry key whose
 *  `configField` is the same name. */
export async function loadEffectiveConfigField<K extends keyof AppConfig & string>(
  db: Database,
  config: AppConfig,
  key: K,
): Promise<AppConfig[K]> {
  const descriptor = getDescriptor(key);
  if (!LIVE_CONFIG_KEYS.has(key) || descriptor?.configField !== key) {
    throw new Error(`loadEffectiveConfigField: "${key}" is not a live config key read into the same field`);
  }
  const override = await getConfigOverride(db, key);
  const overrides = new Map<string, ConfigOverrideRecord>();
  if (override !== null) overrides.set(key, override);
  return applyEffectiveOverrides(config, overrides)[key];
}
