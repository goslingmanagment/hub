/**
 * Дела (ecosystem plan §2, §6, package D): everything that waits for a person,
 * one matter per reason key, owned by a person or a role. Hub's server mirrors
 * today's sources of «Ждут вас» and «Решения» into matters (the kinds below);
 * an agent key opens and closes its own kinds by key; a person reads what is
 * theirs. A source that did not answer is «не проверено» for its kind, never a
 * zero.
 */
import { z } from "zod";

import { intId, isoTimestamp } from "./primitives.ts";
import { WAITING_GROUP_IDS, WAITING_PRODUCT_IDS, WAITING_TONES } from "./waiting-groups.ts";

/** Dotted words: `send.held`, `shift.report.missing`. */
export const MATTER_KIND_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
export const matterKindSchema = z.string().max(64).regex(MATTER_KIND_PATTERN);
/** `<kind>:<ref>`, stable for the reason: the same finding has the same key. */
export const matterKeySchema = z.string().min(3).max(200).regex(/^[a-z][a-z0-9_.]*:\S/);

/** The kind a key names: what comes before its first colon. */
export function matterKindOfKey(key: string): string {
  return key.slice(0, Math.max(0, key.indexOf(":")));
}

/**
 * The kinds Hub's server keeps from today's sources, each the one writer of its
 * kind: an agent key opens or closes none of them.
 */
export const MATTER_MIRROR_KINDS = [
  /** A publication drafted and not approved (Публикации, status draft). */
  "publication.draft",
  /** A publication whose outcome on the platform is not known (status unknown). */
  "publication.unknown",
  /** A question «whose is this sale» the team's agent asked the owner (the ledger's). */
  "ledger.sale_question",
  /** A post in «Отчётность» the ledger could not use, of the days it pays from the posts. */
  "ledger.report_post",
  /** A paid day whose report changed since (the ledger's pending change). */
  "ledger.paid_day_changed",
  /** A send of the chat extension whose outcome nobody reported. */
  "send.held",
  /** A Fansly page whose browser or login needs the owner. */
  "page.login_needed",
  /** An open failure (notification incident) that waits for a person. */
  "incident.open",
  /** A critical counter of the chat extension over the last 7 days. */
  "extension.critical",
  /** An OnlyFans history request that waits for the owner's approval. */
  "history.request",
] as const;
export type MatterMirrorKind = (typeof MATTER_MIRROR_KINDS)[number];

/** Whom a mirrored kind waits for: the owner's role, or the team lead's (held sends). */
export const MATTER_MIRROR_KIND_ROLES: Readonly<Record<MatterMirrorKind, "owner" | "team_lead">> = {
  "publication.draft": "owner",
  "publication.unknown": "owner",
  "ledger.sale_question": "owner",
  "ledger.report_post": "owner",
  "ledger.paid_day_changed": "owner",
  "send.held": "team_lead",
  "page.login_needed": "owner",
  "incident.open": "owner",
  "extension.critical": "owner",
  "history.request": "owner",
};

const MIRROR_KIND_SET: ReadonlySet<string> = new Set(MATTER_MIRROR_KINDS);
export function isMatterMirrorKind(kind: string): kind is MatterMirrorKind {
  return MIRROR_KIND_SET.has(kind);
}

/**
 * The kinds Hub's server opens by its own rules (not mirrored from a list),
 * each the one writer of its kind: an agent key opens or closes none of them.
 */
export const MATTER_SERVER_KINDS = [
  /** A routine with no run for twice its period and ten minutes («Состояние», package P). */
  "routine.silent",
  /** A routine that failed twice in a row. */
  "routine.failed",
  /** A routine whose input stayed empty longer than its reporter's threshold. */
  "routine.empty",
  /** A copy older than 36 hours. */
  "copy.stale",
  /** A reporter (the Mac's) silent for 30 minutes inside its hours. */
  "reporter.silent",
] as const;
export type MatterServerKind = (typeof MATTER_SERVER_KINDS)[number];

