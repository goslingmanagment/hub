import type { AgentVaultAlbumDeleteResponse, AgentVaultAlbumRemoveResponse } from "@agency_hub_core/contracts";
import {
  getFanslyWriteCommand,
  getLatestFanslyAlbumVerifyWork,
  listFanslyAlbumRemovalCommands,
  listFanslyAlbumRemovalCommandsSettledSince,
  listPageFanslyVaultAlbums,
  listPageVaultAlbumMediaRefs,
  listPublicationsOfVaultAlbum,
  type FanslyAlbumRemovalStep,
  type FanslyVerifyWorkFacts,
  type FanslyWriteCommandRecord,
  type PageFanslyVaultAlbum,
} from "@agency_hub_core/db";
import { isFanslyWriteSendable, type FanslyWireId } from "@agency_hub_core/fansly";
import { truncateUtf16Safe } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { parseAlbumReads } from "../sync/fansly/publish/album-reads.ts";
import { enqueueFanslyAlbumRemovalCommand, FanslyWriteRefusedError } from "../sync/fansly/publish/enqueue.ts";
import { loadEffectiveConfig } from "./effective-config.ts";
import { askAlbumVerifyRead } from "./publications-fansly-checks.ts";
import { albumTitleCore, findRenameAlbum, type AlbumAsked } from "./vault-album-renames.ts";

// An agent takes cards out of a Fansly vault album of its page, or deletes a
// whole album (owner 2026-12-21, 0477), only on the owner's «да» (the agent's
// rules hold that word; Hub does not check it, but makes a mistaken removal
// hard and visible). The files themselves stay in the page's vault: Fansly's
// own «Remove» and «Delete Album» take them out of that album only (live on
// the test model 2026-12-21, the contract §13).
//
// - the album only among the page's albums Hub knows (`listPageFanslyVaultAlbums`,
//   never Fansly's All / Posts / Messages), by its exact title now or its id;
//   refused when the title names none or several;
// - a removal: the cards by their media ids, 1..100, each one Hub knows in
//   that album (else refused, naming them); a delete: refused while a Hub
//   publication in draft, approved or submitting would fill the album;
// - ONE command on the page's engine, under a create's switches, one attempt,
//   never sent again: the same ask again answers where it stands; at most one
//   delete of an album ever;
// - honest outcomes: after Fansly's answer (or a lost one) Hub reads for
//   itself (`publish.verify`, ../sync/fansly/publish/album-reads.ts): removed
//   only when its read of the whole album shows none of the cards, deleted only
//   when its read of the page's albums no longer lists the album; otherwise
//   unknown, with what a person checks;
// - Hub's knowledge follows those reads: they are journaled as the catalog's
//   own, so the album list marks a deleted album missing and a read of the
//   whole album that adds up marks the cards it did not see missing from it;
//   until then an album Fansly answered deleted is gone for Hub at once
//   (`findPageVaultAlbumRefs`: a vault-album publication of its title makes a
//   new one). The files (`creator_raw_media`) are never marked gone.

const MINUTE_MS = 60_000;
/** A removal or a delete goes within this long of the ask, or not at all (not_sent: ask again). */
export const VAULT_ALBUM_REMOVAL_SEND_WINDOW_MS = 30 * MINUTE_MS;
/** How long after Fansly's answer Hub waits for its own read before it says unknown (a late read still decides). */
export const VAULT_ALBUM_REMOVAL_CONFIRM_WAIT_MS = 30 * MINUTE_MS;
/** The minutely job asks the deciding reads of commands settled this long ago at most. */
const FOLLOW_WINDOW_MS = 35 * MINUTE_MS;

/** What a person checks when the outcome is unknown. */
export const VAULT_ALBUM_REMOVAL_CHECKS = {
  remove: "Hub does not know whether these cards left the album: a person opens the album on Fansly and looks for"
    + " them (stillInAlbum, when Hub could read the album, names the ones it still shows). Hub never sends this"
    + " removal again; the files stay in the vault either way.",
  delete: "Hub does not know whether Fansly deleted the album: a person opens the page's vault on Fansly and looks"
    + " for it. Hub never sends this delete again; the album's files stay in the vault either way.",
} as const;

