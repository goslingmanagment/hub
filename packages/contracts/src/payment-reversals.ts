/**
 * Chargebacks and refunds as facts (0454, `payment_reversals`): what the owner's review answers, and the risk a fan's
 * past reversals put on a chat, as every screen that names a fan reads it. One event per platform report; its money
 * stays a row of `transactions` beside the sale.
 */
import { z } from "zod";

import { intId, isoTimestamp } from "./primitives.ts";

/**
 * A fan who took money back before (a chargeback on OnlyFans, a refund on Fansly), across the pages a viewer may know
 * of: how many such events, how many on this page, whether there are others elsewhere, the latest one's day and which
 * kind leads (a chargeback over a refund). Never an amount, never another page's name: the chat's warning, not the
 * money. Null on a screen — nothing known of the fan.
 */
export const chargebackRiskSummarySchema = z.object({
  count: z.number().int().positive(),
  onThisPageCount: z.number().int().nonnegative(),
  onOtherPages: z.boolean(),
  lastAt: isoTimestamp.nullable(),
  kind: z.enum(["chargeback", "refund"]),
});
export type ChargebackRiskSummary = z.infer<typeof chargebackRiskSummarySchema>;

const idParam = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const paymentReversalIdParamsSchema = z.object({ id: idParam });

/** The owner looked at a chargeback or a refund («Проверено»): the event says so, its matter in «Ждут вас» is resolved. */
export const paymentReversalAckResponseSchema = z.object({
  event: z.object({
    id: intId,
    state: z.enum(["linked", "sale_not_counted", "unresolved", "unlinked", "merged", "voided"]),
    acknowledgedAt: isoTimestamp,
  }),
  matter: z.object({
    key: z.string(),
    /** `closed` — its matter was open and is resolved now; `unchanged` — already closed; `absent` — it had none. */
    transition: z.enum(["closed", "unchanged", "absent"]),
  }),
});
export type PaymentReversalAckResponse = z.infer<typeof paymentReversalAckResponseSchema>;
