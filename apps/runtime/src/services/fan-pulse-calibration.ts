import type { FanPulseCalibration } from "@agency_hub_core/contracts";
import type { PeerWeekBounds, PulseAccount, PulseTalk } from "@agency_hub_core/db";
import { millsFromDollars, millsToNumber, SPENDER_TIERS, sumMills } from "@agency_hub_core/shared";
import { breaksRhythm, cadence, cadenceLimits, DAY, dayIndex, episodes, HOUR } from "./fan-pulse-metrics.ts";

type Window = FanPulseCalibration["windows"][number];
type Week = FanPulseCalibration["weeks"][number];
const bands: Window["group"][] = ["all", "early", "late", "paid", "tip", "unpaid", "active", "sparse"];
type Observation = { member: number; hit: boolean; at: number; groups: Window["group"][] };
const week = (): Week => ({
  observations: 0, silent: 0, fans: 0, pulse: [0, 0], fixed3: [0, 0], fixed7: [0, 0], personal: [0, 0], early: [0, 0],
});

function record(w: Week, test: "pulse" | "fixed3" | "fixed7" | "personal" | "early", match: boolean, silent: boolean) {
  if (!match) return;
  w[test][0]!++;
  if (silent) w[test][1]!++;
}

function count(rows: Pick<Observation, "hit" | "member">[]) {
  return { attempts: rows.length, replies: rows.filter((s) => s.hit).length, members: new Set(rows.map((s) => s.member)).size };
}

type Pause = {
  turns: boolean; member: number; t: number; age: number; fan: number; team: number; paid: number;
};
function summarizePauses(pauses: Pause[], sunday: number) {
  return [true, false].flatMap((turns) => {
    const matched = pauses.filter((row) => row.turns === turns);
    // Keep the first eligible Sunday per member before varying the payment threshold.
    const distinct = new Map<number, Pause>();
    for (const row of matched) if (!distinct.has(row.member)) distinct.set(row.member, row);
    return [0, 3, 7, 10, 14, 21, 30].map((days) => {
      const members = [...distinct.values()].filter((row) => row.age >= days);
      const fanFirst = (r: Pause) => Math.min(r.fan, r.paid) < r.team;
      const earlier = members.filter((r) => r.t < sunday - 14 * DAY);
      const later = members.filter((r) => r.t >= sunday - 14 * DAY);
      return {
        days, turns, periods: matched.length, members: members.length, fanFirst: members.filter(fanFirst).length,
        teamFirst: members.filter((r) => r.team < Math.min(r.fan, r.paid)).length,
        quiet: members.filter((r) => !Number.isFinite(Math.min(r.fan, r.paid, r.team))).length,
        tied: members.filter((r) => Number.isFinite(r.team) && r.team === Math.min(r.fan, r.paid)).length,
        paid: members.filter((r) => Number.isFinite(r.paid)).length, replied: members.filter((r) => Number.isFinite(r.fan)).length,
        earlier: earlier.length, earlierFirst: earlier.filter(fanFirst).length,
        later: later.length, laterFirst: later.filter(fanFirst).length,
      };
    });
  });
}

/** The latest Sunday 10:00 MSK not after `now`. */
export function pulseSunday(now: number): number {
  const day = Math.floor((now - 7 * HOUR) / DAY);
  return (day - (day + 4) % 7) * DAY + 7 * HOUR;
}

/** The weeks `PulseAccount.peerMask` answers for: the one before each of the five Sundays the pauses are measured from. */
export function peerWeekBounds(now: number): PeerWeekBounds {
  const sunday = pulseSunday(now);
  const back = (weeks: number) => sunday - weeks * 7 * DAY;
  return [back(6), back(5), back(4), back(3), back(2), back(1)];
}

/** Replay complete future windows against the evidence available at each cutoff. The audience
 * is today's identifiable archive, so this is a descriptive check, never a causal estimate. */
