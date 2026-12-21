import { createHash } from "node:crypto";

import { getFanslyWriteCommand, insertObservation, type Database, type SyncWorkRow } from "@agency_hub_core/db";
import { VAULT_MEDIA_HEAD_CURSOR } from "@agency_hub_core/fansly";

import type { ApplyInput, ApplyResult, PlanContext, StepPlan } from "../../engine/resource.ts";
import { nextVaultCursor, VAULT_ALBUM_MAX_PAGES, vaultMediaRows } from "../lib/catalog-rules.ts";
import { isRecord } from "../lib/values.ts";
import { observeVaultWalkPage, vaultWalkIsComplete, type VaultWalkProof } from "../lib/vault-walk-proof.ts";
import { idOf } from "./answers.ts";

// The reads after an agent's removal of cards from a Fansly vault album, or
// its delete of one (0477): `publish.verify` work, subject
// `vault-album:<commandId>`, asked for once Fansly answered (or the send ended
// unknown) and never beside an open one. Reads only, at the page's pace; they
// conclude nothing — the removal's service does (services/vault-album-removals.ts).
//
// - a delete: the page's album list (`GET /vault/albumsnew`), the only read
//   that says an album is gone (its own cards still read by its id after a
//   delete, the contract §13);
// - a removal: the album list (the album's count and head there), then the
//   album from its head, a page a read, down to an empty page — the whole
//   album, since a card may stand anywhere in it. A read that saw exactly the
//   list's count of cards is the catalog's own proof of a whole album: it is
//   journaled as `vault_album_walk_completed`, as the catalog's walk does, and
//   the catalog marks the cards it did not see missing from the album.
//
// Both kinds of read are journaled as every read of the engine, under the
// catalog's kinds (`vault_albums`, `vault_media`): the album list marks a
// deleted album missing, the album's pages refresh the cards still there. The
// media themselves (`creator_raw_media`) are never marked gone by anything.

/** The subject of the reads after a removal or a delete of a vault album (0477). */
export function fanslyAlbumVerifySubject(commandId: number): string {
  return `vault-album:${commandId}`;
}

/** The command a `vault-album:<id>` subject names; null: not one. */
export function albumCommandIdOfSubject(work: Pick<SyncWorkRow, "subject">): number | null {
  const match = /^vault-album:([1-9][0-9]{0,17})$/.exec(work.subject);
  return match === null ? null : Number(match[1]);
}

/** What the reads after a removal or a delete of a vault album found, step by step (its cursor, then its result). */
export interface FanslyAlbumReads {
  v: 1;
  kind: "album";
  commandId: number;
  albumRef: string;
  /** `cards`: after a removal, the list and the album whole; `listed`: after a delete, the list alone. */
  mode: "cards" | "listed";
  /** When the first of these reads was planned: the walk's start. */
  startedAt?: string;
  /** The page's album list: whether it names the album, and its count and head there. */
  listing?: { listed: boolean; itemCount: number | null; lastItemRef: string | null };
  /** The album's pages read so far, the cards they showed (media ids, top first) and where the next one starts. */
  pages?: number;
  cards?: string[];
  before?: string;
  /** An empty page closed the read of the album: `cards` is all of it. */
  ended?: boolean;
  /** Why the reads could not prove what the album holds (a read the server did not honour, a cursor that stuck). */
  failed?: string;
  proof?: VaultWalkProof;
  /** The read saw exactly the list's count: journaled as the catalog's proof of a whole album. */
  walkProved?: boolean;
  /** The reads did not finish in time (`FANSLY_VERIFY_GIVE_UP_MS`). */
  gaveUp?: string;
  /** When the reads were handed over. */
  at?: string;
}

export function parseAlbumReads(value: unknown): FanslyAlbumReads | null {
  if (!isRecord(value) || value.v !== 1 || value.kind !== "album") return null;
  if (typeof value.commandId !== "number" || typeof value.albumRef !== "string") return null;
  if (value.mode !== "cards" && value.mode !== "listed") return null;
  return value as unknown as FanslyAlbumReads;
}

type NextAlbumRead = { spec: "vault.albums" } | { spec: "vault.media"; before: string } | null;

