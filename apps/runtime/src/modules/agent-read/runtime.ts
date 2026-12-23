import type { Buffer } from "node:buffer";

import {
  agentClaimFieldClass,
  agentClassPlanes,
  type AgentCapability,
  type AgentDataset,
  type AgentDelivery,
  type AgentFieldState,
  type AgentFieldStateName,
  type AgentPredicate,
  type AgentScopeNarrowing,
  type AgentThreadCaptureFloor,
  type AgentThreadCoverage,
} from "@agency_hub_core/contracts";
import {
  AgentStatementTimeoutError,
  bumpAgentKeyUsage,
  countAgentVisiblePages,
  insertAgentReadAudit,
  listAgentGrantPages,
  readArchiveGeneration,
  withAgentStatementTimeout,
  type AgentGrantPage,
  type AgentThreadCoverageRow,
  type Database,
} from "@agency_hub_core/db";
import { SYNCED_PLATFORMS, type Platform } from "@agency_hub_core/shared";

import type { AppContext } from "../../bootstrap.ts";
import type { AgentAuthPrincipal } from "../../services/auth.ts";
import { agentScopeFor } from "../../api/request-auth.ts";
import type { AgentCursorSigning } from "./cursors.ts";
import { ServiceUnavailableError } from "../../services/errors.ts";
import { AgentCapabilityMissingError } from "./errors.ts";
import { AGENT_PLANE_MODE, type AgentPlaneMode } from "./epistemics.ts";
import { realmOf } from "../../services/sandbox/realm.ts";
import { markReadOnlyRequest } from "../../services/server-timing.ts";

/**
 * The per-request scaffolding every agent operation shares: the capability
 * check, the usage counter, the page grant, the cursor signing ring, and the
 * audit row. The plane is always on and has no concurrency or daily ceiling:
 * the usage counter only reports what a key read.
 */

/** Maximum exact count; one extra probe row establishes a lower bound. */
export const AGENT_COUNT_PROBE_MAX = 5001;

export const AGENT_TIMEOUT_MS = {
  /** inventory / search / control */
  short: 5_000,
  /** transcript / timeline / datasets */
  long: 10_000,
} as const;

/**
 * The platform capability table (spec §3). DATA, not branches. Every asymmetry
 * between the two platforms is declared HERE and looked up, so it stays visible
 * in one place.
 */
