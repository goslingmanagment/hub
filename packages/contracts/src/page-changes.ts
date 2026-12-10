// Page management (docs/plans/2026-12-10-page-management): the shapes of a change of a Fansly page's face, shared by
// the owner's console (`/api/v1/admin/…/page-changes`), agent keys (`/api/v1/agent/…/page-changes`, CLI
// `hub page-change`) and, in phase 2, ContentOps' person door. One service answers all of them alike: the same diff,
// statuses, error codes and `allowedActions`.
//
// A change names its WANTED state, never a request: Hub compiles it into the site's own requests against what it
// knows of the page, and reads the page again before every write. Prices, plans, promotions, deletions, the username,
// avatar and banner, a published post's text or walls are no change here (v1).

import { z } from "zod";

import { PAGE_CHANGE_KINDS, PAGE_CHANGE_SET_STATUSES, PAGE_CHANGE_SOURCES, PAGE_CHANGE_STATUSES, PAGE_CHANGE_STEP_STATES } from "@agency_hub_core/shared";

import { isoTimestamp } from "./primitives.ts";

const id = z.string().regex(/^[0-9]{1,30}$/, "an id of digits");
const plain = (max: number) => z.string().max(max).refine((value) => value === value.trim(), "no spaces around it");

export const pageChangeDesiredSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("display_name"), displayName: plain(64).pipe(z.string().min(1)) }),
  z.strictObject({ kind: z.literal("bio"), about: z.string().max(2000) }),
  /** The page's profile tags as they should be: the whole set (≤ 30). */
  z.strictObject({ kind: z.literal("tags"), tags: z.array(plain(64).pipe(z.string().min(1))).max(30) }),
  /**
   * An automated message: an existing rule edited in place (`ruleId`), or a new one (null: created off, then switched
   * on by its own edit). Trigger 0 — off, 3 — a new follower, 15 — a new subscriber of one tier (`tierId`) or of any
   * (`tierId` null). Seconds as the site's form shows them (the wire is milliseconds).
   */
  z.strictObject({
    kind: z.literal("automated_message"),
    ruleId: id.nullable(),
    triggerType: z.union([z.literal(0), z.literal(3), z.literal(15)]),
    tierId: id.nullable(),
    delaySeconds: z.number().int().min(0).max(1800),
    cooldownSeconds: z.number().int().min(0).max(604_800),
    content: z.string().min(1).max(5000),
  }),
  /** A tier's words and colour; its prices, plans and promotions are never Hub's to change. */
  z.strictObject({
    kind: z.literal("tier"),
    tierId: id,
    name: plain(120).pipe(z.string().min(1)),
    color: z.string().regex(/^#[0-9A-Fa-f]{6}$/),
    benefits: z.array(z.string().min(1).max(300)).max(20),
  }),
  /** Every tier of the page, in the order wanted. */
  z.strictObject({ kind: z.literal("tier_order"), tierIds: z.array(id).min(1).max(20) }),
  /** A wall created (`wallId` null) or renamed / hidden; never the main or default wall, never deleted. */
  z.strictObject({ kind: z.literal("wall"), wallId: id.nullable(), name: plain(32).pipe(z.string().min(1)), hidden: z.boolean() }),
  /** Every wall of the page, the main one first, in the order wanted. */
  z.strictObject({ kind: z.literal("wall_order"), wallIds: z.array(id).min(1).max(30) }),
  /** The posts pinned on one wall, top first, as they should be (≤ 10). */
  z.strictObject({ kind: z.literal("pins"), wallId: id, postIds: z.array(id).max(10) }),
]);
export type PageChangeDesired = z.infer<typeof pageChangeDesiredSchema>;

export const pageChangePrepareBodySchema = z.strictObject({
  changes: z.array(pageChangeDesiredSchema).min(1).max(12),
  title: z.string().trim().min(1).max(200).optional(),
  reason: z.string().trim().min(3).max(500),
  /** The same key with the same body answers the same set; with another body, 409. */
  idempotencyKey: z.string().min(1).max(200),
});
export type PageChangePrepareBody = z.infer<typeof pageChangePrepareBodySchema>;

export const pageChangeApproveBodySchema = z.strictObject({
  /** The set's revision as shown (`setSha256`): another one is a 409, nothing approved. */
  setSha256: z.string().regex(/^[0-9a-f]{64}$/),
  reason: z.string().trim().min(3).max(500),
  idempotencyKey: z.string().min(1).max(200),
});
export type PageChangeApproveBody = z.infer<typeof pageChangeApproveBodySchema>;

export const pageChangeDiscardBodySchema = z.strictObject({ reason: z.string().trim().min(3).max(500) });

/** An `unknown` change resolved by what the page shows now: it went (`applied`) or it did not. */
export const pageChangeResolveBodySchema = z.strictObject({
  changeId: z.number().int().positive(),
  outcome: z.enum(["applied", "not_applied"]),
  reason: z.string().trim().min(3).max(500),
});

export const pageChangeUndoBodySchema = z.strictObject({
  reason: z.string().trim().min(3).max(500),
  idempotencyKey: z.string().min(1).max(200),
});

