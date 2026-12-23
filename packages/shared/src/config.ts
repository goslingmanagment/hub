import { config as loadDotEnv } from "dotenv";
import { z } from "zod";

import { DEFAULT_MODEL_FALLBACKS } from "./ai-feature-settings.ts";
import {
  CAPTURE_ENGINE_CAS_MODES,
  type CaptureEngineCasMode,
  parseCaptureEngineCasPages,
} from "./capture-engine-cas.ts";
import { parseCatalogBatchEpochs } from "./catalog-batch-epochs.ts";
import { FANSLY_PAUSE_MAX_MS, FANSLY_PAUSE_MIN_MS } from "./fansly-pause.ts";
import { PUBLICATION_FILE_MAX_MB_DEFAULT, PUBLICATION_FILES_MAX_TOTAL_GB_DEFAULT } from "./publication-files.ts";
import { assertProxyTargetAllowed } from "./proxy.ts";
import { agentExportPolicyValues, type AgentExportPolicyValue } from "./types.ts";
import {
  buildProxyConfig,
  getServiceEgressProxyUrlError,
} from "./proxy-string.ts";

export const OFAPI_MIRROR_BUDGET_DEFAULTS = {
  globalDailyCreditBudget: 7_000,
  principalDailyCallCap: 4_000,
  principalDailyCreditCap: 4_000,
} as const;

const optionalTrimmedStringSchema = z.preprocess((value) => {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  return value;
}, z.string().min(1).optional());

const optionalPositiveIntSchema = z.preprocess((value) => {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  return value;
}, z.coerce.number().int().positive().optional());

const optionalTelegramHourSchema = z.preprocess((value) => {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  return value;
}, z.coerce.number().int().min(0).max(23).optional());

const booleanSchema = z.preprocess((value) => {
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") {
      return true;
    }
    if (normalized === "false") {
      return false;
    }
  }

  return value;
}, z.boolean());

// `true` trusts the whole x-forwarded-for chain, which lets a client spoof
// `request.ip` whenever any hop forwards client-supplied XFF (audit P-9).
// A hop count (e.g. "1" for the single TLS proxy) or an IP/CIDR allowlist
// narrows trust to the proxies actually in front of the API.
const trustProxySchema = z
  .string()
  .trim()
  .default("false")
  .transform((value) => {
    const normalized = value.toLowerCase();
    if (normalized === "" || normalized === "false") {
      return false;
    }
    if (normalized === "true") {
      return true;
    }
    if (/^\d+$/.test(normalized)) {
      return Number.parseInt(normalized, 10);
    }
    return value;
  });

