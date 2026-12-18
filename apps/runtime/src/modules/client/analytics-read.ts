import { moscowDayOfMs } from "@agency_hub_core/shared";

import type { AppContext } from "../../bootstrap.ts";
import {
  ANALYTICS_BUSY_REASON,
  ANALYTICS_RETRY_AFTER_SECONDS,
  analyticsAppOf,
  analyticsKey,
  replyAbortSignal,
  runAnalytics,
} from "../../services/analytics-budget.ts";
import type { AuthPrincipal } from "../../services/auth.ts";
import { ServiceUnavailableError } from "../../services/errors.ts";

type Reply = Parameters<typeof replyAbortSignal>[0] & { header(name: string, value: string): unknown };

/**
 * A heavy statistics GET through the api's budget (services/analytics-budget.ts). The caller has already checked who
 * asks (`requirePrincipal`, `teamPagesFor`: on the main pool) and passes what the answer depends on; `read` gets the
 * app whose `db` is the analytics pool. The request closing stops this caller's wait; a full queue is a 503 with
 * `Retry-After`.
 */
export async function analyticsRead<T>(
  app: AppContext,
  reply: Reply,
  input: {
    op: string;
    principal: AuthPrincipal;
    pageScope?: "all" | readonly number[] | undefined;
    query?: Record<string, unknown> | undefined;
  },
  read: (analyticsApp: AppContext) => Promise<T>,
): Promise<T> {
  const key = analyticsKey({ principal: input.principal, pageScope: input.pageScope, query: input.query, today: moscowDayOfMs(Date.now()) });
  const abort = replyAbortSignal(reply);
  try {
    return await runAnalytics(app, key, { op: input.op, signal: abort.signal }, () => read(analyticsAppOf(app)));
  } catch (error) {
    if (error instanceof ServiceUnavailableError && error.reason === ANALYTICS_BUSY_REASON) {
      reply.header("retry-after", String(ANALYTICS_RETRY_AFTER_SECONDS));
    }
    throw error;
  } finally {
    abort.dispose();
  }
}