export const pageManageSwitchBodySchema = z.strictObject({
  enabled: z.boolean(),
  /** The page's management stop (a 401/403/429, a challenge) as the owner clears it. */
  clearAutostop: z.boolean().optional(),
});

export const PAGE_CHANGE_ACTIONS = ["approve", "discard", "resolve", "undo"] as const;
export type PageChangeAction = (typeof PAGE_CHANGE_ACTIONS)[number];

const json = z.unknown();

export const pageChangeStepWireSchema = z.object({
  id: z.number().int(),
  seqNo: z.number().int(),
  route: z.string(),
  intent: json,
  state: z.enum(PAGE_CHANGE_STEP_STATES),
  stateReason: z.string().nullable(),
  notBefore: isoTimestamp.nullable(),
  finishedAt: isoTimestamp.nullable(),
});

export const pageChangeDiffLineSchema = z.object({ field: z.string(), before: json, after: json });

export const pageChangeWireSchema = z.object({
  id: z.number().int(),
  seqNo: z.number().int(),
  kind: z.enum(PAGE_CHANGE_KINDS),
  entityKey: z.string(),
  status: z.enum(PAGE_CHANGE_STATUSES),
  statusReason: z.string().nullable(),
  before: json,
  desired: json,
  desiredSha256: z.string(),
  diff: z.array(pageChangeDiffLineSchema),
  /** What cannot be taken back by an undo (a welcome delivered, a wall created only to be hidden). */
  warnings: z.array(z.string()),
  liveBefore: json.nullable(),
  after: json.nullable(),
  undoOfChangeId: z.number().int().nullable(),
  steps: z.array(pageChangeStepWireSchema),
});
export type PageChangeWire = z.infer<typeof pageChangeWireSchema>;

export const pageChangeActorSchema = z.object({ kind: z.enum(["owner", "agent"]), name: z.string() });

export const pageChangeSetWireSchema = z.object({
  id: z.number().int(),
  pageLabel: z.string(),
  title: z.string().nullable(),
  source: z.enum(PAGE_CHANGE_SOURCES),
  parentChangeSetId: z.number().int().nullable(),
  status: z.enum(PAGE_CHANGE_SET_STATUSES),
  statusReason: z.string().nullable(),
  reason: z.string(),
  setSha256: z.string(),
  preparedBy: pageChangeActorSchema,
  approvedBy: pageChangeActorSchema.nullable(),
  createdAt: isoTimestamp,
  approvedAt: isoTimestamp.nullable(),
  finishedAt: isoTimestamp.nullable(),
  changes: z.array(pageChangeWireSchema),
  allowedActions: z.array(z.enum(PAGE_CHANGE_ACTIONS)),
});
export type PageChangeSetWire = z.infer<typeof pageChangeSetWireSchema>;

export const pageChangeSetListSchema = z.object({ sets: z.array(pageChangeSetWireSchema) });

/** What Hub knows of the page's face now (its last reads), what is open, and whether management may run. */
export const pageManageStateSchema = z.object({
  pageLabel: z.string(),
  platform: z.string(),
  /** The global switch (`pageManageEnabled`) and the page's own (`manage_enabled`, the owner's). */
  globalEnabled: z.boolean(),
  manageEnabled: z.boolean(),
  manageAutostopReason: z.string().nullable(),
  /** Writes this page took in the last 24 hours, and how many it may. */
  writesLastDay: z.number().int(),
  dailyLimit: z.number().int(),
  /** The page's browser takes management writes (protocol minor 11), as last reported; null: unknown. */
  browserTakesManage: z.boolean().nullable(),
  /** The model's forbidden words: their count (0: not set). */
  forbiddenWords: z.number().int(),
  state: z.object({
    displayName: z.string().nullable(),
    about: z.string().nullable(),
    tags: z.array(z.object({ id: z.string(), tag: z.string() })),
    automatedMessages: z.array(z.object({ id: z.string(), triggerType: z.number().int().nullable(), tierId: z.string().nullable(), delaySeconds: z.number().nullable(), cooldownSeconds: z.number().nullable(), content: z.string().nullable(), attachments: z.number().int() })),
    tiers: z.array(z.object({ id: z.string(), name: z.string().nullable(), color: z.string().nullable(), pos: z.number().int().nullable(), benefits: z.array(z.string()), active: z.boolean() })),
    walls: z.array(z.object({ id: z.string(), name: z.string().nullable(), pos: z.number().int().nullable(), hidden: z.boolean(), main: z.boolean() })),
    pins: z.array(z.object({ postId: z.string(), wallId: z.string(), pos: z.number().int().nullable() })),
  }),
  /** When Hub last read each part (null: never). */
  readAt: z.object({ profile: isoTimestamp.nullable(), settings: isoTimestamp.nullable(), tags: isoTimestamp.nullable(), automatedMessages: isoTimestamp.nullable(), tiers: isoTimestamp.nullable(), walls: isoTimestamp.nullable() }),
  open: z.array(pageChangeSetWireSchema),
});
export type PageManageState = z.infer<typeof pageManageStateSchema>;
