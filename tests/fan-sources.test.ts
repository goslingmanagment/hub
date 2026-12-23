import { describe, expect, it } from "vitest";
import type { PulseAccount, PulseEvent, PulseTalk } from "@agency_hub_core/db";
import { pulseRow, restarts } from "../apps/runtime/src/services/fan-pulse-rules.ts";
import { sourceMembers, sourceSyncState, type ArchivedLine, type ChatspaceTabReport, type Database, type OnlineCandidateRow, type SourceMember } from "@agency_hub_core/db";
import { canTake, chatAccount, type WorkContext } from "../apps/runtime/src/services/fan-source-work.ts";
import { evidenceVersion, sourceRow } from "../apps/runtime/src/services/fan-sources.ts";

function line(ref: string, at: string, kind: ArchivedLine["kind"]): ArchivedLine {
  return { ref, at, kind, sender: kind === "hi" ? "Agent" : null, fingerprint: ref, text: "", reply: null, tipMills: null, priceMills: null, media: [], tipText: "" };
}
const started = "2026-03-16T10:00:00Z";
const later = "2026-03-16T10:03:00Z";
const closed = "2026-03-17T10:00:00Z";
function sample(): SourceMember {
  return {
    id: 21, fanId: 5, inFlight: false, pendingArchive: false, hold: null, ref: "1", name: "One", handle: "one", status: null, linked: new Date(started), walked: new Date(later),
    periods: [{ started, closed: null }], arrival: [], next: [], prior: false, multi: false, number: 12, online: null,
    messages: [line("1", "2026-01-08T12:00:00Z", "fan"), line("2", started, "bulk")],
    headAt: null, headRef: null, payments: [], reviewed: null, analysis: null, evidence: null,
  };
}

