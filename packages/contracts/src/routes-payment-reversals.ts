import { errorResponseSchema } from "./primitives.ts";
import { paymentReversalAckResponseSchema, paymentReversalIdParamsSchema } from "./payment-reversals.ts";

// Chargebacks and refunds (0454): the owner's own step on an event. Database only; nothing here talks to a platform.

const ownerErrors = {
  400: errorResponseSchema,
  401: errorResponseSchema,
  403: errorResponseSchema,
  404: errorResponseSchema,
  409: errorResponseSchema,
} as const;

export const paymentReversalRouteSchemas = {
  paymentReversalAck: {
    auth: { kind: "owner-session" },
    tags: ["admin"],
    summary: "«Проверено»: the owner looked at a chargeback or a refund; its «Ждут вас» matter is resolved in the same step",
    description: "Database only. Writes who acknowledged the event and when (the first acknowledgement stays) and closes "
      + "`chargeback.review:<id>` as resolved, in one transaction; the review's pass never opens it again. An event of a "
      + "test page answers as one that does not exist.",
    params: paymentReversalIdParamsSchema,
    response: { 200: paymentReversalAckResponseSchema, ...ownerErrors },
  },
} as const;
