import { describe, expect, it } from "vitest";

import type { ArchivedLine, FanReachRow, SourceMember } from "@agency_hub_core/db";
import { sourceNumbers, wbCanonicalJson } from "@agency_hub_core/shared";

import { evidenceVersion, sourceFanOf } from "../apps/runtime/src/services/fan-source-rows.ts";
import { sourceHealthOf, type SourceHealthFacts } from "../apps/runtime/src/workboard/kinds/sourceHealth.ts";

// What time alone changes in the rows of «Источники»: whose turn a member is, which the row's `dueAt` has to name exactly,
// and whether a page's messages come. Who is talking to the fan ends by the clock too: wb-source.integration.test.ts.

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const start = Date.parse("2026-03-25T08:03:30Z");
const after = (ms: number) => new Date(start + ms);

const line = (ref: string, at: number, kind: ArchivedLine["kind"], author: number | null = null): ArchivedLine => ({
  ref, at: after(at).toISOString(), kind, sender: null, author, fingerprint: ref, text: "", reply: null, tipMills: null, priceMills: null, media: [], tipText: "",
});
const member = (over: Partial<SourceMember>): SourceMember => ({
  id: 21, fanId: 5, ref: "1", name: "One", handle: "one", status: null, linked: after(-240 * HOUR), walked: after(0), online: null,
  periods: [{ started: after(-240 * HOUR).toISOString(), closed: null }], arrival: [], next: [], prior: false, multi: false, number: null,
  messages: [], headAt: null, headRef: null, payments: [], reviewed: null, analysis: null, evidence: null,
  sending: false, busyUntil: null, awaitedUntil: null, laterAt: null, hold: null, ...over,
});
const reach: FanReachRow = { fanId: 5, contactability: null, probeResolved: null, isSubscriber: true, lastAttributionAt: null, lastSentAttemptAt: null, mark: null };

/** The day minute by minute, computed only when the row said it would change: the reasons and the moments of the turns. */
function day(row: SourceMember, over: Partial<FanReachRow> = {}, online: Date | null = null) {
  const read = (now: Date) => sourceFanOf(row, { now, reach: { ...reach, ...over }, online, authors: [] });
  let stored = read(after(0));
  const turns: string[] = [stored.fan.work.reason];
  for (let ms = 0; ms <= 24 * HOUR; ms += MINUTE) {
    const now = after(ms);
    const fresh = read(now);
    if (stored.dueAt !== null && stored.dueAt <= now) {
      turns.push(`${stored.dueAt.toISOString().slice(11, 19)} ${fresh.fan.work.reason}${fresh.fan.work.hold ? ` ${fresh.fan.work.hold.action}` : ""}${fresh.fan.today ? " today" : ""}`);
      stored = fresh;
    }
    expect(wbCanonicalJson(fresh.fan), now.toISOString()).toBe(wbCanonicalJson(stored.fan));
  }
  return turns;
}

describe("a member of a source", () => {
  it("is right at every minute of a day, computed only when it said it would change", () => {
    const asked = [{ ...line("3", -72 * HOUR, "fan"), text: "What is the price for a printed edition?" }];
    // Sent and not in the archive yet, then a colleague's lease, then their hold for later.
    const waiting = member({ messages: asked, awaitedUntil: after(25 * SECOND), busyUntil: after(2 * HOUR) });
    waiting.hold = { revision: 1, version: evidenceVersion(waiting), user: 7, by: "Seven", action: "later", until: after(5 * HOUR).toISOString() };
    expect(day(waiting)).toEqual(["catching_up", "08:03:55 busy", "10:03:30 incoming later", "13:03:30 incoming"]);
    // Written to today: the day is Moscow's. The cooldown of an attempt ends by itself.
    expect(day(member({ messages: [line("4", -HOUR, "us", 7)] }), { lastSentAttemptAt: after(-21 * 24 * HOUR + 14 * HOUR) }))
      .toEqual(["attempt", "21:00:00 attempt", "22:03:30 recent"]);
    // Two days after «Hi» to one who was seen online since, five to one who was not.
    const greeted = member({ messages: [line("3", -45 * HOUR, "hi")] });
    expect(day(greeted, {}, after(-HOUR))).toEqual(["recent", "11:03:30 after_hi"]);
    expect(day(greeted)).toEqual(["recent"]);
  });

  it("keeps the number once shown: the reviewed ones have theirs, the rest follow by the order of membership", () => {
    const some = [{ id: 40, number: null }, { id: 12, number: 7 }, { id: 31, number: null }, { id: 10, number: 2 }];
    expect([...sourceNumbers(some)].sort(([left], [right]) => left - right)).toEqual([[10, 2], [12, 7], [31, 8], [40, 9]]);
    expect(sourceNumbers([...some, { id: 55, number: null }]).get(40)).toBe(9);
  });
});

