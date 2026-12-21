import type { FanslyWriteCommandRecord, FanslyWriteFileFacts, FanslyWriteStep } from "@agency_hub_core/db";
import {
  buildFanslyWireTarget,
  describeFanslyWrite,
  FANSLY_PUBLISH_FACTS_VERIFIED,
  FANSLY_WIRE_BASE_PATH,
  fanslyWriteFingerprint,
  VAULT_MEDIA_HEAD_CURSOR,
  type FanslyPublishAttachment,
  type FanslyPublishAudience,
  type FanslyPublishMedia,
  type FanslyReplyLock,
  type FanslyWireId,
  type FanslyWireParams,
} from "@agency_hub_core/fansly";

import type { RequestPlan } from "../../engine/resource.ts";
import { fanslyDispatchKindOfStep, FANSLY_WRITE_STEP_ROUTES } from "./commands.ts";
import { answeredPart, fanslyAlbumCardsOf, fanslyCardName, fanslyReadIndexOf, fanslyUploadFailed, subItemOf } from "./uploads.ts";
import { isRecord } from "../lib/values.ts";

export { subItemOf } from "./uploads.ts";

// Every Fansly write request is DERIVED, never stored as given (spec §5, plan
// PR 6): from the approved form of the publication (the frozen revision a
// person approved, `publication_revisions.form`) and the recorded results of
// the dispatch's earlier steps (the upload's id, the media, the account media,
// the bundle). Nothing a caller passes becomes a body. Each derivation checks
// what it takes against the approval — the file's bytes (its sha256), the
// price in mills, who sees it — and returns the request with its fingerprint
// (method, host, path with query, the body's sha256), which the admission
// records on the command before the send.
//
// The bodies are the site's, as the contract captured them
// (docs/plans/2026-10-23-wall-posts/fansly-publish-contract.md): one file
// becomes account media, several a bundle (the site makes one whenever a post
// has more than one file), each file with its own preview; who sees it and
// the price in the permissions; the post's walls as the site picks them. A
// vault album (0323, the contract §13): its new files go up into the vault
// alone ("Upload to Vault"), the album is created when the approval names
// none, and every file of the approval is added to it in one request, last
// first — the album shows the last added first.

/** A scheduled post is withdrawn no later than this before its time (spec §6, §8.2). */
export const FANSLY_WITHDRAW_LEAD_MS = 15 * 60_000;

/** A post goes into Fansly's schedule no later than this before its time: a
 *  post sent now (`scheduledFor: 0`) is not captured (the contract §10), so a
 *  post whose time is closer than this is not sent at all — never "now". */
export const FANSLY_SCHEDULE_LEAD_MS = 5 * 60_000;

/** One file of the approved form. */
export interface ApprovedFormMedia {
  role: "media" | "preview";
  position: number;
  source: "vault" | "file";
  mediaRef: string | null;
  fileId: number | null;
  fileSha256: string | null;
  /** Its attachment: 0 the post's own, 1… an extra one (0319; absent: 0). */
  attachment: number;
  /** The name the draft gave the file (0349; absent or null: the file's own name in Hub). */
  name?: string | null;
}

/** An extra attachment of a post and who sees it (0319, the contract §12.2). */
export interface ApprovedExtraAttachment {
  attachment: number;
  access: "everyone" | "subscribers" | "paid";
  tierRefs: string[];
  priceMills: number | null;
  subscribersOnly: boolean;
}

/** The item of an attachment's account media or bundle: the post's own `''`, an extra one `attachment:N`. */
export function fanslyAttachmentItem(attachment: number): string {
  return attachment === 0 ? "" : `attachment:${attachment}`;
}

/** The attachment an account media's or a bundle's item names; null: none. */
export function fanslyAttachmentOfItem(item: string): number | null {
  if (item === "") return 0;
  const match = /^attachment:([1-9])$/.exec(item);
  return match === null ? null : Number(match[1]);
}

/** The approved form (`publicationApprovalForm`, v1), as a write reads it. */
export interface ApprovedForm {
  publicationId: number;
  kind: "fyp_post" | "subscriber_post" | "paid_post" | "story" | "vault_album";
  /** A vault album's text is its title. */
  text: string;
  publishAtMs: number;
  expiresAtMs: number | null;
  wallRefs: string[];
  tierRefs: string[];
  /** Mills (1000 = $1); a paid post's, or what others pay for a subscriber post. */
  priceMills: number | null;
  /** The walls it is pinned on (0317; absent from older forms: none). */
  pinWallRefs: string[];
  /** Who may reply, any of them (0317; absent: everyone). */
  replyLock: FanslyReplyLock[];
  /** A paid post only subscribers buy (0317; absent: anyone buys it). */
  subscribersOnly: boolean;
  /** The attachments after the post's own (0319; absent: none). */
  extraAttachments: ApprovedExtraAttachment[];
  /** A vault album's album on Fansly as approved (0323); null: its create makes one. */
  albumRef: string | null;
  media: ApprovedFormMedia[];
}

function strings(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value as string[] : null;
}