export const AGENT_PLATFORM_CAPABILITIES: Readonly<Record<Platform, {
  conversationIdSemantics: "equals_fan_id" | "separate_thread_id";
  capturesMediaMetadata: AgentFieldStateName;
  capturesMessagePrice: AgentFieldStateName;
  capturesPurchaseState: AgentFieldStateName;
  capturesRefunds: AgentFieldStateName;
  /** Current post-level tip counters and linked goal snapshot. */
  capturesPostMonetization: "present" | "not_captured";
  /** Individually attributable post-tip events. */
  capturesPostTips: "present" | "not_captured";
  /** Exact conversation/note context for transaction-ledger tips. */
  capturesTipTransactionContexts: "present" | "not_captured";
  depthCap: { default: number; lifetimeSpender: number } | null;
  dmMessagesCadenceSeconds: number | null;
}>> = {
  fansly: {
    conversationIdSemantics: "separate_thread_id",
    // The raw message carries `attachments` and the page carries `accountMedia`,
    // and the whole page is journaled before parsing: the fact IS captured, it is
    // simply not parsed. Reporting "structurally absent" would stop an
    // investigation exactly where the data is.
    capturesMediaMetadata: "captured_unparsed",
    capturesMessagePrice: "not_captured",
    // `message.ppv_unlocked` canonicalizes and projects into nothing.
    capturesPurchaseState: "captured_unparsed",
    // FEAT-004: no Fansly refunds lane writes `payment_reversals` yet (its
    // statistics' receipt is what would cover a page) — a refunded transaction
    // keeps its `posted` row, so "no refunds in the store" can never support
    // "no refunds happened". An operation that reads the store says so per
    // page (refund-state.ts); this is the answer of one that does not.
    capturesRefunds: "not_captured",
    capturesPostMonetization: "present",
    capturesPostTips: "present",
    capturesTipTransactionContexts: "present",
    depthCap: { default: 200, lifetimeSpender: 1000 },
    dmMessagesCadenceSeconds: 86_400,
  },
  onlyfans: {
    conversationIdSemantics: "equals_fan_id",
    capturesMediaMetadata: "present",
    capturesMessagePrice: "present",
    capturesPurchaseState: "present",
    // OF chargebacks ARE captured into `payment_reversals` (0454): the
    // `chargebacks` dataset and a person's money read it and decide
    // `refundState` from the page's coverage receipts (refund-state.ts). An
    // operation that does not read that store cannot know.
    capturesRefunds: "unknown",
    capturesPostMonetization: "not_captured",
    capturesPostTips: "not_captured",
    capturesTipTransactionContexts: "not_captured",
    depthCap: null,
    // The lane is retired: migration 0097 force-pauses it.
    dmMessagesCadenceSeconds: null,
  },
  // A Telegram page is a persona's own Telegram account: the hub captures
  // nothing of it (platform-sync.ts `none`). A private chat's id is the other
  // person's user id.
  telegram: {
    conversationIdSemantics: "equals_fan_id",
    capturesMediaMetadata: "not_captured",
    capturesMessagePrice: "not_captured",
    capturesPurchaseState: "not_captured",
    capturesRefunds: "not_captured",
    capturesPostMonetization: "not_captured",
    capturesPostTips: "not_captured",
    capturesTipTransactionContexts: "not_captured",
    depthCap: null,
    dmMessagesCadenceSeconds: null,
  },
};

/**
 * How informative a field state is. Merging two platforms takes the WEAKEST, the
 * same direction as invariant 6's "merged confidence is the MAX of the floors":
 * a scope is only as observable as its least observable member.
 */
const FIELD_STATE_STRENGTH: Readonly<Record<AgentFieldStateName, number>> = {
  present: 6,
  observed_empty: 5,
  captured_unparsed: 4,
  discarded_at_capture: 3,
  source_did_not_provide: 2,
  not_captured: 1,
  unknown: 0,
};

const NO_REMEDY: AgentFieldState = { state: "unknown", remedy: { kind: "none", reason: "no_remedy_exists" } };

const POST_MONETIZATION_CLAIM_FIELDS: ReadonlySet<string> = new Set([
  "postTargetTipAmountMills",
  "attachmentTipAmountMills",
  "postTipTotalMills",
  "tipGoalLinked",
  "tipGoalRef",
  "tipGoalLabelText",
  "tipGoalTargetMills",
  "tipGoalCurrentMills",
  "tipGoalAmountsHidden",
  "linkedPostCount",
]);

const POST_TIP_CLAIM_FIELDS: ReadonlySet<string> = new Set([
  "postTipPostRef",
  "postTipRef",
  "tipSenderPlatformUserId",
  "postTipOccurredAt",
  "postTipAmountMills",
  "receiverTransactionRef",
  "postTipGoalRef",
  "postTipMessageText",
]);

const POST_MONETIZATION_DATASET_CLAIM_FIELDS: ReadonlySet<string> = new Set([
  ...POST_MONETIZATION_CLAIM_FIELDS,
  "postRef",
  "publishedAt",
  "lastObservedAt",
]);

const POST_TIP_DATASET_CLAIM_FIELDS: ReadonlySet<string> = new Set([
  ...POST_TIP_CLAIM_FIELDS,
]);

const TIP_GOAL_DATASET_CLAIM_FIELDS: ReadonlySet<string> = new Set([
  "tipGoalRef",
  "tipGoalLabelText",
  "tipGoalTargetMills",
  "tipGoalCurrentMills",
  "tipGoalAmountsHidden",
  "lastObservedAt",
  "linkedPostCount",
]);