export type VaultAlbumRemoveResult = AgentVaultAlbumRemoveResponse;
export type VaultAlbumDeleteResult = AgentVaultAlbumDeleteResponse;

export interface VaultAlbumRemovalPage {
  id: number;
  pageLabel: string;
}

export interface VaultAlbumRemovalOptions {
  now?: Date;
  /** Default `isFanslyWriteSendable`; integration tests pass their own. */
  isSendable?: (spec: FanslyWireId) => boolean;
}

function commandWire(command: FanslyWriteCommandRecord) {
  return {
    state: command.state, stateReason: command.stateReason,
    createdAt: command.createdAt.toISOString(), settledAt: command.settledAt?.toISOString() ?? null,
  };
}

/** The same cards, in any order. */
function sameCards(a: readonly string[] | null | undefined, b: readonly string[]): boolean {
  if (a == null || a.length !== b.length) return false;
  const asked = new Set(b);
  return a.every((ref) => asked.has(ref));
}

// ---------------------------------------------------------------------------
// Where a command stands (pure)
// ---------------------------------------------------------------------------

export interface VaultAlbumCommandStanding {
  outcome: "accepted" | "removed" | "deleted" | "unknown" | "rejected" | "not_sent";
  reason: string | null;
  /** A removal Hub read the album after: the cards asked that it still shows. */
  stillInAlbum: string[] | null;
  /** The read that decides it is not there yet: ask the page's engine for it. */
  askRead: boolean;
}

/**
 * Where a removal or a delete stands, from its command and the newest read
 * of its album after it (pure). Queued or on the wire: accepted. Fansly said
 * no: rejected; never left: not_sent. Answered, or ended unknown (a lost
 * answer is read like an answered one): only a read asked for after it
 * decides — a removal's whole album without any of the cards is removed, a
 * delete's album list without the album is deleted; anything else is
 * unknown. A read not there yet is asked for (accepted, or unknown for a lost
 * answer); none within 30 minutes of the answer is unknown, and a read that
 * comes later still decides.
 */
export function vaultAlbumCommandStanding(input: {
  command: Pick<FanslyWriteCommandRecord, "step" | "state" | "stateReason" | "settledAt" | "albumRemoval">;
  work: Pick<FanslyVerifyWorkFacts, "id" | "createdAt" | "closedAt" | "result"> | null;
  now: Date;
}): VaultAlbumCommandStanding {
  const { command, now } = input;
  const answer = (outcome: VaultAlbumCommandStanding["outcome"], reason: string | null, extra: Partial<VaultAlbumCommandStanding> = {}): VaultAlbumCommandStanding => ({
    outcome, reason, stillInAlbum: null, askRead: false, ...extra,
  });
  if (command.state === "queued" || command.state === "sending") return answer("accepted", `command_${command.state}`);
  if (command.state === "rejected") return answer("rejected", command.stateReason);
  if (command.state === "refused") return answer("not_sent", command.stateReason);
  const verb = command.step === "album_delete" ? "delete" : "remove";
  const lost = command.state === "unknown" ? `${verb}_${command.stateReason ?? "unknown"}` : null;
  const settledAt = command.settledAt ?? now;
  const late = now.getTime() - settledAt.getTime() > VAULT_ALBUM_REMOVAL_CONFIRM_WAIT_MS;
  const pending = (askRead: boolean) => (lost === null
    ? answer("accepted", `${verb}_answered_read_pending`, { askRead })
    : answer("unknown", `${lost}:read_pending`, { askRead }));
  const unconfirmed = (why: string) => answer("unknown", lost === null ? `${verb}_unconfirmed_${why}` : `${lost}:${why}`);
  // Only a read asked for after the command ended says anything of it.
  const fresh = input.work !== null && input.work.createdAt.getTime() > settledAt.getTime() ? input.work : null;
  if (fresh === null) return late ? unconfirmed("read_failed") : pending(true);
  if (fresh.closedAt === null) return late ? unconfirmed("read_failed") : pending(false);
  const reads = parseAlbumReads(fresh.result);
  if (reads === null) return late ? unconfirmed("read_failed") : pending(true);
  if (reads.gaveUp !== undefined) return unconfirmed(`read_${reads.gaveUp}`);
  if (reads.failed !== undefined) return unconfirmed(`read_${reads.failed}`);
  if (reads.listing === undefined) return unconfirmed("read_failed");
  if (command.step === "album_delete") {
    if (!reads.listing.listed) return answer("deleted", "deleted_confirmed_by_read");
    return answer("unknown", lost === null ? "delete_still_listed" : `${lost}:still_listed`);
  }
  if (!reads.listing.listed) return unconfirmed("album_not_listed");
  if (reads.ended !== true) return unconfirmed("read_failed");
  const shown = new Set(reads.cards ?? []);
  const still = (command.albumRemoval?.mediaRefs ?? []).filter((ref) => shown.has(ref));
  if (still.length === 0) return answer("removed", "removed_confirmed_by_read");
  return answer("unknown", lost === null ? `still_in_album:${still.length}` : `${lost}:still_in_album:${still.length}`, { stillInAlbum: still });
}

