import {
  countPagePublicationDispatchesSince,
  findPageVaultAlbumRefs,
  getFanslyWriteFileFacts,
  getPublication,
  getPublicationRevision,
  insertPublicationDispatch,
  listDueFanslyPublications,
  listFanslyUploadedMedia,
  listFanslyWriteCommandsOfDispatch,
  listSubmittingFanslyPublications,
  setPublicationVaultAlbumRef,
  transitionPublication,
  type Database,
  type FanslyWriteCommandRecord,
  type FanslyWritePriority,
  type FanslyWriteStep,
  type PublicationDispatchMode,
  type PublicationDispatchRecord,
  type PublicationRecord,
} from "@agency_hub_core/db";
import { FANSLY_PUBLISH_FACTS_VERIFIED, isFanslyWriteSendable, type FanslyWireId } from "@agency_hub_core/fansly";
import {
  PUBLICATION_BATCH_GAP_MINUTES,
  PUBLICATION_BATCH_SIZE,
  PUBLICATION_POST_NOW_LEAD_MINUTES,
  PUBLICATION_START_WINDOW_MINUTES,
  type AppConfig,
  type PublicationKind,
} from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { syncAlertFailureText } from "../sync/engine/errors.ts";
import { FANSLY_WRITE_STEP_ROUTES } from "../sync/fansly/publish/commands.ts";
import { FANSLY_SCHEDULE_LEAD_MS, fanslyAttachmentItem, fanslyMediaIdOf, parseApprovedForm, type ApprovedForm } from "../sync/fansly/publish/derive.ts";
import { enqueueFanslyWriteCommand, FanslyWriteRefusedError } from "../sync/fansly/publish/enqueue.ts";
import {
  FANSLY_STEP_MAX_REFUSALS,
  fanslyAlbumRead,
  fanslyCardName,
  fanslyRetryNotBefore,
  fanslyStepState,
  fanslyUploadFailed,
  fanslyUploadNext,
  sameCardName,
  SWITCH_REFUSAL,
  type FanslyAlbumCard,
  type FanslyUploadEnqueue,
  type FanslyUploadFile,
  type FanslyUploadSettle,
} from "../sync/fansly/publish/uploads.ts";
import { loadEffectiveConfigField } from "./effective-config.ts";
import { verifyApprovedPublication } from "./publications.ts";
import { vaultAlbumReason } from "./publications-vault-album-reason.ts";
import { ensureQueueCreated, type QueueCreationClient } from "./sync-queue.ts";

// Wall posts on Fansly (docs/plans/2026-10-23-wall-posts, plan PR 9): a
// continuous non-overlapping loop in the worker (`startFanslyPublishingLoop`)
// turns approved Fansly publications into the page's write commands — posts
// into Fansly's own schedule at once, however far ahead (owner 2026-12-01: no
// week held in Hub), five per page in a row and the next five 10 minutes
// later; a story at its time, never later than 30 minutes after it — and
// follows each one's chain to its status.
//
// A publication's create is ONE dispatch (`publication_dispatches`, platform
// fansly: the "once" of spec §8.1) and a chain of requests inside it, each a
// command of the page's engine (`fansly_write_commands`, PR 6) with its own
// single attempt: the account media its one vault file becomes (with who sees
// it and the price in mills) or the bundle of its several files (the contract
// §3: the site makes one whenever a post has more than one file), then the
// post (`scheduledFor`, `expiresAt`, its walls as the site picks them,
// `fypFlags`) or the story. A step is queued only once the
// one before it is answered — its request is derived from that answer (PR 6,
// `publish/derive.ts`). The loop runs every second while creates are active
// and every 5 seconds while idle/parked, under one session advisory lock so
// overlapping worker processes never duplicate a pass, with no minute-boundary
// gap. The pace of the requests themselves is the page's engine's: one sender,
// one request at a time, its pause between any two (`engine/pacer.ts`).
//
// The publication follows its commands exactly as OnlyFans follows its owner
// action: the post or story answered with its id → "scheduled" (a fresh read
// later says whether it went out); Fansly refused a step → "rejected"; the
// post's or story's own answer lost → "unknown" (never sent again, a person or
// a read decides, spec §8.2); a step before it lost or never sent → "missed":
// the post's request surely never left. A step a switch or a stop held back is
// queued again while its window lasts; the window passed → "missed".
//
// Nothing goes while a route is unverified (`FANSLY_VERIFIED_WRITE_ROUTES`,
// packages/fansly/src/wire/publish.ts — the contract of 2026-10-24 verified
// account media, bundles, the scheduled post, the story and the cancel): such
// a publication stays approved, no dispatch is written. A post goes only into
// Fansly's schedule: one sent now (`scheduledFor: 0`) is not captured, so a
// post closer to its time than `FANSLY_SCHEDULE_LEAD_MS` is missed, never sent
// now.
//
// A new file goes up first (plan PR 8, the contract §2), each its own chain of
// commands inside the dispatch (publish/uploads.ts): its upload's create, its
// parts — a PUT each to the storage the create named, all queued at once —
// its completion, then reads of the upload by its id until it is done
// (`status 6` and the media id) — the read that also settles a completion
// whose answer was lost. A part whose answer was lost goes again, the same
// bytes to the same URL, up to three tries (owner, 2026-11-03: S3 keeps the
// last PUT of a part); every request to Fansly itself goes once. A post's
// files go up one after another (the next file's create after the completion
// of the one before); their processing runs on. A file that failed is the
// post that never left — "missed" (or "rejected": Fansly refused it). A
// story's files go up ahead of it — its dispatch begins
// `FANSLY_STORY_UPLOAD_LEAD_MINUTES` before its time — and never inside its
// 30-minute window: the upload's requests end at its time.
//
// A vault album (0323, the contract §13) goes at its time, with no rush: its
// new files go up into the vault alone, a few at once as the site's own
// "Upload to Vault" (0347, `FANSLY_VAULT_FILES_IN_FLIGHT`), then into its
// album: the one its approval names; else the page's album with its title,
// looked for again right before one would be made (two with it: it stops);
// else one created. Whichever, it is recorded on the publication the moment
// it is known (audit, 2026-11-04), so every later step, and a draft sent again
// from it, fills that one album — never a second one made for it. A create
// whose answer was lost may have made one: "unknown", like a post's. Every
// file is added in one request, last first. A file that failed for itself
// goes without: the album gets the rest. Then the album is read back (0352,
// audit 2026-11-04) — its top, as many cards as were added, through the
// page's browser as every read — and each card that read shows named
// otherwise than its file (bytes Fansly had come back as their old media,
// under the old name) is renamed; one named right already is left. That
// done, it is compared with the approval: every file it was asked to hold,
// from the top in the approval's order, each card named as its file. As
// approved: "published", its reason naming the files that failed
// (`files_failed:<n>/<all>:<name>=<why>,…`). Anything else — a file it does
// not hold, a card out of its place, one left with another name, no read
// back — is "unknown", the reason saying what differs: a person looks at
// the album. Every file failed: as a post's.

export const PUBLICATIONS_FANSLY_QUEUE = "publications.fansly";

/** A story with new files begins this long before its time: its files go up
 *  in the background ahead of it, never inside its window (plan PR 8). */
