import type { ContentopsProbe } from "./services/content-screens-moved.ts";
import type { PageBrowserEndpoints } from "./services/egress/page-browser-login.ts";
import { ofapiCollectionPolicyHooks } from "./services/ofapi-collection-policy.ts";
import {
  assertRuntimeSchemaReady,
  createDb,
  createPool,
  readErasureStamp,
  RUNTIME_POOL_LIFETIME,
  type Database,
  type PoolLifetime,
} from "@agency_hub_core/db";
import {
  anthropicKeyPoolEntries,
  createLogger,
  loadConfig,
  listRetiredFanslyEnv,
  type SkippedOverride,
} from "@agency_hub_core/shared";

import { loadBootConfig } from "./services/boot-config.ts";
import { loadEffectiveConfigField } from "./services/effective-config.ts";
import { ReadMemo, attachMemo } from "./services/read-memo.ts";
import { createOfapiCreditSpendSink } from "./services/ofapi-credits.ts";
import type { OfapiClient } from "./services/ofapi.ts";
import type { ProxyCheckOverrides } from "./services/page-browser-proxy-entry.ts";
import { hasServiceEgressProxy } from "./services/egress/service-proxy.ts";
import { ofapiCredentialPolicy } from "./services/ofapi-credential-policy.ts";
import { createOfapiClient } from "./services/ofapi.ts";
import type { AiGatewayProvider } from "./services/ai-gateway.ts";
import { createAnthropicAiGatewayProvider } from "./services/ai-gateway-anthropic-provider.ts";
import {
  createAistarAiGatewayProvider,
  createGoogleAiGatewayProvider,
  createOpenrouterAiGatewayProvider,
} from "./services/ai-gateway-openrouter-provider.ts";
import {
  createAiGatewayResilienceController,
  type AiGatewayResilienceController,
} from "./services/ai-gateway-resilience.ts";
import {
  createAnthropicAccountPool,
  type AnthropicAccountPool,
} from "./services/ai-provider-account-pool.ts";
import {
  createElevenLabsVoiceProvider,
  type VoiceTtsProvider,
} from "./services/voice-elevenlabs-provider.ts";
import {
  createFanslySendGuards,
  type FanslySendGuardRegistry,
  type FanslySendHolderRole,
} from "./services/fansly-send-guard/index.ts";