describe("source subscription and archive", () => {
  it("decodes timestamps from raw Drizzle reads before building a live card and both freshness clocks", async () => {
    const link = { binding: 1, page: 2, pageLabel: "demo", account: "studio", title: "Test", link: "123" };
    const db = (record: unknown) => ({ execute: async () => ({ rows: [record] }) }) as unknown as Database;
    const at = "2026-03-16 13:03:00.123456+03";
    const iso = "2026-03-16T10:03:00.123Z";
    const raw = { ...sample(), linked: at, walked: at, online: at, reviewed: at, headAt: at, headRef: "3" };
    const [row] = await sourceMembers(db(raw), link, []);
    expect(sourceRow(row!, 12)).toMatchObject({ linked: iso, online: iso, reviewedAt: iso, archiveBehind: true });
    const [empty] = await sourceMembers(db({ ...raw, online: null, reviewed: null, headAt: null }), link, [], raw.id);
    expect(sourceRow(empty!, 12)).toMatchObject({ online: null, reviewedAt: null, archiveBehind: false });
    const sync = await sourceSyncState(db({ complete: at, conversations: at, pending: false, checking: false }), link);
    expect(sync.complete?.toISOString()).toBe(iso);
    expect(sync.conversations?.toISOString()).toBe(iso);
  });

  it("keeps older messages visible without attributing them or a welcome to the current period", () => {
    const row = sample();
    expect(sourceRow(row, 12)).toMatchObject({ messages: 2, before: 1, incoming: 0, outgoing: 0, side: null });
    row.periods = [{ started, closed }];
    row.messages.push(line("3", started, "hi"), line("4", later, "fan"), line("5", later, "deleted"), line("6", closed, "us"));
    expect(sourceRow(row, 12)).toMatchObject({ messages: 5, before: 1, incoming: 1, outgoing: 1, firstHi: true, firstSender: "Agent", side: "fan" });
    row.periods = [];
    expect(sourceRow(row, 12)).toMatchObject({ basis: "unknown", incoming: 0, before: 0, side: null });
  });

  it("retires advice on edits, late messages, closing and payments, ignoring presence and bulk sends", () => {
    const row = sample();
    row.analysis = { title: "Test", reason: "", action: "", rank: 1, group: "reply", evidence: [] };
    row.messages.push(line("3", started, "fan"));
    row.evidence = evidenceVersion(row);
    row.online = new Date(later);
    row.messages.push(line("4", later, "bulk"));
    expect(sourceRow(row, 12)).toMatchObject({ analysisOrigin: "review", analysis: row.analysis });
    const edited = structuredClone(row);
    edited.messages[2]!.fingerprint = "edited";
    edited.messages[2]!.text = "Where do I find the gallery?";
    expect(sourceRow(edited, 12)).toMatchObject({ analysisOrigin: "automatic", analysis: { group: "reply", evidence: [{ ref: "3" }] } });
    expect(sourceRow({ ...row, messages: [...row.messages, line("5", later, "us")] }, 12))
      .toMatchObject({ analysisOrigin: "automatic", analysis: { group: "rest", rank: 0 }, waitingSince: null });
    expect(sourceRow({ ...row, periods: [{ started, closed }] }, 12))
      .toMatchObject({ analysisOrigin: "automatic", analysis: { group: "end", rank: 0 } });
    row.payments.push({ at: later, netMills: 3150, tip: true }, { at: later, netMills: -300, tip: false });
    expect(sourceRow(row, 12)).toMatchObject({ netMills: 2850, payments: 1, analysisOrigin: "automatic", analysis: { rank: 0 } });
  });

  it("finds the outstanding question across clarifications and broadcasts without exposing the transcript", () => {
    const row = sample();
    const question = { ...line("4", later, "fan"), text: "What is the price for a printed edition?" };
    row.messages.push(line("3", started, "hi"), question, line("5", later, "bulk"),
      { ...line("6", closed, "fan"), text: "In a larger size" }, line("7", closed, "service"));
    const review = sourceRow(row, 12);
    expect(review).toMatchObject({ waitingSince: later, lastIn: closed, side: "fan", analysisOrigin: "automatic",
      analysis: { group: "reply", evidence: [{ ref: "4" }, { ref: "6" }] } });
    expect(JSON.stringify(review)).not.toContain(question.text);
    question.kind = "deleted";
    expect(sourceRow(row, 12)).toMatchObject({ waitingSince: closed, analysis: { rank: 0 } });
    row.periods.push({ started: "2026-03-19T10:00:00Z", closed: null });
    expect(sourceRow(row, 12)).toMatchObject({ waitingSince: null, analysis: { group: "first", evidence: [] } });
  });

  it("keeps a closed exchange, authorship doubts, opt-outs and restricted chats out of the reply queue", () => {
    const row = sample();
    row.messages.push({ ...line("3", later, "fan"), text: "Is this really you?" });
    expect(sourceRow(row, 12).analysis).toMatchObject({ group: "check", rank: 0 });
    row.messages.push({ ...line("4", later, "fan"), text: "Okay I'll stop bothering you" });
    expect(sourceRow(row, 12).analysis).toMatchObject({ group: "rest", rank: 0 });
    row.messages.push(line("5", later, "us"), { ...line("6", later, "fan"), text: "Please don’t message me. OK?" });
    expect(sourceRow(row, 12).analysis).toMatchObject({ group: "rest", rank: 0, evidence: [{ ref: "6" }] });
    row.status = "unavailable";
    expect(sourceRow(row, 12).analysis).toMatchObject({ group: "tech", rank: 0 });
  });

  it("holds the previous review until an observed chat head reaches the archive, and keeps it for a broadcast", () => {
    const row = sample();
    row.analysis = { title: "Test", reason: "", action: "", rank: 1, group: "reply", evidence: [] };
    row.messages.push({ ...line("3", started, "fan"), text: "How much?" });
    row.evidence = evidenceVersion(row);
    row.headAt = new Date(later);
    row.headRef = "4";
    expect(sourceRow(row, 12)).toMatchObject({ archiveBehind: true, waitingSince: null, analysis: { group: "tech", rank: 0 } });
    row.messages.push(line("4", later, "bulk"));
    expect(sourceRow(row, 12)).toMatchObject({ archiveBehind: false, analysisOrigin: "review", analysis: row.analysis });
    row.messages.at(-1)!.kind = "us";
    expect(sourceRow(row, 12)).toMatchObject({ archiveBehind: false, analysisOrigin: "automatic", side: "us", analysis: { rank: 0 } });
  });

  it("separates a request for a recommendation from an in-person handoff or a session needing context", () => {
    const row = sample();
    row.messages.push(line("3", started, "hi"), { ...line("4", later, "fan"), text: "Can you recommend one" });
    expect(sourceRow(row, 12).analysis).toMatchObject({ group: "reply", evidence: [{ ref: "4" }] });
    row.messages.push({ ...line("5", later, "fan"), text: "Do you offer video calls?" }, line("6", later, "us"));
    expect(sourceRow(row, 12).analysis?.rank).toEqual(0);
    row.payments.push({ at: later, netMills: 3150, tip: true });
    expect(sourceRow(row, 12).analysis).toMatchObject({ group: "check", evidence: [{ ref: "5" }, { ref: "6" }] });
    row.messages.at(-1)!.priceMills = 2500;
    expect(sourceRow(row, 12).analysis).toMatchObject({ group: "rest", rank: 0 });
    row.messages.push({ ...line("7", later, "fan"), text: "Could I deliver my gift in person?" }, line("8", later, "us"));
    expect(sourceRow(row, 12).analysis).toMatchObject({ group: "lead", evidence: [{ ref: "7" }] });
    row.messages.push({ ...line("9", later, "fan"), text: "Please leave me alone" });
    expect(sourceRow(row, 12).analysis?.rank).toEqual(0);
  });

  it("checks a tip caption, and picks up a later personal answer without an editorial import", () => {
    const row = sample();
    row.messages.push({ ...line("3", later, "fan"), tipMills: 1500, tipText: "For the prints" });
    expect(sourceRow(row, 12).analysis).toMatchObject({ group: "check", rank: 10, evidence: [{ ref: "3" }] });
    row.messages.push(line("4", closed, "us"));
    expect(sourceRow(row, 12)).toMatchObject({ side: "us", analysis: { group: "rest", rank: 0 }, waitingSince: null });
  });
});

