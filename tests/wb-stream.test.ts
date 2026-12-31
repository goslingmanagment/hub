import { describe, expect, it } from "vitest";

import type { WbChangedRow } from "@agency_hub_core/db";
import {
  accountShiftJournalBuilder, accountShiftNumbersBuilder, customOrdersBoardBuilder, parseWbNeed, teamJournalNumbersBuilder, shiftReportCurrentBuilder, wbBuild, wbLostBetween, WbRowSet, wbNeedQueries, wbNeedText, WB_KIND_LANES, WB_NEEDS_TEXT_MAX, type WbKindName, type WbNeed,
  type WbViewer, type WireRow,
} from "@agency_hub_core/shared";

import { narrowNeeds, tierNeeds } from "../apps/runtime/src/workboard/depths.ts";
import { wbRightsOf } from "../apps/runtime/src/workboard/reader.ts";
import { changeFor } from "../apps/runtime/src/workboard/stream.ts";

// What the stream of Workboard's rows says to whom, and how the parts are named; the door itself is wb-stream.integration.

const viewer = (input: Partial<WbViewer> = {}): WbViewer => ({
  userId: 2, role: "chatter", ownLogins: new Set([2, 3]), personId: 20, owner: false, pages: new Set([10, 11]), assignedPages: new Set([10]), chatPages: new Set([10]),
  customsPages: new Set([10, 11]), reportUsers: new Set([2, 3]), ledPages: new Set(), cardLogins: new Set(), sourceBindings: new Set(), teamPages: new Set(),
  teamLogins: new Set(), relatedPages: new Map(), ...input,
});
const OWNER = viewer({ userId: 1, role: "owner", owner: true, pages: null, assignedPages: null, chatPages: null, customsPages: null, sourceBindings: null, reportUsers: new Set([1, 2, 3]) });

const row = (input: Partial<WbChangedRow> = {}): WbChangedRow => ({
  kind: "page", key: "10", pageId: 10, userId: null, day: null, rev: 7, lane: "work", deleted: false, gone: null, audience: { pages: [10] },
  doc: { model: {} }, ownerDoc: null, ...input,
});
/** «Whoever saw it before may not any longer»: the audience it had, and the one it has now. */
const gone = (before: number[], now: number[] | null): WbChangedRow =>
  ({ ...row({ key: "page:10", audience: { pages: before }, doc: null }), kind: "gone" as WbKindName, gone: { kind: "page", key: "10", audience: now === null ? null : { pages: now } } });

const DEL = { k: "page", i: "10", r: 7, del: 1 };

describe("what a changed row is to a reader", () => {
  const all = new Set<WbKindName>(["page"]);
  const told = (changed: WbChangedRow, one: WbViewer, only: readonly WbNeed[] | null = null, kinds = all) => changeFor(changed, { viewer: one, only }, kinds);

  it("the row itself for whoever sees it, nothing for anybody else, a deletion for whoever saw it", () => {
    expect(told(row(), viewer())).toMatchObject({ k: "page", i: "10", r: 7, x: {} });
    expect(told(row({ audience: { pages: [12] } }), viewer())).toBeNull();
    expect(told(row({ deleted: true }), viewer())).toEqual(DEL);
    expect(told(row({ deleted: true, audience: { pages: [12] } }), viewer())).toBeNull();
    // A kind that is not served now: its rows are not there for anyone.
    expect(told(row(), OWNER, null, new Set())).toBeNull();
  });

  it("a row that left for another reader is taken from those who lost it alone, and its key is told to nobody else", () => {
    expect(told(gone([10], [12]), viewer())).toEqual(DEL);
    expect(told(gone([10], [10, 12]), viewer())).toBeNull();
    expect(told(gone([13], [12]), viewer())).toBeNull();
    expect(told(gone([10], [12]), OWNER)).toBeNull();
    // Deleted since: whoever saw it before it narrowed hears of it here, the others by its own tombstone.
    expect(told(gone([10], null), viewer())).toEqual(DEL);
  });

  it("beside a chat only the parts given there, and a row that left them is gone", () => {
    expect(told(row(), viewer(), [{ kind: "sale" }])).toBeNull();
    expect(told(row(), viewer(), [{ kind: "page", keys: ["11"] }])).toBeNull();
    expect(told(row(), viewer(), [{ kind: "page", keys: ["10"] }])).toMatchObject({ x: {} });
    const lately: WbNeed[] = [{ kind: "page", users: [2], days: { from: "2026-12-20", to: "2026-12-24" } }];
    expect(told(row({ userId: 2, day: "2026-12-24" }), viewer(), lately)).toMatchObject({ x: {} });
    expect(told(row({ userId: 2, day: "2026-12-19" }), viewer(), lately)).toEqual(DEL);
    expect(told(row({ userId: 4, day: "2026-12-24" }), viewer(), lately)).toEqual(DEL);
  });
});

