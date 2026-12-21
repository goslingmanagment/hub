import { describe, expect, it } from "vitest";
import type { PulseAccount, PulseEvent, PulsePayment, PulseTalk } from "@agency_hub_core/db";
import { millsFromDollars } from "@agency_hub_core/shared";
import { calibratePulse } from "../apps/runtime/src/services/fan-pulse-calibration.ts";
import { cadence, DAY, HOUR } from "../apps/runtime/src/services/fan-pulse-metrics.ts";
import { pulseRow } from "../apps/runtime/src/services/fan-pulse-rules.ts";
import { collections, markKey, type Mark } from "../apps/workboard/src/screens/fans/pulse/model.ts";
import { filtered, initial, matches } from "../apps/workboard/src/screens/fans/pulse/filters.ts";

const now = Date.parse("2026-04-04T13:00:00Z");
const at = (days: number) => now - days * DAY;
const iso = (time: number) => new Date(time).toISOString();
const gross = (dollars: number) => String(millsFromDollars(dollars));
const account: PulseAccount = {
  platform: "fansly", accountProbeResolved: true, accountProbeAt: new Date(now), accountMissSince: null,
  publicFound: null, publicCheckedAt: null, accountContactability: null, member: 1, ref: "2",
  name: "Test", handle: "test", rank: 1, total: 1, legacy: false, service: false, award: false,
  gross: gross(600), subscribed: true, seen: null, conversation: "33", visible: true, history: "complete",
  head: null, unavailable: false, incomplete: false, queue: null, lastTask: null, held: false,
  dispatched: false, reversal: false, custom: false, elsewhere: false, lastPaid: null, lastTip: null,
};
const line = (time: number, kind: PulseEvent[1], text: string, mine = false): PulseEvent =>
  [time, kind, kind === "out" ? "Agent" : null, text.includes("?"), false, false, !text, text.includes("https:"), false, mine, text];
const fan = (days: number, words = "A thought") => line(at(days), "in", words);
const team = (days: number, words = "I remember", mine = false) => line(at(days), "out", words, mine);
const talk = (events: PulseEvent[]): PulseTalk => ({
  conversation: "33", events, incoming: [], last: new Date(events.at(-1)![0]), partial: false,
});
const row = (events: PulseEvent[], extra: Partial<PulseAccount> = {}) => pulseRow({ ...account, ...extra }, talk(events), now);
const regular = [13, 12, 11, 10, 9, 8, 7].map((n) => fan(n));
const reviewed = {
  at: at(4) / 1000, incoming: at(7) / 1000, outgoing: at(6) / 1000, disposition: "back", caution: null, guarded: false,
  scope: "normal", kind: "topic", intent: "conversation", ack: null,
  checkpoint: { at: at(4) / 1000, prior: "skip", outcome: "care" },
};