/** The next read the album's reads need, or null when they are all taken (or cannot go on). */
export function nextAlbumRead(reads: FanslyAlbumReads): NextAlbumRead {
  if (reads.failed !== undefined) return null;
  if (reads.listing === undefined) return { spec: "vault.albums" };
  if (reads.mode === "listed" || !reads.listing.listed || reads.ended === true) return null;
  return { spec: "vault.media", before: reads.before ?? VAULT_MEDIA_HEAD_CURSOR };
}

/** The album as the page's album list (`GET /vault/albumsnew`) names it. Null: not a list. */
export function albumOfListing(response: unknown, albumRef: string): NonNullable<FanslyAlbumReads["listing"]> | null {
  if (!isRecord(response) || !Array.isArray(response.albums)) return null;
  const album = response.albums.find((candidate) => isRecord(candidate) && idOf(candidate.id) === albumRef);
  if (!isRecord(album)) return { listed: false, itemCount: null, lastItemRef: null };
  const itemCount = typeof album.itemCount === "number" && Number.isSafeInteger(album.itemCount) && album.itemCount >= 0 ? album.itemCount : null;
  return { listed: true, itemCount, lastItemRef: idOf(album.lastItemId) };
}

/** One page of the album read into `reads` (pure): its cards, the proof, where the next page starts, or the end. */
export function readAlbumPage(reads: FanslyAlbumReads, input: { response: unknown; before: string; observationId: number }): FanslyAlbumReads {
  const listing = reads.listing ?? { listed: true, itemCount: null, lastItemRef: null };
  if (!isRecord(input.response) || !Array.isArray(input.response.albumMedia)) return { ...reads, failed: "album_page_unreadable" };
  const rows = vaultMediaRows(input.response);
  const pages = (reads.pages ?? 0) + 1;
  const start: VaultWalkProof = reads.proof ?? {
    walkRef: `vault-album:${reads.commandId}:${reads.startedAt ?? ""}`,
    startedAt: reads.startedAt ?? new Date(0).toISOString(),
    expectedCount: listing.itemCount,
    headRef: listing.lastItemRef,
    seenMediaRefs: [],
    observationRefs: [],
    valid: true,
  };
  let proof = observeVaultWalkPage(start, reads.albumRef, rows, input.observationId);
  if (rows.length !== input.response.albumMedia.length) proof = { ...proof, valid: false };
  const cards = [...(reads.cards ?? [])];
  for (const row of rows) {
    const mediaId = idOf(row.mediaId);
    if (mediaId !== null && !cards.includes(mediaId)) cards.push(mediaId);
  }
  const next: FanslyAlbumReads = { ...reads, pages, cards, proof };
  if (rows.length === 0) {
    // An empty first page of an album the list counts cards in is a request
    // the server did not honour, never an empty album (the catalog's rule).
    if (input.before === VAULT_MEDIA_HEAD_CURSOR && (listing.itemCount ?? 0) > 0) return { ...next, failed: "empty_first_page_on_non_empty_album" };
    return { ...next, ended: true };
  }
  const cursor = nextVaultCursor(rows);
  if (cursor === null) return { ...next, failed: "cursor_missing" };
  if (cursor === input.before) return { ...next, failed: "repeat_request" };
  if (pages >= VAULT_ALBUM_MAX_PAGES) return { ...next, failed: "page_cap" };
  return { ...next, before: cursor };
}

/** Whether a read that reached the album's end saw exactly what the album list counts (the catalog's proof). */
export function albumReadProved(reads: FanslyAlbumReads): boolean {
  if (reads.ended !== true || reads.proof === undefined || reads.listing === undefined) return false;
  return vaultWalkIsComplete(reads.proof, { itemCount: reads.listing.itemCount, lastItemRef: reads.listing.lastItemRef });
}

/** The proof of a whole album as the catalog's walk journals it (`vault_album_walk_completed`), of a read that proved it. */
export function albumWalkProofPayload(reads: FanslyAlbumReads, completedAt: string): Record<string, unknown> | null {
  if (!albumReadProved(reads)) return null;
  return { ...reads.proof!, albumRef: reads.albumRef, vaultKind: "creator", completedAt, pages: reads.pages ?? 0 };
}