const SERVER_KIND_SET: ReadonlySet<string> = new Set(MATTER_SERVER_KINDS);
export function isMatterServerKind(kind: string): kind is MatterServerKind {
  return SERVER_KIND_SET.has(kind);
}

/**
 * Отчёт смены (package F): the kinds of the shift report's own check, the server their one writer — a shift not
 * handed in two hours after it closed (the person's), the owner's one line of them a day later, a report handed in
 * after the ledger paid its day (the owner's). Kept apart from MATTER_SERVER_KINDS: «Состояние» closes every open
 * matter of those that its own pass did not find.
 */
export const SHIFT_REPORT_MATTER_KINDS = [
  "shift.report.missing", "shift.reports.missing", "shift.report.after_paid",
  // The «Отчёт» board (package R): the person's «Подтвердите отчёт», «Генгар дочитал: N правок» (shift-report-board.ts).
  "shift.report.confirm", "shift.report.late_proposals",
  // A sighting not in Hub for 48 hours (the decider's), the post changed after it was copied, the shift cancelled.
  "shift.report.sighting_unmatched", "shift.report.post_changed", "shift.report.shift_cancelled",
  // A counted report whose shift is gone waits for the owner: «Оставить отчёт в силе» or «Отменить отчёт».
  "shift.report.gone_counted",
] as const;
const SHIFT_REPORT_KIND_SET: ReadonlySet<string> = new Set(SHIFT_REPORT_MATTER_KINDS);
export function isShiftReportMatterKind(kind: string): boolean {
  return SHIFT_REPORT_KIND_SET.has(kind);
}

/**
 * A newcomer's way to the first shift («Начало», package J), the kinds of its
 * own pass (people-start-tick.ts) — apart from MATTER_SERVER_KINDS on purpose:
 * «Состояние» closes every open matter of that list its own pass did not find.
 * Hub's server is the one writer: an agent key opens or closes none of them.
 */
export const MATTER_PERSON_START_KINDS = [
  /** A newcomer with no page opened to their login: the owner assigns one. */
  "person.no_pages",
  /** A newcomer on the same step of «Начало» for 48 hours (or the invitation not opened for as long). */
  "person.onboarding_stuck",
] as const;
export type MatterPersonStartKind = (typeof MATTER_PERSON_START_KINDS)[number];

const PERSON_START_KIND_SET: ReadonlySet<string> = new Set(MATTER_PERSON_START_KINDS);
export function isMatterPersonStartKind(kind: string): kind is MatterPersonStartKind {
  return PERSON_START_KIND_SET.has(kind);
}

/**
 * Chargebacks and refunds (0454): the owner's review of a live event that took money back, its one writer the
 * reversals' pass (apps/runtime services/payment-reversal-matters.ts). Kept apart from MATTER_SERVER_KINDS: «Состояние»
 * closes every open matter of that list its own pass did not find. It closes by the owner's «Проверено» (the event's
 * own step, `POST /api/v1/payment-reversals/:id/ack`, the owner's agent `chargeback.ack`) or when its cause is gone; an
 * agent key opens or closes none.
 */
export const REVERSAL_MATTER_KINDS = ["chargeback.review"] as const;
/** A change of a Fansly page's face that waits for a person (page management, 0463; sync/fansly/manage/module.ts opens them). */
export const PAGE_CHANGE_MATTER_KINDS = ["page_change.unknown", "page_change.held", "page_change.rejected"] as const;
export type ReversalMatterKind = (typeof REVERSAL_MATTER_KINDS)[number];

const REVERSAL_KIND_SET: ReadonlySet<string> = new Set(REVERSAL_MATTER_KINDS);
export function isReversalMatterKind(kind: string): kind is ReversalMatterKind {
  return REVERSAL_KIND_SET.has(kind);
}

