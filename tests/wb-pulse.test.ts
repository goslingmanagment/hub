import { describe, expect, it, vi } from "vitest";

import {
  pulseBusyPagesAt, pulseChatAt, pulseContactsAt, pulseOperationAt, type ContactFragment, type PulseChat, type PulseFacts, type PulseMember, type PulseSentEvent,
} from "@agency_hub_core/db";
import { millsFromDollars, pulseAccessAt, pulsePriority, pulseQueuesOf, pulseRecentConversation, wbCanonicalJson, type WbPulseDoc, type WbViewer } from "@agency_hub_core/shared";

import { DAY, HOUR, midnightOf } from "../apps/runtime/src/services/fan-pulse-metrics.ts";
import { readTalks } from "../apps/runtime/src/services/fan-pulse-read.ts";
import type { WbInput } from "../apps/runtime/src/workboard/kind.ts";
import { pageKind } from "../apps/runtime/src/workboard/kinds/page.ts";
import { fanAnswersAt, fanRowOf, pulseKind, type FanReading } from "../apps/runtime/src/workboard/kinds/pulse.ts";
import { pulseRow } from "./helpers/pulse-rule.ts";

// A fan of «Пульс» is one row for everybody: it has to turn by itself at every threshold of the rule, and to give each
// reader what the rule says to THEM — of the pages open to them, of their own messages, of the task in their hand.

const MINUTE = 60_000;
const at = (text: string) => Date.parse(`2026-12-${text}+03:00`);
const NOW = at("10T07:03:30");
const [ANNA, ANNA_TOO, BOB, LENA] = [7, 17, 8, 9];
const HANDS = [[ANNA, ANNA_TOO], [BOB]];

const member: PulseMember = {
  member: 1, ref: "501", name: "Fan", handle: "fan", platform: "fansly", rank: 0, legacy: false, service: false, award: false,
  gross: String(millsFromDollars(700)), firstPaid: new Date(NOW - 300 * DAY), lastPaid: new Date(NOW - 40 * DAY), lastTip: null, payments: [], priorGross: "0",
};
const quiet: PulseFacts = {
  member: 1, platform: "fansly", accountProbeAt: new Date(NOW - DAY), accountMissSince: null, accountProbeResolved: true, accountContactability: null,
  publicCheckedAt: null, publicFound: null, subscribed: true, seen: null, conversation: "33", visible: true, history: "complete", head: null,
  unavailable: false, missingTimes: [], reversal: false, custom: false, assessment: null, teamDate: null, lastSend: null, quarantinedUntil: null,
  unheld: [], leasedUntil: null, heldUntil: null, sending: false, outreachAt: null, queue: null, peers: [], peerWeeks: [], contacts: [],
};
const said = (moment: number, kind: PulseSentEvent[1], text: string, sender: number | null = null, until?: number): PulseSentEvent =>
  [moment, kind, sender === null ? null : `person ${sender}`, text.includes("?"), false, false, false, false, false, sender, text, until];
const fan = (moment: number, text = "A thought") => said(moment, "in", text);
const team = (moment: number, sender: number | null = ANNA, text = "I remember") => said(moment, "out", text, sender);
/** Two weeks of a conversation, the fan's last word six days before `last`'s own hour. */
const talked = (last: number) => [9, 8, 7, 6, 5, 4, 3, 2, 1, 0].map((n) => fan(last - n * DAY));

const reading = (events: PulseSentEvent[], facts: Partial<PulseFacts> = {}, more: Partial<FanReading> = {}): FanReading => {
  const chat: PulseChat | undefined = events.length === 0 ? undefined
    : { conversation: "33", events, last: new Date(events.at(-1)![0]), first: new Date(events[0]![0]), partial: false };
  return {
    member, facts: { ...quiet, head: chat?.last ?? null, ...facts }, task: { lastTask: null, confirmation: null, similarPostAt: null },
    chat, olderIn: null, olderOut: null, last: null, tail: undefined, ...more,
  };
};

