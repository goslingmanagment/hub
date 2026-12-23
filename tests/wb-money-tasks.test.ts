import { describe, expect, it } from "vitest";

import { decisionAsked, reversalAsked, saleNobodyOf } from "@agency_hub_core/shared";

// What the lists of the owner's money questions are made by, on the server and in the tab alike.

const MINUTE = 60_000;

describe("the owner's money questions", () => {
  it("a decision is asked about from the minute it speaks of, and not one before", () => {
    const from = "2026-12-14T13:00:00.000Z";
    const start = Date.parse("2026-12-14T00:00:00Z");
    const asked = Array.from({ length: 24 * 60 }, (_, minute) => new Date(start + minute * MINUTE)).filter((now) => decisionAsked(from, now));
    expect([asked[0]!.toISOString(), asked.length]).toEqual([from, 11 * 60]);
    expect(decisionAsked(null, new Date(0))).toBe(true);
  });

  it("a chargeback is found by the person it is taken back of, even when no target names them any more", () => {
    const event = { reversalId: 1, pending: false, targets: [{ target: "person", personCode: "Anna" }, { target: "pot", personCode: null }] };
    const by = (person: string, deducted: string[] = []) => reversalAsked({ event, deducted }, { state: "all", person });
    expect([by(" anna "), by("dora"), by("dora", ["DORA"])]).toEqual([true, false, true]);
    expect(reversalAsked({ event, deducted: [] }, { state: "pending" })).toBe(false);
    expect(reversalAsked({ event, deducted: [] }, { state: "decided", eventId: 2 })).toBe(false);
  });

  it("with nothing unowned the period is the Moscow day it is asked on", () => {
    expect(saleNobodyOf([], [], [], new Date("2026-12-13T21:30:00Z"))).toMatchObject({ from: "2026-12-14", to: "2026-12-14", days: [], sales: [], totalMills: 0 });
    // A day stays in the list though its sale's transaction no longer stands.
    expect(saleNobodyOf([{ day: "2026-12-10", sale: null }], [], [], new Date("2026-12-13T21:30:00Z"))).toMatchObject({ from: "2026-12-10", days: ["2026-12-10"], sales: [] });
  });
});