const vertexLocationSchema = z.enum(["global", "eu", "us"]);
export type VertexLocation = z.infer<typeof vertexLocationSchema>;

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  APP_ENCRYPTION_KEY: z.string().min(1),
  APP_ENCRYPTION_KEY_RING: optionalTrimmedStringSchema,
  APP_ENCRYPTION_KEY_VERSION: z.coerce.number().int().positive().default(1),
  LOG_LEVEL: z.string().default("info"),
  API_HOST: z.string().default("0.0.0.0"),
  API_PORT: z.coerce.number().int().positive().default(3000),
  TRUST_PROXY: trustProxySchema,
  SESSION_TTL_DAYS: z.coerce.number().int().positive().default(30),
  FANSLY_BASE_URL: z.string().url().default("https://apiv3.fansly.com/api/v1"),
  SYNC_HTTP_TRACE_FILE: optionalTrimmedStringSchema,
  SYNC_HTTP_ATTEMPT_TRACE_STDOUT: booleanSchema.default(false),
  FANSLY_DEFAULT_DELAY_MS: optionalPositiveIntSchema,
  ONLYFANS_DEFAULT_DELAY_MS: z.coerce.number().int().positive().default(1000),
  // On-box lake root for tiered Parquet exports (Q3 declined).
  LAKE_DIR: z.string().min(1).default("lake"),
  // Files of publications (wall posts, docs/plans/2026-10-23-wall-posts PR 3):
  // the bytes wait here, on the server's disk, until 7 days after their posts
  // finish — never in Postgres or observations. Production mounts a host
  // directory at the absolute path compose sets.
  PUBLICATION_FILES_DIR: z.string().min(1).default("publication-files"),
  PUBLICATION_FILE_MAX_MB: z.coerce.number().int().positive().default(PUBLICATION_FILE_MAX_MB_DEFAULT),
  PUBLICATION_FILES_MAX_TOTAL_GB: z.coerce.number().int().positive().default(PUBLICATION_FILES_MAX_TOTAL_GB_DEFAULT),
  SYNC_PAGE_EXECUTOR_CONCURRENCY: z.coerce.number().int().positive().default(4),
  SYNC_OBSERVABILITY_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  HEALTH_SYNC_LIGHT_MAX_AGE_MINUTES: z.coerce.number().int().positive().default(180),
  HEALTH_SYNC_MONITORING_TOKEN: optionalTrimmedStringSchema,
  TELEGRAM_BOT_TOKEN: optionalTrimmedStringSchema,
  TELEGRAM_CHAT_ID: optionalTrimmedStringSchema,
  TELEGRAM_REPORT_HOUR: optionalTelegramHourSchema,
  // Hub's Telegram messages in Russian (alerts, the daily report, the digest): the owner's live switch, off = English.
  TELEGRAM_RUSSIAN: booleanSchema.default(false),
  // The team's shift numbers from the stored table (`shift_numbers`, products package N): the owner's live switch,
  // off = computed live as before.
  TEAM_NUMBERS_FROM_TABLE: booleanSchema.default(false),
  // The team's closed shifts from the shift book (`shifts.work`, `chatter_visits`, 0469): the owner's live switch,
  // off = computed live from the minutes as before.
  TEAM_SHIFTS_FROM_TABLE: booleanSchema.default(false),
  // Workboard's speed (lean plan 2026-12-23): each its own live switch, all off until turned on.
  WORKBOARD_MEMO: booleanSchema.default(false),
  WORKBOARD_LIVE: booleanSchema.default(false),
  WORKBOARD_BOOT: booleanSchema.default(false),
  WORKBOARD_WARM_REPORT: booleanSchema.default(false),
  // Сообщения людям (package S): the sender's own bot (unset: nothing leaves) and the owner's two live settings.
  PEOPLE_TELEGRAM_BOT_TOKEN: optionalTrimmedStringSchema,
  PEOPLE_MESSAGE_KINDS: z.string().default("{}"),
  PEOPLE_MESSAGE_CHATS: z.string().default("{}"),
  // Custom orders that keep themselves true (customs facts spec): the owner's live switch (off) and the tiers'
  // correction (custom-tier-overrides.ts, [] — none).
  CUSTOMS_FACTS: booleanSchema.default(false),
  CUSTOM_TIER_OVERRIDES: z.string().default("[]"),
  // The receipt-time epochs in which catalog rows are journaled as batch events (catalog-batch-epochs.ts; [] —
  // none). Live epochs belong solely in config_settings so the first live write never splits from env.
  CATALOG_BATCH_EPOCHS: z.string().default("[]").refine((value) => {
    const parsed = parseCatalogBatchEpochs(value);
    return parsed.ok && parsed.value.length === 0;
  }, {
    message: "CATALOG_BATCH_EPOCHS env must stay []; live epochs live only in config_settings",
  }),
  // The Sync Engine's compressed catalog writer (capture-engine-cas.ts): its mode (off — inline only, as before)
  // and the page ids it may touch ("" — none, "*" — every page).
  CAPTURE_ENGINE_CAS_MODE: z.enum(CAPTURE_ENGINE_CAS_MODES).default("off"),
  CAPTURE_ENGINE_CAS_PAGES: z.string().default("").refine((value) => parseCaptureEngineCasPages(value).ok, {
    message: "CAPTURE_ENGINE_CAS_PAGES must be \"*\" or page ids separated by commas",
  }),
  // Disk wave 2 (all off): the list head skips rewriting unchanged chats, the two liveness pulses commit
  // asynchronously, the nightly freeze of closed append-only partitions.
  DM_CONVERSATIONS_HEAD_SKIP_UNCHANGED: booleanSchema.default(false),
  LIVENESS_ASYNC_COMMIT_ENABLED: booleanSchema.default(false),
  FREEZE_CLOSED_PARTITIONS_ENABLED: booleanSchema.default(false),
  // Gengar's minutes on a dispute of two board chatters before the decider sees it (0 — the decider at once).
  SALE_ARBITER_MINUTES: z.coerce.number().int().min(0).max(1440).default(0),
  SERVICE_EGRESS_PROXY_URL: optionalTrimmedStringSchema,
  SERVICE_EGRESS_PROXY_USERNAME: optionalTrimmedStringSchema,
  SERVICE_EGRESS_PROXY_PASSWORD: optionalTrimmedStringSchema,
  OFAPI_BASE_URL: z.string().url().default("https://app.onlyfansapi.com/api"),
  OFAPI_API_KEY: optionalTrimmedStringSchema,
  OFAPI_EXPECTED_TEAM_SLUG: optionalTrimmedStringSchema,
  OFAPI_WEBHOOK_MANAGEMENT_SCOPE: z.enum(["unknown", "team"]).default("unknown"),
  OFAPI_EVENT_WORKER_REPLICAS: z.coerce.number().int().positive().default(1),
  // The agency ledger (ledger release 2): Workboard «Выплаты» reads the chatters' pay from its GET /v1/payouts
  // with a `payouts` key (it opens that route only). Unset key: Выплаты show the shift reports only.
  LEDGER_URL: z.string().url().default("https://ledger.gosling-agency.ru"),
  LEDGER_PAYOUTS_KEY: optionalTrimmedStringSchema,
  // One sign-in across the names Hub serves (ecosystem plan §3.2): the console's
  // and the team's names (Hub's own web apps, where the session itself is
  // planted), and the other services' servers that redeem a code themselves
  // (`name=callback URL`; each with its own key and `signin:<name>` capability).
  WEB_CONSOLE_ORIGIN: z.string().url().default("https://hub.gosling-agency.ru"),
  WEB_TEAM_ORIGIN: z.string().url().default("https://workboard.gosling-agency.ru"),
  WEB_SIGNIN_CLIENTS: z.string().default(
    "contentops=https://contentops.gosling-agency.ru/auth/hub/callback,"
      + "taskindex=https://tasks.gosling-agency.ru/auth/hub/callback,"
      + "monitor=https://monitor.gosling-agency.ru/auth/hub/callback",
  ),
  FANSLY_REPLIES_REWALK_CYCLE_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  // Owner decision №6 (2026-11-07 rollout): the pages whose vault walk reads a
  // moved album from its head only; empty = every page walks it in full.
  FANSLY_VAULT_HEAD_WALK_PAGES: z.string().default(""),
  // Arena "vanished chat" R5: the session-less public account reader (off at
  // rest) and the ids it asks for per request.
  FANSLY_PUBLIC_LOOKUP_ENABLED: booleanSchema.default(false),
  FANSLY_PUBLIC_LOOKUP_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(100),
  OFAPI_REST_DELAY_MS: z.coerce.number().int().min(0).default(500),
  OFAPI_MIRROR_GLOBAL_DAILY_CREDIT_BUDGET: z.coerce.number().int().min(1)
    .default(OFAPI_MIRROR_BUDGET_DEFAULTS.globalDailyCreditBudget),
  OFAPI_MIRROR_PRINCIPAL_DAILY_CALL_CAP: z.coerce.number().int().min(1)
    .default(OFAPI_MIRROR_BUDGET_DEFAULTS.principalDailyCallCap),
  OFAPI_MIRROR_PRINCIPAL_DAILY_CREDIT_CAP: z.coerce.number().int().min(1)
    .default(OFAPI_MIRROR_BUDGET_DEFAULTS.principalDailyCreditCap),
  OFAPI_CREDIT_FLOOR: z.coerce.number().int().min(0).default(500),
  OFAPI_DM_RECONCILE_INTERVAL_MINUTES: z.coerce.number().int().positive().default(360),
  OFAPI_CREDIT_ALERT_THRESHOLD: z.coerce.number().int().min(0).default(1000),
  OFAPI_WEBHOOK_SILENCE_THRESHOLD_MINUTES: z.coerce.number().int().positive().default(720),
  OFAPI_BURN_ALERT_CREDITS_PER_HOUR: z.coerce.number().int().min(0).default(300),
  OFAPI_CREDIT_MICRO_USD_PRICE: z.coerce.number().int().min(0).default(0),
  // Payment reversals (0454): the OnlyFans pages whose chargebacks the OFAPI reconcile writes; empty = none.
  OFAPI_REVERSAL_PAGES: z.string().default(""),
  OFAPI_FAN_IDENTITIES_FINISHED_LINK_INTERVAL_HOURS: z.coerce.number().int().min(0).max(720).default(0),
  OFAPI_AUDIENCE_SWEEP_INTERVAL_MINUTES: z.coerce.number().int().positive().default(1440),
  OFAPI_EXPORT_ARTIFACT_DIR: z.string().min(1)
    .default("/var/lib/agency-hub/ofapi-export-artifacts"),
  // W3.2: queued-only outbox rows older than this expire to
  // cancelled. Floor 60s so a typo can't cancel the whole queue instantly.
  // Containment for forever-growing fact tables: the worker pages the
  // owner when server disk usage crosses this percentage.
  DISK_USAGE_ALERT_PERCENT: z.coerce.number().int().min(1).max(100).default(80),
  // Account-links kill switch: false makes the PUBLIC link routes
  // (inspect / redeem) answer 404; owners can still mint links. Live-wired:
  // read per request via loadEffectiveConfig — a flip needs no restart.
  ACCOUNT_LINKS_ENABLED: booleanSchema.default(true),
  CHATMUSE_AI_GATEWAY_ENABLED: booleanSchema.default(false),
  CHATMUSE_AI_GATEWAY_DAILY_MICRO_USD_LIMIT: z.coerce.number().int().min(0).default(10_000_000),
  CHATMUSE_AI_GATEWAY_REQUEST_MICRO_USD_LIMIT: z.coerce.number().int().min(0).default(5_000_000),
  CHATMUSE_AI_GATEWAY_FEATURE_DAILY_MICRO_USD_LIMITS: z.string().default("{}"),
  // Fan-dossier context: which AI features read the stored fan profile into
  // their prompt. "none" = off (the SAFE default — enabling is a deliberate
  // post-deploy flip); "all" = trust the per-feature policy flag; otherwise a
  // CSV of feature keys narrows the policy set (staged rollout: fast-reply →
  // fast-reply,ping → all). LIVE-wired: read per generation.
  CHATMUSE_AI_FAN_PROFILE_CONTEXT_FEATURES: z.string().default("none"),
  // DP 6-A prompt declassification, fleet-wide: the
  // owner does not withhold the assembled prompt from the agency's own chatters,
  // so this is a plain live-config kill-switch, not a timed per-user allowlist.
  // Env may only ever be false: a deploy must be inert, so enabling goes
  // EXCLUSIVELY through the audited owner PATCH (the dashboard on/off switch),
  // whose override wins at runtime. A non-boolean effective value fails closed.
  CHATMUSE_AI_PROMPT_DEBUG_ECHO_ENABLED: booleanSchema
    .refine((value) => value === false, {
      message: "prompt debug echo may be enabled only through the audited live-config API",
    })
    .default(false),
  // Voice notes (ElevenLabs TTS): ships inert behind kill switches. ELEVENLABS_API_KEY
  // is the vendor secret; the rest are live-wired kill switches + budgets read per
  // request. VOICE_NOTES_PAGE_ALLOWLIST FAILS CLOSED — empty = NO pages enabled.
  ELEVENLABS_API_KEY: optionalTrimmedStringSchema,
  VOICE_NOTES_ENABLED: booleanSchema.default(false),
  VOICE_NOTES_RETRIEVAL_ENABLED: booleanSchema.default(true),
  VOICE_NOTES_PAGE_ALLOWLIST: z.string().default(""),
  VOICE_NOTES_DAILY_CHAR_BUDGET: optionalPositiveIntSchema.default(5000),
  VOICE_NOTES_GLOBAL_DAILY_CHAR_BUDGET: optionalPositiveIntSchema.default(20000),
  VOICE_NOTES_SCRIPT_MAX_CHARS: optionalPositiveIntSchema.default(600),
  VOICE_NOTES_MAX_CONCURRENT_SYNTHESES: optionalPositiveIntSchema.default(2),
  OPENROUTER_API_KEY: z.string().optional(),
  HUB_VERTEX_API_KEY: optionalTrimmedStringSchema,
  HUB_VERTEX_PROJECT_ID: optionalTrimmedStringSchema,
  HUB_VERTEX_LOCATION: vertexLocationSchema.default("global"),
  HUB_VERTEX_RETRY_LOCATION: vertexLocationSchema.optional(),
  AISTAR_API_KEY: optionalTrimmedStringSchema,
  AISTAR_BASE_URL: z.string().url().default("https://ai.starimg.ru/v1"),
  ANTHROPIC_API_KEY: optionalTrimmedStringSchema,
  // Several Anthropic accounts, in the order they are spent: "main=sk-...,
  // second=sk-...". Set, it replaces ANTHROPIC_API_KEY (parseAnthropicApiKeys).
  ANTHROPIC_API_KEYS: optionalTrimmedStringSchema,
  // The Admin API key that reads each account's organization (Anthropic's
  // usage and cost reports): "label=sk-ant-admin..." under the labels of
  // ANTHROPIC_API_KEYS (parseAnthropicAdminKeys). Unset: no reconciliation.
  ANTHROPIC_ADMIN_KEYS: optionalTrimmedStringSchema,
  // The accounts block turns red when a balance has fewer days left than this.
  AI_BALANCE_WARN_DAYS: z.coerce.number().int().min(0).max(30).default(2),
  AI_ACCOUNT_CREDITS: z.string().default("{}"),
  // AI media describer (docs/runbooks/ai-media-describe.md): ships inert. Every
  // knob is live-wired (read per sweep / per generation). The page policies
  // FAIL CLOSED: "{}" grants no page; a page describes only messages newer than
  // its policy `since` and only until its optional `until`.
  ANTHROPIC_MEDIA_API_KEY: optionalTrimmedStringSchema,
  AI_MEDIA_DESCRIBE_ENABLED: booleanSchema.default(false),
  // The questionnaire fill's cut-only second pass (owner 2026-10-17).
  AI_NOTES_TRIM_ENABLED: booleanSchema.default(false),
  // Wall posts through Hub (docs/plans/2026-10-23-wall-posts): the global switch.
  PUBLISHING_ENABLED: booleanSchema.default(false),
  // Page management (docs/plans/2026-12-10-page-management): the global switch, and the writes a page takes a day.
  PAGE_MANAGE_ENABLED: booleanSchema.default(false),
  PAGE_MANAGE_DAILY_LIMIT: z.coerce.number().int().min(0).max(200).default(3),
  CHAT_HISTORY_TOP_UP_ENABLED: booleanSchema.default(true),
  // Fan marks: the FANSLY BLOCKLIST reader, a Telegram user account of the
  // agency's own (GramJS), read-only. Off while TG_READER_SESSION is empty.
  TG_READER_API_ID: optionalPositiveIntSchema,
  TG_READER_API_HASH: optionalTrimmedStringSchema,
  TG_READER_SESSION: optionalTrimmedStringSchema,
  TG_READER_DIRECT: booleanSchema.default(false),
  // The always-on ChatSpace tab (apps/chatspace-browser): its KasmVNC screen
  // password, the same as the container's (scripts/deploy-chatspace-browser.sh
  // host writes both). Unset: the owner's screen of it answers 409.
  CHATSPACE_BROWSER_SCREEN_PASSWORD: optionalTrimmedStringSchema,
  // The hub user the always-on ChatSpace tab signs in as: only its reports
  // are kept and watched (services/chatspace-tab-watch.ts); its feed records
  // are the server-sourced ones (observations.actor_principal_id).
  CHATSPACE_SERVER_USERNAME: z.string().trim().min(1).default("chatspace-server"),
  FANSLY_BLOCKLIST_INVITE: z.string().trim().min(1).default("UBpb0x7HoY8xN2Fi"),
  OF_HISTORY_AUTO_APPROVE_ENABLED: booleanSchema.default(true),
  // «Состояние» (package P): the Moscow hours the Mac's reporter is watched in; its silence outside them is no matter.
  SYSTEM_MAC_HOURS_FROM: z.coerce.number().int().min(0).max(23).default(10),
  SYSTEM_MAC_HOURS_TO: z.coerce.number().int().min(0).max(23).default(3),
  FAN_FACTS_ENABLED: booleanSchema.default(false),
  FAN_FACTS_PAGES: z.string().default(""),
  // The pages whose Fansly list of cross-page spenders Hub keeps (JSON keyed
  // by page label, cross-spenders-lists.ts); `{}`: none.
  CROSS_SPENDERS_LISTS: z.string().trim().min(1).default("{}"),
  FAN_FACTS_MODEL: z.string().default("anthropic:claude-sonnet-5-5"),
  FAN_FACTS_DAILY_MICRO_USD_LIMIT: z.coerce.number().int().min(0).default(2_000_000),
  PUBLISHING_ONLYFANS_ENABLED: booleanSchema.default(false),
  PUBLISHING_ONLYFANS_DAILY_CREDITS: z.coerce.number().int().min(0).max(10000).default(50),
  ONLYFANS_VAULT_DAILY_CREDITS: z.coerce.number().int().min(0).max(1000000).default(0),
  ONLYFANS_VAULT_RESERVE_CREDITS: z.coerce.number().int().min(0).max(1000000).default(2000),
  ONLYFANS_VAULT_LINK_MAX_MB: z.coerce.number().int().min(100).max(10000).default(1000),
  PUBLISHING_ONLYFANS_VAULT_ENABLED: booleanSchema.default(false),
  ONLYFANS_CREDIT_CENTS_PER_1000: z.coerce.number().int().min(1).max(100000).default(149),
  AI_MEDIA_DESCRIBE_PAGE_POLICIES: z.string().default("{}"),
  AI_MEDIA_DESCRIBE_MODEL: z.enum(["anthropic:claude-sonnet-5", "anthropic:claude-haiku-4-5"])
    .default("anthropic:claude-sonnet-5"),
  AI_MEDIA_DESCRIBE_DAILY_IMAGE_LIMIT: z.coerce.number().int().min(0).default(150),
  AI_MEDIA_DESCRIBE_DAILY_MICRO_USD_LIMIT: z.coerce.number().int().min(0).default(1_000_000),
  AI_MEDIA_DESCRIBE_LIVE_CHAT_ONLY: booleanSchema.default(true),
  AI_MEDIA_DESCRIBE_MODEL_MEDIA: z.enum(["teasers", "teasers+free"]).default("teasers"),
  AI_FEATURE_MODELS: z.string().default("{}"),
  AI_MODEL_FALLBACKS: z.string().default(JSON.stringify(DEFAULT_MODEL_FALLBACKS)),
  AI_FEATURE_EFFORTS: z.string().default("{}"),
  AI_FEATURE_WINDOWS: z.string().default("{}"),
  AI_LITE_DOSSIER_MAX_CHARS: z.coerce.number().int().min(500).max(20000).default(5000),
  // Describe within seconds: the worker's 1 s loop over due rows (default off).
  AI_MEDIA_DESCRIBE_LOOP_ENABLED: booleanSchema.default(false),
  AI_LIVE_IMAGES_ENABLED: booleanSchema.default(true),
  AI_DRAFT_MEDIA_ENABLED: booleanSchema.default(true),
  // Agent Read Plane. The plane itself is always on; these are LIVE-wired.
  // off = search answers 503; fts = Postgres FTS over the GIN expression that
  // already exists on message_archive; fts_trgm additionally needs the pg_trgm
  // extension, which is a MANUAL owner DBA step outside the migration chain —
  // absent at runtime the plane falls back to `fts` and says so in a caveat.
  AGENT_SEARCH_BACKEND: z.enum(["off", "fts", "fts_trgm"]).default("fts"),
  // The value served in `exportPolicy`. Widening the wire literal to this enum is a
  // CODE deploy (clients validate successful responses against a vendored schema);
  // only the VALUE flip is config, and only after the fleet has re-vendored.
  AGENT_EXPORT_POLICY_VALUE: z
    .enum(agentExportPolicyValues)
    .default("no_raw_transcript_export_endpoint_yet"),
  // Deleting published posts by an agent key (delete:posts, owner 2026-11-11):
  // at most this many per key over a rolling 24 hours, each slot reserved
  // before its command is sent; 0 = agents delete nothing (there is no
  // unlimited mode).
  AGENT_POST_DELETE_DAILY_LIMIT_PER_KEY: z.coerce.number().int().min(0).max(1000).default(10),
  // Media looks (look:media, owner 2026-11-11): the looks of one page that may
  // send a request per UTC day; 0 = looks are off.
  MEDIA_LOOK_DAILY_LIMIT_PER_PAGE: z.coerce.number().int().min(0).max(500).default(40),
  // Chat extension (chat-extension docs/hub-pr-plan.md H-2b): the owner's
  // switches for the hub's third client, live and audited. Every one rests OFF.
  // The JSON and version values are parsed where they are read
  // (chat-extension-settings.ts), never here: a bad value must turn the
  // extension off, not stop the hub from booting.
  CHAT_EXTENSION_ENABLED: booleanSchema.default(false),
  CHAT_EXTENSION_FEATURES: z.string().default("{}"),
  CHAT_EXTENSION_MIN_VERSION: z.string().default("0.0.0"),
  CHAT_EXTENSION_HOST_BINDINGS: z.string().default("{}"),
  CHAT_EXTENSION_PREVIEW_SEND_RECEIPT_PROFILES: z.string().default("[]"),
  // chat-extension H-6, R20 HF-6: how many messages the full Recap may read, on
  // OnlyFans and Fansly alike: 1500 (the AI readers' cap for everyone), 3000 or
  // 5000. Steps, not a range: 5000 is the readers' hard ceiling. Keep the env at
  // 1500; the owner raises it in the console.
  AI_TRANSCRIPT_DEEP_MAX_ROWS: z.enum(["1500", "3000", "5000"]).default("1500"),
  // H-11b: keep the extension's client_health reports as hourly rollups with
  // no user. Off = reports are accepted and dropped.
  CHAT_EXTENSION_HEALTH_INGEST_ENABLED: booleanSchema.default(false),
  // Connection diagnostics (services/client-connectivity.ts): the owner's three live switches, each off.
  CONNECTION_DOCTOR_ENABLED: booleanSchema.default(false),
  CONNECTION_DOCTOR_VPN_PROBE_ENABLED: booleanSchema.default(false),
  CHAT_EXTENSION_CONNECTIVITY_ENABLED: booleanSchema.default(false),
  // …and what only the server's env knows. Not in the config registry: the probe's keys are never shown, not even as
  // set or unset. Parsed below, never here: a bad value turns that part off and must not stop the hub from booting.
  CONNECTIVITY_EDGE_IPV4: optionalTrimmedStringSchema,
  CONNECTIVITY_VPN_PROBE: optionalTrimmedStringSchema,
});