/** The revision's form, or null when it is not a v1 form this reads whole. */
export function parseApprovedForm(form: unknown): ApprovedForm | null {
  if (!isRecord(form) || form.v !== 1) return null;
  const kind = form.kind;
  if (kind !== "fyp_post" && kind !== "subscriber_post" && kind !== "paid_post" && kind !== "story" && kind !== "vault_album") return null;
  const publishAtMs = typeof form.publishAt === "string" ? Date.parse(form.publishAt) : Number.NaN;
  const expiresAtMs = form.expiresAt === null ? null : typeof form.expiresAt === "string" ? Date.parse(form.expiresAt) : Number.NaN;
  const walls = strings(form.wallRefs);
  const tiers = strings(form.tierRefs);
  const price = form.priceMills === null ? null : typeof form.priceMills === "string" && /^[1-9][0-9]*$/.test(form.priceMills) ? Number(form.priceMills) : Number.NaN;
  if (!Number.isFinite(publishAtMs) || (expiresAtMs !== null && !Number.isFinite(expiresAtMs)) || walls === null || tiers === null) return null;
  if (price !== null && !Number.isSafeInteger(price)) return null;
  // The options added after v1 (0317): absent when not set.
  const pins = form.pinWallRefs === undefined ? [] : strings(form.pinWallRefs);
  const lock = form.replyLock === undefined ? [] : strings(form.replyLock);
  if (pins === null || lock === null || !lock.every((who) => who === "followers" || who === "subscribers")) return null;
  if (form.subscribersOnly !== undefined && form.subscribersOnly !== true) return null;
  if (typeof form.text !== "string" || typeof form.publicationId !== "number" || !Array.isArray(form.media)) return null;
  // A vault album's album (0323): in its form only, null when it is to be made.
  const albumRef = form.albumRef === undefined || form.albumRef === null ? null : typeof form.albumRef === "string" && form.albumRef !== "" ? form.albumRef : undefined;
  if (albumRef === undefined || (albumRef !== null && kind !== "vault_album")) return null;
  const media: ApprovedFormMedia[] = [];
  for (const raw of form.media) {
    if (!isRecord(raw) || (raw.role !== "media" && raw.role !== "preview") || (raw.source !== "vault" && raw.source !== "file")) return null;
    if (typeof raw.position !== "number" || !Number.isSafeInteger(raw.position)) return null;
    const attachment = raw.attachment === undefined ? 0 : raw.attachment;
    if (typeof attachment !== "number" || !Number.isSafeInteger(attachment) || attachment < 0 || attachment > 9) return null;
    media.push({
      role: raw.role,
      position: raw.position,
      source: raw.source,
      mediaRef: typeof raw.mediaRef === "string" ? raw.mediaRef : null,
      fileId: typeof raw.fileId === "number" ? raw.fileId : null,
      fileSha256: typeof raw.fileSha256 === "string" ? raw.fileSha256 : null,
      attachment,
      name: typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name : null,
    });
  }
  const extraAttachments: ApprovedExtraAttachment[] = [];
  if (form.extraAttachments !== undefined) {
    if (!Array.isArray(form.extraAttachments)) return null;
    for (const raw of form.extraAttachments) {
      if (!isRecord(raw) || typeof raw.attachment !== "number" || !Number.isSafeInteger(raw.attachment) || raw.attachment < 1 || raw.attachment > 9) return null;
      if (raw.access !== "everyone" && raw.access !== "subscribers" && raw.access !== "paid") return null;
      const tierRefs = strings(raw.tierRefs);
      const priceMills = raw.priceMills === null ? null : typeof raw.priceMills === "string" && /^[1-9][0-9]*$/.test(raw.priceMills) ? Number(raw.priceMills) : Number.NaN;
      if (tierRefs === null || (priceMills !== null && !Number.isSafeInteger(priceMills)) || typeof raw.subscribersOnly !== "boolean") return null;
      extraAttachments.push({ attachment: raw.attachment, access: raw.access, tierRefs, priceMills, subscribersOnly: raw.subscribersOnly });
    }
  }
  return {
    publicationId: form.publicationId,
    kind,
    text: form.text,
    publishAtMs,
    expiresAtMs,
    wallRefs: walls,
    tierRefs: tiers,
    priceMills: price,
    pinWallRefs: pins,
    replyLock: lock as FanslyReplyLock[],
    subscribersOnly: form.subscribersOnly === true,
    extraAttachments,
    albumRef,
    media,
  };
}

/** What a write reads of its page beside the approval (the contract §3–§4). */
export interface FanslyPageFacts {
  /** The page's mandatory "Posts" wall (`mainWall`): every post is saved to
   *  it by the server; the site names it only when no other wall is chosen. */
  mainWallRefs: readonly string[];
  /** The names of the page's subscription tiers, by their ids: a post for
   *  one tier carries its name as the site does. */
  tierNames: ReadonlyMap<string, string>;
}

export type AudienceOfApproval = { ok: true; audience: FanslyPublishAudience } | { ok: false; reason: string };

/**
 * Who sees the publication's files, as the approval says (spec §5, the
 * contract §3): a FYP post everyone; a story the subscribers (the site's
 * default for a story); a subscriber post the subscribers of every tier, or
 * of each tier named (with its name), and with a price whoever else pays it;
 * a paid post whoever pays its price — or, for subscribers only, the
 * subscribers of every tier or of the tiers named who pay it.
 */
export function approvedAudience(form: ApprovedForm, page: Pick<FanslyPageFacts, "tierNames">, attachment = 0): AudienceOfApproval {
  const refused = (reason: string): AudienceOfApproval => ({ ok: false, reason });
  const tiersOf = (refs: readonly string[]): Array<{ id: string; name: string }> | null => {
    const tiers: Array<{ id: string; name: string }> = [];
    for (const id of [...new Set(refs)].sort()) {
      const name = page.tierNames.get(id);
      if (name === undefined || name.trim() === "") return null;
      tiers.push({ id, name });
    }
    return tiers;
  };
  const paid = (priceMills: number | null, tierRefs: readonly string[], subscribersOnly: boolean): AudienceOfApproval => {
    if (priceMills === null) return refused("price_not_in_approval");
    if (!subscribersOnly) {
      return tierRefs.length > 0 ? refused("audience_not_in_approval") : { ok: true, audience: { kind: "price", priceMills, subscribers: null } };
    }
    const tiers = tiersOf(tierRefs);
    return tiers === null ? refused("tier_name_unknown") : { ok: true, audience: { kind: "price", priceMills, subscribers: tiers } };
  };
  if (attachment > 0) {
    // An extra attachment: its own audience (the contract §12.2).
    const extra = form.extraAttachments.find((candidate) => candidate.attachment === attachment);
    if (extra === undefined || form.kind === "story") return refused("attachment_not_in_approval");
    switch (extra.access) {
      case "everyone":
        return extra.priceMills === null && extra.tierRefs.length === 0 && !extra.subscribersOnly
          ? { ok: true, audience: { kind: "everyone" } }
          : refused("audience_not_in_approval");
      case "subscribers": {
        if (extra.subscribersOnly) return refused("audience_not_in_approval");
        const tiers = tiersOf(extra.tierRefs);
        return tiers === null ? refused("tier_name_unknown") : { ok: true, audience: { kind: "subscribers", tiers, priceMills: extra.priceMills } };
      }
      case "paid":
        return paid(extra.priceMills, extra.tierRefs, extra.subscribersOnly);
    }
  }
  if (form.subscribersOnly && form.kind !== "paid_post") return refused("audience_not_in_approval");
  switch (form.kind) {
    case "fyp_post":
      return form.priceMills === null && form.tierRefs.length === 0 ? { ok: true, audience: { kind: "everyone" } } : refused("audience_not_in_approval");
    case "story":
      return form.priceMills === null && form.tierRefs.length === 0
        ? { ok: true, audience: { kind: "subscribers", tiers: [], priceMills: null } }
        : refused("audience_not_in_approval");
    case "subscriber_post": {
      const tiers = tiersOf(form.tierRefs);
      return tiers === null ? refused("tier_name_unknown") : { ok: true, audience: { kind: "subscribers", tiers, priceMills: form.priceMills } };
    }
    case "paid_post":
      return paid(form.priceMills, form.tierRefs, form.subscribersOnly);
    case "vault_album":
      // Nobody sees an album: it is the page's own, its files sold or posted later.
      return refused("audience_not_in_approval");
  }
}

