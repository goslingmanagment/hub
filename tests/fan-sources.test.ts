import { describe, expect, it } from "vitest";
import { sourceMembers, sourceSyncState, type ArchivedLine, type Database, type SourceMember } from "@agency_hub_core/db";
import { evidenceVersion, sourceRow } from "../apps/runtime/src/services/fan-sources.ts";

function line(ref: string, at: string, kind: ArchivedLine["kind"]): ArchivedLine {
  return { ref, at, kind, sender: kind === "hi" ? "Agent" : null, fingerprint: ref, text: "", reply: null, tipMills: null, priceMills: null, media: [], tipText: "" };
}
const started = "2026-03-16T10:00:00Z";
const later = "2026-03-16T10:03:00Z";
const closed = "2026-03-17T10:00:00Z";
function sample(): SourceMember {
  return {
    id: 21, ref: "1", name: "One", handle: "one", status: null, linked: new Date(started), walked: new Date(later),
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