/** Fields whose truth depends on the exact transaction-tip context sidecar.
 * `contextState` itself remains observable even when the sidecar is absent: its
 * literal `not_captured` value is the diagnostic fact that prevents a missing
 * join from masquerading as an empty note. */
export const AGENT_TIP_TRANSACTION_CONTEXT_CLAIM_FIELDS: ReadonlySet<string> = new Set([
  "contextState",
  "capturedConversationRef",
  "tipMessageText",
]);

function postCaptureFieldState(state: "present" | "not_captured"): AgentFieldState {
  return state === "present"
    ? { state: "present", remedy: { kind: "none", reason: "no_remedy_exists" } }
    : { state: "not_captured", remedy: { kind: "none", reason: "capture_lane_unimplemented" } };
}

function fieldStateFor(
  field: string,
  platform: Platform,
  dataset?: AgentDataset,
): AgentFieldState {
  const capabilities = AGENT_PLATFORM_CAPABILITIES[platform];
  // Dataset context resolves overloaded wire names such as `postRef`: it is
  // observable in the established posts plane on OnlyFans, but not in these
  // Fansly-only monetization datasets.
  if (
    dataset === "post_monetization"
    && POST_MONETIZATION_DATASET_CLAIM_FIELDS.has(field)
  ) {
    return postCaptureFieldState(capabilities.capturesPostMonetization);
  }
  if (dataset === "post_tips" && POST_TIP_DATASET_CLAIM_FIELDS.has(field)) {
    return postCaptureFieldState(capabilities.capturesPostTips);
  }
  if (dataset === "tip_goals" && TIP_GOAL_DATASET_CLAIM_FIELDS.has(field)) {
    return postCaptureFieldState(capabilities.capturesPostMonetization);
  }
  if (
    dataset === "tip_transactions"
    && AGENT_TIP_TRANSACTION_CONTEXT_CLAIM_FIELDS.has(field)
  ) {
    return field === "contextState"
      ? { state: "present", remedy: { kind: "none", reason: "no_remedy_exists" } }
      : postCaptureFieldState(capabilities.capturesTipTransactionContexts);
  }
  if (POST_MONETIZATION_CLAIM_FIELDS.has(field)) {
    return postCaptureFieldState(capabilities.capturesPostMonetization);
  }
  if (POST_TIP_CLAIM_FIELDS.has(field)) {
    return postCaptureFieldState(capabilities.capturesPostTips);
  }
  if (field === "mediaMetadata") {
    return capabilities.capturesMediaMetadata === "captured_unparsed"
      ? { state: "captured_unparsed", remedy: { kind: "local_replay", costClass: "free", admissible: true, reason: null } }
      : { state: "present", remedy: { kind: "none", reason: "no_remedy_exists" } };
  }
  if (field === "priceMills") {
    return capabilities.capturesMessagePrice === "not_captured"
      ? { state: "not_captured", remedy: { kind: "none", reason: "no_remedy_exists" } }
      : { state: "present", remedy: { kind: "none", reason: "no_remedy_exists" } };
  }
  if (field === "purchaseState") {
    return capabilities.capturesPurchaseState === "captured_unparsed"
      ? { state: "captured_unparsed", remedy: { kind: "local_replay", costClass: "free", admissible: true, reason: "projection_missing" } }
      : { state: "present", remedy: { kind: "none", reason: "no_remedy_exists" } };
  }
  if (field === "refundState") {
    // Before any row is read: on Fansly no lane captures refunds yet
    // (FEAT-004); on OF the answer lives in `payment_reversals`, which only
    // the operations that read it decide (refund-state.ts overrides this).
    return capabilities.capturesRefunds === "not_captured"
      ? { state: "not_captured", remedy: { kind: "none", reason: "capture_lane_unimplemented" } }
      : { state: "unknown", remedy: { kind: "none", reason: "no_remedy_exists" } };
  }
  // A field whose class has no authoritative store cannot be observed at all.
  return agentClaimFieldClass(field) === undefined
    ? NO_REMEDY
    : { state: "present", remedy: { kind: "none", reason: "no_remedy_exists" } };
}

