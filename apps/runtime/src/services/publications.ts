import { createHash } from "node:crypto";

import type {
  PublicationContentBody,
  PublicationDetail,
  PublicationFinding,
  PublicationWire,
} from "@agency_hub_core/contracts";
import {
  findPageMediaRefs,
  findPageVaultAlbumRefs,
  getPagePublishingSettings,
  getPublication,
  getPublicationFiles,
  getPublicationPageFacts,
  getPublicationRevision,
  insertPublication,
  insertPublicationRevision,
  isPageVaultAlbum,
  listKeyIdsOfSameAgent,
  listPagePublishingSettings,
  listPublicationChanges,
  listPublicationPageTiers,
  listPublicationPageWalls,
  listPublicationQueueSnapshots,
  listPublications,
  listPublicationStatusEvents,
  lockPublicationPages,
  readPublicationDayVolume,
  readPublicationMediaHistory,
  setPublicationFindings,
  transitionPublication,
  updatePublicationContent,
  upsertPagePublishingSettings,
  type Database,
  type PagePublishingSettingsRecord,
  type PublicationActor,
  type PublicationChangeKey,
  type PublicationContent,
  type PublicationDayVolume,
  type PublicationExtraAttachment,
  type PublicationFileFacts,
  type PublicationMediaHistory,
  type PublicationMediaItem,
  type PublicationPageFacts,
  type PublicationRecord,
  type PublicationWallFacts,
} from "@agency_hub_core/db";
import {
  canTransitionPublication,
  FANSLY_FILE_UPLOAD_ENABLED,
  findForbiddenWords,
  millsFromInteger,
  millsToNumber,
  ONLYFANS_PAID_POSTS_ENABLED,
  ONLYFANS_UPLOAD_MAX_BYTES,
  PUBLICATION_FAR_FUTURE_WARNING_DAYS,
  PUBLICATION_MEDIA_MAX,
  PUBLICATION_PLATFORM_KINDS,
  PUBLICATION_VAULT_ALBUM_TITLE_MAX,
  PUBLICATION_VOLUME_USUAL_FLOOR_PER_DAY,
  PUBLICATION_VOLUME_WARNING_FACTOR,
  type ForbiddenWordRule,
  type PublicationStatus,
} from "@agency_hub_core/shared";

import { AppError, BadRequestError, NotFoundError } from "./errors.ts";
import { readModelForbiddenRules } from "./forbidden-words.ts";
import { OFAPI_LINK_UPLOAD_MAX_BYTES_DEFAULT } from "./ofapi-media-sources.ts";
import { onlyfansPostLock, pagePublishingLock, type OnlyfansSending } from "./publications-onlyfans-hold.ts";
import { canonicalJson } from "./signed-cursor.ts";

// Publications: wall posts and vault albums through Hub
// (docs/plans/2026-10-23-wall-posts). Agents and people draft, a person
// approves — or an agent whose key has approve:publications, on the owner's
// word in the chat (owner 2026-10-27) — Hub publishes (spec §2.5).
//
// Three rules this file holds:
// 1. A draft is checked on every save and again at approval (spec §8.1); a
//    blocking finding makes it unapprovable. The checks read facts in the
//    caller's transaction, so an approval sees the approvals made before it in
//    the same batch.
// 2. Approval freezes the whole publication — page, platform account, OnlyFans
//    binding generation, model, text, media (an uploaded file by its sha256),
//    price, times — into an immutable revision with a sha256 fingerprint
//    (spec §3.3). `verifyApprovedPublication` rebuilds it before any send; a
//    difference returns the publication to draft.
// 3. Approvals of one page run one at a time (an advisory lock per page), so
//    two approvals of the same file cannot both pass (spec §8.1 "Повтор").
//
// Nothing here talks to a platform.

const DAY_MS = 24 * 60 * 60 * 1000;

/** 409 with the machine code the screen and the agent branch on:
 * publication_version_conflict | publication_not_editable | publication_not_unknown | idempotency_mismatch
 * | publication_handed_to_platform. */
export class PublicationConflictError extends AppError {
  constructor(message: string, code: string) {
    super(message, 409, code);
  }
}

// ---------------------------------------------------------------------------
// The draft's shape (400) and its checks (findings)
// ---------------------------------------------------------------------------

/** Facts a draft is normalized against: the page, its walls and the uploaded files it names. */
export interface PublicationDraftContext {
  page: PublicationPageFacts;
  walls: readonly PublicationWallFacts[];
  files: ReadonlyMap<number, PublicationFileFacts>;
  /** A vault album's: the page's albums with its title (0323) — the ones
   *  Hub collected and the ones Hub made. */
  vaultAlbumRefs?: readonly string[];
  /** A vault album that names its album by id: whether that is one of the
   *  page's albums Hub knows (`isPageVaultAlbum`). */
  vaultAlbumKnown?: boolean;
}

/** The bytes of a Fansly post's text: the rest of its request (attachments,
 *  walls, permissions) fits in what is left of one frame. */
const FANSLY_TEXT_MAX_BYTES = 12_000;

/** The files of one attachment: `previews[i]` is `media[i]`'s, positions run on from `offset` across the post. */
function mediaItems(role: "media" | "preview", input: PublicationContentBody["media"], attachment = 0, offset = 0): PublicationMediaItem[] {
  return input.map((item, index) => item.source === "vault"
    ? { role, position: offset + index, source: "vault", platformMediaRef: item.mediaRef, fileId: null, attachment }
    : { role, position: offset + index, source: "file", platformMediaRef: null, fileId: item.fileId, attachment,
      ...(item.name === undefined ? {} : { name: item.name }) });
}

/**
 * The extra attachments of a Fansly post (the contract §12.2: one per
 * "Upload" window, each its own audience) and their files, numbered on from
 * the post's own; a 400 for one that cannot be.
 */
function extraAttachmentsOf(body: PublicationContentBody, offset: number): { extras: PublicationExtraAttachment[]; media: PublicationMediaItem[] } {
  const extras: PublicationExtraAttachment[] = [];
  const media: PublicationMediaItem[] = [];
  let next = offset;
  for (const [index, extra] of body.extraAttachments.entries()) {
    const attachment = index + 1;
    const priced = extra.priceMills !== null;
    const refuse = (why: string): never => {
      throw new BadRequestError(`extra attachment ${attachment}: ${why}`);
    };
    if (extra.access === "everyone" && (priced || extra.tierRefs.length > 0 || extra.subscribersOnly)) refuse("everyone's has no tiers or price");
    if (extra.access === "subscribers" && extra.subscribersOnly) refuse("only a paid one is for subscribers only");
    if (extra.access === "paid" && !priced) refuse("a paid one needs a price");
    if (extra.access === "paid" && !extra.subscribersOnly && extra.tierRefs.length > 0) refuse("tiers narrow a subscribers' one, or a paid one for subscribers only");
    if (!priced && extra.previews.length > 0) refuse("previews belong to one with a price");
    if (extra.previews.length > extra.media.length) refuse("a preview is a file's own: no more previews than files");
    media.push(...mediaItems("media", extra.media, attachment, next), ...mediaItems("preview", extra.previews, attachment, next));
    next += extra.media.length;
    extras.push({
      attachment,
      access: extra.access,
      tierRefs: [...new Set(extra.tierRefs)].sort(),
      priceMills: extra.priceMills === null ? null : millsFromInteger(extra.priceMills),
      subscribersOnly: extra.subscribersOnly,
    });
  }
  if (next > PUBLICATION_MEDIA_MAX) throw new BadRequestError(`a post has at most ${PUBLICATION_MEDIA_MAX} files in all its attachments`);
  return { extras, media };
}

function mediaKey(item: Pick<PublicationMediaItem, "source" | "platformMediaRef" | "fileId">): string {
  return item.source === "vault" ? `vault:${item.platformMediaRef}` : `file:${item.fileId}`;
}

/**
 * The body as a publication of this page, or a 400 for a shape the platform
 * cannot take. What depends on the page's data (its media, walls, tiers, the
 * price range, the history) is a finding instead, so a draft can be saved and
 * fixed later.
 */