describe("what a reader lost", () => {
  it("is named when it can be, and everything when it cannot", () => {
    expect(wbLostBetween(viewer(), viewer({ pages: new Set([10, 11, 12]), reportUsers: new Set([2, 3, 4]) }))).toEqual([]);
    expect(wbLostBetween(viewer(), viewer({ pages: new Set([10]), customsPages: new Set([10]) }))).toEqual([{ pages: [11] }]);
    // The page stays, its conversations do not: rather too much than too little.
    expect(wbLostBetween(viewer(), viewer({ chatPages: new Set() }))).toEqual([{ pages: [10] }]);
    expect(wbLostBetween(viewer(), viewer({ assignedPages: new Set() }))).toEqual([{ pages: [10] }]);
    expect(wbLostBetween(viewer(), viewer({ reportUsers: new Set([2]), ownLogins: new Set([2]) }))).toEqual([{ users: [3] }]);
    expect(wbLostBetween(viewer({ sourceBindings: new Set([30]) }), viewer())).toEqual([{ kinds: ["source", "sourceFan", "sourceSync", "sourceView"] }]);
    const everything = [{ kinds: expect.arrayContaining(["page"]) as unknown }];
    expect(wbLostBetween(OWNER, viewer({ userId: 1 }))).toEqual(everything);
    expect(wbLostBetween(viewer({ customsPages: null }), viewer())).toEqual(everything);
    expect(wbLostBetween(viewer({ ledPages: new Set([10]) }), viewer())).toEqual(everything);
    expect(wbLostBetween(viewer({ cardLogins: new Set([2, 5]) }), viewer({ cardLogins: new Set([2]) }))).toEqual([{ users: [5] }]);
    expect(wbLostBetween(viewer({ cardLogins: new Set([2, 5]) }), viewer())).toEqual(everything);
    expect(wbLostBetween(viewer(), viewer({ personId: null }))).toEqual(everything);
    expect(wbLostBetween(viewer(), null)).toEqual(everything);
    // One of the two teams they led: the page is still theirs to read, whom they lead there is not.
    expect(wbLostBetween(viewer({ ledPages: new Set([10, 11]) }), viewer({ ledPages: new Set([10]) }))).toEqual([{ pages: [11] }]);
  });

  it("changes the print of the rights, and so does a kind that is served now", () => {
    const print = wbRightsOf(viewer(), ["page"]);
    expect(wbRightsOf(viewer({ pages: new Set([11, 10]) }), ["page"])).toBe(print);
    expect(new Set([print, wbRightsOf(viewer({ pages: new Set([10]) }), ["page"]), wbRightsOf(viewer(), ["page", "sale"])]).size).toBe(3);
  });
});

