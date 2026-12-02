/**
 * Gengar's line of a sale's dispute (the sale game, PR-H3): a dispute of two chatters who hand shifts in by the board
 * waits `saleArbiterMinutes` (a live setting, 0 — off) for Gengar's decision before its decider (the owner, or the lead
 * of the sale's team) sees it. Meanwhile both sides read «спор у Генгара, ответит до ЧЧ:ММ» on their boards.
 *
 * The agent's doors, every one on the key's pages only:
 * - `agentSaleDisputes` — the disputes waiting for Gengar now (review:shift_reports);
 * - `agentSaleVerdictsUnannounced` — Gengar's decisions not announced to the team's chat yet, younger than a day,
 *   with what the one message says (review:shift_reports);
 * - `agentSaleVerdict` — Gengar's decision of a dispute, shares among its sides only, with why (review:shift_reports
 *   and write:shift_reports): it takes effect at once, like a move;
 * - `agentSaleVerdictAnnounce` — the one announcement reserved, once (review:shift_reports);
 * - `agentSaleDisputeOpen` — «Спор» on a chatter's behalf, from their own message (write:shift_reports);
 * - `agentSaleAppeal` — «Не согласен: владельцу» on Gengar's decision on a side's behalf, from their message
 *   (write:shift_reports).
 */
import { z } from "zod";

import { personCodeSchema } from "./people.ts";
import { businessDate, errorResponseSchema, intId, isoTimestamp, mills } from "./primitives.ts";

const idParam = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const telegramId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/** A person of a dispute or a decision, as the agent names them. */
const disputePersonSchema = z.object({
  userId: intId,
  /** The people registry's code; null — a login no person holds. */
  personCode: personCodeSchema.nullable(),
  name: z.string(),
  telegramUserId: telegramId.nullable(),
});

/** What the sale is: its page, kind, fan, amount and day. */
const saleWordsShape = {
  transactionId: intId,
  pageLabel: z.string(),
  /** Hub's canonical type: message_purchase, post_purchase, tip, stream_tip, subscription. */
  saleKind: z.string(),
  /** The fan as Hub's own rows name him; null — unknown. */
  fanName: z.string().nullable(),
  netMills: mills,
  occurredAt: isoTimestamp,
  /** The sale's Moscow day. */
  day: businessDate,
};

// ── The disputes waiting for Gengar ─────────────────────────────────────────

export const agentSaleDisputesQuerySchema = z.object({
  /** `true` (the default): only the disputes on Gengar's line now (open, before their deadline). */
  due: z.enum(["true", "false"]).optional(),
});

export const agentSaleDisputeSchema = z.object({
  ...saleWordsShape,
  /** The open claims of the dispute (the board's «Спор», a colleague's «Не согласен»). */
  claimIds: z.array(intId),
  /** Who disputes it: the one who said it first. */
  claimant: disputePersonSchema,
  /** The other side: shares of Gengar's decision go only to these two. */
  sides: z.array(disputePersonSchema),
  /** Their own lines of why, as written. */
  question: z.string(),
  /** How the sale's shares stand now (the rule, or the move the dispute is about): whose, how many percent. */
  shares: z.array(z.object({ userId: intId, personCode: personCodeSchema.nullable(), percent: z.number().int().min(0).max(100) })),
  /** The active decision the sale stands by now (a move of line 1); null — the rule. */
  decisionId: intId.nullable(),
  /** Gengar answers by then; afterwards the decider sees it and a decision is 409 `arbiter_expired`. */
  arbiterUntil: isoTimestamp,
  /** On Gengar's line now (open and before its deadline, the setting on). */
  due: z.boolean(),
});

export const agentSaleDisputesResponseSchema = z.object({
  /** The live setting `saleArbiterMinutes`: 0 — Gengar's line is off, every dispute is the decider's at once. */
  arbiterMinutes: z.number().int().min(0),
  disputes: z.array(agentSaleDisputeSchema),
});

// ── Gengar's decisions to announce ──────────────────────────────────────────