/** Where a command stands now; the deciding read asked for when it is not there yet (reads only: nothing is sent again). */
async function standingNow(app: AppContext, command: FanslyWriteCommandRecord, now: Date): Promise<VaultAlbumCommandStanding & { askedRead: boolean }> {
  const settled = command.state === "answered" || command.state === "unknown";
  const work = settled ? await getLatestFanslyAlbumVerifyWork(app.db, { pageId: command.pageId, commandId: command.id }) : null;
  const standing = vaultAlbumCommandStanding({ command, work, now });
  const askedRead = standing.askRead && await askAlbumVerifyRead(app, { pageId: command.pageId, commandId: command.id, now });
  return { ...standing, askedRead };
}

// ---------------------------------------------------------------------------
// Cards out of an album
// ---------------------------------------------------------------------------

export type RemovalDecision =
  /** Hub holds this very removal: answered from it, nothing sent. */
  | { kind: "repeat"; command: FanslyWriteCommandRecord }
  | { kind: "refused"; reason: string }
  | { kind: "go" };

/**
 * Whether a removal of `mediaRefs` from the album may go now, by its removals
 * newest first (`listFanslyAlbumRemovalCommands`): one under way answers the
 * same ask and refuses another beside it; the same cards whose removal ended
 * unknown are never sent again (answered from it), nor are those of the
 * album's latest removal Fansly answered (Hub's read after it says where it
 * stands); other cards go.
 */
export function decideVaultAlbumRemoval(input: { commands: readonly FanslyWriteCommandRecord[]; mediaRefs: readonly string[] }): RemovalDecision {
  const live = input.commands.filter((command) => command.state !== "refused");
  const latest = live[0] ?? null;
  if (latest === null) return { kind: "go" };
  const same = (command: FanslyWriteCommandRecord) => sameCards(command.albumRemoval?.mediaRefs, input.mediaRefs);
  if (latest.state === "queued" || latest.state === "sending") return same(latest) ? { kind: "repeat", command: latest } : { kind: "refused", reason: "remove_in_progress" };
  const lost = live.find((command) => command.state === "unknown" && same(command));
  if (lost !== undefined) return { kind: "repeat", command: lost };
  if (latest.state === "answered" && same(latest)) return { kind: "repeat", command: latest };
  return { kind: "go" };
}

