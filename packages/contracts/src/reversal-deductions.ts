/**
 * Chargeback and refund clawback decisions (0456, `reversal_deductions`):
 * - Workboard owner queue (`GET /api/v1/reversal-deductions`) and live Ledger pay preview (`POST /api/v1/reversal-deductions/quote`);
 * - Owner decision write (`POST /api/v1/reversal-deductions/decide`) — batch by fan/shift or individual/partial per target;
 * - Ledger snapshot (`GET /api/v1/agent/reversal-deductions`, `read:money`, `ETag` / 304);
 * - Shared sale reversal status badge for `SaleChain` and `ShiftReportRow`.
 *
 * Hub keeps only base in integer mills; rates and pay are computed exclusively by Ledger.
 */
import { z } from "zod";

import { businessDate, contentHash, errorResponseSchema, intId, isoTimestamp, mills } from "./primitives.ts";

export const REVERSAL_DEDUCTION_TARGETS = ["person", "pot", "agency"] as const;
export const REVERSAL_DEDUCTION_STATES = ["active", "cancelled"] as const;
export const REVERSAL_DEDUCTION_MODES = ["deduct", "agency"] as const;

const idParam = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/** Compact reversal status badge shown on a sale row and in SaleChain (shift sum stays intact). */
export const saleReversalStatusSchema = z.object({
  reversalId: intId,
  kind: z.enum(["chargeback", "refund"]),
  /** pending — waits for owner decision; deducted — active deduction with base > 0; agency — absorbed by agency / forgiven. */
  status: z.enum(["pending", "deducted", "agency"]),
  fanName: z.string().nullable(),
  /** Active deducted base in mills (0 when pending or agency). */
  deductedBaseMills: mills,
});
export type SaleReversalStatus = z.infer<typeof saleReversalStatusSchema>;

// ── Owner Workboard queue & live quote ───────────────────────────────────────

export const reversalDeductionsQueueQuerySchema = z.object({
  state: z.enum(["pending", "decided", "all"]).default("pending"),
  person: z.string().trim().min(1).max(64).optional(),
  eventId: idParam.optional(),
});

export const reversalDeductionQuoteSchema = z.object({
  bookedBaseMills: mills,
  rate: z.number(),
  tabModel: z.string(),
  wantMills: mills,
  dayPaid: z.boolean(),
  paidByDocs: z.array(z.number().int()),
  departed: z.boolean(),
  balanceMills: mills,
  capMills: mills.nullable(),
});
export type ReversalDeductionQuote = z.infer<typeof reversalDeductionQuoteSchema>;

export const reversalDeductionTargetItemSchema = z.object({
  target: z.enum(["person", "pot"]),
  personId: intId.nullable(),
  personCode: z.string().nullable(),
  personName: z.string().nullable(),
  personDeparted: z.boolean(),
  reportDate: businessDate.nullable(),
  shiftId: intId.nullable(),
  shiftComment: z.string().nullable(),
  potId: intId.nullable(),
  potCode: z.string().nullable(),
  potName: z.string().nullable(),
  potState: z.enum(["open", "closed"]).nullable(),
  countedBaseMills: mills,
  departedShareMills: mills,
  maxBaseMills: mills,
  activeDeductionId: intId.nullable(),
  activeBaseMills: mills.nullable(),
  absorbedMills: mills,
  outstandingMills: mills,
  quote: reversalDeductionQuoteSchema.nullable(),
});
export type ReversalDeductionTargetItem = z.infer<typeof reversalDeductionTargetItemSchema>;

export const reversalDeductionEventSchema = z.object({
  reversalId: intId,
  transactionId: intId,
  pageId: intId,
  pageLabel: z.string(),
  modelSlug: z.string(),
  modelName: z.string(),
  platform: z.enum(["onlyfans", "fansly"]),
  kind: z.enum(["chargeback", "refund"]),
  saleKind: z.string(),
  saleOccurredAt: isoTimestamp,
  saleGrossMills: mills,
  saleNetMills: mills,
  reversedAt: isoTimestamp.nullable(),
  firstSeenAt: isoTimestamp,
  isHistorical: z.boolean(),
  fanRef: z.string().nullable(),
  fanName: z.string().nullable(),
  fanUsername: z.string().nullable(),
  customOrderCode: z.string().nullable(),
  customOrderState: z.string().nullable(),
  pending: z.boolean(),
  mode: z.enum(["pending", "deduct", "agency"]),
  decidedAt: isoTimestamp.nullable(),
  targets: z.array(reversalDeductionTargetItemSchema),
  /** What the decision stands on, for its `expectedContentHash`. Absent — not read of Workboard's rows. */
  contentHash: contentHash.optional(),
});
export type ReversalDeductionEvent = z.infer<typeof reversalDeductionEventSchema>;