export const agentSaleVerdictSchema = z.object({
  decisionId: intId,
  ...saleWordsShape,
  /** The report's day the sale counts in (its Moscow day when none holds it). */
  reportDate: businessDate,
  decidedAt: isoTimestamp,
  /** Gengar's why, as written: the facts. */
  why: z.string(),
  /** Every share: whose, how many percent and how much (the largest remainder to the mill). */
  shares: z.array(disputePersonSchema.extend({ percent: z.number().int().min(0).max(100), mills })),
});

export const agentSaleVerdictsResponseSchema = z.object({ verdicts: z.array(agentSaleVerdictSchema) });

// ── Gengar's decision ───────────────────────────────────────────────────────

export const agentSaleVerdictParamsSchema = z.object({ transactionId: idParam });

export const agentSaleVerdictBodySchema = z.object({
  /** Whole percents of 100 among the dispute's sides only, by the person's code; a share of 0 is left out. */
  shares: z.array(z.object({ person: personCodeSchema, percent: z.number().int().min(1).max(100) })).min(1).max(10),
  /** Why: the facts, short (required; no long dash). */
  why: z.string().trim().min(1).max(1000),
  /** A link Gengar's facts lean on (a message, a transcript); kept with the decision. */
  ref: z.string().trim().min(1).max(300).optional(),
  /** Every check and the shares computed; nothing written. */
  dryRun: z.boolean().optional(),
}).strict();

export const agentSaleVerdictResponseSchema = z.object({
  /** False — a dry run: nothing written. */
  written: z.boolean(),
  /** The decision written; null on a dry run. */
  decisionId: intId.nullable(),
  transactionId: intId,
  shares: z.array(disputePersonSchema.extend({ percent: z.number().int().min(1).max(100), mills })),
  versions: z.array(z.object({ shiftId: intId, version: z.number().int().positive() })),
  savedAt: isoTimestamp,
});

export const agentSaleVerdictAnnounceParamsSchema = z.object({ decisionId: idParam });

export const agentSaleVerdictAnnounceResponseSchema = z.object({ decisionId: intId, announcedAt: isoTimestamp });

// ── A dispute and an appeal on a chatter's behalf ───────────────────────────

/** Whose words: the sender of the Telegram message (the person themself) and the message. */
const agentWords = {
  telegramUserId: telegramId,
  sourceRef: z.string().trim().min(1).max(300),
};

export const agentSaleDisputeOpenBodySchema = z.object({
  transactionId: intId,
  /** Their line of why, for Gengar or the decider. */
  note: z.string().trim().max(300).nullable().optional(),
  ...agentWords,
}).strict();

export const agentSaleAppealBodySchema = z.object({
  transactionId: intId,
  /** Gengar's decision the person disagrees with: another since is 409 `stale`. */
  decisionId: intId.optional(),
  note: z.string().trim().max(300).nullable().optional(),
  ...agentWords,
}).strict();

export const agentSaleDisputeWriteResponseSchema = z.object({
  transactionId: intId,
  /** The open dispute or appeal; null — none was opened (one stood already). */
  claimId: intId.nullable(),
  /** Gengar answers by then; null — the decider's at once. */
  arbiterUntil: isoTimestamp.nullable(),
  savedAt: isoTimestamp,
});

export type AgentSaleDisputesResponse = z.infer<typeof agentSaleDisputesResponseSchema>;
export type AgentSaleDispute = z.infer<typeof agentSaleDisputeSchema>;
export type AgentSaleVerdictsResponse = z.infer<typeof agentSaleVerdictsResponseSchema>;
export type AgentSaleVerdict = z.infer<typeof agentSaleVerdictSchema>;
export type AgentSaleVerdictBody = z.infer<typeof agentSaleVerdictBodySchema>;
export type AgentSaleVerdictResponse = z.infer<typeof agentSaleVerdictResponseSchema>;
export type AgentSaleDisputeWriteResponse = z.infer<typeof agentSaleDisputeWriteResponseSchema>;