export const FANSLY_STORY_UPLOAD_LEAD_MINUTES = 120;
export {
  FANSLY_PART_MAX_TRIES,
  FANSLY_STEP_MAX_REFUSALS,
  FANSLY_STEP_RETRY_GAP_MS,
  FANSLY_UPLOAD_STATUS_FAST_READS,
  FANSLY_UPLOAD_STATUS_GAP_MS,
  FANSLY_UPLOAD_STATUS_MAX_READS,
  FANSLY_UPLOAD_STATUS_SLOW_GAP_MS,
  fanslyRetryNotBefore,
  fanslyUploadStatusGapMs,
} from "../sync/fansly/publish/uploads.ts";
export type { FanslyUploadEnqueue } from "../sync/fansly/publish/uploads.ts";

/** A vault album's files whose bytes go up at once (owner, 2026-11-03: as the
 *  site's own "Upload to Vault", not all at once — the page's proxy is one):
 *  their parts in the page's storage lane, their requests to Fansly at its
 *  pause. A post's go one after another. */
export const FANSLY_VAULT_FILES_IN_FLIGHT = 3;
/** Cross-process session advisory lock for the continuous publishing loop
 *  (58230 is `PUBLICATION_PAGE_LOCK_NAMESPACE`, 58231 is file uploads). */
export const FANSLY_PUBLISHING_LOOP_LOCK_NS = 58_232;
export const FANSLY_PUBLISHING_LOOP_LOCK_KEY = 1;
/** Continuous publishing loop cadence: 1 s when creates are active, 5 s idle. */
export const FANSLY_PUBLISHING_LOOP_ACTIVE_MS = 1_000;
export const FANSLY_PUBLISHING_LOOP_IDLE_MS = 5_000;
/** Shutdown waits at most this long for an in-flight pass. */
export const FANSLY_PUBLISHING_LOOP_STOP_WAIT_MS = 15_000;
/** A vault album's whole chain — its files' uploads too — ends this long
 *  after its time (0323): big files through the page's proxy take a while,
 *  and nothing waits on the minute. */
export const FANSLY_VAULT_ALBUM_WINDOW_MINUTES = 12 * 60;

const MINUTE_MS = 60_000;

/** The requests of a new file's upload (plan PR 8). */
const FANSLY_UPLOAD_STEPS: readonly FanslyWriteStep[] = ["upload_create", "upload_part", "upload_complete", "upload_status"];

export async function ensurePublicationsFanslyQueue(boss: QueueCreationClient, createdQueues?: Set<string>) {
  await ensureQueueCreated(boss, PUBLICATIONS_FANSLY_QUEUE, { policy: "exclusive" }, createdQueues);
}

export async function ensurePublicationsFanslySchedule(boss: QueueCreationClient) {
  if (!boss.schedule) return;
  await boss.schedule(PUBLICATIONS_FANSLY_QUEUE, "* * * * *", null, { tz: "UTC" });
}

// ---------------------------------------------------------------------------
// The chain and its windows (pure)
// ---------------------------------------------------------------------------

/** One request of a create's chain: its step and item. */
export interface FanslyChainStep {
  step: FanslyWriteStep;
  item: string;
}

/**
 * The requests of a publication's create, in order (spec §5, the contract
 * §3), once its new files are up (`fanslyUploadItems`): each attachment with
 * files (the post's own, then the extra ones, §12.2) becomes account media
 * when it is one file (with its preview), one bundle when it is several, then
 * the post or the story. A post without files is the post alone. Null: a
 * medium of the form is neither a vault media nor an uploaded file it names
 * whole.
 */
export function fanslyCreateChain(form: Pick<ApprovedForm, "kind" | "media" | "extraAttachments"> & { albumRef?: string | null }): FanslyChainStep[] | null {
  if (fanslyUploadItems(form) === null) return null;
  if (form.kind === "story") return [{ step: "account_media", item: "" }, { step: "story", item: "" }];
  // A vault album (0323): its album made when the approval names none, then
  // every file added to it in one request.
  if (form.kind === "vault_album") {
    return (form.albumRef ?? null) === null ? [{ step: "album_create", item: "" }, { step: "album_media", item: "" }] : [{ step: "album_media", item: "" }];
  }
  const chain: FanslyChainStep[] = [];
  for (const attachment of [0, ...form.extraAttachments.map((extra) => extra.attachment).sort((a, b) => a - b)]) {
    const files = form.media.filter((media) => media.role === "media" && media.attachment === attachment).length;
    if (files === 0) continue;
    chain.push({ step: files > 1 ? "account_media_bundle" : "account_media", item: fanslyAttachmentItem(attachment) });
  }
  return [...chain, { step: "post", item: "" }];
}

/** The new files of a create, uploaded first, in the form's order (`media:N`,
 *  `preview:N`); null: a medium the form does not name whole. Bytes the
 *  page's account already has (`onAccount`, by sha256) are the media they
 *  became and go up no more (the contract §12.7) — unless this dispatch
 *  already began their upload (`begun`, by item). */
export function fanslyUploadItems(
  form: Pick<ApprovedForm, "media">,
  onAccount: ReadonlySet<string> = new Set(),
  begun: ReadonlySet<string> = new Set(),
): string[] | null {
  const items: string[] = [];
  for (const media of form.media) {
    if (media.source === "vault") {
      if (media.mediaRef === null) return null;
      continue;
    }
    if (media.fileId === null || media.fileSha256 === null) return null;
    const item = `${media.role}:${media.position}`;
    if (onAccount.has(media.fileSha256) && !begun.has(item)) continue;
    items.push(item);
  }
  return items;
}

/** The sha256 of a form's new files, to ask which the page's account already has. */
function fileSha256s(form: Pick<ApprovedForm, "media">): string[] {
  return form.media.flatMap((media) => (media.source === "file" && media.fileSha256 !== null ? [media.fileSha256] : []));
}

export type FanslyDispatchPlan =
  | { action: "send"; mode: PublicationDispatchMode }
  | { action: "wait" }
  /** `too_close_to_schedule`: a post whose time came closer than the
   *  schedule's lead, never sent now (the contract §10). */
  | { action: "missed"; reason: "window_passed" | "too_close_to_schedule" };

/**
 * How a due publication goes out at `now` (as on OnlyFans, plan PR 4b): a story
 * at its time, within the start window; a post into Fansly's schedule at once,
 * however far ahead its time is (owner 2026-12-01). A post sent right now (its time minutes away or just passed) is not captured (the
 * contract §10): until it is, a post goes into the schedule only while its
 * time is at least `FANSLY_SCHEDULE_LEAD_MS` ahead, and is missed after —
 * never sent now. Past the window it is missed: it never goes out late.
 */
export function fanslyDispatchPlan(input: { kind: PublicationKind; publishAt: Date; now: Date; immediatePost?: boolean; uploads?: boolean }): FanslyDispatchPlan {
  const untilMs = input.publishAt.getTime() - input.now.getTime();
  // A vault album at its time, any time within its long window (0323).
  if (input.kind === "vault_album") {
    if (untilMs > 0) return { action: "wait" };
    return -untilMs > FANSLY_VAULT_ALBUM_WINDOW_MINUTES * MINUTE_MS ? { action: "missed", reason: "window_passed" } : { action: "send", mode: "vault" };
  }
  if (-untilMs > PUBLICATION_START_WINDOW_MINUTES * MINUTE_MS) return { action: "missed", reason: "window_passed" };
  if (input.kind === "story" && input.uploads === true) {
    // Its files go up ahead of it, never inside its window (plan PR 8).
    if (untilMs > FANSLY_STORY_UPLOAD_LEAD_MINUTES * MINUTE_MS) return { action: "wait" };
    return untilMs > 0 ? { action: "send", mode: "story" } : { action: "missed", reason: "window_passed" };
  }
  if (input.kind === "story") return untilMs > 0 ? { action: "wait" } : { action: "send", mode: "story" };
  if (!(input.immediatePost ?? FANSLY_PUBLISH_FACTS_VERIFIED.immediatePost)) {
    return untilMs > FANSLY_SCHEDULE_LEAD_MS ? { action: "send", mode: "scheduled" } : { action: "missed", reason: "too_close_to_schedule" };
  }
  return { action: "send", mode: untilMs <= PUBLICATION_POST_NOW_LEAD_MINUTES * MINUTE_MS ? "now" : "scheduled" };
}

