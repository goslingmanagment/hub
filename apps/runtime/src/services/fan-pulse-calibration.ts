import type { FanPulseCalibration } from "@agency_hub_core/contracts";
import type { PeerWeekBounds, PulseAccount, PulseChat, PulseTalk } from "@agency_hub_core/db";
import { millsFromDollars, millsToNumber, SPENDER_TIERS, sumMills } from "@agency_hub_core/shared";
import { breaksRhythm, cadence, cadenceLimits, DAY, dayIndex, episodes, HOUR } from "./fan-pulse-metrics.ts";

type Trial = FanPulseCalibration["windows"][number]["total"];
type Week = FanPulseCalibration["weeks"][number];
const BANDS: FanPulseCalibration["windows"][number]["group"][] = ["all", "early", "late", "paid", "tip", "unpaid", "active", "sparse"];
const PACES = ["sparse", "occasional", "frequent"] as const satisfies (keyof NonNullable<FanPulseCalibration["restarts"]>)[];
const TESTS = ["pulse", "fixed3", "fixed7", "personal", "early"] as const satisfies (keyof Week)[];

/** A quiet spell of a paying fan at one of the five Sundays, and who came first after it. Moments are unix ms, null — never. */
export interface PulsePause {
  turns: boolean;
  /** Weeks before the last Sunday, 1 to 5: a week with activity on another page does not count (`peerMask`). */
  week: number;
  /** Days since the last payment. */
  age: number | null;
  fan: number | null; team: number | null; paid: number | null;
}

/**
 * What one fan adds to the page's calibration: the page's is the sum of its fans', so a changed chat is read again alone.
 * The trials are bits of a number, a page of them is added up with every message.
 */
export interface PulseShare {
  excluded: number;
  /** Clean restarts: 1 — answered, the rest — the place in PACES. */
  restarts: number[];
  /** Restarts of large spenders: 1 — answered, 2 — after the cut, the rest — the BANDS they are in. */
  samples: number[];
  /** Weekly looks: 1 — the later four weeks, 2 — silent after it, the rest — the TESTS that said so. */
  weeks: number[];
  pauses: PulsePause[];
}

const bit = (yes: boolean, place: number) => (yes ? 1 << place : 0);

/** So many trials, those answered, and the fans they are of. */
function trialOf(fans: readonly (readonly number[])[], counts: (trial: number) => boolean): Trial {
  const own = fans.map((trials) => trials.filter(counts)).filter((trials) => trials.length > 0);
  return { attempts: own.flat().length, replies: own.flat().filter((trial) => trial & 1).length, members: own.length };
}

/** The payment tests of the pauses, a list a fan. */
export function pulsePaymentTests(fans: readonly (readonly PulsePause[])[]): FanPulseCalibration["paymentTests"] {
  const at = (moment: number | null) => moment ?? Infinity;
  return [true, false].flatMap((turns) => {
    const matched = fans.map((pauses) => pauses.filter((pause) => pause.turns === turns)).filter((pauses) => pauses.length > 0);
    // Keep the first eligible Sunday per member before varying the payment threshold.
    const distinct = matched.map((pauses) => pauses[0]!);
    return [0, 3, 7, 10, 14, 21, 30].map((days) => {
      const members = distinct.filter((row) => at(row.age) >= days);
      const fanFirst = (r: PulsePause) => Math.min(at(r.fan), at(r.paid)) < at(r.team);
      const earlier = members.filter((r) => r.week > 2);
      const later = members.filter((r) => r.week <= 2);
      return {
        days, turns, periods: matched.flat().length, members: members.length, fanFirst: members.filter(fanFirst).length,
        teamFirst: members.filter((r) => at(r.team) < Math.min(at(r.fan), at(r.paid))).length,
        quiet: members.filter((r) => r.fan === null && r.paid === null && r.team === null).length,
        tied: members.filter((r) => r.team !== null && r.team === Math.min(at(r.fan), at(r.paid))).length,
        paid: members.filter((r) => r.paid !== null).length, replied: members.filter((r) => r.fan !== null).length,
        earlier: earlier.length, earlierFirst: earlier.filter(fanFirst).length,
        later: later.length, laterFirst: later.filter(fanFirst).length,
      };
    });
  });
}

/** The pauses of a fan that count when they were active on other pages in these weeks. */
export const pulsePausesBeside = (pauses: readonly PulsePause[], peerMask: number): PulsePause[] =>
  pauses.filter(({ week }) => (peerMask & (1 << (week - 1))) === 0);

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