/** The walls a post names, as the site picks them (the contract §4): the
 *  walls chosen but the mandatory "Posts" wall — the server saves every post
 *  there itself — or, with none other chosen, that main wall. */
export function postWallIds(wallRefs: readonly string[], page: Pick<FanslyPageFacts, "mainWallRefs">): string[] | null {
  const chosen = [...new Set(wallRefs)].filter((ref) => !page.mainWallRefs.includes(ref)).sort();
  if (chosen.length > 0) return chosen;
  const main = wallRefs.find((ref) => page.mainWallRefs.includes(ref)) ?? page.mainWallRefs[0];
  return main === undefined ? null : [main];
}

function itemOf(media: Pick<ApprovedFormMedia, "role" | "position">): string {
  return `${media.role}:${media.position}`;
}

export interface WriteDeriveInput {
  command: Pick<FanslyWriteCommandRecord, "id" | "step" | "item" | "dispatchId" | "publicationId" | "createdAt"> & {
    /** The post a cancel or a delete was queued for (0369; absent on older rows). */
    postRef?: string | null;
  };
  dispatch: { kind: "create" | "withdraw" | "delete"; mode: string; revisionId: number };
  /** The approved form of the dispatch's revision. */
  form: ApprovedForm;
  /** The publication now: a withdraw and a delete take its post; a vault
   *  album's steps its album as its send recorded it (audit, 2026-11-04). */
  publication: { status: string; platformPostRef: string | null; vaultAlbumRef?: string | null };
  /** The uploaded files the form names, as they are now. */
  files: ReadonlyMap<number, FanslyWriteFileFacts>;
  /** The page's walls and tiers as Hub holds them now. */
  page: FanslyPageFacts;
  /** Every command of the dispatch: the earlier steps' recorded results. */
  commands: readonly FanslyWriteCommandRecord[];
  now: Date;
  /** The page's latest read of its schedule (a withdraw's): when its request
   *  was admitted, and the posts still scheduled in it. */
  schedule?: FanslyScheduleFacts | null;
  /** An upload part's bytes as read from the file on disk (wall posts PR 8):
   *  the range `fanslyPartRange` names, and their sha256. */
  partBytes?: { fileId: number; byteOffset: number; byteLength: number; sha256: string } | null;
  /** The media Fansly made of these bytes on the page before, by their
   *  sha256 (`listFanslyUploadedMedia`): a file whose upload this dispatch
   *  never began is that media, not uploaded again (the contract §12.7). */
  uploadedMedia?: ReadonlyMap<string, { mediaId: string; commandId: number }>;
}

/** What a command's request is, as its admission records it: a write's
 *  method, host, path, body and fingerprint (`describeFanslyWrite`) — or, for
 *  an upload's status read (wall posts PR 8), a command too, its GET's
 *  request line with an empty body and the fingerprint of that. */
export function describeFanslyCommandRequest(spec: FanslyWireId, params: unknown): { method: string; host: string; pathAndQuery: string; body: string; fingerprint: string } {
  // A read as a command: an upload's status on the upload API, a vault
  // album's page (0352) on the API.
  if (spec === "publish.upload_status" || spec === "vault.media") {
    const host = spec === "vault.media" ? "api" : "upload";
    const { pathname, search } = buildFanslyWireTarget(spec, params as never);
    const pathAndQuery = `${FANSLY_WIRE_BASE_PATH}${pathname}${search}`;
    return { method: "GET", host, pathAndQuery, body: "", fingerprint: fanslyWriteFingerprint({ method: "GET", host, pathAndQuery, body: "" }) };
  }
  return describeFanslyWrite(spec, params as never);
}

/** The bytes of one part of an upload (wall posts PR 8): its file and range —
 *  `index × partSize` up to `partSize` bytes, the last part the rest — from
 *  the approval and the create's answer. A refusal names why. */
export function fanslyPartRange(input: Pick<WriteDeriveInput, "command" | "form" | "files" | "commands">): { ok: true; fileId: number; byteOffset: number; byteLength: number } | { ok: false; reason: string } {
  try {
    const { file, partSize, index } = partOf(input);
    const byteOffset = index * partSize;
    return { ok: true, fileId: file.id, byteOffset, byteLength: Math.min(partSize, (file.byteSize as number) - byteOffset) };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.reason };
    throw error;
  }
}

/** The approved file, the create of its upload and its part of a part's
 *  command: every part of the file covered by the create's parts. */
function partOf(input: Pick<WriteDeriveInput, "command" | "form" | "files" | "commands">) {
  const sub = subItemOf(input.command.item, "part") ?? refuse("item_not_a_part");
  const { media, file } = approvedFile(input.form, input.files, sub.base);
  const created = createdUpload(input.commands, media, sub.base);
  const partSize = created.result?.partSize;
  const partCount = created.result?.partCount;
  if (typeof partSize !== "number" || typeof partCount !== "number" || partSize <= 0) refuse("upload_result_incomplete");
  if (partCount !== Math.ceil((file.byteSize as number) / partSize)) refuse("parts_do_not_cover_file");
  if (sub.index >= partCount) refuse("part_not_in_upload");
  const parts = created.result?.parts;
  const target = Array.isArray(parts) ? parts.find((part) => (part as { index?: unknown }).index === sub.index) as { host?: unknown; path?: unknown } | undefined : undefined;
  if (target === undefined || typeof target.host !== "string" || typeof target.path !== "string") refuse("part_not_in_upload");
  return { media, file, created, partSize, index: sub.index, host: target.host as string, path: target.path as string };
}