const agentErrors = {
  400: errorResponseSchema, 401: errorResponseSchema, 403: errorResponseSchema, 404: errorResponseSchema, 409: errorResponseSchema,
  503: errorResponseSchema,
} as const;

export const saleArbiterRouteSchemas = {
  agentSaleDisputes: {
    auth: { kind: "agentKey" }, tags: ["agent"],
    summary: "The disputes of sales waiting for Gengar's decision on the key's pages (needs review:shift_reports)",
    description: "Database only. A dispute of two chatters who hand shifts in by the board waits `arbiterMinutes` for Gengar before "
      + "its decider sees it; `due=false` lists the open ones past their deadline too. Each with its sides, page, amount, day, "
      + "their words and the deadline.",
    querystring: agentSaleDisputesQuerySchema,
    response: { 200: agentSaleDisputesResponseSchema, ...agentErrors },
  },
  agentSaleVerdictsUnannounced: {
    auth: { kind: "agentKey" }, tags: ["agent"],
    summary: "Gengar's decisions not announced to the team's chat yet, younger than a day (needs review:shift_reports)",
    description: "Database only. Active decisions of Gengar on the key's pages with what the one message says: the sale, the shares "
      + "with names, Telegram ids and amounts, the why. Reserve each with `agentSaleVerdictAnnounce` before sending.",
    response: { 200: agentSaleVerdictsResponseSchema, ...agentErrors },
  },
  agentSaleVerdict: {
    auth: { kind: "agentKey" }, tags: ["agent"],
    summary: "Gengar's decision of a dispute: shares among its sides, with why (needs review:shift_reports and write:shift_reports)",
    description: "The ledger is asked first: a paid day is 409 `day_paid`, a ledger that cannot say 503 `ledger_unavailable`. In the "
      + "settlements' turn: the dispute must be on Gengar's line now (else 409 `arbiter_expired`), no decision of Gengar's or the "
      + "owner's on the sale (409), shares whole of 100 among the sides only; a long dash in why is 400 `long_dash`. It takes "
      + "effect at once: the reports holding the sale get a quiet version, a share lands in its person's current or next shift. "
      + "`dryRun` checks it all and writes nothing.",
    params: agentSaleVerdictParamsSchema,
    body: agentSaleVerdictBodySchema,
    response: { 200: agentSaleVerdictResponseSchema, ...agentErrors },
  },
  agentSaleVerdictAnnounce: {
    auth: { kind: "agentKey" }, tags: ["agent"],
    summary: "Reserve the one announcement of Gengar's decision (needs review:shift_reports)",
    description: "Database only. Once: again is 409 `already_announced`; a decision replaced or cancelled is 409 `superseded`.",
    params: agentSaleVerdictAnnounceParamsSchema,
    response: { 200: agentSaleVerdictAnnounceResponseSchema, ...agentErrors },
  },
  agentSaleDisputeOpen: {
    auth: { kind: "agentKey" }, tags: ["agent"],
    summary: "«Спор» on a sale on a chatter's behalf, from their message (needs write:shift_reports)",
    description: "The sender must be a holder of the sale or the one a move named (else 409 `sender_not_person`); it goes to Gengar "
      + "(`arbiterUntil`) or straight to the decider, as the board's «Спор».",
    body: agentSaleDisputeOpenBodySchema,
    response: { 200: agentSaleDisputeWriteResponseSchema, ...agentErrors },
  },
  agentSaleAppeal: {
    auth: { kind: "agentKey" }, tags: ["agent"],
    summary: "«Не согласен: владельцу» on Gengar's decision on a side's behalf, from their message (needs write:shift_reports)",
    description: "The sender must be a side of the decision, the one it gave nothing too (else 409 `sender_not_person`). A paid day is "
      + "409 `day_paid`. Both sides' payouts wait for the decider's word.",
    body: agentSaleAppealBodySchema,
    response: { 200: agentSaleDisputeWriteResponseSchema, ...agentErrors },
  },
} as const;