export const reversalDeductionsQueueResponseSchema = z.object({
  rev: z.number().int().nonnegative(),
  quoteAvailable: z.boolean(),
  events: z.array(reversalDeductionEventSchema),
  serverNow: isoTimestamp,
});
export type ReversalDeductionsQueueResponse = z.infer<typeof reversalDeductionsQueueResponseSchema>;

export const reversalDeductionsQuoteBodySchema = z.object({
  items: z.array(z.object({
    transactionId: intId.max(Number.MAX_SAFE_INTEGER),
    person: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    reportDate: businessDate,
    modelSlug: z.string().trim().min(1).max(120),
    baseMills: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  }).strict()).min(1).max(50),
}).strict();
export type ReversalDeductionsQuoteBody = z.infer<typeof reversalDeductionsQuoteBodySchema>;

export const reversalDeductionsQuoteResponseSchema = z.object({
  available: z.boolean(),
  items: z.array(z.object({
    transactionId: intId,
    person: z.string(),
    reportDate: businessDate,
    modelSlug: z.string(),
    baseMills: mills,
    quote: reversalDeductionQuoteSchema,
  })),
  serverNow: isoTimestamp,
});
export type ReversalDeductionsQuoteResponse = z.infer<typeof reversalDeductionsQuoteResponseSchema>;

// ── Owner decision write (`POST /api/v1/reversal-deductions/decide`) ─────────

export const reversalDeductionTargetWriteSchema = z.object({
  target: z.enum(["person", "pot"]),
  personCode: z.string().trim().min(1).max(64).optional(),
  reportDate: businessDate.optional(),
  potCode: z.string().trim().min(1).max(64).optional(),
  baseMills: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  expectedCountedBaseMills: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
}).strict()
  .refine(
    (item) => (item.target === "person" ? item.personCode !== undefined && item.potCode === undefined : item.potCode !== undefined && item.personCode === undefined),
    "person target requires personCode; pot target requires potCode",
  );
export type ReversalDeductionTargetWrite = z.infer<typeof reversalDeductionTargetWriteSchema>;

export const reversalDeductionDecisionItemSchema = z.object({
  reversalId: intId.max(Number.MAX_SAFE_INTEGER),
  mode: z.enum(REVERSAL_DEDUCTION_MODES),
  targets: z.array(reversalDeductionTargetWriteSchema).max(20).optional(),
  /** The event the owner saw (`contentHash` of its read): another one now — 409 `report_changed`, and none of the batch is written. */
  expectedContentHash: contentHash.optional(),
}).strict()
  .refine(
    (item) => item.mode === "deduct" || item.targets === undefined || item.targets.length === 0,
    { message: "agency decision must not include targets", path: ["targets"] },
  );
export type ReversalDeductionDecisionItem = z.infer<typeof reversalDeductionDecisionItemSchema>;

export const reversalDeductionsDecideBodySchema = z.object({
  decisions: z.array(reversalDeductionDecisionItemSchema).min(1).max(100),
  note: z.string().trim().max(500).optional(),
}).strict();
export type ReversalDeductionsDecideBody = z.infer<typeof reversalDeductionsDecideBodySchema>;

export const reversalDeductionSavedRowSchema = z.object({
  id: intId,
  reversalId: intId,
  transactionId: intId,
  target: z.enum(REVERSAL_DEDUCTION_TARGETS),
  personCode: z.string().nullable(),
  reportDate: businessDate.nullable(),
  potCode: z.string().nullable(),
  countedBaseMills: mills,
  baseMills: mills,
  state: z.enum(REVERSAL_DEDUCTION_STATES),
  decidedAt: isoTimestamp,
  updatedRev: z.number().int().nonnegative(),
});
export type ReversalDeductionSavedRow = z.infer<typeof reversalDeductionSavedRowSchema>;

