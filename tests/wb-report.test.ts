import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  reportAt, reportContentHash, reportLineHash, reversalContentHash, wbCanonicalJson, type ReportContent, type ReportContentLine, type ReversalContent,
  type WbReportStill,
} from "@agency_hub_core/shared";

import { reportDue } from "../apps/runtime/src/services/shift-report-row.ts";
import { pack, unpack } from "../apps/runtime/src/workboard/packed.ts";

// What a report's row says changes by time alone; what a person signs is one text, whoever makes its hash.

const MINUTE = 60_000;
const at = (text: string) => new Date(`${text}+03:00`);
type Facts = Parameters<typeof reportDue>[0];

/** A report closed at five in the evening, with one of everything that has a moment of its own. */
function facts(state: "going" | "closed" | "dropped", phase: string | null, over: { board?: unknown; draft?: unknown[] } = {}): Facts {
  return {
    subject: { shift: { state, endedAt: at("2026-12-20T17:00:00") } }, handin: phase === null ? null : { phase, state: phase === "counted" ? "submitted" : "open" },
    draft: over.draft ?? [], board: over.board ?? null,
  } as unknown as Facts;
}
const board = {
  claims: [
    // A colleague's take: its notice stands for a week.
    { state: "agreed", kind: "claim", statement: "mine", answeredAt: null, silenceAt: at("2026-12-14T10:07:00") },
    { state: "owner", kind: "claim", statement: "mine", answeredAt: at("2026-12-20T12:00:00"), silenceAt: null, arbiterUntil: at("2026-12-21T02:30:10") },
  ],
  previous: [{ endedAt: at("2026-12-20T12:15:00") }],
  colleagues: [{ until: at("2026-12-20T23:59:59") }, { until: null }],
};

describe("a report's row", () => {
  it("is computed at every moment it may change at, asked at any minute of a day", () => {
    const row = facts("closed", "confirm", { board, draft: [{ rule: { waitsUntil: at("2026-12-20T21:40:00").toISOString() } }, { rule: {} }] });
    const turns = [
      // The sale stops waiting, a colleague's turn is over, midnight, Gengar's line, the notice of a take, the shift before, midnight.
      "2026-12-20T21:40:00.000", "2026-12-20T23:59:59.001", "2026-12-21T00:00:00.000", "2026-12-21T02:30:10.000", "2026-12-21T10:07:00.000", "2026-12-21T12:15:00.001",
      "2026-12-22T00:00:00.000",
    ].map(at);
    for (let ms = at("2026-12-20T21:00:30").getTime(); ms < at("2026-12-22T00:00:00").getTime(); ms += MINUTE) {
      expect(reportDue(row, new Date(ms)), new Date(ms).toISOString()).toEqual(turns.find((turn) => turn.getTime() > ms));
    }
    for (const [index, turn] of turns.slice(0, -1).entries()) expect(reportDue(row, turn)).toEqual(turns[index + 1]);
  });

  it("just closed is looked at every quarter of an hour, going every minute, counted at no time", () => {
    const now = at("2026-12-20T18:00:00");
    expect(reportDue(facts("closed", null), now)).toEqual(at("2026-12-20T18:15:00"));
    expect(reportDue(facts("going", null), now)).toEqual(at("2026-12-20T18:01:00"));
    expect(reportDue(facts("closed", "counted"), now)).toBeNull();
    expect(reportDue(facts("dropped", null), now)).toBeNull();
    // Its sales wait for nobody any more.
    expect(reportDue(facts("closed", null), at("2027-01-20T18:00:00"))).toBeNull();
  });

  it("says what the clock alone changes where it is read: Gengar is silent, the post is late", () => {
    const still = {
      report: { view: null, board: { candidate: { gengar: { state: "reading" } }, post: { late: false } } }, postDay: "2026-12-20", silentAt: at("2026-12-20T18:10:00").toISOString(),
    } as unknown as WbReportStill;
    const said = (moment: Date) => {
      const { board: shown, serverNow } = reportAt(still, null, moment);
      expect(serverNow).toBe(moment.toISOString());
      return [shown!.candidate!.gengar.state, shown!.post!.late];
    };
    expect(said(at("2026-12-20T18:09:59"))).toEqual(["reading", false]);
    expect(said(at("2026-12-20T18:10:00"))).toEqual(["silent", false]);
    expect(said(at("2026-12-21T23:59:59"))).toEqual(["silent", false]);
    expect(said(at("2026-12-22T00:00:00"))).toEqual(["silent", true]);
  });

  it("keeps moments, maps and sets, and one text whatever the order they were filled in", () => {
    const value = { at: at("2026-12-20T18:00:00"), by: new Map<number, unknown>([[10, { days: new Set(["b", "a"]) }], [9, null]]), none: undefined, list: [new Map([["x", new Date(0)]])] };
    const kept = JSON.parse(JSON.stringify(pack(value))) as ReturnType<typeof pack<typeof value>>;
    expect(unpack(kept)).toEqual({ at: value.at, by: value.by, list: value.list });
    const other = { ...value, by: new Map([...value.by].reverse()) };
    expect(wbCanonicalJson(pack(other))).toBe(wbCanonicalJson(pack(value)));
  });
});

