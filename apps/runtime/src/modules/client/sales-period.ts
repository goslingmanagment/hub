import { BadRequestError } from "../../services/errors.ts";

/**
 * The reads of «Продажи» take `days` alone so far; `from`–`to` is in their contract ahead of its computation. Refused, so
 * nobody is shown the last days under another period's name.
 */
export function daysOnly<T extends { days: number; from?: string | undefined; to?: string | undefined }>(query: T): T {
  if (query.from !== undefined || query.to !== undefined) {
    throw new BadRequestError("This read takes days, not from and to, for now", { reason: "period_not_served" });
  }
  return query;
}