export interface AppContext {
  /** The env config with the boot-applied DB overrides applied (see
   *  applyBootOverrides). Equal to the raw env config when there are no boot overrides. */
  config: ReturnType<typeof loadConfig>;
  /** The PRE-boot-apply env config (raw `loadConfig()`), before any DB override merge.
   *  The config view and the CLI read the env baseline from it, never the boot-applied
   *  `config`. Optional so existing AppContext literals (tests, codegen) need not provide
   *  it; createAppContext always populates it. */
  rawConfig?: ReturnType<typeof loadConfig> | undefined;
  /** Boot-apply overrides that were rejected at start (an invalid value, or a stray row
   *  for a key nothing reads; a retired key's leftover row is not reported). The heartbeat publishes these in its snapshot so the
   *  dashboard can surface an ignored override per instance. Empty for a clean boot.
   *  Optional so existing AppContext literals (tests, codegen) need not provide it;
   *  createAppContext always populates it, so production behavior is exact. */
  bootSkipped?: SkippedOverride[] | undefined;
  logger: ReturnType<typeof createLogger>;
  pool: ReturnType<typeof createPool>;
  db: Database;
  /** The api's own small read-only pool for the heavy statistics reads (services/analytics-budget.ts): a burst of
   *  them waits there, never for `pool`'s connections the extension's beats, sign-ins and writes need. Only the api
   *  role builds it; absent elsewhere (and in AppContext literals), where `analyticsDbOf` falls back to `db`. */
  analyticsPool?: ReturnType<typeof createPool> | undefined;
  analyticsDb?: Database | undefined;
  /** The api's memory of Workboard's reads (services/read-memo.ts), one for both pools. Only the api role has one:
   *  absent elsewhere (and in AppContext literals), where every read computes. */
  memo?: ReadMemo | undefined;
  // onlyfansapi.com management client; absent when OFAPI_API_KEY is not set
  // (admin webhook registration then 503s). Optional so existing AppContext
  // literals (tests, codegen) need not provide it.
  ofapi?: OfapiClient | undefined;
  // Provider execution is deliberately absent until the C6c provider slice wires
  // a real implementation. Tests may inject a fake provider to exercise SSE
  // plumbing without external network calls.
  aiGatewayProvider?: AiGatewayProvider | undefined;
  // Second provider ("openrouter:*" models route here); absent
  // when OPENROUTER_API_KEY is unset — implemented-but-unkeyed ships fine.
  aiGatewayOpenrouterProvider?: AiGatewayProvider | undefined;
  // AI STAR proxy provider ("aistar:*" models route here); absent
  // when AISTAR_API_KEY is unset — implemented-but-unkeyed ships fine.
  aiGatewayAistarProvider?: AiGatewayProvider | undefined;
  aiGatewayGoogleProvider?: AiGatewayProvider | undefined;
  /** In-process per-model circuit breakers and per-vendor Retry-After gates. */
  aiGatewayResilience?: AiGatewayResilienceController | undefined;
  // The Anthropic accounts of ANTHROPIC_API_KEYS (or the single
  // ANTHROPIC_API_KEY) that the gateway and the image describer spend in
  // order; absent without a key.
  anthropicAccountPool?: AnthropicAccountPool | null | undefined;
  // Voice notes vendor TTS (ElevenLabs). Constructed whenever ELEVENLABS_API_KEY
  // and the complete service proxy are configured at boot — INDEPENDENT of the
  // live voiceNotesEnabled flag, which is a DB override bootstrap never sees.
  // Undefined when either boot dependency is absent (admission then 503s
  // voice_provider_unavailable).
  voiceTtsProvider?: VoiceTtsProvider | undefined;
  /** Where the API reaches a page's browser (Project Browser PR 15): its
   *  operator's /rpc and its screen on pb-control. Absent: the container's
   *  own addresses. Tests point it at fakes. */
  pageBrowserEndpoints?: PageBrowserEndpoints | undefined;
  /** How often the API looks whether each open screen of a page's browser
   *  is still the owner's (its session, its login), and how long a look may
   *  take before the screen closes without its answer. Absent: 1 s each.
   *  Tests change them. */
  pageBrowserScreenWatch?: { everyMs?: number; deadlineMs?: number } | undefined;
  /** TESTS ONLY: the owner's check of a page browser's proxy (Project
   *  Browser, owner decision 2026-10-15) against this machine — its IP-info
   *  services behind a local SOCKS5, loopback proxies let through. Absent:
   *  the real services, public proxies only. */
  pageBrowserProxyCheck?: ProxyCheckOverrides | undefined;
  /** The clock of the AI prompts' `Now:` line (modules/ai/features), in unix
   *  ms. Absent: the wall clock. Tests pin it, so two generations a minute
   *  apart still build one prompt. */
  aiPromptClock?: (() => number) | undefined;
  /** The process's Fansly send-guard registry (plan §2.5). No runtime sender
   *  captures a page through it any more (step 4): it is this process's holder
   *  identity — for the journal of the identity check without a page, the
   *  termination sweeper and the CLI. createAppContext always sets it and
   *  closes it; optional so AppContext literals (tests) need not provide it —
   *  `getFanslySendGuards` then builds one on first use. */
  fanslySendGuards?: FanslySendGuardRegistry | undefined;
  /** How long this process's pooled connections live — `pool`'s, and the
   *  pg-boss pool a role builds next to it. Set for the long-lived roles;
   *  absent for the CLI and for AppContext literals (node-postgres' 10 s idle
   *  close lets a one-shot command exit). */
  poolLifetime?: PoolLifetime | undefined;
  /** Whether ContentOps answers, asked before Hub sends a person to its «Публикации» or «Статистика»
   *  (services/content-screens-moved.ts). Absent: its real `/healthz`. Tests point it at a fake. */
  contentopsProbe?: ContentopsProbe | undefined;
  close(): Promise<void>;
}

export interface CreateAppContextOptions {
  /** The role in this process's Fansly holder identity (journal and status).
   *  The long-lived runtimes pass theirs; everything else is the CLI. */
  processRole?: FanslySendHolderRole;
}