export function normalizePublicationDraft(body: PublicationContentBody, context: PublicationDraftContext): PublicationContent {
  const { page } = context;
  const platformKinds: readonly string[] = PUBLICATION_PLATFORM_KINDS[page.platform as keyof typeof PUBLICATION_PLATFORM_KINDS] ?? [];
  if (!platformKinds.includes(body.kind)) {
    throw new BadRequestError(`${page.platform} pages cannot publish ${body.kind}`);
  }
  if (body.kind === "vault_album") return normalizeVaultAlbum(body, context);
  if ((body.vaultAlbumRef ?? null) !== null) throw new BadRequestError("only a vault album names an album");
  const publishAt = new Date(body.publishAt);
  const expiresAt = body.expiresAt === null ? null : new Date(body.expiresAt);
  if (expiresAt !== null && expiresAt.getTime() <= publishAt.getTime()) {
    throw new BadRequestError("expiresAt must be after publishAt");
  }
  if (body.media.length > PUBLICATION_MEDIA_MAX) throw new BadRequestError(`a post has at most ${PUBLICATION_MEDIA_MAX} files`);
  const media = mediaItems("media", body.media);
  const previews = mediaItems("preview", body.previews);
  if (previews.length > media.length) {
    throw new BadRequestError("a preview is a file's own: no more previews than files");
  }
  // A Fansly post goes as one request of at most one HTTP/2 frame
  // (FANSLY_WRITE_BODY_MAX_BYTES): its text keeps well inside it.
  if (page.platform === "fansly" && Buffer.byteLength(body.text, "utf8") > FANSLY_TEXT_MAX_BYTES) {
    throw new BadRequestError(`the text is too long for Fansly: at most ${FANSLY_TEXT_MAX_BYTES} bytes (an emoji takes 4)`);
  }
  if (body.extraAttachments.length > 0 && (page.platform !== "fansly" || body.kind === "story")) {
    throw new BadRequestError("extra attachments belong to a Fansly post");
  }
  const { extras, media: extraMedia } = extraAttachmentsOf(body, media.length);
  const isStory = body.kind === "story";
  const isPaid = body.kind === "paid_post";
  // A subscriber post with a price (Fansly): its subscribers see it free,
  // anyone else may buy it (the contract §3).
  const isBuyable = body.kind === "subscriber_post" && body.priceMills !== null;
  if (isStory && (media.length !== 1 || previews.length > 0)) {
    throw new BadRequestError("a story is exactly one file and has no previews");
  }
  if (isStory && (expiresAt !== null || body.wallRefs.length > 0 || body.tierRefs.length > 0)) {
    throw new BadRequestError("a story has no expiry, walls or tiers of its own");
  }
  if (!isPaid && !isBuyable && (previews.length > 0 || body.priceMills !== null)) {
    throw new BadRequestError("previews and a price belong to a paid post, or a subscriber post others may buy");
  }
  if (isPaid && (media.length === 0 || body.priceMills === null)) {
    throw new BadRequestError("a paid post needs at least one file and a price");
  }
  if (isBuyable && page.platform !== "fansly") {
    throw new BadRequestError("only a Fansly subscriber post may be bought by others");
  }
  if (isBuyable && media.length === 0) {
    throw new BadRequestError("a subscriber post others may buy needs at least one file");
  }
  if (!isStory && media.length === 0 && body.text.trim() === "") {
    throw new BadRequestError("a post needs text or a file");
  }
  // On Fansly only an attachment has an audience (the contract §3): a post's
  // text is seen by whoever sees the wall. A post for subscribers with no
  // file at all, or tiers with no file of its own, closes nothing.
  if (page.platform === "fansly" && body.kind === "subscriber_post" && media.length === 0
    && (body.extraAttachments.length === 0 || body.tierRefs.length > 0)) {
    throw new BadRequestError("a Fansly subscriber post needs at least one file of its own: its text alone is seen by whoever sees the wall");
  }
  if (page.platform === "onlyfans" && isStory && body.text.trim() !== "") {
    throw new BadRequestError("an OnlyFans story has no caption");
  }
  if (page.platform === "onlyfans" && expiresAt !== null) {
    // OnlyFans expires a post after whole days (1-30), counted from its publication.
    const days = (expiresAt.getTime() - publishAt.getTime()) / DAY_MS;
    if (!Number.isInteger(days) || days < 1 || days > 30) {
      throw new BadRequestError("an OnlyFans post expires after whole days, 1 to 30");
    }
  }
  if (page.platform !== "fansly" && (body.wallRefs.length > 0 || body.tierRefs.length > 0)) {
    throw new BadRequestError("walls and tiers exist on Fansly only");
  }
  if (page.platform !== "fansly" && (body.pinWallRefs.length > 0 || body.replyLock.length > 0 || body.subscribersOnly)) {
    throw new BadRequestError("pins, reply locks and paid posts for subscribers only exist on Fansly only");
  }
  if (isStory && (body.pinWallRefs.length > 0 || body.replyLock.length > 0)) {
    throw new BadRequestError("a story is neither pinned nor locked for replies");
  }
  if (body.subscribersOnly && !isPaid) {
    throw new BadRequestError("only a paid post is for subscribers only");
  }
  // A paid post for subscribers only: the subscribers of these tiers buy it
  // (the contract §12.3, subscribed AND the price).
  if (body.kind !== "subscriber_post" && !(isPaid && body.subscribersOnly) && body.tierRefs.length > 0) {
    throw new BadRequestError("tiers narrow a subscriber post, or a paid post for subscribers only");
  }
  const keys = [...media, ...extraMedia.filter((item) => item.role === "media")].map(mediaKey);
  if (new Set(keys).size !== keys.length) {
    throw new BadRequestError("the same file is attached twice");
  }
  for (const item of [...media, ...previews, ...extraMedia]) {
    if (item.source !== "file") continue;
    const file = context.files.get(item.fileId ?? 0);
    if (!file) {
      throw new BadRequestError(`file ${item.fileId} does not exist`);
    }
    if (file.bytesDeletedAt !== null) {
      throw new BadRequestError(`file ${item.fileId} was deleted after its 7 days; upload it again`);
    }
  }
  // An empty wall list on a Fansly post is the page's default wall, resolved
  // now so the approval freezes it.
  const wallRefs = page.platform === "fansly" && !isStory && body.wallRefs.length === 0
    ? context.walls.filter((wall) => wall.defaultWall).map((wall) => wall.wallRef)
    : [...body.wallRefs];
  // A post is pinned on walls it goes to (the contract §12.7: `pinWallIds`).
  const pinWallRefs = [...new Set(body.pinWallRefs)].sort();
  if (pinWallRefs.some((ref) => !wallRefs.includes(ref))) {
    throw new BadRequestError("a post is pinned only on walls it goes to");
  }
  return {
    kind: body.kind,
    text: body.text,
    publishAt,
    expiresAt,
    wallRefs: [...new Set(wallRefs)].sort(),
    tierRefs: [...new Set(body.tierRefs)].sort(),
    priceMills: body.priceMills === null ? null : millsFromInteger(body.priceMills),
    repost: body.repost,
    pinWallRefs,
    replyLock: [...new Set(body.replyLock)].sort(),
    subscribersOnly: body.subscribersOnly,
    extraAttachments: extras,
    vaultAlbumRef: null,
    media: [...media, ...previews, ...extraMedia],
  };
}

/**
 * A vault album (0323): its title in `text`, its files in order — the album as
 * it should be, nothing else. The album is the one the draft names by id — an
 * album of the page Hub knows, whatever its title now (a draft sent again from
 * a publication keeps its album, audit 2026-11-04) — else the page's one with
 * this title (found now, so the approval freezes it), else a new one its send
 * makes.
 */
