// Catalog batch events: one observation's catalog rows in a few events instead of one event per row.
//
// A vault walk page, an album listing or a posts page yields one `media.file_observed` per raw file and one
// `vault.album_membership_observed` per album member — hundreds of small events, each with its own
// `domain_event_keys` row. Inside an epoch of the live setting `catalogBatchEpochs`
// (packages/shared/src/catalog-batch-epochs.ts) the seam that builds every observation's drafts
// (`buildCanonicalDrafts`) packs them into `media.files_batch_observed` / `vault.album_membership_batch_observed`.
// Outside every epoch — and always while the setting is `[]` — the drafts pass through untouched, byte for byte.
//
// SELF-CONTAINED. A batch item IS the single event's `data`, verbatim, and the projectors run the very reducer
// of the single event on it, with the batch event's lineage and its receipt time (`occurredAt`, which for a
// receipt-time event is the observation instant, exactly as for the single). Nothing outside the batch is needed
// to project it, and the single types stay readable forever: the ledger holds both.
//
// THE ORDER THE HEADS NEED. Every head these events feed picks the newer of (last_observed_at, account_seq).
// All items of one batch share both, so two items with one identity in one batch would tie, and the second —
// which as a single would have won by its higher seq — would lose. So:
//   - an item whose identity is already in the open chunk closes the chunk first: it lands in a later batch,
//     with a higher seq, and wins exactly as its single did (A → B → A survives, and no batch names one
//     identity twice);
//   - an item whose single dedup key the observation already minted is dropped, as the ledger's dedup would
//     have dropped that single;
//   - a chunk holds at most 128 items and 256 KiB of JSON; an item too big for a chunk of its own stays the
//     legacy single, in its place, after the chunk before it.
// A batch takes the place of its first item; the other events keep theirs. Only the order of these two types
// among themselves is load-bearing (their tables have no other writer), and that order is kept.
//
// IDEMPOTENT. A batch's dedup key is the observation, the chunk's index and the hash of its items' hashes: a
// replay of the same observation re-mints the same keys (a no-op), and a parser whose output changed gets new
// ones, as the singles' keys do.

import { createHash } from "node:crypto";

import { catalogBatchEpochCovers, type CatalogBatchEpoch } from "@agency_hub_core/shared";

import { isRecord, type CanonicalEventDraft, type CanonicalizableObservation } from "./types.ts";

export const MEDIA_FILES_BATCH_EVENT = "media.files_batch_observed";
export const ALBUM_MEMBERSHIP_BATCH_EVENT = "vault.album_membership_batch_observed";

export const CATALOG_BATCH_MAX_ITEMS = 128;
export const CATALOG_BATCH_MAX_BYTES = 256 * 1024;
const BATCH_SCHEMA_VERSION = 1;

export const RAW_MEDIA_SOURCE_KINDS: ReadonlySet<string> = new Set([
  "vault_albums", "uservault_albums", "vault_media", "account_media_batch", "posts", "ofapi.posts_page.v1",
  "ofapi.media_upload_response.v1", "ofapi.collection_read_response.v1", "media_uploads.completed",
]);