/** Each has a threshold of its own today: when, as the row has to name it. */
const cases: Record<string, { one: FanReading; turns: string[] }> = {
  "the pause here, day after day": { one: reading(talked(at("05T12:30:00"))), turns: ["10T12:30:00", "11T00:00:00"] },
  "a colleague's lease, then the task is Bob's": {
    one: reading([...talked(at("08T12:00:00")), team(at("08T13:00:00"))], {
      queue: { name: "Goal", leaseUntil: at("10T13:07:20"), lease: { login: ANNA, by: "Anna" }, assignee: { login: BOB, by: "Bob" } },
    }),
    turns: ["10T13:07:20", "11T00:00:00"],
  },
  "a chat not to be trusted, a hold after it, a send nobody has seen": {
    one: reading([...talked(at("09T20:00:00"))], { quarantinedUntil: at("10T09:11:12"), heldUntil: at("10T20:40:05"), unheld: [["m1", at("08T11:22:33")]] }),
    turns: ["10T11:22:33", "10T20:40:05", "11T00:00:00"],
  },
  "a talk on one page that ends today, the team's older words on two": {
    one: reading([...talked(at("01T10:00:00")), team(at("01T11:00:00"))], {
      peers: [[2, at("03T15:20:00")]], contacts: [[3, at("03T18:00:00"), null, "mia-3"], [2, at("03T15:20:00"), "Bob", "mia-2"]],
    }),
    turns: ["10T15:20:00", "10T18:00:00", "11T00:00:00"],
  },
  "the last words roll off the tail as a sibling retry comes due": {
    one: reading([fan(NOW - 175 * DAY + 3 * HOUR + 10_000), team(NOW - 175 * DAY + 5 * HOUR + 10_000)], { contacts: [[2, NOW - 60 * DAY + 8 * HOUR + 10_000, "Bob", "mia-2"]] }),
    turns: [],
  },
  "a topic a day old, a text no longer kept": {
    one: reading([...talked(at("04T12:00:00")), team(at("04T13:00:00")), said(at("05T09:00:00"), "in", "I walk the dog, I have an exam tomorrow", null, at("10T16:00:00"))], {
      assessment: {
        at: at("09T18:30:00") / 1000, incoming: at("05T09:00:00") / 1000, outgoing: at("04T13:00:00") / 1000, disposition: "back", caution: null, guarded: false,
        scope: "normal", kind: "topic", intent: "conversation", ack: null, checkpoint: { at: at("09T18:30:00") / 1000, prior: "skip", outcome: "care" },
      },
    }),
    turns: [],
  },
};

