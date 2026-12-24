// Single descriptor registry for every runtime config value. One row per env var
// (plus a few derived AppConfig fields). This is the keystone for the in-dashboard
// configuration surface: it drives the read-only view and the editable overlay.
// Keeping it as pure data means the API can serialize it and the dashboard can render generically
// without hard-coding the flag list.
//
// `config.ts` stays the single source of the env schema.

import { DEFAULT_MODEL_FALLBACKS } from "./ai-feature-settings.ts";
import { OFAPI_MIRROR_BUDGET_DEFAULTS, type AppConfig } from "./config.ts";
import {
  FANSLY_PAUSE_MAX_MS,
  FANSLY_PAUSE_MIN_MS,
  FANSLY_PUBLIC_LOOKUP_DAY_BUDGET,
  FANSLY_PUBLIC_LOOKUP_ROUTINE_MINUTES,
} from "./fansly-pause.ts";
import { agentExportPolicyValues } from "./types.ts";

/** Bumped when the shape of a serialized running-values snapshot changes, so an
 *  old heartbeat row written by a not-yet-redeployed process can be detected and
 *  ignored rather than misread. v2 adds `skippedOverrides` to the snapshot. */
export const RUNNING_SCHEMA_VERSION = 2;

export type ConfigSubsystem =
  | "Core"
  | "Security"
  | "Fansly"
  | "Sync"
  | "OFAPI"
  | "Telegram"
  | "ChatMuse"
  | "Agent";

export type ConfigKind =
  | "boolean" // on/off gate
  | "number"
  | "string"
  | "url"
  | "secret" // never displayed; only set/unset
  | "derived" // computed in loadConfig, no 1:1 env var
  | "complex"; // structured value (proxy object, key ring); set/unset only

/** never = ops-only (secrets/infra/SSRF-class); editable = the owner's knob. */
export type ConfigEditability = "never" | "editable";

/** A scalar config override as stored in the overlay table. Editable descriptors are
 *  only ever boolean/number/string, so the override value is one of those three. */
export type ConfigOverrideValue = string | number | boolean;

/** The structure inside a string value that the generic checks cannot see. Each
 *  has one parser in chat-extension-settings.ts; validateConfigOverride rejects a
 *  value it does not parse. */
export type ConfigStringFormat =
  | "semver"
  | "chat-extension-features"
  | "chat-extension-host-bindings"
  | "chat-extension-receipt-profiles"
  | "cross-spenders-lists"
  | "ai-feature-models"
  | "ai-model-fallbacks"
  | "ai-feature-efforts"
  | "ai-feature-windows"
  | "ai-account-credits"
  | "people-message-kinds"
  | "people-message-chats"
  | "custom-tier-overrides"
  | "catalog-batch-epochs"
  | "capture-engine-cas-pages";

/** How (and whether) an override for this key actually reaches the runtime. This is
 *  the authoritative wiring class, orthogonal to `editability` (the policy class):
 *  - 'live' = wired to the runtime overlay (loadEffectiveConfig); an override is
 *    re-read each work cycle with no restart.
 *  - 'boot' = applied once at process start via applyBootOverrides, so it only
 *    takes effect after the process restarts.
 *  - 'none' = NOT overridable via the DB overlay at all (secrets/urls/derived, or an
 *    editable tunable that is not yet wired); env-only / read-only. */
export type ConfigRuntimeApply = "live" | "boot" | "none";

export interface ConfigDescriptor {
  /** Stable id. For a 1:1 env var this is the AppConfig field; for a derived value
   *  it is a unique camelCase id. Used as the key in serialized running values. */
  key: string;
  /** Env var name. For derived entries this is the underlying env hint (e.g.
   *  NODE_ENV) and is intentionally absent from the env schema. */
  envName: string;
  /** The AppConfig field this value lands in. */
  configField: keyof AppConfig | null;
  kind: ConfigKind;
  subsystem: ConfigSubsystem;
  label: string;
  /** Human-readable default, for display next to the running value. */
  default: string;
  editability: ConfigEditability;
  /** Wiring class (live overlay / boot-apply / not-overridable). Orthogonal to
   *  `editability`; see {@link ConfigRuntimeApply}. The live + boot sets are an
   *  allowlist guarded by a registry-integrity test. */
  runtimeApply: ConfigRuntimeApply;
  /** Included in cross-instance drift detection. False for secret/derived/complex
   *  values where a raw compare would be meaningless or unsafe. */
  comparable: boolean;
  /** Short note shown in the UI (e.g. clamping behavior or a boot invariant). */
  note?: string;
  min?: number;
  max?: number;
  /** What a number outside `min`/`max` gets. 'clamp' (the default) stores the
   *  nearest bound. 'reject' refuses the write with `belowMinError` /
   *  `aboveMaxError`, for a bound that is a rule rather than a convenience: a
   *  silently raised or lowered value would hide the mistake from the person who
   *  made it. The live overlay ignores a stored out-of-range value either way. */
  outOfRange?: "clamp" | "reject";
  /** Rejection text for a value below `min` (only with outOfRange 'reject'). The
   *  console shows server errors verbatim, so it is written for the owner. */
  belowMinError?: string;
  /** Rejection text for a value above `max` (only with outOfRange 'reject'). */
  aboveMaxError?: string;
  enumValues?: string[];
  /** A string value with inner structure (JSON, a version): a value that does not
   *  parse is REJECTED on write, never trimmed into shape. String kind only. */
  format?: ConfigStringFormat;
  /** Whether an empty string ("") is an explicit valid override value (default: false). */
  allowEmpty?: boolean;
  /** Money/quota/data implication shown when editing. */
  costWarning?: string;
  /** Lowering/clearing this drops data irreversibly; needs an extra confirm. */
  destructive?: boolean;
}

const NEVER = "never" as const;
const EDITABLE = "editable" as const;