describe("Pulse conversation decisions", () => {
  it.each(["Спокойной ночи, я спать", "thanks 😊", "Nope 😂", "hmm well ok", "I told you 😅", "🤗"])(
    "distinguishes a closing or reaction from a request (%s)", (closing) => {
      expect(row([team(0.5), fan(0.2, closing)])).toMatchObject({ lane: "wait", shift: false });
    },
  );

  it("does not lose an earlier question in the same turn and catches a prompt without punctuation", () => {
    expect(row([team(1), fan(0.8, "When is your next stream?"), fan(0.7, "Thanks!")])).toMatchObject({ lane: "answer", shift: true });
    expect(row([...regular, team(6, "Tell me about your plans")])).toMatchObject({ reason: "question", lane: "check" });
    expect(row([...regular, team(6, "Ready?"), team(5.99, "Was it fun?")])).toMatchObject({ reason: "repeat", attempts: 1 });
  });

  it("keeps punctuation, consent and commercial context ahead of ordinary reactivation", () => {
    expect(row([fan(3, "Не пиши, пожалуйста"), team(2), fan(1, "hey?")]).reason).toBe("boundary");
    expect(row([team(1), fan(0.5, "May I use your videos for AI training?")]).reason).toBe("approval");
    expect(row([team(1, "I cannot do that"), fan(0.8, "Please make an exception")]).reason).toBe("consent");
    expect(row([fan(2, "I was disappointed"), team(1)]).reason).toBe("complaint");
    expect(row([fan(9, "I need some time to think"), team(8)]).reason).toBe("space");
    expect(row([fan(9, "I'm over my budget"), team(8)]).reason).toBe("budget");
    expect(row([...regular, team(6, "You should watch it first")]).reason).toBe("ourOffer");
    expect(row([team(1), fan(0.7, "No problem, what about you?")]).reason).toBe("waiting");
  });

  it("distinguishes a quoted question and a fan's own plans from an actual stop request", () => {
    const active = [team(1), fan(0.1, "How are you?")];
    expect(row([fan(30, "Did you say 'leave me alone until Sunday'?"), ...active]).lane).toBe("answer");
    expect(row([fan(30, "I’ll stop sending them"), ...active]).lane).toBe("answer");
    expect(row([fan(30, "I’ll stop sending them. Please stop texting me."), ...active]).reason).toBe("boundary");
    expect(row([fan(30, "I said ‘leave me alone’"), ...regular, ...active]).reason).toBe("boundary");
  });

  it("keeps a queue receipt, an actual send, a post and an unresolved return separate", () => {
    const lastTask = new Date(at(1));
    const confirmation = { at: at(1), by: "Agent", post: false };
    const events = [...regular, team(1)];
    expect(row(events, { lastTask })).toMatchObject({ dispatch: "record", lane: "hold", dispatchedAt: null });
    expect(row(events, { lastTask, confirmation })).toMatchObject({ dispatch: "sent", lane: "hold", dispatchedBy: "Agent" });
    const post = { lastTask, confirmation: { ...confirmation, post: true } };
    expect(row(events, post)).toMatchObject({ dispatch: "post", lane: "hold" });
    expect(row([...events, fan(0.3, "Did you see it?")], post)).toMatchObject({ lane: "check", shift: true });
    const uncertain = row(events, { ...post, dispatched: true });
    expect(uncertain).toMatchObject({ dispatch: "pending", dispatchedAt: null, dispatchedBy: null });
    expect(filtered(uncertain, { ...initial, state: "reconcile" }, new Map())).toBe(true);
    expect(filtered(uncertain, { ...initial, state: "confirmed" }, new Map())).toBe(false);
    expect(row(events, { queue: { by: "Agent", leased: true, mine: true, name: "Work" } })).toMatchObject({ lane: "hold", dispatch: "none" });
  });

  it("does not treat a receipt, unrelated reply or subscription as a tip acknowledgement", () => {
    const tip: PulsePayment = [at(5), "tip", gross(15), false];
    const payment = { lastPaid: new Date(at(5)), lastTip: new Date(at(5)), payments: [tip] };
    expect(row([...regular, team(4.99)], payment)).toMatchObject({ acknowledged: false, reason: "tip" });
    const events = [...regular, team(4.99, "Thank you for the support")];
    expect(row(events, payment).acknowledged).toBe(true);
    expect(row(events, { ...payment, payments: [[at(5), "tip", gross(15), true]] })).toMatchObject({ reason: "support", supportAt: iso(at(5)) });
    const newer = row([...events, line(at(1), "tip", "")], payment);
    expect(newer).toMatchObject({ acknowledged: false, lastPaid: iso(at(5)), lastTip: iso(at(1)), metrics: { lastTipMills: null } });
    const tail = Array.from({ length: 25 }, (_, n) => team(3 - n / 100));
    expect(row([...events, ...tail], payment)).toMatchObject({ acknowledged: true, acknowledgedAt: iso(at(4.99)) });
    const conversation = [...regular, fan(4.99), team(4.9, "thanks for telling me")];
    expect(row(conversation, payment)).toMatchObject({ acknowledged: false, tipReplyAt: iso(at(4.9)) });
  });

  it("keeps the first return order when recent messages change and an unrelated past hole exists", () => {
    const events = [...regular, team(6), line(at(3.9), "bulk", "?"), fan(3), team(2), fan(1)];
    const initialData = { assessment: reviewed, missingTimes: [at(103)] };
    const review = row(events, initialData).review!;
    expect(review).toMatchObject({ expired: true, changed: true, checkpoint: { first: "fan", fan: iso(at(3)), team: iso(at(2)) } });
    expect(row(events, { assessment: reviewed, missingTimes: [at(2.5)] }).review?.checkpoint?.first).toBe("ambiguous");
    expect(row(events, { assessment: reviewed, missingTimes: [null] }).reason).toBe("history");
    expect(row([...regular, team(6), fan(2), team(2)], initialData).review?.checkpoint?.first).toBe("ambiguous");
    expect(row([...regular, team(6)], initialData).review?.checkpoint?.first).toBe("quiet");
  });

  it("expires a topic after a day and never reuses it with different evidence", () => {
    const events = [...regular, team(6)];
    const fresh = { ...reviewed, at: at(0.25) / 1000 };
    expect(row(events, { assessment: fresh }).verifiedTopic).toBe(true);
    expect(row(events, { assessment: reviewed }).verifiedTopic).toBe(false);
    expect(row([...events, fan(0.1)], { assessment: fresh }).verifiedTopic).toBe(false);
    expect(row(events, { assessment: fresh, custom: true }).verifiedTopic).toBe(false);
  });

  it("drops marks on changed personal evidence, not on a mass send", () => {
    const events = [...regular, team(6, "hello", true)];
    const base = row(events);
    expect(base.lastByMe).toBe(iso(at(6)));
    expect(row([...events, line(at(2), "bulk", "A broadcast")]).version).toBe(base.version);
    expect(row([...regular, team(6, "edited", true)]).version).not.toBe(base.version);
    expect(row([...events, fan(1)]).version).not.toBe(base.version);
  });
});