function normalizeVaultAlbum(body: PublicationContentBody, context: PublicationDraftContext): PublicationContent {
  const title = body.text.trim();
  if (title === "" || /[\r\n]/.test(title)) throw new BadRequestError("a vault album's text is its title: one line, not empty");
  if (title.length > PUBLICATION_VAULT_ALBUM_TITLE_MAX) throw new BadRequestError(`a vault album's title has at most ${PUBLICATION_VAULT_ALBUM_TITLE_MAX} characters`);
  if (body.media.length === 0) throw new BadRequestError("a vault album needs at least one file");
  if (body.previews.length > 0 || body.priceMills !== null || body.expiresAt !== null || body.wallRefs.length > 0 || body.tierRefs.length > 0
    || body.pinWallRefs.length > 0 || body.replyLock.length > 0 || body.subscribersOnly || body.extraAttachments.length > 0) {
    throw new BadRequestError("a vault album is its title and its files: no previews, price, expiry, walls, tiers, pins, reply locks or extra attachments");
  }
  const media = mediaItems("media", body.media);
  if (new Set(media.map(mediaKey)).size !== media.length) throw new BadRequestError("the same file is in the album twice");
  for (const item of media) {
    if (item.source !== "file") continue;
    const file = context.files.get(item.fileId ?? 0);
    if (!file) throw new BadRequestError(`file ${item.fileId} does not exist`);
    if (file.bytesDeletedAt !== null) throw new BadRequestError(`file ${item.fileId} was deleted after its 7 days; upload it again`);
  }
  const named = body.vaultAlbumRef ?? null;
  if (named !== null && context.vaultAlbumKnown !== true) {
    throw new BadRequestError(`vault album ${named} is not an album of this page Hub knows (its album listing, or a publication of the page)`);
  }
  const albums = named !== null ? [named] : [...new Set(context.vaultAlbumRefs ?? [])];
  if (albums.length > 1) throw new BadRequestError(`the page has ${albums.length} vault albums titled "${title}": rename all but one first`);
  return {
    kind: "vault_album",
    text: title,
    publishAt: new Date(body.publishAt),
    expiresAt: null,
    wallRefs: [],
    tierRefs: [],
    priceMills: null,
    repost: false,
    pinWallRefs: [],
    replyLock: [],
    subscribersOnly: false,
    extraAttachments: [],
    vaultAlbumRef: albums[0] ?? null,
    media,
  };
}

/** The live settings a draft is checked by, read by the route (`liveChecks`). */
export interface PublicationLiveChecks {
  /** An OnlyFans album's largest file by a link (onlyfansVaultLinkMaxMb); absent: the default 1000 MB. */
  vaultLinkMaxBytes?: number | undefined;
  /** What the owner set for OnlyFans posts; absent: not checked. */
  onlyfansSending?: OnlyfansSending | undefined;
}

/** Everything the draft checks read; pure input so the rules are testable without a database. */
export interface PublicationCheckFacts extends PublicationLiveChecks {
  now: Date;
  page: PublicationPageFacts;
  settings: PagePublishingSettingsRecord;
  files: ReadonlyMap<number, PublicationFileFacts>;
  /** Vault refs Hub collected as this page's own media. */
  pageMediaRefs: ReadonlySet<string>;
  walls: readonly PublicationWallFacts[];
  tierRefs: readonly string[];
  history: readonly PublicationMediaHistory[];
  volume: PublicationDayVolume;
  /** Why the page's latest schedule read may miss entries (empty: none known). */
  scheduleGaps: readonly string[];
  /** The page's model's forbidden words (0461); absent or empty: the dictionary is not set. */
  forbiddenWords?: readonly ForbiddenWordRule[] | undefined;
}

function finding(code: PublicationFinding["code"], severity: PublicationFinding["severity"], extra: Partial<PublicationFinding> = {}): PublicationFinding {
  return { code, severity, mediaKey: null, at: null, postRef: null, publicationId: null, detail: {}, ...extra };
}

/** spec §8.1 on one publication. Blocking findings make it unapprovable. */
export function evaluatePublicationFindings(content: PublicationContent, facts: PublicationCheckFacts): PublicationFinding[] {
  const out: PublicationFinding[] = [];
  const { page, settings } = facts;
  // A vault album (0323) goes once its time has come, whenever that was, and
  // goes on nobody's wall: its files are checked, nothing about repeats, the
  // day's volume or walls.
  const album = content.kind === "vault_album";
  // The model's forbidden words in the text (an album's title too): blocking or a warning, as the dictionary names it.
  for (const hit of findForbiddenWords(content.text, facts.forbiddenWords ?? [])) {
    out.push(finding("forbidden_word", hit.rule.severity, { detail: { term: hit.rule.term, found: hit.found } }));
  }
  // OnlyFans posts are off, or the key does not let them through: an approval
  // would only wait for its time to pass, so nobody gives one.
  const lock = album || page.platform !== "onlyfans" || facts.onlyfansSending === undefined
    ? null
    : onlyfansPostLock(facts.onlyfansSending, { newFiles: content.media.some((item) => item.source === "file") });
  if (lock !== null) out.push(finding("onlyfans_publishing_off", "blocking", { detail: { lock } }));
  if (!album && content.publishAt.getTime() <= facts.now.getTime()) {
    out.push(finding("publish_time_past", "blocking", { at: content.publishAt.toISOString() }));
  }
  // Posts go into the platform's schedule at once, however far ahead: a time
  // months away is more likely a typo in the day or the year. Approvable.
  if (!album && content.publishAt.getTime() - facts.now.getTime() > PUBLICATION_FAR_FUTURE_WARNING_DAYS * DAY_MS) {
    out.push(finding("publish_time_far_future", "warning", {
      at: content.publishAt.toISOString(), detail: { days: PUBLICATION_FAR_FUTURE_WARNING_DAYS },
    }));
  }
  for (const item of content.media) {
    if (item.source === "file") {
      const file = facts.files.get(item.fileId ?? 0);
      // Fansly: the page's browser uploads new files (plan PR 8; the switch stays for a rollback).
      if (page.platform === "fansly" && !FANSLY_FILE_UPLOAD_ENABLED) {
        out.push(finding("fansly_file_upload_unsupported", "blocking", { mediaKey: mediaKey(item) }));
      }
      // OnlyFans: Hub uploads the file through OnlyFansAPI before the post (plan PR 4c), up to 100 MB.
      // A vault album's larger file goes by a link to Hub (publications-onlyfans-vault.ts); one over the
      // link's limit (the live onlyfansVaultLinkMaxMb) goes without it and is added by hand: a warning.
      const limit = album ? facts.vaultLinkMaxBytes ?? OFAPI_LINK_UPLOAD_MAX_BYTES_DEFAULT : ONLYFANS_UPLOAD_MAX_BYTES;
      if (page.platform === "onlyfans" && file?.byteSize != null && file.byteSize > limit) {
        out.push(finding("onlyfans_file_too_large", album ? "warning" : "blocking", {
          mediaKey: mediaKey(item), detail: { byteSize: file.byteSize, maxBytes: limit, ...(album ? { byHand: 1 } : {}) },
        }));
      }
      if (file && file.modelId !== page.modelId) {
        out.push(finding("file_of_another_model", "blocking", {
          mediaKey: mediaKey(item), detail: { fileModelId: file.modelId, pageModelId: page.modelId },
        }));
      }
      // A draft saved while retention deleted the bytes (publication-files.ts:
      // the deletion holds the file row FOR UPDATE, the draft's insert waits on
      // it and then lands): it cannot go out until the file is uploaded again.
      if (file && file.bytesDeletedAt !== null) {
        out.push(finding("file_deleted", "blocking", { mediaKey: mediaKey(item), at: file.bytesDeletedAt.toISOString() }));
      }
    } else if (!facts.pageMediaRefs.has(item.platformMediaRef ?? "")) {
      out.push(finding("media_not_on_page", "blocking", { mediaKey: mediaKey(item) }));
    }
  }
  if (album) return out;
  // The repeat check saw only what the schedule read could (spec §8.1).
  if (facts.scheduleGaps.length > 0 && content.media.some((item) => item.role === "media")) {
    out.push(finding("platform_schedule_incomplete", "warning", { detail: { reasons: facts.scheduleGaps.join(",") } }));
  }
  const thresholdMs = settings.repostThresholdDays * DAY_MS;
  const publishMs = content.publishAt.getTime();
  for (const entry of facts.history) {
    const close: Array<{ at: Date; postRef: string | null; publicationId: number | null }> = [];
    if (entry.lastPostedAt && Math.abs(publishMs - entry.lastPostedAt.getTime()) < thresholdMs) {
      close.push({ at: entry.lastPostedAt, postRef: entry.lastPostRef, publicationId: null });
    }
    if (entry.nearestPublicationAt && Math.abs(publishMs - entry.nearestPublicationAt.getTime()) < thresholdMs) {
      close.push({ at: entry.nearestPublicationAt, postRef: null, publicationId: entry.nearestPublicationId });
    }
    // Booked in the platform's own schedule by hand or by another tool.
    if (entry.scheduledAt && Math.abs(publishMs - entry.scheduledAt.getTime()) < thresholdMs) {
      close.push({ at: entry.scheduledAt, postRef: entry.scheduledPostRef, publicationId: null });
    }
    const nearest = close.sort((a, b) => Math.abs(publishMs - a.at.getTime()) - Math.abs(publishMs - b.at.getTime()))[0];
    if (nearest) {
      out.push(finding("repost_within_threshold", content.repost ? "warning" : "blocking", {
        mediaKey: entry.key, at: nearest.at.toISOString(), postRef: nearest.postRef, publicationId: nearest.publicationId,
        detail: { thresholdDays: settings.repostThresholdDays },
      }));
    } else if (entry.lastPostedAt) {
      out.push(finding("posted_before", "info", {
        mediaKey: entry.key, at: entry.lastPostedAt.toISOString(), postRef: entry.lastPostRef,
      }));
    }
  }
  // A price — a paid post's, the one others pay for a subscriber post, or an
  // extra attachment's — keeps to the page's range.
  const priceFindings = (priceMills: bigint, attachment: number) => {
    const where = attachment === 0 ? {} : { attachment };
    if (settings.paidPriceMinMills === null || settings.paidPriceMaxMills === null) {
      out.push(finding("price_range_not_set", "blocking", { detail: where }));
    } else if (priceMills < settings.paidPriceMinMills || priceMills > settings.paidPriceMaxMills) {
      out.push(finding("price_out_of_range", "blocking", {
        detail: {
          ...where,
          priceMills: millsToNumber(priceMills),
          minMills: millsToNumber(settings.paidPriceMinMills),
          maxMills: millsToNumber(settings.paidPriceMaxMills),
        },
      }));
    }
  };
  if (content.priceMills !== null) {
    if (page.platform === "onlyfans" && content.kind === "paid_post" && !ONLYFANS_PAID_POSTS_ENABLED) {
      out.push(finding("paid_post_off_on_onlyfans", "blocking"));
    }
    priceFindings(content.priceMills, 0);
  }
  for (const extra of content.extraAttachments) {
    if (extra.priceMills !== null) priceFindings(extra.priceMills, extra.attachment);
  }
  if (content.kind !== "story") {
    const dayCount = facts.volume.dayCount + 1;
    const usual = Math.max(PUBLICATION_VOLUME_USUAL_FLOOR_PER_DAY, facts.volume.usualPerDay);
    const day = content.publishAt.toISOString().slice(0, 10);
    if (settings.dailyLimit !== null && dayCount > settings.dailyLimit) {
      out.push(finding("daily_limit_exceeded", "blocking", { at: day, detail: { dayCount, dailyLimit: settings.dailyLimit } }));
    }
    if (dayCount >= PUBLICATION_VOLUME_WARNING_FACTOR * usual) {
      out.push(finding("volume_high", "warning", {
        at: day, detail: { dayCount, usualPerDay: Math.round(facts.volume.usualPerDay * 10) / 10 },
      }));
    }
  }
  if (page.platform === "fansly" && content.kind !== "story") {
    const walls = new Set(facts.walls.map((wall) => wall.wallRef));
    if (content.wallRefs.length === 0) {
      out.push(finding("wall_default_unknown", "blocking"));
    }
    for (const wallRef of content.wallRefs) {
      if (!walls.has(wallRef)) out.push(finding("wall_not_on_page", "blocking", { detail: { wallRef } }));
    }
    const tiers = new Set(facts.tierRefs);
    for (const tierRef of content.tierRefs) {
      if (!tiers.has(tierRef)) out.push(finding("tier_not_on_page", "blocking", { detail: { tierRef } }));
    }
    for (const extra of content.extraAttachments) {
      for (const tierRef of extra.tierRefs) {
        if (!tiers.has(tierRef)) out.push(finding("tier_not_on_page", "blocking", { detail: { tierRef, attachment: extra.attachment } }));
      }
    }
  }
  return out;
}