/**
 * The window every request of a create is sent in, and its priority (spec
 * §3.5, §8.3): a story's chain is urgent and ends 30 minutes after its time;
 * a post sent now ends there too; a post into Fansly's schedule carries its
 * time as `scheduledFor`, which must stay well ahead — its chain ends
 * `FANSLY_SCHEDULE_LEAD_MS` before it.
 */
export function fanslyCommandWindow(mode: PublicationDispatchMode, publishAt: Date): { notAfter: Date; priority: FanslyWritePriority } {
  if (mode === "vault") return { notAfter: new Date(publishAt.getTime() + FANSLY_VAULT_ALBUM_WINDOW_MINUTES * MINUTE_MS), priority: "background" };
  if (mode === "scheduled") return { notAfter: new Date(publishAt.getTime() - FANSLY_SCHEDULE_LEAD_MS), priority: "background" };
  const notAfter = new Date(publishAt.getTime() + PUBLICATION_START_WINDOW_MINUTES * MINUTE_MS);
  return { notAfter, priority: mode === "story" ? "urgent" : "background" };
}

/**
 * The window an upload's requests are sent in (plan PR 8): a story's end at
 * its time — its files go up before its window, never in it; a post's are its
 * chain's. Always in the background.
 */
export function fanslyUploadWindow(mode: PublicationDispatchMode, publishAt: Date): { notAfter: Date; priority: FanslyWritePriority } {
  if (mode === "story") return { notAfter: publishAt, priority: "background" };
  return { notAfter: fanslyCommandWindow(mode, publishAt).notAfter, priority: "background" };
}

export type FanslyCreateNext =
  /** Queue this step (the first, the one after an answered step, or again
   *  after a switch held it back). `notBefore`: a step refused before goes
   *  again no sooner than then (`FANSLY_STEP_RETRY_GAP_MS`). */
  | { kind: "enqueue"; step: FanslyWriteStep; item: string; notBefore?: Date }
  /** Queue these requests of the new files' uploads (`notBefore`: not
   *  before then; null: now). */
  | { kind: "enqueue_uploads"; items: FanslyUploadEnqueue[] }
  /** A step is queued or on the wire. */
  | { kind: "in_flight" }
  | {
    kind: "settle";
    to: "scheduled" | "published" | "rejected" | "unknown" | "missed";
    reason: string | null;
    platformPostRef: string | null;
    /** A vault album's album, as its last step answered (0323). */
    vaultAlbumRef?: string;
  };