/** A node, a mode, a preset: a short name with no address and no secret in it. */
const connectivityNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
/** 32 bytes in base64: a WireGuard key, a preshared key, a header-protection key. */
const base64Key32Schema = z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/);

/**
 * CONNECTIVITY_VPN_PROBE: base64 of this JSON. The responders of the agency's VPN nodes the connection doctor's live
 * probe talks to, and the addresses each node's traffic leaves from (`egressIps`): a report sent through the agency's
 * own VPN carries one of them, and Hub marks it so.
 */
const connectivityVpnProbeSchema = z.strictObject({
  /** The file's own name for the person who edits it; what a probe answers is computed from the mode's settings. */
  configVersion: z.string().regex(/^[A-Za-z0-9._-]{1,40}$/).optional(),
  nodes: z.array(z.strictObject({
    node: connectivityNameSchema,
    egressIps: z.array(z.union([z.ipv4(), z.ipv6()])).max(8),
    modes: z.array(z.strictObject({
      mode: connectivityNameSchema,
      endpoint: z.string().min(1).max(253),
      port: z.number().int().min(1).max(65_535),
      serverPublicKey: base64Key32Schema,
      /** 32 random bytes the hourly keys are derived from, the responder's own copy (connectivity-vpn-probe.ts). */
      seed: base64Key32Schema,
      responderHpk: base64Key32Schema.optional(),
      awgParams: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,15}$/), z.union([z.number(), z.string().max(4_000)])).optional(),
      mtu: z.number().int().min(576).max(1_500),
    })).max(4),
  })).max(4),
});

export type ConnectivityVpnProbeConfig = z.infer<typeof connectivityVpnProbeSchema>;

/** The only names a refusal may repeat: a record's own key could be a misplaced secret. */
const CONNECTIVITY_VPN_PROBE_FIELDS: ReadonlySet<string> = new Set([
  "configVersion", "nodes", "node", "egressIps", "modes", "mode", "endpoint", "port", "serverPublicKey", "seed",
  "responderHpk", "awgParams", "mtu",
]);

/**
 * The connection diagnostics' env values. A value that does not parse reads as absent, with one line naming the variable
 * and the place in it: never the value, never the parser's own message (`JSON.parse` quotes the text it refused).
 */
export function parseConnectivityEnv(input: { edgeIpv4?: string | undefined; vpnProbe?: string | undefined }): {
  edgeIpv4: string | null;
  vpnProbe: ConnectivityVpnProbeConfig | null;
  problems: string[];
} {
  const problems: string[] = [];
  let edgeIpv4: string | null = null;
  if (input.edgeIpv4 !== undefined) {
    if (z.ipv4().safeParse(input.edgeIpv4).success) edgeIpv4 = input.edgeIpv4;
    else problems.push("CONNECTIVITY_EDGE_IPV4 is not an IPv4 address");
  }
  let vpnProbe: ConnectivityVpnProbeConfig | null = null;
  if (input.vpnProbe !== undefined) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(Buffer.from(input.vpnProbe, "base64").toString("utf8"));
    } catch {
      decoded = undefined;
    }
    if (decoded === undefined) {
      problems.push("CONNECTIVITY_VPN_PROBE is not base64 of JSON");
    } else {
      const parsed = connectivityVpnProbeSchema.safeParse(decoded);
      if (parsed.success) {
        vpnProbe = parsed.data;
      } else {
        const where = parsed.error.issues.slice(0, 5).map((issue) => {
          const path = issue.path.map((part) =>
            typeof part === "number" || CONNECTIVITY_VPN_PROBE_FIELDS.has(String(part)) ? String(part) : "?").join(".");
          return `${path === "" ? "the root" : path} (${issue.code})`;
        });
        problems.push(`CONNECTIVITY_VPN_PROBE is refused at ${where.join(", ")}`);
      }
    }
  }
  return { edgeIpv4, vpnProbe, problems };
}

/** One Anthropic account's key: `label` names the account in Hub (ledger,
 * usage screen, alerts); the key itself never leaves the config. */
export interface AnthropicApiKeyEntry {
  label: string;
  apiKey: string;
}

const ANTHROPIC_ACCOUNT_LABEL = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/**
 * ANTHROPIC_API_KEYS: `label=key` pairs separated by commas or whitespace, in
 * the order the accounts are spent. A label is lowercase latin, digits, `_`
 * or `-` (up to 32); a key holds none of `,` `=` or whitespace. Malformed
 * input refuses to boot rather than silently dropping an account.
 */
export function parseAnthropicApiKeys(raw: string | undefined | null): AnthropicApiKeyEntry[] {
  const entries: AnthropicApiKeyEntry[] = [];
  for (const { label, key: apiKey } of parseLabelKeyPairs("ANTHROPIC_API_KEYS", raw)) {
    if (entries.some((entry) => entry.apiKey === apiKey)) {
      throw new Error(`ANTHROPIC_API_KEYS gives the key of ${label} to another label too`);
    }
    entries.push({ label, apiKey });
  }
  return entries;
}