export function isBlocked(findings: readonly unknown[]): boolean {
  return findings.some((item) => (item as { severity?: string }).severity === "blocking");
}

async function readDraftContext(db: Database, pageId: number, body: PublicationContentBody): Promise<PublicationDraftContext> {
  const page = await getPublicationPageFacts(db, pageId);
  if (!page || page.status !== "active") throw new NotFoundError("Page not found");
  const fileIds = [...body.media, ...body.previews, ...body.extraAttachments.flatMap((extra) => [...extra.media, ...extra.previews])]
    .flatMap((item) => item.source === "file" ? [item.fileId] : []);
  // A vault album on either platform: an OnlyFans page's albums are its custom
  // vault lists as Hub last walked them (findPageVaultAlbumRefs, isPageVaultAlbum).
  const album = body.kind === "vault_album";
  // An album named by id is looked up by it; its title finds one only without.
  const named = album ? body.vaultAlbumRef ?? null : null;
  const [walls, files, vaultAlbumRefs, vaultAlbumKnown] = await Promise.all([
    page.platform === "fansly" ? listPublicationPageWalls(db, pageId) : Promise.resolve([]),
    getPublicationFiles(db, fileIds),
    album && named === null ? findPageVaultAlbumRefs(db, pageId, body.text.trim()) : Promise.resolve([]),
    named === null ? Promise.resolve(false) : isPageVaultAlbum(db, pageId, named),
  ]);
  return { page, walls, files: new Map(files.map((file) => [file.id, file])), vaultAlbumRefs, vaultAlbumKnown };
}

/** Read the facts and run the checks for `content` on `page`, in the caller's transaction. */
export async function checkPublication(db: Database, input: {
  page: PublicationPageFacts;
  publicationId: number | null;
  content: PublicationContent;
  now: Date;
} & PublicationLiveChecks): Promise<PublicationFinding[]> {
  const { page, content } = input;
  const mediaOnly = content.media.filter((item) => item.role === "media");
  const vaultRefs = content.media.flatMap((item) => item.source === "vault" && item.platformMediaRef ? [item.platformMediaRef] : []);
  const fileIds = content.media.flatMap((item) => item.source === "file" && item.fileId !== null ? [item.fileId] : []);
  const [settings, files, pageMediaRefs, walls, tierRefs, history, volume, snapshots, forbiddenWords] = await Promise.all([
    getPagePublishingSettings(db, page.id),
    getPublicationFiles(db, fileIds),
    findPageMediaRefs(db, page.id, vaultRefs),
    page.platform === "fansly" ? listPublicationPageWalls(db, page.id) : Promise.resolve([]),
    page.platform === "fansly" ? listPublicationPageTiers(db, page.id) : Promise.resolve([]),
    readPublicationMediaHistory(db, {
      pageId: page.id,
      platform: page.platform,
      excludePublicationId: input.publicationId,
      publishAt: content.publishAt,
      vaultRefs: mediaOnly.flatMap((item) => item.source === "vault" && item.platformMediaRef ? [item.platformMediaRef] : []),
      fileIds: mediaOnly.flatMap((item) => item.source === "file" && item.fileId !== null ? [item.fileId] : []),
    }),
    readPublicationDayVolume(db, { pageId: page.id, excludePublicationId: input.publicationId, publishAt: content.publishAt, now: input.now }),
    listPublicationQueueSnapshots(db, [page.id]),
    readModelForbiddenRules(db, page.modelId),
  ]);
  const snapshot = snapshots[0];
  return evaluatePublicationFindings(content, {
    now: input.now,
    page,
    settings,
    files: new Map(files.map((file) => [file.id, file])),
    pageMediaRefs,
    walls,
    tierRefs,
    history,
    volume,
    // Gaps a read saw (Fansly's "the list is whole" is the stand's to
    // confirm, not one); a page not read yet has no schedule to compare.
    scheduleGaps: snapshot?.readAt == null ? [] : snapshot.incompleteReasons.filter((reason) => reason !== "list_whole_unverified"),
    vaultLinkMaxBytes: input.vaultLinkMaxBytes,
    onlyfansSending: input.onlyfansSending,
    forbiddenWords,
  });
}