function answeredId(command: FanslyWriteCommandRecord): string | null {
  const value = command.step === "story" ? command.result?.storyId : command.result?.postId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

type Settle = Extract<FanslyCreateNext, { kind: "settle" }>;

const missed = (reason: string): Settle => ({ kind: "settle", to: "missed", reason: reason.slice(0, 300), platformPostRef: null });
const settleOf = (settle: FanslyUploadSettle): Settle => ({ kind: "settle", to: settle.to, reason: settle.reason, platformPostRef: null });

/** A card of a vault album as its approval has it (0352): its file's item,
 *  the media it is (null: not known — its file failed), and the name it
 *  should show (null: none to give — a vault media, a file without a name). */
export interface FanslyPackCard {
  item: string;
  mediaId: string | null;
  name: string | null;
}

/** A vault album's pack (0347): what its create goes by besides its chain. */
export interface FanslyPack {
  /** Files whose bytes go up at once (`FANSLY_VAULT_FILES_IN_FLIGHT`). */
  filesInFlight: number;
  /** The album's files, those already on the page's account and in its vault
   *  included: when every one failed, nothing is added. */
  members: number;
  /** A file's name by its item: the reason names the files by them. */
  names: ReadonlyMap<string, string>;
  /** The album's cards in the approval's order: the album read back is
   *  compared with them, and a card the read shows named otherwise than its
   *  file is renamed. */
  cards: readonly FanslyPackCard[];
}

/** The reason a vault album ends with, by its files' names: those that
 *  failed for themselves; then, as its read back showed it (0352), the files
 *  the album does not hold, the first card not where the approval puts it
 *  (its place from the top, 1 first, and the file due there), the cards left
 *  with another name — or why it could not be read back. Null: none. The
 *  builder is shared with OnlyFans albums (publications-vault-album-reason.ts). */
export function fanslyPackReason(input: {
  failures: ReadonlyArray<{ item: string; settle: FanslyUploadSettle }>;
  names: ReadonlyMap<string, string>;
  members: number;
  /** Items. */
  notRenamed: readonly string[];
  /** Items (or media ids) the album does not hold. */
  missing?: readonly string[];
  misplaced?: { position: number; item: string } | null;
  /** Why the album was not read back. */
  unread?: string | null;
}): string | null {
  return vaultAlbumReason({
    failures: input.failures.map((failure) => ({ item: failure.item, why: failure.settle.reason })),
    names: input.names,
    members: input.members,
    notRenamed: input.notRenamed,
    ...(input.missing === undefined ? {} : { missing: input.missing }),
    ...(input.misplaced === undefined ? {} : { misplaced: input.misplaced }),
    ...(input.unread === undefined ? {} : { unread: input.unread }),
  });
}

/**
 * Where a create's chain stands, from its commands (every row of the dispatch,
 * refused ones too). One live row per step and item at most (the table's
 * unique index). The new files' uploads come first (`uploads`, within
 * `uploadNotAfter`), then the chain's steps.
 */
export function fanslyCreateNext(input: {
  chain: readonly FanslyChainStep[];
  commands: readonly FanslyWriteCommandRecord[];
  now: Date;
  notAfter: Date;
  uploads?: readonly string[];
  uploadNotAfter?: Date;
  /** A vault album's (0347): its files a few at once, one that failed goes
   *  without, its cards renamed. Absent: a post's — one file at a time, one
   *  that failed ends it. */
  pack?: FanslyPack;
  /** The files by item: their type and size pace the reads of their
   *  processing (`fanslyUploadStatusGapMs`). */
  files?: ReadonlyMap<string, FanslyUploadFile>;
}): FanslyCreateNext {
  const pack = input.pack;
  const items: FanslyUploadEnqueue[] = [];
  const failures: Array<{ item: string; settle: FanslyUploadSettle }> = [];
  let uploading = false;
  let bytesGoing = 0;
  // Once a step of the chain is queued or went, every file had ended before
  // it (done, or failed for itself): its uploads only name the files that
  // failed, for a vault album's reason. Nothing of them goes again, and the
  // clock — their window's end included — no longer settles a create whose
  // album may already hold its files (a failed file is failed whenever it is
  // read, so the window is read as never ending).
  const chainStarted = input.commands.some((command) => !FANSLY_UPLOAD_STEPS.includes(command.step) && command.state !== "refused");
  for (const item of input.uploads ?? []) {
    if (chainStarted) {
      const ended = fanslyUploadNext(item, input.commands, input.now, new Date(8.64e15), input.files?.get(item) ?? null);
      if (ended.kind === "failed") failures.push({ item, settle: ended.settle });
      continue;
    }
    const next = fanslyUploadNext(item, input.commands, input.now, input.uploadNotAfter ?? input.notAfter, input.files?.get(item) ?? null);
    if (next.kind === "window_passed") return missed(next.reason);
    if (next.kind === "failed") {
      // A post's file that failed: the post never left. A vault album's:
      // the album goes on without it.
      if (pack === undefined) return settleOf(next.settle);
      failures.push({ item, settle: next.settle });
      continue;
    }
    if (next.kind === "done") continue;
    items.push(...next.items);
    uploading = true;
    // Files whose bytes still go (create, parts, completion): a post's one at
    // a time — the next one's create after this one's completion —, a vault
    // album's a few at once.
    if (next.kind === "blocking") {
      bytesGoing += 1;
      if (bytesGoing >= (pack?.filesInFlight ?? 1)) break;
    }
  }
  if (!chainStarted && uploading) return items.length > 0 ? { kind: "enqueue_uploads", items } : { kind: "in_flight" };
  // Every file of the album failed: nothing to add, as a post's first failure.
  if (!chainStarted && pack !== undefined && failures.length > 0 && failures.length >= pack.members) return settleOf(failures[0]!.settle);
  for (const [index, { step, item }] of input.chain.entries()) {
    const last = index === input.chain.length - 1;
    const rows = input.commands.filter((command) => command.step === step && command.item === item);
    const live = rows.find((command) => command.state !== "refused");
    if (live !== undefined) {
      switch (live.state) {
        case "queued":
        case "sending":
          return { kind: "in_flight" };
        case "answered": {
          if (!last) continue;
          if (step === "album_media") {
            // The album holds every file that went up (0323): its cards
            // renamed, then done.
            const albumId = typeof live.result?.albumId === "string" && live.result.albumId !== "" ? live.result.albumId : null;
            return albumId === null
              ? { kind: "settle", to: "unknown", reason: `${step}:answer_without_album`, platformPostRef: null }
              : vaultAlbumDone(albumId, live, input, failures);
          }
          const ref = answeredId(live);
          // The apply answers a post or story only with its id: anything else
          // is no proof of what Fansly made of it.
          return ref === null
            ? { kind: "settle", to: "unknown", reason: `${step}:answer_without_id`, platformPostRef: null }
            : { kind: "settle", to: "scheduled", reason: null, platformPostRef: ref };
        }
        case "rejected":
          return { kind: "settle", to: "rejected", reason: `${step}:${live.stateReason ?? "rejected"}`, platformPostRef: null };
        case "unknown":
          // The post or story itself may have gone: a person or a read
          // decides. So may a vault album's album (audit, 2026-11-04): Hub
          // cannot tell whether it was made, and a send after would make
          // another. A step before the post: the post was never sent.
          return last || step === "album_create"
            ? { kind: "settle", to: "unknown", reason: `${step}:${live.stateReason ?? "unknown"}`, platformPostRef: null }
            : { kind: "settle", to: "missed", reason: `not_sent:${step}_unknown:${live.stateReason ?? "unknown"}`, platformPostRef: null };
        case "refused":
          break;
      }
    }
    // Nothing of this step is queued or went: queue it, unless its window
    // passed or it keeps being refused.
    if (rows.some((command) => command.stateReason === "window_passed") || input.now.getTime() >= input.notAfter.getTime()) {
      return { kind: "settle", to: "missed", reason: "window_passed", platformPostRef: null };
    }
    const counted = rows.filter((command) => !SWITCH_REFUSAL.test(command.stateReason ?? ""));
    if (counted.length >= FANSLY_STEP_MAX_REFUSALS) {
      return { kind: "settle", to: "missed", reason: `not_sent:${step}:${counted.at(-1)?.stateReason ?? "refused"}`.slice(0, 300), platformPostRef: null };
    }
    const retry = fanslyRetryNotBefore(rows, input.now);
    if (retry !== null && retry.getTime() >= input.notAfter.getTime()) {
      return { kind: "settle", to: "missed", reason: "window_passed", platformPostRef: null };
    }
    return retry === null ? { kind: "enqueue", step, item } : { kind: "enqueue", step, item, notBefore: retry };
  }
  return { kind: "in_flight" };
}

/** The media an album request asked the album to hold, as it sent them
 *  (last first); null: its request does not read. */
function mediaIdsAsked(added: FanslyWriteCommandRecord): string[] | null {
  try {
    const sent = JSON.parse(added.request?.body ?? "") as { mediaIds?: unknown };
    return Array.isArray(sent.mediaIds) && sent.mediaIds.every((id) => typeof id === "string") ? sent.mediaIds as string[] : null;
  } catch {
    return null;
  }
}

/**
 * A vault album whose media were added (0347): read back (0352, audit
 * 2026-11-04) — its top, as many cards as were added —, every card the read
 * shows named otherwise than its file renamed (each once, all queued at once;
 * one named right already is left as it is), then compared with the
 * approval: every file it was asked to hold, from the top in the approval's
 * order, each card named as its file. As approved: "published", the reason
 * naming the files that failed for themselves. Anything else — a file it does
 * not hold, a card out of its place, one left with another name, or no read
 * back at all — is not what the person approved: "unknown", the reason saying
 * what differs; a person looks at the album.
 */
function vaultAlbumDone(
  albumId: string,
  added: FanslyWriteCommandRecord,
  input: Pick<Parameters<typeof fanslyCreateNext>[0], "commands" | "now" | "notAfter" | "pack">,
  failures: ReadonlyArray<{ item: string; settle: FanslyUploadSettle }>,
): FanslyCreateNext {
  const names = input.pack?.names ?? new Map<string, string>();
  const members = input.pack?.members ?? 0;
  const cards = input.pack?.cards ?? [];
  const asked = mediaIdsAsked(added);
  if (asked === null) return { kind: "settle", to: "unknown", reason: "album_media:request_unreadable", platformPostRef: null, vaultAlbumRef: albumId };
  // The album shows the last added first: top first, the approval's order.
  const expected = [...asked].reverse();
  const read = fanslyAlbumRead(input.commands, expected.length, input.now, input.notAfter);
  switch (read.kind) {
    case "enqueue":
      return { kind: "enqueue_uploads", items: [{ step: "album_read", item: read.item, notBefore: read.notBefore }] };
    case "in_flight":
      return { kind: "in_flight" };
    case "failed":
      return {
        kind: "settle", to: "unknown", platformPostRef: null, vaultAlbumRef: albumId,
        reason: fanslyPackReason({ failures, names, members, notRenamed: [], unread: read.reason }),
      };
    case "done":
      break;
  }
  const shown = new Map<string, FanslyAlbumCard>();
  for (const card of read.cards) if (!shown.has(card.mediaId)) shown.set(card.mediaId, card);
  // The file's item of each media: the first of the approval's (a media
  // named twice is added once, where it first is).
  const itemOf = new Map<string, string>();
  for (const card of cards) if (card.mediaId !== null && !itemOf.has(card.mediaId)) itemOf.set(card.mediaId, card.item);
  const queue: FanslyUploadEnqueue[] = [];
  let pending = false;
  const notRenamed: string[] = [];
  for (const card of cards) {
    if (card.mediaId === null || card.name === null || itemOf.get(card.mediaId) !== card.item) continue;
    const now = shown.get(card.mediaId);
    // Not in the album: said below. Named right already: left as it is.
    if (now === undefined || (now.customFilename !== null && sameCardName(now.customFilename, card.name))) continue;
    const state = fanslyStepState("album_rename", card.item, input.commands, input.now, input.notAfter);
    switch (state.kind) {
      case "answered":
        continue;
      case "in_flight":
        pending = true;
        continue;
      case "enqueue":
        queue.push({ step: "album_rename", item: card.item, notBefore: state.notBefore });
        continue;
      case "unknown":
      case "failed":
      case "window_passed":
        notRenamed.push(card.item);
        continue;
    }
  }
  if (queue.length > 0) return { kind: "enqueue_uploads", items: queue };
  if (pending) return { kind: "in_flight" };
  const missing = expected.filter((mediaId) => !shown.has(mediaId)).map((mediaId) => itemOf.get(mediaId) ?? mediaId);
  const at = missing.length > 0 ? -1 : expected.findIndex((mediaId, index) => read.cards[index]?.mediaId !== mediaId);
  const misplaced = at < 0 ? null : { position: at + 1, item: itemOf.get(expected[at]!) ?? expected[at]! };
  const reason = fanslyPackReason({ failures, names, members, notRenamed, missing, misplaced });
  const asApproved = missing.length === 0 && misplaced === null && notRenamed.length === 0;
  return { kind: "settle", to: asApproved ? "published" : "unknown", reason, platformPostRef: null, vaultAlbumRef: albumId };
}

/** A create whose every live request waits for a later time (queued with a
 *  `notBefore` ahead, none on the wire): nothing of it moves before then.
 *  With `itsTime` (the publication's time), only a create waiting for that
 *  time: one waiting seconds for its next read or a retry still holds its
 *  page. */
export function fanslyParked(commands: readonly FanslyWriteCommandRecord[], now: Date, itsTime?: Date): boolean {
  if (itsTime !== undefined && itsTime.getTime() <= now.getTime()) return false;
  const live = commands.filter((command) => command.state === "queued" || command.state === "sending");
  return live.length > 0 && live.every((command) => command.state === "queued"
    && command.notBefore.getTime() > now.getTime()
    && (itsTime === undefined || command.notBefore.getTime() >= itsTime.getTime()));
}

/** The soonest a create's live requests may change (one on the wire or due:
 *  now; else the earliest `notBefore`); null: none is live. */
function liveWakeAt(commands: readonly FanslyWriteCommandRecord[], now: Date): Date | null {
  let at: number | null = null;
  for (const command of commands) {
    if (command.state !== "queued" && command.state !== "sending") continue;
    const when = command.state === "sending" ? now.getTime() : Math.max(command.notBefore.getTime(), now.getTime());
    at = at === null ? when : Math.min(at, when);
  }
  return at === null ? null : new Date(at);
}

function earlier(a: Date | null, b: Date | null): Date | null {
  if (a === null) return b;
  if (b === null) return a;
  return a.getTime() <= b.getTime() ? a : b;
}

// ---------------------------------------------------------------------------
// The tick and continuous loop
// ---------------------------------------------------------------------------

export interface FanslyPublishingReport {
  sending: boolean;
  /** Creates begun this pass (a dispatch and its first request). */
  dispatched: number;
  /** Later steps queued this pass. */
  queued: number;
  settled: number;
  missed: number;
  returnedToDraft: number;
  /** Due publications left approved because a route of their chain is not
   *  verified (`FANSLY_VERIFIED_WRITE_ROUTES`): nothing was written. */
  routesUnverified: number;
  /** Creates the enqueue's guard refused before anything was written. */
  refused: number;
  /** Soonest instant a submitting create may change (null: none active). */
  wakeAt: Date | null;
  /** Submitting Fansly creates seen or begun on this pass. */
  inFlight: number;
}

export interface FanslyPublishingOptions {
  now?: Date;
  /** Whether a route's contract is verified (default `isFanslyWriteSendable`,
   *  the one list); integration tests pass their own. */
  isSendable?: (spec: FanslyWireId) => boolean;
  /** Whether the pass may go on (the loop: not stopping, its lock still
   *  held); asked before each create it follows or begins. False: the pass
   *  ends where it is — never beginning a due create without every create in
   *  flight followed first. Absent: always. */
  shouldContinue?: () => boolean;
}

/** One pass: follow every create in flight (always), then begin the due ones (when the global switch is on). */
export async function runFanslyPublishingTick(app: AppContext, options: FanslyPublishingOptions = {}): Promise<FanslyPublishingReport> {
  const now = options.now ?? new Date();
  const isSendable = options.isSendable ?? isFanslyWriteSendable;
  const shouldContinue = options.shouldContinue ?? (() => true);
  const sending = await loadEffectiveConfigField(app.db, app.config, "publishingEnabled") === true;
  const config = { publishingEnabled: sending };
  const report: FanslyPublishingReport = {
    sending, dispatched: 0, queued: 0, settled: 0, missed: 0, returnedToDraft: 0, routesUnverified: 0, refused: 0,
    wakeAt: null, inFlight: 0,
  };

  // One create of a page at a time, as a person makes posts one after another
  // — but one only waiting for its time (a story whose files went up ahead)
  // holds nothing: an earlier one goes meanwhile.
  const { busyPages, wakeAt, inFlight } = await followAll(app, { now, config, isSendable }, report, shouldContinue);
  report.wakeAt = wakeAt;
  report.inFlight = inFlight;
  // A pass cut short while following leaves pages it never looked at out of
  // `busyPages`: nothing due begins on it.
  if (!sending || !shouldContinue()) return report;

  const due = await listDueFanslyPublications(app.db, {
    now,
    // A story with new files begins ahead of its time (its files go up first).
    storiesUntil: new Date(now.getTime() + FANSLY_STORY_UPLOAD_LEAD_MINUTES * MINUTE_MS),
  });
  for (const candidate of due) {
    if (!shouldContinue()) break;
    if (busyPages.has(candidate.pageId)) continue;
    try {
      const uploads = candidate.kind === "story" && candidate.publishAt.getTime() > now.getTime() ? await hasUploads(app, candidate.id) : undefined;
      const plan = fanslyDispatchPlan({ kind: candidate.kind, publishAt: candidate.publishAt, now, ...(uploads === undefined ? {} : { uploads }) });
      if (plan.action === "wait") continue;
      if (plan.action === "missed") {
        if (await transitionPublication(app.db, {
          id: candidate.id, from: "approved", to: "missed", actor: { kind: "hub" }, reason: plan.reason,
        })) report.missed += 1;
        continue;
      }
      const recent = await countPagePublicationDispatchesSince(app.db, candidate.pageId, new Date(now.getTime() - PUBLICATION_BATCH_GAP_MINUTES * MINUTE_MS));
      if (recent >= PUBLICATION_BATCH_SIZE) {
        busyPages.add(candidate.pageId);
        continue;
      }
      const result = await beginCreate(app, candidate.id, plan.mode, { kind: candidate.kind, publishAt: candidate.publishAt }, { now, config, isSendable }, report);
      if (result === "dispatched") {
        busyPages.add(candidate.pageId);
        report.inFlight += 1;
      }
    } catch (error) {
      // One publication that breaks holds its own page for this pass (it may
      // have begun a create before it broke), never the other pages' due ones.
      busyPages.add(candidate.pageId);
      app.logger?.error(
        { component: "publications_fansly", publicationId: candidate.id, pageId: candidate.pageId, err: syncAlertFailureText(error) },
        "publications: failed to begin Fansly create",
      );
    }
  }
  return report;
}

/** Next loop wait from a pass result: 1 s when active/progressing, clamped to
 *  1–5 s when a create wakes soon, 5 s when idle, parked, or lock-held. */
export function nextFanslyPublishingDelayMs(report: Pick<FanslyPublishingReport, "dispatched" | "queued" | "settled" | "wakeAt"> | null, now: Date): number {
  if (report === null) return FANSLY_PUBLISHING_LOOP_IDLE_MS;
  if (report.dispatched > 0 || report.queued > 0 || report.settled > 0) return FANSLY_PUBLISHING_LOOP_ACTIVE_MS;
  if (report.wakeAt === null) return FANSLY_PUBLISHING_LOOP_IDLE_MS;
  const remaining = report.wakeAt.getTime() - now.getTime();
  return Math.max(FANSLY_PUBLISHING_LOOP_ACTIVE_MS, Math.min(FANSLY_PUBLISHING_LOOP_IDLE_MS, remaining));
}

/**
 * `runFanslyPublishingTick` under one session-level advisory lock across
 * worker processes; returns null when another process holds the lock.
 */
export async function runFanslyPublishingTickExclusive(
  app: AppContext,
  options: FanslyPublishingOptions = {},
): Promise<FanslyPublishingReport | null> {
  const client = await app.pool.connect();
  let destroyClient = false;
  try {
    let acquired: boolean;
    try {
      const locked = await client.query<{ locked: boolean }>(
        "select pg_try_advisory_lock($1, $2) as locked",
        [FANSLY_PUBLISHING_LOOP_LOCK_NS, FANSLY_PUBLISHING_LOOP_LOCK_KEY],
      );
      acquired = locked.rows[0]?.locked === true;
    } catch (error) {
      destroyClient = true;
      throw error;
    }
    if (!acquired) return null;
    // The lock is the session's: a connection that ends or errors took it
    // along, and another process may take it now — the pass stops at once.
    let lockHeld = true;
    const lockLost = () => {
      lockHeld = false;
    };
    client.on("end", lockLost);
    client.on("error", lockLost);
    try {
      return await runFanslyPublishingTick(app, {
        ...options,
        shouldContinue: () => lockHeld && (options.shouldContinue?.() ?? true),
      });
    } finally {
      client.off("end", lockLost);
      client.off("error", lockLost);
      try {
        const unlocked = await client.query<{ unlocked: boolean }>(
          "select pg_advisory_unlock($1, $2) as unlocked",
          [FANSLY_PUBLISHING_LOOP_LOCK_NS, FANSLY_PUBLISHING_LOOP_LOCK_KEY],
        );
        destroyClient = unlocked.rows[0]?.unlocked !== true;
      } catch {
        destroyClient = true;
      }
    }
  } finally {
    client.release(destroyClient);
  }
}

/** Continuous non-overlapping publishing loop in `worker` (modeled on
 *  `ai-media-describe/loop.ts`): eliminates the minute-boundary `:55` gap. */
export function startFanslyPublishingLoop(
  app: AppContext,
  options: { isSendable?: (spec: FanslyWireId) => boolean } = {},
) {
  let stopped = false;
  let running: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const schedule = (delayMs: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      if (stopped || running !== null) return;
      let nextDelay = FANSLY_PUBLISHING_LOOP_IDLE_MS;
      running = runFanslyPublishingTickExclusive(app, { ...options, shouldContinue: () => !stopped })
        .then((report) => {
          nextDelay = nextFanslyPublishingDelayMs(report, new Date());
          if (
            report !== null
            && report.dispatched + report.queued + report.settled + report.missed + report.returnedToDraft + report.refused > 0
          ) {
            app.logger?.info({ component: "publications_fansly", ...report }, "publications: Fansly tick");
          }
        })
        .catch((error: unknown) => {
          nextDelay = FANSLY_PUBLISHING_LOOP_IDLE_MS;
          app.logger?.warn(
            { component: "publications_fansly", err: syncAlertFailureText(error) },
            "publications: Fansly publishing loop tick failed",
          );
        })
        .finally(() => {
          running = null;
          schedule(nextDelay);
        });
    }, delayMs);
    timer.unref?.();
  };

  schedule(0);

  return {
    async stop() {
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (running === null) return;
      // The pass stops at its next create (`shouldContinue`); waited for, at most so long.
      let wait: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          running,
          new Promise<void>((resolve) => {
            wait = setTimeout(resolve, FANSLY_PUBLISHING_LOOP_STOP_WAIT_MS);
            wait.unref?.();
          }),
        ]);
      } finally {
        if (wait !== null) clearTimeout(wait);
      }
    },
  };
}