/** One account's Admin API key: it reads the organization the account's API
 * key lives in. Never leaves the config. */
export interface AnthropicAdminKeyEntry {
  label: string;
  adminKey: string;
}

/**
 * ANTHROPIC_ADMIN_KEYS: `label=key` pairs in the format of
 * ANTHROPIC_API_KEYS, under its labels. Labels whose API keys live in one
 * organization share its admin key (one read serves them all). Malformed
 * input refuses to boot; no message carries a key.
 */
export function parseAnthropicAdminKeys(raw: string | undefined | null): AnthropicAdminKeyEntry[] {
  return parseLabelKeyPairs("ANTHROPIC_ADMIN_KEYS", raw).map(({ label, key }) => ({ label, adminKey: key }));
}

function parseLabelKeyPairs(envName: string, raw: string | undefined | null) {
  if (!raw) {
    return [];
  }
  const pairs: Array<{ label: string; key: string }> = [];
  for (const part of raw.split(/[\s,]+/).filter(Boolean)) {
    const separator = part.indexOf("=");
    const label = separator > 0 ? part.slice(0, separator) : "";
    const key = separator > 0 ? part.slice(separator + 1) : "";
    if (!ANTHROPIC_ACCOUNT_LABEL.test(label) || key.length === 0 || key.includes("=")) {
      throw new Error(`${envName} entries must use the format label=key (label: a-z, 0-9, _ or -)`);
    }
    if (pairs.some((pair) => pair.label === label)) {
      throw new Error(`${envName} repeats the label ${label}`);
    }
    pairs.push({ label, key });
  }
  return pairs;
}

/** An origin as a browser sends it (`https://name[:port]`), or a boot error. */
function webOriginOf(envName: string, value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${envName}: ${value} is not a URL`);
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password
    || url.pathname !== "/" || url.search || url.hash) {
    throw new Error(`${envName}: ${value} must be a bare origin (scheme://name[:port])`);
  }
  return url.origin;
}

const WEB_SIGNIN_CLIENT_NAME = /^[a-z][a-z0-9-]{0,39}$/;

/** WEB_SIGNIN_CLIENTS: `name=https://callback` entries, comma- or space-separated. */
export function parseWebSigninClients(raw: string | undefined | null): Record<string, string> {
  const clients: Record<string, string> = {};
  for (const { label, key } of parseNameUrlPairs("WEB_SIGNIN_CLIENTS", raw)) {
    if (!WEB_SIGNIN_CLIENT_NAME.test(label)) {
      throw new Error(`WEB_SIGNIN_CLIENTS: ${label} is not a client name (a-z, 0-9, -)`);
    }
    let url: URL;
    try {
      url = new URL(key);
    } catch {
      throw new Error(`WEB_SIGNIN_CLIENTS: the callback of ${label} is not a URL`);
    }
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.search || url.hash) {
      throw new Error(`WEB_SIGNIN_CLIENTS: the callback of ${label} must be http(s), without a query or credentials`);
    }
    clients[label] = url.href;
  }
  return clients;
}

function parseNameUrlPairs(envName: string, raw: string | undefined | null) {
  const pairs: Array<{ label: string; key: string }> = [];
  for (const part of (raw ?? "").split(/[\s,]+/).filter(Boolean)) {
    const separator = part.indexOf("=");
    const label = separator > 0 ? part.slice(0, separator) : "";
    const key = separator > 0 ? part.slice(separator + 1) : "";
    if (label.length === 0 || key.length === 0) {
      throw new Error(`${envName} entries must use the format name=url`);
    }
    if (pairs.some((pair) => pair.label === label)) {
      throw new Error(`${envName} repeats the name ${label}`);
    }
    pairs.push({ label, key });
  }
  return pairs;
}

/** The accounts Hub spends: ANTHROPIC_API_KEYS, else the single
 * ANTHROPIC_API_KEY as the account `default`, else none. */
export function anthropicKeyPoolEntries(
  config: Pick<AppConfig, "anthropicApiKeys" | "anthropicApiKey">,
): AnthropicApiKeyEntry[] {
  if (config.anthropicApiKeys && config.anthropicApiKeys.length > 0) {
    return config.anthropicApiKeys;
  }
  return config.anthropicApiKey ? [{ label: "default", apiKey: config.anthropicApiKey }] : [];
}

