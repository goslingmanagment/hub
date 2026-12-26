import { z } from "zod";

import {
  PUBLICATION_ACTOR_KINDS,
  PUBLICATION_APPROVE_BATCH_MAX,
  PUBLICATION_ATTACHMENT_ACCESS,
  PUBLICATION_AUTHOR_KINDS,
  PUBLICATION_EXTRA_ATTACHMENTS_MAX,
  PUBLICATION_FINDING_CODES,
  PUBLICATION_FINDING_SEVERITIES,
  PUBLICATION_KINDS,
  PUBLICATION_LOCKS,
  PUBLICATION_MEDIA_MAX,
  PUBLICATION_PREVIEWS_MAX,
  PUBLICATION_REPLY_LOCKS,
  PUBLICATION_STATUSES,
  PUBLICATION_TEXT_MAX_LENGTH,
  PUBLICATION_VAULT_ALBUM_MEDIA_MAX,
} from "@agency_hub_core/shared";

import { intId, isoDateTime, mills, platformEnum } from "./primitives.ts";
import { agentCursorString } from "./routes-agent.ts";

// Publications: wall posts Hub publishes on Fansly and OnlyFans
// (docs/plans/2026-10-23-wall-posts). Agents and people draft, a person
// approves, Hub publishes. Money is mills (1000 = $1), as everywhere in Hub.

export const publicationKindSchema = z.enum(PUBLICATION_KINDS);
export const publicationStatusSchema = z.enum(PUBLICATION_STATUSES);

/**
 * A file of the page's vault (the platform's media id) or one uploaded to Hub.
 * An uploaded file's `name` is the name this draft gives it: a vault album's
 * card is named by it (Hub keeps the same bytes once, under the name they first
 * came with); absent — the file's own name in Hub.
 */
export const publicationMediaInputSchema = z.discriminatedUnion("source", [
  z.strictObject({ source: z.literal("vault"), mediaRef: z.string().regex(/^[0-9A-Za-z_-]{1,64}$/) }),
  z.strictObject({ source: z.literal("file"), fileId: intId, name: z.string().trim().min(1).max(200).optional() }),
]);

const refList = z.array(z.string().regex(/^[0-9A-Za-z_-]{1,64}$/)).max(20);

/**
 * An extra attachment of a Fansly post, after the post's own (the contract
 * §12.2: one per "Upload" window, each with its own audience): `everyone`;
 * `subscribers` (of `tierRefs`, or of every tier; with `priceMills`, anyone
 * else buys it); `paid` (`priceMills`; only subscribers buy it with
 * `subscribersOnly`, of `tierRefs` or of every tier). Previews belong to one
 * with a price, `previews[i]` to `media[i]`.
 */
export const publicationExtraAttachmentInputSchema = z.strictObject({
  access: z.enum(PUBLICATION_ATTACHMENT_ACCESS),
  media: z.array(publicationMediaInputSchema).min(1).max(PUBLICATION_MEDIA_MAX),
  previews: z.array(publicationMediaInputSchema).max(PUBLICATION_PREVIEWS_MAX).default([]),
  tierRefs: refList.default([]),
  priceMills: mills.positive().nullable().default(null),
  subscribersOnly: z.boolean().default(false),
});

/**
 * What a draft says. Kind decides the rest: a vault album (Fansly) is its title
 * in `text` and its files in order, up to PUBLICATION_VAULT_ALBUM_MEDIA_MAX,
 * nothing else; a post has at most PUBLICATION_MEDIA_MAX; a story is one file; previews and a
 * price are a paid post's, or a Fansly subscriber post's that anyone else may
 * buy (its subscribers see it free); FYP, walls, pins, reply locks and tiers
 * exist on Fansly only, and a Fansly paid post may be for subscribers only. An empty
 * `wallRefs` on Fansly means the page's default wall, resolved when the draft
 * is saved so the approval freezes it.
 */
export const publicationContentSchema = z.strictObject({
  kind: publicationKindSchema,
  text: z.string().max(PUBLICATION_TEXT_MAX_LENGTH).default(""),
  media: z.array(publicationMediaInputSchema).max(PUBLICATION_VAULT_ALBUM_MEDIA_MAX),
  previews: z.array(publicationMediaInputSchema).max(PUBLICATION_PREVIEWS_MAX).default([]),
  publishAt: isoDateTime({ offset: true }),
  /** When the post leaves the wall; null = never. */
  expiresAt: isoDateTime({ offset: true }).nullable().default(null),
  wallRefs: refList.default([]),
  /** Fansly subscription tiers that see a subscriber post (any of them); empty = every subscriber. */
  tierRefs: refList.default([]),
  priceMills: mills.positive().nullable().default(null),
  /** "Перезалив": the person or agent says the file is posted again on purpose. */
  repost: z.boolean().default(false),
  /** Fansly: the walls the post is pinned on; each one of its walls. */
  pinWallRefs: refList.default([]),
  /** Fansly: who may reply — any of these; empty = everyone. */
  replyLock: z.array(z.enum(PUBLICATION_REPLY_LOCKS)).max(PUBLICATION_REPLY_LOCKS.length).default([]),
  /** Fansly paid post: only subscribers may buy it (of `tierRefs`, or of every tier). */
  subscribersOnly: z.boolean().default(false),
  /** Fansly: attachments after the post's own, each with its own audience. */
  extraAttachments: z.array(publicationExtraAttachmentInputSchema).max(PUBLICATION_EXTRA_ATTACHMENTS_MAX).default([]),
  /**
   * A vault album's album by its id, as `publication-get` printed it: the page's
   * album Hub knows (its album listing, or a publication of the page), whatever
   * its title now. Absent or null: the page's album titled `text`, else a new one.
   */
  vaultAlbumRef: z.string().regex(/^[0-9A-Za-z_-]{1,64}$/).nullable().optional(),
});
export type PublicationContentBody = z.infer<typeof publicationContentSchema>;