/** Follow every create in flight: the pages one holds, and the soonest any of them may move. */
async function followAll(
  app: AppContext,
  ctx: TickContext,
  report: FanslyPublishingReport,
  shouldContinue: () => boolean,
): Promise<{ busyPages: Set<number>; wakeAt: Date | null; inFlight: number }> {
  const busyPages = new Set<number>();
  let wakeAt: Date | null = null;
  const submitting = await listSubmittingFanslyPublications(app.db);
  for (const item of submitting) {
    if (!shouldContinue()) break;
    try {
      const followed = await followCreate(app, item.publicationId, item.dispatch, ctx, report);
      if (followed.state === "in_flight") busyPages.add(item.pageId);
      wakeAt = earlier(wakeAt, followed.wakeAt);
    } catch (error) {
      // One broken dispatch holds its own page busy so nothing dispatches beside
      // it, without stalling other pages' creates.
      busyPages.add(item.pageId);
      app.logger?.error(
        { component: "publications_fansly", publicationId: item.publicationId, pageId: item.pageId, dispatchId: item.dispatch.id, err: syncAlertFailureText(error) },
        "publications: failed to follow Fansly create",
      );
    }
  }
  return { busyPages, wakeAt, inFlight: submitting.length };
}

/** When a create's own steps may go: a story's at its time (its files went
 *  up before), a post's now. */