export interface AppConfig {
  databaseUrl: string;
  encryptionKey: Buffer;
  encryptionKeyVersion: number;
  encryptionKeysByVersion: ReadonlyMap<number, Buffer>;
  logLevel: string;
  apiHost: string;
  apiPort: number;
  isProduction: boolean;
  trustProxy: boolean | number | string;
  sessionTtlDays: number;
  fanslyBaseUrl: string;
  syncHttpTraceFile: string | null;
  /** Verbose per-attempt sync HTTP traces on stdout. Off by default: only retries,
   *  failures, and attempts whose DB telemetry row was lost are printed. */
  syncHttpAttemptTraceStdout?: boolean;
  fanslyDefaultDelayMs: number;
  onlyFansDefaultDelayMs: number;
  lakeDir: string;
  /** Where the bytes of publications' files wait (wall posts PR 3). Optional so AppConfig
   *  literals in tests need not name it; loadConfig always sets it. */
  publicationFilesDir?: string;
  /** One file's limit, decimal MB. Live: the owner may change it. */
  publicationFileMaxMb?: number;
  /** All kept files together, decimal GB. Live. */
  publicationFilesMaxTotalGb?: number;
  syncPageExecutorConcurrency: number;
  syncObservabilityRetentionDays: number;
  healthSyncLightMaxAgeMinutes: number;
  healthSyncMonitoringToken: string | null;
  telegramBotToken: string | null;
  telegramChatId: string | null;
  telegramEnabled: boolean;
  telegramReportHourUtc: number;
  /** Hub's Telegram messages in Russian (`TELEGRAM_RUSSIAN`, live): the same facts, recipients and schedule. */
  telegramRussian?: boolean;
  /** The team's shift numbers from the stored table (`TEAM_NUMBERS_FROM_TABLE`, live); off — computed live. */
  teamNumbersFromTable?: boolean;
  /** The team's closed shifts and look-ins from the shift book (`TEAM_SHIFTS_FROM_TABLE`, live); off — computed live. */
  teamShiftsFromTable?: boolean;
  /** The api's memory of Workboard's reads (`WORKBOARD_MEMO`, live; services/read-memo.ts); off — every read computes. */
  workboardMemo?: boolean;
  /** Workboard's live door, a long-poll of what changed (`WORKBOARD_LIVE`, live; services/workboard-live.ts); off — 404. */
  workboardLive?: boolean;
  /** Workboard's page served with its first answers inside (`WORKBOARD_BOOT`, live). */
  workboardBoot?: boolean;
  /** The extension keeps the report's frame warm (`WORKBOARD_WARM_REPORT`, live): the bootstrap's flag, no capability. */
  workboardWarmReport?: boolean;
  /** PEOPLE_TELEGRAM_BOT_TOKEN: the bot of «Сообщения людям» (package S); absent — nothing can leave, every message is held. */
  peopleTelegramBotToken?: string | null;
  /** PEOPLE_MESSAGE_KINDS (live): the kinds turned on and since when, JSON (people-messages.ts). */
  peopleMessageKinds?: string;
  /** PEOPLE_MESSAGE_CHATS (live): the work chats per model, JSON (people-messages.ts). */
  peopleMessageChats?: string;
  /** CUSTOMS_FACTS (live): the custom orders' automatic behaviour and the facts screen; off — as before. */
  customsFacts?: boolean;
  /** CUSTOM_TIER_OVERRIDES (live): which tiers include a custom where the wording match is wrong, JSON (custom-tier-overrides.ts). */
  customTierOverrides?: string;
  /** CATALOG_BATCH_EPOCHS (live): the receipt-time epochs of catalog batch events, JSON (catalog-batch-epochs.ts). */
  catalogBatchEpochs?: string;
  /** CAPTURE_ENGINE_CAS_MODE (live): the Sync Engine's compressed catalog writer, off — inline only (capture-engine-cas.ts). */
  captureEngineCasMode?: CaptureEngineCasMode;
  /** CAPTURE_ENGINE_CAS_PAGES (live): "*" or the page ids that writer may touch; "" — none. */
  captureEngineCasPages?: string;
  /** DM_CONVERSATIONS_HEAD_SKIP_UNCHANGED (live): `dm-conversations.head` leaves an unchanged, fresh chat's row unwritten. */
  dmConversationsHeadSkipUnchanged?: boolean;
  /** LIVENESS_ASYNC_COMMIT_ENABLED (live): the owner heartbeat and the browser socket guard commit with synchronous_commit off. */
  livenessAsyncCommitEnabled?: boolean;
  /** FREEZE_CLOSED_PARTITIONS_ENABLED (live): the nightly VACUUM (FREEZE) of closed append-only partitions. */
  freezeClosedPartitionsEnabled?: boolean;
  /** SALE_ARBITER_MINUTES (live): how long a board dispute waits for Gengar's decision before the decider sees it; 0 — at once. */
  saleArbiterMinutes?: number;
  serviceEgressProxyUrl: string | null;
  serviceEgressProxyUsername: string | null;
  serviceEgressProxyPassword: string | null;
  // Optional so existing AppConfig literals (tests, codegen) need not enumerate them;
  // loadConfig always populates them, so production behavior is exact.
  ofapiBaseUrl?: string;
  ofapiApiKey?: string | null;
  ofapiExpectedTeamSlug?: string | null;
  ofapiWebhookManagementScope?: "unknown" | "team";
  ofapiEventWorkerReplicas?: number;
  /** The agency ledger's address (LEDGER_URL). */
  ledgerUrl?: string;
  /** LEDGER_PAYOUTS_KEY: the ledger key with the `payouts` scope; null — Выплаты do not read the ledger. */
  ledgerPayoutsKey?: string | null;
  /** WEB_CONSOLE_ORIGIN: the console's name (the owner's place); absent — the production name. */
  webConsoleOrigin?: string;
  /** WEB_TEAM_ORIGIN: the team's name (workboard., Workboard for the team); absent — the production name. */
  webTeamOrigin?: string;
  /** WEB_SIGNIN_CLIENTS: other services' servers that redeem a code themselves, name → callback URL; absent — ContentOps, TaskIndex, server-monitor. */
  webSigninClients?: Readonly<Record<string, string>>;
  /** How stale a post's last walk must be before the round-robin re-reads it. */
  fanslyRepliesRewalkCycleDays?: number;
  /** CSV of exact page labels whose vault walk reads a moved album from its
   *  head down to the old head (empty: none — the full walk everywhere). */
  fanslyVaultHeadWalkPages?: string;
  /** Arena R5: the session-less public account reader runs (off by default). */
  fanslyPublicLookupEnabled?: boolean;
  /** Arena R5: ids per session-less lookup, 1–100. */
  fanslyPublicLookupBatchSize?: number;
  ofapiRestDelayMs?: number;
  /** Requests per sync chunk of the OFAPI DM / audience streams: a chunk,
   *  not a ceiling (the next one is scheduled right away). Not an env setting;
   *  tests shrink it. Unset = 25. */
  ofapiDmBootstrapMaxRequestsPerRun?: number;
  ofapiAudienceMaxRequestsPerRun?: number;
  ofapiMirrorGlobalDailyCreditBudget?: number;
  ofapiMirrorPrincipalDailyCallCap?: number;
  ofapiMirrorPrincipalDailyCreditCap?: number;
  ofapiCreditFloor?: number;
  ofapiDmReconcileIntervalMinutes?: number;
  ofapiCreditAlertThreshold?: number;
  ofapiWebhookSilenceThresholdMinutes?: number;
  ofapiBurnAlertCreditsPerHour?: number;
  ofapiCreditMicroUsdPrice?: number;
  /** CSV of OnlyFans page labels whose chargebacks the OFAPI reconcile writes beside the page's own writer (0454).
   *  FAILS CLOSED: empty = no page. */
  ofapiReversalPages?: string;
  /** A finished trial link's subscriber list is re-read at most once in this
   *  many hours by the fan sweep; 0 = every sweep (traffic plan PR 10). */
  ofapiFanIdentitiesFinishedLinkIntervalHours?: number;
  ofapiAudienceSweepIntervalMinutes?: number;
  ofapiExportArtifactDir?: string;
  diskUsageAlertPercent?: number;
  /** Public invite / reset link routes (live-wired kill switch). */
  accountLinksEnabled?: boolean;
  chatMuseAiGatewayEnabled?: boolean;
  chatMuseAiGatewayDailyMicroUsdLimit?: number;
  chatMuseAiGatewayRequestMicroUsdLimit?: number;
  /** JSON object mapping feature -> daily micro-USD ceiling (global,
   * all principals). Absent feature = no per-feature ceiling. */
  chatMuseAiGatewayFeatureDailyMicroUsdLimits?: string;
  /** Fan-dossier context allowlist: "all" (policy decides) | "none" | CSV of features (live-wired). */
  chatMuseAiFanProfileContextFeatures?: string;
  /** Fleet-wide prompt-echo kill-switch (live-wired); default false, audited enable. */
  chatMuseAiPromptDebugEchoEnabled?: boolean;
  // Voice notes (ElevenLabs TTS) — ships inert behind kill switches (live-wired).
  /** ElevenLabs vendor TTS key; unset ships the feature implemented-but-unkeyed. */
  elevenLabsApiKey?: string | undefined;
  /** Dispatch kill switch for voice-note synthesis; default off (deploy inert). */
  voiceNotesEnabled?: boolean;
  /** Retrieval kill switch (retrieval is free); default on, off only for incidents. */
  voiceNotesRetrievalEnabled?: boolean;
  /** CSV of page labels allowed to synthesize; empty = NONE (fails closed). */
  voiceNotesPageAllowlist?: string;
  /** Per-page/day character budget ceiling. */
  voiceNotesDailyCharBudget?: number;
  /** Fleet-wide per-day character budget ceiling. */
  voiceNotesGlobalDailyCharBudget?: number;
  /** Per-synthesis script length cap. */
  voiceNotesScriptMaxChars?: number;
  /** Ceiling on in-flight ElevenLabs syntheses. */
  voiceNotesMaxConcurrentSyntheses?: number;
  anthropicApiKey?: string | null;
  /** ANTHROPIC_API_KEYS: the Anthropic accounts in their spending order. Empty
   * = the single ANTHROPIC_API_KEY (anthropicKeyPoolEntries). */
  anthropicApiKeys?: AnthropicApiKeyEntry[];
  /** ANTHROPIC_ADMIN_KEYS: the admin key that reads each account's
   * organization; empty = no reconciliation with Anthropic's bill. */
  anthropicAdminKeys?: AnthropicAdminKeyEntry[];
  /** The accounts block turns red under this many days of balance left. */
  aiBalanceWarnDays?: number;
  /** Each account's monthly API credit and renewal day (JSON keyed by label,
   * `ai-account-credits.ts`); `{}`: no credit is counted by itself. */
  aiAccountCredits?: string;
  // AI media describer — ships inert; every knob live-wired.
  /** Optional separate Anthropic key/workspace for the describer (spend
   * accounting and a provider-side limit). Unset = the main key. */
  anthropicMediaApiKey?: string | null;
  aiMediaDescribeEnabled?: boolean;
  /** fan-notes-fill: a second Opus pass cuts the water out of the finished fill. */
  aiNotesTrimEnabled?: boolean;
  /** Wall posts through Hub: the global switch above every page's own (off by default). */
  publishingEnabled?: boolean;
  /** PAGE_MANAGE_ENABLED (live): Hub changes the face of the pages where management is on (page management). */
  pageManageEnabled?: boolean;
  /** PAGE_MANAGE_DAILY_LIMIT (live): management writes a page takes in a rolling day (its undo has a reserve of 2). */
  pageManageDailyLimit?: number;
  /** Chat Memory: the daily history request for the Fansly chats where the fan wrote in the last day. */
  chatHistoryTopUpEnabled?: boolean;
  /** Fan marks: the FANSLY BLOCKLIST reader's Telegram app id and hash (my.telegram.org). */
  tgReaderApiId?: number | null;
  tgReaderApiHash?: string | null;
  /** The reader account's GramJS StringSession (a secret); null — the reader is off. */
  tgReaderSession?: string | null;
  /** The reader connects to Telegram directly, not through the service SOCKS5 proxy. */
  tgReaderDirect?: boolean;
  /** The always-on ChatSpace tab's screen password (a secret); null — its screen is not set up. */
  chatspaceBrowserScreenPassword?: string | null;
  /** The hub user the always-on ChatSpace tab signs in as. */
  chatspaceServerUsername?: string;
  /** The group's invite hash (t.me/+<hash>). */
  fanslyBlocklistInvite?: string;
  /** OnlyFans history requests approve themselves when the chat has nothing unread. */
  ofHistoryAutoApproveEnabled?: boolean;
  /** «Состояние»: the Mac's reporter is watched from this Moscow hour… */
  systemMacHoursFrom?: number;
  /** …to this one (before it; less than `from` — past midnight). */
  systemMacHoursTo?: number;
  /** Chat Memory: the facts lane (one AI run per quiet conversation). */
  fanFactsEnabled?: boolean;
  /** Comma-separated page labels the facts lane reads; empty = none. */
  fanFactsPages?: string;
  /** The pages whose Fansly list of cross-page spenders Hub keeps, with their
   *  knobs (JSON keyed by page label, `parseCrossSpendersLists`); `{}`: none. */
  crossSpendersLists?: string;
  fanFactsModel?: string;
  /** micro-USD per UTC day the facts lane may spend. */
  fanFactsDailyMicroUsdLimit?: number;
  /** OnlyFans posts and stories through OnlyFansAPI, under the global switch (off by default). */
  publishingOnlyfansEnabled?: boolean;
  /** OnlyFansAPI credits publications may spend per UTC day, inside the global daily budget. */
  publishingOnlyfansDailyCredits?: number;
  /** OnlyFansAPI credits vault album uploads may spend per UTC day, outside the common day budget (0 pauses them). */
  onlyfansVaultDailyCredits?: number;
  /** OnlyFansAPI balance a vault album upload leaves untouched for reads. */
  onlyfansVaultReserveCredits?: number;
  /** The largest vault album file (decimal MB) OnlyFansAPI downloads by a link to Hub; larger goes by hand. */
  onlyfansVaultLinkMaxMb?: number;
  /** OnlyFans vault albums go up (under publishingEnabled and the page's own switch). */
  publishingOnlyfansVaultEnabled?: boolean;
  /** What 1,000 OnlyFansAPI credits cost in US cents: for showing an album's price in dollars only. */
  onlyfansCreditCentsPer1000?: number;
  /** JSON keyed by exact page label: {"since": ISO, "until"?: ISO}. "{}" = none. */
  aiMediaDescribePagePolicies?: string;
  aiMediaDescribeModel?: "anthropic:claude-sonnet-5" | "anthropic:claude-haiku-4-5";
  /** Agency-wide images per UTC day (0 blocks all sends). */
  aiMediaDescribeDailyImageLimit?: number;
  /** Agency-wide micro-USD per UTC day (0 blocks all sends). */
  aiMediaDescribeDailyMicroUsdLimit?: number;
  /** Describe fan media on arrival only in chats with an AI generation in the
   * last 7 days; other chats get it at their first generation. */
  aiMediaDescribeLiveChatOnly?: boolean;
  /** Creator media: PPV teasers only, or teasers plus free (non-PPV) media. */
  aiMediaDescribeModelMedia?: "teasers" | "teasers+free";
  /** The owner's per-feature AI model, effort and chat window (JSON objects
   * keyed by feature, `ai-feature-settings.ts`); `{}`: the code defaults. */
  aiFeatureModels?: string;
  /** Acyclic fallback chain per primary model (`ai-feature-settings.ts`); `{}` disables automatic fallback. */
  aiModelFallbacks?: string;
  aiFeatureEfforts?: string;
  aiFeatureWindows?: string;
  /** The most characters of the fan dossier Reply and Ping read (the lite dossier, `context/fan-profile.ts`). */
  aiLiteDossierMaxChars?: number;
  /** The worker describes due rows within seconds (1 s loop), not per minute. */
  aiMediaDescribeLoopEnabled?: boolean;
  /** The AI stream attaches the fan's newest photos the chat extension sends
   * (`liveImages`) to Reply, Fix and Coach, and the bootstrap lists
   * `live-images-v1`. */
  aiLiveImagesEnabled?: boolean;
  /** The AI stream shows the model the media the chatter attached to the
   * message being written (`draftMedia`) in the features that write it, and
   * the bootstrap lists `draft-media-v1`. */
  aiDraftMediaEnabled?: boolean;
  openrouterApiKey?: string | null;
  vertexApiKey?: string | null;
  vertexProjectId?: string | null;
  vertexLocation?: VertexLocation;
  vertexRetryLocation?: VertexLocation | undefined;
  aistarApiKey?: string | null;
  /** Boot-only base URL for AI STAR OpenAI-compatible API (`/chat/completions` is appended). */
  aistarBaseUrl?: string;
  // Agent Read Plane (slice 0a) — all live-wired, all inert by default.
  /** off = search 503; fts; fts_trgm (falls back to fts when pg_trgm is absent). */
  agentSearchBackend?: "off" | "fts" | "fts_trgm";
  /** The value served in `exportPolicy`; flipped only after the fleet re-vendors. */
  agentExportPolicyValue?: AgentExportPolicyValue;
  /** An agent key's deletions of published posts per rolling 24 hours (delete:posts); 0 = agents delete nothing. */
  agentPostDeleteDailyLimitPerKey?: number;
  /** Media looks of one page that may send a request per UTC day (look:media); 0 = looks are off. */
  mediaLookDailyLimitPerPage?: number;
  /** Chat extension master switch; off = every feature off (H-2b). */
  chatExtensionEnabled?: boolean;
  /** JSON: scope ("*" or a page label) → flag → on. */
  chatExtensionFeatures?: string;
  /** MAJOR.MINOR.PATCH: the lowest extension version the client routes serve. */
  chatExtensionMinVersion?: string;
  /** JSON: host account ("onlymonster:36408") → page label. */
  chatExtensionHostBindings?: string;
  /** JSON array: the admitted preview-send receipt profiles (X8); [] = none. */
  chatExtensionPreviewSendReceiptProfiles?: string;
  /** chat-extension H-6, R20 HF-6: the row cap of the full Recap's transcript read (live-wired). */
  aiTranscriptDeepMaxRows?: "1500" | "3000" | "5000";
  /** Keep client_health reports as hourly rollups with no user (H-11b); default false. */
  chatExtensionHealthIngestEnabled?: boolean;
  /** ChatGoose Doctor's door (`/api/v1/diag/*`); off = 503. Default false. */
  connectionDoctorEnabled?: boolean;
  /** The doctor's live probe of the agency's VPN, under the switch above. Default false. */
  connectionDoctorVpnProbeEnabled?: boolean;
  /** The extension's named connection reports. Default false. */
  chatExtensionConnectivityEnabled?: boolean;
  /** The server's public IPv4 the doctor compares DNS answers with; env only. */
  connectivityEdgeIpv4?: string | null;
  /** The VPN nodes' probe responders and egress addresses. Holds keys: never logged, shown or put in the registry. */
  connectivityVpnProbe?: ConnectivityVpnProbeConfig | null;
  /** What was wrong with the two values above, with nothing of them in it (parseConnectivityEnv). */
  connectivityEnvProblems?: readonly string[];
}