async function removalAnswer(app: AppContext, page: VaultAlbumRemovalPage, command: FanslyWriteCommandRecord, now: Date, repeat: boolean): Promise<VaultAlbumRemoveResult> {
  const standing = await standingNow(app, command, now);
  const outcome = standing.outcome === "deleted" ? "unknown" : standing.outcome;
  return {
    pageLabel: page.pageLabel,
    albumRef: command.albumRemoval?.albumRef ?? null,
    albumTitle: command.albumRemoval?.albumTitle ?? null,
    mediaRefs: command.albumRemoval?.mediaRefs ?? [],
    outcome,
    reason: standing.reason,
    repeat,
    commandId: command.id,
    command: commandWire(command),
    albums: null,
    notInAlbum: null,
    stillInAlbum: standing.stillInAlbum,
    check: outcome === "unknown" ? VAULT_ALBUM_REMOVAL_CHECKS.remove : null,
  };
}

/**
 * Take `mediaRefs` (media ids) out of a Fansly vault album of the page
 * (`asked`: its exact title now or its id). Refused before anything is queued
 * unless the album is one Hub knows, named once, every card is one Hub knows
 * in it, and every switch of a create is on.
 */
export async function removeVaultAlbumCards(app: AppContext, input: {
  page: VaultAlbumRemovalPage;
  asked: AlbumAsked;
  mediaRefs: readonly string[];
} & VaultAlbumRemovalOptions): Promise<VaultAlbumRemoveResult> {
  const { page } = input;
  const now = input.now ?? new Date();
  const isSendable = input.isSendable ?? isFanslyWriteSendable;
  // Each card once, in the order asked.
  const mediaRefs = [...new Set(input.mediaRefs)];
  const refused = (reason: string, fields: Partial<VaultAlbumRemoveResult> = {}): VaultAlbumRemoveResult => ({
    pageLabel: page.pageLabel, albumRef: null, albumTitle: null, mediaRefs,
    outcome: "refused", reason, repeat: false, commandId: null, command: null, albums: null, notInAlbum: null, stillInAlbum: null, check: null,
    ...fields,
  });

  const albums = await listPageFanslyVaultAlbums(app.db, page.id);
  const found = findRenameAlbum(albums, input.asked);
  if (!found.ok) return refused(found.reason, { albums: found.albums?.map((album) => ({ albumRef: album.albumRef, title: album.title })) ?? null });
  const { album } = found;
  const known = { albumRef: album.albumRef, albumTitle: album.title };
  const commands = await listFanslyAlbumRemovalCommands(app.db, { pageId: page.id, step: "album_media_remove", albumRef: album.albumRef, limit: 20 });
  const decision = decideVaultAlbumRemoval({ commands, mediaRefs });
  if (decision.kind === "repeat") return removalAnswer(app, page, decision.command, now, true);
  if (decision.kind === "refused") return refused(decision.reason, known);
  const members = new Set(await listPageVaultAlbumMediaRefs(app.db, { pageId: page.id, albumRef: album.albumRef }));
  const notInAlbum = mediaRefs.filter((ref) => !members.has(ref));
  if (notInAlbum.length > 0) return refused("media_not_in_album", { ...known, notInAlbum });
  if (!isSendable("publish.vault_album_media_remove")) return refused("route_unverified", known);
  return enqueueRemoval(app, { page, step: "album_media_remove", album, mediaRefs, now, isSendable }, {
    refused: (reason) => refused(reason, known),
    answered: (command, repeat) => removalAnswer(app, page, command, now, repeat),
    sameAsk: (command) => sameCards(command.albumRemoval?.mediaRefs, mediaRefs),
    busy: "remove_in_progress",
  });
}

/** A removal by its command's id, on this page; null: no removal of that id there. */
export async function vaultAlbumRemovalById(app: AppContext, input: { page: VaultAlbumRemovalPage; commandId: number; now?: Date }): Promise<VaultAlbumRemoveResult | null> {
  const command = await getFanslyWriteCommand(app.db, input.commandId);
  if (command === null || command.pageId !== input.page.id || command.step !== "album_media_remove") return null;
  return removalAnswer(app, input.page, command, input.now ?? new Date(), true);
}

// ---------------------------------------------------------------------------
// An album deleted
// ---------------------------------------------------------------------------