interface BatchSpec {
  itemType: string;
  /** The single event's emitted schema version — an item of any other version stays a single. */
  itemSchemaVersion: number;
  /** Schema versions the reader accepts in stored batches (widened on version bumps so old batches stay readable). */
  readableItemSchemaVersions: ReadonlySet<number>;
  batchType: string;
  keyPrefix: string;
  /** Upper-bound UTF-8 byte length of the empty batch envelope. */
  envelopeBytes: number;
  /** The identity of the projection head the item feeds; null when the item lacks it. */
  identity: (data: Record<string, unknown>) => string | null;
  /** Domain-required fields checked on every item BEFORE applying item 0; null when valid. */
  validateItem: (data: Record<string, unknown>) => string | null;
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function computeEnvelopeBytes(itemType: string, itemSchemaVersion: number): number {
  return utf8Bytes({
    itemType,
    itemSchemaVersion,
    count: CATALOG_BATCH_MAX_ITEMS,
    contentHash: "0".repeat(64),
    items: [],
  });
}

// Note: MAX_ITEMS, MAX_BYTES, identity and SPECS determine batch dedup keys;
// changing any of them for a live epoch requires a new keyPrefix version (v2).
const SPECS: readonly BatchSpec[] = [
  {
    itemType: "media.file_observed",
    itemSchemaVersion: 1,
    readableItemSchemaVersions: new Set([1]),
    batchType: MEDIA_FILES_BATCH_EVENT,
    keyPrefix: "rawmediabatch:v1",
    envelopeBytes: computeEnvelopeBytes("media.file_observed", 1),
    // creator_raw_media (page_id, media_ref)
    identity: (data) => text(data.mediaRef),
    validateItem: (data) => {
      if (text(data.mediaRef) === null) return "missing mediaRef";
      const firstOrigin = text(data.firstOrigin);
      if (firstOrigin !== "vault" && firstOrigin !== "post") return "invalid firstOrigin";
      const sourceKind = text(data.sourceKind);
      if (sourceKind === null || !RAW_MEDIA_SOURCE_KINDS.has(sourceKind)) return "invalid sourceKind";
      return null;
    },
  },
  {
    itemType: "vault.album_membership_observed",
    itemSchemaVersion: 3,
    readableItemSchemaVersions: new Set([3]),
    batchType: ALBUM_MEMBERSHIP_BATCH_EVENT,
    keyPrefix: "albummembatch:v1",
    envelopeBytes: computeEnvelopeBytes("vault.album_membership_observed", 3),
    // creator_vault_album_members (page_id, vault_kind, album_ref, media_ref)
    identity: (data) => {
      const albumRef = text(data.albumRef);
      const mediaRef = text(data.mediaRef);
      if ((data.vaultKind !== "creator" && data.vaultKind !== "user") || albumRef === null || mediaRef === null) {
        return null;
      }
      return JSON.stringify([data.vaultKind, albumRef, mediaRef]);
    },
    validateItem: (data) => {
      if (data.vaultKind !== "creator" && data.vaultKind !== "user") return "invalid vaultKind";
      if (text(data.albumRef) === null) return "missing albumRef";
      if (text(data.mediaRef) === null) return "missing mediaRef";
      return null;
    },
  },
];

/** The single types a batch can carry. */
export const CATALOG_BATCH_ITEM_TYPES: ReadonlySet<string> = new Set(SPECS.map((spec) => spec.itemType));

const HASH = /^[0-9a-f]{64}$/;

function isHash(value: unknown): value is string {
  return typeof value === "string" && HASH.test(value);
}

/** The batch's own hash: over its items' hashes, in order — recomputable from a stored event (a jsonb round trip
 *  reorders object keys, never array elements). */
export function catalogBatchContentHash(itemHashes: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(itemHashes)).digest("hex");
}

function utf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function batchDraft(
  spec: BatchSpec,
  observation: CanonicalizableObservation,
  chunkIndex: number,
  items: readonly CanonicalEventDraft[],
): CanonicalEventDraft {
  const hash = catalogBatchContentHash(items.map((item) => item.data.contentHash as string));
  return {
    type: spec.batchType,
    // RECEIPT TIME, as every item's (only receipt-time items are batched).
    occurredAt: observation.receivedAt,
    schemaVersion: BATCH_SCHEMA_VERSION,
    data: {
      itemType: spec.itemType,
      itemSchemaVersion: spec.itemSchemaVersion,
      count: items.length,
      contentHash: hash,
      items: items.map((item) => item.data),
    },
    dedupKey: `${spec.keyPrefix}:${String(observation.accountId)}:obs:${observation.id}:${chunkIndex}:${hash}`,
  };
}

/** A single draft this module may put in a batch: the exact shape its builder mints. */
function batchable(spec: BatchSpec, observation: CanonicalizableObservation, draft: CanonicalEventDraft): boolean {
  return draft.schemaVersion === spec.itemSchemaVersion
    && draft.occurredAt.getTime() === observation.receivedAt.getTime()
    && draft.fanIdentityRef == null && draft.conversationRef == null && draft.messageRef == null
    && draft.transactionRef == null && draft.postRef == null
    && isHash(draft.data.contentHash)
    && spec.identity(draft.data) !== null
    && spec.validateItem(draft.data) === null;
}

type Placement =
  | { kind: "keep" }
  | { kind: "drop" }
  | { kind: "batch"; draft: CanonicalEventDraft };

