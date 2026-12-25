import type { FanPulseRow } from "@agency_hub_core/contracts";
import { PULSE_TALK_DAYS, type PulseEvent } from "@agency_hub_core/db";
import { DAY, dayIndex, HOUR } from "./fan-pulse-metrics.ts";

type Contact = NonNullable<FanPulseRow["contact"]>;
const MAX_RETRY_DAYS = 60;

/**
 * Freeze the segment at the start of the silence. A quiet week must not turn a regular
 * conversation into a rare one, or move an already promised date out of reach.
 * Calendar days describe activity. Waiting periods are full 24-hour intervals.
 */
export function contactClock(inputs: readonly number[], incoming: number, sent: readonly PulseEvent[],
  firstPaid: number, peerAt: number, earlier: number) {
  const days = new Set(inputs.filter((t) => dayIndex(t) >= dayIndex(incoming) - 13).map(dayIndex)).size;
  // A run of messages is one attempt, from the end of the run. A quick reply in
  // the conversation is not a restart. A new fan turn has already cleared `sent`.
  const times = sent.map(([at]) => at);
  // Keep the evidence available when the last send was made. Measuring these
  // windows from today can cut a running 60-day pause in half without a reply.
  const lastHere = times.at(-1) ?? earlier;
  if (earlier > incoming && earlier >= lastHere - PULSE_TALK_DAYS * DAY) times.unshift(earlier);
  if (peerAt > incoming && peerAt > lastHere - MAX_RETRY_DAYS * DAY) {
    times.push(peerAt);
    times.sort((a, b) => a - b);
  }
  let attempts = 0, last = incoming;
  for (const at of times) {
    if (at >= firstPaid && at - last >= 12 * HOUR) attempts++;
    last = at;
  }
  const since = Math.max(firstPaid, last);
  // A later send starts a new pause. A fan who never wrote back still ages out of
  // the first month. Pre-payment outreach does not consume any of the new retries.
  const group: Contact["group"] = firstPaid && since < firstPaid + 30 * DAY ? "new" : days >= 4 ? "active" : "rare";
  const retries = group === "rare" ? [30, MAX_RETRY_DAYS] : [7, 14, 30, MAX_RETRY_DAYS];
  const interval = attempts ? retries[Math.min(attempts, retries.length) - 1]!
    : group === "new" ? 7 : group === "active" ? 5 : 14;
  const due = since ? since + interval * DAY : 0;
  return { since, days, group, attempts, interval, due };
}

export type ContactClock = ReturnType<typeof contactClock>;

export function contactStatus(clock: ContactClock, now: number, lastFanActivity: number): Contact | undefined {
  const { since, days, group, attempts, interval, due } = clock;
  if (!due) return;
  const stage = now < due ? "waiting" : lastFanActivity && lastFanActivity <= now - 90 * DAY ? "backlog"
    : group !== "active" ? "due" : now < since + 7 * DAY ? "watch" : "priority";
  return { since: new Date(since).toISOString(), group, days, attempts, interval, stage };
}