/**
 * `capture.scopeFieldStates` — computed from the platform capability table and
 * the capture paths covering the window, BEFORE any row is fetched.
 *
 * This is the fix for the subtlest failure in the whole design: hanging field
 * states on RETURNED RECORDS made the "every field of the conclusion is
 * observable" conjunct vacuously true on an EMPTY result, so `hasMedia=true`
 * returning zero rows would have proven that no media existed.
 */
export function computeScopeFieldStates(input: {
  fields: readonly string[];
  platforms: readonly Platform[];
  /** Dataset context disambiguates wire field names shared by multiple planes. */
  dataset?: AgentDataset;
  /** Fields whose class the key holds no capability for. */
  ungrantedFields?: readonly string[];
}): Record<string, AgentFieldState> {
  const ungranted = new Set(input.ungrantedFields ?? []);
  const states: Record<string, AgentFieldState> = {};
  // No platform named: the platforms the hub captures (a Telegram page has
  // nothing to read, platform-sync.ts).
  const platforms = input.platforms.length > 0
    ? input.platforms
    : SYNCED_PLATFORMS;

  for (const field of input.fields) {
    if (ungranted.has(field)) {
      states[field] = { state: "unknown", remedy: { kind: "none", reason: "capability_not_granted" } };
      continue;
    }
    let weakest: AgentFieldState | null = null;
    for (const platform of platforms) {
      const candidate = fieldStateFor(field, platform, input.dataset);
      if (
        weakest === null
        || FIELD_STATE_STRENGTH[candidate.state] < FIELD_STATE_STRENGTH[weakest.state]
      ) {
        weakest = candidate;
      }
    }
    states[field] = weakest ?? NO_REMEDY;
  }
  return states;
}

/**
 * The planes an operation consults for a claim: what it physically reads, UNION
 * the planes of the declared claim's classes.
 *
 * The union rather than the intersection, deliberately. A required plane the
 * operation does not read must still appear IN the set as `not_read`, because
 * that is exactly the fact that blocks the conclusion; intersecting it away would
 * quietly remove the blocker. Evidentiary planes in the set that were not read
 * are reported and do NOT block — that split is the registry's law, and it is
 * what stopped a money question from being refused because five MESSAGE planes
 * were unread.
 *
 * With no claim the set is simply what the operation reads; the conclusion is
 * `false` with `claim_not_declared` either way, but the planes stay honest.
 */
export function operationPlanesFor(
  physicallyRead: readonly string[],
  claimFields: readonly string[] | null,
): string[] {
  const planes = new Set<string>(physicallyRead);
  for (const field of claimFields ?? []) {
    const claimClass = agentClaimFieldClass(field);
    if (claimClass === undefined) {
      continue;
    }
    const classPlanes = agentClassPlanes(claimClass);
    for (const plane of [...classPlanes.required, ...classPlanes.evidentiary]) {
      planes.add(plane);
    }
  }
  return [...planes];
}

// ---------------------------------------------------------------------------
// Per-request lifecycle
// ---------------------------------------------------------------------------

export interface AgentRequestOptions {
  operation: string;
  /**
   * Capabilities the operation REQUIRES; a missing one is a 403. Reading ones alone say the operation only reads: its
   * answer leaves the api's memory as it is, whatever the method (`readsOnly`). An operation that writes names its own.
   */
  requiredCapabilities?: readonly AgentCapability[];
}

/** Whether these capabilities let an operation read and nothing else. None at all says nothing. Pure. */
function readsOnly(capabilities: readonly AgentCapability[]): boolean {
  return capabilities.length > 0 && capabilities.every((one) => one.startsWith("read:") || one === "introspect:agent_keys");
}