/** The approved file of an item, its bytes still the approved ones. */
function approvedFile(form: ApprovedForm, files: ReadonlyMap<number, FanslyWriteFileFacts>, item: string): { media: ApprovedFormMedia; file: FanslyWriteFileFacts } {
  const media = form.media.find((candidate) => itemOf(candidate) === item);
  if (media === undefined) refuse("item_not_in_approval");
  if (media.source !== "file" || media.fileId === null || media.fileSha256 === null) refuse("item_not_a_file");
  const file = files.get(media.fileId) ?? refuse("file_missing");
  if (file.contentSha256 !== media.fileSha256) refuse("file_changed");
  if (file.byteSize === null || file.byteSize <= 0 || file.mimeType === null) refuse("file_facts_missing");
  if (file.bytesDeletedAt !== null) refuse("file_bytes_deleted");
  return { media, file };
}

/** The answered create of an item's upload, of the approved bytes. */
function createdUpload(commands: readonly FanslyWriteCommandRecord[], media: ApprovedFormMedia, item: string): FanslyWriteCommandRecord {
  const created = answered(commands, "upload_create", item) ?? refuse("upload_not_created");
  const uploaded = (created.request as { facts?: { fileSha256?: unknown } } | null)?.facts?.fileSha256;
  if (media.fileSha256 === null || uploaded !== media.fileSha256) refuse("upload_of_other_bytes");
  return created;
}

/** A file's type as the site writes it when the create's answer gives none
 *  (the contract §2: 1 a photo, 2 a video). */
function uploadTypeOf(mimeType: string | null): number | null {
  if (mimeType?.startsWith("image/") === true) return 1;
  if (mimeType?.startsWith("video/") === true) return 2;
  return null;
}

/** What a withdrawal reads of the page's schedule (plan PR 9). */
export interface FanslyScheduleFacts {
  readAtMs: number;
  postIds: readonly string[];
  /** Each post's time in that read (a cancel of a post with no Hub publication, 0369). */
  entries?: ReadonlyArray<{ postId: string; publishAtMs: number | null }>;
}

/** What a derived request was made of, kept with it (the attempt's
 *  `request.step`, the command's `request.facts`). */
export interface WriteDerivedFacts {
  commandId: number;
  /** Null: a post with no Hub publication (0369), no dispatch or approval. */
  dispatchId: number | null;
  revisionId: number | null;
  step: FanslyWriteStep;
  item: string;
  /** The uploaded file's sha256 an upload was checked against. */
  fileSha256?: string;
  /** The earlier commands whose results the request is made of. */
  from: number[];
  /** The request's fingerprint (method, host, path with query, body). */
  fingerprint: string;
}

export type WriteDerivation =
  | {
    ok: true;
    request: RequestPlan;
    write: { method: string; host: string; pathAndQuery: string; body: string; fingerprint: string };
    facts: WriteDerivedFacts;
  }
  | { ok: false; reason: string };

type Built<I extends FanslyWireId> = { spec: I; params: FanslyWireParams<I>; fileSha256?: string; from: number[] };

class Refused extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

function refuse(reason: string): never {
  throw new Refused(reason);
}

/** The answered command of `step` for `item`, or null. */
function answered(commands: readonly FanslyWriteCommandRecord[], step: FanslyWriteStep, item = ""): FanslyWriteCommandRecord | null {
  return commands.find((command) => command.step === step && command.item === item && command.state === "answered") ?? null;
}

