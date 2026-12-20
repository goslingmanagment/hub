import { describe, expect, it } from "vitest";
import type { ArchivedLine, SourceMember } from "@agency_hub_core/db";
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
    payments: [], reviewed: null, analysis: null, evidence: null,
  };
}

describe("source subscription and archive", () => {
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
    expect(sourceRow(row, 12).analysis).toEqual(row.analysis);
    const edited = structuredClone(row);
    edited.messages[2]!.fingerprint = "edited";
    expect(sourceRow(edited, 12).analysis).toBeNull();
    expect(sourceRow({ ...row, messages: [...row.messages, line("5", later, "us")] }, 12).analysis).toBeNull();
    expect(sourceRow({ ...row, periods: [{ started, closed }] }, 12).analysis).toBeNull();
    row.payments.push({ at: later, netMills: 3150, tip: true }, { at: later, netMills: -300, tip: false });
    expect(sourceRow(row, 12)).toMatchObject({ netMills: 2850, payments: 1, analysis: null });
  });
});