/**
 * «Регистрация» on OnlyFans (services/onlyfans-registration-watch.ts), the owner's, its pass their one writer: the
 * known registration days do not grow with the account numbers (the estimate is off until they do: exact days only),
 * or no new one arrived for three weeks (the newest accounts' estimate falls back to «not later than»). Apart from
 * MATTER_SERVER_KINDS: «Состояние» closes every open matter of that list its own pass did not find.
 */
export const ONLYFANS_REGISTRATION_MATTER_KINDS = ["registration.of_order", "registration.of_stale"] as const;
export type OnlyfansRegistrationMatterKind = (typeof ONLYFANS_REGISTRATION_MATTER_KINDS)[number];

const ONLYFANS_REGISTRATION_KIND_SET: ReadonlySet<string> = new Set(ONLYFANS_REGISTRATION_MATTER_KINDS);
export function isOnlyfansRegistrationMatterKind(kind: string): kind is OnlyfansRegistrationMatterKind {
  return ONLYFANS_REGISTRATION_KIND_SET.has(kind);
}

/**
 * Workboard's rows (`wb_rows`) are not what the data gives, or cannot be computed: one matter for each kind of row, the
 * owner's, the auditor its one writer (services/workboard-matters.ts). It closes when a whole pass finds nothing.
 */
export const WORKBOARD_MATTER_KINDS = ["workboard.mismatch"] as const;
export type WorkboardMatterKind = (typeof WORKBOARD_MATTER_KINDS)[number];

export function isWorkboardMatterKind(kind: string): kind is WorkboardMatterKind {
  return (WORKBOARD_MATTER_KINDS as readonly string[]).includes(kind);
}

export const MATTER_STATES = ["open", "closed"] as const;
export const MATTER_CLOSED_HOWS = ["resolved", "withdrawn", "cause_gone"] as const;
export const MATTER_SOURCE_NAMES = ["server", "agent", "ledger", "contentops", "person"] as const;
export const MATTER_OWNER_ROLE_NAMES = ["owner", "team_lead", "chatter"] as const;

const username = z.string().trim().min(1).max(64);
const pageLabel = z.string().trim().min(1).max(64);

export const matterOwnerSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("user"), userId: intId, username: z.string(),
    /** The person's name where the login is a person's (the people registry); null — a login of no person. */
    displayName: z.string().nullable(),
  }),
  z.object({ kind: z.literal("role"), role: z.enum(MATTER_OWNER_ROLE_NAMES) }),
]);

export const matterSchema = z.object({
  id: intId,
  key: z.string(),
  kind: z.string(),
  source: z.enum(MATTER_SOURCE_NAMES),
  state: z.enum(MATTER_STATES),
  closedHow: z.enum(MATTER_CLOSED_HOWS).nullable(),
  title: z.string(),
  /** The thing the matter is about: `client_send` and the attempt id, `publication` and its id… */
  object: z.object({ type: z.string(), id: z.string() }).nullable(),
  /** The pages it is about; empty — no page (every page's). */
  pageLabels: z.array(z.string()),
  owner: matterOwnerSchema,
  watcherUserIds: z.array(intId),
  /**
   * It waits for the viewer themself: their user's, or a role they hold (the owner's, and the team lead's while
   * nobody holds that role). Otherwise the viewer reads it as oversight: it waits for someone else, and it is in no
   * count of theirs («Ждут вас», the menu, the extension's icon).
   */
  mine: z.boolean(),
  /** The evidence carries money: only the owner is served such a matter. */
  money: z.boolean(),
  /** What the finding saw: ids, states, moments; money only in the owner's matters. */
  evidence: z.record(z.string(), z.unknown()),
  /** Where it is done: a console path (`/workboard/…` is Workboard's). */
  link: z.string().nullable(),
  openedAt: isoTimestamp,
  lastSeenAt: isoTimestamp,
  closedAt: isoTimestamp.nullable(),
});

/** Whether Hub knows the kind now: its source answered lately (`yes`), did not (`no` — «не проверено»), or nothing mirrors it. */
export const matterKindCheckedSchema = z.enum(["yes", "no", "not_mirrored"]);