/** The reads a work starts with, of the command its subject names on this page (null: none such): `startedAt`, now. */
async function initialReads(db: Database, commandId: number, pageId: number, now: Date): Promise<FanslyAlbumReads | null> {
  const command = await getFanslyWriteCommand(db, commandId);
  const removal = command?.pageId === pageId ? command.albumRemoval ?? null : null;
  if (command === null || removal === null) return null;
  return { v: 1, kind: "album", commandId, albumRef: removal.albumRef, mode: command.step === "album_media_remove" ? "cards" : "listed", startedAt: now.toISOString() };
}

/** The reads a removal or a delete needs: the command's own row names the album; another page's is none of this page's. */
export async function planAlbumReads(work: SyncWorkRow, ctx: PlanContext, giveUpMs: number): Promise<StepPlan> {
  const commandId = albumCommandIdOfSubject(work);
  if (commandId === null) return { kind: "quarantine", reason: "verify_subject_invalid" };
  const reads = parseAlbumReads(work.cursor) ?? await initialReads(ctx.db, commandId, ctx.pageId, ctx.now);
  if (reads === null) {
    return { kind: "done", reason: "command_missing", result: { v: 1, kind: "album", commandId, albumRef: "", mode: "listed", gaveUp: "command_missing", at: ctx.now.toISOString() } };
  }
  if (ctx.now.getTime() - work.createdAt.getTime() > giveUpMs) {
    return { kind: "local", reason: "verify_give_up", detail: { ...reads, gaveUp: "reads_timed_out", at: ctx.now.toISOString() } };
  }
  const next = nextAlbumRead(reads);
  if (next === null) return { kind: "done", reason: "reads_taken", cursor: reads, result: { ...reads, at: ctx.now.toISOString() } };
  if (next.spec === "vault.albums") return { kind: "request", request: { spec: "vault.albums", params: {}, step: { read: "album_list", album: reads.albumRef } } };
  return { kind: "request", request: { spec: "vault.media", params: { albumId: reads.albumRef, before: next.before }, step: { read: "album_page", album: reads.albumRef } } };
}

/** One read of a removal's or a delete's taken into its cursor; a read that proved the whole album journals its proof. */
export async function applyAlbumRead(tx: Database, input: ApplyInput): Promise<ApplyResult> {
  const commandId = albumCommandIdOfSubject(input.work);
  // The first read starts the reads, as its plan did (the walk's start: this, its apply).
  const base = parseAlbumReads(input.work.cursor) ?? (commandId === null ? null : await initialReads(tx, commandId, input.pageId, input.now));
  if (base === null) return { work: { satisfiesRevision: true, close: "done", closeReason: "verify_reads_lost", result: null }, followups: [] };
  let reads: FanslyAlbumReads = base;
  if (input.request.spec === "vault.albums") {
    const listing = albumOfListing(input.response, reads.albumRef);
    reads = listing === null ? { ...reads, failed: "album_list_unreadable" } : { ...reads, listing };
  } else if (input.request.spec === "vault.media") {
    const asked = input.request.params as { before?: unknown } | null | undefined;
    const before = typeof asked?.before === "string" ? asked.before : VAULT_MEDIA_HEAD_CURSOR;
    reads = readAlbumPage(reads, { response: input.response, before, observationId: input.observation.id });
    const payload = albumWalkProofPayload(reads, input.now.toISOString());
    if (payload !== null) {
      // The derived proof record, journaled apart as the catalog's walk writes
      // it: the HTTP bodies stay as served, and the catalog family turns this
      // into the walk event that marks the cards it did not see missing.
      await insertObservation(tx, {
        source: "pull",
        producer: "fansly-sync:publish",
        platform: "fansly",
        accountId: input.pageId,
        nativeAccountRef: input.ownRef,
        kind: "vault_album_walk_completed",
        payload,
        payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest(),
        idempotencyKey: `fansly-sync:${input.pageId}:attempt:${input.attempt.id}:vault_album_walk_completed`,
      });
      reads = { ...reads, walkProved: true };
    }
  }
  // The next plan asks for the next read, or hands the reads over.
  return { work: { satisfiesRevision: false, nextDueAt: input.now, cursor: reads }, followups: [] };
}