export const reversalDeductionsDecideResponseSchema = z.object({
  rev: z.number().int().nonnegative(),
  changed: z.boolean(),
  deductions: z.array(reversalDeductionSavedRowSchema),
  ledgerSynced: z.boolean(),
  serverNow: isoTimestamp,
});
export type ReversalDeductionsDecideResponse = z.infer<typeof reversalDeductionsDecideResponseSchema>;

// ── Agent snapshot (`GET /api/v1/agent/reversal-deductions`, `read:money`) ───

export const agentReversalDeductionItemSchema = z.object({
  id: intId,
  reversalId: intId,
  reversalKind: z.enum(["chargeback", "refund"]),
  platform: z.enum(["onlyfans", "fansly"]),
  transactionId: intId,
  pageLabel: z.string(),
  modelSlug: z.string(),
  target: z.enum(["person", "agency"]),
  person: z.string(),
  reportDate: z.string(),
  baseMills: mills,
  countedBaseMills: mills,
  state: z.enum(REVERSAL_DEDUCTION_STATES),
  fanName: z.string(),
  decidedAt: isoTimestamp,
});

export const agentReversalDeductionPendingSchema = z.object({
  reversalId: intId,
  transactionId: intId,
  pageLabel: z.string(),
  modelSlug: z.string(),
  person: z.string(),
  reportDate: businessDate,
  countedBaseMills: mills,
  since: isoTimestamp,
});

export const agentReversalDeductionsResponseSchema = z.object({
  rev: z.number().int().nonnegative(),
  heldPages: z.array(z.string()),
  deductions: z.array(agentReversalDeductionItemSchema),
  pending: z.array(agentReversalDeductionPendingSchema),
  serverNow: isoTimestamp,
});
export type AgentReversalDeductionsResponse = z.infer<typeof agentReversalDeductionsResponseSchema>;

// ── Route schemas ────────────────────────────────────────────────────────────

const ownerErrors = {
  400: errorResponseSchema,
  401: errorResponseSchema,
  403: errorResponseSchema,
  404: errorResponseSchema,
  409: errorResponseSchema,
} as const;

const agentErrors = {
  400: errorResponseSchema,
  401: errorResponseSchema,
  403: errorResponseSchema,
  429: errorResponseSchema,
  503: errorResponseSchema,
} as const;

export const reversalDeductionRouteSchemas = {
  reversalDeductionsQueue: {
    auth: { kind: "owner-session" },
    tags: ["admin"],
    summary: "In-scope chargebacks and refunds for owner clawback decisions, with current targets and optional Ledger pay quotes",
    querystring: reversalDeductionsQueueQuerySchema,
    response: { 200: reversalDeductionsQueueResponseSchema, ...ownerErrors },
  },
  reversalDeductionsQuote: {
    auth: { kind: "owner-session" },
    tags: ["admin"],
    summary: "Read-only Ledger pay preview for candidate chargeback deduction targets (partial or full)",
    body: reversalDeductionsQuoteBodySchema,
    response: { 200: reversalDeductionsQuoteResponseSchema, ...ownerErrors },
  },
  reversalDeductionsDecide: {
    auth: { kind: "owner-session" },
    tags: ["admin"],
    summary: "Record or change owner chargeback deduction decisions (batch or per-target, deduct or agency)",
    body: reversalDeductionsDecideBodySchema,
    response: { 200: reversalDeductionsDecideResponseSchema, ...ownerErrors },
  },
  agentReversalDeductions: {
    auth: { kind: "agentKey" },
    tags: ["agent"],
    summary: "Full snapshot of live person/agency chargeback deduction decisions and pending targets for Ledger (needs read:money)",
    description: "Database only. Returns person/agency reversal deductions and unresolved person targets (without fanName) "
      + "with deterministic ETag support (304 Not Modified on matching If-None-Match).",
    response: {
      200: agentReversalDeductionsResponseSchema,
      304: z.null(),
      ...agentErrors,
    },
  },
} as const;
