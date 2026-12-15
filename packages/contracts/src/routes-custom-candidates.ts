/**
 * Заказ кастома, the candidates of a custom with no order (customs facts spec §8): Hub never guesses a custom from the
 * stream of tips — the word «custom» is almost never in a tip's note — so it gives the agent's reader the sales worth
 * reading the chat around. The reader reads them and posts a finding, or leaves the sale. For an agent key that writes
 * the customs and reads money and messages (`write:customs` + `read:money` + `read:messages`), of the key's pages only.
 * Database only.
 */
import { z } from "zod";

import { customOrderFanSchema, CUSTOM_FINDING_SOURCES } from "./custom-orders.ts";
import { errorResponseSchema, isoTimestamp, mills } from "./primitives.ts";

/** A tip of this size or more is a candidate. */
export const CUSTOM_CANDIDATE_TIP_MIN_MILLS = 40_000;
/** … of this many last days. */
export const CUSTOM_CANDIDATE_DAYS = 14;

export const agentCustomCandidateTipSchema = z.object({
  /** Hub's id of the sale (`saleRef` of the agent doors): a finding of it is `{source: "sale", ref: <this>}`. */
  saleRef: z.string(),
  pageLabel: z.string(),
  fan: customOrderFanSchema.nullable(),
  grossMills: mills,
  at: isoTimestamp,
  /** The fan's note with the tip; null — none known. */
  note: z.string().nullable(),
});

export const agentCustomCandidateTierSchema = z.object({
  pageLabel: z.string(),
  fan: customOrderFanSchema.nullable(),
  /** The tier the fan holds now, one that includes a custom (its words, corrected by the setting `customTierOverrides`). */
  tierRef: z.string(),
  tierName: z.string().nullable(),
  /** When the current subscription ends; null — not known. */
  endsAt: isoTimestamp.nullable(),
  /** The sale of the current period (Hub's id), its gross and time; null — no such sale seen. */
  saleRef: z.string().nullable(),
  grossMills: mills.nullable(),
  at: isoTimestamp.nullable(),
});

/** Read one bounded extract by a finding or candidate key supplied by this same route. */
export const customReaderContextSchema = z.object({
  pageLabel: z.string(), fanRef: z.string(), from: isoTimestamp,
  open: z.array(z.object({
    id: z.number().int(), source: z.enum(CUSTOM_FINDING_SOURCES), ref: z.string(), happenedAt: isoTimestamp,
    quote: z.string().nullable(), revision: z.string(), reviewed: z.boolean(),
  })),
  threads: z.array(z.object({
    conversation: z.string(), historyState: z.string(), contiguousOldestAt: isoTimestamp.nullable(),
    contiguousCount: z.number(), headConfirmedAt: isoTimestamp.nullable(),
  })),
  chat: z.array(z.object({
    ref: z.string(), at: isoTimestamp, role: z.enum(["fan", "model"]), text: z.string(), replyTo: z.string().nullable(),
    media: z.number(), priceMills: mills, tipMills: mills, n: z.number(),
  })),
  messageCount: z.number(), truncated: z.boolean(),
  sales: z.array(z.object({
    ref: z.string(), page: z.string(), at: isoTimestamp, kind: z.string(), grossMills: mills,
    note: z.string().nullable(), tier: z.string().nullable(), code: z.string().nullable(), active: z.boolean(), reversed: z.boolean(),
  })),
  orders: z.array(z.object({
    code: z.string(), page: z.string(), state: z.string(), at: isoTimestamp, givenAt: isoTimestamp.nullable(),
    task: z.string().nullable(), cards: z.array(z.string()), priceMills: mills.nullable(),
  })),
});
export type CustomReaderContext = z.infer<typeof customReaderContextSchema>;

export const agentCustomCandidatesResponseSchema = z.object({
  nextReview: z.string().nullable(),
  context: customReaderContextSchema.nullable(),
  /** Tips of $40 and more of the last 14 days that pay no order and have no finding, the newest first. */
  tips: z.array(agentCustomCandidateTipSchema),
  /**
   * Fans holding a tier that includes a custom whose current period's sale is no finding yet (or one dismissed as «кастом не
   * просил»): a tier bought is no custom asked for — the reader writes a finding of the fan's chat when he asks for one.
   */
  tiers: z.array(agentCustomCandidateTierSchema),
  serverNow: isoTimestamp,
});

export type AgentCustomCandidatesResponse = z.infer<typeof agentCustomCandidatesResponseSchema>;

export const customCandidateRouteSchemas = {
  agentCustomCandidates: {
    auth: { kind: "agentKey" }, tags: ["agent"],
    querystring: z.object({ context: z.string().trim().min(1).max(400).optional() }).strict(),
    summary: "Sales that may be a custom with no order, for the reader to read the chat around (needs write:customs, read:money, read:messages)",
    description: "Database only, the key's pages only: tips of $40 and more of the last 14 days that pay no order and have no finding, "
      + "and fans holding a tier that includes a custom whose current period's sale is no finding yet (a tier bought is no custom asked "
      + "for: the reader records a request only). Includes one due follow-up key. Pass context=K-N, finding:ID, sale:ID or "
      + "tier:PAGE:FAN:TIER for a bounded extract of one authorized chat, related sales and orders. No decisions are written.",
    response: {
      200: agentCustomCandidatesResponseSchema,
      400: errorResponseSchema, 401: errorResponseSchema, 403: errorResponseSchema, 429: errorResponseSchema, 503: errorResponseSchema,
    },
  },
} as const;