function resultString(command: FanslyWriteCommandRecord, key: string): string | null {
  const value = command.result?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function mediaOf(form: ApprovedForm, role: "media" | "preview", attachment = 0): ApprovedFormMedia[] {
  return form.media.filter((media) => media.role === role && media.attachment === attachment).sort((a, b) => a.position - b.position);
}

/** The attachments of a post that carry files, in order: the post's own, then the extra ones. */
function attachmentsWithFiles(form: ApprovedForm): number[] {
  return [0, ...form.extraAttachments.map((extra) => extra.attachment).sort((a, b) => a - b)]
    .filter((attachment) => mediaOf(form, "media", attachment).length > 0);
}

/** The files of an attachment in their order, each with its own preview —
 *  the preview of the same position (the contract §3: a preview is a file's
 *  own, its media's `previewId`). A preview without its file is refused. */
function fileModels(
  form: ApprovedForm,
  commands: readonly FanslyWriteCommandRecord[],
  from: number[],
  attachment = 0,
  uploadedMedia?: ReadonlyMap<string, { mediaId: string; commandId: number }>,
): FanslyPublishMedia[] {
  const files = mediaOf(form, "media", attachment);
  const previews = mediaOf(form, "preview", attachment);
  if (previews.some((preview) => !files.some((file) => file.position === preview.position))) refuse("preview_without_its_file");
  return files.map((file) => {
    const preview = previews.find((candidate) => candidate.position === file.position);
    return {
      mediaId: mediaIdOf(file, commands, from, uploadedMedia) ?? refuse("media_not_ready"),
      previewId: preview === undefined ? null : mediaIdOf(preview, commands, from, uploadedMedia) ?? refuse("preview_not_ready"),
    };
  });
}

function audienceOf(input: WriteDeriveInput, attachment = 0): FanslyPublishAudience {
  const approved = approvedAudience(input.form, input.page, attachment);
  return approved.ok ? approved.audience : refuse(approved.reason);
}

/**
 * The Fansly media id of one file of the form: a vault file's own ref, or the
 * media an upload of exactly this file (its sha256, under this dispatch)
 * became. Null: not known yet.
 */
function mediaIdOf(
  media: ApprovedFormMedia,
  commands: readonly FanslyWriteCommandRecord[],
  from: number[],
  uploadedMedia?: ReadonlyMap<string, { mediaId: string; commandId: number }>,
): string | null {
  if (media.source === "vault") return media.mediaRef;
  const item = itemOf(media);
  const created = answered(commands, "upload_create", item);
  if (created === null) {
    // Bytes the page's account already has, whose upload this dispatch never
    // began: the media they became before.
    const begun = commands.some((command) => command.step === "upload_create" && command.item === item && command.state !== "refused");
    const before = begun || media.fileSha256 === null ? undefined : uploadedMedia?.get(media.fileSha256);
    if (before === undefined) return null;
    from.push(before.commandId);
    return before.mediaId;
  }
  // The upload must be of the approved bytes.
  const uploaded = (created.request as { facts?: { fileSha256?: unknown } } | null)?.facts?.fileSha256;
  if (media.fileSha256 === null || uploaded !== media.fileSha256) refuse("upload_of_other_bytes");
  // The media is the one a read of the upload found done (the contract §2:
  // `status 6` brings the `mediaId`; the completion answers it null).
  const done = commands.find((command) => command.step === "upload_status" && subItemOf(command.item, "poll")?.base === item
    && command.state === "answered" && command.result?.done === true && resultString(command, "mediaId") !== null);
  if (done === undefined) return null;
  from.push(created.id, done.id);
  return resultString(done, "mediaId");
}

function build(input: WriteDeriveInput): Built<FanslyWireId> {
  const { command, form, commands } = input;
  const from: number[] = [];
  if (fanslyDispatchKindOfStep(command.step) !== input.dispatch.kind) refuse("step_not_of_dispatch");
  switch (command.step) {
    case "upload_create": {
      const media = form.media.find((candidate) => itemOf(candidate) === command.item);
      if (media === undefined) refuse("item_not_in_approval");
      if (media.source !== "file" || media.fileId === null || media.fileSha256 === null) refuse("item_not_a_file");
      const file = input.files.get(media.fileId);
      if (file === undefined) refuse("file_missing");
      // The bytes are the ones the person approved.
      if (file.contentSha256 !== media.fileSha256) refuse("file_changed");
      if (file.byteSize === null || file.byteSize <= 0 || file.mimeType === null) refuse("file_facts_missing");
      if (file.bytesDeletedAt !== null) refuse("file_bytes_deleted");
      // The name the draft gave the file, else Hub's own (0349): the vault names a new media by it.
      const named = media.name ?? file.originalName;
      const fileName = named !== null && named.trim() !== "" ? named : file.contentSha256.slice(0, 16);
      // A vault album's file goes into the vault alone (the contract §13).
      const vault = form.kind === "vault_album";
      return { spec: "publish.upload_create", params: { fileSize: file.byteSize, mimeType: file.mimeType, fileName, ...(vault ? { vault } : {}) }, fileSha256: file.contentSha256, from };
    }
    case "upload_part": {
      // One part of the approved bytes (wall posts PR 8), in order: its
      // range of the file, its storage host and path as the create named
      // them, and the sha256 of the bytes read from disk for that range.
      const part = partOf(input);
      const byteOffset = part.index * part.partSize;
      const byteLength = Math.min(part.partSize, (part.file.byteSize as number) - byteOffset);
      const bytes = input.partBytes ?? refuse("part_bytes_unread");
      if (bytes.fileId !== part.file.id || bytes.byteOffset !== byteOffset || bytes.byteLength !== byteLength) refuse("part_bytes_of_another_range");
      from.push(part.created.id);
      return {
        spec: "publish.upload_part",
        params: { uploadCommandId: part.created.id, partIndex: part.index, host: part.host, path: part.path, fileId: part.file.id, byteOffset, byteLength, partSha256: bytes.sha256 },
        fileSha256: part.file.contentSha256,
        from,
      };
    }
    case "upload_complete": {
      // The parts' ETags, each from its part's own answered command.
      const { media, file } = approvedFile(form, input.files, command.item);
      const created = createdUpload(commands, media, command.item);
      const uploadId = resultString(created, "uploadId");
      const partSize = created.result?.partSize;
      const partCount = created.result?.partCount;
      const uploadType = typeof created.result?.uploadType === "number" ? created.result.uploadType as number : uploadTypeOf(file.mimeType);
      if (uploadId === null || typeof partSize !== "number" || typeof partCount !== "number" || uploadType === null) refuse("upload_result_incomplete");
      const parts: Array<{ index: number; eTag: string }> = [];
      for (let index = 0; index < partCount; index += 1) {
        // Each part's answered try (0347: a lost answer's part goes again).
        const part = answeredPart(commands, command.item, index) ?? refuse("upload_parts_not_recorded");
        parts.push({ index, eTag: resultString(part, "eTag") ?? refuse("upload_parts_not_recorded") });
        from.push(part.id);
      }
      from.push(created.id);
      return { spec: "publish.upload_complete", params: { uploadId, uploadType, partSize, parts }, fileSha256: file.contentSha256, from };
    }
    case "upload_status": {
      // A read of the upload by its id: after its completion went (answered,
      // or its answer lost — the read reconciles it, the contract §2).
      const sub = subItemOf(command.item, "poll") ?? refuse("item_not_a_poll");
      const { media, file } = approvedFile(form, input.files, sub.base);
      const created = createdUpload(commands, media, sub.base);
      const completion = commands.find((candidate) => candidate.step === "upload_complete" && candidate.item === sub.base && (candidate.state === "answered" || candidate.state === "unknown"));
      if (completion === undefined) refuse("upload_not_completed");
      const uploadId = resultString(created, "uploadId") ?? refuse("upload_result_incomplete");
      from.push(created.id, completion.id);
      return { spec: "publish.upload_status", params: { uploadId }, fileSha256: file.contentSha256, from };
    }
    case "account_media": {
      // One file of one attachment (the contract §3: several make a bundle
      // instead; §12.2: each attachment its own).
      const attachment = fanslyAttachmentOfItem(command.item) ?? refuse("item_not_of_step");
      if (form.kind === "vault_album") refuse("vault_album_is_no_post");
      if (form.kind === "story" && attachment !== 0) refuse("item_not_of_step");
      const audience = audienceOf(input, attachment);
      const files = mediaOf(form, "media", attachment);
      if (files.length === 0) refuse("no_media");
      if (files.length !== 1) refuse(form.kind === "story" ? "story_not_one_file" : "several_files_are_a_bundle");
      return { spec: "publish.account_media", params: { media: fileModels(form, commands, from, attachment, input.uploadedMedia), audience }, from };
    }
    case "account_media_bundle": {
      // Several files of one attachment, for its audience (the contract §3).
      const attachment = fanslyAttachmentOfItem(command.item) ?? refuse("item_not_of_step");
      if (form.kind === "vault_album") refuse("vault_album_is_no_post");
      if (form.kind === "story") refuse("story_not_one_file");
      const audience = audienceOf(input, attachment);
      if (mediaOf(form, "media", attachment).length < 2) refuse("bundle_of_one_file");
      return { spec: "publish.account_media_bundle", params: { media: fileModels(form, commands, from, attachment, input.uploadedMedia), audience }, from };
    }
    case "post": {
      if (command.item !== "") refuse("item_not_of_step");
      if (form.kind === "story") refuse("story_is_no_post");
      if (form.kind === "vault_album") refuse("vault_album_is_no_post");
      // Each attachment with files, in order: several files go as one
      // bundle (the contract §3), `pos` its place (§12.2).
      const attachments: FanslyPublishAttachment[] = [];
      for (const attachment of attachmentsWithFiles(form)) {
        const item = fanslyAttachmentItem(attachment);
        const pos = attachments.length;
        if (mediaOf(form, "media", attachment).length > 1) {
          const bundle = answered(commands, "account_media_bundle", item) ?? refuse("bundle_missing");
          const bundleId = resultString(bundle, "bundleId") ?? refuse("bundle_incomplete");
          attachments.push({ contentId: bundleId, contentType: 2, pos });
          from.push(bundle.id);
        } else {
          const accountMedia = answered(commands, "account_media", item) ?? refuse("account_media_missing");
          const ids = accountMedia.result?.accountMediaIds;
          if (!Array.isArray(ids) || ids.length !== 1 || typeof ids[0] !== "string") refuse("account_media_incomplete");
          attachments.push({ contentId: ids[0] as string, contentType: 1, pos });
          from.push(accountMedia.id);
        }
      }
      if (form.kind === "paid_post" && mediaOf(form, "media").length === 0) refuse("paid_post_without_media");
      // Its text alone is seen by whoever sees the wall: a subscriber post with
      // no file, or tiers on no file of its own, closes nothing.
      if (form.kind === "subscriber_post" && mediaOf(form, "media").length === 0 && (attachments.length === 0 || form.tierRefs.length > 0)) {
        refuse("subscriber_post_without_media");
      }
      const wallIds = postWallIds(form.wallRefs, input.page) ?? refuse("walls_missing");
      // Only into Fansly's schedule, well ahead of its time: a post sent now
      // is not captured (the contract §10).
      if (input.dispatch.mode === "now" && !FANSLY_PUBLISH_FACTS_VERIFIED.immediatePost) refuse("immediate_post_unverified");
      const scheduledForMs = input.dispatch.mode === "now" ? 0 : form.publishAtMs;
      if (scheduledForMs !== 0 && scheduledForMs - input.now.getTime() < FANSLY_SCHEDULE_LEAD_MS) refuse("too_close_to_schedule");
      return {
        spec: "publish.post",
        params: {
          content: form.text,
          attachments,
          scheduledForMs,
          expiresAtMs: form.expiresAtMs ?? 0,
          wallIds,
          fyp: form.kind === "fyp_post",
          pinWallIds: form.pinWallRefs,
          replyLock: form.replyLock,
        },
        from,
      };
    }
    case "story": {
      if (command.item !== "") refuse("item_not_of_step");
      if (form.kind !== "story") refuse("not_a_story");
      const accountMedia = answered(commands, "account_media") ?? refuse("account_media_missing");
      const ids = accountMedia.result?.accountMediaIds;
      if (!Array.isArray(ids) || ids.length !== 1 || typeof ids[0] !== "string") refuse("account_media_incomplete");
      from.push(accountMedia.id);
      return { spec: "publish.story", params: { contentId: ids[0] as string, contentType: 1 }, from };
    }
    case "post_cancel": {
      if (command.item !== "") refuse("item_not_of_step");
      if (input.publication.status !== "scheduled") refuse("not_scheduled");
      const postId = input.publication.platformPostRef ?? refuse("no_platform_post");
      // The post it was queued for, the one row that holds it (0369).
      if ((command.postRef ?? postId) !== postId) refuse("post_ref_moved");
      // Only well before its time: a cancel next to the publication could
      // meet a post that already went out (spec §8.2).
      if (form.publishAtMs - input.now.getTime() < FANSLY_WITHDRAW_LEAD_MS) refuse("too_close_to_publish");
      // And only after a fresh read of the page's schedule — asked for after
      // the withdrawal was — still shows it (spec §6, §8.2).
      const schedule = input.schedule ?? refuse("schedule_not_read");
      if (schedule.readAtMs <= command.createdAt.getTime()) refuse("schedule_not_fresh");
      if (!schedule.postIds.includes(postId)) refuse("not_in_schedule");
      return { spec: "publish.post_cancel", params: { postId }, from };
    }
    case "post_delete": {
      // The owner's deletion of a post Hub published (0305): only a post out
      // on the wall, under the id it is there with — the publication's after
      // "published" (a scheduled post that went out took a new id, the
      // contract §5: the check recorded the one it found it under). A story
      // is not deleted by this route.
      if (command.item !== "") refuse("item_not_of_step");
      if (form.kind === "story") refuse("story_is_no_post");
      if (form.kind === "vault_album") refuse("vault_album_is_no_post");
      if (input.publication.status !== "published") refuse("not_published");
      const postId = input.publication.platformPostRef ?? refuse("no_platform_post");
      if ((command.postRef ?? postId) !== postId) refuse("post_ref_moved");
      return { spec: "publish.post_delete", params: { postId }, from };
    }
    case "album_create": {
      // The album the approval names none of (0323): made with its title —
      // never once the publication holds one (audit, 2026-11-04: its send
      // found the page's, or made it already).
      if (command.item !== "") refuse("item_not_of_step");
      if (form.kind !== "vault_album") refuse("not_a_vault_album");
      if (form.albumRef !== null) refuse("album_in_approval");
      if ((input.publication.vaultAlbumRef ?? null) !== null) refuse("album_on_publication");
      return { spec: "publish.vault_album_create", params: { title: form.text.trim() }, from };
    }
    case "album_media": {
      // Every file of the approval, in one request, last first (the contract
      // §13): the album shows the last added first, so it shows them in the
      // approval's order; a file it holds already moves, never twice.
      if (command.item !== "") refuse("item_not_of_step");
      if (form.kind !== "vault_album") refuse("not_a_vault_album");
      // Its album: the approval's; else the one its create made; else the
      // page's one with its title its send found and recorded on the
      // publication (audit, 2026-11-04).
      const recorded = input.publication.vaultAlbumRef ?? null;
      let albumId = form.albumRef;
      if (albumId === null) {
        const created = answered(commands, "album_create");
        if (created === null) {
          albumId = recorded ?? refuse("album_not_created");
        } else {
          albumId = resultString(created, "albumId") ?? refuse("album_create_incomplete");
          from.push(created.id);
        }
      }
      // Once recorded, the publication's album is the one every step fills.
      if (recorded !== null && recorded !== albumId) refuse("album_not_the_publications");
      // A file that failed for itself goes without (0347): the album gets
      // the rest, the publication names it. A media named twice (two files
      // of the same bytes) is added once, where it first is.
      const files = mediaOf(form, "media").filter((file) => file.source !== "file" || !fanslyUploadFailed(itemOf(file), commands, input.now));
      if (files.length === 0) refuse("no_media");
      const mediaIds = [...new Set(files.map((file) => mediaIdOf(file, commands, from, input.uploadedMedia) ?? refuse("media_not_ready")))];
      return { spec: "publish.vault_album_media", params: { albumId, mediaIds: [...mediaIds].reverse() }, from };
    }
    case "album_rename": {
      // A card of the album named as its file (0347): a file Fansly already
      // had came back as its old media, under its old name. Only a file of
      // the approval, once the album holds its media.
      if (form.kind !== "vault_album") refuse("not_a_vault_album");
      const media = form.media.find((candidate) => candidate.role === "media" && itemOf(candidate) === command.item);
      if (media === undefined) refuse("item_not_in_approval");
      if (media.source !== "file" || media.fileId === null) refuse("item_not_a_file");
      const file = input.files.get(media.fileId) ?? refuse("file_missing");
      if (file.contentSha256 !== media.fileSha256) refuse("file_changed");
      const customFilename = fanslyCardName(media.name ?? file.originalName) ?? refuse("file_without_name");
      const added = answered(commands, "album_media") ?? refuse("album_media_not_answered");
      const albumId = resultString(added, "albumId") ?? refuse("album_media_incomplete");
      const mediaId = mediaIdOf(media, commands, from, input.uploadedMedia) ?? refuse("media_not_ready");
      // The media went into the album with that request.
      const sent = (() => {
        try {
          return JSON.parse(added.request?.body ?? "") as { mediaIds?: unknown };
        } catch {
          return null;
        }
      })();
      if (!Array.isArray(sent?.mediaIds) || !sent.mediaIds.includes(mediaId)) refuse("media_not_in_album");
      from.push(added.id);
      return { spec: "publish.vault_album_rename", params: { albumId, mediaId, customFilename }, from };
    }
    case "album_read": {
      // The album read back once its media are added (0352, audit
      // 2026-11-04): its top, a page a read, each from the last card of the
      // latest page before it that answered — a read whose answer was lost
      // is read again from the same card.
      if (form.kind !== "vault_album") refuse("not_a_vault_album");
      const index = fanslyReadIndexOf(command.item) ?? refuse("item_not_a_read");
      const added = answered(commands, "album_media") ?? refuse("album_media_not_answered");
      const albumId = resultString(added, "albumId") ?? refuse("album_media_incomplete");
      if ((input.publication.vaultAlbumRef ?? albumId) !== albumId) refuse("album_not_the_publications");
      from.push(added.id);
      const before = commands
        .filter((read) => read.step === "album_read" && read.state === "answered" && (fanslyReadIndexOf(read.item) ?? index) < index)
        .sort((a, b) => (fanslyReadIndexOf(a.item) ?? 0) - (fanslyReadIndexOf(b.item) ?? 0))
        .at(-1);
      if (before === undefined) return { spec: "vault.media", params: { albumId, before: VAULT_MEDIA_HEAD_CURSOR }, from };
      // A page that showed no card was the album's end: nothing after it.
      const cursor = fanslyAlbumCardsOf(before).at(-1)?.id ?? refuse("album_read_ended");
      from.push(before.id);
      return { spec: "vault.media", params: { albumId, before: cursor }, from };
    }
    case "album_edit":
    case "album_media_remove":
    case "album_delete":
      // An agent's new title of an album (0451), its removal of cards or its
      // delete of an album (0477): never a step of a publication.
      return refuse("step_without_publication");
    default:
      // A page change's step (0463): the `manage.background` module's, never a publication's.
      refuse("step_of_a_page_change");
  }
}

/** The Fansly media id of one file of the form, as the album's request takes
 *  it (`mediaIdOf`); null: not known yet, or not of the approved bytes. */
export function fanslyMediaIdOf(
  media: ApprovedFormMedia,
  commands: readonly FanslyWriteCommandRecord[],
  uploadedMedia?: ReadonlyMap<string, { mediaId: string; commandId: number }>,
): string | null {
  try {
    return mediaIdOf(media, commands, [], uploadedMedia);
  } catch (error) {
    if (error instanceof Refused) return null;
    throw error;
  }
}

/**
 * The request of one command, derived from the approval and the dispatch's
 * recorded results, with the checks that tie it to the approval: the route of
 * its step, the file's bytes, the price and who sees it. A refusal names why;
 * nothing is sent then.
 */
export function deriveFanslyWrite(input: WriteDeriveInput): WriteDerivation {
  if (input.form.publicationId !== input.command.publicationId) return { ok: false, reason: "approval_of_other_publication" };
  let built: Built<FanslyWireId>;
  try {
    built = build(input);
  } catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.reason };
    throw error;
  }
  if (built.spec !== FANSLY_WRITE_STEP_ROUTES[input.command.step]) return { ok: false, reason: "route_not_of_step" };
  // The price and the audience the body carries are the approval's — checked
  // on what goes, not on what was meant.
  const audience = (built.params as { audience?: FanslyPublishAudience }).audience;
  if (audience !== undefined) {
    const attachment = fanslyAttachmentOfItem(input.command.item);
    const approved: AudienceOfApproval = attachment === null ? { ok: false, reason: "item_not_of_step" } : approvedAudience(input.form, input.page, attachment);
    if (!approved.ok || JSON.stringify(audience) !== JSON.stringify(approved.audience)) return { ok: false, reason: "audience_not_approved" };
  }
  let write: ReturnType<typeof describeFanslyCommandRequest>;
  try {
    write = describeFanslyCommandRequest(built.spec, built.params);
  } catch (error) {
    // A parameter no request may carry: never sent.
    return { ok: false, reason: `body_invalid:${error instanceof Error ? error.message : String(error)}`.slice(0, 200) };
  }
  const facts: WriteDerivedFacts = {
    commandId: input.command.id,
    dispatchId: input.command.dispatchId,
    revisionId: input.dispatch.revisionId,
    step: input.command.step,
    item: input.command.item,
    ...(built.fileSha256 === undefined ? {} : { fileSha256: built.fileSha256 }),
    from: [...new Set(built.from)].sort((a, b) => a - b),
    fingerprint: write.fingerprint,
  };
  return { ok: true, request: { spec: built.spec, params: built.params, step: facts }, write, facts };
}