function publishNotBefore(mode: PublicationDispatchMode, publishAt: Date, now: Date): Date {
  return mode === "story" && publishAt.getTime() > now.getTime() ? publishAt : now;
}

/** Whether an approved publication's form has new files to upload. */
async function hasUploads(app: AppContext, publicationId: number): Promise<boolean> {
  const record = await getPublication(app.db, publicationId);
  const revision = record?.approvedRevisionId == null ? null : await getPublicationRevision(app.db, record.approvedRevisionId);
  const form = revision === null ? null : parseApprovedForm(revision.form);
  return form !== null && (fanslyUploadItems(form)?.length ?? 0) > 0;
}

interface TickContext {
  now: Date;
  config: Pick<AppConfig, "publishingEnabled">;
  isSendable: (spec: FanslyWireId) => boolean;
}

class PublicationMovedError extends Error {}

/**
 * Begin one approved publication's create: what the person approved must
 * still be exactly what goes (spec §3.3); every route of its chain verified;
 * then, in one transaction, its dispatch, "submitting", and its first request
 * queued — or nothing at all.
 */
async function beginCreate(
  app: AppContext,
  publicationId: number,
  mode: PublicationDispatchMode,
  planned: { kind: PublicationKind; publishAt: Date },
  ctx: TickContext,
  report: FanslyPublishingReport,
): Promise<"dispatched" | "returned" | "unverified" | "refused" | "raced"> {
  const check = await verifyApprovedPublication(app.db, publicationId);
  if (!check.ok) {
    report.returnedToDraft += check.reason === "not_approved" ? 0 : 1;
    return "returned";
  }
  const record = check.record;
  // The mode was planned from the publication as listed: one edited and
  // approved again since (another time, another kind) is planned anew next minute.
  if (record.kind !== planned.kind || record.publishAt.getTime() !== planned.publishAt.getTime()) return "raced";
  const revisionId = record.approvedRevisionId as number;
  const revision = await getPublicationRevision(app.db, revisionId);
  const form = revision === null ? null : parseApprovedForm(revision.form);
  if (form === null) return "raced";
  const chain = fanslyCreateChain(form);
  const onAccount = new Set((await listFanslyUploadedMedia(app.db, record.pageId, fileSha256s(form))).map((media) => media.sha256));
  const uploads = fanslyUploadItems(form, onAccount);
  if (chain === null || uploads === null) {
    // A medium the form does not name whole: it never goes.
    if (await transitionPublication(app.db, {
      id: record.id, from: "approved", to: "draft", actor: { kind: "hub" }, clearApproval: true, reason: "approval_form_unreadable",
    })) report.returnedToDraft += 1;
    return "returned";
  }
  const steps = [...chain.map((link) => link.step), ...(uploads.length > 0 ? FANSLY_UPLOAD_STEPS : [])];
  if (!steps.every((step) => ctx.isSendable(FANSLY_WRITE_STEP_ROUTES[step]))) {
    report.routesUnverified += 1;
    return "unverified";
  }
  // The first request: the first file's upload, or the chain's first step.
  const window = uploads.length > 0 ? fanslyUploadWindow(mode, record.publishAt) : fanslyCommandWindow(mode, record.publishAt);
  let first: FanslyChainStep = uploads.length > 0 ? { step: "upload_create", item: uploads[0]! } : chain[0]!;
  const notBefore = uploads.length === 0 ? publishNotBefore(mode, record.publishAt, ctx.now) : ctx.now;
  if (ctx.now.getTime() >= window.notAfter.getTime()) return "raced";
  // A vault album with nothing to upload makes its album first — unless the
  // page has one with its title by now (audit, 2026-11-04).
  let foundAlbum: string | null = null;
  if (first.step === "album_create") {
    const album = await albumBeforeCreate(app.db, record.pageId, form);
    if (album.kind === "ambiguous") {
      if (await transitionPublication(app.db, {
        id: record.id, from: "approved", to: "missed", actor: { kind: "hub" }, reason: album.reason,
      })) report.missed += 1;
      return "returned";
    }
    if (album.kind === "found") {
      foundAlbum = album.albumRef;
      first = { step: "album_media", item: "" };
    }
  }
  const outcome = await app.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    const dispatch = await insertPublicationDispatch(tx, {
      publicationId: record.id, revisionId, kind: "create", platform: "fansly", ofapiActionIntentId: null, mode,
    });
    if (dispatch === null) return "raced" as const;
    if (!await transitionPublication(tx, { id: record.id, from: "approved", to: "submitting", actor: { kind: "hub" }, onlyIfRevisionId: revisionId })) {
      throw new PublicationMovedError();
    }
    if (foundAlbum !== null) await setPublicationVaultAlbumRef(tx, { id: record.id, albumRef: foundAlbum });
    await enqueueFanslyWriteCommand(tx, {
      dispatchId: dispatch.id, step: first.step, item: first.item, priority: window.priority,
      notBefore, notAfter: window.notAfter, config: ctx.config, now: ctx.now, isSendable: ctx.isSendable,
    });
    return "dispatched" as const;
  }).catch((error: unknown) => {
    // Cancelled or edited between the check and now, or the guard said no:
    // the transaction rolled back, nothing was written.
    if (error instanceof PublicationMovedError) return "raced" as const;
    if (error instanceof FanslyWriteRefusedError) return "refused" as const;
    throw error;
  });
  if (outcome === "dispatched") report.dispatched += 1;
  if (outcome === "refused") report.refused += 1;
  return outcome;
}

