import { describe, expect, it } from "vitest";
import type { PulseAccount, PulseEvent, PulsePayment, PulseTalk } from "@agency_hub_core/db";
import { millsFromDollars, PULSE_QUEUES, pulsePriorityGroup, pulseTaskState } from "@agency_hub_core/shared";
import { peerWeekBounds, pulseSunday } from "../apps/runtime/src/services/fan-pulse-calibration.ts";
import { cadence, DAY, HOUR } from "../apps/runtime/src/services/fan-pulse-metrics.ts";
import { contactReport, contactTries } from "../apps/runtime/src/services/fan-pulse-report.ts";
import { collections, compare, marked, markKey, readyToWrite, resumeOn, startsWithPayment, teamWroteLast, type Mark } from "../apps/workboard/src/screens/fans/pulse/model.ts";
import { confirmed, dailyBacklog, filtered, initial, matches, reconcile, segmentsFor, teamContactGaps } from "../apps/workboard/src/screens/fans/pulse/filters.ts";
import { calibratePulse, ME, pulseRow } from "./helpers/pulse-rule.ts";

const now = Date.parse("2026-04-04T13:00:00Z");
const at = (days: number) => now - days * DAY;
const iso = (time: number) => new Date(time).toISOString();
const gross = (dollars: number) => String(millsFromDollars(dollars));
const account: PulseAccount = {
  platform: "fansly", accountProbeResolved: true, accountProbeAt: new Date(now), accountMissSince: null,
  publicFound: null, publicCheckedAt: null, accountContactability: null, member: 1, ref: "2",
  name: "Test", handle: "test", rank: 1, legacy: false, service: false, award: false,
  gross: gross(600), subscribed: true, seen: null, conversation: "33", visible: true, history: "complete",
  head: null, unavailable: false, incomplete: false, queue: null, lastTask: null, held: false,
  dispatched: false, reversal: false, custom: false, elsewhere: false, lastPaid: null, lastTip: null,
};
const line = (time: number, kind: PulseEvent[1], text: string, mine = false): PulseEvent =>
  [time, kind, kind === "out" ? "Agent" : null, text.includes("?"), false, false, !text, text.includes("https:"), false, mine ? ME : null, text];
const fan = (days: number, words = "A thought") => line(at(days), "in", words);
const team = (days: number, words = "I remember", mine = false) => line(at(days), "out", words, mine);
const campaign = (days: number): PulseEvent =>
  [at(days), "fundraiser", "Staff", true, false, false, false, true, false, ME, "Thank you for the support! https://fansly.com/post/9"];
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

describe("access evidence in reactivation", () => {
  it("uses only the current absence, keeps activity in review, then honors an intervening personal reply", () => {
    const miss = { accountProbeResolved: false, accountProbeAt: iso(at(2)), accountMissSince: iso(at(4)),
      publicFound: true, publicCheckedAt: iso(at(5)), seen: new Date(at(0.5)) };
    const transcript = [...regular, fan(1, "Back again"), team(0.25)];
    const unknown = row(transcript, miss);
    expect(unknown).toMatchObject({ account: "unchecked", shift: false, reconnect: false, lane: "archive",
      access: { issue: "missing", signal: "message", signalAt: iso(at(1)), publicCheckedAt: null } });
    const absent = row(transcript, { ...miss, publicCheckedAt: iso(at(3)) });
    expect(absent).toMatchObject({ account: "blocked", access: { issue: "publicOnly" }, shift: false });
    const online = row([fan(5)], { ...miss, publicCheckedAt: iso(at(3)), publicFound: false });
    expect(online.access).toMatchObject({ issue: "notFound", signal: "online" });
    const paid = row([fan(5)], { ...miss, lastPaid: new Date(at(1)) });
    expect(paid.access?.signal).toBe("payment");
    const back = row(transcript);
    expect(back).toMatchObject({ account: "seen", shift: false, reconnect: false, author: "Agent", lastOut: iso(at(0.25)) });
    expect(back.access).toBeUndefined();
    const lists = collections([unknown, absent, online, back, paid], iso(now));
    expect(lists.access.rows).toEqual([unknown, absent, paid]);
    expect(lists.all.rows).toEqual([back]);
    expect(lists.reconnect.rows).toEqual([]);
  });

  it("keeps a page miss dated through later omissions and reopens review on evidence, never just presence", () => {
    const miss = { platform: "onlyfans", accountProbeResolved: false, accountProbeAt: iso(at(6)),
      accountLookupAt: iso(at(1)), accountMissSince: iso(at(6)), seen: new Date(at(0.5)) };
    const quiet = row(regular, miss);
    expect(quiet).toMatchObject({ account: "unchecked", checkedAt: iso(at(6)), lane: "archive", shift: false, reconnect: false,
      access: { issue: "pageUnavailable", attemptedAt: iso(at(1)), signal: "online", publicCheckedAt: null } });
    const list = collections([quiet], iso(now));
    expect(list.other.rows).toEqual([quiet]);
    expect(list.access.rows).toEqual([]);
    const permission = { chatAllowed: true, chatPermissionAt: iso(at(2)) };
    for (const active of [row([fan(3)], miss), row(regular, { ...miss, lastPaid: new Date(at(4)) }), row(regular, { ...miss, ...permission })]) {
      expect(collections([active], iso(now)).access.rows).toEqual([active]);
      expect(active).toMatchObject({ shift: false, reconnect: false, reason: "access" });
    }
    const back = row([team(4), fan(0.1, "Back?")], { ...miss, accountProbeAt: iso(at(0.1)),
      accountProbeResolved: true, accountContactability: "contactable", accountMissSince: null });
    expect(back).toMatchObject({ account: "seen", shift: false, lane: "answer" });
    expect(collections([back], iso(now)).answer.rows).toEqual([back]);
    expect(back.access).toBeUndefined();
  });

  it("distinguishes an omitted id, an unseen id and a closed channel, and never opens a chat on a hint", () => {
    const of = { platform: "onlyfans", accountProbeResolved: null, accountProbeAt: null };
    const incoming = [team(4), fan(0.1, "What happened?")];
    expect(row(incoming, of).access?.issue).toBe("never");
    const tried = { ...of, accountLookupAt: iso(at(1)) };
    expect(row(incoming, tried)).toMatchObject({ checkedAt: null, account: "unknown", shift: false,
      access: { issue: "omitted", attemptedAt: iso(at(1)), signal: "message" } });
    const seen = { ...tried, accountProbeAt: iso(at(1)), accountProbeResolved: true, accountContactability: "contactable" };
    expect(row(incoming, { ...seen, accountLookupAt: iso(at(0.25)) })).toMatchObject({ shift: false, access: { issue: "omitted" } });
    const hint = { chatAllowed: true, chatPermissionAt: iso(at(0.25)) };
    const closed = row([fan(3)], { ...seen, ...hint, accountContactability: "unavailable" });
    expect(closed).toMatchObject({ account: "seen", shift: false, access: { issue: "closed", signal: "permission" } });
    const denied = row(incoming, { ...seen, ...hint, chatAllowed: false });
    const noChat = pulseRow({ ...account, conversation: null }, undefined, now);
    expect(denied.shift).toBe(false);
    const answered = row(incoming, { ...seen, accountProbeAt: iso(at(0.05)), accountLookupAt: iso(at(0.05)) });
    expect(answered).toMatchObject({ lane: "answer", shift: false });
    expect(row(incoming, { ...seen, historyPaused: true })).toMatchObject({ reason: "history", reconnect: false });
    expect(collections([noChat, closed, denied, answered], iso(now)).channel.rows).toEqual([noChat, closed, denied]);
  });
});