function hasConfiguredValue(value: string | undefined) {
  return typeof value === "string" && value.trim().length > 0;
}

function resolveServiceEgressProxyTuple(input: {
  SERVICE_EGRESS_PROXY_URL?: string | undefined;
  SERVICE_EGRESS_PROXY_USERNAME?: string | undefined;
  SERVICE_EGRESS_PROXY_PASSWORD?: string | undefined;
}) {
  const url = input.SERVICE_EGRESS_PROXY_URL ?? null;
  const username = input.SERVICE_EGRESS_PROXY_USERNAME ?? null;
  const password = input.SERVICE_EGRESS_PROXY_PASSWORD ?? null;
  const configuredCount = [url, username, password].filter((value) => value !== null).length;

  if (configuredCount === 0) {
    return { url: null, username: null, password: null };
  }
  if (configuredCount !== 3) {
    throw new Error(
      "SERVICE_EGRESS_PROXY_URL, SERVICE_EGRESS_PROXY_USERNAME, and "
        + "SERVICE_EGRESS_PROXY_PASSWORD must be configured together",
    );
  }

  const urlError = getServiceEgressProxyUrlError(url!);
  if (urlError) {
    throw new Error(urlError);
  }
  const proxy = buildProxyConfig(url!);
  if (!proxy) {
    throw new Error("SERVICE_EGRESS_PROXY_URL must be a valid SOCKS5 URL");
  }
  try {
    assertProxyTargetAllowed(proxy);
  } catch {
    throw new Error(
      "SERVICE_EGRESS_PROXY_URL must not target a local or private address",
    );
  }

  return { url: url!, username: username!, password: password! };
}

/** The pause aliases retired with the legacy Fansly engine (step 4). They fed
 *  `fanslyDefaultDelayMs` while `FANSLY_DEFAULT_DELAY_MS` was unset, so an
 *  environment that still sets the pause only through one of them fails the
 *  boot (see `loadConfig`) rather than have the owner's pause become the
 *  default behind their back. */
const RETIRED_FANSLY_PAUSE_ALIAS_ENV_KEYS = [
  "FANSLY_GLOBAL_DELAY_MS",
  "FANSLY_ACCOUNT_LOOKUP_DELAY_MS",
] as const;

/** Env vars of the config keys removed with the legacy Fansly engine (step 4,
 *  plan §14). The schema no longer names them, so a value an environment still
 *  sets is dropped unparsed and the process boots (the two pause aliases above
 *  apart); the api, the worker and the scheduler name the ones they find once
 *  at start (`createAppContext`), until the line leaves the env. Nothing else
 *  reads this list: every Fansly request is the Sync Engine's, paced by
 *  `FANSLY_DEFAULT_DELAY_MS` and budgeted by the route table in code. */
export const RETIRED_FANSLY_ENV_KEYS = [
  // The pause aliases and the endpoint pauses (plan §2.3).
  ...RETIRED_FANSLY_PAUSE_ALIAS_ENV_KEYS,
  "FOLLOWER_PAGE_DELAY_MS",
  "FANSLY_DM_CONVERSATIONS_DELAY_MS",
  "FANSLY_DM_MESSAGES_DELAY_MS",
  // The legacy executor's pacing and windows.
  "SYNC_SHARED_RATE_LIMIT_ENABLED",
  "FANSLY_BACKFILL_CONTINUATION_DELAY_MS",
  "TRANSACTION_LOOKBACK_DAYS",
  "TRANSACTION_RESCAN_CAP_DAYS",
  "HEALTH_SYNC_FOLLOWER_MAX_AGE_MINUTES",
  // The legacy WebSocket receiver and its hints.
  "FANSLY_WS_CAPTURE_ENABLED",
  "FANSLY_WS_CAPTURE_PAGE_ALLOWLIST",
  "FANSLY_WS_HINTS_ENABLED",
  "FANSLY_WS_HINTS_PAGE_ALLOWLIST",
  "FANSLY_WS_HINTS_TYPE_ALLOWLIST",
  "FANSLY_WS_HINTS_POLICIES",
  // The legacy DM lanes.
  "FANSLY_DM_HEAD_CATCHUP_PAGE_ALLOWLIST",
  "FANSLY_DM_SHADOW_PAGE_ALLOWLIST",
  "FANSLY_DM_BOUNDED_ENABLED",
  "FANSLY_DM_BOUNDED_PAGE_ALLOWLIST",
  "FANSLY_DM_BOUNDED_POLICIES",
  "FANSLY_DM_DEEP_BACKFILL_ENABLED",
  "FANSLY_DM_DEEP_BACKFILL_MAX_REQUESTS_PER_RUN",
  "FANSLY_DM_DEEP_BACKFILL_LIVE_REQUESTS_PER_DEEP",
  "FANSLY_DM_DEEP_BACKFILL_CONTINUATION_DELAY_MS",
  "FANSLY_DM_DEEP_BACKFILL_CONTINUATION_JITTER_MS",
  "FANSLY_DEEP_BACKFILL_IGNORE_RETENTION_LIMIT",
  // The legacy money and audience lanes.
  "FANSLY_FAN_EARNINGS_SYNC_ENABLED",
  "FANSLY_FAN_EARNINGS_SHADOW_PAGE_ALLOWLIST",
  "FANSLY_FAN_EARNINGS_RECOVERY_ENABLED",
  "FANSLY_FAN_EARNINGS_RECOVERY_PAGE_ALLOWLIST",
  "FANSLY_FAN_EARNINGS_TARGETS_ENABLED",
  "FANSLY_FAN_EARNINGS_TARGETS_PAGE_ALLOWLIST",
  "FANSLY_FAN_EARNINGS_TARGETS_DAILY_ATTEMPT_LIMIT",
  "FANSLY_FAN_EARNINGS_ROSTER_MAX_AGE_HOURS",
  "FANSLY_PURCHASE_HISTORY_SYNC_ENABLED",
  "FANSLY_NEW_STREAM_PAGE_ALLOWLIST",
  "FANSLY_FOLLOWERS_SETTLEMENT_REUSE_ENABLED",
  "FANSLY_FOLLOWERS_SETTLEMENT_REUSE_PAGE_ALLOWLIST",
  // The legacy content lanes: their flags, page allowlists and daily budgets.
  "FANSLY_STATS_SNAPSHOT_SYNC_ENABLED",
  "FANSLY_STATS_SNAPSHOT_PAGE_ALLOWLIST",
  "FANSLY_STATS_SNAPSHOT_DAILY_CALL_BUDGET",
  "FANSLY_STATS_HOURLY_ENABLED",
  "FANSLY_STATS_HOURLY_BACKFILL_MAX_DAYS",
  "FANSLY_NOTIFICATIONS_SYNC_ENABLED",
  "FANSLY_NOTIFICATIONS_PAGE_ALLOWLIST",
  "FANSLY_NOTIFICATIONS_DAILY_CALL_BUDGET",
  "FANSLY_CATALOG_SYNC_ENABLED",
  "FANSLY_CATALOG_PAGE_ALLOWLIST",
  "FANSLY_CATALOG_DAILY_CALL_BUDGET",
  "FANSLY_POST_REPLIES_SYNC_ENABLED",
  "FANSLY_POST_REPLIES_PAGE_ALLOWLIST",
  "FANSLY_REPLIES_DAILY_CALL_BUDGET",
  "FANSLY_PAYOUTS_SYNC_ENABLED",
  "FANSLY_PAYOUTS_PAGE_ALLOWLIST",
  "FANSLY_PAYOUTS_DAILY_CALL_BUDGET",
  "FANSLY_MEDIA_STATS_SYNC_ENABLED",
  "FANSLY_MEDIA_STATS_PAGE_ALLOWLIST",
  "FANSLY_MEDIA_STATS_DAILY_CALL_BUDGET",
  "FANSLY_MEDIA_STATS_LONG_TAIL_CYCLE_DAYS",
  "FANSLY_POST_ENGAGEMENT_REFRESH_ENABLED",
  "FANSLY_POST_ENGAGEMENT_DAILY_CALL_BUDGET",
  // The AI media describer's Fansly accelerator and fast lane.
  "AI_MEDIA_DESCRIBE_FANSLY_ACCELERATOR_ENABLED",
  "AI_MEDIA_DESCRIBE_FANSLY_ACCELERATOR_DAILY_LIMIT",
  "AI_MEDIA_DESCRIBE_FANSLY_FAST_LANE_MODE",
  "AI_MEDIA_DESCRIBE_FANSLY_FAST_LANE_PAGES",
  // The Fansly hydration autopilot.
  "AGENT_HYDRATION_AUTO_APPROVE_MODE",
  "AGENT_HYDRATION_AUTO_DAILY_CALL_BUDGET",
] as const;