async function deleteAnswer(app: AppContext, page: VaultAlbumRemovalPage, command: FanslyWriteCommandRecord, now: Date, repeat: boolean): Promise<VaultAlbumDeleteResult> {
  const standing = await standingNow(app, command, now);
  const outcome = standing.outcome === "removed" ? "unknown" : standing.outcome;
  return {
    pageLabel: page.pageLabel,
    albumRef: command.albumRemoval?.albumRef ?? null,
    albumTitle: command.albumRemoval?.albumTitle ?? null,
    outcome,
    reason: standing.reason,
    repeat,
    commandId: command.id,
    command: commandWire(command),
    albums: null,
    publications: null,
    check: outcome === "unknown" ? VAULT_ALBUM_REMOVAL_CHECKS.delete : null,
  };
}

/**
 * The page's delete Hub already holds for the album asked (any end but a
 * refusal: one delete of an album ever). By its id; by a title, the one
 * delete of an album of that title Hub no longer lists — a deleted album is
 * gone from the albums Hub knows, so its title finds it only here.
 */
export function storedDeleteOf(
  commands: readonly FanslyWriteCommandRecord[],
  albums: readonly PageFanslyVaultAlbum[],
  asked: AlbumAsked,
): FanslyWriteCommandRecord | null {
  const live = commands.filter((command) => command.state !== "refused" && command.albumRemoval != null);
  if ("albumRef" in asked) return live.find((command) => command.albumRemoval!.albumRef === asked.albumRef) ?? null;
  const title = albumTitleCore(asked.title);
  const listed = new Set(albums.map((album) => album.albumRef));
  const named = live.filter((command) => !listed.has(command.albumRemoval!.albumRef) && albumTitleCore(command.albumRemoval!.albumTitle) === title);
  const refs = new Set(named.map((command) => command.albumRemoval!.albumRef));
  return refs.size === 1 ? named[0]! : null;
}

/**
 * Delete a Fansly vault album of the page (`asked`: its exact title now or its
 * id); its files stay in the vault. Refused before anything is queued unless
 * the album is one Hub knows, named once, no Hub publication in draft,
 * approved or submitting would fill it, and every switch of a create is on.
 */
export async function deleteVaultAlbum(app: AppContext, input: {
  page: VaultAlbumRemovalPage;
  asked: AlbumAsked;
} & VaultAlbumRemovalOptions): Promise<VaultAlbumDeleteResult> {
  const { page } = input;
  const now = input.now ?? new Date();
  const isSendable = input.isSendable ?? isFanslyWriteSendable;
  const refused = (reason: string, fields: Partial<VaultAlbumDeleteResult> = {}): VaultAlbumDeleteResult => ({
    pageLabel: page.pageLabel, albumRef: null, albumTitle: null,
    outcome: "refused", reason, repeat: false, commandId: null, command: null, albums: null, publications: null, check: null,
    ...fields,
  });

  const [albums, deletes] = await Promise.all([
    listPageFanslyVaultAlbums(app.db, page.id),
    listFanslyAlbumRemovalCommands(app.db, { pageId: page.id, step: "album_delete", limit: 200 }),
  ]);
  // One delete of an album ever: asked again, it answers where that one stands.
  const stored = storedDeleteOf(deletes, albums, input.asked);
  if (stored !== null) return deleteAnswer(app, page, stored, now, true);
  const found = findRenameAlbum(albums, input.asked);
  if (!found.ok) return refused(found.reason, { albums: found.albums?.map((album) => ({ albumRef: album.albumRef, title: album.title })) ?? null });
  const { album } = found;
  const known = { albumRef: album.albumRef, albumTitle: album.title };
  const core = albumTitleCore(album.title);
  const filling = await listPublicationsOfVaultAlbum(app.db, { pageId: page.id, albumRef: album.albumRef, title: core === "" ? null : core });
  if (filling.length > 0) return refused("album_in_use", { ...known, publications: filling });
  if (!isSendable("publish.vault_album_delete")) return refused("route_unverified", known);
  return enqueueRemoval(app, { page, step: "album_delete", album, mediaRefs: null, now, isSendable }, {
    refused: (reason) => refused(reason, known),
    answered: (command, repeat) => deleteAnswer(app, page, command, now, repeat),
    sameAsk: () => true,
    busy: "delete_in_progress",
  });
}