export const CONFIG_DESCRIPTORS: readonly ConfigDescriptor[] = [
  // ── Core / Security ───────────────────────────────────────────────────────
  { key: "databaseUrl", envName: "DATABASE_URL", configField: "databaseUrl", kind: "secret", subsystem: "Core", label: "Database URL", default: "(required)", editability: NEVER, runtimeApply: "none", comparable: false },
  { key: "encryptionKey", envName: "APP_ENCRYPTION_KEY", configField: "encryptionKey", kind: "secret", subsystem: "Security", label: "Encryption key", default: "(required)", editability: NEVER, runtimeApply: "none", comparable: false, note: "AES key for secrets at rest; rotated via the key ring, never edited here." },
  { key: "encryptionKeyRing", envName: "APP_ENCRYPTION_KEY_RING", configField: "encryptionKeysByVersion", kind: "complex", subsystem: "Security", label: "Encryption key ring", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false },
  { key: "encryptionKeyVersion", envName: "APP_ENCRYPTION_KEY_VERSION", configField: "encryptionKeyVersion", kind: "number", subsystem: "Security", label: "Encryption key version", default: "1", editability: NEVER, runtimeApply: "none", comparable: true },
  { key: "logLevel", envName: "LOG_LEVEL", configField: "logLevel", kind: "string", subsystem: "Core", label: "Log level", default: "info", editability: EDITABLE, runtimeApply: "none", comparable: true, enumValues: ["fatal", "error", "warn", "info", "debug", "trace"] },
  { key: "apiHost", envName: "API_HOST", configField: "apiHost", kind: "string", subsystem: "Core", label: "API host", default: "0.0.0.0", editability: NEVER, runtimeApply: "none", comparable: true },
  { key: "apiPort", envName: "API_PORT", configField: "apiPort", kind: "number", subsystem: "Core", label: "API port", default: "3000", editability: NEVER, runtimeApply: "none", comparable: true },
  { key: "trustProxy", envName: "TRUST_PROXY", configField: "trustProxy", kind: "string", subsystem: "Security", label: "Trust proxy", default: "false", editability: NEVER, runtimeApply: "none", comparable: true, note: "Audit P-9: 'true' enables IP spoofing; ops-only (hop count / CIDR)." },
  { key: "sessionTtlDays", envName: "SESSION_TTL_DAYS", configField: "sessionTtlDays", kind: "number", subsystem: "Security", label: "Session TTL (days)", default: "30", editability: EDITABLE, runtimeApply: "none", comparable: true, min: 1, max: 365 },
  { key: "isProduction", envName: "NODE_ENV", configField: "isProduction", kind: "derived", subsystem: "Core", label: "Production mode", default: "false", editability: NEVER, runtimeApply: "none", comparable: true, note: "Derived from NODE_ENV." },

  // ── Fansly ────────────────────────────────────────────────────────────────
  { key: "fanslyBaseUrl", envName: "FANSLY_BASE_URL", configField: "fanslyBaseUrl", kind: "url", subsystem: "Fansly", label: "Fansly base URL", default: "https://apiv3.fansly.com/api/v1", editability: NEVER, runtimeApply: "none", comparable: true },
  // Fansly Sync Engine plan §2.1: the one owner pace setting, live, rejected (never
  // clamped) outside 2000..60000 ms. The env value goes through the same range at boot.
  { key: "fanslyDefaultDelayMs", envName: "FANSLY_DEFAULT_DELAY_MS", configField: "fanslyDefaultDelayMs", kind: "number", subsystem: "Fansly", label: "Fansly pause between requests (ms)", default: "2500", editability: EDITABLE, runtimeApply: "live", comparable: true, min: FANSLY_PAUSE_MIN_MS, max: FANSLY_PAUSE_MAX_MS, outOfRange: "reject", belowMinError: `Пауза между запросами Fansly не может быть меньше ${FANSLY_PAUSE_MIN_MS} мс: правило владельца — не чаще одного запроса страницы раз в 2 с. Ниже — только правкой кода.`, aboveMaxError: `Пауза больше ${FANSLY_PAUSE_MAX_MS} мс похожа на опечатку. Допустимо от ${FANSLY_PAUSE_MIN_MS} до ${FANSLY_PAUSE_MAX_MS} мс.`, costWarning: "Lowering reduces politeness against Fansly's unofficial API; raises ban/throttle risk.", note: `One pause for every Fansly page, ${FANSLY_PAUSE_MIN_MS}-${FANSLY_PAUSE_MAX_MS} ms. A value outside the range is rejected, never clamped.` },
  { key: "fanslyRepliesRewalkCycleDays", envName: "FANSLY_REPLIES_REWALK_CYCLE_DAYS", configField: "fanslyRepliesRewalkCycleDays", kind: "number", subsystem: "Fansly", label: "Fansly replies re-walk cycle (days)", default: "14", editability: EDITABLE, runtimeApply: "live", comparable: true, min: 1, max: 365, costWarning: "How old a post's last walk must be before the round-robin re-reads it. LOWERING it does not raise the request rate — the engine's pace sets that — it changes which posts the walk reads: a shorter cycle keeps re-reading recent posts and starves the never-walked tail." },
  { key: "fanslyVaultHeadWalkPages", envName: "FANSLY_VAULT_HEAD_WALK_PAGES", configField: "fanslyVaultHeadWalkPages", kind: "string", subsystem: "Fansly", label: "Fansly vault walk: head-only pages", default: "", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "Comma-separated exact page labels (lora-1). On these pages the daily vault walk reads an album that grew only from its head down to a media id it already knows, then checks Fansly's album count; a count that does not add up, an old head not found or a page it cannot read sends that album to the full walk at once. Every album still gets a full walk a week after its last one, the only walk that marks removed media. Empty: every page walks a moved album in full, as before. Read live at every walk step; the request pace does not change." },
  // Arena "vanished chat" R5 (owner decisions Р1, Р2): the session-less public account reader in the `sync`
  // process. Off at rest; with no proxy of its own (`sync public-lookup proxy set`) it sends nothing either way.
  { key: "fanslyPublicLookupEnabled", envName: "FANSLY_PUBLIC_LOOKUP_ENABLED", configField: "fanslyPublicLookupEnabled", kind: "boolean", subsystem: "Fansly", label: "Fansly public account reader", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: `Hub uses its own proxy without a session. At most one request every ${FANSLY_PUBLIC_LOOKUP_ROUTINE_MINUTES} minutes for routine checks, one per minute for owner requests and new absences of paying fans, and ${FANSLY_PUBLIC_LOOKUP_DAY_BUDGET} total per rolling 24 hours. The first refusal, network failure or unexpected answer stops the reader until the owner resumes it.`, note: "Checks the partners of chats Fansly stopped serving, fans a page's lookup missed, and the owner's one-off re-check of the deleted marks; writes fans.public_checked_at/public_found (and takes a deleted mark off a found account). Read live on every pass." },
  { key: "fanslyPublicLookupBatchSize", envName: "FANSLY_PUBLIC_LOOKUP_BATCH_SIZE", configField: "fanslyPublicLookupBatchSize", kind: "number", subsystem: "Fansly", label: "Fansly public account reader: ids per request", default: "1", editability: EDITABLE, runtimeApply: "live", comparable: true, min: 1, max: 100, outOfRange: "reject", belowMinError: "Публичная проверка спрашивает хотя бы один аккаунт за запрос (от 1 до 100).", aboveMaxError: "Больше 100 аккаунтов в одном запросе Fansly не принимает от приложения: допустимо от 1 до 100.", note: "Use one id per public request. A multi-id request can require authentication and stop the reader." },

  // ── Sync / OnlyFans ───────────────────────────────────────────────────────
  // The ONLYFANS_PUBLIC_PROFILE_* flags (and their boot-crash OR-invariant)
  // were deleted in W8.2 (A30): the resolver module had zero
  // callers, so the flags could only ever crash boot, never enable anything.
  { key: "catalogBatchEpochs", envName: "CATALOG_BATCH_EPOCHS", configField: "catalogBatchEpochs", kind: "string", subsystem: "Sync", label: "Catalog batch events: receipt-time epochs", default: "[]", editability: EDITABLE, runtimeApply: "live", comparable: true, format: "catalog-batch-epochs", note: "JSON list [{\"from\": ISO, \"to\"?: ISO|null}]: an observation received inside an epoch journals its vault and media file rows as batch events (up to 128 rows, 256 KiB each) instead of one event per row; the projections read both alike. Decided by the observation's receipt time, so a replay or a rollback mints the same events. Write rule: a new epoch starts at least 10 minutes ahead, an open one closes only at an end at least 10 minutes ahead, written epochs never change and the setting is never cleared. []: none, as before. Read at every canonicalization run." },
  // Disk plan phase 3: the Sync Engine's compressed catalog writer (capture-engine-cas.ts), off at rest. Both must
  // agree before a capture writes a `hot_zstd` copy: a mode other than off AND its page in the list.
  { key: "captureEngineCasMode", envName: "CAPTURE_ENGINE_CAS_MODE", configField: "captureEngineCasMode", kind: "string", subsystem: "Sync", label: "Sync Engine capture: compressed catalog copy", default: "off", editability: EDITABLE, runtimeApply: "live", comparable: true, enumValues: ["off", "dual", "pointer_only"], costWarning: "pointer_only leaves the journal body ONLY in the compressed catalog: from the first such row an image older than the one that reads hot_zstd may not be deployed; going back is this setting to off (new rows inline again, written ones stay readable). Only after clean dual nights of capture:verify-engine-cas and the owner's word.", note: "off: every Sync Engine capture writes its inline body only, as before. dual: a successful pull capture of the 20 allowlisted kinds on a page of captureEngineCasPages also stores its body as one zstd frame in the catalog (hot_zstd), next to the inline body; a body under 4 KiB, over 8 MiB, with U+0000 or an unpaired surrogate, or not 15 % smaller stays inline only. pointer_only: the same, and the inline body is not written. Any catalog failure writes inline. capture:verify-engine-cas --auto-disable sets it back to off on any mismatch. Read live, at most 30 s late." },
  { key: "captureEngineCasPages", envName: "CAPTURE_ENGINE_CAS_PAGES", configField: "captureEngineCasPages", kind: "string", subsystem: "Sync", label: "Sync Engine capture: compressed copy pages", default: "", editability: EDITABLE, runtimeApply: "live", comparable: true, format: "capture-engine-cas-pages", allowEmpty: true, note: "\"*\" for every page, or page ids separated by commas (12,17) — ids, not labels. Empty: no page, so captureEngineCasMode writes nothing anywhere. Read live, at most 30 s late." },
  { key: "dmConversationsHeadSkipUnchanged", envName: "DM_CONVERSATIONS_HEAD_SKIP_UNCHANGED", configField: "dmConversationsHeadSkipUnchanged", kind: "boolean", subsystem: "Sync", label: "Chat list head: skip unchanged chats", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "On, the 30-minute list head (dm-conversations.head) leaves a chat's row unwritten when the list says nothing new about it, no find waits for the chat and the row was seen within 6 hours: fewer WAL writes of page_dm_threads. The daily full walk, the finds, the socket-down head and the repair still write every chat. Off: every listed chat is written, as before. Read live at every list page." },
  { key: "livenessAsyncCommitEnabled", envName: "LIVENESS_ASYNC_COMMIT_ENABLED", configField: "livenessAsyncCommitEnabled", kind: "boolean", subsystem: "Sync", label: "Liveness pulses: asynchronous commit", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "On, the two pure liveness pulses — the page owner's heartbeat (every 10 s) and the browser socket guard's renewal (every 5 s) — commit in their own short transaction with synchronous_commit off: no WAL flush wait. A crash may lose the last pulse, which the next one writes again. Nothing else changes its commit. Off: as before. Read live, at most 30 s late." },
  { key: "freezeClosedPartitionsEnabled", envName: "FREEZE_CLOSED_PARTITIONS_ENABLED", configField: "freezeClosedPartitionsEnabled", kind: "boolean", subsystem: "Core", label: "Nightly freeze of closed partitions", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "On, every night from 02:30 to 04:00 Moscow time Hub runs VACUUM (FREEZE) on closed monthly partitions of the journal and the capture bodies: up to 8 GiB read and rewritten a night, throttled, one partition at a time.", note: "Partitions of observations, domain_events and the capture body tables closed at least 3 days ago whose oldest transaction id is over 20 million old, oldest first; a partition that is locked or being vacuumed is skipped. Off: the job runs and does nothing. Read at every run." },
  { key: "syncHttpTraceFile", envName: "SYNC_HTTP_TRACE_FILE", configField: "syncHttpTraceFile", kind: "string", subsystem: "Sync", label: "Sync HTTP trace file", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: true, note: "Debug-only file path on the container." },
  { key: "syncHttpAttemptTraceStdout", envName: "SYNC_HTTP_ATTEMPT_TRACE_STDOUT", configField: "syncHttpAttemptTraceStdout", kind: "boolean", subsystem: "Sync", label: "Per-attempt HTTP trace on stdout", default: "false", editability: EDITABLE, runtimeApply: "none", comparable: true, costWarning: "Verbose per-attempt success traces were ~83% of worker log lines (~400 MB/day of container logs); leave off unless debugging.", note: "Off = only retries, failures, and attempts whose DB telemetry row was lost reach stdout. Read from boot config by the sync telemetry — applies after worker restart." },
  { key: "onlyFansDefaultDelayMs", envName: "ONLYFANS_DEFAULT_DELAY_MS", configField: "onlyFansDefaultDelayMs", kind: "number", subsystem: "Sync", label: "OnlyFans default delay (ms)", default: "1000", editability: EDITABLE, runtimeApply: "none", comparable: true, min: 1, note: "Captured by the OnlyFans adapter at boot — applies after restart." },
  { key: "syncPageExecutorConcurrency", envName: "SYNC_PAGE_EXECUTOR_CONCURRENCY", configField: "syncPageExecutorConcurrency", kind: "number", subsystem: "Sync", label: "Page executor concurrency", default: "4", editability: EDITABLE, runtimeApply: "none", comparable: true, min: 1, costWarning: "Higher concurrency increases simultaneous external API pressure.", note: "How many pages the legacy page executor (OnlyFans) runs at once; OFAPI requests stay paced by the egress pacer. Captured at boot — applies after restart." },
  { key: "syncObservabilityRetentionDays", envName: "SYNC_OBSERVABILITY_RETENTION_DAYS", configField: "syncObservabilityRetentionDays", kind: "number", subsystem: "Sync", label: "Observability retention (days)", default: "30", editability: EDITABLE, runtimeApply: "none", comparable: true, min: 1, destructive: true, costWarning: "Lowering permanently drops observability rows." },
  { key: "healthSyncLightMaxAgeMinutes", envName: "HEALTH_SYNC_LIGHT_MAX_AGE_MINUTES", configField: "healthSyncLightMaxAgeMinutes", kind: "number", subsystem: "Sync", label: "Health: light sync max age (min)", default: "180", editability: EDITABLE, runtimeApply: "live", comparable: true, min: 1 },
  { key: "healthSyncMonitoringToken", envName: "HEALTH_SYNC_MONITORING_TOKEN", configField: "healthSyncMonitoringToken", kind: "secret", subsystem: "Security", label: "Health monitoring token", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false },

  // ── Telegram ──────────────────────────────────────────────────────────────
  { key: "telegramBotToken", envName: "TELEGRAM_BOT_TOKEN", configField: "telegramBotToken", kind: "secret", subsystem: "Telegram", label: "Telegram bot token", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "Operational Telegram credentials are managed in Notifications, not here." },
  { key: "telegramChatId", envName: "TELEGRAM_CHAT_ID", configField: "telegramChatId", kind: "secret", subsystem: "Telegram", label: "Telegram chat ID", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "Managed in Notifications." },
  // Not editable here: this is only the env default. The operational report hour is
  // stored in telegram_settings and edited in Notifications — keeping it read-only
  // avoids two conflicting sources of truth (same rule as the Telegram secrets).
  { key: "telegramReportHourUtc", envName: "TELEGRAM_REPORT_HOUR", configField: "telegramReportHourUtc", kind: "number", subsystem: "Telegram", label: "Telegram report hour (UTC, default)", default: "9", editability: NEVER, runtimeApply: "none", comparable: true, min: 0, max: 23, note: "Default only; the operational value is managed in Notifications." },
  { key: "telegramRussian", envName: "TELEGRAM_RUSSIAN", configField: "telegramRussian", kind: "boolean", subsystem: "Telegram", label: "Telegram messages in Russian", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "Hub's alerts, the daily report and the alert digest in Russian: the same facts, recipients and schedule, only the language. Off: English. Read at every send; `cli telegram compare` shows both side by side." },
  // Сообщения людям (package S): the server's own sender, off twice — no token here, no kind on.
  { key: "peopleTelegramBotToken", envName: "PEOPLE_TELEGRAM_BOT_TOKEN", configField: "peopleTelegramBotToken", kind: "secret", subsystem: "Telegram", label: "Telegram bot token for messages to people", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "The bot that sends the kinds of «Система → Сообщения людям» to people and work chats. Not the owner's alerts bot. Unset: nothing can leave, every message is held. Env only, never stored or shown." },
  { key: "peopleMessageKinds", envName: "PEOPLE_MESSAGE_KINDS", configField: "peopleMessageKinds", kind: "string", subsystem: "Telegram", label: "Messages to people: kinds turned on", default: "{}", editability: EDITABLE, runtimeApply: "live", comparable: true, format: "people-message-kinds", note: "JSON kind -> the ISO moment it was turned on; only an event after it sends. Turned on and off one kind at a time on «Система → Сообщения людям». {}: none. Read at every pass." },
  { key: "peopleMessageChats", envName: "PEOPLE_MESSAGE_CHATS", configField: "peopleMessageChats", kind: "string", subsystem: "Telegram", label: "Messages to people: work chats per model", default: "{}", editability: EDITABLE, runtimeApply: "live", comparable: true, format: "people-message-chats", note: "JSON keyed by model slug: {\"reports\": {\"chatId\", \"topicId\"}, \"customs\": {…}} — the chatters' «Отчётность» and the model group's customs topic. A model without its chat gets no group message. {}: none. Read at every pass." },
  { key: "saleArbiterMinutes", envName: "SALE_ARBITER_MINUTES", configField: "saleArbiterMinutes", kind: "number", subsystem: "Core", label: "Minutes Gengar has on a board dispute", default: "0", editability: EDITABLE, runtimeApply: "live", comparable: true, min: 0, max: 1440, note: "A dispute of two board chatters over a sale first waits this long for Gengar's decision; only then the owner or the team lead sees it. 0: the decider sees every dispute at once, the ones already waiting too. Independent of the report objection window. Read live." },
  { key: "customTierOverrides", envName: "CUSTOM_TIER_OVERRIDES", configField: "customTierOverrides", kind: "string", subsystem: "Core", label: "Custom orders: tiers that include a custom", default: "[]", editability: EDITABLE, runtimeApply: "live", comparable: true, format: "custom-tier-overrides", note: "JSON list [{\"pageLabel\", \"tierRef\", \"includesCustom\": true|false}]: corrects the wording match of the tiers that include a custom, per tier. A tier not named keeps the match. []: none. Read live." },
  { key: "serviceEgressProxyUrl", envName: "SERVICE_EGRESS_PROXY_URL", configField: "serviceEgressProxyUrl", kind: "complex", subsystem: "Security", label: "Service egress proxy URL", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "SOCKS5 route shared by ElevenLabs and Telegram; all three service-egress values are boot-only and must be configured together." },
  { key: "serviceEgressProxyUsername", envName: "SERVICE_EGRESS_PROXY_USERNAME", configField: "serviceEgressProxyUsername", kind: "secret", subsystem: "Security", label: "Service egress proxy username", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false },
  { key: "serviceEgressProxyPassword", envName: "SERVICE_EGRESS_PROXY_PASSWORD", configField: "serviceEgressProxyPassword", kind: "secret", subsystem: "Security", label: "Service egress proxy password", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false },
  { key: "telegramEnabled", envName: "TELEGRAM_ENABLED", configField: "telegramEnabled", kind: "derived", subsystem: "Telegram", label: "Telegram enabled", default: "false", editability: NEVER, runtimeApply: "none", comparable: true, note: "Derived: bot token AND chat id both set." },

  // ── OFAPI ─────────────────────────────────────────────────────────────────
  // The host literal is intentionally NOT duplicated here — it stays pinned to the
  // OFAPI client and config.ts (D1 spend-tap guard). The effective value still shows
  // via the running snapshot at runtime.
  { key: "ofapiBaseUrl", envName: "OFAPI_BASE_URL", configField: "ofapiBaseUrl", kind: "url", subsystem: "OFAPI", label: "OFAPI base URL", default: "(OFAPI default base URL)", editability: NEVER, runtimeApply: "none", comparable: true, note: "Spend-tap host; pinned in code." },
  { key: "ofapiWebhookManagementScope", envName: "OFAPI_WEBHOOK_MANAGEMENT_SCOPE", configField: "ofapiWebhookManagementScope", kind: "string", enumValues: ["unknown", "team"], subsystem: "OFAPI", label: "Configured webhook visibility", default: "unknown", editability: NEVER, runtimeApply: "none", comparable: false, note: "Owner-confirmed team-wide management access; required before treating a missing resource as absent." },
  { key: "ofapiExpectedTeamSlug", envName: "OFAPI_EXPECTED_TEAM_SLUG", configField: "ofapiExpectedTeamSlug", kind: "string", subsystem: "OFAPI", label: "Expected OFAPI team slug", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "Independently confirmed team; stateful actions require credential preflight." },
  { key: "ofapiApiKey", envName: "OFAPI_API_KEY", configField: "ofapiApiKey", kind: "secret", subsystem: "OFAPI", label: "OFAPI API key", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "Single metered spend tap." },
  // ── Ledger ────────────────────────────────────────────────────────────────
  { key: "ledgerUrl", envName: "LEDGER_URL", configField: "ledgerUrl", kind: "url", subsystem: "Core", label: "Agency ledger URL", default: "https://ledger.gosling-agency.ru", editability: NEVER, runtimeApply: "none", comparable: true, note: "Workboard «Выплаты» read the chatters' pay from its GET /v1/payouts." },
  { key: "ledgerPayoutsKey", envName: "LEDGER_PAYOUTS_KEY", configField: "ledgerPayoutsKey", kind: "secret", subsystem: "Core", label: "Agency ledger payouts key", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "A ledger key with the payouts scope (that route only). Unset: Выплаты show the shift reports only." },
  // One sign-in across the names (ecosystem plan §3.2, services/signin-handoff.ts).
  { key: "webConsoleOrigin", envName: "WEB_CONSOLE_ORIGIN", configField: "webConsoleOrigin", kind: "url", subsystem: "Security", label: "Console name", default: "https://hub.gosling-agency.ru", editability: NEVER, runtimeApply: "none", comparable: true, note: "The owner's place. A cookie-authenticated change is taken only from this name or the team's." },
  { key: "webTeamOrigin", envName: "WEB_TEAM_ORIGIN", configField: "webTeamOrigin", kind: "url", subsystem: "Security", label: "Team's name", default: "https://workboard.gosling-agency.ru", editability: NEVER, runtimeApply: "none", comparable: true, note: "Workboard for the team; a sign-in on either name is planted on the other. Its former name (chatgoose., the chatters' site) stays one of Hub's names." },
  { key: "webSigninClients", envName: "WEB_SIGNIN_CLIENTS", configField: "webSigninClients", kind: "complex", subsystem: "Security", label: "Sign-in clients", default: "contentops=…, taskindex=…, monitor=… (/auth/hub/callback on each name)", editability: NEVER, runtimeApply: "none", comparable: false, note: "Other services' servers that redeem a code with their own agent key (signin:<name>); the session token never reaches them." },
  { key: "ofapiEventWorkerReplicas", envName: "OFAPI_EVENT_WORKER_REPLICAS", configField: "ofapiEventWorkerReplicas", kind: "number", subsystem: "OFAPI", label: "OFAPI event worker replicas", default: "1", editability: NEVER, runtimeApply: "none", comparable: true, min: 1, note: "Startup guard for settle-order fanout: values other than 1 are unsupported until the event fanout design is redesigned for HA." },
  { key: "ofapiRestDelayMs", envName: "OFAPI_REST_DELAY_MS", configField: "ofapiRestDelayMs", kind: "number", subsystem: "OFAPI", label: "OFAPI REST delay (ms)", default: "500", editability: EDITABLE, runtimeApply: "none", comparable: true, min: 0, costWarning: "Lowering risks 429s / vendor throttling.", note: "Captured by the OFAPI client at boot — applies after restart." },
  { key: "ofapiMirrorGlobalDailyCreditBudget", envName: "OFAPI_MIRROR_GLOBAL_DAILY_CREDIT_BUDGET", configField: "ofapiMirrorGlobalDailyCreditBudget", kind: "number", subsystem: "OFAPI", label: "OFAPI daily credit budget (all spend)", default: String(OFAPI_MIRROR_BUDGET_DEFAULTS.globalDailyCreditBudget), editability: EDITABLE, runtimeApply: "none", comparable: true, min: 1, costWarning: "The one daily stop-loss for every OFAPI credit spend (sync lanes, backfills, mirror reads); the credit floor is the other." },
  { key: "ofapiMirrorPrincipalDailyCallCap", envName: "OFAPI_MIRROR_PRINCIPAL_DAILY_CALL_CAP", configField: "ofapiMirrorPrincipalDailyCallCap", kind: "number", subsystem: "OFAPI", label: "OF mirror user daily read cap", default: String(OFAPI_MIRROR_BUDGET_DEFAULTS.principalDailyCallCap), editability: EDITABLE, runtimeApply: "none", comparable: true, min: 1, costWarning: "Raises the daily number of governed OFAPI reads allowed per user." },
  { key: "ofapiMirrorPrincipalDailyCreditCap", envName: "OFAPI_MIRROR_PRINCIPAL_DAILY_CREDIT_CAP", configField: "ofapiMirrorPrincipalDailyCreditCap", kind: "number", subsystem: "OFAPI", label: "OF mirror user daily credit cap", default: String(OFAPI_MIRROR_BUDGET_DEFAULTS.principalDailyCreditCap), editability: EDITABLE, runtimeApply: "none", comparable: true, min: 1, costWarning: "Raises the daily real-money OFAPI credit allowance per user." },
  { key: "ofapiCreditFloor", envName: "OFAPI_CREDIT_FLOOR", configField: "ofapiCreditFloor", kind: "number", subsystem: "OFAPI", label: "OFAPI credit floor", default: "500", editability: EDITABLE, runtimeApply: "none", comparable: true, min: 0, costWarning: "Lowering removes the safety floor that parks spend when credits run low." },
  { key: "ofapiDmReconcileIntervalMinutes", envName: "OFAPI_DM_RECONCILE_INTERVAL_MINUTES", configField: "ofapiDmReconcileIntervalMinutes", kind: "number", subsystem: "OFAPI", label: "OFAPI DM reconcile interval (min)", default: "360", editability: EDITABLE, runtimeApply: "live", comparable: true, min: 1, costWarning: "Shortening runs credit-spending reconciles more often." },
  { key: "ofapiCreditAlertThreshold", envName: "OFAPI_CREDIT_ALERT_THRESHOLD", configField: "ofapiCreditAlertThreshold", kind: "number", subsystem: "OFAPI", label: "OFAPI low-credit alert threshold", default: "1000", editability: EDITABLE, runtimeApply: "live", comparable: true, min: 0, costWarning: "Lowering silences the early low-credit warning." },
  { key: "ofapiWebhookSilenceThresholdMinutes", envName: "OFAPI_WEBHOOK_SILENCE_THRESHOLD_MINUTES", configField: "ofapiWebhookSilenceThresholdMinutes", kind: "number", subsystem: "OFAPI", label: "OFAPI webhook silence threshold (min)", default: "720", editability: EDITABLE, runtimeApply: "live", comparable: true, min: 1 },
  { key: "ofapiBurnAlertCreditsPerHour", envName: "OFAPI_BURN_ALERT_CREDITS_PER_HOUR", configField: "ofapiBurnAlertCreditsPerHour", kind: "number", subsystem: "OFAPI", label: "OFAPI burn alert (credits/hr)", default: "300", editability: EDITABLE, runtimeApply: "live", comparable: true, min: 0, costWarning: "Raising silences the runaway-spend alarm." },
  { key: "ofapiCreditMicroUsdPrice", envName: "OFAPI_CREDIT_MICRO_USD_PRICE", configField: "ofapiCreditMicroUsdPrice", kind: "number", subsystem: "OFAPI", label: "OFAPI credit price (micro-USD)", default: "0", editability: EDITABLE, runtimeApply: "none", comparable: true, min: 0, note: "Display-only flat price per OFAPI credit for the credits dashboard's USD estimates. Micro-USD integer: 1,000,000 = $1.00, so 10,000 = $0.01/credit. 0 hides all USD estimates. Does not gate spend." },
  { key: "ofapiReversalPages", envName: "OFAPI_REVERSAL_PAGES", configField: "ofapiReversalPages", kind: "string", subsystem: "OFAPI", label: "OFAPI chargebacks: pages written", default: "", editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "On a listed page the twice-daily chargebacks reconcile spends OFAPI credits (about 2 a day per page).", note: "Comma-separated exact OnlyFans page labels (mia-of). On these pages the chargebacks reconcile (03:10 and 15:10 UTC) writes a chargeback beside the page's own transactions writer (ofapi or chatspace): only the negative row of a sale it matches for sure, through the one reversal writer; every event lands in payment_reversals and the owner is told in Telegram. FAILS CLOSED: empty = no page (turn it on after `reversals backfill`). Read live at every run." },
  { key: "ofapiAudienceSweepIntervalMinutes", envName: "OFAPI_AUDIENCE_SWEEP_INTERVAL_MINUTES", configField: "ofapiAudienceSweepIntervalMinutes", kind: "number", subsystem: "OFAPI", label: "OFAPI audience sweep interval (min)", default: "1440", editability: EDITABLE, runtimeApply: "none", comparable: true, min: 1, costWarning: "Shortening multiplies daily credit burn." },
  { key: "ofapiFanIdentitiesFinishedLinkIntervalHours", envName: "OFAPI_FAN_IDENTITIES_FINISHED_LINK_INTERVAL_HOURS", configField: "ofapiFanIdentitiesFinishedLinkIntervalHours", kind: "number", subsystem: "OFAPI", label: "OFAPI fan sweep: finished trial link re-read interval (h)", default: "0", editability: EDITABLE, runtimeApply: "live", comparable: true, min: 0, max: 720, costWarning: "0 = every sweep, as before (about 785 credits a day). A finished trial link — about 80 % of the sweep — is then re-read at most once in this many hours: 24 → about 330 credits a day, 168 → about 200. Its fans' subscriptions are seen that much later, so Hub's money per link closes and reopens their periods with that delay." },
  { key: "ofapiExportArtifactDir", envName: "OFAPI_EXPORT_ARTIFACT_DIR", configField: "ofapiExportArtifactDir", kind: "string", subsystem: "OFAPI", label: "OF export artifact directory", default: "/var/lib/agency-hub/ofapi-export-artifacts", editability: NEVER, runtimeApply: "none", comparable: true, note: "Read-only container path for owner-captured OFAPI export artifacts; changing it requires a matching bind mount and restart." },
  { key: "diskUsageAlertPercent", envName: "DISK_USAGE_ALERT_PERCENT", configField: "diskUsageAlertPercent", kind: "number", subsystem: "Core", label: "Disk usage alert threshold (%)", default: "80", editability: NEVER, runtimeApply: "none", comparable: true, min: 1, max: 100, note: "Retention stand-down containment: the worker's hourly check pages the owner when server disk usage crosses this percentage (fact tables now grow forever)." },
  { key: "accountLinksEnabled", envName: "ACCOUNT_LINKS_ENABLED", configField: "accountLinksEnabled", kind: "boolean", subsystem: "Security", label: "Account links (invite / password reset)", default: "true", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "Kill switch for the PUBLIC link routes: false makes /auth/links/inspect and /auth/links/redeem answer 404 while owners can still create links. Live — read per request, no restart." },
  { key: "chatMuseAiGatewayEnabled", envName: "CHATMUSE_AI_GATEWAY_ENABLED", configField: "chatMuseAiGatewayEnabled", kind: "boolean", subsystem: "ChatMuse", label: "ChatMuse AI gateway", default: "false", editability: EDITABLE, runtimeApply: "boot", comparable: true, costWarning: "Routes chatter AI generations through core provider keys and spend ledger.", note: "Default-off C6c/R4 gateway route. Local desktop provider keys remain the rollback path until production validation passes." },
  { key: "chatMuseAiGatewayDailyMicroUsdLimit", envName: "CHATMUSE_AI_GATEWAY_DAILY_MICRO_USD_LIMIT", configField: "chatMuseAiGatewayDailyMicroUsdLimit", kind: "number", subsystem: "ChatMuse", label: "AI gateway daily cost cap (micro-USD)", default: "10000000", editability: EDITABLE, runtimeApply: "none", comparable: true, min: 0, costWarning: "Raising increases the daily Anthropic/OpenRouter spend ceiling per chatter/page once provider execution is enabled.", note: "10,000,000 micro-USD is $10.00. 0 blocks all provider attempts." },
  { key: "chatMuseAiGatewayRequestMicroUsdLimit", envName: "CHATMUSE_AI_GATEWAY_REQUEST_MICRO_USD_LIMIT", configField: "chatMuseAiGatewayRequestMicroUsdLimit", kind: "number", subsystem: "ChatMuse", label: "AI gateway per-request cost cap (micro-USD)", default: "5000000", editability: EDITABLE, runtimeApply: "none", comparable: true, min: 0, costWarning: "Raising allows a single provider call to reserve a larger worst-case Anthropic token budget.", note: "Per-request preflight guard; 5,000,000 micro-USD is $5.00. 0 blocks all provider attempts." },
  { key: "anthropicApiKey", envName: "ANTHROPIC_API_KEY", configField: "anthropicApiKey", kind: "secret", subsystem: "ChatMuse", label: "Anthropic API key", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "Key-gates the default-off ChatMuse AI gateway Anthropic provider." },
  { key: "anthropicApiKeys", envName: "ANTHROPIC_API_KEYS", configField: "anthropicApiKeys", kind: "secret", subsystem: "ChatMuse", label: "Anthropic accounts (label=key list)", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "label=key pairs in spending order. Set, it replaces ANTHROPIC_API_KEY: Hub spends the first account with credit and moves to the next when Anthropic refuses for credit or an invalid key; the order and on/off are the owner's on the usage screen." },
  { key: "anthropicAdminKeys", envName: "ANTHROPIC_ADMIN_KEYS", configField: "anthropicAdminKeys", kind: "secret", subsystem: "ChatMuse", label: "Anthropic admin keys (label=key list)", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "label=key pairs under the labels of ANTHROPIC_API_KEYS: the Admin API key of the organization each account's key lives in (labels of one organization share it). Hub reads that organization's usage and cost reports hourly (last 8 UTC days) and compares them with its own ledger on the usage screen. Unset: no reconciliation." },
  { key: "aiBalanceWarnDays", envName: "AI_BALANCE_WARN_DAYS", configField: "aiBalanceWarnDays", kind: "number", subsystem: "ChatMuse", label: "AI balance (Anthropic, OpenRouter): warn days", default: "2", min: 0, max: 30, editability: EDITABLE, runtimeApply: "live", comparable: true, note: "Hub pages the owner once when the AI money runs out in fewer days than this at the pace of the current paid run (its spend over 6 hours to 3 days): the money on all Anthropic accounts (with the monthly credits still to come; the usage screen's accounts block turns red too) and OpenRouter's credits, each on its own. The alert clears once the money lasts 1.25 times as long. 0: never. Read on each screen load and by the half-hourly balance check." },
  { key: "aiAccountCredits", envName: "AI_ACCOUNT_CREDITS", configField: "aiAccountCredits", kind: "string", subsystem: "ChatMuse", label: "Anthropic accounts: monthly credit and renewal day (JSON)", default: "{}", editability: EDITABLE, runtimeApply: "live", comparable: true, format: "ai-account-credits", note: "JSON object account label -> {day, usd}: the subscription renews on that day of the month (Moscow) and adds usd of API credit, e.g. {\"main\": {\"day\": 3, \"usd\": 200}}. Hub adds the credit to the account's balance by itself (when the account starts answering again within 3 days of the renewal, else on the third day) and counts the credits still to come in the forecast. An account not named gets none. Read by the half-hourly balance check and on each screen load." },
  { key: "openrouterApiKey", envName: "OPENROUTER_API_KEY", configField: "openrouterApiKey", kind: "secret", subsystem: "ChatMuse", label: "OpenRouter API key", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "Key-gates the OpenRouter provider in ai-gateway.ts (models with the openrouter:* prefix). Unset: openrouter:* models return 503." },
  { key: "vertexProjectId", envName: "HUB_VERTEX_PROJECT_ID", configField: "vertexProjectId", kind: "string", subsystem: "ChatMuse", label: "Google Cloud project ID", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: true, note: "Project for direct Gemini platform calls to the global endpoint." },
  { key: "vertexApiKey", envName: "HUB_VERTEX_API_KEY", configField: "vertexApiKey", kind: "secret", subsystem: "ChatMuse", label: "Google Gemini API key", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "Enables direct Google Gemini generation for google:* models. Only used on the server." },
  { key: "aistarApiKey", envName: "AISTAR_API_KEY", configField: "aistarApiKey", kind: "secret", subsystem: "ChatMuse", label: "AI STAR API key", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "Key-gates the AI STAR (ai.starimg.ru) provider in ai-gateway.ts (models with the aistar:* prefix). Unset: aistar:* models return 503." },
  { key: "aistarBaseUrl", envName: "AISTAR_BASE_URL", configField: "aistarBaseUrl", kind: "url", subsystem: "ChatMuse", label: "AI STAR base URL", default: "https://ai.starimg.ru/v1", editability: NEVER, runtimeApply: "none", comparable: true, note: "Base URL for the AI STAR OpenAI-compatible API (/chat/completions is appended). Boot-only env var; HTTPS required in production." },
  { key: "chatMuseAiGatewayFeatureDailyMicroUsdLimits", envName: "CHATMUSE_AI_GATEWAY_FEATURE_DAILY_MICRO_USD_LIMITS", configField: "chatMuseAiGatewayFeatureDailyMicroUsdLimits", kind: "string", subsystem: "ChatMuse", label: "AI gateway per-feature daily cost caps (JSON)", default: "{}", editability: EDITABLE, runtimeApply: "none", comparable: true, costWarning: "Raising a feature ceiling allows more daily provider spend for that feature across all principals.", note: "JSON object feature->micro-USD, e.g. {\"fan-summary\": 1000000}. Absent feature = no per-feature ceiling; global caps still apply." },
  { key: "chatMuseAiFanProfileContextFeatures", envName: "CHATMUSE_AI_FAN_PROFILE_CONTEXT_FEATURES", configField: "chatMuseAiFanProfileContextFeatures", kind: "string", subsystem: "ChatMuse", label: "AI fan-dossier context features", default: "none", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "Which AI features inject the stored fan dossier (fan_profiles) into their prompt. Default \"none\" — a deploy never activates this by itself; ramp with a deliberate flip: \"fast-reply\" → \"fast-reply,ping\" (both read the lite dossier) → \"all\" (= trust the per-feature usesFanProfile policy). Read per generation (live); the lookup is fail-open — a miss or error never blocks generation." },
  { key: "chatMuseAiPromptDebugEchoEnabled", envName: "CHATMUSE_AI_PROMPT_DEBUG_ECHO_ENABLED", configField: "chatMuseAiPromptDebugEchoEnabled", kind: "boolean", subsystem: "ChatMuse", label: "AI prompt debug echo", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "Fleet-wide kill-switch: when ON, any chatter whose client advertises debug-input-v1 (i.e. is in debug mode) receives the EXACT assembled feature prompt — safety preamble, persona, templates, fan dossier — for a generation on a page they are authorized to access. This is a permanent DECLASSIFICATION of agency prompt IP from chatters, plus a large per-generation SSE frame + info log; leave it off unless deliberately debugging. Default off (deploy inert); enable via this audited switch. Read per generation (live)." },

  // ── Voice notes (ElevenLabs TTS) ──────────────────────────────────────────
  // Ships inert behind kill switches. The API key copies the ANTHROPIC_API_KEY
  // secret descriptor; the switches/budgets copy the #136 fan-profile pattern
  // (EDITABLE + live). NOTE: voiceNotesPageAllowlist FAILS CLOSED — empty = NO
  // pages enabled.
  // AI media describer (docs/runbooks/ai-media-describe.md): background image descriptions for chat prompts. Ships inert; all live.
  { key: "anthropicMediaApiKey", envName: "ANTHROPIC_MEDIA_API_KEY", configField: "anthropicMediaApiKey", kind: "secret", subsystem: "ChatMuse", label: "Anthropic media describer key", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "Optional separate key/workspace for the AI media describer (spend accounting, provider-side limit). Unset = the main Anthropic key; no automatic switch after a block or limit." },
  { key: "aiNotesTrimEnabled", envName: "AI_NOTES_TRIM_ENABLED", configField: "aiNotesTrimEnabled", kind: "boolean", subsystem: "ChatMuse", label: "Notes fill: cut the water", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "Each questionnaire fill makes one more call to its model (Opus 5.5 at low effort): about $0.02-0.04 and a few seconds.", note: "fan-notes-fill merge mode only (owner 2026-10-17). When the fill finishes, Hub asks the same model, through the page's proxy, which pieces of the new values are water (a retold episode, a plain feeling, a side detail) and deletes them itself: the pass never sees the chat and can only cut. A failed pass, or one slower than 20 s, leaves the fill as the model wrote it. Recorded as params.completionTrim on the generation. Read live per generation." },
  { key: "tgReaderApiId", envName: "TG_READER_API_ID", configField: "tgReaderApiId", kind: "number", subsystem: "Telegram", label: "Fan marks: blocklist reader app id", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "The Telegram app id (my.telegram.org) of the FANSLY BLOCKLIST reader's own account. Worker restart picks up a change." },
  { key: "tgReaderApiHash", envName: "TG_READER_API_HASH", configField: "tgReaderApiHash", kind: "secret", subsystem: "Telegram", label: "Fan marks: blocklist reader app hash", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "The Telegram app hash of the FANSLY BLOCKLIST reader's account." },
  { key: "tgReaderSession", envName: "TG_READER_SESSION", configField: "tgReaderSession", kind: "secret", subsystem: "Telegram", label: "Fan marks: blocklist reader session", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "The reader account's GramJS StringSession (scripts/tg-reader-login.mjs prints it). Unset: the reader is off and says so once in the worker log. It only reads the group: never sends, joins, reacts or marks anything read." },
  { key: "tgReaderDirect", envName: "TG_READER_DIRECT", configField: "tgReaderDirect", kind: "boolean", subsystem: "Telegram", label: "Fan marks: blocklist reader connects directly", default: "false", editability: NEVER, runtimeApply: "none", comparable: false, note: "Off: the reader rides the service SOCKS5 proxy (SERVICE_EGRESS_PROXY_*) when it is configured. On: it connects to Telegram from the server's own address." },
  { key: "chatspaceBrowserScreenPassword", envName: "CHATSPACE_BROWSER_SCREEN_PASSWORD", configField: "chatspaceBrowserScreenPassword", kind: "secret", subsystem: "Core", label: "ChatSpace tab: screen password", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "The KasmVNC password of the always-on ChatSpace tab (apps/chatspace-browser), the same as its container's: scripts/deploy-chatspace-browser.sh host writes both. The API puts it into the owner's screen of the tab (/api/v1/chatspace-browser/screen); unset, that screen answers 409. API restart picks up a change." },
  { key: "chatspaceServerUsername", envName: "CHATSPACE_SERVER_USERNAME", configField: "chatspaceServerUsername", kind: "string", subsystem: "Core", label: "ChatSpace tab: its hub user", default: "chatspace-server", editability: NEVER, runtimeApply: "none", comparable: true, note: "The hub user the always-on ChatSpace tab (apps/chatspace-browser) signs in as. Only its tab reports are kept; the API's ops watchdog pages the owner when they stop, the tab is signed out, an account of its pages is not covered by ChatSpace's socket, or it sits in a fan's chat. Its OnlyFans feed records are the server-sourced ones. API restart picks up a change." },
  { key: "fanslyBlocklistInvite", envName: "FANSLY_BLOCKLIST_INVITE", configField: "fanslyBlocklistInvite", kind: "string", subsystem: "Telegram", label: "Fan marks: FANSLY BLOCKLIST invite", default: "UBpb0x7HoY8xN2Fi", editability: NEVER, runtimeApply: "none", comparable: true, note: "The invite hash of the Telegram group the reader reads (its account must already be a member)." },
  { key: "chatHistoryTopUpEnabled", envName: "CHAT_HISTORY_TOP_UP_ENABLED", configField: "chatHistoryTopUpEnabled", kind: "boolean", subsystem: "Core", label: "Chat Memory: history top-up", default: "true", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "Every 15 minutes Hub files, for each live Fansly page, one history request for the chats where the fan wrote in the last 26 hours and whose history is not proven full (owner 2026-10-24: the full history of active chats; every 15 minutes instead of daily since 2026-11-08). A chat is filed at most once per 26 hours and never while its history walk is open. The reads go through the engine in the page's own pace and its requests class. Off stops new requests; filed ones keep going (cancel them with `sync history cancel`). Read live per run." },
  { key: "fanFactsEnabled", envName: "FAN_FACTS_ENABLED", configField: "fanFactsEnabled", kind: "boolean", subsystem: "ChatMuse", label: "Chat Memory: facts from the chat", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "On, Hub runs one AI call per quiet conversation of the listed pages (fanFactsPages), within fanFactsDailyMicroUsdLimit.", note: "The facts lane (docs/plans/2026-10-24-chat-memory/week-2.md §3): once a conversation is quiet for 15 minutes and the fan wrote since the last run, one call reads the new messages and the current facts and records what the fan told, what was promised and what was agreed, each pointing to its message. Never retried. Read live every minute." },
  { key: "fanFactsPages", envName: "FAN_FACTS_PAGES", configField: "fanFactsPages", kind: "string", subsystem: "ChatMuse", label: "Chat Memory: facts pages", default: "", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "Comma-separated exact page labels the facts lane reads (ari-1,lora-1). FAILS CLOSED: empty or unknown labels read nothing. Read live every minute." },
  { key: "crossSpendersLists", envName: "CROSS_SPENDERS_LISTS", configField: "crossSpendersLists", kind: "string", subsystem: "Fansly", label: "Cross-page spenders: hub-kept Fansly lists", default: "{}", editability: EDITABLE, runtimeApply: "live", comparable: true, format: "cross-spenders-lists", note: "JSON keyed by page label: the Fansly pages on which Hub keeps a user list of the fans of the page's audience who paid the model's other pages and never paid the page (the set of `hub cross-spenders`), for «Excluded lists» of a mass message. Each page takes an object of knobs, {} for the defaults: sources (\"model\", \"all\" or labels), minSourceSpendMills (1), maxTargetSpendMills (0; null: any), audience (any), label (Спендеры других страниц · хаб). The list is Hub's: about every 6 h it adds the missing fans and removes the rest, a fan added by hand included; a run that would remove more than half the list (and more than 3 fans), or whose set came back empty, withholds its removals. Writes ride the page's Hub writes (publishing on). Read live every 10 minutes; a change starts a new sync. {}: no page." },
  { key: "fanFactsModel", envName: "FAN_FACTS_MODEL", configField: "fanFactsModel", kind: "string", subsystem: "ChatMuse", label: "Chat Memory: facts model", default: "anthropic:claude-sonnet-5-5", editability: EDITABLE, runtimeApply: "live", comparable: true, enumValues: ["anthropic:claude-sonnet-5", "anthropic:claude-sonnet-5-5", "anthropic:claude-opus-5-5"], note: "Medium effort with adaptive thinking (owner, 2026-10-25); the answer is JSON held to a schema. Read live per run." },
  { key: "fanFactsDailyMicroUsdLimit", envName: "FAN_FACTS_DAILY_MICRO_USD_LIMIT", configField: "fanFactsDailyMicroUsdLimit", kind: "number", subsystem: "ChatMuse", label: "Chat Memory: facts cost per day (micro-USD)", default: "2000000", min: 0, max: 50000000, editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "Raising lets the facts lane spend more per UTC day.", note: "2,000,000 micro-USD is $2.00. The worst-case cost of a run is reserved before its call; a run past the cap waits for the next UTC day. 0 stops the lane." },
  { key: "ofHistoryAutoApproveEnabled", envName: "OF_HISTORY_AUTO_APPROVE_ENABLED", configField: "ofHistoryAutoApproveEnabled", kind: "boolean", subsystem: "OFAPI", label: "OnlyFans history: auto-approve", default: "true", editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "On lets Hub approve agents' OnlyFans history requests itself: up to 50 a day, at most 20 OnlyFansAPI credits each.", note: "Owner 2026-10-25. Every two minutes the hydration cycle approves an agent's OnlyFans history request when its chat has nothing unread and the fan did not write last: the OnlyFansAPI read marks a chat read (#158), and there it changes nothing a chatter would miss. The decision is the policy's (auto_policy v2), never the owner's; a request it may not decide waits for the owner. Off: every request waits for the owner again. Read live per cycle." },
  { key: "systemMacHoursFrom", envName: "SYSTEM_MAC_HOURS_FROM", configField: "systemMacHoursFrom", kind: "number", subsystem: "Core", label: "System state: the Mac is watched from (Moscow hour)", default: "10", min: 0, max: 23, editability: EDITABLE, runtimeApply: "live", comparable: true, note: "Package P of the ecosystem plan. The Mac sleeps at night: its reporter's silence of 30 minutes is a matter for the owner only from this Moscow hour to SYSTEM_MAC_HOURS_TO. Outside them the Mac's routines read «не проверено» and nothing opens. Read live every pass." },
  { key: "systemMacHoursTo", envName: "SYSTEM_MAC_HOURS_TO", configField: "systemMacHoursTo", kind: "number", subsystem: "Core", label: "System state: the Mac is watched to (Moscow hour)", default: "3", min: 0, max: 23, editability: EDITABLE, runtimeApply: "live", comparable: true, note: "The end of the Mac's watched hours, not included; less than the start means past midnight (10 to 3: from 10:00 to 03:00). The same as the start: all day." },
  { key: "publishingEnabled", envName: "PUBLISHING_ENABLED", configField: "publishingEnabled", kind: "boolean", subsystem: "Core", label: "Wall posts: publishing", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "On lets Hub put approved posts on the pages where publishing is on: real posts fans see (OnlyFans posts also spend OnlyFansAPI credits).", note: "Global switch of wall posts through Hub (docs/plans/2026-10-23-wall-posts). Off stops creating posts and uploading files on every page at once; withdrawing what Hub already scheduled and reading outcomes keep working. Each page has its own switch on the Publications screen, also off by default. Read live per send." },
  { key: "pageManageEnabled", envName: "PAGE_MANAGE_ENABLED", configField: "pageManageEnabled", kind: "boolean", subsystem: "Core", label: "Page management: changes of a page's face", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "On lets Hub change the face of the pages whose own management switch is on — the name, the bio, tags, automated messages fans receive, tiers' words, walls and pins — each change approved first.", note: "Global switch of page management (docs/plans/2026-12-10-page-management). Off: nothing is written, approved changes wait; reading the page goes on. Each page has its own switch (manage_enabled), also off. Read live right before each write." },
  { key: "pageManageDailyLimit", envName: "PAGE_MANAGE_DAILY_LIMIT", configField: "pageManageDailyLimit", kind: "number", subsystem: "Core", label: "Page management: writes a page takes a day", default: "3", editability: EDITABLE, runtimeApply: "live", comparable: true, min: 0, max: 200, note: "How many management writes one page takes in a rolling 24 hours (pilot 3, norm 24, never over 200; an undo has a reserve of 2 of its own). 0: none. Read live before each write." },
  { key: "publishingOnlyfansEnabled", envName: "PUBLISHING_ONLYFANS_ENABLED", configField: "publishingOnlyfansEnabled", kind: "boolean", subsystem: "OFAPI", label: "Wall posts: OnlyFans", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "On sends approved OnlyFans posts and stories through OnlyFansAPI: real posts fans see, 1 credit each.", note: "OnlyFans half of wall posts, under publishingEnabled and each page's own switch. Off stops new posts and stories at once; reading what was already sent keeps working. Read live every minute." },
  { key: "publishingOnlyfansDailyCredits", envName: "PUBLISHING_ONLYFANS_DAILY_CREDITS", configField: "publishingOnlyfansDailyCredits", kind: "number", subsystem: "OFAPI", label: "Wall posts: OnlyFans credits per day", default: "50", min: 0, max: 10000, editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "Raising lets publications spend more OnlyFansAPI credits per UTC day.", note: "Publications' own ceiling inside the global OnlyFansAPI day budget, so posts never eat the credits chats need. A post or story costs 1 credit, a new file's upload about 3 credits per MB; a post's files go up only when they and the post itself fit what is left of the day. 0 stops OnlyFans publishing." },
  { key: "onlyfansVaultDailyCredits", envName: "ONLYFANS_VAULT_DAILY_CREDITS", configField: "onlyfansVaultDailyCredits", kind: "number", subsystem: "OFAPI", label: "Vault albums: OnlyFans credits per day", default: "0", min: 0, max: 1000000, editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "Raising lets OnlyFans vault album uploads spend more OnlyFansAPI credits per UTC day.", note: "Vault album uploads' own day ceiling, outside the common OnlyFansAPI day budget and the per-user limits, so albums never eat the credits reads need and reads never eat the albums'. An upload costs about 3 credits per MB. The balance floor and onlyfansVaultReserveCredits still apply. 0 pauses album uploads. Read live per request." },
  { key: "onlyfansVaultReserveCredits", envName: "ONLYFANS_VAULT_RESERVE_CREDITS", configField: "onlyfansVaultReserveCredits", kind: "number", subsystem: "OFAPI", label: "Vault albums: balance kept for reads", default: "2000", min: 0, max: 1000000, editability: EDITABLE, runtimeApply: "live", comparable: true, note: "OnlyFansAPI balance a vault album upload never spends into: an upload waits when the balance after it would fall below this (or below ofapiCreditFloor, whichever is higher). 2000 is about three days of reads. Read live per request." },
  { key: "onlyfansVaultLinkMaxMb", envName: "ONLYFANS_VAULT_LINK_MAX_MB", configField: "onlyfansVaultLinkMaxMb", kind: "number", subsystem: "OFAPI", label: "Vault albums: largest file by link (MB)", default: "1000", min: 100, max: 10000, editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "Raising lets larger vault album files go up, each about 3 credits per MB.", note: "A vault album file over 100 MB goes to OnlyFansAPI as a temporary link to Hub, which it downloads itself; a file larger than this stays for a person to add by hand. 1000 is OnlyFansAPI's documented limit; the plan's own is not known. Read live per album." },
  { key: "publishingOnlyfansVaultEnabled", envName: "PUBLISHING_ONLYFANS_VAULT_ENABLED", configField: "publishingOnlyfansVaultEnabled", kind: "boolean", subsystem: "OFAPI", label: "Vault albums: OnlyFans", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "On uploads approved OnlyFans vault albums through OnlyFansAPI at about 3 credits per MB, on the albums' own day ceiling.", note: "OnlyFans half of vault albums, under publishingEnabled and each page's own switch. On, approved albums go up: the album found by its exact title or created, files uploaded one at a time, every file added in one request, the album read back. Off holds every album where it is (an upload already queued does not leave either). Read live every minute and right before each write." },
  { key: "onlyfansCreditCentsPer1000", envName: "ONLYFANS_CREDIT_CENTS_PER_1000", configField: "onlyfansCreditCentsPer1000", kind: "number", subsystem: "OFAPI", label: "OnlyFansAPI: price of 1,000 credits (cents)", default: "149", min: 1, max: 100000, editability: EDITABLE, runtimeApply: "live", comparable: true, note: "What 1,000 OnlyFansAPI credits cost, in US cents: an album's price is shown in dollars by it. Display only; nothing is spent or limited by it." },
  { key: "publicationFilesDir", envName: "PUBLICATION_FILES_DIR", configField: "publicationFilesDir", kind: "string", subsystem: "Core", label: "Wall posts: files directory", default: "publication-files", editability: NEVER, runtimeApply: "none", comparable: true, note: "Where uploaded files of publications wait on the server's disk (never Postgres or observations); deleted 7 days after their posts finish. Production sets an absolute path with a matching host bind mount for api and worker; changing it needs a restart." },
  { key: "publicationFileMaxMb", envName: "PUBLICATION_FILE_MAX_MB", configField: "publicationFileMaxMb", kind: "number", subsystem: "Core", label: "Wall posts: one file's limit (MB)", default: "500", min: 1, max: 5000, editability: EDITABLE, runtimeApply: "live", comparable: true, note: "Decimal MB. A larger upload is refused while it streams. Fansly takes it through the page's paid proxy (a page spends 60-110 MB a day), and OnlyFansAPI's current uploader holds a file in memory up to 100 MB. Read live per upload." },
  { key: "publicationFilesMaxTotalGb", envName: "PUBLICATION_FILES_MAX_TOTAL_GB", configField: "publicationFilesMaxTotalGb", kind: "number", subsystem: "Core", label: "Wall posts: all files' limit (GB)", default: "20", min: 1, max: 200, editability: EDITABLE, runtimeApply: "live", comparable: true, note: "Decimal GB of kept files together (bytes not yet deleted). An upload that would pass it is refused; the bytes of finished posts go after 7 days. Read live per upload." },
  { key: "aiMediaDescribeEnabled", envName: "AI_MEDIA_DESCRIBE_ENABLED", configField: "aiMediaDescribeEnabled", kind: "boolean", subsystem: "ChatMuse", label: "AI media describer", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "Enabling sends chat images (downscaled, in memory) to Anthropic for a short description; each costs about $0.003-0.006.", note: "Master switch. Off stops new describe calls within a minute and hides image notes from prompts; stored descriptions remain. Read live per sweep and per generation." },
  { key: "aiMediaDescribePagePolicies", envName: "AI_MEDIA_DESCRIBE_PAGE_POLICIES", configField: "aiMediaDescribePagePolicies", kind: "string", subsystem: "ChatMuse", label: "AI media describer pages (JSON)", default: "{}", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "JSON keyed by exact page label: {\"since\": ISO, \"until\"?: ISO}. FAILS CLOSED: absent or malformed grants nothing. Only messages newer than since are described (no history); after until nothing new is sent, existing notes still serve." },
  { key: "aiMediaDescribeModel", envName: "AI_MEDIA_DESCRIBE_MODEL", configField: "aiMediaDescribeModel", kind: "string", subsystem: "ChatMuse", label: "AI media describer model", default: "anthropic:claude-sonnet-5", editability: EDITABLE, runtimeApply: "live", comparable: true, enumValues: ["anthropic:claude-sonnet-5", "anthropic:claude-haiku-4-5"], note: "Thinking is always off. A refused image is never retried on another model." },
  { key: "aiMediaDescribeDailyImageLimit", envName: "AI_MEDIA_DESCRIBE_DAILY_IMAGE_LIMIT", configField: "aiMediaDescribeDailyImageLimit", kind: "number", subsystem: "ChatMuse", label: "AI media describer images per day", default: "150", min: 0, max: 5000, editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "Raising allows more images per UTC day to be sent to Anthropic.", note: "Agency-wide, per UTC day, reserved atomically before each send. 0 blocks all sends." },
  { key: "aiMediaDescribeDailyMicroUsdLimit", envName: "AI_MEDIA_DESCRIBE_DAILY_MICRO_USD_LIMIT", configField: "aiMediaDescribeDailyMicroUsdLimit", kind: "number", subsystem: "ChatMuse", label: "AI media describer cost per day (micro-USD)", default: "1000000", min: 0, max: 50000000, editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "Raising increases the daily Anthropic spend ceiling of the describer.", note: "1,000,000 micro-USD is $1.00. Agency-wide per UTC day; worst-case cost is reserved before each send, a possibly-processed timeout keeps its reservation. 0 blocks all sends." },
  { key: "aiMediaDescribeLiveChatOnly", envName: "AI_MEDIA_DESCRIBE_LIVE_CHAT_ONLY", configField: "aiMediaDescribeLiveChatOnly", kind: "boolean", subsystem: "ChatMuse", label: "AI media describer: live chats only", default: "true", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "On: fan media is described on arrival only in conversations with an AI generation in the last 7 days; elsewhere at the first generation that shows it. Off: every fan media on arrival." },
  { key: "aiMediaDescribeModelMedia", envName: "AI_MEDIA_DESCRIBE_MODEL_MEDIA", configField: "aiMediaDescribeModelMedia", kind: "string", subsystem: "ChatMuse", label: "AI media describer: creator media", default: "teasers", editability: EDITABLE, runtimeApply: "live", comparable: true, enumValues: ["teasers", "teasers+free"], note: "Creator media: PPV teasers (what the fan sees before buying) or teasers plus free non-PPV media. Paid PPV bodies are never described." },
  { key: "aiFeatureModels", envName: "AI_FEATURE_MODELS", configField: "aiFeatureModels", kind: "string", subsystem: "ChatMuse", label: "AI model per feature (JSON)", default: "{}", editability: EDITABLE, runtimeApply: "live", comparable: true, format: "ai-feature-models", costWarning: "A larger model costs more per request.", note: "JSON object feature -> model, e.g. {\"coach-chat\": \"aistar:gemini-4-neon\"}. A feature not named keeps the code default (Gemini 4 Neon AI STAR); Fix, Hi and Voice follow fast-reply unless named. Read per generation." },
  { key: "aiModelFallbacks", envName: "AI_MODEL_FALLBACKS", configField: "aiModelFallbacks", kind: "string", subsystem: "ChatMuse", label: "AI fallback models per primary (JSON)", default: JSON.stringify(DEFAULT_MODEL_FALLBACKS), editability: EDITABLE, runtimeApply: "live", comparable: true, format: "ai-model-fallbacks", costWarning: "Fallback models run automatically when the primary fails before output; adding a pricier or cross-vendor model can raise spend.", note: "JSON object primaryModel -> [fallbackModel, ...] (0-4 known models, acyclic). Empty {} disables automatic fallback; an empty array [] disables fallback for one primary. Read live per generation." },
  { key: "aiFeatureEfforts", envName: "AI_FEATURE_EFFORTS", configField: "aiFeatureEfforts", kind: "string", subsystem: "ChatMuse", label: "AI effort per feature (JSON)", default: "{}", editability: EDITABLE, runtimeApply: "live", comparable: true, format: "ai-feature-efforts", costWarning: "Higher effort means more thinking tokens per request.", note: "JSON object feature -> off|low|medium|high|max, e.g. {\"fast-reply\": \"medium\"}. A feature not named keeps the code default (medium); Fix, Hi and Voice follow fast-reply unless named. The short Recap always thinks least. Read per generation." },
  { key: "aiFeatureWindows", envName: "AI_FEATURE_WINDOWS", configField: "aiFeatureWindows", kind: "string", subsystem: "ChatMuse", label: "AI chat window cap per feature (JSON)", default: "{}", editability: EDITABLE, runtimeApply: "live", comparable: true, format: "ai-feature-windows", costWarning: "A larger window reads more of the chat per request, which costs more.", note: "JSON object feature -> most latest messages it reads, whatever window the client asked for, e.g. {\"fast-reply\": 25, \"coach-chat\": 50}. A feature not named reads the client's window. Read per generation." },
  { key: "aiLiteDossierMaxChars", envName: "AI_LITE_DOSSIER_MAX_CHARS", configField: "aiLiteDossierMaxChars", kind: "number", subsystem: "ChatMuse", label: "Reply and Ping: fan dossier size (chars)", default: "5000", min: 500, max: 20000, editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "A longer dossier adds input tokens to every Reply and Ping of a fan who has one.", note: "The most characters of the stored fan dossier a Reply (the outreach Fix included) or a Ping reads: its facts, how he talks and the open loops. Over it, how he talks goes first, the open loops are cut to at most half of it (never dropped), then the facts at a line boundary. Coach and the other features read the full dossier. Read per generation." },
  { key: "aiMediaDescribeLoopEnabled", envName: "AI_MEDIA_DESCRIBE_LOOP_ENABLED", configField: "aiMediaDescribeLoopEnabled", kind: "boolean", subsystem: "ChatMuse", label: "AI media describer: describe within seconds", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "The worker looks for due images every second and describes them at once instead of waiting for the minutely sweep. Same caps, lease and single slot; the minutely sweep stays as the fallback. Re-read every 15 seconds." },
  { key: "aiLiveImagesEnabled", envName: "AI_LIVE_IMAGES_ENABLED", configField: "aiLiveImagesEnabled", kind: "boolean", subsystem: "ChatMuse", label: "AI live images", default: "true", editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "Each attached photo adds about 1,000–1,600 input tokens to a Reply, Fix or Coach generation.", note: "The chat extension sends the fan's newest photos of the open chat (at most 3, JPEG ≤1024 px) with Reply, Fix and Coach, and the model looks at them itself. Off: the bootstrap stops listing live-images-v1 and the hub ignores the photos. Bytes are never stored." },
  { key: "aiDraftMediaEnabled", envName: "AI_DRAFT_MEDIA_ENABLED", configField: "aiDraftMediaEnabled", kind: "boolean", subsystem: "ChatMuse", label: "AI sees draft media", default: "true", editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "Each attached picture adds about 1,000–1,600 input tokens to the generation.", note: "The chat extension sends the media the chatter attached to the message being written (type, length, price where the site shows it, and at most 4 pictures as JPEG ≤1024 px: a photo, or a video's cover) with Reply, Fix, Hi, Ping, Coach and the voice script, so the text fits the media. Off: the bootstrap stops listing draft-media-v1 and the hub ignores the media. Bytes are never stored." },
  { key: "elevenLabsApiKey", envName: "ELEVENLABS_API_KEY", configField: "elevenLabsApiKey", kind: "secret", subsystem: "ChatMuse", label: "ElevenLabs API key", default: "(unset)", editability: NEVER, runtimeApply: "none", comparable: false, note: "Vendor TTS key for voice notes; unset ships the feature implemented-but-unkeyed (worker restart picks up a new key)." },
  { key: "voiceNotesEnabled", envName: "VOICE_NOTES_ENABLED", configField: "voiceNotesEnabled", kind: "boolean", subsystem: "ChatMuse", label: "Voice notes dispatch", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "Enabling spends real ElevenLabs TTS characters per synthesis.", note: "Master dispatch kill-switch for voice-note synthesis; default off (deploy inert). Read live per request." },
  { key: "voiceNotesRetrievalEnabled", envName: "VOICE_NOTES_RETRIEVAL_ENABLED", configField: "voiceNotesRetrievalEnabled", kind: "boolean", subsystem: "ChatMuse", label: "Voice notes retrieval", default: "true", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "Retrieval of already-synthesized voice notes is free; this switch exists to shut it off during an incident. Default on. Read live per request." },
  { key: "voiceNotesPageAllowlist", envName: "VOICE_NOTES_PAGE_ALLOWLIST", configField: "voiceNotesPageAllowlist", kind: "string", subsystem: "ChatMuse", label: "Voice notes page allowlist", default: "", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "CSV of page labels allowed to synthesize voice notes. FAILS CLOSED: empty = NO pages enabled (the OPPOSITE of the Fansly new-stream allowlist, where empty = all). Ramp: add one page, watch, then widen. Read live per request." },
  { key: "voiceNotesDailyCharBudget", envName: "VOICE_NOTES_DAILY_CHAR_BUDGET", configField: "voiceNotesDailyCharBudget", kind: "number", subsystem: "ChatMuse", label: "Voice notes daily char budget (per page)", default: "5000", editability: EDITABLE, runtimeApply: "live", comparable: true, min: 1, costWarning: "Raising the per-page/day character ceiling increases daily ElevenLabs spend." },
  { key: "voiceNotesGlobalDailyCharBudget", envName: "VOICE_NOTES_GLOBAL_DAILY_CHAR_BUDGET", configField: "voiceNotesGlobalDailyCharBudget", kind: "number", subsystem: "ChatMuse", label: "Voice notes global daily char budget", default: "20000", editability: EDITABLE, runtimeApply: "live", comparable: true, min: 1, costWarning: "Raising the fleet-wide per-day character ceiling increases daily ElevenLabs spend." },
  { key: "voiceNotesScriptMaxChars", envName: "VOICE_NOTES_SCRIPT_MAX_CHARS", configField: "voiceNotesScriptMaxChars", kind: "number", subsystem: "ChatMuse", label: "Voice notes script max chars", default: "600", editability: EDITABLE, runtimeApply: "live", comparable: true, min: 1, note: "Per-synthesis script length cap; longer scripts are rejected before any spend." },
  { key: "voiceNotesMaxConcurrentSyntheses", envName: "VOICE_NOTES_MAX_CONCURRENT_SYNTHESES", configField: "voiceNotesMaxConcurrentSyntheses", kind: "number", subsystem: "ChatMuse", label: "Voice notes max concurrent syntheses", default: "2", editability: EDITABLE, runtimeApply: "live", comparable: true, min: 1, note: "In-process synthesis limit for the single API process. Read live at admission; queued rows do not claim a dispatch lease until a slot opens." },

  // ── Agent Read Plane ──────────────────────────────────────────────────────
  // Slice 0a ships the schema, the vocabularies and these switches; no route
  // reads them yet. All live-wired, all inert by default: the deploy changes
  // nothing, and the owner ramps one switch per verification window (#70).
  { key: "agentSearchBackend", envName: "AGENT_SEARCH_BACKEND", configField: "agentSearchBackend", kind: "string", subsystem: "Agent", label: "Agent search backend", default: "fts", editability: EDITABLE, runtimeApply: "live", comparable: true, enumValues: ["off", "fts", "fts_trgm"], note: "off = message search answers 503; fts = Postgres FTS over the GIN expression that already exists on message_archive; fts_trgm additionally needs the pg_trgm extension, which is a MANUAL owner DBA step outside the migration chain — absent at runtime the plane falls back to fts and says so in a caveat. Read per request (live)." },
  { key: "agentExportPolicyValue", envName: "AGENT_EXPORT_POLICY_VALUE", configField: "agentExportPolicyValue", kind: "string", subsystem: "Agent", label: "Export policy value", default: "no_raw_transcript_export_endpoint_yet", editability: EDITABLE, runtimeApply: "live", comparable: true, enumValues: [...agentExportPolicyValues], note: "The value served in exportPolicy. Widening the wire literal to this enum is a CODE deploy (clients validate successful responses against a vendored schema); only the VALUE flip is config, and only after every client has re-vendored the SDK. Flipping ahead of the fleet breaks clients in production." },
  { key: "agentPostDeleteDailyLimitPerKey", envName: "AGENT_POST_DELETE_DAILY_LIMIT_PER_KEY", configField: "agentPostDeleteDailyLimitPerKey", kind: "number", subsystem: "Agent", label: "Agent post deletions per key (24 h; 0 = off)", default: "10", editability: EDITABLE, runtimeApply: "live", comparable: true, min: 0, max: 1000, costWarning: "Raising it lets one agent key delete more published posts — real posts fans lose — before Hub stops it. 0 is the fuse off: no agent deletes anything.", note: "delete:posts (owner 2026-11-11): at most this many deletions of published posts per agent key over a rolling 24 hours. Each slot is reserved before the command is sent and is not given back when the outcome is unknown. 0 turns agents' deletions off: every new one is refused agent_post_delete_off and nothing is sent; there is no unlimited mode. Read live per request." },
  { key: "mediaLookDailyLimitPerPage", envName: "MEDIA_LOOK_DAILY_LIMIT_PER_PAGE", configField: "mediaLookDailyLimitPerPage", kind: "number", subsystem: "Agent", label: "Media looks per page per day", default: "40", min: 0, max: 500, editability: EDITABLE, runtimeApply: "live", comparable: true, costWarning: "Each look is one image request of the page to Fansly, at the page's pace.", note: "Looks of one page that sent a request, per UTC day, checked atomically before each look. A cached look costs nothing. 0 turns looks off." },

  // ── Chat extension (chat-extension docs/hub-pr-plan.md H-2b) ──────────────
  // The owner's switches for the hub's third client. Read per request (live) by
  // the bootstrap and by the server-side check of every client route, so a flip
  // needs no restart and every flip is a config_audit_log row. Every one rests
  // OFF. A JSON or version value that does not parse is rejected on write; one
  // that still reaches a process (a bad env value) serves that switch's resting
  // value, and the rest of the extension keeps working.
  { key: "chatExtensionEnabled", envName: "CHAT_EXTENSION_ENABLED", configField: "chatExtensionEnabled", kind: "boolean", subsystem: "Core", label: "Chat extension master switch", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "Off = every chat-extension feature reads disabled on every page and every client route answers 409 client_feature_disabled; the bootstrap still answers 200. Read per request (live)." },
  { key: "chatExtensionFeatures", envName: "CHAT_EXTENSION_FEATURES", configField: "chatExtensionFeatures", kind: "string", subsystem: "Core", label: "Chat extension features", default: "{}", editability: EDITABLE, runtimeApply: "live", comparable: true, format: "chat-extension-features", note: "JSON {\"*\": {flag: true|false}, \"<page label>\": {…}}: \"*\" is every OnlyFans page, and a page's own value wins over it; a Fansly or Telegram page reads its own row only, never \"*\"; a flag set nowhere is off; unknown flag names are ignored. Invalid JSON is rejected on write." },
  { key: "chatExtensionMinVersion", envName: "CHAT_EXTENSION_MIN_VERSION", configField: "chatExtensionMinVersion", kind: "string", subsystem: "Core", label: "Chat extension minimum version", default: "0.0.0", editability: EDITABLE, runtimeApply: "live", comparable: true, format: "semver", note: "MAJOR.MINOR.PATCH. A client route refuses an extension whose x-client-version (chat-extension/<version>) is lower or unreadable (409 client_feature_disabled, reason client_outdated); the bootstrap announces it." },
  { key: "chatExtensionHostBindings", envName: "CHAT_EXTENSION_HOST_BINDINGS", configField: "chatExtensionHostBindings", kind: "string", subsystem: "Core", label: "Chat extension host bindings", default: "{}", editability: EDITABLE, runtimeApply: "live", comparable: true, format: "chat-extension-host-bindings", note: "JSON {\"onlymonster:<account id>\": \"<page label>\"}: an explicit binding that wins over matching the page's platform account id. The bootstrap drops a binding to a page that is missing, inactive or not granted to the caller." },
  { key: "chatExtensionPreviewSendReceiptProfiles", envName: "CHAT_EXTENSION_PREVIEW_SEND_RECEIPT_PROFILES", configField: "chatExtensionPreviewSendReceiptProfiles", kind: "string", subsystem: "Core", label: "Chat extension preview-send receipt profiles", default: "[]", editability: EDITABLE, runtimeApply: "live", comparable: true, format: "chat-extension-receipt-profiles", note: "JSON array (at most 32) of {id, adapterVersion, modules: {role: fingerprint}}: the verified send paths of sending from the preview (X8). [] admits none, so X8 stays off." },
  // chat-extension H-6, R20 HF-6: how deep the full Recap reads, on OnlyFans
  // and Fansly alike. Rests at 1500, the AI readers' cap for every other caller.
  { key: "aiTranscriptDeepMaxRows", envName: "AI_TRANSCRIPT_DEEP_MAX_ROWS", configField: "aiTranscriptDeepMaxRows", kind: "string", subsystem: "ChatMuse", label: "AI full Recap transcript depth (messages)", default: "1500", editability: EDITABLE, runtimeApply: "live", comparable: true, enumValues: ["1500", "3000", "5000"], costWarning: "A deeper read gives the full Recap's model more of the chat, and its input costs more: about 2x the 1500 input at 3000 and about 3.7x at 5000 on the heaviest chat on production. By the list price of the Recap's model (Opus 5.5) a full Recap of that chat costs about $0.41 at 1500, $0.66 at 3000 and $0.99 at 5000 (a typical chat with over 5000 messages: $0.36, $0.52, $0.73). The notes fill of a deep client reads at least 3000 messages either way (Sonnet 5.5: about $0.25 at 3000, $0.40 at 5000 on that chat)", note: "chat-extension H-6, R20 HF-6. One setting for OnlyFans and Fansly. 1500 = the full Recap reads what every AI feature reads. 3000 or 5000 = a full Recap (fan-summary, not the short mode) reads up to that many messages when the client advertises context-v1, lets the hub load the transcript (no clientContext) and asks for them; the bootstrap announces the value as limits.deepMax. The notes fill (fan-notes-fill) of such a client reads the same value, never fewer than 3000. Short Recap, Review, Coach and every reply feature stay at 1500, as do clients without context-v1; a request that brings its own transcript (clientContext, the released Fansly extension) is not read by the hub at all. Read per generation (live)." },
  // H-11b: the health intake's own switch, read per capture batch that carries
  // a client_health report and per bootstrap. It counts only while the master
  // switch is on.
  { key: "chatExtensionHealthIngestEnabled", envName: "CHAT_EXTENSION_HEALTH_INGEST_ENABLED", configField: "chatExtensionHealthIngestEnabled", kind: "boolean", subsystem: "Core", label: "Chat extension health reports", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "On (with the master switch on) = the bootstrap lists client-health-perf-v1 and the hub folds each client_health report into hourly rollups that hold no user; the report itself is never stored. Off = the extension keeps its reports to itself, and one that still arrives is accepted and dropped. Rollups already written stay." },
  // ── Connection diagnostics (services/client-connectivity.ts) ─────────────
  // Read per request (live), each off and failing closed: a stored row that no
  // longer validates reads off even while the environment says on.
  { key: "connectionDoctorEnabled", envName: "CONNECTION_DOCTOR_ENABLED", configField: "connectionDoctorEnabled", kind: "boolean", subsystem: "Core", label: "ChatGoose Doctor", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "On = /api/v1/diag/session and /api/v1/diag/reports take a diagnostics ticket (cli diag:issue) and keep the report 30 days. Off = both answer 503; the program still checks the network and shows its result locally. Read per request (live)." },
  { key: "connectionDoctorVpnProbeEnabled", envName: "CONNECTION_DOCTOR_VPN_PROBE_ENABLED", configField: "connectionDoctorVpnProbeEnabled", kind: "boolean", subsystem: "Core", label: "ChatGoose Doctor: live VPN probe", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "On (with ChatGoose Doctor on) = a ticket that names VPN nodes offers their live probe. Off = the ticket's nodes are not offered. Read per request (live)." },
  { key: "chatExtensionConnectivityEnabled", envName: "CHAT_EXTENSION_CONNECTIVITY_ENABLED", configField: "chatExtensionConnectivityEnabled", kind: "boolean", subsystem: "Core", label: "Chat extension connection reports", default: "false", editability: EDITABLE, runtimeApply: "live", comparable: true, note: "On (with the chat extension's master switch on) = the extension may send a person's named connection report after an outage, with that person's consent. Off = it sends none. Read per request (live)." },
] as const;