/** The page's calibration out of its fans' shares, but for the payment tests: those are cut to the reader's other pages. */
export function sumPulseShares(shares: readonly PulseShare[], now: number): Omit<FanPulseCalibration, "paymentTests"> {
  const { from, cut, until } = windowsOf(now);
  const samples = shares.map((share) => share.samples);
  const restarts = shares.map((share) => share.restarts);
  const looks = shares.map((share) => share.weeks);
  return {
    from: new Date(from).toISOString(), cut: new Date(cut).toISOString(), until: new Date(until).toISOString(), sunday: new Date(pulseSunday(now)).toISOString(),
    excluded: shares.reduce((sum, share) => sum + share.excluded, 0),
    windows: BANDS.map((group, i) => {
      const inBand = (trial: number) => (trial & (4 << i)) !== 0;
      return {
        group, total: trialOf(samples, inBand),
        before: trialOf(samples, (trial) => inBand(trial) && !(trial & 2)), after: trialOf(samples, (trial) => inBand(trial) && !!(trial & 2)),
      };
    }),
    weeks: [0, 1].map((half): Week => {
      const own = looks.map((weeks) => weeks.filter((look) => (look & 1) === half));
      const all = own.flat();
      const test = (i: number) => {
        const said = all.filter((look) => look & (4 << i));
        return [said.length, said.filter((look) => look & 2).length];
      };
      return {
        observations: all.length, silent: all.filter((look) => look & 2).length, fans: own.filter((weeks) => weeks.length > 0).length,
        ...Object.fromEntries(TESTS.map((name, i) => [name, test(i)])) as Pick<Week, (typeof TESTS)[number]>,
      };
    }),
    restarts: Object.fromEntries(PACES.map((pace, i) => [pace, trialOf(restarts, (trial) => trial >> 1 === i)])) as Record<(typeof PACES)[number], Trial>,
  };
}

const windowsOf = (now: number) => ({ from: now - 60 * DAY, cut: now - 23 * DAY, until: now - 2 * DAY });
const MIN_SPEND = millsToNumber(millsFromDollars(25));

/** Replay complete future windows against the evidence available at each cutoff. The audience
 * is today's identifiable archive, so this is a descriptive check, never a causal estimate. */
export function calibratePulse(accounts: readonly PulseAccount[], talks: ReadonlyMap<string, PulseTalk>, now: number): FanPulseCalibration {
  const shares = accounts.flatMap((a) => {
    const share = pulseShare(a, a.conversation ? talks.get(a.conversation) : undefined, now);
    return share === null ? [] : [{ share, peerMask: a.peerMask ?? 0 }];
  });
  return {
    ...sumPulseShares(shares.map((one) => one.share), now),
    paymentTests: pulsePaymentTests(shares.map(({ share, peerMask }) => pulsePausesBeside(share.pauses, peerMask))),
  };
}