describe("a fan's row", () => {
  it("keeps a second retry on its original date when the first one leaves the chat tail", async () => {
    const sent = NOW - 60 * DAY;
    const first = NOW - 195 * DAY;
    const initial = reading([team(first), team(sent, null)], {}, {
      olderIn: new Date(NOW - 210 * DAY), member: { ...member, lastPaid: new Date(NOW - 210 * DAY) },
    });
    const around = { hands: HANDS, live: new Set<string>() };
    const expected = { shift: false, nextCheck: new Date(NOW).toISOString(), contact: { attempts: 2, interval: 60 } };
    expect(fanAnswersAt(initial, around, sent).fan).toMatchObject(expected);
    expect(fanAnswersAt(initial, around, NOW - 1).fan).toMatchObject(expected);

    // The same old attempt must be available on a clean read without taking over the last sender.
    const tail = reading([team(sent, null)]).chat!;
    const execute = vi.fn().mockResolvedValueOnce({ rows: [tail] })
      .mockResolvedValueOnce({ rows: [{ conversation: "33", at: initial.olderIn }] })
      .mockResolvedValueOnce({ rows: [{ conversation: "33", at: new Date(first), author: "Earlier" }] });
    const { olderOut } = await readTalks({ execute }, 1, ["33"], [], { asOf: new Date(NOW - 1) }, new Set(["33"]));
    const fresh = { ...initial, chat: tail, olderOut: olderOut[0] ?? null };
    expect(fanAnswersAt(fresh, around, NOW - 1).fan).toMatchObject({ ...expected, author: null });
    expect(fanAnswersAt(fresh, around, NOW).fan).toMatchObject({
      shift: false, lane: "check", reconnect: false, nextCheck: expected.nextCheck, contact: { stage: "backlog", attempts: 2 },
    });
  });

  it("does not restore attempts before a reply, before payment or beyond the history available at the last send", () => {
    const sent = NOW - 25 * DAY;
    const prior = NOW - 183 * DAY;
    const count = (reply: number, paid: number, at: number) => {
      const one = reading([team(sent)], {}, {
        olderIn: new Date(reply), olderOut: { at: new Date(at), author: "Earlier" },
        member: { ...member, firstPaid: new Date(paid), lastPaid: new Date(paid) },
      });
      return fanAnswersAt(one, { hands: HANDS, live: new Set() }, NOW).fan.contact?.attempts;
    };
    const old = NOW - 240 * DAY;
    expect(count(old, old, prior)).toBe(2);
    expect(count(prior + DAY, old, prior)).toBe(1);
    expect(count(old, prior + DAY, prior)).toBe(1);
    expect(count(old, old, sent - 176 * DAY)).toBe(1);
  });

  it("keeps a visible sibling attempt through the deadline without exposing it to a restricted reader", () => {
    const sent = NOW - 60 * DAY;
    const at = (here: number, there: number, pages: number[], time: number) => {
      const one = reading([team(here)], { contacts: [[2, there, "Other", "peer"]] }, {
        olderIn: new Date(NOW - 230 * DAY), member: { ...member, lastPaid: new Date(NOW - 230 * DAY) },
      });
      const stored = fanRowOf(1, one, { hands: HANDS, live: new Set() }, new Date(time));
      const viewer = { userId: LENA, relatedPages: new Map([[1, new Set(pages)]]) } as unknown as WbViewer;
      return pulseKind.forViewer(stored as never, viewer) as WbPulseDoc;
    };
    const first = sent - 40 * DAY;
    const due = new Date(NOW).toISOString();
    expect(at(sent, sent - 61 * DAY, [1, 2], NOW)).toMatchObject({ contact: { attempts: 1, interval: 30 } });
    expect(at(sent, first, [1, 2], NOW - 1)).toMatchObject({ shift: false, nextCheck: due, contact: { attempts: 2 } });
    expect(at(first, sent, [1, 2], NOW)).toMatchObject({ lane: "check", shift: false, nextCheck: due, otherContact: { author: "Other" } });
    expect(at(first, sent, [1, 2], NOW + DAY)).toMatchObject({ lane: "check", shift: false, nextCheck: due });
    expect(at(first, sent, [1], NOW - 1)).toMatchObject({ shift: false, nextCheck: null, contact: null, otherContact: null });
    expect(at(first, sent, [1], NOW)).toMatchObject({ lane: "check", shift: false, otherContact: null });
  });

  it("keeps a manual check and its reading mark when the last personal message ages out of the recent filter", () => {
    const due = NOW + 21 * MINUTE + 123;
    const one = reading([fan(NOW - 6 * DAY), team(due - DAY), said(NOW - HOUR, "bulk", "Announcement")], { custom: true });
    const get = (t: number) => fanRowOf(1, one, { hands: HANDS, live: new Set() }, new Date(t));
    const before = get(NOW);
    expect(before.doc.fan).toMatchObject({ shift: false, lane: "check", reason: "order" });
    expect(pulseRecentConversation(before.doc.fan!, due - 1)).toBe(true);
    const returned = get(due).doc.fan;
    expect(pulseRecentConversation(returned!, due)).toBe(false);
    expect(returned).toMatchObject({ shift: false, lane: "check", reason: "order" });
    expect(returned?.version).toBe(before.doc.fan?.version);
  });

  it("wakes at the exact end of a repeat pause even if the fan has been quiet for 90 days", () => {
    const due = NOW + 37 * MINUTE + 123;
    const one = reading([fan(due - 105 * DAY), team(due - 30 * DAY)], {}, {
      member: { ...member, lastPaid: new Date(due - 105 * DAY) },
    });
    const get = (t: number) => fanRowOf(1, one, { hands: HANDS, live: new Set() }, new Date(t));
    const before = get(due - 1);
    expect(before.doc.fan).toMatchObject({ shift: false, nextCheck: new Date(due).toISOString() });
    expect(before.dueAt).toEqual(new Date(due));
    expect(get(due).doc.fan).toMatchObject({ shift: false, lane: "check", reconnect: false, contact: { stage: "backlog" } });
  });

  const withEvidence = (older: ContactFragment[]): NonNullable<FanReading["evidence"]> => ({
    older, lookback: [], entries: [], extended: undefined, branches: [],
  });

  it("wakes when a related topic drops below the score threshold on the exact day", () => {
    const due = NOW + 2 * MINUTE;
    const evidence = withEvidence([
      ["meal", due - 56 * DAY, "fan", null, "I cook pasta", 0, null],
      ["exam", NOW - DAY, "fan", null, "I have an exam", 0, null],
    ]);
    const one = reading([fan(NOW - DAY)], {}, { evidence });
    const read = (t: number) => fanRowOf(1, one, { hands: HANDS, live: new Set() }, new Date(t));
    const before = read(due - 1);
    expect(before.doc.reading?.signal.related?.[0]?.ref).toBe("meal");
    expect(read(due).doc.reading?.signal.related).toBeUndefined();
    expect(before.dueAt).toEqual(new Date(due));
  });

  it("revisits a topic when its evidence expires despite no change to the exchange count", () => {
    const boundary = NOW + 5 * MINUTE;
    const evidence = withEvidence([["exam", boundary - 16 * DAY, "fan", null, "I have an exam", 0, null]]);
    const one = reading([fan(NOW - 2 * DAY)], {}, { evidence });
    const read = (t: number) => fanRowOf(1, one, { hands: HANDS, live: new Set() }, new Date(t));
    const atEdge = read(boundary);
    const after = read(boundary + 1);
    expect(atEdge.doc.reading?.signal.topic?.ref).toBe("exam");
    expect(after.doc.reading?.signal.topic).toBeUndefined();
    expect(atEdge.doc.reading?.signal.exchanges).toEqual(after.doc.reading?.signal.exchanges);
    expect(read(NOW).dueAt).toEqual(new Date(boundary + 1));
  });

  it("expires the exchange count when an old line leaves the window without a new message", () => {
    const around = { hands: HANDS, live: new Set<string>() };
    const boundary = NOW + 4 * MINUTE;
    const evidence = withEvidence([
      ["expired", NOW - 91 * DAY, "fan", null, "Old line", 0, null],
      ["first", boundary - 90 * DAY, "fan", null, "First line", 0, null],
      ["second", boundary + HOUR - 90 * DAY, "fan", null, "Another line", 0, null],
    ]);
    const one = reading([fan(NOW - 2 * DAY)], {}, { evidence });
    const read = (t: number) => fanRowOf(1, one, around, new Date(t));
    const atEdge = read(boundary);
    const after = read(boundary + 1);
    expect(atEdge.doc.reading?.signal.exchanges?.fanTexts).toBe(2);
    expect(after.doc.reading?.signal.exchanges?.fanTexts).toBe(1);
    expect(after.doc.reading!.signal.signature).not.toBe(atEdge.doc.reading!.signal.signature);
    expect(read(NOW).dueAt).toEqual(new Date(boundary + 1));
    expect(atEdge.dueAt).toEqual(new Date(boundary + 1));
    expect(after.dueAt).toEqual(new Date(boundary + HOUR + 1));

    const leaseUntil = NOW + MINUTE;
    const leased = reading([...talked(at("08T12:00:00")), team(at("08T13:00:00"))], {
      queue: { name: "Goal", leaseUntil, lease: { login: ANNA, by: "Anna" }, assignee: { login: BOB, by: "Bob" } },
    }, { evidence });
    expect(fanRowOf(1, leased, around, new Date(NOW)).dueAt).toEqual(new Date(leaseUntil));
    expect(fanRowOf(1, leased, around, new Date(leaseUntil)).dueAt).toEqual(new Date(boundary + 1));
  });

  it("reads beyond a busy chat's short tail before declaring a gap or omitting its contacts", async () => {
    const tail = reading([fan(NOW - DAY), team(NOW - HOUR)]).chat!;
    const clipped = { ...tail, partial: true };
    const longer = reading([fan(NOW - 38 * DAY), team(NOW - 10 * DAY), fan(NOW - 9 * DAY), ...tail.events]).chat!;
    const around = { hands: HANDS, live: new Set<string>() };
    const doc = (chat: PulseChat) => fanRowOf(1, reading(tail.events, {}, { chat }), around, new Date(NOW)).doc!;
    expect(doc(clipped)).toMatchObject({ fan: { reason: "history" }, tally: { contacts: null } });

    const execute = vi.fn().mockResolvedValueOnce({ rows: [clipped] }).mockResolvedValueOnce({ rows: [longer] });
    const { talks } = await readTalks({ execute }, 1, ["33"], [], { asOf: new Date(NOW) }, new Set(["33"]));
    const restored = doc(talks[0]!);
    expect(restored.fan?.reason).not.toBe("history");
    expect(restored.fan?.reconnect).toBe(false);
    expect(restored.tally.contacts).toEqual([{ by: "person 7", came: "reply" }]);
  });

  it("counts the three days of silence before the first Moscow day, including the exact boundary", async () => {
    const start = midnightOf(NOW) - 33 * DAY;
    for (const delta of [0, 1]) {
      const clipped = { ...reading([fan(start + delta), team(NOW - HOUR)]).chat!, partial: true };
      const execute = vi.fn().mockResolvedValue({ rows: [clipped] });
      await readTalks({ execute }, 1, ["33"], [], { asOf: new Date(NOW) }, new Set(["33"]));
      expect(execute).toHaveBeenCalledTimes(delta ? 2 : 1);
    }
  });

  it("recovers dialogue evidence beyond the report horizon without replacing the original chat for the report", async () => {
    const tail = reading([fan(NOW - 44 * DAY), team(NOW - HOUR)]).chat!;
    const clipped = { ...tail, partial: true };
    const full = reading([fan(NOW - 57 * DAY), ...tail.events]).chat!;
    const execute = vi.fn().mockResolvedValueOnce({ rows: [clipped] }).mockResolvedValueOnce({ rows: [full] });
    const { talks, extended } = await readTalks({ execute }, 1, ["33"], [], { asOf: new Date(NOW) }, new Set(["33"]), "dialogues");
    expect(talks).toEqual([clipped]);
    expect(extended.get("33")).toEqual(full);
  });

  it("keeps a real gap and bounds the second read even if the longer tail is still short", async () => {
    const clipped = { ...reading([fan(NOW - DAY), team(NOW - HOUR)]).chat!, partial: true };
    for (const complete of [false, true]) {
      const execute = vi.fn().mockResolvedValue({ rows: [clipped] });
      const { talks } = await readTalks({ execute }, 1, ["33"], [], { asOf: new Date(NOW) }, new Set(complete ? ["33"] : []));
      expect(talks).toEqual([clipped]);
      expect(execute).toHaveBeenCalledTimes(complete ? 2 : 1);
    }
  });

  it("updates presence separately without turning a missed profile into contact or obscuring a fresh inbound", () => {
    const around = { hands: HANDS, live: new Set<string>() };
    const seen = new Date(NOW - MINUTE).toISOString();
    const missing = { accountProbeResolved: false, accountMissSince: new Date(NOW - DAY) };
    const old = fanAnswersAt(reading([fan(NOW - 2 * DAY)], missing), around, NOW).fan;
    expect(old.access?.signal).toBeNull();
    expect(pulseAccessAt(old.access, seen, NOW)).toMatchObject({ signal: "online", signalAt: seen });
    const fresh = fanAnswersAt(reading([fan(NOW - HOUR)], missing), around, NOW).fan;
    expect(pulseAccessAt(fresh.access, seen, NOW)?.signal).toBe("message");
    expect(pulseQueuesOf(fresh, NOW)).toEqual(["other", "access"]);
  });

  it.each(Object.entries(cases))("is right at every minute of a day: %s", (_name, { one, turns }) => {
    const around = { hands: HANDS, live: new Set<string>() };
    const answer = (ms: number) => wbCanonicalJson(fanAnswersAt(one, around, ms));
    const due = (ms: number) => fanRowOf(1, one, around, new Date(ms)).dueAt!.getTime();
    let row = { answer: answer(NOW), due: due(NOW) };
    const found: string[] = [];
    for (let ms = NOW; ms <= NOW + DAY; ms += MINUTE) {
      const now = answer(ms);
      if (row.due <= ms) {
        if (now !== row.answer) found.push(new Date(row.due + 3 * HOUR).toISOString().slice(8, 16));
        row = { answer: now, due: due(ms) };
      }
      expect(now, new Date(ms).toISOString()).toBe(row.answer);
    }
    // What the page's calibration takes of the fan moves at midnight alone, though the chat's tail loses its end all day.
    const taken = new Map<string, string>();
    for (let ms = NOW; ms <= NOW + DAY; ms += HOUR) {
      const read = { ...one, chat: (one.chat && pulseChatAt(one.chat, ms)) ?? undefined };
      const share = JSON.stringify(fanRowOf(1, read, around, new Date(ms)).doc.tally.share);
      const day = `${ms < at("11T00:00:00")} ${fanAnswersAt(read, around, ms).whole}`;
      expect(share, new Date(ms).toISOString()).toBe(taken.get(day) ?? share);
      taken.set(day, share);
    }
    // To the minute: a threshold nobody names is found to half of one.
    for (const turn of turns) expect(found).toContain(turn.slice(0, 8));
  });

  const viewers: Record<string, { own: number[]; pages: number[] }> = {
    "every page": { own: [LENA], pages: [1, 2, 3] },
    "this page alone": { own: [LENA], pages: [1] },
    "this one and the third": { own: [LENA], pages: [1, 3] },
    "Anna's other login": { own: [ANNA_TOO, ANNA], pages: [1] },
    "Bob, on every page": { own: [BOB], pages: [1, 2, 3] },
  };

  it.each(Object.entries(viewers))("says to %s what today's rule says to them", (_name, { own, pages }) => {
    const viewer = { userId: own[0]!, relatedPages: new Map([[1, new Set(pages)]]) } as unknown as WbViewer;
    const open = new Set(pages.filter((page) => page !== 1));
    for (const [name, { one }] of Object.entries(cases)) {
      for (const now of [NOW, NOW + 9 * HOUR]) {
        const { facts } = one;
        const logins = new Set(own);
        const chat = one.chat && pulseChatAt(one.chat, now);
        const before = (kind: string) => (chat?.events.some((event) => event[1] === kind) ? undefined : one.chat?.events.findLast((event) => event[1] === kind));
        const [olderIn, olderOut] = [before("in"), before("out")];
        const ruled = pulseRow({
          ...one.member, rank: 1, ...one.task, olderIn: olderIn ? new Date(olderIn[0]) : null, olderOut: olderOut ? { at: new Date(olderOut[0]), author: olderOut[2] } : null,
          ...pulseOperationAt(facts, now, {
            logins, elsewhere: pulseBusyPagesAt(facts, now).some((page) => open.has(page)),
            otherContact: pulseContactsAt(facts, now).find(({ page }) => open.has(page))?.contact ?? null,
          }),
        }, chat ?? undefined, now, logins);
        const stored = fanRowOf(1, one, { hands: HANDS, live: new Set() }, new Date(now));
        const { score, last, contact, otherContact, ...fan } = pulseKind.forViewer(stored as never, viewer) as WbPulseDoc;
        const read = { ...fan, contact: contact ?? undefined, otherContact: otherContact ?? undefined, rank: 1, seenAt: null, priority: pulsePriority({ score, ...fan, contact, otherContact }, null, now) };
        expect(last).toBeNull();
        expect(read, `${name} at ${new Date(now).toISOString()}`).toEqual(ruled);
        // The other pages are named to whoever has them open.
        const told = JSON.stringify(read);
        for (const page of [2, 3]) if (!open.has(page)) expect(told).not.toContain(`mia-${page}`);
      }
    }
  });
});