const DESCRIPTOR_BY_KEY = new Map(CONFIG_DESCRIPTORS.map((d) => [d.key, d]));

export function getDescriptor(key: string): ConfigDescriptor | undefined {
  return DESCRIPTOR_BY_KEY.get(key);
}

/** Keys that left the registry while production still holds a stored override
 *  of each in `config_settings`. Nothing reads such a row; boot passes over it
 *  without reporting it as a rejected override. */
export const RETIRED_CONFIG_KEYS: ReadonlySet<string> = new Set([
  // The agent read plane's mode switches: the plane is always on.
  "agentReadPlaneMode",
  "agentHydrationMode",
  // The capture CAS storage modes: serve/*/* is the only behavior.
  "captureCasDualWritePages",
  "captureCasPointerOnlyPages",
  "captureCasReadMode",
  "aiTranscriptFreshUnionMode",
  "aiLiveTextContextMode",
  "fanslyLiveOverlayReadPages",
  // The OFAPI line switches and the OnlyFans legacy lanes' switches: every
  // line runs, the stored rows of the old flips are history.
  "ofapiDmProjectionEnabled",
  "ofapiDmSyncEnabled",
  "ofapiDmColdArchiveEnabled",
  "ofapiAccountHealthEnabled",
  "ofapiBindingReconcileEnabled",
  "ofapiWebhookAutoRedeliveryEnabled",
  "ofapiCreditLedgerEnabled",
  "ofapiBalancePingEnabled",
  "ofapiAudienceSyncEnabled",
  "ofapiChargebacksReconcileEnabled",
  "ofapiLinkStatsReconcileEnabled",
  "ofapiFanIdentitiesSyncEnabled",
  "ofapiPresenceProjectionEnabled",
  "ofapiSpendProjectionShadowEnabled",
  "ofapiSpendTransactionIngestEnabled",
  "ofapiDesktopReadGatewayEnabled",
  "ofapiMirrorInteractiveCaptureEnabled",
  "ofapiMirrorBackgroundCaptureEnabled",
  "ofapiMessageHistoryShadowEnabled",
  "ofapiMessageHistoryDbFallbackEnabled",
  "ofapiDesktopCommandOutboxEnabled",
  "ofapiDesktopCommandExecutionEnabled",
  "ofapiDmCorrectionsReconcileEnabled",
  "ofapiDmReadthroughReconcileEnabled",
  "onlyFansTopSpendersEnabled",
  "onlyFansDmPollingEnabled",
  // A closed shift's numbers are read from `shift_numbers`; the shift book is gone.
  "teamNumbersFromTable",
  "teamShiftsFromTable",
  // «Кастомы оплачены, не отданы» counts the custom orders everywhere: the old table fan_customs is read by nothing.
  "customOrdersReadEnabled",
  // The custom orders always keep themselves true, and «Кастомы» is the facts screen.
  "customsFacts",
  // «Ждут вас» is read from matters and from nothing else: the screens' own reads of it are gone.
  "mattersReadEnabled",
  // Workboard is made of its rows, for everybody and always.
  "workboardMemo",
  "workboardLive",
  "workboardBoot",
  "workboardWarmReport",
  "workboardRows",
]);

