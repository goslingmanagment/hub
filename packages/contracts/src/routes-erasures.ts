/**
 * Стирание фана, the ledger's side: the ledger's job `hub-erasures` asks this feed which fans to blank in its own
 * copies. Hub erases nobody since 2026-12-23, so the list is always empty; the shape stays for the released ledger.
 */
import { z } from "zod";

import { errorResponseSchema, intId, isoTimestamp } from "./primitives.ts";

export const agentErasuresFeedQuerySchema = z.object({
  /** The `next` of the previous answer; absent — from the first erasure. */
  since: z.string().regex(/^\d{1,18}$/).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

export const agentErasuresFeedItemSchema = z.object({
  /** The erasure's id in Hub; the feed's order and its cursor. */
  id: intId,
  platform: z.enum(["onlyfans", "fansly"]),
  /** The fan's platform id, as the fan scope named him (`fans.platform_user_id`). */
  fanRef: z.string(),
  /** When the erasure completed in Hub. */
  erasedAt: isoTimestamp,
});

export const agentErasuresFeedResponseSchema = z.object({
  erasures: z.array(agentErasuresFeedItemSchema),
  /** Ask again with `since` = this (the last erasure looked at, served or not); the same as asked when nothing is new. */
  next: z.string(),
  serverNow: isoTimestamp,
});

export type AgentErasuresFeedResponse = z.infer<typeof agentErasuresFeedResponseSchema>;
export type AgentErasuresFeedItem = z.infer<typeof agentErasuresFeedItemSchema>;

const errors = {
  400: errorResponseSchema, 401: errorResponseSchema, 403: errorResponseSchema, 404: errorResponseSchema, 409: errorResponseSchema,
  503: errorResponseSchema,
} as const;

export const erasureRouteSchemas = {
  agentErasuresFeed: {
    auth: { kind: "agentKey" }, tags: ["agent"],
    summary: "The fans Hub erased, for the ledger to blank its own copies: always empty (needs read:team and read:money)",
    description: "Hub erases nobody, so `erasures` is empty and `next` is `since` (or \"0\"). Kept for the ledger's job `hub-erasures`.",
    querystring: agentErasuresFeedQuerySchema,
    response: { 200: agentErasuresFeedResponseSchema, ...errors },
  },
} as const;
