import { wbCanonicalJson } from "./canonical.ts";

const STEP_MS = 15 * 60_000;
const PRECISION_MS = 30_000;

/**
 * When the row changes by time alone: the earliest moment after `now` at which the pure `at` answers something else, at
 * most half a minute late; `now + horizonMs` when nothing changes until then. The row is recomputed at that moment, so a
 * forgotten threshold costs at most the horizon.
 *
 * It looks every quarter of an hour, then halves. `extra` — the moments known exactly (the end of a lease or a pause,
 * the Moscow midnight): those are found to the millisecond. A change that comes and goes within an hour has to be there:
 * the steps may miss it. `stepMs` — wider steps, for an answer that costs something and moves by the hour.
 */
export function probeDue<T>(at: (now: Date) => T, now: Date, horizonMs: number, extra: readonly (Date | null)[], stepMs = STEP_MS): Date {
  const start = now.getTime();
  const end = start + horizonMs;
  const answer = (ms: number) => wbCanonicalJson(at(new Date(ms)));

  const moments = new Set([end]);
  for (let ms = start + stepMs; ms < end; ms += stepMs) moments.add(ms);
  for (const bound of extra) {
    if (bound === null) continue;
    const ms = bound.getTime();
    if (Number.isNaN(ms)) throw new RangeError("probeDue: a boundary is not a date");
    // «From this moment» and «after this moment» both, and the one before it: what differs at `ms` began at `ms`.
    for (const near of [ms - 1, ms, ms + 1]) moments.add(near);
  }

  const current = answer(start);
  let same = start;
  for (const moment of [...moments].filter((ms) => ms > start && ms <= end).sort((left, right) => left - right)) {
    if (answer(moment) === current) {
      same = moment;
      continue;
    }
    let other = moment;
    while (other - same > PRECISION_MS) {
      const middle = Math.floor((same + other) / 2);
      if (answer(middle) === current) same = middle;
      else other = middle;
    }
    return new Date(other);
  }
  return new Date(end);
}