// ---------------------------------------------------------------------------
// The approved form
// ---------------------------------------------------------------------------

/**
 * The canonical form of what a person approves (spec §3.3): the publication's
 * content, each uploaded file by its sha256, and the page as it is now —
 * platform account, OnlyFans account and binding generation, model. One value
 * has one byte form (canonicalJson), so the fingerprint is the approval.
 */
export function publicationApprovalForm(input: {
  publicationId: number;
  content: PublicationContent;
  page: PublicationPageFacts;
  files: ReadonlyMap<number, PublicationFileFacts>;
}): { form: Record<string, unknown>; fingerprint: string } {
  const { content, page } = input;
  const form = {
    v: 1,
    publicationId: input.publicationId,
    page: {
      id: page.id,
      platform: page.platform,
      platformAccountRef: page.platformAccountRef,
      ofapiAccountRef: page.ofapiAccountRef,
      ofapiBindingGeneration: page.ofapiBindingGeneration,
      modelId: page.modelId,
    },
    kind: content.kind,
    text: content.text,
    publishAt: content.publishAt.toISOString(),
    expiresAt: content.expiresAt?.toISOString() ?? null,
    wallRefs: [...content.wallRefs].sort(),
    tierRefs: [...content.tierRefs].sort(),
    // Mills as a decimal string: one byte form whatever the integer type.
    priceMills: content.priceMills === null ? null : content.priceMills.toString(),
    repost: content.repost,
    // Options of a Fansly post added after v1 (0317): in the form only when
    // set, so a form approved before them keeps its bytes.
    ...(content.pinWallRefs.length > 0 ? { pinWallRefs: [...content.pinWallRefs].sort() } : {}),
    ...(content.replyLock.length > 0 ? { replyLock: [...content.replyLock].sort() } : {}),
    ...(content.subscribersOnly ? { subscribersOnly: true } : {}),
    // Extra attachments (0319): likewise only when there are any, and a
    // file's attachment only when it is an extra one's.
    ...(content.extraAttachments.length > 0 ? {
      extraAttachments: content.extraAttachments.map((extra) => ({
        attachment: extra.attachment,
        access: extra.access,
        tierRefs: [...extra.tierRefs].sort(),
        priceMills: extra.priceMills === null ? null : extra.priceMills.toString(),
        subscribersOnly: extra.subscribersOnly,
      })),
    } : {}),
    // A vault album's album (0323): the one its title found, or null — made by its create.
    ...(content.kind === "vault_album" ? { albumRef: content.vaultAlbumRef ?? null } : {}),
    media: content.media.map((item) => ({
      role: item.role,
      position: item.position,
      source: item.source,
      mediaRef: item.platformMediaRef,
      fileId: item.fileId,
      fileSha256: item.fileId === null ? null : input.files.get(item.fileId)?.contentSha256 ?? null,
      ...(item.attachment > 0 ? { attachment: item.attachment } : {}),
      // The name the draft gave the file (0349): only when given, so a form approved before keeps its bytes.
      ...(item.name !== undefined && item.name !== null ? { name: item.name } : {}),
    })),
  };
  return { form, fingerprint: createHash("sha256").update(canonicalJson(form)).digest("hex") };
}

function contentOf(record: PublicationRecord): PublicationContent {
  return {
    kind: record.kind,
    text: record.text,
    publishAt: record.publishAt,
    expiresAt: record.expiresAt,
    wallRefs: record.wallRefs,
    tierRefs: record.tierRefs,
    priceMills: record.priceMills,
    repost: record.repost,
    pinWallRefs: record.pinWallRefs,
    replyLock: record.replyLock,
    subscribersOnly: record.subscribersOnly,
    extraAttachments: record.extraAttachments,
    vaultAlbumRef: record.vaultAlbumRef,
    media: record.media,
  };
}

async function filesOf(db: Database, content: PublicationContent) {
  const ids = content.media.flatMap((item) => item.fileId === null ? [] : [item.fileId]);
  return new Map((await getPublicationFiles(db, ids)).map((file) => [file.id, file]));
}

// ---------------------------------------------------------------------------
// Wire
// ---------------------------------------------------------------------------

export function toPublicationWire(record: PublicationRecord): PublicationWire {
  return {
    id: record.id,
    pageLabel: record.pageLabel,
    platform: record.platform as PublicationWire["platform"],
    kind: record.kind,
    status: record.status,
    version: record.version,
    text: record.text,
    publishAt: record.publishAt.toISOString(),
    expiresAt: record.expiresAt?.toISOString() ?? null,
    wallRefs: record.wallRefs,
    tierRefs: record.tierRefs,
    priceMills: record.priceMills === null ? null : millsToNumber(record.priceMills),
    repost: record.repost,
    pinWallRefs: record.pinWallRefs,
    replyLock: record.replyLock,
    subscribersOnly: record.subscribersOnly,
    extraAttachments: record.extraAttachments.map((extra) => ({
      attachment: extra.attachment,
      access: extra.access,
      tierRefs: [...extra.tierRefs],
      priceMills: extra.priceMills === null ? null : millsToNumber(extra.priceMills),
      subscribersOnly: extra.subscribersOnly,
    })),
    media: record.media.map((item) => ({
      role: item.role, position: item.position, source: item.source, mediaRef: item.platformMediaRef, fileId: item.fileId,
      attachment: item.attachment, name: item.name ?? null,
    })),
    findings: record.findings as PublicationFinding[],
    blocked: isBlocked(record.findings),
    author: { kind: record.authorKind, userId: record.authorUserId, agentKeyId: record.authorAgentKeyId },
    approvedRevisionId: record.approvedRevisionId,
    platformPostRef: record.platformPostRef,
    vaultAlbumRef: record.vaultAlbumRef,
    statusReason: record.statusReason,
    previousPublicationId: record.previousPublicationId,
    withdrawal: record.withdrawal === null ? null : {
      state: record.withdrawal.state, errorCode: record.withdrawal.errorCode, at: record.withdrawal.at.toISOString(),
    },
    deletion: record.deletion === null ? null : {
      state: record.deletion.state, errorCode: record.deletion.errorCode, at: record.deletion.at.toISOString(),
    },
    // An OnlyFans album's run and price: filled by the routes that read lists and details (withOnlyfansAlbumRuns).
    albumRun: null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    statusChangedAt: record.statusChangedAt.toISOString(),
  };
}

async function mustGet(db: Database, id: number): Promise<PublicationRecord> {
  const record = await getPublication(db, id);
  if (!record) throw new NotFoundError("Publication not found");
  return record;
}

// ---------------------------------------------------------------------------
// Use cases
// ---------------------------------------------------------------------------

export type PublicationAuthor = { kind: "human"; userId: number } | { kind: "agent"; agentKeyId: number };

/** A new draft, checked at once. An agent's replay with the same key and body answers the first draft. */
export async function createPublicationDraft(db: Database, input: {
  pageId: number;
  body: PublicationContentBody;
  author: PublicationAuthor;
  idempotencyKey: string | null;
  now?: Date;
} & PublicationLiveChecks): Promise<PublicationWire> {
  const now = input.now ?? new Date();
  const context = await readDraftContext(db, input.pageId, input.body);
  const content = normalizePublicationDraft(input.body, context);
  const findings = await checkPublication(db, { page: context.page, publicationId: null, content, now, vaultLinkMaxBytes: input.vaultLinkMaxBytes, onlyfansSending: input.onlyfansSending });
  const { created, id } = await insertPublication(db, {
    ...content,
    pageId: input.pageId,
    author: input.author,
    idempotencyKey: input.idempotencyKey,
    findings,
  });
  const record = await mustGet(db, id);
  if (!created) {
    // The same key with a different draft is a different request; answering it
    // with the first draft would be a silent substitution.
    const same = record.pageId === input.pageId
      && canonicalJson(publicationApprovalForm({ publicationId: id, content: contentOf(record), page: context.page, files: context.files }).form)
        === canonicalJson(publicationApprovalForm({ publicationId: id, content, page: context.page, files: context.files }).form);
    if (!same) {
      throw new PublicationConflictError("idempotencyKey was used for a different draft", "idempotency_mismatch");
    }
  }
  return toPublicationWire(record);
}