/**
 * The request of a cancel or a delete of a post with no Hub publication (owner
 * 2026-11-11, 0369): no approval to derive it from — the post is the
 * command's own `postRef`, the one Hub saw on the page before queueing it. A
 * cancel goes only once a read of the schedule taken after the command was
 * queued still shows the post, 15 minutes or more before that read's time for
 * it; a delete's post is on the wall, not in the schedule. Any other step
 * needs a publication.
 */
export function deriveFanslyPostCommand(input: {
  command: Pick<FanslyWriteCommandRecord, "id" | "step" | "item" | "postRef" | "createdAt">;
  schedule: FanslyScheduleFacts | null;
  now: Date;
}): WriteDerivation {
  const { command } = input;
  let built: Built<"publish.post_cancel" | "publish.post_delete">;
  try {
    if (command.item !== "") refuse("item_not_of_step");
    const postId = command.postRef ?? refuse("no_platform_post");
    if (command.step === "post_cancel") {
      const schedule = input.schedule ?? refuse("schedule_not_read");
      if (schedule.readAtMs <= command.createdAt.getTime()) refuse("schedule_not_fresh");
      const entries = (schedule.entries ?? []).filter((entry) => entry.postId === postId);
      if (entries.length === 0 || !schedule.postIds.includes(postId)) refuse("not_in_schedule");
      if (entries.length > 1) refuse("schedule_ambiguous");
      const publishAtMs = entries[0]!.publishAtMs ?? refuse("publish_time_unknown");
      // Never next to its time: the cancel could meet a post that already went out (spec §8.2).
      if (publishAtMs - input.now.getTime() < FANSLY_WITHDRAW_LEAD_MS) refuse("too_close_to_publish");
      built = { spec: "publish.post_cancel", params: { postId }, from: [] };
    } else if (command.step === "post_delete") {
      built = { spec: "publish.post_delete", params: { postId }, from: [] };
    } else {
      refuse("step_needs_publication");
    }
  } catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.reason };
    throw error;
  }
  if (built.spec !== FANSLY_WRITE_STEP_ROUTES[command.step]) return { ok: false, reason: "route_not_of_step" };
  let write: ReturnType<typeof describeFanslyCommandRequest>;
  try {
    write = describeFanslyCommandRequest(built.spec, built.params);
  } catch (error) {
    // A parameter no request may carry: never sent.
    return { ok: false, reason: `body_invalid:${error instanceof Error ? error.message : String(error)}`.slice(0, 200) };
  }
  const facts: WriteDerivedFacts = {
    commandId: command.id,
    dispatchId: null,
    revisionId: null,
    step: command.step,
    item: command.item,
    from: [],
    fingerprint: write.fingerprint,
  };
  return { ok: true, request: { spec: built.spec, params: built.params, step: facts }, write, facts };
}

