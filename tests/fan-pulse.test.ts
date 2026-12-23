import { describe, expect, it } from "vitest";
import type { PulseAccount, PulseEvent, PulsePayment, PulseTalk } from "@agency_hub_core/db";
import { millsFromDollars } from "@agency_hub_core/shared";
import { calibratePulse, peerWeekBounds, pulseSunday } from "../apps/runtime/src/services/fan-pulse-calibration.ts";
import { cadence, DAY, HOUR } from "../apps/runtime/src/services/fan-pulse-metrics.ts";
import { pulseRow } from "../apps/runtime/src/services/fan-pulse-rules.ts";
import { collections, markKey, readyToWrite, type Mark } from "../apps/workboard/src/screens/fans/pulse/model.ts";
import { confirmed, filtered, initial, matches, reconcile, segmentsFor } from "../apps/workboard/src/screens/fans/pulse/filters.ts";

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
const campaign = (days: number): PulseEvent =>
  [at(days), "fundraiser", "Staff", true, false, false, false, true, false, true, "Thank you for the support! https://fansly.com/post/9"];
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

describe("fundraiser links are separate from personal dialogue", () => {
  const task = { lastTask: new Date(at(1)), confirmation: { at: at(1), by: "Staff", post: true } };
  const previous = [...regular, team(6, "hello", true)];

  it("preserves personal clocks and the first speaker across a campaign and receipt expiry", () => {
    const before = row(previous);
    const after = row([...previous, campaign(1)], { ...task, assessment: reviewed });
    expect(after).toMatchObject({
      lane: "personal", shift: true, reason: before.reason, nextCheck: before.nextCheck, lastOut: before.lastOut,
      author: "Agent", lastByMe: before.lastByMe, attempts: 1, personalMessages: 1, personalQuestions: 0, lastQuestion: null, reviewAt: before.reviewAt,
      dispatch: "post", fundraiser: { at: iso(at(1)), by: "Staff", afterDialogue: true, similarTask: false },
      review: { checkpoint: { first: "quiet", team: null, fundraiser: iso(at(1)) } },
    });
    expect(after.version).not.toBe(before.version);
    const guarded = { ...reviewed, guarded: true, disposition: "hold" };
    expect(row([...previous, campaign(1)], { ...task, assessment: guarded }))
      .toMatchObject({ lane: "hold", verifiedTopic: false, review: { changed: true } });
    expect(row([...previous, campaign(1)], { ...task, assessment: { ...reviewed, intent: "reader" } }))
      .toMatchObject({ lane: "wait", reason: "reader" });
    expect(row([...previous, campaign(3)], { lastTask: new Date(at(3)) })).toMatchObject({
      lane: "personal", dispatch: "none", lastOut: before.lastOut,
    });
    const returned = row([...previous, campaign(1), fan(0.1, "Still here?")], { ...task, assessment: reviewed });
    expect(returned).toMatchObject({ lane: "answer", fundraiser: { afterDialogue: false },
      review: { checkpoint: { first: "fan", fundraiser: iso(at(1)) } } });
  });

  it("keeps live questions, pending tips and promises open without treating a promo as a thank-you", () => {
    const incoming = row([team(4), fan(1.2, "Can we talk?"), campaign(1)], task);
    expect(incoming).toMatchObject({ lane: "answer", lastByMe: null, metrics: { pendingSince: iso(at(1.2)) } });
    expect(row([...previous, campaign(1)], { ...task, lastTip: new Date(at(2)) }))
      .toMatchObject({ reason: "tip", acknowledged: false, tipReplyAt: null });
    expect(row([...regular, team(6, "I'll find out"), campaign(1)], task).reason).toBe("promise");
    expect(row([...previous, campaign(0.1)])).toMatchObject({ lane: "wait", reason: "fundraiser", nextCheck: iso(at(0.1) + 6 * HOUR) });
    expect(row([team(4), fan(0.2, "Can we talk?"), campaign(0.1)]).lane).toBe("answer");
  });

  it("keeps a substantively different caption for the same goal in review and preserves stronger locks", () => {
    const edited = { lastTask: task.lastTask, similarPostAt: new Date(at(1)) };
    const events = [...previous, campaign(1)];
    const possible = row(events, edited);
    expect(possible).toMatchObject({ dispatch: "record", dispatchedAt: null, fundraiser: { similarTask: true }, lane: "check", shift: true });
    expect(confirmed(possible)).toBe(false);
    expect(reconcile(possible)).toBe(true);
    const later = { lastTask: new Date(at(3)), similarPostAt: new Date(at(3)) };
    const stale = [...previous, campaign(3)];
    expect(row(stale, later)).toMatchObject({
      lane: "check", shift: true, dispatch: "none", dispatchedAt: null, fundraiser: { similarTask: true },
    });
    expect(row([...stale, fan(0.5, "Are you there?")], later))
      .toMatchObject({ lane: "answer", fundraiser: { similarTask: false } });
    for (const fields of [{ lastTask: task.lastTask }, { ...edited, similarPostAt: new Date(at(1.1)) }, { ...edited, dispatched: true },
      { ...task, held: true }, { ...task, queue: { by: "Agent", leased: true, mine: true, name: "One" } }]) {
      expect(row(events, fields).lane).toBe("hold");
    }
    expect(row(events, { ...task, incomplete: true }).reason).toBe("history");
    expect(row(events, { ...task, unavailable: true }).lane).toBe("archive");
    expect(row([fan(5, "I need some time"), campaign(1)], task).reason).toBe("space");
    expect(row([fan(5, "I need some space"), fan(4.99, "Thanks"), campaign(1)], task).reason).toBe("space");
    expect(row([fan(5, "Stop messaging me"), campaign(1)], task).reason).toBe("boundary");
    expect(row([...previous, team(3, "hello again"), campaign(1)], task).reason).toBe("repeat");
  });

  it("counts actual prompts and only discounts an acknowledgement after a renewal", () => {
    const compliment = team(6, "I love how much time you spend on your project");
    expect(row([...regular, compliment, campaign(1)], task).personalQuestions).toBe(0);
    expect(row([...regular, team(6, "How long have you had your dog"), campaign(1)], task).personalQuestions).toBe(1);
    expect(row([team(4), fan(1.2, "hey how much for this"), campaign(1)], task).reason).toBe("waiting");
    const sub = { ...task, payments: [[at(5.5), "subscription", gross(10), false] as PulsePayment] };
    expect(row([...regular, compliment, team(5, "Hello again"), campaign(1)], sub).reason).toBe("repeat");
    expect(row([...regular, compliment, team(5, "Thank you for your support"), campaign(1)], sub).reason).toBe("renewal");
  });

  it("finds the fan's own topic but keeps repeated attempts, sparse reactions and spending limits out of contact", () => {
    const story = [...regular, fan(6, "I am taking a trip"), team(5.9), fan(5.5, "Haha"), campaign(1)];
    expect(row(story, task)).toMatchObject({ lane: "personal", reason: "checkIn", topicAt: iso(at(6)), topic: "travel" });
    const topic = [...regular, fan(6, "I adopted a dog"), team(5.5, "how are you?")];
    expect(row([...topic, campaign(1)], task)).toMatchObject({ lane: "personal", reason: "followUp", topic: "pet" });
    expect(row([...topic, team(5.49, "Hello?"), campaign(1)], task).reason).toBe("repeat");
    expect(row([fan(10, "😄"), team(9, "https://klipy.com/gifs/test"), campaign(1)], task))
      .toMatchObject({ lane: "wait", reason: "reader" });
    expect(row([...regular, fan(6, "I adopted a dog"), fan(5.9, "I can't spend"), team(5.8), campaign(1)], task))
      .toMatchObject({ lane: "check", reason: "budgetTopic", caution: "budget" });
    expect(row([...topic, fan(2, "Next time we talk I'll tell you"), team(1.9), campaign(1)], task))
      .toMatchObject({ lane: "wait", reason: "fanPromise" });
  });

  it("excludes contaminated restarts and partitions the visible after-campaign queue", () => {
    expect(row([fan(8), campaign(4.5), team(4), fan(3)]).restarts).toBe(0);
    expect(row([fan(8), team(4), campaign(3.9), fan(3)]).restarts).toBe(0);
    expect(row([fan(11), campaign(8), team(4), fan(3)])).toMatchObject({ restarts: 1, answered: 1 });
    const after = [...previous, campaign(1)];
    const rows = [row(after, task), row([...after, fan(0.5)], task), row(after, { ...task, held: true }),
      row(after, { ...task, gross: gross(100) }), row(after, { ...task, unavailable: true }), row([...previous, campaign(0.05)])];
    const withCue = row([...regular, fan(6, "I'm on a short trip"), team(5.9), fan(5.5, "haha"), campaign(1)], task);
    const group = collections([...rows, withCue], new Map(), iso(now)).afterGoal.rows;
    expect(group).toHaveLength(4);
    expect(segmentsFor("afterGoal").map(([, select]) => group.filter(select).length)).toEqual([4, 1, 1, 1, 1]);
    expect(rows.filter((r) => filtered(r, { ...initial, state: "fundraiser" }, new Map()))).toHaveLength(5);
  });

  it("grounds the next angle in a fan's own earlier story and ignores the salutation and the closing reaction", () => {
    const story = [...regular, fan(6, "I have a few days in Lisbon this month"), team(5.9), fan(5.5, "haha")];
    const suggested = row([...story, campaign(1)], task);
    expect(suggested).toMatchObject({ lane: "personal", reason: "checkIn", cue: "shortTrip", topicAt: iso(at(6)), verifiedTopic: false });
    expect(readyToWrite(suggested)).toBe(true);
    expect(filtered(suggested, { ...initial, state: "review" }, new Map())).toBe(false);
    expect(row([...story, campaign(1)], { lastTask: task.lastTask, similarPostAt: new Date(at(1)) }))
      .toMatchObject({ cue: null, lane: "check" });
    expect(row([...story, campaign(1), fan(0.1, "Are you there?")], task)).toMatchObject({ cue: null, lane: "answer" });
    expect(row([...story, campaign(1)], { ...task, held: true }).cue).toBeNull();
    expect(row([...story, campaign(1)], { ...task, lastTip: new Date(at(0.2)) }).cue).toBeNull();
    expect(row([...story, campaign(1)], { ...task, incomplete: true }).cue).toBeNull();
    expect(row([...story, campaign(0.1)]).cue).toBeNull();
  });

  it("combines adjacent pet details, never inferring a pet from the team or the campaign", () => {
    const detail = fan(6, "She is nervous outside");
    const pet = [...regular, fan(6.7, "I got a new puppy"), detail];
    expect(row([...pet, team(5.8, "How are you?"), campaign(1)], task))
      .toMatchObject({ lane: "personal", cue: "dogOutside", topic: "pet", topicAt: iso(at(6)) });
    expect(row([...regular, team(6.7, "My new puppy"), detail, team(5.8), campaign(1)], task).cue).toBeNull();
    expect(row([...pet, team(5.8, "Any better on walks?"), campaign(1)], task).cue).toBeNull();
    expect(row([...pet, team(5.8), line(at(1), "fundraiser", "How is the new puppy outside? https://fansly.com/post/9")], task).cue).toBeNull();
    expect(row([...pet, team(5.8), fan(5.1, "I need some time"), campaign(1)], task).cue).toBeNull();
  });

  it("distinguishes a dated event from an unanswered question about it, cancelled and hypothetical plans", () => {
    const party = fan(6, "I wonder if I told you about work. Our office party is tomorrow!");
    const result = row([...regular, party, team(5.8, "What will you wear?"), campaign(1)], task);
    expect(result).toMatchObject({ cue: "officeParty", lane: "personal", reason: "followUp", personalQuestions: 1 });
    expect(row([...regular, party, team(5.8, "How was it?"), campaign(1)], task).cue).toBeNull();
    expect(row([...regular, party, fan(5.9, "It was called off"), team(5.8), campaign(1)], task).cue).toBeNull();
    for (const text of ["Our office party tomorrow got cancelled", "Our office party is next week", "Maybe our office party is tomorrow"]) {
      expect(row([...regular, fan(6, text), team(5.8), campaign(1)], task).cue).toBeNull();
    }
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

  it("asks the other pages' weeks by one bit each exactly as the five looks through their times did", () => {
    const WEEK = 7 * DAY;
    for (const today of [now, pulseSunday(now), pulseSunday(now) - 1, pulseSunday(now) + 1]) {
      const sunday = pulseSunday(today);
      expect(sunday).toBeLessThanOrEqual(today);
      expect(today - sunday).toBeLessThan(WEEK);
      expect(new Date(sunday).toISOString()).toMatch(/T07:00:00[.]000Z$/);
      expect(new Date(sunday).getUTCDay()).toBe(0);
      const bounds = peerWeekBounds(today);
      // The database's width_bucket over the same bounds: the last bound not after the moment, 1-based.
      const maskOf = (times: number[]) => times.reduce((mask, at) =>
        at < bounds[0] || at >= bounds[5] ? mask : mask | (1 << (5 - bounds.filter((bound) => bound <= at).length)), 0);
      const edges = bounds.flatMap((bound) => [bound - 1, bound, bound + 1]).concat(sunday - 1, sunday, today, today - 50 * DAY);
      const cases = [[], ...edges.map((at) => [at]), ...edges.flatMap((at) => edges.map((other) => [at, other]))];
      for (const times of cases) {
        const mask = maskOf(times);
        for (let i = 5; i > 0; i--) {
          const t = sunday - i * WEEK;
          expect((mask & (1 << (i - 1))) !== 0).toBe(times.some((at) => at < t && at >= t - WEEK));
        }
      }
    }
  });

  it("drops only the weeks marked active elsewhere from the pauses", () => {
    const sunday = pulseSunday(now);
    // A steady fan who went quiet, answered within a day, before each of the five Sundays.
    const periods = (peerMask?: number) => {
      const events: PulseEvent[] = [];
      for (let i = 5; i > 0; i--) {
        const t = sunday - i * 7 * DAY;
        for (const back of [6.6, 6.3, 5.6, 5.3, 4.6]) events.push(line(t - back * DAY, "in", "hey"));
        events.push(line(t - 4 * DAY, "out", "hi"));
      }
      const start = sunday - 200 * DAY;
      for (let at = start; at < sunday - 6 * 7 * DAY; at += DAY) events.push(line(at, "in", "hey"));
      events.sort((a, b) => a[0] - b[0]);
      const paid: PulsePayment[] = [[start, "tip", gross(600), false]];
      return calibratePulse([{ ...account, payments: paid, ...(peerMask === undefined ? {} : { peerMask }) }], new Map([["33", talk(events)]]), now)
        .paymentTests.find((test) => test.turns && test.days === 0)!.periods;
    };
    const all = periods();
    expect(all).toBeGreaterThan(0);
    expect(periods(0)).toBe(all);
    expect(periods(0b11111)).toBe(0);
    const each = [0, 1, 2, 3, 4].map((bit) => all - periods(1 << bit));
    expect(each.reduce((sum, dropped) => sum + dropped, 0)).toBe(all);
    expect(Math.max(...each)).toBe(1);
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