/** The retired Fansly env vars this environment still sets (boot warning). */
export function listRetiredFanslyEnv(env: NodeJS.ProcessEnv = process.env) {
  return RETIRED_FANSLY_ENV_KEYS.filter((key) => hasConfiguredValue(env[key]));
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { loadDotEnv?: boolean } = {},
): AppConfig {
  // Callers that pass an explicit env (tests, the registry parity check) can opt
  // out of merging the ambient .env file so the result is hermetic.
  if (options.loadDotEnv !== false) {
    loadDotEnv({
      processEnv: env,
      quiet: process.env.DOTENV_CONFIG_QUIET === "true",
    });
  }

  const parsed = envSchema.parse(env);
  const encryptionKey = parseEncryptionKey(parsed.APP_ENCRYPTION_KEY, "APP_ENCRYPTION_KEY");
  const encryptionKeysByVersion = parseEncryptionKeyRing(
    parsed.APP_ENCRYPTION_KEY_RING,
    parsed.APP_ENCRYPTION_KEY_VERSION,
    encryptionKey,
  );

  if (parsed.FANSLY_DEFAULT_DELAY_MS === undefined) {
    // The retired aliases set the pause while this name was unset. Dropping one
    // like any other retired name would move the page pause to the default
    // without the owner's act, so the boot stops and names the fix.
    const retiredAlias = RETIRED_FANSLY_PAUSE_ALIAS_ENV_KEYS.find((key) => hasConfiguredValue(env[key]));
    if (retiredAlias !== undefined) {
      throw new Error(
        `${retiredAlias} is retired and no longer sets the Fansly pause; `
          + `set FANSLY_DEFAULT_DELAY_MS=${env[retiredAlias]!.trim()} instead and remove ${retiredAlias}`,
      );
    }
  }
  const fanslyDefaultDelayMs = parsed.FANSLY_DEFAULT_DELAY_MS ?? 2500;
  if (fanslyDefaultDelayMs < FANSLY_PAUSE_MIN_MS || fanslyDefaultDelayMs > FANSLY_PAUSE_MAX_MS) {
    // Fail the boot loudly: a silently raised value would hide a wrong env, and a
    // lowered one would break the owner's pace rule for every Fansly page.
    throw new Error(
      `FANSLY_DEFAULT_DELAY_MS must be between ${FANSLY_PAUSE_MIN_MS} and ${FANSLY_PAUSE_MAX_MS} ms `
        + `(got ${fanslyDefaultDelayMs}); `
        + "the owner rule is at most one request of a Fansly page every 2 s, and going lower is a code change",
    );
  }
  const telegramBotToken = parsed.TELEGRAM_BOT_TOKEN ?? null;
  const telegramChatId = parsed.TELEGRAM_CHAT_ID ?? null;
  const telegramEnabled = telegramBotToken !== null && telegramChatId !== null;
  const serviceEgressProxy = resolveServiceEgressProxyTuple(parsed);
  const connectivity = parseConnectivityEnv({
    edgeIpv4: parsed.CONNECTIVITY_EDGE_IPV4,
    vpnProbe: parsed.CONNECTIVITY_VPN_PROBE,
  });

  return {
    databaseUrl: parsed.DATABASE_URL,
    encryptionKey,
    encryptionKeyVersion: parsed.APP_ENCRYPTION_KEY_VERSION,
    encryptionKeysByVersion,
    logLevel: parsed.LOG_LEVEL,
    apiHost: parsed.API_HOST,
    apiPort: parsed.API_PORT,
    isProduction: env.NODE_ENV === "production",
    trustProxy: parsed.TRUST_PROXY,
    sessionTtlDays: parsed.SESSION_TTL_DAYS,
    fanslyBaseUrl: parsed.FANSLY_BASE_URL,
    syncHttpTraceFile: parsed.SYNC_HTTP_TRACE_FILE ?? null,
    syncHttpAttemptTraceStdout: parsed.SYNC_HTTP_ATTEMPT_TRACE_STDOUT,
    fanslyDefaultDelayMs,
    onlyFansDefaultDelayMs: parsed.ONLYFANS_DEFAULT_DELAY_MS,
    lakeDir: parsed.LAKE_DIR,
    publicationFilesDir: parsed.PUBLICATION_FILES_DIR,
    publicationFileMaxMb: parsed.PUBLICATION_FILE_MAX_MB,
    publicationFilesMaxTotalGb: parsed.PUBLICATION_FILES_MAX_TOTAL_GB,
    syncPageExecutorConcurrency: parsed.SYNC_PAGE_EXECUTOR_CONCURRENCY,
    syncObservabilityRetentionDays: parsed.SYNC_OBSERVABILITY_RETENTION_DAYS,
    healthSyncLightMaxAgeMinutes: parsed.HEALTH_SYNC_LIGHT_MAX_AGE_MINUTES,
    healthSyncMonitoringToken: parsed.HEALTH_SYNC_MONITORING_TOKEN ?? null,
    telegramBotToken,
    telegramChatId,
    telegramEnabled,
    telegramReportHourUtc: parsed.TELEGRAM_REPORT_HOUR ?? 9,
    telegramRussian: parsed.TELEGRAM_RUSSIAN,
    teamNumbersFromTable: parsed.TEAM_NUMBERS_FROM_TABLE,
    teamShiftsFromTable: parsed.TEAM_SHIFTS_FROM_TABLE,
    workboardMemo: parsed.WORKBOARD_MEMO,
    workboardLive: parsed.WORKBOARD_LIVE,
    workboardBoot: parsed.WORKBOARD_BOOT,
    workboardWarmReport: parsed.WORKBOARD_WARM_REPORT,
    peopleTelegramBotToken: parsed.PEOPLE_TELEGRAM_BOT_TOKEN ?? null,
    peopleMessageKinds: parsed.PEOPLE_MESSAGE_KINDS,
    peopleMessageChats: parsed.PEOPLE_MESSAGE_CHATS,
    customsFacts: parsed.CUSTOMS_FACTS,
    customTierOverrides: parsed.CUSTOM_TIER_OVERRIDES,
    catalogBatchEpochs: parsed.CATALOG_BATCH_EPOCHS,
    captureEngineCasMode: parsed.CAPTURE_ENGINE_CAS_MODE,
    captureEngineCasPages: parsed.CAPTURE_ENGINE_CAS_PAGES,
    dmConversationsHeadSkipUnchanged: parsed.DM_CONVERSATIONS_HEAD_SKIP_UNCHANGED,
    livenessAsyncCommitEnabled: parsed.LIVENESS_ASYNC_COMMIT_ENABLED,
    freezeClosedPartitionsEnabled: parsed.FREEZE_CLOSED_PARTITIONS_ENABLED,
    saleArbiterMinutes: parsed.SALE_ARBITER_MINUTES,
    serviceEgressProxyUrl: serviceEgressProxy.url,
    serviceEgressProxyUsername: serviceEgressProxy.username,
    serviceEgressProxyPassword: serviceEgressProxy.password,
    ofapiBaseUrl: parsed.OFAPI_BASE_URL,
    ofapiApiKey: parsed.OFAPI_API_KEY ?? null,
    ofapiExpectedTeamSlug: parsed.OFAPI_EXPECTED_TEAM_SLUG ?? null,
    ofapiWebhookManagementScope: parsed.OFAPI_WEBHOOK_MANAGEMENT_SCOPE,
    ofapiEventWorkerReplicas: parsed.OFAPI_EVENT_WORKER_REPLICAS,
    ledgerUrl: parsed.LEDGER_URL,
    ledgerPayoutsKey: parsed.LEDGER_PAYOUTS_KEY ?? null,
    webConsoleOrigin: webOriginOf("WEB_CONSOLE_ORIGIN", parsed.WEB_CONSOLE_ORIGIN),
    webTeamOrigin: webOriginOf("WEB_TEAM_ORIGIN", parsed.WEB_TEAM_ORIGIN),
    webSigninClients: parseWebSigninClients(parsed.WEB_SIGNIN_CLIENTS),
    fanslyRepliesRewalkCycleDays: parsed.FANSLY_REPLIES_REWALK_CYCLE_DAYS,
    fanslyVaultHeadWalkPages: parsed.FANSLY_VAULT_HEAD_WALK_PAGES,
    fanslyPublicLookupEnabled: parsed.FANSLY_PUBLIC_LOOKUP_ENABLED,
    fanslyPublicLookupBatchSize: parsed.FANSLY_PUBLIC_LOOKUP_BATCH_SIZE,
    ofapiRestDelayMs: parsed.OFAPI_REST_DELAY_MS,
    ofapiMirrorGlobalDailyCreditBudget: parsed.OFAPI_MIRROR_GLOBAL_DAILY_CREDIT_BUDGET,
    ofapiMirrorPrincipalDailyCallCap: parsed.OFAPI_MIRROR_PRINCIPAL_DAILY_CALL_CAP,
    ofapiMirrorPrincipalDailyCreditCap: parsed.OFAPI_MIRROR_PRINCIPAL_DAILY_CREDIT_CAP,
    ofapiCreditFloor: parsed.OFAPI_CREDIT_FLOOR,
    ofapiDmReconcileIntervalMinutes: parsed.OFAPI_DM_RECONCILE_INTERVAL_MINUTES,
    ofapiCreditAlertThreshold: parsed.OFAPI_CREDIT_ALERT_THRESHOLD,
    ofapiWebhookSilenceThresholdMinutes: parsed.OFAPI_WEBHOOK_SILENCE_THRESHOLD_MINUTES,
    ofapiBurnAlertCreditsPerHour: parsed.OFAPI_BURN_ALERT_CREDITS_PER_HOUR,
    ofapiCreditMicroUsdPrice: parsed.OFAPI_CREDIT_MICRO_USD_PRICE,
    ofapiReversalPages: parsed.OFAPI_REVERSAL_PAGES,
    ofapiFanIdentitiesFinishedLinkIntervalHours: parsed.OFAPI_FAN_IDENTITIES_FINISHED_LINK_INTERVAL_HOURS,
    ofapiAudienceSweepIntervalMinutes: parsed.OFAPI_AUDIENCE_SWEEP_INTERVAL_MINUTES,
    ofapiExportArtifactDir: parsed.OFAPI_EXPORT_ARTIFACT_DIR,
    diskUsageAlertPercent: parsed.DISK_USAGE_ALERT_PERCENT,
    accountLinksEnabled: parsed.ACCOUNT_LINKS_ENABLED,
    chatMuseAiGatewayEnabled: parsed.CHATMUSE_AI_GATEWAY_ENABLED,
    chatMuseAiGatewayDailyMicroUsdLimit: parsed.CHATMUSE_AI_GATEWAY_DAILY_MICRO_USD_LIMIT,
    chatMuseAiGatewayRequestMicroUsdLimit: parsed.CHATMUSE_AI_GATEWAY_REQUEST_MICRO_USD_LIMIT,
    chatMuseAiGatewayFeatureDailyMicroUsdLimits: parsed.CHATMUSE_AI_GATEWAY_FEATURE_DAILY_MICRO_USD_LIMITS,
    chatMuseAiFanProfileContextFeatures: parsed.CHATMUSE_AI_FAN_PROFILE_CONTEXT_FEATURES,
    chatMuseAiPromptDebugEchoEnabled: parsed.CHATMUSE_AI_PROMPT_DEBUG_ECHO_ENABLED,
    elevenLabsApiKey: parsed.ELEVENLABS_API_KEY,
    voiceNotesEnabled: parsed.VOICE_NOTES_ENABLED,
    voiceNotesRetrievalEnabled: parsed.VOICE_NOTES_RETRIEVAL_ENABLED,
    voiceNotesPageAllowlist: parsed.VOICE_NOTES_PAGE_ALLOWLIST,
    voiceNotesDailyCharBudget: parsed.VOICE_NOTES_DAILY_CHAR_BUDGET,
    voiceNotesGlobalDailyCharBudget: parsed.VOICE_NOTES_GLOBAL_DAILY_CHAR_BUDGET,
    voiceNotesScriptMaxChars: parsed.VOICE_NOTES_SCRIPT_MAX_CHARS,
    voiceNotesMaxConcurrentSyntheses: parsed.VOICE_NOTES_MAX_CONCURRENT_SYNTHESES,
    openrouterApiKey: parsed.OPENROUTER_API_KEY ?? null,
    vertexApiKey: parsed.HUB_VERTEX_API_KEY ?? null,
    vertexProjectId: parsed.HUB_VERTEX_PROJECT_ID ?? null,
    vertexLocation: parsed.HUB_VERTEX_LOCATION,
    vertexRetryLocation: parsed.HUB_VERTEX_RETRY_LOCATION,
    aistarApiKey: parsed.AISTAR_API_KEY ?? null,
    aistarBaseUrl: parsed.AISTAR_BASE_URL,
    anthropicApiKey: parsed.ANTHROPIC_API_KEY ?? null,
    anthropicApiKeys: parseAnthropicApiKeys(parsed.ANTHROPIC_API_KEYS),
    anthropicAdminKeys: parseAnthropicAdminKeys(parsed.ANTHROPIC_ADMIN_KEYS),
    aiBalanceWarnDays: parsed.AI_BALANCE_WARN_DAYS,
    aiAccountCredits: parsed.AI_ACCOUNT_CREDITS,
    anthropicMediaApiKey: parsed.ANTHROPIC_MEDIA_API_KEY ?? null,
    aiMediaDescribeEnabled: parsed.AI_MEDIA_DESCRIBE_ENABLED,
    aiNotesTrimEnabled: parsed.AI_NOTES_TRIM_ENABLED,
    publishingEnabled: parsed.PUBLISHING_ENABLED,
    pageManageEnabled: parsed.PAGE_MANAGE_ENABLED,
    pageManageDailyLimit: parsed.PAGE_MANAGE_DAILY_LIMIT,
    chatHistoryTopUpEnabled: parsed.CHAT_HISTORY_TOP_UP_ENABLED,
    tgReaderApiId: parsed.TG_READER_API_ID ?? null,
    tgReaderApiHash: parsed.TG_READER_API_HASH ?? null,
    tgReaderSession: parsed.TG_READER_SESSION ?? null,
    tgReaderDirect: parsed.TG_READER_DIRECT,
    chatspaceBrowserScreenPassword: parsed.CHATSPACE_BROWSER_SCREEN_PASSWORD ?? null,
    chatspaceServerUsername: parsed.CHATSPACE_SERVER_USERNAME,
    fanslyBlocklistInvite: parsed.FANSLY_BLOCKLIST_INVITE,
    ofHistoryAutoApproveEnabled: parsed.OF_HISTORY_AUTO_APPROVE_ENABLED,
    systemMacHoursFrom: parsed.SYSTEM_MAC_HOURS_FROM,
    systemMacHoursTo: parsed.SYSTEM_MAC_HOURS_TO,
    fanFactsEnabled: parsed.FAN_FACTS_ENABLED,
    fanFactsPages: parsed.FAN_FACTS_PAGES,
    crossSpendersLists: parsed.CROSS_SPENDERS_LISTS,
    fanFactsModel: parsed.FAN_FACTS_MODEL,
    fanFactsDailyMicroUsdLimit: parsed.FAN_FACTS_DAILY_MICRO_USD_LIMIT,
    publishingOnlyfansEnabled: parsed.PUBLISHING_ONLYFANS_ENABLED,
    publishingOnlyfansDailyCredits: parsed.PUBLISHING_ONLYFANS_DAILY_CREDITS,
    onlyfansVaultDailyCredits: parsed.ONLYFANS_VAULT_DAILY_CREDITS,
    onlyfansVaultReserveCredits: parsed.ONLYFANS_VAULT_RESERVE_CREDITS,
    onlyfansVaultLinkMaxMb: parsed.ONLYFANS_VAULT_LINK_MAX_MB,
    publishingOnlyfansVaultEnabled: parsed.PUBLISHING_ONLYFANS_VAULT_ENABLED,
    onlyfansCreditCentsPer1000: parsed.ONLYFANS_CREDIT_CENTS_PER_1000,
    aiMediaDescribePagePolicies: parsed.AI_MEDIA_DESCRIBE_PAGE_POLICIES,
    aiMediaDescribeModel: parsed.AI_MEDIA_DESCRIBE_MODEL,
    aiMediaDescribeDailyImageLimit: parsed.AI_MEDIA_DESCRIBE_DAILY_IMAGE_LIMIT,
    aiMediaDescribeDailyMicroUsdLimit: parsed.AI_MEDIA_DESCRIBE_DAILY_MICRO_USD_LIMIT,
    aiMediaDescribeLiveChatOnly: parsed.AI_MEDIA_DESCRIBE_LIVE_CHAT_ONLY,
    aiMediaDescribeModelMedia: parsed.AI_MEDIA_DESCRIBE_MODEL_MEDIA,
    aiFeatureModels: parsed.AI_FEATURE_MODELS,
    aiModelFallbacks: parsed.AI_MODEL_FALLBACKS,
    aiFeatureEfforts: parsed.AI_FEATURE_EFFORTS,
    aiFeatureWindows: parsed.AI_FEATURE_WINDOWS,
    aiLiteDossierMaxChars: parsed.AI_LITE_DOSSIER_MAX_CHARS,
    aiMediaDescribeLoopEnabled: parsed.AI_MEDIA_DESCRIBE_LOOP_ENABLED,
    aiLiveImagesEnabled: parsed.AI_LIVE_IMAGES_ENABLED,
    aiDraftMediaEnabled: parsed.AI_DRAFT_MEDIA_ENABLED,
    agentSearchBackend: parsed.AGENT_SEARCH_BACKEND,
    agentExportPolicyValue: parsed.AGENT_EXPORT_POLICY_VALUE,
    agentPostDeleteDailyLimitPerKey: parsed.AGENT_POST_DELETE_DAILY_LIMIT_PER_KEY,
    mediaLookDailyLimitPerPage: parsed.MEDIA_LOOK_DAILY_LIMIT_PER_PAGE,
    chatExtensionEnabled: parsed.CHAT_EXTENSION_ENABLED,
    chatExtensionFeatures: parsed.CHAT_EXTENSION_FEATURES,
    chatExtensionMinVersion: parsed.CHAT_EXTENSION_MIN_VERSION,
    chatExtensionHostBindings: parsed.CHAT_EXTENSION_HOST_BINDINGS,
    chatExtensionPreviewSendReceiptProfiles: parsed.CHAT_EXTENSION_PREVIEW_SEND_RECEIPT_PROFILES,
    aiTranscriptDeepMaxRows: parsed.AI_TRANSCRIPT_DEEP_MAX_ROWS,
    chatExtensionHealthIngestEnabled: parsed.CHAT_EXTENSION_HEALTH_INGEST_ENABLED,
    connectionDoctorEnabled: parsed.CONNECTION_DOCTOR_ENABLED,
    connectionDoctorVpnProbeEnabled: parsed.CONNECTION_DOCTOR_VPN_PROBE_ENABLED,
    chatExtensionConnectivityEnabled: parsed.CHAT_EXTENSION_CONNECTIVITY_ENABLED,
    connectivityEdgeIpv4: connectivity.edgeIpv4,
    connectivityVpnProbe: connectivity.vpnProbe,
    connectivityEnvProblems: connectivity.problems,
  };
}