describe("whether a page's messages come", () => {
  const fansly: SourceHealthFacts = {
    platform: "fansly", collected: true, paused: false, held: false, step: "ready", downSince: null, ownerStopped: false, halted: false, heardAt: after(0),
    bufferHalted: false, bufferAgeMs: null, connected: false, authStatus: null, authChangedAt: null, webhookWaitsSince: null, archiveWaitsSince: null,
  };
  const onlyfans: SourceHealthFacts = { ...fansly, platform: "onlyfans", collected: false, step: null, heardAt: null, connected: true };
  /** Every five seconds for ten minutes: the answers one after another, with the second each began. */
  const course = (facts: SourceHealthFacts) => {
    const seen: [number, string][] = [];
    for (let ms = 0; ms <= 10 * MINUTE; ms += 5 * SECOND) {
      const { state, reason, since } = sourceHealthOf(facts, after(ms));
      const said = [state, reason, since].filter(Boolean).join(" ");
      if (seen.at(-1)?.[1] !== said) seen.push([ms / SECOND, said]);
    }
    return seen;
  };
  const minute = "2026-03-25T08:03:00.000Z";

  it("is told from the last word of the socket, and changes with the state alone", () => {
    expect(course(fansly)).toEqual([[0, "live"], [65, "delayed socket_down"], [305, `stopped socket_down ${minute}`]]);
    // The socket speaks to the browser, and Hub does not take what it says.
    expect(course({ ...fansly, bufferHalted: true })[1]).toEqual([65, "delayed socket_ahead"]);
    // A restart is a delay; one that does not come back is a stop, however lately it was heard.
    expect(course({ ...fansly, step: "starting", downSince: after(-MINUTE), heardAt: after(9 * MINUTE) }))
      .toEqual([[0, "delayed browser_off"], [245, "stopped browser_off 2026-03-25T08:12:00.000Z"]]);
    expect(course({ ...fansly, held: true })).toEqual([[0, `stopped hold ${minute}`]]);
    for (const off of [{ collected: false }, { step: null }, { ownerStopped: true }, { halted: true }]) {
      expect(course({ ...fansly, ...off })).toEqual([[0, `stopped browser_off ${minute}`]]);
    }
  });

  it("is told of OnlyFans from the oldest event still on its way", () => {
    expect(course(onlyfans)).toEqual([[0, "live"]]);
    const waits = [[0, "live"], [20, "delayed of_backlog"], [305, `stopped of_backlog ${minute}`]];
    expect(course({ ...onlyfans, webhookWaitsSince: after(0) })).toEqual(waits);
    expect(course({ ...onlyfans, webhookWaitsSince: after(HOUR), archiveWaitsSince: after(0) })).toEqual(waits);
    expect(course({ ...onlyfans, authStatus: "authentication_failed", authChangedAt: after(0) })).toEqual([[0, `stopped of_paused ${minute}`]]);
    expect(course({ ...onlyfans, connected: false })).toEqual([[0, "stopped of_paused"]]);
  });
});