describe("Pulse baselines and coverage", () => {
  it("anchors distinct local days and resists a short payment burst after irregular gaps", () => {
    const midnight = Date.parse("2026-04-03T21:00:00Z");
    expect(cadence([midnight - 1, midnight, midnight + 1, midnight + DAY, midnight + DAY * 2]).gaps).toEqual([1, 1, 1]);
    const payments: PulsePayment[] = [73, 48, 46, 23, 18].map((n) => [at(n), "message_purchase", gross(10), false]);
    payments.push([at(2), "subscription", gross(1), false]);
    const result = row([fan(1), team(0.8)], { payments });
    expect(result.payMedian).toBe(14);
    expect(result.metrics).toMatchObject({ payDays: 4, payThreshold: 28, payDrop: false, lastPurchase: iso(at(18)) });
    const steady: PulsePayment[] = [21, 20, 19, 18].map((n) => [at(n), "tip", gross(10), false]);
    expect(row([fan(1)], { payments: steady }).metrics.payDrop).toBe(true);
    expect(row([fan(1)], { payments: steady, reversal: true }).metrics.payDrop).toBe(false);
  });

  it("uses a single slowest answer per completed Moscow day and a four-hour window across midnight", () => {
    const events = Array.from({ length: 10 }, (_, i) => {
      const t = at(22 - i * 2) + (i % 2 ? 9 : 7) * HOUR;
      return [line(t, "in", "hey"), line(t + HOUR, "out", "hi"), line(t + 2 * HOUR, "in", "ok"), line(t + 2.5 * HOUR, "out", "Bye")];
    }).flat();
    const m = row(events).metrics;
    expect(m.startDays).toBe(10);
    expect(m.hourHits).toBe(m.startDays);
    expect(m.hour).not.toBeNull();
    expect(m.usualReplyMinutes).toBe(60);
  });

  it("does not use future spend to enter a whale sample and keeps the two historical periods disjoint", () => {
    const archive = talk([fan(20), team(14), fan(13)]);
    const replay = (days: number) => calibratePulse([{ ...account, payments: [[at(days), "tip", gross(600), false]] }], new Map([["33", archive]]), now);
    expect(replay(10).windows[0]!.total.attempts).toBe(0);
    expect(replay(30).windows[0]).toMatchObject({ total: { attempts: 1, replies: 1 }, before: { attempts: 0 }, after: { attempts: 1 } });
    for (const test of replay(30).paymentTests) {
      expect(test.members).toBe(test.fanFirst + test.teamFirst + test.tied + test.quiet);
      expect(test.members).toBe(test.earlier + test.later);
    }
  });

  it("keeps all eligible rows filterable, including a whale outside the first thirty", () => {
    const rows = Array.from({ length: 43 }, (_, i) => row([...regular, team(6)], { member: i + 1, gross: gross(i === 42 ? 600 : 250) }));
    const marks = new Map<string, Mark>([[markKey(rows[0]!), "seen"], [markKey(rows[1]!), "later"]]);
    const all = collections(rows, marks, iso(now));
    expect(all.shift.rows.length).toBe(41);
    expect(all.seen.rows.length).toBe(1);
    expect(all.later.rows.length).toBe(1);
    expect(all.whaleRisk.rows.map((r) => r.member)).toEqual([43]);
    expect(all.shift.rows.filter((r) => filtered(r, { ...initial, tier: "Whale" }, marks))).toHaveLength(1);
    expect(matches(rows[0]!, "https://fansly.com/messages/33", false)).toBe(true);
    expect(matches(rows[0]!, "https://fansly.com/messages/33", true)).toBe(false);
  });
});