/** Whether this agent drafted it: with this key, or with another of its keys (a key's replacement is the same agent). */
async function draftedByAgent(db: Database, record: PublicationRecord, agentKeyId: number): Promise<boolean> {
  if (record.authorAgentKeyId === null) return false;
  return record.authorAgentKeyId === agentKeyId || (await listKeyIdsOfSameAgent(db, agentKeyId)).includes(record.authorAgentKeyId);
}

/**
 * Edit a draft or an approved publication. An approved one returns to draft
 * (spec §3.3) and has to be approved again. `onlyAuthorAgentKeyId` limits an
 * agent to the drafts it wrote.
 */
export async function updatePublicationDraft(db: Database, input: {
  id: number;
  version: number;
  body: PublicationContentBody;
  actor: PublicationActor;
  onlyAuthorAgentKeyId?: number;
  allowedPageIds?: readonly number[];
  now?: Date;
} & PublicationLiveChecks): Promise<PublicationWire> {
  const now = input.now ?? new Date();
  const current = await mustGet(db, input.id);
  if (input.allowedPageIds && !input.allowedPageIds.includes(current.pageId)) throw new NotFoundError("Publication not found");
  if (input.onlyAuthorAgentKeyId !== undefined && !(await draftedByAgent(db, current, input.onlyAuthorAgentKeyId))) {
    throw new PublicationConflictError("an agent edits only the drafts it wrote", "publication_not_editable");
  }
  if (current.status !== "draft" && current.status !== "approved") {
    throw new PublicationConflictError(`a ${current.status} publication cannot be edited`, "publication_not_editable");
  }
  if (current.status === "approved" && !canTransitionPublication("approved", "draft", input.actor.kind)) {
    throw new PublicationConflictError("this actor cannot return an approved publication to draft", "publication_not_editable");
  }
  const context = await readDraftContext(db, current.pageId, input.body);
  const content = normalizePublicationDraft(input.body, context);
  const findings = await checkPublication(db, { page: context.page, publicationId: current.id, content, now, vaultLinkMaxBytes: input.vaultLinkMaxBytes, onlyfansSending: input.onlyfansSending });
  const updated = await updatePublicationContent(db, {
    id: current.id, expectedVersion: input.version, content, findings, actor: input.actor,
  });
  if (!updated) {
    const latest = await mustGet(db, input.id);
    if (latest.status !== "draft" && latest.status !== "approved") {
      throw new PublicationConflictError(`a ${latest.status} publication cannot be edited`, "publication_not_editable");
    }
    throw new PublicationConflictError(`publication is at version ${latest.version}`, "publication_version_conflict");
  }
  return toPublicationWire(await mustGet(db, input.id));
}

export interface PublicationApproveResult {
  id: number;
  outcome: "approved" | "refused";
  reason: string | null;
  publication: PublicationWire | null;
}

/** Who approves: a person, or an agent key on its owner's word in the chat
 *  (approve:publications, owner 2026-10-27) — only on its own pages; the
 *  revision names the key's owner and the key. `vaultAlbumsOnly`: the key holds
 *  approve:vault_albums alone (owner 2026-11-04), and any other kind is refused. */
export type PublicationApprover =
  | { kind: "human"; userId: number }
  | { kind: "agent"; agentKeyId: number; ownerUserId: number; allowedPageIds: readonly number[]; vaultAlbumsOnly: boolean };

/**
 * Approve drafts in the given order, all in one transaction with every page
 * involved locked (spec §8.1): each is checked again against the publications
 * approved before it — in earlier batches or earlier in this one — and refused
 * on a blocking finding, a newer version than the person saw, or a status that
 * is not a draft. A refusal does not undo the others.
 */
export async function approvePublications(db: Database, input: {
  items: ReadonlyArray<{ id: number; version: number }>;
  now?: Date;
} & PublicationLiveChecks & ({ userId: number } | { approver: PublicationApprover })): Promise<PublicationApproveResult[]> {
  const approver: PublicationApprover = "approver" in input ? input.approver : { kind: "human", userId: input.userId };
  const actor: PublicationActor = approver.kind === "human"
    ? { kind: "human", userId: approver.userId }
    : { kind: "agent", agentKeyId: approver.agentKeyId };
  const now = input.now ?? new Date();
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    const heads = await listPublicationHeads(tx, input.items.map((item) => item.id));
    await lockPublicationPages(tx, [...heads.values()]);
    const results: PublicationApproveResult[] = [];
    for (const item of input.items) {
      const record = await getPublication(tx, item.id, { forUpdate: true });
      if (!record || (approver.kind === "agent" && !approver.allowedPageIds.includes(record.pageId))) {
        results.push({ id: item.id, outcome: "refused", reason: "not_found", publication: null });
        continue;
      }
      if (approver.kind === "agent" && approver.vaultAlbumsOnly && record.kind !== "vault_album") {
        results.push({ id: item.id, outcome: "refused", reason: "kind_not_allowed", publication: toPublicationWire(record) });
        continue;
      }
      if (record.status !== "draft") {
        results.push({ id: item.id, outcome: "refused", reason: `status_${record.status}`, publication: toPublicationWire(record) });
        continue;
      }
      if (record.version !== item.version) {
        results.push({ id: item.id, outcome: "refused", reason: "version_conflict", publication: toPublicationWire(record) });
        continue;
      }
      const page = await getPublicationPageFacts(tx, record.pageId);
      if (!page || page.status !== "active") {
        results.push({ id: item.id, outcome: "refused", reason: "page_inactive", publication: toPublicationWire(record) });
        continue;
      }
      const content = contentOf(record);
      const findings = await checkPublication(tx, { page, publicationId: record.id, content, now, vaultLinkMaxBytes: input.vaultLinkMaxBytes, onlyfansSending: input.onlyfansSending });
      if (isBlocked(findings)) {
        await setPublicationFindings(tx, record.id, findings);
        results.push({ id: item.id, outcome: "refused", reason: "blocking_findings", publication: toPublicationWire({ ...record, findings }) });
        continue;
      }
      const files = await filesOf(tx, content);
      const { form, fingerprint } = publicationApprovalForm({ publicationId: record.id, content, page, files });
      const revisionId = await insertPublicationRevision(tx, {
        publicationId: record.id,
        fingerprint,
        form,
        pageId: page.id,
        platformAccountRef: page.platformAccountRef,
        ofapiAccountRef: page.ofapiAccountRef,
        ofapiBindingGeneration: page.ofapiBindingGeneration,
        modelId: page.modelId,
        approvedByUserId: approver.kind === "human" ? approver.userId : approver.ownerUserId,
        approvedByAgentKeyId: approver.kind === "agent" ? approver.agentKeyId : null,
      });
      await transitionPublication(tx, {
        id: record.id, from: "draft", to: "approved", actor, approvedRevisionId: revisionId, findings,
      });
      results.push({ id: item.id, outcome: "approved", reason: null, publication: toPublicationWire(await mustGet(tx, record.id)) });
    }
    return results;
  });
}

async function listPublicationHeads(db: Database, ids: readonly number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  for (const id of new Set(ids)) {
    const record = await getPublication(db, id);
    if (record) out.set(id, record.pageId);
  }
  return out;
}

/** Who takes a post off the platform's schedule: a person, or an agent key with
 *  withdraw:publications (owner 2026-11-11) — any Hub post, but only on its
 *  pages; a post elsewhere is refused `not_found` with no publication, as one
 *  that does not exist. The platform's own commands go as the key's owner. */