export const publicationCreateBodySchema = publicationContentSchema.extend({
  pageLabel: z.string().min(1),
});
export type PublicationCreateBody = z.infer<typeof publicationCreateBodySchema>;

export const publicationUpdateBodySchema = publicationContentSchema.extend({
  /** The version the editor saw; a newer one answers 409 publication_version_conflict. */
  version: z.number().int().positive(),
});
export type PublicationUpdateBody = z.infer<typeof publicationUpdateBodySchema>;

export const agentPublicationCreateBodySchema = publicationContentSchema.extend({
  /** The same key with the same body answers the same draft; with another body, 409. */
  idempotencyKey: z.string().min(1).max(200),
});
export type AgentPublicationCreateBody = z.infer<typeof agentPublicationCreateBodySchema>;

export const publicationFindingSchema = z.object({
  code: z.enum(PUBLICATION_FINDING_CODES),
  severity: z.enum(PUBLICATION_FINDING_SEVERITIES),
  /** Which media it is about: `vault:<ref>` or `file:<id>`. */
  mediaKey: z.string().nullable().default(null),
  /** When the file last went out, or the day in question. */
  at: z.string().nullable().default(null),
  /** The post or the publication it collides with. */
  postRef: z.string().nullable().default(null),
  publicationId: z.number().int().nullable().default(null),
  /** Numbers behind the finding: the range, the usual day, the count. */
  detail: z.record(z.string(), z.union([z.number(), z.string(), z.null()])).default({}),
});
export type PublicationFinding = z.infer<typeof publicationFindingSchema>;

export const publicationMediaSchema = z.object({
  role: z.enum(["media", "preview"]),
  position: z.number().int().nonnegative(),
  source: z.enum(["vault", "file"]),
  mediaRef: z.string().nullable(),
  fileId: z.number().int().nullable(),
  /** 0: the post's own attachment; 1…: an extra one (`extraAttachments`). */
  attachment: z.number().int().nonnegative(),
  /** The name the draft gives an uploaded file (a vault album's card); null: the file's own name in Hub. */
  name: z.string().nullable().default(null),
});

export const publicationExtraAttachmentSchema = z.object({
  attachment: z.number().int().positive(),
  access: z.enum(PUBLICATION_ATTACHMENT_ACCESS),
  tierRefs: z.array(z.string()),
  priceMills: mills.nullable(),
  subscribersOnly: z.boolean(),
});

// --- An OnlyFans vault album's run and price (8-docs 2026-11-12-of-vault-album, PR 5) ---

/** One file of an OnlyFans album, in the approval's order (first file first). */
export const publicationAlbumFileSchema = z.object({
  /** The draft's name, the file's own, or its place. */
  name: z.string(),
  bytes: z.number().int().nonnegative(),
  /**
   * pending: not worked on yet; in_album: the album holds it already; reused:
   * Hub uploaded these bytes to the page before (added by its id, not paid);
   * uploading; uploaded; failed: refused; unknown: its upload may have gone;
   * too_big: over what OnlyFansAPI takes, added by hand; not_tried: the
   * uploads stopped before it.
   */
  state: z.enum(["pending", "in_album", "reused", "uploading", "uploaded", "failed", "unknown", "too_big", "not_tried"]),
  /** Its upload's price (or the one read of a reused file); 0 when nothing is uploaded. */
  credits: z.number().int().nonnegative(),
});

/** The albums' credit account (OnlyFansAPI) as it stands now. */
export const publicationAlbumAccountSchema = z.object({
  /** The albums' day ceiling `onlyfansVaultDailyCredits`; 0 is a pause. */
  dailyCredits: z.number().int().nonnegative(),
  spentToday: z.number().int().nonnegative(),
  /** What is left today: the ceiling less what the albums spent and what the running ones may still spend. */
  left: z.number().int().nonnegative(),
  /** The last OnlyFansAPI balance Hub read; null: never read. */
  balance: z.number().int().nullable(),
  /** Display only: what 1,000 credits cost, in US cents (`onlyfansCreditCentsPer1000`). */
  centsPer1000: z.number().int().positive(),
});

/**
 * An OnlyFans vault album's run (null for anything else): its step, its files
 * by outcome and the credits — the price by the estimate (the one the
 * executor kept with the run once it started; before, the same function's
 * price of the files as they stand) and what it spent.
 */
export const publicationAlbumRunSchema = z.object({
  /** null: not started (a draft or an approved album). done: settled. */
  step: z.enum(["album", "contents", "uploads", "add", "read", "done"]).nullable(),
  files: z.number().int().nonnegative(),
  /** Uploaded by this run. */
  done: z.number().int().nonnegative(),
  /** Taken without paying: in the album already, or uploaded by Hub before. */
  reused: z.number().int().nonnegative(),
  refused: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative(),
  notTried: z.number().int().nonnegative(),
  tooBig: z.number().int().nonnegative(),
  /** The file uploading now. */
  currentFile: z.string().nullable(),
  estimateCredits: z.number().int().nonnegative(),
  spentCredits: z.number().int().nonnegative(),
  /** Why the uploads stopped: three_failures, price_exceeded, authorization_refused. */
  stopReason: z.string().nullable(),
  fileList: z.array(publicationAlbumFileSchema),
  /** The albums' account, for a draft or an approved album (what the approval window weighs the price against). */
  account: publicationAlbumAccountSchema.nullable(),
  /** The largest file the album sends by a link (onlyfansVaultLinkMaxMb, in bytes): a larger one is added by hand. */
  linkMaxBytes: z.number().int().positive(),
});
export type PublicationAlbumRun = z.infer<typeof publicationAlbumRunSchema>;