/** A delete by its command's id, on this page; null: no delete of that id there. */
export async function vaultAlbumDeleteById(app: AppContext, input: { page: VaultAlbumRemovalPage; commandId: number; now?: Date }): Promise<VaultAlbumDeleteResult | null> {
  const command = await getFanslyWriteCommand(app.db, input.commandId);
  if (command === null || command.pageId !== input.page.id || command.step !== "album_delete") return null;
  return deleteAnswer(app, input.page, command, input.now ?? new Date(), true);
}

// ---------------------------------------------------------------------------
// The one command
// ---------------------------------------------------------------------------

async function enqueueRemoval<R>(
  app: AppContext,
  input: {
    page: VaultAlbumRemovalPage;
    step: FanslyAlbumRemovalStep;
    album: PageFanslyVaultAlbum;
    mediaRefs: string[] | null;
    now: Date;
    isSendable: (spec: FanslyWireId) => boolean;
  },
  answers: {
    refused: (reason: string) => R;
    answered: (command: FanslyWriteCommandRecord, repeat: boolean) => Promise<R>;
    /** Whether a command another ask queued a moment ago is this very ask. */
    sameAsk: (command: FanslyWriteCommandRecord) => boolean;
    busy: string;
  },
): Promise<R> {
  const { page, now } = input;
  const config = await loadEffectiveConfig(app.db, app.config);
  let queued: FanslyWriteCommandRecord | null;
  try {
    queued = await enqueueFanslyAlbumRemovalCommand(app.db, {
      pageId: page.id,
      step: input.step,
      // The title as Hub knew it, for the answer and the audit (the row keeps 500 characters of it).
      removal: { albumRef: input.album.albumRef, albumTitle: input.album.title === null ? null : truncateUtf16Safe(input.album.title, 500), mediaRefs: input.mediaRefs },
      notBefore: now, notAfter: new Date(now.getTime() + VAULT_ALBUM_REMOVAL_SEND_WINDOW_MS),
      config, now, isSendable: input.isSendable,
    });
  } catch (error) {
    // A switch said no before anything was written (publishing off, the page stopped, no engine).
    if (error instanceof FanslyWriteRefusedError) return answers.refused(error.reason);
    throw error;
  }
  if (queued === null) {
    // Another ask queued one for this album a moment ago: that one is the command.
    const [latest] = (await listFanslyAlbumRemovalCommands(app.db, { pageId: page.id, step: input.step, albumRef: input.album.albumRef, limit: 5 }))
      .filter((command) => command.state !== "refused");
    return latest === undefined || !answers.sameAsk(latest) ? answers.refused(answers.busy) : answers.answered(latest, true);
  }
  return answers.answered(queued, false);
}

// ---------------------------------------------------------------------------
// Following (the minutely job)
// ---------------------------------------------------------------------------

/**
 * One minute's share: for each removal or delete of a vault album that
 * Fansly answered (or that ended unknown) in the last 35 minutes, ask the
 * read that decides it, if it is not there yet. Reads only; the outcome is
 * worked out when the agent asks again.
 */
export async function followVaultAlbumCommands(app: AppContext, options: { now?: Date } = {}): Promise<{ followed: number; readsAsked: number }> {
  const now = options.now ?? new Date();
  const report = { followed: 0, readsAsked: 0 };
  for (const command of await listFanslyAlbumRemovalCommandsSettledSince(app.db, new Date(now.getTime() - FOLLOW_WINDOW_MS))) {
    report.followed += 1;
    if ((await standingNow(app, command, now)).askedRead) report.readsAsked += 1;
  }
  return report;
}
