import type { FanPulseCalibration, FanPulseRow } from "@agency_hub_core/contracts";
import type { PulseAccount, PulseTalk } from "@agency_hub_core/db";
import { DAY, ms } from "./fan-pulse-metrics.ts";

const totals = () => ({ attempts: 0, fans: new Set<number>(), replies: 0, returned: new Set<number>(), pending: 0 });
type Totals = ReturnType<typeof totals>;
const figures = (s: Totals) => ({ ...s, fans: s.fans.size, returned: s.returned.size });

/** An observed reply is not necessarily caused by the send. Count the first message of the
 * series once, even if a colleague adds to it. An unsigned series belongs only to the team.
 * The 72-hour observation window is independent of the longer operational reminders. */
export function contactReport(accounts: readonly PulseAccount[], talks: ReadonlyMap<string, PulseTalk>,
  rows: readonly FanPulseRow[], now: number): NonNullable<FanPulseCalibration["reach"]> {
  const from = now - 30 * DAY;
  const live = new Map(rows.filter((r) => r.account === "seen").map((r) => [r.member, r]));
  const people = new Map<string | null, Totals>();
  const all = totals();
  let eligible = 0;
  for (const a of accounts) {
    const row = live.get(a.member);
    const talk = a.conversation ? talks.get(a.conversation) : null;
    const paid = ms(a.firstPaid);
    if (!row || row.signal === "missing" || row.reason === "history" || !talk || !paid || a.incomplete || a.history !== "complete") continue;
    if (talk.partial && (talk.events[0]?.[0] ?? now) > from - 3 * DAY
      || a.missingTimes?.some((at) => at === null || at >= from - 3 * DAY)
      || talk.events.some((e) => e[5] && e[0] >= from - 3 * DAY)) continue;
    eligible++;
    let last = Math.max(ms(a.olderIn), ms(a.olderOut?.at));
    let observation: { start: number; by: Totals } | undefined;
    for (const [at, kind, author, , priced, , empty, linked] of talk.events) {
      if (at > now) break;
      if (observation && at > observation.start + 3 * DAY) observation = undefined;
      if (kind === "bulk" || kind === "fundraiser") continue;
      if (kind === "in" && observation && at > observation.start) {
        for (const count of [all, observation.by]) {
          count.replies++;
          count.returned.add(a.member);
        }
        observation = undefined;
      }
      if (kind === "out" && at >= from && at - Math.max(last, paid) >= 3 * DAY && !priced && !empty && !linked) {
        const by = people.get(author) ?? totals();
        people.set(author, by);
        for (const count of [all, by]) {
          count.attempts++;
          count.fans.add(a.member);
        }
        observation = { start: at, by };
      }
      last = at;
    }
    if (observation && observation.start + 3 * DAY > now) {
      all.pending++;
      observation.by.pending++;
    }
  }
  const visible = [...live.values()];
  const count = (stage: NonNullable<FanPulseRow["contact"]>["stage"]) => visible.filter((r) => r.contact?.stage === stage).length;
  return {
    from: new Date(from).toISOString(), eligible, priority: count("priority"), backlog: count("backlog"), waiting: count("waiting"),
    archiveChecks: visible.filter((r) => r.reason === "history").length,
    total: figures(all), team: Array.from(people, ([name, summary]) => ({ name, ...figures(summary) }))
      .sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "", "ru")),
  };
}