const now = new Date("2026-03-25T21:12:00Z");
function boardRow(row: SourceMember, overrides: Partial<OnlineCandidateRow> = {}, ctx: Partial<WorkContext> = {}) {
  const candidate: OnlineCandidateRow = {
    fanId: row.fanId, fanRef: row.ref, conversationRef: row.ref, username: row.handle, displayName: row.name,
    alias: null, seenAt: null, seenSource: null, contactability: null, probeResolved: null,
    isSubscriber: true, isFollower: false, subscriptionExpiresAt: null, publicFound: null,
    lifetimeGrossMills: 0, last30GrossMills: 0, lastFanMessageAt: null, anyFanMessageAt: null, answeredAt: null,
    personalAt: null, messageCount: 0, subscribedAt: new Date(started), subscriptionEndsAt: null,
    autoRenew: null, lastAttributionAt: null, lastSentAttemptAt: null, lastTransactionAt: null,
    followerSince: null, mark: null, ...overrides,
  };
  return sourceRow(row, 12, { now, user: 7, others: null, candidate, ...ctx });
}

describe("source contact queue", () => {
  it("counts unique coverage on the Moscow day only from archived sends, keeping a Hi separate from a personal follow-up", () => {
    const row = sample();
    const beforeMidnight = "2026-03-25T20:59:59Z";
    const afterMidnight = "2026-03-25T21:00:00Z";
    row.messages.push({ ...line("3", beforeMidnight, "hi"), author: 7 },
      { ...line("4", afterMidnight, "bulk"), author: 7 });
    expect(boardRow(row)).toMatchObject({ work: { kind: "wait" }, outgoing: 1, personal: 0, lastHi: true, today: false, mineToday: false });
    row.messages.push({ ...line("5", afterMidnight, "us"), author: 8, sender: "Eight" });
    expect(boardRow(row)).toMatchObject({ personal: 1, today: true, mineToday: false, lastSender: "Eight" });
    row.messages.push({ ...line("6", now.toISOString(), "us"), author: 7, sender: "Seven" });
    expect(boardRow(row)).toMatchObject({ personal: 2, today: true, mineToday: true, lastSender: "Seven", work: { reason: "recent" } });
  });

  it("reserves only an unchanged conversation, even after a broadcast, without turning a click into a send", () => {
    const row = sample();
    const first = boardRow(row);
    expect(first.work.kind).toBe("first");
    row.hold = { revision: 1, version: first.version, action: "open", by: "Seven", user: 7, until: new Date(+now + 600_000).toISOString() };
    row.messages.push(line("3", closed, "bulk"));
    const mine = boardRow(row);
    expect(mine).toMatchObject({ work: { hold: { mine: true } }, outgoing: 0, today: false, mineToday: false });
    for (const action of ["open", "release", "later"] as const) {
      expect(canTake(mine.work, action)).toBe(true);
      expect(canTake(boardRow(row, {}, { user: 8 }).work, action)).toBe(false);
    }
    row.hold.action = "later";
    expect(canTake(boardRow(row).work, "open")).toBe(false);
    expect(boardRow(row, {}, { now: new Date(row.hold.until) }).work).toMatchObject({ revision: 1, hold: null });
    row.messages.push({ ...line("4", now.toISOString(), "fan"), text: "Which set would you recommend?" });
    row.hold.action = "open";
    expect(canTake(boardRow(row, {}, { user: 8 }).work, "open")).toBe(false);
    row.hold.action = "later";
    const replied = boardRow(row, { lastSentAttemptAt: new Date(later) }, { user: 8 });
    expect(replied.work).toMatchObject({ kind: "reply", hold: null, revision: 1 });
    expect(canTake(replied.work, "open")).toBe(true);
    expect(canTake(replied.work, "release")).toBe(false);
    row.messages.push(line("5", now.toISOString(), "us"));
    expect(boardRow(row)).toMatchObject({ today: true, work: { kind: "wait" }, waitingSince: null });
  });

  it("holds back a missing archive entry, a live handoff, a recent outreach and repeated manual attempts", () => {
    const row = sample();
    row.messages.push(line("3", later, "hi"));
    expect(boardRow(row).work).toMatchObject({ kind: "follow", reason: "after_hi" });
    expect(boardRow({ ...row, headAt: now, headRef: "4" }).work.reason).toBe("catching_up");
    expect(boardRow({ ...row, pendingArchive: true })).toMatchObject({ archiveBehind: true, work: { reason: "catching_up" } });
    expect(boardRow({ ...row, inFlight: true }).work.reason).toBe("busy");
    expect(boardRow(row, {}, { others: { names: ["Eight"], lastSentAt: now } }).work).toMatchObject({ reason: "busy", colleague: "Eight" });
    expect(boardRow(row, { lastSentAttemptAt: new Date(closed) }).work.reason).toBe("attempt");
    row.messages.push(line("4", "2026-03-19T13:00:00Z", "us"));
    expect(boardRow(row).work).toMatchObject({ kind: "wait", reason: "attempt", until: "2026-04-09T13:00:00.000Z" });
    expect(boardRow(row, {}, { now: new Date("2026-04-09T13:00:00Z") }).work.reason).toBe("quiet");
  });

  it("does not override a prior stop request, live restriction or dismissal with a review or a new subscription", () => {
    const row = sample();
    expect(boardRow(row, { isSubscriber: false }).work.kind).toBe("stop");
    expect(boardRow(row, { probeResolved: false }).work.reason).toBe("restricted");
    expect(boardRow(row, { mark: { at: now, action: "dismissed", by: null } }).work.reason).toBe("dismissed");
    row.messages[0]!.text = "Please don’t message me";
    row.analysis = { title: "Test", reason: "", action: "", rank: 1, group: "reply", evidence: [] };
    row.evidence = evidenceVersion(row);
    expect(boardRow(row).work.reason).toBe("opt_out");
    row.periods.push({ started: later, closed: null });
    expect(canTake(boardRow(row).work, "open")).toBe(false);
  });

  it("requires a fresh, unique server account and matching bindings before exposing a chat link", () => {
    const account = { pageLabel: "studio", hostAccountId: "123", covered: true, since: started };
    const report: ChatspaceTabReport = { userId: 7, instanceId: "test", reportedAt: now, extensionVersion: "1",
      route: "/", accounts: [account], socket: null };
    const target = (fields: Partial<ChatspaceTabReport>, bindings = {}) => chatAccount("studio", { ...report, ...fields }, bindings, +now);
    expect(target({})).toBe("123");
    expect(target({ reportedAt: new Date(later) })).toBeNull();
    expect(target({ reportedAt: new Date(NaN) })).toBeNull();
    expect(target({ accounts: [{ ...account, subscribed: false }] })).toBeNull();
    expect(target({ accounts: [account, { ...account, hostAccountId: "456" }] })).toBeNull();
    expect(target({ accounts: [account, { ...account, pageLabel: "other" }] })).toBeNull();
    expect(target({}, { "onlymonster:123": "other" })).toBeNull();
    expect(target({}, { "onlymonster:456": "studio" })).toBeNull();
  });
});