describe("a face", () => {
  const KEY = "a".repeat(32);
  const stored = (one: FanReading) => (fanRowOf(1, one, { hands: [], live: new Set() }, new Date(NOW)).doc.fan as { account: string; avatar?: string });

  it("is in the row while the page sees the account, and no longer", () => {
    const events = talked(at("05T12:30:00"));
    const faced = (facts: Partial<PulseFacts> = {}, more: Partial<PulseMember> = {}) => stored(reading(events, facts, { member: { ...member, avatar: KEY, ...more } }));
    expect(faced()).toMatchObject({ account: "seen", avatar: KEY });
    expect("avatar" in stored(reading(events))).toBe(false);
    expect("avatar" in faced({}, { avatar: null })).toBe(false);
    for (const facts of [{ accountProbeResolved: false, accountMissSince: new Date(NOW - 5 * DAY) }, { accountProbeAt: null, accountProbeResolved: null }]) {
      const hidden = faced(facts);
      expect(hidden.account).not.toBe("seen");
      expect(hidden).not.toHaveProperty("avatar");
    }
    expect(faced({}, { legacy: true })).not.toHaveProperty("avatar");
  });

  it("moves its own row alone: a page's own avatar none of its fans, a fan's no page", async () => {
    const mark = { id: 1n, src: "avatars", op: "U" as const, rowId: 1, userId: null, ref2: null, at: null, markedAt: new Date(NOW) };
    const page = { ...mark, pageId: 5, ref: null };
    const fanOf = { ...mark, pageId: null, ref: "501" };
    const keysOf = ({ inputs }: { inputs: readonly WbInput[] }) =>
      inputs.flatMap((input) => (input.table === "avatars" ? [input.keysOf as (marks: unknown[], db: unknown, now: Date) => Promise<string[]>] : []))[0]!;
    const execute = vi.fn(async () => ({ rows: [{ key: "1:501" }] }));
    expect(await keysOf(pulseKind)([page], { execute }, new Date(NOW))).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    await keysOf(pulseKind)([page, fanOf], { execute }, new Date(NOW));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await keysOf(pageKind)([page, fanOf], { execute }, new Date(NOW))).toEqual(["5"]);
  });
});