describe("Pulse conversation decisions", () => {
  it.each(["Спокойной ночи, я спать", "thanks 😊", "Nope 😂", "hmm well ok", "I told you 😅", "🤗"])(
    "distinguishes a closing or reaction from a request (%s)", (closing) => {
      expect(row([team(0.5), fan(0.2, closing)])).toMatchObject({ lane: "wait", shift: false });
    },
  );

  it("does not lose an earlier question in the same turn and catches a prompt without punctuation", () => {
    expect(row([team(1), fan(0.8, "When is your next stream?"), fan(0.7, "Thanks!")])).toMatchObject({ lane: "answer", shift: false });
    expect(row([...regular, team(6.99, "Tell me about your plans")])).toMatchObject({ reason: "question", lane: "check" });
    expect(row([...regular, team(6, "Ready?"), team(5.99, "Was it fun?")])).toMatchObject({ reason: "repeat", attempts: 1 });
  });

  it("keeps a short answer to a personal question for review until the team follows up", () => {
    const paid = { firstPaid: new Date(at(4)), lastPaid: new Date(at(4)) };
    const ask = (days: number) => team(days, "Should I show you the other design?");
    for (const [days, answer] of [[0.1, "Yeah!"], [3, "Absolutely"], [0.2, "Да 😊"], [1, "Yes please"]] as const) {
      const exchange = [ask(days + 0.001), fan(days, answer)];
      const reply = row(exchange, paid);
      expect(reply).toMatchObject({ lane: "check", reason: "reaction", shift: false, reconnect: false });
      expect(collections([reply], iso(now)).check.rows).toEqual([reply]);
      expect(row([...exchange, team(days / 2)], paid)).toMatchObject({ shift: false, reconnect: false });
    }
    const yes = fan(0.1, "Yes");
    const priced = ask(0.11);
    priced[4] = true;
    for (const msgs of [[team(0.11), yes], [priced, yes], [ask(1), yes], [ask(0.12), campaign(0.11), yes],
      [ask(0.11), fan(0.1, "No thanks")], [ask(0.11), fan(0.1, "👍")], [ask(0.11), yes, fan(0.09, "Good night")]]) {
      expect(row(msgs, paid)).toMatchObject({ shift: false, reconnect: false });
    }
    expect(row([ask(7.1), fan(7.05, "Yes")], { firstPaid: new Date(at(60)) })).toMatchObject({ shift: false });
    expect(row([ask(0.11), yes], { ...paid, teamSentAt: at(0.05) })).toMatchObject({ shift: false, reconnect: false });
    expect(row([ask(0.11), yes], { ...paid, custom: true }).reason).toBe("order");
    expect(row([fan(3, "Do not contact me"), ask(0.11), yes], paid)).toMatchObject({ reason: "boundary", shift: false });
    expect(row([ask(0.11), fan(0.1, "Yes, when?")], paid)).toMatchObject({ lane: "answer", reason: "waiting" });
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

  it("does not turn a story, a question or a bedtime sign-off into a permanent refusal after the fan returns", () => {
    const back = [team(3), fan(0.1, "Can we talk about yesterday?")];
    for (const past of [
      "He said he had to stop messaging me last winter. I never learned why.",
      "I put up a fence so they will leave me alone in the garden.",
      "I hid so she'd leave me alone for a while.",
      "But you don't message me? Is everything OK?",
      "You should stop messaging and get some sleep!",
    ]) {
      expect(row([fan(4, past), ...back])).toMatchObject({ lane: "answer", stopAt: null });
      expect(row([fan(4, past), team(3), fan(0.1, "🎁")]).reason).toBe("boundary");
      expect(row([fan(0.2, past), fan(0.1, "Still there?")]).reason).toBe("boundary");
      expect(row([fan(4, past + " Please don't DM me."), ...back])).toMatchObject({ reason: "boundary", stopAt: iso(at(4)) });
      expect(row([fan(6, "Leave me alone."), fan(4, past), ...back])).toMatchObject({ reason: "boundary", stopAt: iso(at(6)) });
    }
    for (const refusal of ["Stop messaging me and go to sleep.", "Do not text me. Understood?", "Can you stop contacting me?",
      "Better stop messaging and go to sleep. Never again.", "Can we agree and you don't text me?",
      "I muted the chat so you will leave me alone.", "They called, so please leave me alone."]) {
      expect(row([fan(4, refusal), ...back])).toMatchObject({ reason: "boundary", stopAt: iso(at(4)), reconnect: false });
    }
    expect(row([fan(4, "Stop messaging and get some sleep!")]).reason).toBe("boundary");
  });

  it("holds an explicit farewell until the fan writes again without inferring a permanent opt-out", () => {
    const end = "That's enough. This is the last message you'll get from me.";
    const last = [team(3), fan(1, end)];
    expect(row(last)).toMatchObject({ reason: "boundary", shift: false, reconnect: false });
    expect(row([team(1), fan(0.5, "I'm done. This will be the last message you get from me!")])).toMatchObject({ reason: "boundary", shift: false });
    expect(row([...last, fan(0.1, "Are you there?")]).lane).toBe("answer");
    expect(row([team(1), fan(0.1, "This is the last message you'll get from me tonight. When is the show?")]).lane).toBe("answer");
  });

  it("keeps a price limit out of direct outreach and short sign-offs out of the reply queue", () => {
    for (const limit of ["I do not have the budget for that.", "I'm nowhere near that price range."]) {
      expect(row([fan(9, limit), team(8, "Understood")])).toMatchObject({ caution: "budget", reconnect: false, shift: false });
    }
    for (const signoff of ["Thanks dear!", "Okay thanks", "I know haha", "I'm off to bed now, have a great night."]) {
      expect(row([team(1), fan(0.1, signoff)]).lane).not.toBe("answer");
      expect(row([team(1), fan(0.2, "When is dinner?"), fan(0.1, signoff)]).lane).toBe("answer");
    }
  });

  it("keeps a queue receipt, an actual send, a post and an unresolved return separate", () => {
    const lastTask = new Date(at(1));
    const confirmation = { at: at(1), by: "Agent", post: false };
    const events = [...regular, team(1)];
    expect(row(events, { lastTask })).toMatchObject({ dispatch: "record", lane: "hold", dispatchedAt: null });
    expect(row(events, { lastTask, confirmation })).toMatchObject({ dispatch: "sent", lane: "hold", dispatchedBy: "Agent" });
    const post = { lastTask, confirmation: { ...confirmation, post: true } };
    expect(row(events, post)).toMatchObject({ dispatch: "post", lane: "hold" });
    expect(row([...events, fan(0.3, "Did you see it?")], post)).toMatchObject({ lane: "check", shift: false, needsAttention: true });
    const uncertain = row(events, { ...post, dispatched: true });
    expect(uncertain).toMatchObject({ dispatch: "pending", dispatchedAt: null, dispatchedBy: null });
    expect(filtered(uncertain, { ...initial, state: "reconcile" }, new Map())).toBe(true);
    expect(filtered(uncertain, { ...initial, state: "confirmed" }, new Map())).toBe(false);
    expect(row(events, { queue: { by: "Agent", leased: true, mine: true, name: "Work" } })).toMatchObject({ lane: "hold", dispatch: "none" });
  });

  it("keeps an attributed chat's pause when a receipt cannot prove the draft was sent", () => {
    const lastTask = new Date(at(1));
    const personal = [...regular, team(1, "How are you?", true)];
    const before = row(personal);
    const dated = row(personal, { lastTask });
    expect(dated).toMatchObject({ dispatch: "record", dispatchedAt: null, dispatchedBy: null, reason: "dispatch",
      lane: "hold", contact: { stage: "waiting", attempts: 1 }, shift: false, reconnect: false,
      nextCheck: iso(at(1) + 7 * DAY), author: "Agent" });
    expect(dated.nextCheck).toBe(before.nextCheck);
    expect(confirmed(dated)).toBe(false);
    const pending = row(personal, { lastTask, dispatched: true });
    expect(pending).toMatchObject({ dispatch: "pending", nextCheck: null, reconnect: false });
    const rows = [dated, pending, row(personal, { lastTask, confirmation: { at: at(1), by: "Agent", post: false } })];
    expect(rows.filter((r) => filtered(r, { ...initial, state: "unresolved" }, new Map()))).toEqual([pending]);
    expect(rows.filter((r) => filtered(r, { ...initial, state: "unmatched" }, new Map()))).toEqual([dated]);
    const offer = [...regular, team(1, "You should watch it first", true)];
    expect(row(offer, { lastTask }).nextCheck).toBe(iso(at(1) + 14 * DAY));
    const confirmedTask = { lastTask, confirmation: { at: at(1), by: "Agent", post: false } };
    expect(row(offer, confirmedTask).nextCheck).toBe(iso(at(1) + 14 * DAY));
    expect(row(personal, { ...confirmedTask, teamSentAt: at(0.25) }).nextCheck).toBeNull();
    expect(row([...regular, team(1)], confirmedTask).nextCheck).toBe(dated.nextCheck);
    expect(row([...personal, fan(0.5, "What time?")], { lastTask })).toMatchObject({ shift: false, lane: "check", needsAttention: true, nextCheck: null });
    expect(row([...personal, team(0.25, "One more", true)], { lastTask }).nextCheck).toBe(iso(at(0.25) + 14 * DAY));
    expect(row([...regular, team(1)], { lastTask }).nextCheck).toBeNull();
    expect(row([...regular, team(1.01, "Older", true)], { lastTask }).nextCheck).toBeNull();
    expect(row([...regular, campaign(1)], { lastTask }).nextCheck).toBeNull();
    expect(row(personal, { lastTask, teamSentAt: at(0.25) }).nextCheck).toBeNull();
    expect(row(personal, { lastTask, held: true }).nextCheck).toBeNull();
  });

  it("does not treat a receipt, unrelated reply or subscription as a tip acknowledgement", () => {
    const tip: PulsePayment = [at(5), "tip", gross(15), false];
    const payment = { lastPaid: new Date(at(5)), lastTip: new Date(at(5)), payments: [tip] };
    expect(row([...regular, team(4.99)], payment)).toMatchObject({ acknowledged: false, reason: "tip" });
    const events = [...regular, team(4.99, "Thank you for the support")];
    expect(row(events, payment).acknowledged).toBe(true);
    // Informal spelling in a prompt, signed reply still counts, but not a prefix or an unrelated later turn.
    for (const text of ["Thank youuuu so much!", "Thanksss 😊", "Thank uuu!", "Thankyouuu"]) {
      const reply = team(4.999, text);
      expect(row([...regular, reply], payment)).toMatchObject({ acknowledged: true, acknowledgedAt: iso(reply[0]) });
    }
    expect(row([...regular, team(4.999, "I'll thank your friend")], payment)).toMatchObject({ acknowledged: false, reason: "tip" });
    expect(row([...regular, fan(4.99), team(4.9, "Thank youuu for explaining")], payment)).toMatchObject({ acknowledged: false, reason: "tip" });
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
    const events = [...regular, team(6.9)];
    const fresh = { ...reviewed, outgoing: at(6.9) / 1000, at: at(0.25) / 1000 };
    expect(row(events, { assessment: fresh }).verifiedTopic).toBe(true);
    expect(row(events, { assessment: { ...fresh, at: at(2) / 1000 } }).verifiedTopic).toBe(false);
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

  it("keeps the first speaker and defers optional outreach across a campaign and receipt expiry", () => {
    const before = row(previous);
    const after = row([...previous, campaign(1)], { ...task, assessment: reviewed });
    expect(after).toMatchObject({
      lane: "wait", shift: false, reason: "fundraiser", reconnect: false, nextCheck: iso(at(1) + 7 * DAY), lastOut: before.lastOut,
      author: "Agent", lastByMe: before.lastByMe, attempts: 1, personalMessages: 1, personalQuestions: 0, lastQuestion: null, reviewAt: null,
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
      lane: "wait", dispatch: "none", lastOut: before.lastOut, nextCheck: iso(at(3) + 7 * DAY),
    });
    expect(pulseRow(account, talk([...previous, campaign(1)]), at(1) + 7 * DAY))
      .toMatchObject({ lane: "check", shift: false, reconnect: false, reason: "fundraiser" });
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
    expect(row([...previous, campaign(0.1)])).toMatchObject({ lane: "wait", reason: "fundraiser", nextCheck: iso(at(0.1) + 7 * DAY) });
    expect(row([team(4), fan(0.2, "Can we talk?"), campaign(0.1)]).lane).toBe("answer");
  });

  it("keeps a substantively different caption for the same goal in review and preserves stronger locks", () => {
    const edited = { lastTask: task.lastTask, similarPostAt: new Date(at(1)) };
    const events = [...previous, campaign(1)];
    const possible = row(events, edited);
    expect(possible).toMatchObject({ dispatch: "record", dispatchedAt: null, fundraiser: { similarTask: true }, lane: "check", shift: false });
    expect(confirmed(possible)).toBe(false);
    expect(reconcile(possible)).toBe(true);
    const later = { lastTask: new Date(at(3)), similarPostAt: new Date(at(3)) };
    const stale = [...previous, campaign(3)];
    expect(row(stale, later)).toMatchObject({
      lane: "check", shift: false, dispatch: "none", dispatchedAt: null, fundraiser: { similarTask: true },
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
    const sub = { payments: [[at(5.5), "subscription", gross(10), false] as PulsePayment] };
    expect(row([...regular, compliment, team(5, "Hello again")], sub).reason).toBe("repeat");
    expect(row([...regular, compliment, team(5, "Thank you for your support")], sub).reason).toBe("renewal");
    expect(row([...regular, compliment, team(5, "Thank you for your support"), campaign(1)], { ...sub, ...task }))
      .toMatchObject({ reason: "renewal", window: "renewal", reconnect: false, nextCheck: iso(at(5) + 14 * DAY) });
  });

  it("finds the fan's own topic but keeps repeated attempts, sparse reactions and spending limits out of contact", () => {
    const story = [...regular, fan(6, "I am taking a trip"), team(5.9), fan(5.5, "Haha")];
    expect(row(story)).toMatchObject({ lane: "personal", reason: "checkIn", topicAt: iso(at(6)), topic: "travel" });
    const topic = [...regular, fan(6, "I adopted a dog"), team(5.8, "how are you?")];
    expect(row(topic)).toMatchObject({ lane: "personal", reason: "followUp", topic: "pet" });
    expect(row([...topic, campaign(1)], task)).toMatchObject({ lane: "wait", reason: "fundraiser", topic: "pet" });
    expect(row([...topic, team(5.79, "Hello?"), campaign(1)], task)).toMatchObject({ reason: "fundraiser", shift: false });
    expect(row([fan(10, "😄"), team(9, "https://klipy.com/gifs/test"), campaign(1)], task))
      .toMatchObject({ lane: "wait", reason: "reader" });
    expect(row([...regular, fan(6, "I adopted a dog"), fan(5.9, "I can't spend"), team(5.8), campaign(1)], task))
      .toMatchObject({ lane: "hold", reason: "budget", caution: "budget", reconnect: false });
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
    const group = collections([...rows, withCue], iso(now)).afterGoal.rows;
    expect(group).toHaveLength(4);
    expect(segmentsFor("afterGoal").map(([, select]) => group.filter(select).length)).toEqual([4, 0, 0, 1, 3]);
    expect(rows.filter((r) => filtered(r, { ...initial, state: "fundraiser" }, new Map()))).toHaveLength(5);
  });

  it("grounds the next angle in a fan's own earlier story and ignores the salutation and the closing reaction", () => {
    const story = [...regular, fan(6, "I have a few days in Lisbon this month"), team(5.9), fan(5.5, "haha")];
    const suggested = pulseRow(account, talk(story), now + 2 * DAY);
    expect(suggested).toMatchObject({ lane: "personal", reason: "checkIn", cue: "shortTrip", topicAt: iso(at(6)), verifiedTopic: false });
    expect(readyToWrite(suggested)).toBe(true);
    expect(row([...story, campaign(1)], task)).toMatchObject({ lane: "wait", cue: null, reconnect: false });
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
    expect(row([...pet, team(5.8, "How are you?")]))
      .toMatchObject({ lane: "personal", cue: "dogOutside", topic: "pet", topicAt: iso(at(6)) });
    expect(row([...regular, team(6.7, "My new puppy"), detail, team(5.8)]).cue).toBeNull();
    expect(row([...pet, team(5.8, "Any better on walks?")]).cue).toBeNull();
    expect(row([...pet, team(5.8), line(at(1), "fundraiser", "How is the new puppy outside? https://fansly.com/post/9")], task).cue).toBeNull();
    expect(row([...pet, team(5.8), fan(5.1, "I need some time"), campaign(1)], task).cue).toBeNull();
  });

  it("distinguishes a dated event from an unanswered question about it, cancelled and hypothetical plans", () => {
    const party = fan(6, "I wonder if I told you about work. Our office party is tomorrow!");
    const result = row([...regular, party, team(5.8, "What will you wear?")]);
    expect(result).toMatchObject({ cue: "officeParty", lane: "personal", reason: "followUp", personalQuestions: 1 });
    expect(row([...regular, party, team(5.8, "How was it?")]).cue).toBeNull();
    expect(row([...regular, party, fan(5.9, "It was called off"), team(5.8)]).cue).toBeNull();
    for (const text of ["Our office party tomorrow got cancelled", "Our office party is next week", "Maybe our office party is tomorrow"]) {
      expect(row([...regular, fan(6, text), team(5.8)]).cue).toBeNull();
    }
  });
});

describe("Returning from a pause", () => {
  const modest = { ...account, gross: gross(25) };

  it("brings a shared date back as a check, preserves restrictions and never defers a fan's new question", () => {
    const story = [...regular, fan(6, "I just moved into my new place"), team(5.99)];
    const scheduled = { ...modest, teamDate: { revision: 1, schedule: { day: "2026-04-06", purpose: "topic" as const } } };
    const due = Date.parse("2026-04-05T21:00:00Z");
    const paused = row(story, scheduled);
    expect(paused).toMatchObject({ lane: "wait", reason: "teamDate", reconnect: false, nextCheck: iso(due) });
    const returned = pulseRow(scheduled, talk(story), due);
    expect(returned).toMatchObject({ lane: "check", reason: "teamDate", shift: false, reconnect: false });
    const groups = marked(collections([returned], iso(due)), new Map([[markKey(paused), "later"]]));
    expect(groups.planned.rows).toEqual([returned]);
    expect(groups.check.rows).toEqual([returned]);
    expect(groups.shift.rows).toEqual([]);
    expect(groups.later.rows).toEqual([]);
    const newQuestion = [...story, fan(0.1, "Can we talk now?")];
    const urgent = row(newQuestion, scheduled);
    expect(urgent).toMatchObject({ lane: "answer", shift: false });
    const stillWaiting = pulseRow(scheduled, talk(newQuestion), due);
    expect(stillWaiting.lane).toBe("answer");
    const atDeadline = marked(collections([stillWaiting], iso(due)), new Map([[markKey(urgent), "seen"]]));
    expect(atDeadline.shift.rows).toEqual([]);
    expect(atDeadline.answer.rows).toEqual([stillWaiting]);
    expect(atDeadline.planned.rows).toEqual([stillWaiting]);
    expect(pulseRow(scheduled, talk([...story, fan(0.1, "Do not message me again")]), due))
      .toMatchObject({ reason: "boundary", reconnect: false });
    expect(pulseRow({ ...scheduled, incomplete: true }, talk(story), due))
      .toMatchObject({ reason: "history", reconnect: false });
    expect(row(story, { ...modest, teamDate: { revision: 2, schedule: null } }).lane).toBe(row(story, modest).lane);
    expect(row([team(1), fan(0.2, "Please message me tomorrow")], scheduled).reason).toBe("reminder");
    expect(row([team(1), fan(0.2, "Please message me Tuesday")], scheduled).nextCheck).toBe(iso(due));
  });

  it("brings a single unanswered question back with an unused topic and invalidates the reading mark", () => {
    const events = [...regular, team(6.99, "Which game are you playing?"), fan(6.98, "Old Forest"),
      fan(3, "Hope you had a great day"), team(2.99, "How was yours?")];
    const paused = row(events, modest);
    expect(paused).toMatchObject({ lane: "hold", shift: false, nextCheck: iso(at(2.99) + 5 * DAY) });
    const due = Date.parse(paused.nextCheck!);
    const returned = pulseRow(modest, talk(events), due);
    expect(returned).toMatchObject({ shift: false, reconnect: false, cue: "game", reason: "followUp", topicAt: iso(at(6.98)) });
    const groups = marked(collections([returned], iso(due)), new Map([[markKey(paused), "later"]]));
    expect(groups.reconnect.rows).toEqual([]);
    expect(groups.risk.rows).toEqual([returned]);
    expect(groups.check.rows).toEqual([returned]);
    expect(groups.shift.rows).toEqual([]);
    const ready = pulseRow(modest, talk(events), due + 2 * DAY);
    expect(ready).toMatchObject({ reconnect: true, shift: true, contact: { stage: "priority" } });
    const cleared = marked(collections([ready], iso(due + 2 * DAY)), new Map([[markKey(returned), "seen"]]));
    expect(cleared.shift.rows).toEqual([ready]);
    expect(cleared.check.rows).toEqual([]);
    expect(groups.pause.rows).toEqual([]);
    expect(pulseRow(modest, talk([...events, line(due, "in", "Did you see it?")]), due))
      .toMatchObject({ lane: "answer", reconnect: false });
    expect(pulseRow(modest, talk([...events, line(due, "out", "How was the game?")]), due))
      .toMatchObject({ lane: "hold", reconnect: false });
  });

  it("brings back an actual attempt for review even if the fan passes 60 days, and waits after two attempts", () => {
    const late = [fan(57), team(56.9), team(2, "Hello again?")];
    const paused = row(late, modest);
    expect(paused.nextCheck).toBe(iso(at(2) + 30 * DAY));
    expect(pulseRow(modest, talk(late), Date.parse(paused.nextCheck!)))
      .toMatchObject({ shift: false, lane: "check", reason: "repeat", reconnect: false });
    const tried = row([...late, team(0.5)], modest);
    expect(tried).toMatchObject({ lane: "hold", nextCheck: iso(at(0.5) + 60 * DAY), shift: false, reconnect: false });
    expect(resumeOn(tried)).toBeNull();
  });

  it("keeps the scheduled day anchored as once active fans fall out of the rolling month", () => {
    const events = [27, 26, 25, 24, 23, 22, 21, 1].map((n) => fan(n));
    events.push(team(0.9));
    const held = row(events, modest);
    const due = Date.parse(held.nextCheck!);
    expect(due).toBeGreaterThan(now);
    expect(pulseRow(modest, talk(events), due - 1).nextCheck).toBe(held.nextCheck);
    expect(pulseRow(modest, talk(events), due)).toMatchObject({ shift: true });
  });

  it("uses a day the fan gave, even in a later reply, as a check only until superseded", () => {
    const date = [fan(3, "Waiting for my next paycheck"), team(2.99, "When is it?"), fan(2.98, "It will be the 4th."),
      team(2.96, "All right"), fan(2.5, "What a day"), team(2.49), team(1, "How was work?")];
    expect(row(date, modest)).toMatchObject({ lane: "check", reason: "reminder", reconnect: false, shift: false,
      reminder: { kind: "payday", at: iso(at(2.98)), due: "2026-04-03T21:00:00.000Z" } });
    expect(row([...date, fan(0.1, "What is new?")]).reason).toBe("waiting");
    expect(row([...date, team(0.1)]).reminder).toBeNull();
    expect(row([...date, fan(0.9, "I changed my mind")]).reminder).toBeNull();
    expect(row(date, { payments: [[at(1.5), "message_purchase", gross(5), false]] }).reminder).toBeNull();
    expect(row(date, { ...modest, elsewhere: true }).reason).toBe("elsewhere");
    expect(row(date, { ...modest, incomplete: true }).reason).toBe("history");
    expect(row([team(4), fan(2, "My birthday is on the 4th"), team(1)]).reminder).toBeNull();
  });

  it("interprets a requested day in Moscow and never converts instructions to stop into a reminder", () => {
    const request = [team(1), fan(0.2, "Please message me tomorrow")];
    const due = Date.parse("2026-04-04T21:00:00Z");
    expect(row(request)).toMatchObject({ lane: "wait", reason: "reminder", nextCheck: iso(due), shift: false });
    expect(pulseRow(account, talk(request), due)).toMatchObject({ lane: "check", shift: false, reconnect: false });
    expect(row([team(1), fan(0.2, "Напомни мне в понедельник")]).nextCheck).toBe("2026-04-05T21:00:00.000Z");
    expect(row([team(1), fan(0.2, "Don't message me tomorrow")])).toMatchObject({ reason: "boundary", reminder: null });
    expect(row([team(1), fan(0.2, "Maybe remind me Friday or Saturday")]).reminder).toBeNull();
    expect(row([team(1), fan(0.2, "You can text me anytime. I have a meeting Monday")]).reminder).toBeNull();
    expect(row([team(1), fan(0.2, "Remind me how much the Friday show costs?")]).reminder).toBeNull();
    const plan = [...regular, fan(2.1, "I start early on weekdays"), team(2, "Let's talk this weekend")];
    expect(row(plan)).toMatchObject({ lane: "check", reason: "reminder", reconnect: false,
      reminder: { kind: "weekend", at: iso(at(2)), due: "2026-04-03T21:00:00.000Z" } });
    expect(row([...plan, fan(0.1, "How are you?")])).toMatchObject({ lane: "answer", reminder: null });
  });

  it("retains a traceable subject on the fifth day and raises the priority on the seventh", () => {
    const meal = [...regular, fan(6, "What is for dinner?"), team(5.99, "Some soup")];
    expect(row(meal)).toMatchObject({ cue: "holidayMeal", topicAt: iso(at(6)), reconnect: false });
    expect(pulseRow(account, talk(meal), now + 2 * DAY)).toMatchObject({ cue: "holidayMeal", reconnect: true });
    const asked = row([...meal, team(5.98, "What about you?")]);
    expect(asked.reconnect).toBe(false);
    expect(collections([asked], iso(now)).check.rows).toEqual([asked]);
    const lesson = [...regular, fan(6, "Can you teach me a phrase?"), team(5.99, "Sure, hola is hello")];
    expect(pulseRow(account, talk(lesson), now + 2 * DAY)).toMatchObject({ cue: "language", reconnect: true });
    expect(row([...lesson, team(5.98, "Ready for another phrase?")]).reconnect).toBe(false);
  });

  it("does not suppress a normal conversation after a thanked contribution or use it alone as a reason", () => {
    const paid = { ...modest, lastTip: new Date(at(6)), lastPaid: new Date(at(6)), payments: [[at(6), "tip", gross(10), true] as PulsePayment] };
    const thanks = [...regular, team(5.999, "Thank you for the support")];
    const continued = [...thanks, fan(5.1, "I am getting ready for my holidays"), team(5)];
    expect(row(continued, paid)).toMatchObject({ reason: "afterSupport", cue: "holidayPlans", reconnect: false });
    expect(pulseRow(paid, talk(continued), now + 2 * DAY)).toMatchObject({ reason: "afterSupport", reconnect: true });
    expect(row(thanks, paid)).toMatchObject({ reason: "support", reconnect: false });
    expect(row(continued.filter((e) => e !== thanks.at(-1)), paid)).toMatchObject({ reason: "contribution", reconnect: false });
    expect(row([...continued, team(2), team(0.5)], paid).reconnect).toBe(false);
  });

  it("keeps a confirmed contribution visible without hiding a later fan turn behind it", () => {
    const paid = { ...modest, lastTip: new Date(at(6)), lastPaid: new Date(at(6)), payments: [[at(6), "tip", gross(10), true] as PulsePayment] };
    const thanks = team(5.999, "Thank you for the support");
    const reply = fan(0.1, "How are the holidays going?");
    const latest = [...regular, thanks, team(0.2), reply];
    expect(row(latest, paid)).toMatchObject({
      lane: "answer", reason: "waiting", shift: false, reconnect: false, supportAt: iso(at(6)), acknowledgedAt: iso(thanks[0]),
    });
    expect(row([...regular, thanks, team(0.2), fan(0.1, "Just made it home")], paid))
      .toMatchObject({ lane: "answer", shift: false, reconnect: false });
    expect(row([...latest, team(0.05)], paid)).toMatchObject({ shift: false, reconnect: false });
    expect(row([...regular, thanks, team(0.11, "Did you get it?"), fan(0.1, "Yes")], paid))
      .toMatchObject({ lane: "check", reason: "reaction", reconnect: false });
    expect(row([...regular, reply], paid).reason).toBe("contribution");
    expect(row([...regular, line(at(2), "tip", ""), team(1.999, "Thanks!"), reply], paid))
      .toMatchObject({ reason: "contribution", acknowledged: true, reconnect: false });
    expect(row([...regular, thanks, fan(0.1, "Please do not contact me")], paid).reason).toBe("boundary");
    expect(row(latest, { ...paid, custom: true }).reason).toBe("order");
  });

  it("resurfaces substantive missed turns, not short reactions, while preserving restrictions", () => {
    const missed = [team(35, "How did it turn out?"), fan(32, "I finished the project we talked about and finally got the green light to move into the new space.")];
    expect(row(missed)).toMatchObject({ reason: "missedReply", lane: "check", shift: false, reconnect: false });
    expect(row([team(9), fan(8, "Hey, I miss you")]).reason).toBe("missedReply");
    expect(row([team(9), fan(8, "OK")]).reason).not.toBe("missedReply");
    expect(row([team(1), fan(0.3, "What did you cook?"), fan(0.1, "Goodnight")]).reason).toBe("waiting");
    expect(row([team(1), fan(0.3, "What did you cook?"), fan(0.1, "Never mind, goodnight")]).reason).toBe("boundary");
    expect(row([team(1), fan(0.1, "How much to order one?")]).reason).toBe("waiting");
    expect(row([team(1), fan(0.1, "How much to meet in person?")]).reason).toBe("consent");
  });
});

describe("Contact dates on a shared shift", () => {
  const events = [10, 9, 8, 7].map((n) => fan(n, "Thanks"));
  const atTime = (time: number, lines = events, changes: Partial<PulseAccount> = {}) =>
    pulseRow({ ...account, ...changes }, talk(lines), time);

  it("uses a restricted page only to pause a second approach, never to disclose who, when, the interval or the page", () => {
    const sent = at(2);
    const hidden = { teamSentAt: sent };
    const paused = row(events, hidden);
    expect(paused).toMatchObject({ lane: "hold", reason: "hold", shift: false, reconnect: false, nextCheck: null });
    expect(paused.otherContact).toBeUndefined();
    expect(paused.contact).toBeUndefined();
    expect(paused).not.toHaveProperty("teamSentAt");
    const schedule = { day: "2026-04-04", purpose: "topic" as const };
    expect(row(events, { ...hidden, teamDate: { revision: 1, schedule } })).toMatchObject({ shift: false, nextCheck: null });
    expect(row(events, { ...hidden, teamDate: { revision: 2, schedule: { ...schedule, purpose: "promise" } } }))
      .toMatchObject({ shift: false, lane: "check", reconnect: false });
    const visible = row(events, { ...hidden, otherContact: { pageLabel: "secondary", author: "Team", at: iso(sent) } });
    expect(visible).toMatchObject({ contact: { stage: "waiting", attempts: 1 }, nextCheck: iso(sent + 7 * DAY) });
    expect(atTime(sent + 7 * DAY - 1, events, hidden)).toMatchObject({ shift: false, lane: "hold" });
    expect(atTime(sent + 7 * DAY, events, hidden)).toMatchObject({ shift: false, lane: "check" });
    expect(row([...events, fan(0, "Are you here?")], hidden).lane).toBe("answer");
    expect(row(events, { ...hidden, custom: true })).toMatchObject({ lane: "check", shift: false, reason: "order" });
    const old = row([...events, team(6)]);
    expect([paused, visible, old].sort(compare("team"))).toEqual([old, visible, paused]);
    expect([paused, visible, old].sort(compare("team", true))).toEqual([visible, old, paused]);
  });

  it("won't surface deferred tasks as ready at the end of their campaign, but a new question still matters", () => {
    const timing = { addedAt: iso(at(5)), notBefore: iso(at(-1)), endsAt: iso(at(-1)), paused: false };
    const queue = { mine: true, by: "Team", name: "Check", leased: false, timing };
    expect(pulseTaskState(timing, now)).toBe("conflict");
    expect(pulseTaskState(timing, at(-1))).toBe("ended");
    expect(row(events, { queue })).toMatchObject({ reason: "queued", shift: false, reconnect: false });
    expect(row([...events, fan(0, "Are you here?")], { queue })).toMatchObject({ reason: "queued", lane: "check", shift: false, needsAttention: true });
    const later = { ...queue, timing: { ...timing, endsAt: null } };
    expect(atTime(at(-1) - 1, events, { queue: later }).shift).toBe(false);
    expect(atTime(at(-1), events, { queue: later })).toMatchObject({ shift: false, lane: "check", reason: "queued" });
    expect(row(events, { queue: { ...later, timing: { ...later.timing, notBefore: null, paused: true } } }).shift).toBe(false);
  });

  it("schedules a manual check after a declined subject and preserves actual stops, space and the exact signal", () => {
    const refused = [...events, team(6.99, "I cannot do that")];
    expect(atTime(at(2), refused)).toMatchObject({ shift: false, nextCheck: iso(at(1.99)) });
    expect(row(refused)).toMatchObject({ lane: "check", reason: "withdrawn", shift: false, reconnect: false });
    expect(row([...refused, campaign(2)])).toMatchObject({ lane: "hold", reason: "withdrawn", shift: false, nextCheck: iso(at(-5)) });
    const stop = fan(11, "Please stop messaging me");
    expect(row([stop, ...refused])).toMatchObject({ reason: "boundary", stopAt: iso(at(11)), nextCheck: null, shift: false });
    expect(row([stop, ...refused], { teamDate: { revision: 1, schedule: { day: "2026-04-04", purpose: "topic" } } }))
      .toMatchObject({ reason: "boundary", nextCheck: null, shift: false });
    expect(row([...refused, fan(6, "I need some space")])).toMatchObject({ reason: "space", shift: false, nextCheck: null });
  });

  it("returns an old chat on the actual campaign deadline, independently of its optional review day", () => {
    const old = row([fan(120, "Thanks"), team(119.99), campaign(10)]);
    expect(old).toMatchObject({ lane: "check", shift: false, reason: "fundraiser", reconnect: false, contact: { stage: "backlog" } });
    const lines = [fan(120, "Thanks"), team(119.99), campaign(2)];
    const deferred = row(lines);
    expect(deferred).toMatchObject({ shift: false, nextCheck: iso(at(-5)) });
    expect(deferred.contact).toBeUndefined();
    const due = at(-5);
    expect(atTime(due - 1, lines).shift).toBe(false);
    const returned = atTime(due, lines);
    expect(returned).toMatchObject({ shift: false, lane: "check", reason: "fundraiser", nextCheck: iso(due), reconnect: false });
    const midnight = Date.parse("2026-04-04T21:00:00Z");
    const days = Array.from({ length: 60 }, (_, i) => midnight + i * DAY);
    for (const member of [1, 2, 1024, 987654]) {
      expect(dailyBacklog("sample", due)({ ...returned, member })).toBe(true);
      const selected = days.filter((t) => dailyBacklog("sample", t)({ ...old, member }));
      expect(selected).toHaveLength(1);
      expect(dailyBacklog("sample", selected[0]! + DAY - 1)({ ...old, member })).toBe(true);
      expect(dailyBacklog("sample", selected[0]!)({ ...deferred, member })).toBe(false);
    }
  });

  it("returns a retry at its deadline after 90 quiet days and starts a fresh pause only after personal outreach", () => {
    const lines = [fan(108), team(60, "Hello", true), team(30, "How are you?", true)];
    const due = at(30) + 60 * DAY;
    const before = atTime(due - 1, lines);
    expect(before).toMatchObject({ shift: false, contact: { stage: "waiting", interval: 60 }, nextCheck: iso(due) });
    const dueRow = atTime(due, lines);
    expect(dueRow).toMatchObject({ shift: false, lane: "check", reconnect: false, contact: { stage: "backlog" }, nextCheck: iso(due) });
    expect(PULSE_QUEUES.shift(dueRow, due)).toBe(false);
    expect(PULSE_QUEUES.check(dueRow, due)).toBe(true);
    const groups = marked(collections([dueRow], iso(due)), new Map([[markKey(before), "seen"]]));
    expect(groups.check.rows).toEqual([dueRow]);
    expect(groups.shift.rows).toEqual([]);
    expect(groups.seen.rows).toEqual([]);
    expect(pulsePriorityGroup(dueRow, due)).toBe("due");
    const later = atTime(due + DAY, [...lines, line(due + 500, "bulk", "Weekend")]);
    expect(later).toMatchObject({ lane: "check", shift: false, nextCheck: iso(due), reconnect: false });
    expect(pulsePriorityGroup(later, due + DAY)).toBe("backlog");
    const urgent = atTime(due, [...lines, line(due, "in", "Can you help me?")]);
    expect(urgent.priority).toBeGreaterThan(dueRow.priority);
    expect(dueRow.priority).toBeGreaterThan(later.priority);
    const sent = atTime(due, [...lines, line(due, "out", "Hello again", true)]);
    expect(sent).toMatchObject({ shift: false, author: "Agent", lastOut: iso(due), nextCheck: iso(due + 60 * DAY) });
    expect(atTime(due, lines, { teamSentAt: due - 1 })).toMatchObject({ shift: false, nextCheck: null });
    expect(atTime(due, [...lines, line(due, "in", "Please stop messaging me")])).toMatchObject({ shift: false, reason: "boundary" });
    expect(atTime(due, lines, { unavailable: true })).toMatchObject({ shift: false, reason: "access" });
  });

  it("does not lose an overdue check at the 90-day boundary or advance the date of the next one", () => {
    const lines = [fan(90), team(90 - 1 / 24)];
    const before = atTime(now - 1, lines);
    const crossing = row(lines);
    expect(before).toMatchObject({ lane: "check", shift: false, contact: { stage: "due" } });
    expect(crossing).toMatchObject({ lane: "check", shift: false, nextCheck: before.nextCheck, contact: { stage: "backlog" }, reconnect: false });
    expect(row(lines, { teamDate: { revision: 1, schedule: { day: "2026-04-06", purpose: "topic" } } }))
      .toMatchObject({ shift: false, nextCheck: "2026-04-05T21:00:00.000Z" });
  });

  it("uses full days, keeps the pre-pause activity and brings a read row back at the higher priority", () => {
    const fifth = at(7) + 5 * DAY;
    const early = atTime(fifth - 1);
    expect(early).toMatchObject({ shift: false, reconnect: false, nextCheck: iso(fifth), contact: { stage: "waiting", days: 4 } });
    expect(collections([early], iso(fifth - 1)).risk.rows).toHaveLength(0);
    const watch = atTime(fifth);
    expect(watch).toMatchObject({ shift: false, needsAttention: false, signal: "soon", contact: { stage: "watch" } });
    expect(atTime(now - 1).version).toBe(watch.version);
    const high = atTime(now);
    expect(high).toMatchObject({ lane: "check", shift: false, needsAttention: true, signal: "fade", contact: { stage: "priority" } });
    expect(high.priority).toBeGreaterThan(watch.priority);
    const groups = marked(collections([high], iso(now)), new Map([[markKey(watch), "seen"]]));
    expect(groups.check.rows).toEqual([high]);
    expect(groups.seen.rows).toEqual([]);
    expect(groups.shift.rows).toEqual([]);
    expect(atTime(now + 23 * DAY).contact).toMatchObject({ group: "active", days: 4, stage: "priority" });
  });

  it("suppresses duplicate prompts for all viewers, even with a campaign, a local mark or a planned topic", () => {
    const lines = [...events, team(0.5), team(0.49), line(at(0.1), "bulk", "Happy weekend")];
    const due = at(0.49) + 7 * DAY;
    const paused = row(lines, { teamDate: { revision: 1, schedule: { day: "2026-04-04", purpose: "topic" } } });
    expect(paused).toMatchObject({ shift: false, reconnect: false, lastOut: iso(at(0.49)), author: "Agent", lastByMe: null,
      contact: { stage: "waiting", attempts: 1 }, nextCheck: iso(due) });
    const lists = collections([paused], iso(now));
    expect(lists.pause.rows).toEqual([paused]);
    expect([...lists.shift.rows, ...lists.risk.rows, ...lists.reconnect.rows, ...lists.soon.rows]).toHaveLength(0);
    expect(atTime(due - 1, lines).shift).toBe(false);
    expect(atTime(due, lines)).toMatchObject({ lane: "check", shift: false, reason: "repeat", contact: { stage: "priority" } });
    const second = [...lines, line(due, "out", "Welcome back")];
    expect(atTime(due, second)).toMatchObject({ shift: false, nextCheck: iso(due + 14 * DAY), contact: { attempts: 2 } });
    expect(row([...lines, fan(0, "Are you here?")])).toMatchObject({ shift: false, lane: "answer" });
    expect(row([...lines, fan(0, "Thanks")]).contact).toMatchObject({ attempts: 0, stage: "waiting" });
  });

  it("keeps the first payment, sparse contacts, same-day bursts and old history separate", () => {
    const fresh = { firstPaid: new Date(at(6)) };
    const signup = { ...fresh, lastPaid: fresh.firstPaid };
    const previous = row([team(60)], signup);
    expect(startsWithPayment(previous)).toBe(true);
    expect(teamWroteLast(previous)).toBe(false);
    const sent = row([team(60), team(1)], signup);
    expect(startsWithPayment(sent)).toBe(false);
    expect(teamWroteLast(sent)).toBe(true);
    const { quiet, paid } = teamContactGaps(now);
    const cutoff = at(30);
    const peer = { at: iso(at(1)), author: null, pageLabel: "other" };
    expect([previous, sent, { ...previous, partial: true }, { ...previous, otherContact: peer },
      { ...previous, hasChat: false }, { ...previous, historyPaused: true }].filter(paid)).toEqual([previous]);
    expect(quiet({ ...previous, lastOut: iso(cutoff) })).toBe(false);
    expect(quiet({ ...previous, lastOut: iso(cutoff - 1) })).toBe(true);
    expect(paid({ ...previous, lastPaid: iso(cutoff) })).toBe(true);
    expect(paid({ ...previous, lastPaid: iso(cutoff - 1) })).toBe(false);
    expect(row(events, fresh)).toMatchObject({ shift: false, nextCheck: iso(now + DAY), contact: { group: "new" } });
    expect(row([team(10), team(9), team(8)], fresh).contact).toMatchObject({ group: "new", attempts: 0, interval: 7 });
    expect(row([team(2)], { firstPaid: new Date(at(40)) }).contact)
      .toMatchObject({ group: "rare", attempts: 1, interval: 30 });
    const burst = [7.03, 7.02, 7.01, 7].map((n) => fan(n, "Thanks"));
    expect(row(burst)).toMatchObject({ shift: false, nextCheck: iso(now + 7 * DAY), contact: { group: "rare", days: 1 } });
    const old = pulseRow({ ...account, olderIn: new Date(at(200)), olderOut: { at: new Date(at(190)), author: "Team" } }, undefined, now);
    expect(old).toMatchObject({ shift: false, lane: "check", reconnect: false, lastOut: iso(at(190)), author: "Team", contact: { stage: "backlog" } });
    expect(row([line(at(3), "bulk", "Announcement")], fresh)).toMatchObject({ lastOut: null, nextCheck: iso(now + DAY) });
  });

  it("can schedule an archive check on an aligned OnlyFans tail, never personal outreach through a hole", () => {
    const partial = { platform: "onlyfans", accountContactability: "contactable", history: "unverified", head: new Date(at(7)) };
    const manual = row(events, partial);
    expect(manual).toMatchObject({ shift: false, partial: true, lane: "check", reason: "history", reconnect: false,
      contact: { stage: "priority" } });
    expect(row([...events, team(2)], { ...partial, head: new Date(at(2)) }))
      .toMatchObject({ lane: "hold", shift: false, nextCheck: iso(at(2) + 7 * DAY) });
    expect(row(events, { ...partial, head: new Date(at(1)) }).contact).toBeUndefined();
    expect(row(events, { ...partial, incomplete: true }).contact).toBeUndefined();
    expect(row(events, { ...partial, accountContactability: "blocked" }).reason).toBe("access");
    expect(row([...events, fan(6, "Please don't contact me")], { ...partial, head: new Date(at(6)) }).reason).toBe("boundary");
  });

  it("applies the 12-hour guard to a new series and backs off to 60 days without dropping it", () => {
    const first = [...events, team(6.5)];
    expect(row([...events, line(at(6.5) - 1, "out", "One more thing")]).contact?.attempts).toBe(0);
    expect(row(first)).toMatchObject({ shift: false, nextCheck: iso(at(6.5) + 7 * DAY) });
    const quiet = [...first];
    let last = at(6.5);
    for (const days of [7, 14, 30, 60, 60]) {
      const due = last + days * DAY;
      const waiting = atTime(due - 1, quiet);
      expect(waiting).toMatchObject({ nextCheck: iso(due), shift: false, contact: { interval: days, stage: "waiting" } });
      expect(atTime(due, quiet).lane).toBe("check");
      quiet.push(line(due, "out", "How is the new job?"));
      last = due;
    }
  });

  it("counts unique spenders once per page and separates unsigned, pending and completed attempts", () => {
    const lines = [fan(24), team(23.9), line(at(21), "bulk", "A post"), team(20), team(19.98), fan(19), fan(18.9),
      team(14), fan(11), campaign(9), team(7), team(1)];
    lines.at(-1)![2] = null;
    const person = { ...account, firstPaid: new Date(at(30)) };
    const triesOf = (one: PulseAccount) => contactTries(one, talk(lines), row(lines), now);
    const report = contactReport([triesOf(person)!], now);
    expect(report.eligible).toBe(1);
    expect(report.total).toEqual({ fans: 1, attempts: 4, replies: 2, returned: 1, pending: 1 });
    expect(report.team.find((s) => !s.name)).toMatchObject({ attempts: 1, replies: 0, pending: 1 });
    expect(report.team.find((s) => s.name === "Agent")).toMatchObject({ attempts: 3, replies: 2, returned: 1 });
    const recent = { ...person, firstPaid: new Date(at(6)) };
    expect(triesOf(recent)).toHaveLength(1);
    expect(triesOf({ ...person, history: "unverified" })).toBeNull();
  });

  it("honours a newer personal send visible on another page without changing this chat's turn", () => {
    const otherContact = { at: iso(at(2)), author: "Peer", pageLabel: "second" };
    const recent = row([...events, team(6.9)], { elsewhere: true, otherContact });
    expect(recent).toMatchObject({ shift: false, lane: "hold", reason: "elsewhere", lastOut: iso(at(6.9)), author: "Agent",
      otherContact, contact: { stage: "waiting", attempts: 1 }, nextCheck: iso(at(2) + 7 * DAY) });
    const replied = row([...events, team(6.9), fan(0, "Where are you?")], { elsewhere: true, otherContact });
    expect(replied).toMatchObject({ shift: false, lane: "check", needsAttention: true });
    expect(replied.otherContact).toBeUndefined();
    const latest = row([...events, team(0.1)], { elsewhere: true, otherContact });
    expect(latest.otherContact).toBeUndefined();
    expect(latest).toMatchObject({ shift: false, lastOut: iso(at(0.1)), author: "Agent", nextCheck: iso(at(0.1) + 14 * DAY),
      contact: { stage: "waiting", attempts: 2 } });
    expect(row([...events, team(1.95)], { otherContact })).toMatchObject({ nextCheck: iso(at(1.95) + 7 * DAY),
      contact: { attempts: 1 } });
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

  it("groups prior contact attempts by activity at the send and excludes replies to fans and recent campaigns", () => {
    const exchange = [fan(19), fan(18), fan(17), fan(16), team(15.99)];
    const replay = (events: PulseEvent[], paid = 30) => calibratePulse(
      [{ ...account, payments: [[at(paid), "tip", gross(5), false]] }], new Map([["33", talk(events)]]), now,
    ).restarts;
    const result = replay([...exchange, team(12), fan(11)]);
    expect(result?.occasional).toEqual({ attempts: 1, replies: 1, members: 1 });
    expect(result?.frequent.attempts).toBe(0);
    expect(replay([...exchange, team(12), fan(11)], 10)?.occasional.attempts).toBe(0);
    expect(replay([...exchange, campaign(15), team(12), fan(11)])?.occasional.attempts).toBe(0);
    expect(replay([...exchange.slice(0, -1), team(12), fan(11)])?.occasional.attempts).toBe(0);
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
    const rows = Array.from({ length: 43 }, (_, i) => pulseRow({ ...account, member: i + 1, gross: gross(i === 42 ? 600 : 250) },
      talk([...regular, team(6.99)]), now + DAY));
    const marks = new Map<string, Mark>([[markKey(rows[0]!), "seen"], [markKey(rows[1]!), "later"]]);
    const all = marked(collections(rows, iso(now + DAY)), marks);
    expect(all.shift.rows.length).toBe(41);
    expect(all.check.rows).toHaveLength(0);
    expect(all.seen.rows.length).toBe(1);
    expect(all.later.rows.length).toBe(1);
    expect(all.whaleRisk.rows.map((r) => r.member)).toEqual([43]);
    expect(all.shift.rows.filter((r) => filtered(r, { ...initial, tier: "Whale" }, marks))).toHaveLength(1);
    expect(matches(rows[0]!, "https://fansly.com/messages/33", false)).toBe(true);
    expect(matches(rows[0]!, "https://fansly.com/messages/33", true)).toBe(false);
  });
});