export type PublicationWithdrawer =
  | { kind: "human"; userId: number }
  | { kind: "agent"; agentKeyId: number; ownerUserId: number; allowedPageIds: readonly number[] };

/** The person the platform commands of a withdrawal go as (an OnlyFans owner action, a schedule read). */
export function withdrawerUserId(withdrawer: PublicationWithdrawer): number {
  return withdrawer.kind === "human" ? withdrawer.userId : withdrawer.ownerUserId;
}

/** Whether the withdrawer may reach a publication of this page at all. */
export function withdrawerReaches(withdrawer: PublicationWithdrawer, pageId: number): boolean {
  return withdrawer.kind === "human" || withdrawer.allowedPageIds.includes(pageId);
}

/** Statuses of a publication Hub has handed to the platform and that may still be on it. */
const HANDED_TO_PLATFORM: ReadonlySet<PublicationRecord["status"]> = new Set([
  "submitting", "scheduled", "processing", "published", "unknown",
]);

/** Who cancels: a person, or an agent key — only what it drafted, on its pages (owner 2026-10-29). */
export type PublicationCanceller =
  | { userId: number }
  | { agentKeyId: number; allowedPageIds: readonly number[] };

/**
 * Cancel before Hub sends it: a draft or an approved publication. An agent
 * cancels only what it drafted; once Hub has handed it to the platform
 * a cancel no longer applies (publication_handed_to_platform): it is a
 * withdrawal then, and a cancelled one answers as it is, so the agent's retry
 * is safe.
 */
export async function cancelPublication(db: Database, input: { id: number } & PublicationCanceller): Promise<PublicationWire> {
  const actor: PublicationActor = "userId" in input
    ? { kind: "human", userId: input.userId }
    : { kind: "agent", agentKeyId: input.agentKeyId };
  const refusal = (record: PublicationRecord): PublicationConflictError | null => {
    if (canTransitionPublication(record.status, "cancelled", actor.kind)) return null;
    if (actor.kind === "agent" && HANDED_TO_PLATFORM.has(record.status)) {
      return new PublicationConflictError(
        `Hub has handed this publication to the platform (${record.status}): a cancel no longer applies; a key with`
          + " withdraw:publications takes it off the schedule (withdraw), or a person in ContentOps «Публикации»",
        "publication_handed_to_platform",
      );
    }
    return new PublicationConflictError(`a ${record.status} publication cannot be cancelled`, "publication_not_editable");
  };
  const record = await mustGet(db, input.id);
  if ("agentKeyId" in input) {
    if (!input.allowedPageIds.includes(record.pageId)) throw new NotFoundError("Publication not found");
    if (!(await draftedByAgent(db, record, input.agentKeyId))) {
      throw new PublicationConflictError("an agent cancels only the publications it drafted", "publication_not_editable");
    }
    if (record.status === "cancelled") return toPublicationWire(record);
  }
  const refused = refusal(record);
  if (refused) throw refused;
  const moved = await transitionPublication(db, {
    id: record.id, from: record.status, to: "cancelled", actor, reason: "cancelled",
  });
  if (!moved) {
    // Hub's sender took it in between, or someone else moved it: say which.
    const latest = await mustGet(db, input.id);
    if (actor.kind === "agent" && latest.status === "cancelled") return toPublicationWire(latest);
    throw refusal(latest) ?? new PublicationConflictError("the publication changed; reload it", "publication_version_conflict");
  }
  return toPublicationWire(await mustGet(db, input.id));
}

/** One page of the agent's own publications changed since a time (see listPublicationChanges). */
export async function listPublicationChangesWire(db: Database, input: {
  authorAgentKeyId: number;
  pageIds: readonly number[];
  since: Date | null;
  after: PublicationChangeKey | null;
  limit: number;
}): Promise<{ publications: PublicationWire[]; last: PublicationChangeKey | null }> {
  const { authorAgentKeyId, ...rest } = input;
  const { records, last } = await listPublicationChanges(db, { ...rest, authorAgentKeyIds: await listKeyIdsOfSameAgent(db, authorAgentKeyId) });
  return { publications: records.map(toPublicationWire), last };
}

/**
 * The person's answer to "unknown" (spec §8.2). "It went out" claims the
 * platform post. "It did not" closes it as not_published and drafts a new
 * publication linked to it; the new one is approved again like any draft.
 */
export async function resolveUnknownPublication(db: Database, input: {
  id: number;
  userId: number;
  answer: { outcome: "went_out"; state?: "scheduled" | "published" | undefined; platformPostRef?: string | undefined } | { outcome: "did_not_go_out" };
}): Promise<{ publication: PublicationWire; replacement: PublicationWire | null }> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    const record = await getPublication(tx, input.id, { forUpdate: true });
    if (!record) throw new NotFoundError("Publication not found");
    if (record.status !== "unknown") {
      throw new PublicationConflictError(`the publication is ${record.status}, not unknown`, "publication_not_unknown");
    }
    const actor = { kind: "human" as const, userId: input.userId };
    if (input.answer.outcome === "went_out") {
      // A vault album has no post: «it went out» is the album as approved, published (either platform).
      if (record.kind === "vault_album") {
        if (input.answer.platformPostRef !== undefined || (input.answer.state ?? "published") !== "published") {
          throw new BadRequestError("a vault album has no post: answer went_out without a post id or a schedule");
        }
        await transitionPublication(tx, { id: record.id, from: "unknown", to: "published", actor, reason: "answered_went_out" });
        return { publication: toPublicationWire(await mustGet(tx, record.id)), replacement: null };
      }
      if (input.answer.platformPostRef === undefined || input.answer.state === undefined) {
        throw new BadRequestError("a post that went out needs its id on the platform and where it is: scheduled or published");
      }
      await transitionPublication(tx, {
        id: record.id, from: "unknown", to: input.answer.state, actor,
        reason: "answered_went_out", platformPostRef: input.answer.platformPostRef,
      });
      return { publication: toPublicationWire(await mustGet(tx, record.id)), replacement: null };
    }
    await transitionPublication(tx, { id: record.id, from: "unknown", to: "not_published", actor, reason: "answered_did_not_go_out" });
    const { id } = await insertPublication(tx, {
      ...contentOf(record),
      // An album goes at its time, within 12 hours of it, and its approval does not look at the
      // time: with the old one the replacement would be missed the minute it is approved.
      ...(record.kind === "vault_album" ? { publishAt: new Date() } : {}),
      pageId: record.pageId,
      author: { kind: "human", userId: input.userId },
      idempotencyKey: null,
      findings: record.findings,
      previousPublicationId: record.id,
    });
    return {
      publication: toPublicationWire(await mustGet(tx, record.id)),
      replacement: toPublicationWire(await mustGet(tx, id)),
    };
  });
}

/**
 * A replacement of a withdrawn publication (spec §8.2): only once the
 * withdrawal is confirmed — a fresh complete read no longer showed the post.
 * A new draft linked to the old one, approved again like any draft; a file
 * OnlyFans took as a one-use upload is uploaded again when it goes out.
 */
export async function replaceWithdrawnPublication(db: Database, input: { id: number; userId: number }): Promise<PublicationWire> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    const record = await getPublication(tx, input.id, { forUpdate: true });
    if (!record) throw new NotFoundError("Publication not found");
    if (record.status !== "withdrawn") {
      throw new PublicationConflictError(`only a withdrawn publication is replaced; this one is ${record.status}`, "publication_not_editable");
    }
    const { id } = await insertPublication(tx, {
      ...contentOf(record),
      pageId: record.pageId,
      author: { kind: "human", userId: input.userId },
      idempotencyKey: null,
      findings: record.findings,
      previousPublicationId: record.id,
    }).catch((error: unknown) => {
      // publications_previous_uidx: one replacement per publication.
      if ((error as { code?: string }).code === "23505") {
        throw new PublicationConflictError("this publication already has a replacement", "publication_not_editable");
      }
      throw error;
    });
    return toPublicationWire(await mustGet(tx, id));
  });
}