/** A single value as a process actually holds it, sanitized for transport/storage.
 *  Secrets/complex values never carry their real value — only set/unset state. */
export interface RunningValue {
  value: string | number | boolean | null;
  masked?: boolean;
  state?: "set" | "unset";
}

/** A boot-apply override that could not be applied (invalid value, not a boot key, or
 *  it would break a merged invariant). Carried in the snapshot so the dashboard can
 *  surface "this override was ignored" per instance instead of silently dropping it. */
export interface SkippedOverride {
  key: string;
  reason: string;
}

export interface RunningSnapshot {
  schemaVersion: number;
  values: Record<string, RunningValue>;
  /** Boot-apply overrides this process rejected at start (see applyBootOverrides).
   *  Empty for a clean boot. v2 snapshot field. */
  skippedOverrides: SkippedOverride[];
}

function isPresent(raw: unknown): boolean {
  if (raw == null) return false;
  if (typeof raw === "string") return raw.length > 0;
  if (raw instanceof Map) return raw.size > 0;
  if (raw instanceof Set) return raw.size > 0;
  if (Buffer.isBuffer(raw)) return raw.length > 0;
  if (Array.isArray(raw)) return raw.length > 0;
  return true;
}

function toDisplayValue(raw: unknown): string | number | boolean | null {
  if (raw == null) return null;
  if (typeof raw === "boolean" || typeof raw === "number") return raw;
  if (typeof raw === "string") return raw;
  return String(raw);
}