export function calibratePulse(accounts: PulseAccount[], talks: Map<string, PulseTalk>, now: number): FanPulseCalibration {
  const from = now - 60 * DAY, cut = now - 23 * DAY, until = now - 2 * DAY;
  const samples: Observation[] = [];
  const returns: Record<keyof NonNullable<FanPulseCalibration["restarts"]>, Pick<Observation, "hit" | "member">[]> = {
    sparse: [], occasional: [], frequent: [],
  };
  const pauses: Pause[] = [];
  const sunday = pulseSunday(now);
  const minSpend = millsToNumber(millsFromDollars(25));
  const weeks = [week(), week()];
  const people = [new Set<number>(), new Set<number>()];
  let excluded = 0;
  for (const a of accounts) {
    const talk = a.conversation ? talks.get(a.conversation) : null;
    if (!talk || a.legacy || a.incomplete || a.unavailable || a.history !== "complete" || a.reversal) continue;
    const history = talk.events;
    const earliest = Math.max(talk.partial ? (history[0]?.[0] ?? now) : 0, ...(a.missingTimes ?? []).map((at) => at ?? now));
    const inputs = history.filter((e) => e[1] === "in" && !e[5]).map((e) => e[0]);
    const payments = a.payments ?? [];
    const grossAt = (t: number) => millsToNumber(sumMills([a.priorGross ?? "0", ...payments.filter((p) => p[0] < t).map((p) => p[2])]));
    // No incomplete prefix, current balance or future spend is used to qualify the trial.
    for (const e of episodes(history, now)) {
      if (e.sent < from || e.sent > until || e.gap >= 21 * DAY || e.gap < 2 * DAY) continue;
      const spend = grossAt(e.sent);
      // Unlike the whale study below, this is the outcome after OUR last turn, for all spenders.
      // Cut at the send itself. The reply, later purchases and today's activity cannot select its band.
      if (spend > 0 && !e.mixed && earliest <= e.sent - 28 * DAY &&
        history.findLast(([at, kind]) => at < e.sent && (kind === "out" || kind === "in"))?.[1] === "out"
        && !history.some(([at, kind]) => kind === "fundraiser" && at >= e.sent - 7 * DAY && at < e.sent)) {
        const active = new Set(inputs.filter((at) => at < e.sent && dayIndex(at) >= dayIndex(e.sent) - 27).map(dayIndex));
        returns[active.size >= 5 ? "frequent" : active.size >= 2 ? "occasional" : "sparse"].push({ member: a.member, hit: e.reply !== null });
      }
      if (spend < SPENDER_TIERS[0].fromMills) continue;
      if (e.mixed || earliest > e.sent - 28 * DAY) {
        excluded++;
        continue;
      }
      const recent = new Set(inputs.filter((t) => t > e.sent - 28 * DAY && t < e.sent).map(dayIndex));
      const money = payments.filter((p) => p[0] > e.sent - 7 * DAY && p[0] < e.sent);
      const groups: Window["group"][] = ["all", e.gap < 7 * DAY ? "early" : "late", money.length ? "paid" : "unpaid",
        recent.size >= 4 ? "active" : "sparse"];
      if (money.some((p) => p[1] === "tip")) groups.push("tip");
      samples.push({ member: a.member, hit: e.reply !== null, at: e.sent, groups });
    }
    // Five closed Sunday-to-Sunday periods at 10:00 MSK. Only the measured page can
    // supply an outcome. Activity on a second accessible page can only exclude a case.
    for (let i = 5; i > 0; i--) {
      const t = sunday - i * 7 * DAY;
      const before = inputs.filter((at) => at < t);
      const fan = before.at(-1);
      if (!fan || fan <= t - 21 * DAY || earliest > fan - 90 * DAY || grossAt(t) < minSpend
        || ((a.peerMask ?? 0) & (1 << (i - 1))) !== 0) continue;
      const sent = history.filter((e) => e[1] === "out" && e[0] > fan && e[0] < t);
      const last = sent.at(-1);
      if (!last || last[0] > t - 2 * DAY || sent[0]![0] - fan >= 2 * DAY
        || history.some((e) => e[0] >= fan && e[0] < t + 7 * DAY
          && (e[5] || e[1] === "fundraiser" || e[1] === "tip" && e[0] < t))) continue;
      const rhythm = cadence(before);
      const { contactDays } = cadenceLimits(rhythm, dayIndex(t), last[3]);
      if (!rhythm.median || t - fan < contactDays * DAY) continue;
      const paid = payments.findLast((p) => p[0] < t);
      const result = {
        member: a.member, t, age: paid ? (t - paid[0]) / DAY : Infinity,
        fan: inputs.find((at) => at >= t && at < t + 7 * DAY) ?? Infinity,
        team: history.find((e) => e[0] >= t && e[0] < t + 7 * DAY && e[1] === "out")?.[0] ?? Infinity,
        paid: payments.find((p) => p[0] >= t && p[0] < t + 7 * DAY && ["tip", "post_purchase", "message_purchase"].includes(p[1]))?.[0] ?? Infinity,
      };
      if (!sent.some(([at], j) => j > 0 && at - sent[j - 1]![0] >= 6 * HOUR)) pauses.push({ ...result, turns: true });
      if (sent.length <= 2) pauses.push({ ...result, turns: false });
    }
    for (let i = 0; i < 8; i++) {
      const t = now - (8 - i) * 7 * DAY;
      const before = inputs.filter((at) => at <= t);
      const last = before.at(-1);
      if (!last || earliest > last - 90 * DAY || t - last > 21 * DAY || grossAt(t) <= 0
        || history.some((e) => e[5] && e[0] >= last - 90 * DAY && e[0] <= t + 7 * DAY)) continue;
      const { median } = cadence(before);
      if (median === null) continue;
      const group = i < 4 ? 0 : 1;
      const w = weeks[group]!;
      people[group]!.add(a.member);
      const silent = !inputs.some((at) => at > t && at <= t + 7 * DAY);
      const age = (t - last) / DAY;
      const pulse = breaksRhythm(age, median);
      w.observations++;
      if (silent) w.silent++;
      record(w, "pulse", pulse, silent);
      record(w, "fixed3", age >= 3, silent);
      record(w, "fixed7", age >= 7, silent);
      record(w, "personal", age >= Math.max(2, Math.ceil(1.5 * median)), silent);
      record(w, "early", pulse && age < 7, silent);
    }
  }
  weeks.forEach((w, index) => { w.fans = people[index]!.size; });
  const windows = bands.map((group) => {
    const all = samples.filter((s) => s.groups.includes(group));
    return { group, total: count(all), before: count(all.filter((s) => s.at < cut)), after: count(all.filter((s) => s.at >= cut)) };
  });
  return { from: new Date(from).toISOString(), cut: new Date(cut).toISOString(), until: new Date(until).toISOString(), excluded, windows, weeks,
    restarts: { sparse: count(returns.sparse), occasional: count(returns.occasional), frequent: count(returns.frequent) },
    sunday: new Date(sunday).toISOString(), paymentTests: summarizePauses(pauses, sunday) };
}