/**
 * The request of an agent's new title of a page's vault album (0451): no
 * publication, no approval — the album, the title and the description as the
 * command's row names them (the description as Hub knew it when it was asked:
 * Fansly clears one the request leaves out).
 */
export function deriveFanslyAlbumEditCommand(input: {
  command: Pick<FanslyWriteCommandRecord, "id" | "step" | "item" | "albumEdit">;
}): WriteDerivation {
  const { command } = input;
  if (command.step !== "album_edit") return { ok: false, reason: "step_needs_publication" };
  if (command.item !== "") return { ok: false, reason: "item_not_of_step" };
  const edit = command.albumEdit ?? null;
  if (edit === null) return { ok: false, reason: "no_album" };
  const params = { albumId: edit.albumRef, title: edit.title, description: edit.description };
  let write: ReturnType<typeof describeFanslyCommandRequest>;
  try {
    write = describeFanslyCommandRequest("publish.vault_album_edit", params);
  } catch (error) {
    // A parameter no request may carry: never sent.
    return { ok: false, reason: `body_invalid:${error instanceof Error ? error.message : String(error)}`.slice(0, 200) };
  }
  const facts: WriteDerivedFacts = {
    commandId: command.id,
    dispatchId: null,
    revisionId: null,
    step: command.step,
    item: command.item,
    from: [],
    fingerprint: write.fingerprint,
  };
  return { ok: true, request: { spec: "publish.vault_album_edit", params, step: facts }, write, facts };
}