/** One publication with its findings re-checked (drafts only), its journal and its approval. */
export async function getPublicationDetail(db: Database, id: number, options: { allowedPageIds?: readonly number[]; now?: Date } & PublicationLiveChecks = {}): Promise<PublicationDetail> {
  let record = await mustGet(db, id);
  if (options.allowedPageIds && !options.allowedPageIds.includes(record.pageId)) throw new NotFoundError("Publication not found");
  if (record.status === "draft") {
    const page = await getPublicationPageFacts(db, record.pageId);
    if (page) {
      const findings = await checkPublication(db, { page, publicationId: record.id, content: contentOf(record), now: options.now ?? new Date(), vaultLinkMaxBytes: options.vaultLinkMaxBytes, onlyfansSending: options.onlyfansSending });
      await setPublicationFindings(db, record.id, findings);
      record = { ...record, findings };
    }
  }
  const [events, revision] = await Promise.all([
    listPublicationStatusEvents(db, record.id),
    record.approvedRevisionId === null ? Promise.resolve(null) : getPublicationRevision(db, record.approvedRevisionId),
  ]);
  return {
    ...toPublicationWire(record),
    events: events.map((event) => ({
      fromStatus: event.fromStatus,
      toStatus: event.toStatus,
      actorKind: event.actorKind,
      actorUserId: event.actorUserId,
      actorAgentKeyId: event.actorAgentKeyId,
      reason: event.reason,
      at: event.at.toISOString(),
    })),
    revision: revision === null ? null : {
      id: revision.id,
      fingerprint: revision.fingerprint,
      approvedByUserId: revision.approvedByUserId,
      approvedAt: revision.approvedAt.toISOString(),
    },
  };
}

export async function listPublicationsWire(db: Database, filter: {
  pageIds: readonly number[] | null;
  status?: PublicationStatus | undefined;
  from?: string | undefined;
  to?: string | undefined;
  limit: number;
}): Promise<PublicationWire[]> {
  const records = await listPublications(db, {
    pageIds: filter.pageIds,
    statuses: filter.status ? [filter.status] : null,
    from: filter.from ? new Date(filter.from) : null,
    to: filter.to ? new Date(filter.to) : null,
    limit: filter.limit,
  });
  return records.map(toPublicationWire);
}

// ---------------------------------------------------------------------------
// Before a send
// ---------------------------------------------------------------------------

export type PublicationApprovalCheck =
  | { ok: true; record: PublicationRecord; fingerprint: string }
  | { ok: false; reason: "not_approved" | "account_changed" | "content_changed" | "forbidden_word" };

/**
 * The read-only half of the check (spec §3.3), without consequences: whether
 * `id` is in one of `statuses` under the approval `revisionId` (default: its
 * own), and the publication, the page's account, binding generation and model
 * and the uploaded files' bytes are still exactly what the person approved.
 * A sender whose step must not write before its admission (the Fansly
 * engine's plan, wall posts PR 6) reads this; returning a changed publication
 * to draft is `verifyApprovedPublication`'s.
 */
export async function checkApprovedPublication(db: Database, id: number, options: {
  statuses?: readonly PublicationStatus[];
  revisionId?: number;
} = {}): Promise<PublicationApprovalCheck> {
  const statuses = options.statuses ?? ["approved"];
  const record = await getPublication(db, id);
  if (!record || !statuses.includes(record.status) || record.approvedRevisionId === null) return { ok: false, reason: "not_approved" };
  if (options.revisionId !== undefined && record.approvedRevisionId !== options.revisionId) return { ok: false, reason: "not_approved" };
  const [revision, page] = await Promise.all([
    getPublicationRevision(db, record.approvedRevisionId),
    getPublicationPageFacts(db, record.pageId),
  ]);
  if (!revision || !page) return { ok: false, reason: "not_approved" };
  const content = contentOf(record);
  // A vault album approved with no album of its own: the album its send found
  // or made, which Hub records on it while it goes (setPublicationVaultAlbumRef),
  // is where it goes, not a change to what the person approved.
  if (record.kind === "vault_album" && record.status === "submitting" && approvedAlbumRef(revision.form) === null) content.vaultAlbumRef = null;
  const { fingerprint } = publicationApprovalForm({ publicationId: record.id, content, page, files: await filesOf(db, content) });
  if (fingerprint === revision.fingerprint) {
    // The model's dictionary as it is now, not as it was at approval: a word added since stops the send. A read that
    // fails throws — nothing goes past a dictionary Hub could not read.
    const rules = await readModelForbiddenRules(db, page.modelId);
    if (findForbiddenWords(content.text, rules).some((hit) => hit.rule.severity === "blocking")) return { ok: false, reason: "forbidden_word" };
    return { ok: true, record, fingerprint };
  }
  const accountChanged = page.id !== revision.pageId
    || page.platformAccountRef !== revision.platformAccountRef
    || page.ofapiAccountRef !== revision.ofapiAccountRef
    || page.ofapiBindingGeneration !== revision.ofapiBindingGeneration
    || page.modelId !== revision.modelId
    || page.status !== "active";
  return { ok: false, reason: accountChanged ? "account_changed" : "content_changed" };
}

/** The album an approved form names (0323); null: none, its send finds or makes one. */
function approvedAlbumRef(form: unknown): string | null {
  const albumRef = typeof form === "object" && form !== null ? (form as { albumRef?: unknown }).albumRef : undefined;
  return typeof albumRef === "string" && albumRef !== "" ? albumRef : null;
}

/**
 * Every sender calls this right before it acts on an approved publication
 * (spec §3.3): the publication, the page's account, binding generation and
 * model, and the uploaded files' bytes must still be exactly what the person
 * approved. Anything else returns the publication to draft, by Hub, with the
 * reason — a person approves it again.
 */
export async function verifyApprovedPublication(db: Database, id: number): Promise<PublicationApprovalCheck> {
  const check = await checkApprovedPublication(db, id);
  if (check.ok || check.reason === "not_approved") return check;
  await transitionPublication(db, {
    id, from: "approved", to: "draft", actor: { kind: "hub" }, reason: check.reason, clearApproval: true,
  });
  return check;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export function toPublicationSettingsWire(page: { label: string; platform: string }, settings: PagePublishingSettingsRecord) {
  return {
    pageLabel: page.label,
    platform: page.platform as PublicationWire["platform"],
    enabled: settings.enabled,
    autostopReason: settings.autostopReason,
    autostoppedAt: settings.autostoppedAt?.toISOString() ?? null,
    paidPriceMinMills: settings.paidPriceMinMills === null ? null : millsToNumber(settings.paidPriceMinMills),
    paidPriceMaxMills: settings.paidPriceMaxMills === null ? null : millsToNumber(settings.paidPriceMaxMills),
    repostThresholdDays: settings.repostThresholdDays,
    dailyLimit: settings.dailyLimit,
    updatedAt: settings.updatedAt?.toISOString() ?? null,
  };
}

/** Each page's settings, with what stops its approved posts now (the platform's switches and key, or its own). */
export async function listPublicationSettings(db: Database, pages: ReadonlyArray<{ id: number; label: string; platform: string }>, sending: OnlyfansSending) {
  const settings = await listPagePublishingSettings(db, pages.map((page) => page.id));
  return pages.map((page, index) => {
    const own = settings[index] as PagePublishingSettingsRecord;
    return { ...toPublicationSettingsWire(page, own), lock: pagePublishingLock(page, own, sending) };
  });
}

export async function updatePublicationSettings(db: Database, input: {
  page: { id: number; label: string; platform: string };
  body: { enabled: boolean; paidPriceMinMills: number | null; paidPriceMaxMills: number | null; repostThresholdDays: number; dailyLimit: number | null };
  userId: number;
}) {
  const settings = await upsertPagePublishingSettings(db, {
    pageId: input.page.id,
    enabled: input.body.enabled,
    paidPriceMinMills: input.body.paidPriceMinMills === null ? null : millsFromInteger(input.body.paidPriceMinMills),
    paidPriceMaxMills: input.body.paidPriceMaxMills === null ? null : millsFromInteger(input.body.paidPriceMaxMills),
    repostThresholdDays: input.body.repostThresholdDays,
    dailyLimit: input.body.dailyLimit,
    updatedByUserId: input.userId,
  });
  return toPublicationSettingsWire(input.page, settings);
}