describe("what is signed", () => {
  const line = (over: Partial<ReportContentLine> = {}): ReportContentLine =>
    ({ transactionId: 7, amountMills: 12_000, group: "mine", owner: "shift", shareWith: null, statement: null, settled: null, disputed: false, ...over });
  const content = (over: Partial<ReportContent> = {}): ReportContent => ({
    shiftId: 5, reportDate: "2026-12-20", ruleVersion: "2026-12-19.2", lines: [line({ transactionId: null, amountMills: 500 }), line(), line({ transactionId: 8 })],
    offPlatform: [{ id: 1, amountMills: 30_000, state: "pending" }, { id: 2, amountMills: 10_000, state: "confirmed" }], proposals: [{ id: 3, state: "open" }], ...over,
  });
  const sha256 = (value: unknown) => createHash("sha256").update(wbCanonicalJson(value)).digest("hex");

  it("has the hash any SHA-256 gives, whatever the length and the letters", () => {
    for (let length = 0; length < 140; length += 1) {
      const said = content({ ruleVersion: (length % 2 === 0 ? "я" : "x").repeat(length) });
      expect(reportContentHash(said)).toBe(sha256(said));
    }
    expect(reportLineHash(line())).toBe(sha256(line()));
  });

  it("is the same in any order and with whatever else a line holds, and another with any change of money", () => {
    const { lines, offPlatform } = content();
    const hash = reportContentHash(content());
    const noted = lines.map((one) => ({ ...one, note: "He came back", occurredAt: "2026-12-20T10:00:00Z" }));
    expect(reportContentHash(content({ lines: noted.reverse(), offPlatform: [...offPlatform].reverse() }))).toBe(hash);
    const others = [
      content({ lines: lines.slice(1) }), content({ reportDate: "2026-12-21" }), content({ proposals: [{ id: 3, state: "accepted" }] }),
      content({ offPlatform: [{ ...offPlatform[0]!, state: "rejected" }, offPlatform[1]!] }),
      ...([{ amountMills: 12_001 }, { shareWith: 4 }, { statement: "share" }, { settled: "owner" }, { disputed: true }, { group: "near" }, { owner: "nobody" }] as const)
        .map((change) => content({ lines: [lines[0]!, line(change), lines[2]!] })),
    ].map(reportContentHash);
    expect(new Set([hash, ...others]).size).toBe(others.length + 1);
  });

  it("is of a chargeback what may be taken back and of whom, not the words around it", () => {
    const person = { target: "person", personId: 1, potId: null, potState: null, reportDate: "2026-12-20", countedBaseMills: 40_000, maxBaseMills: 40_000, activeBaseMills: null };
    const pot = { ...person, target: "pot", personId: null, potId: 2, potState: "open", reportDate: null };
    const event: ReversalContent = { reversalId: 9, saleNetMills: 80_000, mode: "pending", targets: [person, pot] };
    const hash = reversalContentHash(event);
    const told = { ...event, fanName: "Another name", targets: [{ ...pot, potName: "Another pot" }, { ...person, quote: null }] };
    expect(reversalContentHash(told)).toBe(hash);
    const others = [
      { ...event, saleNetMills: 80_001 }, { ...event, mode: "agency" }, { ...event, targets: [person] },
      ...[{ personId: 3 }, { reportDate: "2026-12-21" }, { countedBaseMills: 40_001 }, { maxBaseMills: 39_999 }, { activeBaseMills: 40_000 }]
        .map((change) => ({ ...event, targets: [{ ...person, ...change }, pot] })),
      { ...event, targets: [person, { ...pot, potState: "closed" }] },
    ].map(reversalContentHash);
    expect(new Set([hash, ...others]).size).toBe(others.length + 1);
  });
});