/**
 * The request of an agent's removal of cards from a page's vault album, or of
 * its delete of the album (0477): no publication, no approval — the album and
 * a removal's cards as the command's row names them, all the cards in one
 * request (the site's own «Remove»).
 */
export function deriveFanslyAlbumRemovalCommand(input: {
  command: Pick<FanslyWriteCommandRecord, "id" | "step" | "item" | "albumRemoval">;
}): WriteDerivation {
  const { command } = input;
  if (command.step !== "album_media_remove" && command.step !== "album_delete") return { ok: false, reason: "step_needs_publication" };
  if (command.item !== "") return { ok: false, reason: "item_not_of_step" };
  const removal = command.albumRemoval ?? null;
  if (removal === null) return { ok: false, reason: "no_album" };
  const remove = command.step === "album_media_remove";
  if (remove && (removal.mediaRefs === null || removal.mediaRefs.length === 0)) return { ok: false, reason: "no_media" };
  const spec = remove ? "publish.vault_album_media_remove" as const : "publish.vault_album_delete" as const;
  const params = remove ? { albumId: removal.albumRef, mediaIds: removal.mediaRefs! } : { albumId: removal.albumRef };
  let write: ReturnType<typeof describeFanslyCommandRequest>;
  try {
    write = describeFanslyCommandRequest(spec, params);
  } catch (error) {
    // A parameter no request may carry: never sent.
    return { ok: false, reason: `body_invalid:${error instanceof Error ? error.message : String(error)}`.slice(0, 200) };
  }
  const facts: WriteDerivedFacts = {
    commandId: command.id,
    dispatchId: null,
    revisionId: null,
    step: command.step,
    item: command.item,
    from: [],
    fingerprint: write.fingerprint,
  };
  return { ok: true, request: { spec, params, step: facts }, write, facts };
}