export interface AgentRequestScope {
  principal: AgentAuthPrincipal;
  planeMode: AgentPlaneMode;
  db: Database;
  /** The key's grant, resolved. NEVER `undefined` — that value means "everything". */
  pageIds: number[];
  pages: AgentGrantPage[];
  totalPages: number;
  archiveGeneration: number;
  signing: AgentCursorSigning;
  scopeNarrowing: AgentScopeNarrowing;
  has(capability: AgentCapability): boolean;
  /** Adds the rows this response returned to the key's usage counter. Always
   *  called; a second call is a no-op. */
  finish(rowsReturned: number): Promise<void>;
}

/**
 * Runs one repository read under a statement timeout and converts a timeout into
 * the named retryable 503.
 *
 * Single-source operations use this. A timeout used to escape as a generic 500
 * everywhere except #8, which told a caller "we are broken" instead of "ask again,
 * more narrowly".
 */
export async function withAgentTimeout<T>(
  db: Database,
  timeoutMs: number,
  body: (tx: Database) => Promise<T>,
  source = "agent_read",
): Promise<T> {
  try {
    return await withAgentStatementTimeout(db, timeoutMs, body, source);
  } catch (error) {
    if (error instanceof AgentStatementTimeoutError) {
      throw new ServiceUnavailableError("agent read timed out; narrow the window and retry");
    }
    throw error;
  }
}

/**
 * The multi-source variant: a timeout DEGRADES into a named `sourceErrors` row
 * rather than failing the whole answer, because the other sources still have
 * something honest to say.
 */
export async function tryAgentTimeout<T>(
  db: Database,
  timeoutMs: number,
  body: (tx: Database) => Promise<T>,
  source = "agent_read",
): Promise<{ ok: true; value: T } | { ok: false }> {
  try {
    return { ok: true, value: await withAgentStatementTimeout(db, timeoutMs, body, source) };
  } catch (error) {
    if (error instanceof AgentStatementTimeoutError) {
      return { ok: false };
    }
    throw error;
  }
}

function cursorSigning(appContext: AppContext): AgentCursorSigning {
  // The cursor MAC reuses the deployment's encryption key ring: it is already
  // versioned, already rotated by the owner, and already required to be present.
  // A second secret would be a second thing to forget to rotate.
  const keysByVersion = new Map<number, Buffer>();
  for (const [version, key] of appContext.config.encryptionKeysByVersion) {
    keysByVersion.set(version, key);
  }
  return {
    key: appContext.config.encryptionKey,
    keyVersion: appContext.config.encryptionKeyVersion,
    keysByVersion,
  };
}

/**
 * Opens an agent request. Throws before doing any work when a capability is
 * missing.
 */
export async function beginAgentRequest(
  appContext: AppContext,
  principal: AgentAuthPrincipal,
  options: AgentRequestOptions,
  requestedPageIds?: readonly number[],
): Promise<AgentRequestScope> {
  const db = appContext.db;
  const planeMode: AgentPlaneMode = AGENT_PLANE_MODE;
  const granted = new Set(principal.capabilities);
  for (const capability of options.requiredCapabilities ?? []) {
    if (!granted.has(capability)) {
      throw new AgentCapabilityMissingError(capability);
    }
  }
  if (readsOnly(options.requiredCapabilities ?? [])) markReadOnlyRequest();

  // The day's usage, for the capabilities report. Never a ceiling.
  const usage = await bumpAgentKeyUsage(db, { agentKeyId: principal.agentKeyId, requests: 1 });
  // ONE day for the whole request, so a request that spans midnight counts its
  // rows on the day it started.
  const businessDate = usage.businessDate;
  let settled = false;

  const pageIds = agentScopeFor(principal, requestedPageIds);
  // Even the scaffolding runs under a timeout: `listAgentGrantPages` and the
  // journal floor are ordinary queries and a stall in one of them used to hang
  // outside every ceiling the operation had declared.
  //
  // In turn, not Promise.all: `tx` is ONE connection, so pg ran them in turn
  // anyway, and overlapping queries on one client are what pg 8 warns about at
  // every API start (DeprecationWarning) and pg 9 removes.
  const [pages, totalPages, archiveGeneration] = await withAgentTimeout(
    db,
    AGENT_TIMEOUT_MS.short,
    async (tx) => [
      await listAgentGrantPages(tx, pageIds),
      await countAgentVisiblePages(tx, realmOf(principal)),
      await readArchiveGeneration(tx),
    ] as const,
    "agent_scope",
  );

  return {
    principal,
    planeMode,
    db,
    pageIds,
    pages,
    totalPages,
    archiveGeneration,
    signing: cursorSigning(appContext),
    scopeNarrowing: {
      // Mandatory on every cross-page answer: a key granted 8 of 11 pages
      // silently narrows the result, and without this number an agent would
      // report "this fan never paid" about a payment on an invisible page.
      keyGrantExcludedPages: Math.max(0, totalPages - pages.length),
      totalPagesForQuery: totalPages,
    },
    has: (capability) => granted.has(capability),
    async finish(rowsReturned: number) {
      if (settled) {
        return;
      }
      settled = true;
      const rows = Math.max(0, Math.trunc(rowsReturned));
      if (rows > 0) {
        await bumpAgentKeyUsage(db, { agentKeyId: principal.agentKeyId, rows, businessDate });
      }
    },
  };
}