export const publicationSchema = z.object({
  id: intId,
  pageLabel: z.string(),
  platform: platformEnum,
  kind: publicationKindSchema,
  status: publicationStatusSchema,
  version: z.number().int().positive(),
  text: z.string(),
  publishAt: z.string(),
  expiresAt: z.string().nullable(),
  wallRefs: z.array(z.string()),
  tierRefs: z.array(z.string()),
  priceMills: mills.nullable(),
  repost: z.boolean(),
  pinWallRefs: z.array(z.string()),
  replyLock: z.array(z.enum(PUBLICATION_REPLY_LOCKS)),
  subscribersOnly: z.boolean(),
  extraAttachments: z.array(publicationExtraAttachmentSchema),
  media: z.array(publicationMediaSchema),
  findings: z.array(publicationFindingSchema),
  /** A blocking finding: the draft cannot be approved as it is. */
  blocked: z.boolean(),
  author: z.object({
    kind: z.enum(PUBLICATION_AUTHOR_KINDS),
    userId: z.number().int().nullable(),
    agentKeyId: z.number().int().nullable(),
  }),
  approvedRevisionId: z.number().int().nullable(),
  platformPostRef: z.string().nullable(),
  /** A vault album's album on Fansly: the one its draft named, or its title
   *  found, when it was drafted; else the one its send found or made, recorded
   *  as soon as it is known (null: none yet). A draft sent again with it goes
   *  into that album. */
  vaultAlbumRef: z.string().nullable(),
  statusReason: z.string().nullable(),
  previousPublicationId: z.number().int().nullable(),
  /**
   * Its withdrawal from the platform's schedule, when Hub sent one (plan PR 5b):
   * the command's state — prepared (never left; may be pressed again),
   * confirmed, rejected (nothing removed), indeterminate. The outcome itself is
   * the publication's status (withdrawn / unknown).
   */
  withdrawal: z.object({ state: z.string(), errorCode: z.string().nullable(), at: z.string() }).nullable(),
  /**
   * The deletion of its published Fansly post, when the owner asked for one:
   * its command's state in the same words — prepared (never left; may be
   * pressed again), dispatching, confirmed (Fansly answered; a fresh read
   * decides), rejected (Fansly said no: the post stays), unknown. The outcome
   * itself is the publication's status (withdrawn, reason
   * deleted_after_publish / unknown).
   */
  deletion: z.object({ state: z.string(), errorCode: z.string().nullable(), at: z.string() }).nullable(),
  /** An OnlyFans vault album's run and price (list and detail; null elsewhere and for anything else). */
  albumRun: publicationAlbumRunSchema.nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  statusChangedAt: z.string(),
});
export type PublicationWire = z.infer<typeof publicationSchema>;

export const publicationStatusEventSchema = z.object({
  fromStatus: publicationStatusSchema.nullable(),
  toStatus: publicationStatusSchema,
  actorKind: z.enum(PUBLICATION_ACTOR_KINDS),
  actorUserId: z.number().int().nullable(),
  actorAgentKeyId: z.number().int().nullable(),
  reason: z.string().nullable(),
  at: z.string(),
});

export const publicationDetailSchema = publicationSchema.extend({
  events: z.array(publicationStatusEventSchema),
  revision: z.object({
    id: intId,
    fingerprint: z.string(),
    approvedByUserId: z.number().int(),
    approvedAt: z.string(),
  }).nullable(),
});
export type PublicationDetail = z.infer<typeof publicationDetailSchema>;

/**
 * The card through the person's door (ContentOps' «Публикации», products package C2): the detail with the names of
 * who drafted, approved and moved the post — a person by the registry's display name, an agent by its key's name.
 * A login without a person in the registry has no name here: never the login itself.
 */
/**
 * Hub's words of a publication's codes, for the person's door (publication-words.ts, the one table): ContentOps shows
 * these and keeps no table of its own.
 */
export const publicationWordsSchema = z.object({
  /** The status's reason; null — none. */
  statusReason: z.string().nullable(),
  /** A vault album's reason, part by part with the files each names; null — not an album's. */
  statusReasonParts: z.array(z.object({ text: z.string(), names: z.array(z.string()) })).nullable(),
  /** Each check of the draft, in the order of `findings`. */
  findings: z.array(z.string()),
  /** What happened to the withdrawal or the deletion Hub sent, when the status does not say it; null — nothing. */
  command: z.string().nullable(),
});
export const personPublicationSchema = publicationSchema.extend({ words: publicationWordsSchema });
export const personPublicationListResponseSchema = z.object({ publications: z.array(personPublicationSchema) });

/** A vault album's run in words: progress, files left out, why the uploads stopped, the price, the day's ceiling. */
export const albumRunWordsSchema = z.object({
  landed: z.string(),
  current: z.string().nullable(),
  missing: z.string().nullable(),
  stop: z.string().nullable(),
  price: z.string(),
  ceiling: z.string().nullable(),
  files: z.array(z.object({ name: z.string(), size: z.string(), state: z.string() })),
});

export const personPublicationDetailSchema = publicationDetailSchema.extend({
  names: z.object({
    users: z.array(z.object({ id: z.number().int(), name: z.string() })),
    agentKeys: z.array(z.object({ id: z.number().int(), name: z.string() })),
  }),
  words: publicationWordsSchema.extend({
    /** Each journal row's reason, in the order of `events`. */
    events: z.array(z.string().nullable()),
    album: albumRunWordsSchema.nullable(),
  }),
});
export type PersonPublicationDetail = z.infer<typeof personPublicationDetailSchema>;