describe("the parts", () => {
  const NOW = new Date("2026-12-24T21:30:00Z"); // The 25th in Moscow.
  const serving = (filledFrom: string) => ({ filledFrom });
  const kinds = new Map((Object.keys(WB_KIND_LANES) as WbKindName[]).map((kind) => [kind, serving(kind === "sale" ? "2026-12-10" : "2026-09-01")]));

  it("a tab holds from the start cover a month without a hole, two for whoever leads", () => {
    const whole = (one: WbViewer) => {
      const set = new WbRowSet();
      set.load(tierNeeds(one, kinds, NOW), []);
      return (kind: WbKindName, from: string, to = "2026-12-31") => set.read(kind, { days: { from, to } }) !== null;
    };
    const [hers, his] = [whole(viewer()), whole(viewer({ ledPages: new Set([10]) }))];
    expect([hers("shift", "2026-11-25"), hers("shift", "2026-11-24")]).toEqual([true, false]);
    expect([his("shift", "2026-10-17"), his("shift", "2026-10-16")]).toEqual([true, false]);
    // No further back than its rows go, or the part would be one Hub does not have.
    expect([hers("sale", "2026-12-10"), hers("sale", "2026-12-09")]).toEqual([true, false]);
    expect(tierNeeds(viewer(), new Map([["sale", serving("2026-12-24")]]), NOW)).toEqual([{ kind: "sale", days: { from: "2026-12-24", to: "9999-12-31" } }]);
  });

  it("answers the team's week and a person's largest calendar month from a reader's first tier", () => {
    const one = viewer({ teamPages: new Set([10]) });
    const rows = new WbRowSet();
    rows.load(tierNeeds(one, kinds, NOW, true), []);
    expect(wbBuild(teamJournalNumbersBuilder, rows, {}, one, NOW).ok).toBe(true);
    expect(wbBuild(accountShiftNumbersBuilder, rows, { days: 31 }, one, NOW).ok).toBe(true);
  });

  it.each([30, 31])("has a personal %i-day journal after the background walk, including sales credited later", (days) => {
    const one = viewer();
    const rows = new WbRowSet();
    const since = new Map(kinds).set("sale", serving("2026-09-01"));
    rows.load(tierNeeds(one, since, NOW, true), [
      { k: "ledgerPay", i: "mirrored", r: 1, x: { mirrored: { from: "2026-09-01", to: "2026-12-25" } } },
      { k: "reportCard", i: "s", u: 2, d: "2026-12-25", r: 1, x: { userIds: [2, 3], enabledSince: null } },
      { k: "dayPage", i: "rule", r: 1, x: {
        is: "rule", ruleFrom: "2026-11-09", knownSince: null,
        logins: [2, 3].map((userId) => ({ userId, username: String(userId), personId: 20, displayName: null, firstAt: null })),
      } },
    ] as WireRow[]);
    const journal = wbBuild(accountShiftJournalBuilder, rows, { days, alone: true }, one, NOW);
    expect(journal).toMatchObject({ ok: true, value: expect.any(Object) });
    // The part needed for the previous month's credits is only the reader's own work.
    expect(rows.read("work", { users: [4], days: { from: "2026-11-04", to: "2026-11-07" } })).toBeNull();
  });

  it("holds the team's recent details, of colleagues' reports only the last days' cards", () => {
    const of = (kind: WbKindName, one: WbViewer) => {
      const set = new WbRowSet();
      set.load(tierNeeds(one, new Map([[kind, serving("2000-01-01")]]), NOW), []);
      return (from: string, users?: number[]) => set.read(kind, { days: { from, to: "2026-12-31" }, ...(users && { users }) }) !== null;
    };
    const cards = of("reportCard", viewer());
    expect([cards("2026-12-23"), cards("2026-12-22")]).toEqual([true, false]);
    expect([cards("2026-11-25", [2, 3]), cards("2026-11-24", [2, 3]), cards("2026-12-22", [4])]).toEqual([true, false, false]);
    const led = of("reportCard", viewer({ ledPages: new Set([10]) }));
    expect([led("2026-10-17"), led("2026-10-16")]).toEqual([true, false]);
    expect(tierNeeds(viewer({ owner: true }), kinds, NOW).filter(({ kind }) => kind === "report" || kind === "customDetail")).toEqual([]);
    const quality = of("shiftQuality", viewer());
    expect([quality("2026-12-10"), quality("2026-12-09"), quality("2026-11-22", [2, 3])]).toEqual([true, false, true]);
    expect(of("shiftQuality", viewer({ ledPages: new Set([10]) }))("2026-10-17")).toBe(true);
  });

  it("beside a chat are what the frame's screens are made of, and no other kind", () => {
    const needs = narrowNeeds(viewer(), NOW);
    expect(needs.map(({ kind }) => kind)).toEqual(["page", "sourceHealth", "customBoard", "custom", "finding", "reportCard", "report", "ledgerPay", "ledgerReport"]);
    // «Отчёт» opens the shift that waits for them, whenever in the week it was.
    const startedAt = "2026-12-18T15:00:00Z";
    const theirs = { userIds: [2, 3], enabledSince: "2026-11-01T00:00:00Z" };
    const report = {
      is: "report", ...theirs, postDay: "2026-12-18", silentAt: null, takeable: [], ownBefore: [],
      report: { shift: { id: 9, startedAt }, view: null, board: null }, own: { contentHash: null, lineHashes: {} },
    };
    const card = { ...theirs, item: null, card: null, own: { shift: { shiftId: 9, startedAt, ongoing: false, phase: "confirm" }, arriving: null } };
    const reports = new WbRowSet();
    reports.load(needs, [["report", report], ["reportCard", card]].map(([k, x]) => ({ k, i: "9", r: 1, u: 3, d: "2026-12-18", x }) as unknown as WireRow));
    expect(wbBuild(shiftReportCurrentBuilder, reports, {}, viewer(), NOW)).toMatchObject({ ok: true, value: { report: { shift: { id: 9 } } } });
    const board = { k: "customBoard", i: "board", r: 1, x: { readerAt: null, nightlyAt: null, name: null, pages: [], leads: { check: [], shoot: [] }, agents: {} } } as WireRow;
    const set = new WbRowSet();
    set.load(needs, [board]);
    expect(wbBuild(customOrdersBoardBuilder, set, {}, viewer(), NOW)).toMatchObject({ ok: true });
  });

  it("are named in an address and read back the same", () => {
    const needs: WbNeed[] = [
      { kind: "page" }, { kind: "sale", days: { from: "2026-12-01", to: "9999-12-31" }, pages: [3, 7] }, { kind: "shift", users: [] },
      { kind: "report", keys: ["812", "a:b", "2:2026-12-22T10:05", "x;y=1,2&%"] },
    ];
    expect(needs.map((need) => parseWbNeed(wbNeedText(need)))).toEqual(needs);
    for (const bad of ["", "nonsense", "page;", "page;x=1", "page;pages=a", "page;pages=1;pages=2", "page;keys=,", "page;kind=sale", "sale;days=2026-12-31..2026-12-01", "sale;days=2026-02-30..2026-03-01", "constructor"]) {
      expect(parseWbNeed(bad), bad).toBeNull();
    }
  });

  it("go in as many requests as the address holds, each key once", () => {
    const keys = Array.from({ length: 900 }, (_, index) => `${index}:2026-12-22T10:05`);
    const queries = wbNeedQueries([{ kind: "shift", keys }, { kind: "page" }]);
    expect(queries.length).toBeGreaterThan(1);
    for (const texts of queries) expect(new URLSearchParams(texts.map((text) => ["need", text])).toString().length).toBeLessThan(WB_NEEDS_TEXT_MAX * 1.2);
    const asked = queries.flat().map((text) => parseWbNeed(text)!);
    expect(asked.flatMap((need) => need.keys ?? [])).toEqual(keys);
    expect(asked).toContainEqual({ kind: "page" });
  });
});