const LONG_LIVED_ROLES: ReadonlySet<FanslySendHolderRole> = new Set(["api", "worker", "scheduler", "sync"]);

/** The api's statistics pool: a few read-only sessions, bounded so a stuck read fails instead of holding one. One for
 *  each turn of the budget's two lanes (services/analytics-budget.ts: 3 + 2) and one over. */
export const ANALYTICS_POOL_MAX = 6;

/** Where the heavy statistics reads run: the api's analytics pool, else the main one. */
export function analyticsDbOf(app: Pick<AppContext, "db" | "analyticsDb">): Database {
  return app.analyticsDb ?? app.db;
}

/** A long-lived role keeps its idle connections; anything else closes them fast. */
export function poolLifetimeForRole(role: FanslySendHolderRole | undefined): PoolLifetime | undefined {
  return role !== undefined && LONG_LIVED_ROLES.has(role) ? RUNTIME_POOL_LIFETIME : undefined;
}

export async function createAppContext(options: CreateAppContextOptions = {}): Promise<AppContext> {
  // Env config. loadConfig validates the env values here. The
  // logger is built from the env logLevel (runtimeApply: 'none', never boot-applied).
  const rawConfig = loadConfig();
  const logger = createLogger(rawConfig.logLevel);

  // The config keys of the legacy Fansly engine are gone (step 4, plan §14):
  // an env var that still names one is dropped unparsed. Said once per
  // long-lived process, naming only the ones set: a CLI run's stdout stays its
  // own output.
  const retiredFanslyEnv = listRetiredFanslyEnv(process.env);
  if (options.processRole !== undefined && options.processRole !== "cli" && retiredFanslyEnv.length > 0) {
    logger.warn(
      { envVars: retiredFanslyEnv },
      "Retired Fansly env vars are set and ignored: their config keys went with the legacy Fansly engine, and every Fansly request is the Sync Engine's (FANSLY_DEFAULT_DELAY_MS × (1 + 0–20 %) between a page's requests); remove them from the env",
    );
  }

  if (options.processRole === "api" && (rawConfig.connectivityEnvProblems ?? []).length > 0) {
    logger.warn(
      { problems: rawConfig.connectivityEnvProblems },
      "Connection diagnostics: an env value is unreadable and reads as absent until it is fixed",
    );
  }

  const poolLifetime = poolLifetimeForRole(options.processRole);
  const pool = createPool(rawConfig.databaseUrl, {
    applicationName: `hub-${options.processRole ?? "cli"}`,
    ...(poolLifetime === undefined ? {} : { lifetime: poolLifetime }),
  });
  // The api alone serves the statistics screens: their reads get a pool of their own (the main one stays as it is).
  const analyticsPool = options.processRole === "api"
    ? createPool(rawConfig.databaseUrl, {
      applicationName: "hub-api-analytics",
      max: ANALYTICS_POOL_MAX,
      readOnly: true,
      // The way back without a release: HUB_ANALYTICS_PLANNER=default in the env and a recreated api container.
      ssdPlanner: process.env.HUB_ANALYTICS_PLANNER !== "default",
      ...(poolLifetime === undefined ? {} : { lifetime: poolLifetime }),
      timeouts: {
        connectionTimeoutMillis: 15_000,
        statementTimeoutMs: 120_000,
        lockTimeoutMs: 5_000,
        idleInTransactionSessionTimeoutMs: 30_000,
      },
    })
    : undefined;
  try {
    await assertRuntimeSchemaReady(pool);

    const db = createDb(pool);

    // Apply the boot-applied DB overrides onto the env config exactly once, before
    // anything reads config (the AI gateway providers). Fails closed (A31).
    const { config, bootSkipped } = await loadBootConfig(db, rawConfig, logger);

    const fanslySendGuards = createFanslySendGuards({
      db,
      config,
      logger,
      role: options.processRole ?? "cli",
    });
    const ofapi = config.ofapiApiKey
      ? createOfapiClient({
        ...(config.ofapiBaseUrl === undefined ? {} : { baseUrl: config.ofapiBaseUrl }),
        apiKey: config.ofapiApiKey,
        ...ofapiCredentialPolicy(db, config, logger),
        ...ofapiCollectionPolicyHooks(db, error => logger.warn({ error }, "Collection usage settlement pending")),
        ...(config.ofapiRestDelayMs === undefined ? {} : { restDelayMs: config.ofapiRestDelayMs }),
        onCreditSpend: createOfapiCreditSpendSink({ db, logger, config }),
      })
      : undefined;
    // Preflight failure leaves database-only work available; stateful dispatch stays closed.
    // Every role starts the /whoami here; the api alone builds its server while
    // it is in flight (an OFAPI write still awaits it, assertCredentialReady),
    // and close() lets it settle before the pool ends.
    const ofapiPreflight: Promise<unknown> = ofapi?.getCredentialPreflight?.() ?? Promise.resolve(undefined);
    if (options.processRole !== "api") await ofapiPreflight;
    const anthropicAccountPool = createAnthropicAccountPool({
      db,
      logger,
      entries: anthropicKeyPoolEntries(config),
    });
    const aiGatewayProvider = config.chatMuseAiGatewayEnabled && anthropicAccountPool
      ? createAnthropicAiGatewayProvider({ accountPool: anthropicAccountPool })
      : undefined;
    const aiGatewayOpenrouterProvider = config.chatMuseAiGatewayEnabled && config.openrouterApiKey
      ? createOpenrouterAiGatewayProvider({ apiKey: config.openrouterApiKey })
      : undefined;
    const aiGatewayAistarProvider = config.chatMuseAiGatewayEnabled && config.aistarApiKey
      ? createAistarAiGatewayProvider({
        apiKey: config.aistarApiKey,
        ...(config.aistarBaseUrl !== undefined ? { baseUrl: config.aistarBaseUrl } : {}),
        requireHttps: config.isProduction,
      })
      : undefined;
    const aiGatewayGoogleProvider = config.chatMuseAiGatewayEnabled && config.vertexApiKey && config.vertexProjectId
      ? createGoogleAiGatewayProvider({
        apiKey: config.vertexApiKey,
        projectId: config.vertexProjectId,
        location: config.vertexLocation,
        retryLocation: config.vertexRetryLocation,
      })
      : undefined;
    const aiGatewayResilience = createAiGatewayResilienceController();
    // Construct on KEY + ROUTE readiness — deliberately NOT gated on
    // voiceNotesEnabled. That flag remains the live admission-time spend gate.
    const voiceTtsProvider = config.elevenLabsApiKey && hasServiceEgressProxy(config)
      ? createElevenLabsVoiceProvider({ apiKey: config.elevenLabsApiKey })
      : undefined;

    const analyticsDb = analyticsPool === undefined ? undefined : createDb(analyticsPool);
    let memo: ReadMemo | undefined;
    if (options.processRole === "api") {
      memo = new ReadMemo({
        // On the main pool whoever asks: an answer from the memory never waits behind the statistics pool.
        readGuard: async () => {
          const [enabled, erasure] = await Promise.all([loadEffectiveConfigField(db, config, "workboardMemo"), readErasureStamp(db)]);
          return { enabled: enabled === true, ...erasure };
        },
        onRefreshError: (error, key) => logger.warn({ err: error, key: key.split("\u0000")[0]!.split("|")[0] }, "a remembered read could not be refreshed"),
      });
      attachMemo(db, memo);
      if (analyticsDb !== undefined) attachMemo(analyticsDb, memo);
    }

    return {
      config,
      rawConfig,
      bootSkipped,
      logger,
      pool,
      db,
      analyticsPool,
      analyticsDb,
      memo,
      ofapi,
      aiGatewayProvider,
      aiGatewayOpenrouterProvider,
      aiGatewayAistarProvider,
      aiGatewayGoogleProvider,
      aiGatewayResilience,
      anthropicAccountPool,
      voiceTtsProvider,
      fanslySendGuards,
      poolLifetime,
      async close() {
        // Before the pool ends: the api's preflight writes its result, and a
        // lease still held (none at run time since step 4) its completion.
        await ofapiPreflight.catch(() => undefined);
        await fanslySendGuards.close();
        await analyticsPool?.end().catch(() => undefined);
        await pool.end();
      },
    };
  } catch (error) {
    await analyticsPool?.end().catch(() => undefined);
    await pool.end().catch(() => undefined);
    throw error;
  }
}