/**
 * Runs an agent route's body and settles its request: the rows `rows` counts
 * from the result on success (one by default), 0 when the body throws.
 */
export async function settleAgentRequest<T>(
  scope: Pick<AgentRequestScope, "finish">,
  body: () => Promise<T>,
  rows: (result: T) => number = () => 1,
): Promise<T> {
  let delivered = 0;
  try {
    const result = await body();
    delivered = rows(result);
    return result;
  } finally {
    await scope.finish(delivered);
  }
}

/** Builds the delivery block. `returned` is the RECORD count of this response. */
export function buildDelivery(input: {
  returned: number;
  matched: { value: number; exact: boolean };
  cappedBy: "limit" | "snapshot" | "budget" | null;
  nextCursor: string | null;
  snapshotExhausted: boolean;
  caveats: Array<"mutable_sort_key" | "no_frozen_snapshot">;
}): AgentDelivery {
  return {
    returned: input.returned,
    matchedInScope: {
      value: input.matched.value,
      exact: input.matched.exact,
      countBasis: "post_dedup",
    },
    cappedBy: input.cappedBy,
    nextCursor: input.nextCursor,
    snapshotExhausted: input.snapshotExhausted,
    caveats: input.caveats,
  };
}

/** The degenerate delivery of a control/singleton operation. */
export function singletonDelivery(returned: number): AgentDelivery {
  return buildDelivery({
    returned,
    matched: { value: returned, exact: true },
    cappedBy: null,
    nextCursor: null,
    snapshotExhausted: true,
    caveats: [],
  });
}

/**
 * Invariant 3: name every predicate the operation KNOWS ABOUT, applied or not,
 * with a reason. A flat list of applied names cannot distinguish "not applied"
 * from "not requested", and that difference is the point.
 */
export function buildPredicates(
  entries: ReadonlyArray<{
    name: string;
    requested: boolean;
    /**
     * REQUIRED, and never defaulted from `requested`. The default was the bug
     * generator: three operations accepted a person filter, dropped it before the
     * WHERE clause, and reported `applied: true` because it had been asked for —
     * so the response claimed to be about one fan while returning every fan.
     */
    applied: boolean;
    reason?: AgentPredicate["reason"];
  }>,
): AgentPredicate[] {
  return entries.map((entry) => ({
    name: entry.name,
    requested: entry.requested,
    applied: entry.applied,
    reason: entry.reason ?? (entry.applied ? "applied" : "not_requested"),
  }));
}

/**
 * The hydration remedy a thread summary advertises.
 *
 * `admissible` reflects whether hydration COULD run: the key must hold the
 * capability to file a request (the owner still approves every paid one).
 */