/** Where a create stands after it was followed: whether it holds its page
 *  (`in_flight`), and the soonest it may move (null: not before a switch is
 *  back on or a later minute). */
interface Followed {
  state: "in_flight" | "parked" | "settled";
  wakeAt: Date | null;
}

const SETTLED: Followed = { state: "settled", wakeAt: null };

/** Follow one create in flight: queue its next step, or settle the publication from its commands. */
async function followCreate(
  app: AppContext,
  publicationId: number,
  dispatch: PublicationDispatchRecord,
  ctx: TickContext,
  report: FanslyPublishingReport,
): Promise<Followed> {
  const record = await getPublication(app.db, publicationId);
  if (record === null || record.status !== "submitting") return SETTLED;
  const [revision, commands] = await Promise.all([
    getPublicationRevision(app.db, dispatch.revisionId),
    listFanslyWriteCommandsOfDispatch(app.db, dispatch.id),
  ]);
  const form = revision === null ? null : parseApprovedForm(revision.form);
  // A vault album's album, once known, is the one its chain fills: no create.
  const album = form?.kind === "vault_album" ? await vaultAlbumOf(app, record, form, commands) : null;
  const chain = form === null ? null : fanslyCreateChain(form.kind === "vault_album" ? { ...form, albumRef: album } : form);
  const uploaded = form === null ? [] : await listFanslyUploadedMedia(app.db, record.pageId, fileSha256s(form));
  const onAccount = new Set(uploaded.map((media) => media.sha256));
  const begun = new Set(commands.filter((command) => command.step === "upload_create" && command.state !== "refused").map((command) => command.item));
  const uploads = form === null ? null : fanslyUploadItems(form, onAccount, begun);
  const window = fanslyCommandWindow(dispatch.mode, record.publishAt);
  const uploadWindow = fanslyUploadWindow(dispatch.mode, record.publishAt);
  const facts = form === null ? null : await packFacts(app, form, commands, uploaded, uploads ?? [], ctx.now);
  const next: FanslyCreateNext = chain === null || uploads === null || facts === null
    // Never dispatched so: a request that may have left is a person's to
    // decide; none did — nothing went.
    ? commands.some((command) => command.state !== "queued" && command.state !== "refused")
      ? { kind: "settle", to: "unknown", reason: "approval_form_unreadable", platformPostRef: null }
      : { kind: "settle", to: "missed", reason: "not_sent:approval_form_unreadable", platformPostRef: null }
    : fanslyCreateNext({
      chain, commands, now: ctx.now, notAfter: window.notAfter, uploads, uploadNotAfter: uploadWindow.notAfter,
      files: facts.files, ...(facts.pack === null ? {} : { pack: facts.pack }),
    });
  if (next.kind === "in_flight") {
    return { state: fanslyParked(commands, ctx.now, record.publishAt) ? "parked" : "in_flight", wakeAt: liveWakeAt(commands, ctx.now) };
  }
  const queue = async (input: { step: FanslyWriteStep; item: string; notBefore: Date; window: { notAfter: Date; priority: FanslyWritePriority } }): Promise<"queued" | "held" | "window_passed"> => {
    try {
      const queued = await enqueueFanslyWriteCommand(app.db, {
        dispatchId: dispatch.id, step: input.step, item: input.item, priority: input.window.priority,
        notBefore: input.notBefore, notAfter: input.window.notAfter, config: ctx.config, now: ctx.now, isSendable: ctx.isSendable,
      });
      if (queued !== null) report.queued += 1;
      return "queued";
    } catch (error) {
      if (!(error instanceof FanslyWriteRefusedError)) throw error;
      // A switch is off or the page stopped: it waits inside its window.
      return error.reason === "window_passed" ? "window_passed" : "held";
    }
  };
  if (next.kind === "enqueue" && next.step === "album_create" && form !== null) {
    const album = await albumBeforeCreate(app.db, record.pageId, form);
    if (album.kind === "ambiguous") {
      await settle(app, record.id, missed(album.reason), report);
      return SETTLED;
    }
    if (album.kind === "found") {
      // Recorded: the next pass adds the files to it.
      await setPublicationVaultAlbumRef(app.db, { id: record.id, albumRef: album.albumRef });
      return { state: "in_flight", wakeAt: ctx.now };
    }
  }
  if (next.kind === "enqueue") {
    const own = publishNotBefore(dispatch.mode, record.publishAt, ctx.now);
    const notBefore = next.notBefore !== undefined && next.notBefore.getTime() > own.getTime() ? next.notBefore : own;
    const queued = await queue({ step: next.step, item: next.item, notBefore, window });
    // Let the next pass's pure state machine (`fanslyCreateNext` / `vaultAlbumDone`)
    // settle past `notAfter`, never forcing `missed` when writes may have landed.
    if (queued === "window_passed") return { state: "in_flight", wakeAt: window.notAfter };
    // Held by a switch: it waits for it, holding its page.
    if (queued === "held") return { state: "in_flight", wakeAt: null };
    // Only a create waiting for its own time lets its page go meanwhile.
    const parked = record.publishAt.getTime() > ctx.now.getTime() && notBefore.getTime() >= record.publishAt.getTime();
    return { state: parked ? "parked" : "in_flight", wakeAt: notBefore };
  }
  if (next.kind === "enqueue_uploads") {
    let wakeAt = liveWakeAt(commands, ctx.now);
    for (const item of next.items) {
      const notBefore = item.notBefore === null || item.notBefore < ctx.now ? ctx.now : item.notBefore;
      const queued = await queue({ step: item.step, item: item.item, notBefore, window: uploadWindow });
      if (queued === "window_passed") {
        wakeAt = earlier(wakeAt, uploadWindow.notAfter);
        break;
      }
      if (queued === "held") break;
      wakeAt = earlier(wakeAt, notBefore);
    }
    return { state: "in_flight", wakeAt };
  }
  await settle(app, record.id, next, report);
  return SETTLED;
}