export const publicationListQuerySchema = z.object({
  pageLabel: z.string().min(1).optional(),
  /** Only the pages of this model (Hub's slug, any case): ContentOps' «Публикации» shows one model (products plan §2.4). */
  modelSlug: z.string().min(1).max(100).optional(),
  status: publicationStatusSchema.optional(),
  /** Publish time window, `from` inclusive, `to` exclusive. */
  from: isoDateTime({ offset: true }).optional(),
  to: isoDateTime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(500),
});
export const agentPublicationListQuerySchema = publicationListQuerySchema.omit({ pageLabel: true, modelSlug: true });

export const publicationListResponseSchema = z.object({ publications: z.array(publicationSchema) });

/**
 * The key's own publications whose `updatedAt` is at or after `since`, oldest
 * change first (owner 2026-10-29: ContentOps reads its statuses every 10
 * minutes). `updatedAt` moves with every status change, its reason, the
 * platform's post or album and every edit. Keep the greatest `updatedAt` you
 * saw and ask again from it minus an overlap; a row may come again.
 */
export const agentPublicationChangesQuerySchema = z.object({
  /** Changed at or after this time; left out — from the first one. */
  since: isoDateTime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  /** Continues a listing. It carries `since` and `limit`: resending `since` beside it is a 400. */
  cursor: agentCursorString.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.cursor !== undefined && value.since !== undefined) {
    ctx.addIssue({ code: "custom", path: ["cursor"], message: "cursor pins the listing; do not resend `since`" });
  }
});

export const agentPublicationChangesResponseSchema = z.object({
  publications: z.array(publicationSchema),
  /** null: nothing more has changed yet. */
  nextCursor: z.string().nullable(),
});

export const publicationIdParamsSchema = z.object({ id: z.coerce.number().int().positive() });

export const publicationApproveBodySchema = z.strictObject({
  /** One or many; each with the version the person saw. Approved in this order. */
  items: z.array(z.strictObject({ id: intId, version: z.number().int().positive() })).min(1).max(PUBLICATION_APPROVE_BATCH_MAX),
});
export const publicationApproveResponseSchema = z.object({
  results: z.array(z.object({
    id: intId,
    outcome: z.enum(["approved", "refused"]),
    /** Why it was refused: blocking findings, a newer version, a status that cannot be approved. */
    reason: z.string().nullable(),
    publication: publicationSchema.nullable(),
  })),
});
/** Approval through the person's door: a refusal's reason in Hub's words. */
export const personPublicationApproveResponseSchema = z.object({
  results: z.array(z.object({
    id: intId,
    outcome: z.enum(["approved", "refused"]),
    reason: z.string().nullable(),
    words: z.string().nullable(),
    publication: publicationSchema.nullable(),
  })),
});

/** The person's answer to "unknown" (spec §8.2). A post that went out names
 *  its id and where it is; a vault album (either platform) has no post: it
 *  goes out with neither, and becomes published. */
export const publicationResolveBodySchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("went_out"),
    state: z.enum(["scheduled", "published"]).optional(),
    platformPostRef: z.string().regex(/^[0-9A-Za-z_-]{1,64}$/).optional(),
  }),
  z.strictObject({ outcome: z.literal("did_not_go_out") }),
]);
export const publicationResolveResponseSchema = z.object({
  publication: publicationSchema,
  /** "It did not go out" drafts a new publication linked to this one; it is approved again. */
  replacement: publicationSchema.nullable(),
});

export const publicationSettingsSchema = z.object({
  pageLabel: z.string(),
  platform: platformEnum,
  enabled: z.boolean(),
  autostopReason: z.string().nullable(),
  autostoppedAt: z.string().nullable(),
  paidPriceMinMills: mills.nullable(),
  paidPriceMaxMills: mills.nullable(),
  repostThresholdDays: z.number().int(),
  dailyLimit: z.number().int().nullable(),
  updatedAt: z.string().nullable(),
});
/** A page's settings in the list: with what stops its approved posts now. */
const publicationSettingsListedSchema = publicationSettingsSchema.extend({
  /** Why nothing approved of the page goes out now, one of `PUBLICATION_LOCKS`: a switch (the common one, OnlyFans',
   *  the page's own) or the OnlyFansAPI key's declared scope. Null: approved posts go. */
  lock: z.enum(PUBLICATION_LOCKS).nullable(),
});
export const publicationSettingsListResponseSchema = z.object({
  /** The global switch `publishingEnabled`: off stops every page. A platform's or a page's own stop is the page's `lock`. */
  globalEnabled: z.boolean(),
  pages: z.array(publicationSettingsListedSchema),
});
/** The settings through the person's door: why Hub stopped a page and what holds its posts, in words. */
export const personPublicationSettingsListResponseSchema = z.object({
  globalEnabled: z.boolean(),
  pages: z.array(publicationSettingsListedSchema.extend({
    autostopReasonWords: z.string().nullable(),
    lockWords: z.string().nullable(),
  })),
});
export const publicationSettingsUpdateBodySchema = z.strictObject({
  enabled: z.boolean(),
  paidPriceMinMills: mills.positive().nullable(),
  paidPriceMaxMills: mills.positive().nullable(),
  repostThresholdDays: z.number().int().min(1).max(365),
  dailyLimit: z.number().int().min(1).max(10000).nullable(),
}).refine((value) => (value.paidPriceMinMills === null) === (value.paidPriceMaxMills === null), {
  message: "set both ends of the price range or neither",
}).refine((value) => value.paidPriceMinMills === null || value.paidPriceMaxMills === null
  || value.paidPriceMinMills <= value.paidPriceMaxMills, { message: "the price range is upside down" });
