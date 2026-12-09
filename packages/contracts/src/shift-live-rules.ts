import { z } from "zod";

import { CHATTER_SHIFT_MIN_MESSAGES, CHATTER_SHIFT_MIN_WORKED_MINUTES } from "./routes-client.ts";

/**
 * A shift still going, as it would stand were it closed now: the rules of a shift that is over (the tail of pieces with
 * too few messages cut, apps/runtime chatter-shifts.ts `workOfMinutes`), applied at this minute. A going shift is a shift
 * by a few messages; closed, it is one only with CHATTER_SHIFT_MIN_WORKED_MINUTES of work and CHATTER_SHIFT_MIN_MESSAGES
 * messages, else a visit that is counted as none.
 */
export interface ShiftIfClosedNow {
  workedMinutes: number;
  messages: number;
}

/** What a going shift still lacks to be counted as one were it closed now; null — nothing, it is one. */
export const shiftThresholdLeftSchema = z.object({
  /** Minutes of work still to go (0 — enough). */
  leftMinutes: z.number().int().nonnegative(),
  /** The person's messages still to go (0 — enough). */
  leftMessages: z.number().int().nonnegative(),
});
export type ShiftThresholdLeft = z.infer<typeof shiftThresholdLeftSchema>;

/** What a going shift still lacks to be counted (`ShiftIfClosedNow`); null — it would be a shift. Pure. */
export function shiftThresholdLeft(ifClosedNow: ShiftIfClosedNow | null | undefined): ShiftThresholdLeft | null {
  if (ifClosedNow === null || ifClosedNow === undefined) return null;
  const leftMinutes = Math.max(0, CHATTER_SHIFT_MIN_WORKED_MINUTES - Math.floor(ifClosedNow.workedMinutes));
  const leftMessages = Math.max(0, CHATTER_SHIFT_MIN_MESSAGES - Math.floor(ifClosedNow.messages));
  return leftMinutes === 0 && leftMessages === 0 ? null : { leftMinutes, leftMessages };
}