export function hydrationRemedy(scope: {
  has(capability: AgentCapability): boolean;
}): {
  kind: "hydration_request";
  costClass: "vendor_paid_low";
  admissible: boolean;
  reason: "hydration_mode_off" | "capability_not_granted" | null;
} {
  const granted = scope.has("request:hydration");
  return {
    kind: "hydration_request",
    costClass: "vendor_paid_low",
    admissible: granted,
    reason: granted ? null : "capability_not_granted",
  };
}

/** Fansly keeps 200 messages per thread, or 1000 for a lifetime spender; OnlyFans
 *  has no such cap. Read from the capability table, never from a platform literal. */
export function retentionLimitFor(
  platform: Platform,
  lifetimeSpendMills: bigint | null,
): number | null {
  const depthCap = AGENT_PLATFORM_CAPABILITIES[platform].depthCap;
  if (depthCap === null) {
    return null;
  }
  return (lifetimeSpendMills ?? 0n) > 0n ? depthCap.lifetimeSpender : depthCap.default;
}

/** ISO-8601 with the explicit offset the plane's timestamp primitive requires. */
export function isoOrNull(value: Date | null | undefined): string | null {
  return value == null ? null : value.toISOString();
}

/**
 * `capture.observedRowFloor`: the EARLIEST instant among the rows this page
 * returned.
 *
 * A reduction over all of them, never `rows.at(0)`. The default sort here is
 * DESCENDING, so the first row is the NEWEST one, and reporting it as a floor
 * inverted the field on every unsorted read — a diagnostic that says the opposite
 * of what it means is worse than an absent one.
 */
export function observedRowFloorOf(
  values: ReadonlyArray<Date | null | undefined>,
): string | null {
  let floor: Date | null = null;
  for (const value of values) {
    if (value != null && (floor === null || value < floor)) {
      floor = value;
    }
  }
  return isoOrNull(floor);
}

/**
 * The search backend to REPORT, which is by definition the one that ran.
 *
 * `fts_trgm` is a configuration position, not an implementation: every statement
 * on the search path is the plain `websearch_to_tsquery`, and no trigram branch
 * exists. Announcing `fts_trgm` because the flag said so told a
 * caller its query had been fuzzy-matched when it had not — which on a miss reads
 * as "we even tried approximate matching and found nothing".
 */
export const AGENT_SEARCH_BACKEND_IN_USE = "fts" as const;

export function iso(value: Date): string {
  return value.toISOString();
}

/** A chat's proven coverage on the wire (`hub threads` items flat, the
 *  transcript's `threadCoverage`). */
export function threadCoverage(row: AgentThreadCoverageRow): AgentThreadCoverage {
  return {
    historyState: row.historyState,
    historyProof: row.historyProof,
    contiguousOldestAt: isoOrNull(row.contiguousOldestAt),
    contiguousCount: row.contiguousCount,
    headConfirmedAt: isoOrNull(row.headConfirmedAt),
  };
}

/**
 * A thread's own capture floor (design §7.7): the oldest message of its PROVEN
 * contiguous chain once it has one (`partial` or `complete`), `unknown`
 * otherwise. Stored-but-unproven messages (`unverified`) set no floor: legacy
 * windows have holes, and a floor drawn from one would claim coverage nobody
 * proved.
 */
export function threadCaptureFloor(row: AgentThreadCoverageRow): AgentThreadCaptureFloor {
  const proven = row.historyState === "partial" || row.historyState === "complete";
  return proven && row.contiguousOldestAt !== null
    ? { at: row.contiguousOldestAt.toISOString(), kind: "proven_chain" }
    : { at: null, kind: "unknown" };
}

/** The audit row for an operation that served verbatim material or a payload. */
export async function writeAgentAudit(
  db: Database,
  input: {
    agentKeyId?: number | null;
    sessionUserId?: number | null;
    operation: string;
    pageIds: number[];
    verbatimText: boolean;
    requestSummary?: Record<string, unknown>;
  },
): Promise<number> {
  const row = await insertAgentReadAudit(db, input);
  return row.id;
}