export const publicationPageParamsSchema = z.object({ pageLabel: z.string().min(1) });

// --- The platform's schedule and withdrawal (plan PR 5b, spec §6, §8.2, §9) ---

export const publicationWithdrawResultSchema = z.object({
  id: intId,
  /**
   * withdrawn — gone from the schedule, confirmed by a fresh complete read;
   * unknown — the answer was lost, or the read after could not confirm;
   * rejected — OnlyFans said no, the post stays scheduled;
   * not_sent — the command never left (busy, transport down), press again;
   * refused — Hub did not send: too close to the time, the schedule read
   * incomplete or without the post, the page stopped for its authorization;
   * accepted — Fansly (plan PR 9): Hub queued the cancel on the page's engine;
   * it goes after a fresh read of the schedule still shows the post, and its
   * result comes as the publication's status within minutes. A deletion of a
   * published Fansly post answers accepted or refused the same way.
   */
  outcome: z.enum(["withdrawn", "unknown", "rejected", "not_sent", "refused", "accepted"]),
  reason: z.string().nullable(),
  publication: publicationSchema.nullable(),
});
export type PublicationWithdrawResult = z.infer<typeof publicationWithdrawResultSchema>;
export const publicationWithdrawResponseSchema = z.object({ results: z.array(publicationWithdrawResultSchema) });
/** A withdrawal's or a deletion's outcome with Hub's words (the person's door). */
export const personPublicationWithdrawResponseSchema = z.object({
  results: z.array(publicationWithdrawResultSchema.extend({ words: z.string() })),
});
export const publicationWithdrawPageBodySchema = z.strictObject({ pageLabel: z.string().min(1) });

export const publicationQueueEntrySchema = z.object({
  queueId: z.string(),
  /** The post inside the schedule entry, when OnlyFans names it. */
  postRef: z.string().nullable(),
  publishAt: z.string().nullable(),
  /** The caption's head, as words. */
  text: z.string(),
  mediaCount: z.number().int().nullable(),
  /** Hub's publication this entry is; null = put in the schedule by hand. */
  publicationId: z.number().int().nullable(),
});
export const publicationQueueSnapshotSchema = z.object({
  pageLabel: z.string(),
  platform: z.enum(["fansly", "onlyfans"]),
  readAt: z.string().nullable(),
  windowFrom: z.string().nullable(),
  windowTo: z.string().nullable(),
  /** Every day read whole. An incomplete read proves nothing about a post being absent. */
  complete: z.boolean(),
  incompleteReasons: z.array(z.string()),
  /** Older than twice its cadence (OnlyFans: hourly while Hub posts are in it, otherwise daily; Fansly: hourly), or never read. */
  stale: z.boolean(),
  postsPerDay: z.record(z.string(), z.number().int()),
  refreshRequestedAt: z.string().nullable(),
  lastFailure: z.string().nullable(),
  lastFailedAt: z.string().nullable(),
  entries: z.array(publicationQueueEntrySchema),
});
export type PublicationQueueSnapshotWire = z.infer<typeof publicationQueueSnapshotSchema>;

/** Hub's planned work and the platform's last saved queue are two different observations. */
export const agentPublicationStatusesQuerySchema = z.strictObject({
  from: isoDateTime({ offset: true }),
  to: isoDateTime({ offset: true }),
  limit: z.coerce.number().int().min(1).max(500).default(200),
}).refine(({ from, to }) => {
  const ms = Date.parse(to) - Date.parse(from);
  return ms > 0 && ms <= 31 * 86_400_000;
}, "Provide a positive publish-time window of at most 31 days");
export const agentPublicationStatusesResponseSchema = z.strictObject({
  pageLabel: z.string(),
  serverNow: z.string(),
  truncated: z.boolean(),
  publications: z.array(z.strictObject({
    id: intId,
    kind: publicationKindSchema,
    status: publicationStatusSchema,
    publishAt: z.string(),
    statusChangedAt: z.string(),
    hasPlatformPostRef: z.boolean(),
    repost: z.boolean(),
  })),
  queue: z.strictObject({
    readAt: z.string().nullable(),
    windowFrom: z.string().nullable(),
    windowTo: z.string().nullable(),
    complete: z.boolean(),
    stale: z.boolean(),
    lastFailedAt: z.string().nullable(),
    postsPerDay: publicationQueueSnapshotSchema.shape.postsPerDay,
  }).nullable(),
});
export const publicationQueueListResponseSchema = z.object({ pages: z.array(publicationQueueSnapshotSchema) });
export const publicationQueueRefreshBodySchema = z.strictObject({ pageLabel: z.string().min(1) });
export const publicationQueueRefreshResponseSchema = z.object({ requestedAt: z.string() });

// --- Any post of a page, by the platform's id (owner 2026-11-11) -------------

/** A platform's post id as its schedule and its posts name it: digits. */
export const AGENT_POST_REF_PATTERN = /^[1-9][0-9]{0,29}$/;

export const agentPostParamsSchema = z.object({
  pageLabel: z.string().min(1),
  /** The platform's post id: `postRef` of the page's schedule entry, or of its post. */
  postRef: z.string().regex(AGENT_POST_REF_PATTERN),
});

export const agentPostDeleteBodySchema = z.strictObject({
  /** Why, in a few words, with whose «да» (e.g. «владелец 11.11: удалить, нарезка из кастома»):
   *  kept in the owner's audit beside the key, the page and the post. */
  reason: z.string().trim().min(3).max(300),
});