type AlbumBeforeCreate = { kind: "none" } | { kind: "found"; albumRef: string } | { kind: "ambiguous"; reason: string };

/**
 * Right before a vault album's album would be made (audit, 2026-11-04): the
 * page may have one with its title by now — another publication of the page
 * recorded one, or the listing collected it. One: the files go there. More:
 * which one is not Hub's to guess — it stops and makes none. None: made.
 */
async function albumBeforeCreate(db: Database, pageId: number, form: Pick<ApprovedForm, "text">): Promise<AlbumBeforeCreate> {
  const found = await findPageVaultAlbumRefs(db, pageId, form.text.trim());
  if (found.length === 0) return { kind: "none" };
  if (found.length === 1) return { kind: "found", albumRef: found[0]! };
  return { kind: "ambiguous", reason: `not_sent:album_title_ambiguous:${found.length}:${found.join(",")}`.slice(0, 300) };
}

/**
 * A vault album's album as its send knows it (audit, 2026-11-04): the one its
 * approval names; else the one recorded on the publication (found before a
 * create, or made by it); else the one its create answered — recorded now,
 * before anything after it goes. Null: none yet, its create is next.
 */
async function vaultAlbumOf(
  app: AppContext,
  record: Pick<PublicationRecord, "id" | "vaultAlbumRef">,
  form: ApprovedForm,
  commands: readonly FanslyWriteCommandRecord[],
): Promise<string | null> {
  if (form.albumRef !== null) return form.albumRef;
  if (record.vaultAlbumRef !== null) return record.vaultAlbumRef;
  const created = commands.find((command) => command.step === "album_create" && command.state === "answered");
  const albumId = created?.result?.albumId;
  if (typeof albumId !== "string" || albumId === "") return null;
  await setPublicationVaultAlbumRef(app.db, { id: record.id, albumRef: albumId });
  return albumId;
}

/**
 * What a create goes by besides its chain: its files' type and size (the
 * pace of their reads), and — a vault album's (0347) — its pack: the files a
 * few at once, their names for the reason, the cards to rename.
 */
async function packFacts(
  app: AppContext,
  form: ApprovedForm,
  commands: readonly FanslyWriteCommandRecord[],
  uploaded: ReadonlyArray<{ sha256: string; mediaId: string; commandId: number }>,
  uploads: readonly string[],
  now: Date,
): Promise<{ files: Map<string, FanslyUploadFile>; pack: FanslyPack | null }> {
  const fileIds = form.media.flatMap((media) => (media.source === "file" && media.fileId !== null ? [media.fileId] : []));
  const facts = new Map((await getFanslyWriteFileFacts(app.db, fileIds)).map((file) => [file.id, file]));
  const files = new Map<string, FanslyUploadFile>();
  const names = new Map<string, string>();
  for (const media of form.media) {
    const item = `${media.role}:${media.position}`;
    // A vault media goes by its media id in a reason (0352: the album may not hold it).
    if (media.source === "vault" && media.mediaRef !== null) names.set(item, media.mediaRef);
    const file = media.fileId === null ? undefined : facts.get(media.fileId);
    if (file === undefined) continue;
    files.set(item, { mimeType: file.mimeType, byteSize: file.byteSize });
    const named = media.name ?? file.originalName;
    if (named !== null && named.trim() !== "") names.set(item, named.trim());
  }
  if (form.kind !== "vault_album") return { files, pack: null };
  const failed = new Set(uploads.filter((item) => fanslyUploadFailed(item, commands, now)));
  const uploadedMedia = new Map(uploaded.map((media) => [media.sha256, { mediaId: media.mediaId, commandId: media.commandId }]));
  // Each card as the approval has it: its media (as the album's request takes
  // it) and the name it should show — a file's, as the draft named it.
  const cards = form.media
    .filter((media) => media.role === "media")
    .sort((a, b) => a.position - b.position)
    .map((media): FanslyPackCard => {
      const item = `media:${media.position}`;
      const file = media.fileId === null ? undefined : facts.get(media.fileId);
      return {
        item,
        mediaId: failed.has(item) ? null : fanslyMediaIdOf(media, commands, uploadedMedia),
        name: media.source === "file" ? fanslyCardName(media.name ?? file?.originalName ?? null) : null,
      };
    });
  return { files, pack: { filesInFlight: FANSLY_VAULT_FILES_IN_FLIGHT, members: cards.length, names, cards } };
}

async function settle(
  app: AppContext,
  publicationId: number,
  next: Extract<FanslyCreateNext, { kind: "settle" }>,
  report: FanslyPublishingReport,
): Promise<"settled"> {
  const moved = await transitionPublication(app.db, {
    id: publicationId, from: "submitting", to: next.to, actor: { kind: "hub" }, reason: next.reason,
    ...(next.platformPostRef === null ? {} : { platformPostRef: next.platformPostRef }),
    ...(next.vaultAlbumRef === undefined ? {} : { vaultAlbumRef: next.vaultAlbumRef }),
  }).catch((error: unknown) => {
    // publications_page_platform_post_uidx: the id Fansly answered is already
    // another publication's. The publication waits for a person or a read.
    if ((error as { code?: string }).code !== "23505") throw error;
    return transitionPublication(app.db, {
      id: publicationId, from: "submitting", to: "unknown", actor: { kind: "hub" },
      reason: `answered_id_claimed:${next.platformPostRef ?? ""}`.slice(0, 300),
    });
  });
  if (moved) {
    report.settled += 1;
    if (next.to === "missed") report.missed += 1;
  }
  return "settled";
}