function parseEncryptionKey(value: string, envVar: string): Buffer {
  const encryptionKey = Buffer.from(value, "base64");
  if (encryptionKey.length !== 32) {
    throw new Error(`${envVar} must decode to exactly 32 bytes`);
  }

  return encryptionKey;
}

function parseEncryptionKeyRing(
  rawValue: string | undefined,
  writeKeyVersion: number,
  writeKey: Buffer,
): ReadonlyMap<number, Buffer> {
  const keysByVersion = new Map<number, Buffer>();

  if (rawValue) {
    for (const entry of rawValue.split(",")) {
      const trimmedEntry = entry.trim();
      if (trimmedEntry.length === 0) {
        continue;
      }

      const separatorIndex = trimmedEntry.indexOf(":");
      if (separatorIndex <= 0 || separatorIndex === trimmedEntry.length - 1) {
        throw new Error(
          "APP_ENCRYPTION_KEY_RING entries must use the format version:base64",
        );
      }

      const versionText = trimmedEntry.slice(0, separatorIndex).trim();
      const keyText = trimmedEntry.slice(separatorIndex + 1).trim();
      const keyVersion = z.coerce.number().int().positive().parse(versionText);

      if (keysByVersion.has(keyVersion)) {
        throw new Error(`APP_ENCRYPTION_KEY_RING repeats key version ${keyVersion}`);
      }

      keysByVersion.set(
        keyVersion,
        parseEncryptionKey(keyText, `APP_ENCRYPTION_KEY_RING version ${keyVersion}`),
      );
    }
  }

  const existingWriteKey = keysByVersion.get(writeKeyVersion);
  if (existingWriteKey && !existingWriteKey.equals(writeKey)) {
    throw new Error(
      `APP_ENCRYPTION_KEY_RING version ${writeKeyVersion} conflicts with APP_ENCRYPTION_KEY_VERSION`,
    );
  }

  keysByVersion.set(writeKeyVersion, writeKey);
  return keysByVersion;
}