function planSpec(
  spec: BatchSpec,
  observation: CanonicalizableObservation,
  drafts: readonly CanonicalEventDraft[],
  placements: Placement[],
): void {
  const envelope = spec.envelopeBytes;
  const minted = new Set<string>();
  let chunk: Array<{ index: number; draft: CanonicalEventDraft }> = [];
  let chunkIdentities = new Set<string>();
  let chunkBytes = envelope;
  let chunkIndex = 0;
  const flush = () => {
    if (chunk.length === 0) return;
    const [first, ...rest] = chunk;
    placements[first!.index] = { kind: "batch", draft: batchDraft(spec, observation, chunkIndex, chunk.map((item) => item.draft)) };
    for (const item of rest) placements[item.index] = { kind: "drop" };
    chunkIndex += 1;
    chunk = [];
    chunkIdentities = new Set();
    chunkBytes = envelope;
  };

  for (const [index, draft] of drafts.entries()) {
    if (draft.type !== spec.itemType) continue;
    if (minted.has(draft.dedupKey)) {
      // The ledger would have dropped this single as a duplicate of one already minted.
      placements[index] = { kind: "drop" };
      continue;
    }
    minted.add(draft.dedupKey);
    if (!batchable(spec, observation, draft)) {
      // Stays the legacy single, in its place: whatever came before it is flushed first.
      flush();
      continue;
    }
    const itemBytes = utf8Bytes(draft.data);
    if (envelope + itemBytes > CATALOG_BATCH_MAX_BYTES) {
      flush();
      continue;
    }
    const identity = spec.identity(draft.data)!;
    if (chunkIdentities.has(identity)
      || chunk.length >= CATALOG_BATCH_MAX_ITEMS
      || chunkBytes + (chunk.length > 0 ? 1 : 0) + itemBytes > CATALOG_BATCH_MAX_BYTES) {
      flush();
    }
    chunk.push({ index, draft });
    chunkIdentities.add(identity);
    chunkBytes += (chunk.length > 1 ? 1 : 0) + itemBytes;
  }
  flush();
}

/**
 * The drafts of one observation with its catalog rows packed into batch events — or, when no epoch covers the
 * observation's receipt time, the very same array, untouched.
 */
export function batchCatalogDrafts(
  observation: CanonicalizableObservation,
  drafts: readonly CanonicalEventDraft[],
  epochs: readonly CatalogBatchEpoch[] | undefined,
): readonly CanonicalEventDraft[] {
  if (!catalogBatchEpochCovers(epochs, observation.receivedAt)) return drafts;
  if (!drafts.some((draft) => CATALOG_BATCH_ITEM_TYPES.has(draft.type))) return drafts;
  const placements: Placement[] = drafts.map(() => ({ kind: "keep" }));
  for (const spec of SPECS) planSpec(spec, observation, drafts, placements);
  return drafts.flatMap((draft, index) => {
    const placement = placements[index]!;
    return placement.kind === "keep" ? [draft] : placement.kind === "batch" ? [placement.draft] : [];
  });
}

// ── reading a batch (the projectors) ─────────────────────────────────────────────────────────────────────────────

/** A batch the projector must not skip past: its watermark stays put until the cause is fixed. The message
 *  names the event type and the item's index only — never payload content. */
export class CatalogBatchMalformedError extends Error {
  constructor(readonly eventType: string, reason: string) {
    super(`Malformed ${eventType}: ${reason}`);
    this.name = "CatalogBatchMalformedError";
  }
}

export type CatalogBatchItem = Record<string, unknown> & { contentHash: string };

/**
 * The items of a stored batch event, in order — every item checked (an object, a 64-hex `contentHash`, its
 * identity, no identity twice) and the batch's own hash recomputed. Anything off THROWS: a corrupt batch must
 * hold the projection rather than be skipped as a malformed single is.
 */
export function catalogBatchItems(eventType: string, data: Record<string, unknown>): CatalogBatchItem[] {
  const spec = SPECS.find((candidate) => candidate.batchType === eventType);
  const fail = (reason: string): never => {
    throw new CatalogBatchMalformedError(eventType, reason);
  };
  if (spec === undefined) return fail("not a catalog batch type");
  if (data.itemType !== spec.itemType) fail(`itemType is not ${spec.itemType}`);
  if (typeof data.itemSchemaVersion !== "number" || !spec.readableItemSchemaVersions.has(data.itemSchemaVersion)) {
    fail(`itemSchemaVersion ${String(data.itemSchemaVersion)} is not readable for ${spec.itemType}`);
  }
  const items = data.items;
  if (!Array.isArray(items) || items.length === 0 || items.length > CATALOG_BATCH_MAX_ITEMS) {
    return fail(`items is not a list of 1 to ${CATALOG_BATCH_MAX_ITEMS}`);
  }
  if (data.count !== items.length) fail("count does not match items");
  const identities = new Set<string>();
  const hashes: string[] = [];
  for (const [index, item] of items.entries()) {
    if (!isRecord(item)) return fail(`item ${index} is not an object`);
    if (!isHash(item.contentHash)) fail(`item ${index} has no 64-hex contentHash`);
    const itemProblem = spec.validateItem(item);
    if (itemProblem !== null) fail(`item ${index} ${itemProblem}`);
    const identity = spec.identity(item);
    if (identity === null) return fail(`item ${index} lacks its identity`);
    if (identities.has(identity)) fail(`item ${index} repeats an identity of the batch`);
    identities.add(identity);
    hashes.push(item.contentHash as string);
  }
  if (!isHash(data.contentHash) || data.contentHash !== catalogBatchContentHash(hashes)) {
    fail("contentHash does not match its items");
  }
  return items as CatalogBatchItem[];
}