/** The command Hub holds for the post (one per post and action, whichever route asked). */
export const agentPostCommandStateSchema = z.object({
  /** queued, sending, answered, rejected, unknown (Fansly's engine); prepared, dispatching, confirmed, rejected,
   *  indeterminate (an OnlyFans owner action). */
  state: z.string(),
  stateReason: z.string().nullable(),
  createdAt: z.string(),
  settledAt: z.string().nullable(),
});

export const agentPostCommandResponseSchema = z.object({
  pageLabel: z.string(),
  platform: z.enum(["fansly", "onlyfans"]),
  postRef: z.string(),
  action: z.enum(["withdraw", "delete"]),
  /**
   * accepted — Fansly: Hub queued ONE command on the page's engine; ask again in a minute or two for its end;
   * withdrawn — off the schedule: the platform's answer or a read after it proves it;
   * deleted — off the wall: the platform's answer (OnlyFans) or a read of the post after it (Fansly) proves it;
   * unknown — the command may or may not have done it: nothing is sent again, a person checks (`check`);
   * rejected — the platform said no: the post stays;
   * not_sent — the command never left: ask again;
   * refused — Hub sent nothing (`reason`).
   */
  outcome: z.enum(["accepted", "withdrawn", "deleted", "unknown", "rejected", "not_sent", "refused"]),
  reason: z.string().nullable(),
  /** Hub already holds a command for this post and action: this answers from it, and nothing was sent now. */
  repeat: z.boolean(),
  /** The Hub publication the post is (its withdrawal or deletion went through it), or null for one placed by hand. */
  publicationId: z.number().int().nullable(),
  publication: publicationSchema.nullable(),
  command: agentPostCommandStateSchema.nullable(),
  /** unknown: what a person checks on the platform. */
  check: z.string().nullable(),
  /** A deletion's ceiling for this key over the last 24 hours (`limit` 0: agents' deletions are off); null: a withdrawal. */
  dailyLimit: z.object({ limit: z.number().int(), used: z.number().int() }).nullable(),
});
export type AgentPostCommandResponse = z.infer<typeof agentPostCommandResponseSchema>;

// --- The page's media, for the agents who draft (plan PR 10, spec §7) ---------

/** What a file is, as far as Hub knows. */
export const publicationMediaTypeSchema = z.enum(["image", "video", "audio"]);

export const agentPublicationMediaQuerySchema = z.object({
  /** Only images, only videos or only audio. */
  type: publicationMediaTypeSchema.optional(),
  /** The time the agent plans to post at (default now): the nearest live
   *  publication and `repostWithinThreshold` are measured from it. */
  publishAt: isoDateTime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  /** Continues a listing. It carries `type`, `publishAt` and `limit`: resending
   *  `type` or `publishAt` beside it is a 400. */
  cursor: agentCursorString.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.cursor === undefined) return;
  for (const field of ["type", "publishAt"] as const) {
    if (value[field] !== undefined) {
      ctx.addIssue({ code: "custom", path: ["cursor"], message: `cursor pins the listing; do not resend \`${field}\`` });
    }
  }
});