describe("spender review windows", () => {
  const hour = 3_600_000;
  const day = hour * 24;
  const now = Date.parse("2026-04-10T12:00Z");
  const account: PulseAccount = {
    platform: "fansly", accountProbeResolved: true, accountProbeAt: new Date(now), accountMissSince: null,
    publicFound: null, publicCheckedAt: null, accountContactability: null, member: 1, ref: "11",
    name: "One", handle: null, rank: 1, total: 1, legacy: false, service: false, award: false,
    gross: "600000", subscribed: true, seen: null, conversation: "22", visible: true, history: "complete",
    head: null, unavailable: false, incomplete: false, queue: null, lastTask: null, held: false,
    dispatched: false, reversal: false, custom: false, elsewhere: false, lastPaid: null, paidDays: [], lastTip: null,
  };
  const incoming = (at: number): PulseEvent => [at, "in", null, false, false, false, false, false];
  const sent = (at: number, question = false, paid = false, who: string | null = "A"): PulseEvent =>
    [at, "out", who, question, paid, false, false, false];
  const talk = (gap: number): PulseTalk => ({
    conversation: "22", partial: false, last: new Date(now - gap + hour), incoming: ["hello"],
    events: [...[3, 2, 1, 0].map((n) => incoming(now - gap - n * day)), sent(now - gap + hour)],
  });

  it("keeps the spend tiers but waits five full days from the team reply for every active conversation", () => {
    const recent = talk(2 * day + hour);
    const fifth = now + 3 * day;
    const seventh = fifth + 2 * day;
    const reviewAt = new Date(fifth).toISOString();
    expect(pulseRow({ ...account, gross: "249999" }, recent, now)).toMatchObject({ important: false, reviewAt, lane: "wait" });
    expect(pulseRow({ ...account, gross: "250000" }, recent, now)).toMatchObject({ important: true, reviewAt, lane: "wait" });
    expect(pulseRow(account, recent, fifth - 1)).toMatchObject({ lane: "wait", nextCheck: reviewAt, shift: false });
    expect(pulseRow(account, recent, fifth)).toMatchObject({ contact: { stage: "watch" }, reconnect: false, reviewAt });
    expect(pulseRow({ ...account, gross: "599999" }, recent, seventh)).toMatchObject({ lane: "return", needsAttention: true });
    expect(pulseRow(account, recent, seventh)).toMatchObject({ lane: "personal", needsAttention: true });
    expect(pulseRow({ ...account, firstPaid: new Date(now - day), lastPaid: new Date(now - day) }, recent, now))
      .toMatchObject({ reason: "paid", nextCheck: new Date(now + 6 * day).toISOString() });
  });

  it("invalidates earlier advice when there is a hold, fresh dispatch, payment concern, peer contact or a pending question", () => {
    const regular = talk(4 * day);
    const base = pulseRow(account, regular, now);
    for (const change of [{ held: true }, { dispatched: true }, { lastTask: new Date(now - hour) },
      { custom: true }, { elsewhere: true }, { reversal: true }, { incomplete: true }, { unavailable: true },
      { queue: { by: "A", mine: true, name: "pending", leased: false } }]) {
      const updated = pulseRow({ ...account, ...change }, regular, now);
      expect(["hold", "check", "archive"]).toContain(updated.lane);
      expect(updated.version).not.toBe(base.version);
    }
    const asked = { ...regular, events: [...regular.events.slice(0, -1), sent(now - 4 * day + hour, true)] };
    expect(pulseRow(account, asked, now)).toMatchObject({ lane: "hold", reason: "question" });
    expect(pulseRow(account, { ...asked, events: [...asked.events, sent(now - 3 * day, true)] }, now).reason).toBe("repeat");
    expect(pulseRow(account, { ...regular, incoming: ["Please stop messaging me"] }, now).reason).toBe("boundary");
    expect(pulseRow(account, { ...regular, events: [...regular.events, incoming(now - hour)] }, now).lane).toBe("answer");
  });

  it("never credits a second reminder, a paid opener, competing sender or an incomplete reply window", () => {
    const first = incoming(now - 8 * day);
    const open = sent(now - 4 * day);
    const reply = incoming(now - 3 * day);
    expect(restarts([first, open, reply], now)).toEqual({ restarts: 1, answered: 1 });
    expect(restarts([first, open], now)).toEqual({ restarts: 1, answered: 0 });
    for (const events of [
      [first, sent(now - 6 * day, false, true), open, reply],
      [first, open, sent(now - 4 * day + hour, false, false, "B"), reply],
      [first, open, sent(now - 4 * day + 7 * hour), reply],
      [first, sent(now - 3 * hour), incoming(now - hour)],
    ]) expect(restarts(events, now)).toEqual({ restarts: 0, answered: 0 });
  });
});