/** Personal Workboard leaves unconfirmed custom findings on the orders board. Filter rows before the limit.
 * The list's kinds still describe everything visible, so the orders board remains discoverable. */
export const mattersWaitingQuerySchema = z.object({ view: z.literal("inbox").optional() }).strict();

export const mattersListQuerySchema = mattersWaitingQuerySchema.extend({
  state: z.enum(MATTER_STATES).default("open"),
  kind: matterKindSchema.optional(),
  /** One page's (a matter of no page is every page's). */
  pageLabel: pageLabel.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
}).strict();

export const mattersListResponseSchema = z.object({
  matters: z.array(matterSchema),
  /** Every kind the viewer has open matters of, and every mirrored kind, with whether its source answered. */
  kinds: z.array(z.object({
    kind: z.string(),
    /** The viewer's open matters of the kind. */
    open: z.number().int().nonnegative(),
    checked: matterKindCheckedSchema,
    /** When its source last answered; null — never, or nothing mirrors it. */
    checkedAt: isoTimestamp.nullable(),
  })),
  serverNow: isoTimestamp,
});

export const mattersWaitingResponseSchema = z.object({
  /**
   * Always true, and no code of ours reads it any more: a bundle loaded in a browser tab before the owner's switch was
   * removed reads it, and without it such a tab falls back to queues that no longer have their routes.
   */
  active: z.literal(true),
  /**
   * «Ждут вас» by the list's groups (waiting-groups.ts, the one table) — for every role, in both apps: a group per
   * kind the viewer's own open matters fall in, in the list's order, never «Для сведения»; the console Home's chips. A
   * group's count is the list's (one per matter; in «Кастомы» the custom orders' count too); `checked: false` — a
   * source of the group did not answer lately.
   */
  groups: z.array(z.object({
    id: z.enum(WAITING_GROUP_IDS),
    title: z.string(),
    count: z.number().int().nonnegative(),
    checked: z.boolean(),
    /** The worst tone of its matters (`bad` broken, `warn` outcome unknown or not checked; waiting-groups.ts); null — none. */
    tone: z.enum(WAITING_TONES).nullable(),
    to: z.string(),
    /** The product its matters are decided in (waiting-groups.ts). */
    product: z.enum(WAITING_PRODUCT_IDS),
  })),
  /**
   * The same by product (Hub · Workboard · ContentOps; the Home's tiles, Workboard's number), each matter in the product
   * its kind is decided in (`waitingProductOf`: a custom late at the model is ContentOps', though its group is
   * «Кастомы»): the count and the matter that waits longest (since its reason began, `waitingSinceOf`); `oldest` null when only the custom orders' count or an unchecked source stands for it.
   */
  products: z.array(z.object({
    id: z.enum(WAITING_PRODUCT_IDS),
    title: z.string(),
    count: z.number().int().nonnegative(),
    checked: z.boolean(),
    tone: z.enum(WAITING_TONES).nullable(),
    oldest: z.object({ title: z.string(), since: isoTimestamp, link: z.string().nullable() }).nullable(),
  })),
  /** The menu's number, the list's: the sum of `groups`. */
  total: z.number().int().nonnegative(),
  /** The groups that could not be checked (`checked: false`): the number is «N?», never a quiet zero. */
  failed: z.array(z.enum(WAITING_GROUP_IDS)),
  /**
   * Of «Кастомы»'s count, the custom orders paid or shot and not given that wait for the viewer (no matter stands
   * for them: the list draws them as one line to the board); 0 — none, or not read.
   */
  customOrders: z.number().int().nonnegative(),
  serverNow: isoTimestamp,
});

/** The extension's narrow read: how many matters wait for the person, and the newest of them, without evidence. */
export const clientMattersResponseSchema = z.object({
  count: z.number().int().nonnegative(),
  matters: z.array(z.object({
    id: intId,
    kind: z.string(),
    title: z.string(),
    link: z.string().nullable(),
    pageLabels: z.array(z.string()),
    openedAt: isoTimestamp,
  })),
  serverNow: isoTimestamp,
});