export const publicationPageMediaSchema = z.object({
  /** The platform's media id: what a draft names as `{source: "vault", mediaRef}`. */
  mediaRef: z.string(),
  /** null: Hub does not know (read `mimeType`). */
  type: publicationMediaTypeSchema.nullable(),
  mimeType: z.string().nullable(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  durationMs: z.number().int().nullable(),
  /** Bytes, when the platform says (OnlyFans and Fansly mostly do not). */
  byteSize: z.number().int().nullable(),
  filename: z.string().nullable(),
  /** When the platform made the file (Fansly); null on OnlyFans. */
  createdAt: z.string().nullable(),
  /** The newest post of the page Hub collected that carries the file. */
  lastPost: z.object({ at: z.string(), postRef: z.string() }).nullable(),
  /** The page's live publication (approved, on its way, on the platform or
   *  unknown) with the file, closest in time to `publishAt`. */
  nearestPublication: z.object({ id: intId, publishAt: z.string(), status: publicationStatusSchema }).nullable(),
  /** The entry of the platform's own schedule with the file, put there by
   *  hand or by another tool (the page's latest read), closest to `publishAt`. */
  platformSchedule: z.object({ at: z.string(), postRef: z.string().nullable() }).nullable(),
  /** The last post, the nearest publication or the platform's schedule entry
   *  is closer to `publishAt` than the page's repeat threshold: a draft with
   *  this file at that time is blocked unless marked `repost`. */
  repostWithinThreshold: z.boolean(),
});
export type PublicationPageMediaWire = z.infer<typeof publicationPageMediaSchema>;

export const agentPublicationMediaResponseSchema = z.object({
  pageLabel: z.string(),
  platform: platformEnum,
  /** The time the distances were measured from. */
  publishAt: z.string(),
  /** The page's repeat threshold (spec §8.1 "Повтор"). */
  repostThresholdDays: z.number().int(),
  /** Newest first (by the platform's media id, which grows with each upload). */
  media: z.array(publicationPageMediaSchema),
  /** null: the listing is complete. */
  nextCursor: z.string().nullable(),
});
export type AgentPublicationMediaResponse = z.infer<typeof agentPublicationMediaResponseSchema>;

/**
 * Where a draft of the page can go and who sees it: its Fansly walls and
 * subscription tiers as Hub last read them, by name — no prices (owner
 * 2026-10-29: a key without read:money names the audience of a post).
 * `wallRefs` and `tierRefs` of a draft name these; an empty `wallRefs` is the
 * default wall. OnlyFans has neither: both lists are empty.
 */
export const agentPublicationTargetsResponseSchema = z.object({
  pageLabel: z.string(),
  platform: platformEnum,
  walls: z.array(z.object({
    wallRef: z.string(),
    name: z.string().nullable(),
    defaultWall: z.boolean(),
    mainWall: z.boolean(),
  })),
  tiers: z.array(z.object({
    tierRef: z.string(),
    name: z.string().nullable(),
    /** The page's own order of its tiers. */
    pos: z.number().int().nullable(),
  })),
});
export type AgentPublicationTargetsResponse = z.infer<typeof agentPublicationTargetsResponseSchema>;

// --- The price of an OnlyFans vault album before «да» (8-docs 2026-11-12-of-vault-album, PR 5) ---

export const agentVaultAlbumQuoteBodySchema = z.strictObject({
  /** The album's title (the draft's text). */
  title: z.string().trim().min(1).max(200),
  /** The album the draft names by id, when it does. */
  albumRef: z.string().regex(/^[0-9A-Za-z_-]{1,64}$/).nullable().optional(),
  /** The files in the folder's order, first on top. */
  files: z.array(z.strictObject({
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    byteSize: z.number().int().positive(),
    name: z.string().min(1).max(255),
  })).min(1).max(PUBLICATION_VAULT_ALBUM_MEDIA_MAX),
});

export const agentVaultAlbumQuoteResponseSchema = z.object({
  platform: platformEnum,
  album: z.object({
    /** new: Hub will create it; found: the page's album with this title (or the one named); similar: none exact, these alike. */
    kind: z.enum(["new", "found", "similar"]),
    albumRef: z.string().nullable(),
    /** How many files the found album holds, as Hub last walked it (null: not known). */
    mediaCount: z.number().int().nullable(),
    /** Up to five of the page's albums with the same letters (case, spaces and emoji aside). */
    similar: z.array(z.object({ albumRef: z.string(), title: z.string(), mediaCount: z.number().int().nullable() })),
    /** When Hub last walked the page's albums whole (OnlyFans); null: never. */
    knownAt: z.string().nullable(),
    /** What Hub knows is older than an hour or absent: a walk is asked for (the minutely job answers it); ask again later. */
    walkRequested: z.boolean(),
  }),
  files: z.array(z.object({
    position: z.number().int().nonnegative(),
    name: z.string(),
    byteSize: z.number().int(),
    credits: z.number().int().nonnegative(),
    /** Hub uploaded these bytes to the page before: taken by id, not paid, keeps its old date. */
    onPage: z.boolean(),
    /** Over what OnlyFansAPI takes: will not go, added by hand after the album. */
    tooBig: z.boolean(),
  })),
  /** The album's order top first (file positions) when it will not be the folder's; null: the folder's. */
  expectedOrder: z.array(z.number().int().nonnegative()).nullable(),
  credits: z.number().int().nonnegative(),
  /** Display only: credits at `onlyfansCreditCentsPer1000`. */
  usd: z.number().nonnegative(),
  /** The albums' account (OnlyFans); null on Fansly. */
  account: publicationAlbumAccountSchema.nullable(),
  /** The largest file sent by a link (onlyfansVaultLinkMaxMb, bytes); null on Fansly. */
  linkMaxBytes: z.number().int().positive().nullable(),
  /** Whether an approved album would start now, and why not (the executor's own admission). */
  sending: z.object({ on: z.boolean(), why: z.string().nullable() }),
});
export type AgentVaultAlbumQuoteResponse = z.infer<typeof agentVaultAlbumQuoteResponseSchema>;

// --- A Fansly vault album renamed by an agent (0451) -------------------------

/** A Fansly vault album's title at most (Hub's bound, as a new album's). */
export const AGENT_VAULT_ALBUM_TITLE_MAX = 120;

export const agentVaultAlbumRenameBodySchema = z.strictObject({
  /** The album by its exact title now (the spaces at its edges aside); or `albumRef`. */
  album: z.string().trim().min(1).max(500).optional(),
  /** The album by Fansly's id; or `album`. */
  albumRef: z.string().regex(/^[0-9]{1,30}$/).optional(),
  /** Its new title. */
  title: z.string().trim().min(1).max(AGENT_VAULT_ALBUM_TITLE_MAX),
});

export const agentVaultAlbumRenameParamsSchema = z.object({
  pageLabel: z.string().min(1),
  commandId: z.coerce.number().int().positive(),
});

export const agentVaultAlbumRenameResponseSchema = z.object({
  pageLabel: z.string(),
  /** The album (null: not resolved). */
  albumRef: z.string().nullable(),
  /** Its title as Hub knew it when asked (null: not resolved, or a rename read by its id). */
  fromTitle: z.string().nullable(),
  /** The title asked for. */
  title: z.string(),
  /**
   * accepted — Hub queued ONE command on the page's engine: follow it with its `commandId`;
   * renamed — Fansly answered with the album under the new title (Hub's copy holds it);
   * unknown — the request may or may not have renamed it: nothing is sent again, a person looks (`check`);
   * rejected — Fansly said no: the album keeps its title;
   * not_sent — the command never left (`reason`): ask again;
   * refused — Hub sent nothing (`reason`).
   */
  outcome: z.enum(["accepted", "renamed", "unknown", "rejected", "not_sent", "refused"]),
  reason: z.string().nullable(),
  /** Hub already held this rename: this answers from it, and nothing was sent now. */
  repeat: z.boolean(),
  /** The command to follow (`GET …/vault-album-renames/<commandId>`); null: none. */
  commandId: z.number().int().nullable(),
  command: agentPostCommandStateSchema.nullable(),
  /** The page's albums the title named, when it named more than one (`album_title_ambiguous`). */
  albums: z.array(z.object({ albumRef: z.string(), title: z.string().nullable() })).nullable(),
  /** unknown: what a person checks on the platform. */
  check: z.string().nullable(),
});
export type AgentVaultAlbumRenameResponse = z.infer<typeof agentVaultAlbumRenameResponseSchema>;

// --- Cards out of a Fansly vault album, and an album deleted, by an agent (0477) -

/** Cards taken out of one album in one ask at most (Hub's bound: one request carries them all). */
export const AGENT_VAULT_ALBUM_REMOVE_MAX = 100;

const albumRefSchema = z.string().regex(/^[0-9]{1,30}$/);
/** Why, in a few words, with whose «да» (e.g. «владелец 21.12: убрать старые фото из Customs»): kept in the owner's
 *  audit beside the key, the page and the album. */
const albumReasonSchema = z.string().trim().min(3).max(300);

export const agentVaultAlbumRemoveBodySchema = z.strictObject({
  /** The album by its exact title now (the spaces at its edges aside); or `albumRef`. */
  album: z.string().trim().min(1).max(500).optional(),
  /** The album by Fansly's id; or `album`. */
  albumRef: albumRefSchema.optional(),
  /** The cards to take out of it: their media ids (`hub publication-media` `mediaRef`), each once. */
  mediaRefs: z.array(albumRefSchema).min(1).max(AGENT_VAULT_ALBUM_REMOVE_MAX),
  reason: albumReasonSchema,
});

export const agentVaultAlbumRemoveResponseSchema = z.object({
  pageLabel: z.string(),
  /** The album (null: not resolved). */
  albumRef: z.string().nullable(),
  /** Its title as Hub knew it when asked (null: not resolved, or none known). */
  albumTitle: z.string().nullable(),
  /** The cards asked to leave the album (media ids). */
  mediaRefs: z.array(z.string()),
  /**
   * accepted — Hub queued ONE command on the page's engine, or Fansly answered and Hub's read of the album is
   *   still under way: follow it with its `commandId`;
   * removed — Hub's read of the album after Fansly's answer shows none of the cards (their files stay in the vault);
   * unknown — Hub does not know they are gone: the request may not have gone, or the album still shows some
   *   (`stillInAlbum`); nothing is sent again, a person looks (`check`);
   * rejected — Fansly said no: the cards stay;
   * not_sent — the command never left (`reason`): ask again;
   * refused — Hub sent nothing (`reason`).
   */
  outcome: z.enum(["accepted", "removed", "unknown", "rejected", "not_sent", "refused"]),
  reason: z.string().nullable(),
  /** Hub already held this removal: this answers from it, and nothing was sent now. */
  repeat: z.boolean(),
  /** The command to follow (`GET …/vault-album-removals/<commandId>`); null: none. */
  commandId: z.number().int().nullable(),
  command: agentPostCommandStateSchema.nullable(),
  /** The page's albums the title named, when it named more than one (`album_title_ambiguous`). */
  albums: z.array(z.object({ albumRef: z.string(), title: z.string().nullable() })).nullable(),
  /** `media_not_in_album`: the cards asked that Hub does not know in this album (nothing was sent). */
  notInAlbum: z.array(z.string()).nullable(),
  /** unknown after Hub read the album: the cards asked that it still shows. */
  stillInAlbum: z.array(z.string()).nullable(),
  /** unknown: what a person checks on the platform. */
  check: z.string().nullable(),
});
export type AgentVaultAlbumRemoveResponse = z.infer<typeof agentVaultAlbumRemoveResponseSchema>;

export const agentVaultAlbumDeleteBodySchema = z.strictObject({
  /** The album by its exact title now (the spaces at its edges aside); or `albumRef`. */
  album: z.string().trim().min(1).max(500).optional(),
  /** The album by Fansly's id; or `album`. */
  albumRef: albumRefSchema.optional(),
  reason: albumReasonSchema,
});

export const agentVaultAlbumDeleteResponseSchema = z.object({
  pageLabel: z.string(),
  /** The album (null: not resolved). */
  albumRef: z.string().nullable(),
  /** Its title as Hub knew it when asked (null: not resolved, or none known). */
  albumTitle: z.string().nullable(),
  /**
   * accepted — Hub queued ONE command on the page's engine, or Fansly answered and Hub's read of the page's albums
   *   is still under way: follow it with its `commandId`;
   * deleted — Hub's read of the page's albums after Fansly's answer no longer lists it (its files stay in the vault);
   * unknown — Hub does not know it is gone: nothing is sent again, a person looks (`check`);
   * rejected — Fansly said no: the album stays;
   * not_sent — the command never left (`reason`): ask again;
   * refused — Hub sent nothing (`reason`).
   */
  outcome: z.enum(["accepted", "deleted", "unknown", "rejected", "not_sent", "refused"]),
  reason: z.string().nullable(),
  /** Hub already held a delete of this album: this answers from it, and nothing was sent now. */
  repeat: z.boolean(),
  /** The command to follow (`GET …/vault-album-deletions/<commandId>`); null: none. */
  commandId: z.number().int().nullable(),
  command: agentPostCommandStateSchema.nullable(),
  /** The page's albums the title named, when it named more than one (`album_title_ambiguous`). */
  albums: z.array(z.object({ albumRef: z.string(), title: z.string().nullable() })).nullable(),
  /** `album_in_use`: the Hub publications still in draft, approved or submitting that would fill this album. */
  publications: z.array(z.object({ id: z.number().int(), status: z.string(), title: z.string() })).nullable(),
  /** unknown: what a person checks on the platform. */
  check: z.string().nullable(),
});
export type AgentVaultAlbumDeleteResponse = z.infer<typeof agentVaultAlbumDeleteResponseSchema>;
