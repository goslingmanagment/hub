import { SHIFT_REVIEW_REPLY_NORM_SECONDS } from "@agency_hub_core/contracts";
import { formatDuration } from "@agency_hub_core/look/format";

/** The reply norm is a band, «5-10 минут» (owner, 2026-11-07): its lower end and its upper one, past which a wait is long. */
export const REPLY_FAST_SECONDS = 5 * 60;
export const REPLY_NORM_SECONDS = SHIFT_REVIEW_REPLY_NORM_SECONDS;

/**
 * A wait as the screen writes it. Under 20 minutes to the second, so 9 мин 49 с
 * and 10 мин 21 с fall on their own sides of the norm; then minutes and hours.
 */
export function waitText(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total} с`;
  if (total < 20 * 60) {
    const minutes = Math.floor(total / 60);
    const rest = total % 60;
    return rest === 0 ? `${minutes} мин` : `${minutes} мин ${rest} с`;
  }
  return formatDuration(Math.round(total / 60));
}