/** At most this much evidence an agent may attach (the column's own limit is 8 KB). */
export const MATTER_EVIDENCE_MAX_BYTES = 4096;

const evidenceSchema = z.record(z.string(), z.unknown()).refine(
  (value) => new TextEncoder().encode(JSON.stringify(value)).length <= MATTER_EVIDENCE_MAX_BYTES,
  { message: `evidence is at most ${MATTER_EVIDENCE_MAX_BYTES} bytes of JSON` },
);

export const agentMatterOpenBodySchema = z.object({
  /** `<kind>:<ref>`: the same finding, the same key. */
  key: matterKeySchema,
  kind: matterKindSchema,
  title: z.string().trim().min(1).max(300),
  /** Whom it waits for: a person by their login, or a role. */
  owner: z.union([z.object({ user: username }).strict(), z.object({ role: z.enum(MATTER_OWNER_ROLE_NAMES) }).strict()]),
  watchers: z.array(username).max(20).optional(),
  object: z.object({ type: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/), id: z.string().min(1).max(200) }).strict().optional(),
  /** Pages of the key's grant; none — no page. */
  pageLabels: z.array(pageLabel).max(20).optional(),
  evidence: evidenceSchema.optional(),
  /** The evidence carries money: only the owner will read the matter. */
  money: z.boolean().optional(),
  /** A console path where it is done. */
  link: z.string().regex(/^\//).max(500).optional(),
  /** The person on whose word the agent writes (their login). */
  onBehalfOf: username.optional(),
}).strict().refine((body) => matterKindOfKey(body.key) === body.kind, { message: "the key starts with its kind and a colon", path: ["key"] });

export const agentMatterCloseBodySchema = z.object({
  key: matterKeySchema,
  how: z.enum(MATTER_CLOSED_HOWS),
  note: z.string().trim().min(1).max(500).optional(),
  onBehalfOf: username.optional(),
}).strict();

export const agentMatterCommentBodySchema = z.object({
  key: matterKeySchema,
  text: z.string().trim().min(1).max(2000),
  onBehalfOf: username.optional(),
}).strict();

export const agentMatterStateSchema = z.object({
  id: intId,
  key: z.string(),
  kind: z.string(),
  state: z.enum(MATTER_STATES),
  closedHow: z.enum(MATTER_CLOSED_HOWS).nullable(),
});

export const agentMatterResponseSchema = z.object({
  matter: agentMatterStateSchema,
  /** What the call did: opened, reopened, updated (the finding changed), unchanged; closed, or unchanged (it was closed). */
  transition: z.enum(["opened", "reopened", "updated", "unchanged", "closed"]),
});

export const agentMatterCommentResponseSchema = z.object({
  matter: agentMatterStateSchema,
  eventId: intId,
});

export type Matter = z.infer<typeof matterSchema>;
export type MattersListQuery = z.infer<typeof mattersListQuerySchema>;
export type MattersListResponse = z.infer<typeof mattersListResponseSchema>;
export type MattersWaitingQuery = z.infer<typeof mattersWaitingQuerySchema>;
export type MattersWaitingResponse = z.infer<typeof mattersWaitingResponseSchema>;
export type ClientMattersResponse = z.infer<typeof clientMattersResponseSchema>;
export type AgentMatterOpenBody = z.infer<typeof agentMatterOpenBodySchema>;
export type AgentMatterCloseBody = z.infer<typeof agentMatterCloseBodySchema>;
export type AgentMatterCommentBody = z.infer<typeof agentMatterCommentBodySchema>;
export type AgentMatterResponse = z.infer<typeof agentMatterResponseSchema>;
export type AgentMatterCommentResponse = z.infer<typeof agentMatterCommentResponseSchema>;