/** Serialize the effective config a process is actually using into a sanitized,
 *  versioned snapshot. The SAME function is used by the heartbeat (so the stored
 *  running values are exactly what the process consumes) and is the only place
 *  secrets are reduced to set/unset before leaving the process. `skippedOverrides`
 *  carries any boot-apply overrides the process rejected at start (defaults to none;
 *  the heartbeat passes the boot-skipped list it captured in createAppContext). */
export function buildRunningSnapshot(
  config: AppConfig,
  skippedOverrides: readonly SkippedOverride[] = [],
): RunningSnapshot {
  const values: Record<string, RunningValue> = {};
  const source = config as unknown as Record<string, unknown>;

  for (const descriptor of CONFIG_DESCRIPTORS) {
    const raw = descriptor.configField ? source[descriptor.configField as string] : undefined;

    if (descriptor.kind === "secret" || descriptor.kind === "complex") {
      values[descriptor.key] = { value: null, masked: true, state: isPresent(raw) ? "set" : "unset" };
      continue;
    }

    values[descriptor.key] = { value: toDisplayValue(raw) };
  }

  return {
    schemaVersion: RUNNING_SCHEMA_VERSION,
    values,
    skippedOverrides: skippedOverrides.map((entry) => ({ key: entry.key, reason: entry.reason })),
  };
}