/** A fan's own part of it; null — nothing of them counts. */
export function pulseShare(a: PulseAccount, talk: PulseTalk | PulseChat | undefined, now: number): PulseShare | null {
  if (!talk || a.legacy || a.incomplete || a.unavailable || a.history !== "complete" || a.reversal) return null;
  const { from, cut, until } = windowsOf(now);
  const sunday = pulseSunday(now);
  const share: PulseShare = { excluded: 0, restarts: [], samples: [], weeks: [], pauses: [] };
  const history = talk.events;
  const earliest = Math.max(talk.partial ? (history[0]?.[0] ?? now) : 0, ...(a.missingTimes ?? []).map((at) => at ?? now));
  const inputs = history.filter((e) => e[1] === "in" && !e[5]).map((e) => e[0]);
  const payments = a.payments ?? [];
  const grossAt = (t: number) => millsToNumber(sumMills([a.priorGross ?? "0", ...payments.filter((p) => p[0] < t).map((p) => p[2])]));
  // No incomplete prefix, current balance or future spend is used to qualify the trial.
  for (const e of episodes(history, now)) {
    if (e.sent < from || e.sent > until || e.gap >= 21 * DAY || e.gap < 2 * DAY) continue;
    const spend = grossAt(e.sent);
    const hit = bit(e.reply !== null, 0);
    // Unlike the whale study below, this is the outcome after OUR last turn, for all spenders.
    // Cut at the send itself. The reply, later purchases and today's activity cannot select its band.
    if (spend > 0 && !e.mixed && earliest <= e.sent - 28 * DAY &&
      history.findLast(([at, kind]) => at < e.sent && (kind === "out" || kind === "in"))?.[1] === "out"
      && !history.some(([at, kind]) => kind === "fundraiser" && at >= e.sent - 7 * DAY && at < e.sent)) {
      const active = new Set(inputs.filter((at) => at < e.sent && dayIndex(at) >= dayIndex(e.sent) - 27).map(dayIndex));
      share.restarts.push(hit | PACES.indexOf(active.size >= 5 ? "frequent" : active.size >= 2 ? "occasional" : "sparse") << 1);
    }
    if (spend < SPENDER_TIERS[0].fromMills) continue;
    if (e.mixed || earliest > e.sent - 28 * DAY) {
      share.excluded++;
      continue;
    }
    const recent = new Set(inputs.filter((t) => t > e.sent - 28 * DAY && t < e.sent).map(dayIndex));
    const money = payments.filter((p) => p[0] > e.sent - 7 * DAY && p[0] < e.sent);
    const groups = new Set<(typeof BANDS)[number]>(["all", e.gap < 7 * DAY ? "early" : "late", money.length ? "paid" : "unpaid",
      recent.size >= 4 ? "active" : "sparse"]);
    if (money.some((p) => p[1] === "tip")) groups.add("tip");
    share.samples.push(BANDS.reduce((sum, group, i) => sum | bit(groups.has(group), i + 2), hit | bit(e.sent >= cut, 1)));
  }
  // Five closed Sunday-to-Sunday periods at 10:00 MSK. Only the measured page can
  // supply an outcome. Activity on a second accessible page can only exclude a case.
  for (let week = 5; week > 0; week--) {
    const t = sunday - week * 7 * DAY;
    const before = inputs.filter((at) => at < t);
    const fan = before.at(-1);
    if (!fan || fan <= t - 21 * DAY || earliest > fan - 90 * DAY || grossAt(t) < MIN_SPEND) continue;
    const sent = history.filter((e) => e[1] === "out" && e[0] > fan && e[0] < t);
    const last = sent.at(-1);
    if (!last || last[0] > t - 2 * DAY || sent[0]![0] - fan >= 2 * DAY
      || history.some((e) => e[0] >= fan && e[0] < t + 7 * DAY
        && (e[5] || e[1] === "fundraiser" || e[1] === "tip" && e[0] < t))) continue;
    const rhythm = cadence(before);
    const { contactDays } = cadenceLimits(rhythm, dayIndex(t), last[3]);
    if (!rhythm.median || t - fan < contactDays * DAY) continue;
    const paid = payments.findLast((p) => p[0] < t);
    const pause = {
      week, age: paid ? (t - paid[0]) / DAY : null,
      fan: inputs.find((at) => at >= t && at < t + 7 * DAY) ?? null,
      team: history.find((e) => e[0] >= t && e[0] < t + 7 * DAY && e[1] === "out")?.[0] ?? null,
      paid: payments.find((p) => p[0] >= t && p[0] < t + 7 * DAY && ["tip", "post_purchase", "message_purchase"].includes(p[1]))?.[0] ?? null,
    };
    if (!sent.some(([at], j) => j > 0 && at - sent[j - 1]![0] >= 6 * HOUR)) share.pauses.push({ ...pause, turns: true });
    if (sent.length <= 2) share.pauses.push({ ...pause, turns: false });
  }
  for (let i = 0; i < 8; i++) {
    const t = now - (8 - i) * 7 * DAY;
    const before = inputs.filter((at) => at <= t);
    const last = before.at(-1);
    if (!last || earliest > last - 90 * DAY || t - last > 21 * DAY || grossAt(t) <= 0
      || history.some((e) => e[5] && e[0] >= last - 90 * DAY && e[0] <= t + 7 * DAY)) continue;
    const { median } = cadence(before);
    if (median === null) continue;
    const age = (t - last) / DAY;
    const pulse = breaksRhythm(age, median);
    const said: Record<(typeof TESTS)[number], boolean> = {
      pulse, fixed3: age >= 3, fixed7: age >= 7, personal: age >= Math.max(2, Math.ceil(1.5 * median)), early: pulse && age < 7,
    };
    const silent = !inputs.some((at) => at > t && at <= t + 7 * DAY);
    share.weeks.push(TESTS.reduce((sum, name, place) => sum | bit(said[name], place + 2), bit(i >= 4, 0) | bit(silent, 1)));
  }
  return share.excluded + share.restarts.length + share.samples.length + share.weeks.length + share.pauses.length === 0 ? null : share;
}
