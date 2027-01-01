import { describe, expect, it } from "vitest";

import type { WbChangedRow } from "@agency_hub_core/db";
import {
  accountShiftJournalBuilder, accountShiftNumbersBuilder, customOrderBuilder, customOrdersBoardBuilder, ownStatsFromRows, parseWbNeed, teamJournalNumbersBuilder, teamShiftSalesBuilder, shiftReportCurrentBuilder, wbBuild, wbLostBetween, WbRowSet, wbNeedQueries, wbNeedText, WB_KIND_LANES, WB_NEEDS_TEXT_MAX, type WbKindName, type WbNeed,
  type WbViewer, type WireRow,
} from "@agency_hub_core/shared";

import { narrowNeeds, tierNeeds } from "../apps/runtime/src/workboard/depths.ts";
import { pulseKind } from "../apps/runtime/src/workboard/kinds/pulse.ts";
import { saleKind } from "../apps/runtime/src/workboard/kinds/sale.ts";
import type { WbMoment } from "../apps/runtime/src/workboard/moment.ts";
import { readPortion } from "../apps/runtime/src/workboard/portions.ts";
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
  it.each([false, true])("sends a former page's share without its fan, journal=%s", (journal) => {
    const fan = { ref: "42", displayName: "Example", username: "example", alias: null };
    const sale = row({
      kind: "sale", audience: { pages: [10], logins: [3] },
      doc: { fan, at: "2026-12-11T00:00:00Z", home: { kind: "shift", shares: [{ userId: 3, mills: 42, workRef: null }] },
        reports: [], claims: [], decision: null, reversal: { own: [], others: { fanName: fan.displayName } } },
    });
    const read = (one: WbViewer) => changeFor(sale, { viewer: one, only: null, journal }, new Set(["sale"]));
    expect(read(viewer())).toMatchObject({ x: { fan: { ref: "42" } } });
    const mine = read(viewer({ pages: new Set(), assignedPages: new Set() })) as WireRow<"sale">;
    expect(mine.x.home?.shares[0]?.mills).toBe(42);
    expect(mine.x.fan).toBeNull();
    if (!journal) {
      expect(mine.x).toMatchObject({ reversal: { fanName: null } });
      expect(read(viewer())).toMatchObject({ x: { reversal: { fanName: fan.displayName } } });
    }
    expect(read(viewer({ pages: new Set(), assignedPages: new Set(), ownLogins: new Set([5]) }))).toBeNull();
  });

  it("uses the same versioned Pulse source for a roster and its details, cutting it again for each viewer", async () => {
    const fan = {
      key: "10:1", stamp: "7:a", kind: "pulse", rev: "7", page_id: "10", user_id: null, day: null,
      audience: { pages: [10] }, owner_doc: null,
      doc: {
        fan: { member: 1 },
        patch: { base: { mine: false }, own: [{ logins: [2], value: { mine: true } }], beside: null },
        reading: {
          signal: { lines: [] }, entries: [],
          branches: [{ page: 11, pageLabel: "other", at: "2026-12-01T00:00:00Z", side: "fan" }],
        },
      },
    };
    let reads = 0;
    const db = { execute: async () => { reads++; return { rows: [structuredClone(fan)] }; } } as never;
    const read = async (one: WbViewer, roster = false, pulseThrough?: number) => {
      reads = 0;
      const kinds = new Map([["pulse", { schema: pulseKind.schema, filledFrom: "2026-01-01" }]]);
      return readPortion(db, { viewer: one, only: null }, { kinds, epoch: "1.1" } as unknown as WbMoment,
        { needs: [{ kind: "pulse", pages: [10] }], after: null }, undefined, { db, roster, pulseThrough });
    };
    expect((await read(viewer(), true)).rows[0]?.x).toEqual({ member: 1, mine: true, reading: null });
    expect(reads).toBe(2);
    expect((await read(OWNER)).rows[0]?.x).toMatchObject({ mine: false, reading: { branches: [{ pageLabel: "other" }] } });
    expect(reads).toBe(1);
    expect((await read(viewer(), false, 7)).readings).toMatchObject([{ i: "10:1", r: 7, reading: { branches: [] } }]);
    expect(reads).toBe(1);
    expect((await read(viewer({ pages: new Set(), assignedPages: new Set(), chatPages: new Set() }))).rows).toEqual([]);
    fan.doc.reading.branches = [];
    fan.stamp = "7:refresh";
    expect((await read(OWNER)).rows[0]?.x).toMatchObject({ reading: { branches: [] } });
    expect(reads).toBe(2);
  });

  it("uses a sale document again only at its recorded version and cuts it for every new reader", async () => {
    const sale = {
      key: "9", stamp: "7:a" as string | null, kind: "sale", rev: "7", page_id: "10", user_id: null, day: null,
      audience: { pages: [10], logins: [3] }, owner_doc: { pot: { held: true } },
      doc: { fan: { ref: "42" }, netMills: 42, home: { kind: "shift", shares: [{ userId: 3, mills: 42 }] },
        reports: [], claims: [], decision: null, reversal: null },
    };
    let exists = true;
    let reads = 0;
    const db = { execute: async () => { reads++; return { rows: exists ? [structuredClone(sale)] : [] }; } } as never;
    const read = async (one: WbViewer, epoch = "1.1", journal = false) => {
      reads = 0;
      const kinds = new Map([["sale", { schema: saleKind.schema, filledFrom: "2026-01-01" }]]);
      const { rows } = await readPortion(db, { viewer: one, only: null, journal }, { kinds, epoch } as unknown as WbMoment,
        { needs: [{ kind: "sale" }], after: null }, undefined, { db });
      return rows[0];
    };
    expect(await read(OWNER)).toMatchObject({ x: { fan: { ref: "42" }, pot: { held: true } } });
    expect(reads).toBe(2);
    const former = viewer({ pages: new Set(), assignedPages: new Set() });
    expect(await read(former)).toMatchObject({ x: { fan: null, pot: null } });
    expect(reads).toBe(1);
    expect(await read({ ...former, ownLogins: new Set() })).toBeUndefined();
    expect(await read(viewer(), "1.1", true)).toMatchObject({ x: { fan: { ref: "42" } } });
    expect(reads).toBe(1);
    expect(await read(former, "1.1", true)).toMatchObject({ x: { fan: null } });
    expect(reads).toBe(1);
    sale.doc.netMills = 51;
    sale.stamp = "8:b";
    sale.rev = "8";
    expect(await read(OWNER)).toMatchObject({ r: 8, x: { netMills: 51 } });
    expect(reads).toBe(2);
    await read(OWNER, "1.2");
    expect(reads).toBe(2);
    sale.stamp = "9:new";
    await read(OWNER, "1.2");
    await read(OWNER, "1.2");
    expect(reads).toBe(2); // A document whose revision does not match the key never enters the cache.
    sale.stamp = null;
    await read(OWNER, "1.2");
    await read(OWNER, "1.2");
    expect(reads).toBe(2);
    exists = false;
    expect(await read(OWNER)).toBeUndefined();
  });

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

  it.each(["chatter", "lead", "dual"])("opens both months of a personal journal and its team's fortnight for a %s", (role) => {
    const now = new Date("2027-02-20T12:00Z");
    const one = viewer({
      role: role === "lead" ? "team_lead" : "chatter", ledPages: new Set(role === "dual" ? [10] : []), teamPages: new Set([10]),
    });
    const set = new WbRowSet();
    set.load(tierNeeds(one, new Map(kinds).set("sale", serving("2026-11-02")), now, true), [
      { k: "ledgerPay", i: "mirrored", r: 1, x: { mirrored: { from: "2026-09-01", to: "2027-02-20" } } },
      { k: "reportCard", i: "s", u: 2, d: "2027-02-20", r: 1, x: { userIds: [2, 3], enabledSince: null } },
      { k: "dayPage", i: "rule", r: 1, x: {
        is: "rule", ruleFrom: "2026-11-09", knownSince: null,
        logins: [2, 3].map((userId) => ({ userId, username: String(userId), personId: 20, displayName: null, firstAt: null })),
      } },
    ] as WireRow[]);
    for (const days of [30, 31]) {
      expect(wbBuild(accountShiftJournalBuilder, set, { days }, one, now)).toMatchObject({ ok: true, value: expect.any(Object) });
    }
    const before = wbBuild({ operation: "own", build: ownStatsFromRows }, set, { days: 30, until: "2027-01-21", alone: true }, one, now);
    expect(before).toMatchObject({ ok: true, value: expect.any(Object) });
    for (const period of [{ days: 14, until: "2027-02-19" }, { days: 15 }]) {
      const team = wbBuild(teamShiftSalesBuilder, set, { ...period, with: "numbers" }, one, now);
      expect(team).toMatchObject({ ok: true, value: expect.any(Object) });
    }
  });

  it.each([null, "3:2026-12-11T01:00:00Z"])("counts a delivered share on the same day over 7, 14 and 30 days, holding work %s", (workRef) => {
    const now = new Date("2027-01-03T11:00:00Z");
    const one = viewer();
    const set = new WbRowSet();
    const day = "2027-01-02";
    const sold = "2026-12-11";
    set.load(tierNeeds(one, new Map(kinds).set("sale", serving("2026-11-02")), now, true), [
      { k: "dayPage", i: "rule", r: 1, x: {
        is: "rule", ruleFrom: "2026-11-09", knownSince: null,
        logins: [2, 3].map((userId) => ({ userId, username: String(userId), personId: 20, displayName: null, firstAt: null })),
      } },
      { k: "sale", i: "1", d: sold, p: 10, r: 1, x: {
        at: sold + "T02:00:00Z", pageLabel: "page", platform: "example", kind: "tip", netMills: 12345, fan: null,
        home: { kind: "shift", shares: [{ userId: 3, counted: day, mills: 12345, workRef }] },
      } },
    ] as WireRow[]);
    for (const days of [7, 14, 30]) {
      const stats = wbBuild({ operation: "own", build: ownStatsFromRows }, set, { days, alone: true }, one, now);
      expect(stats).toMatchObject({ ok: true, value: { totals: { salesNetMills: 12345 },
        daily: expect.arrayContaining([expect.objectContaining({ date: day, salesNetMills: 12345 })]) } });
    }
  });

  it("counts a delivered sale in the same week when viewed separately or as the comparison", () => {
    const now = new Date("2026-12-29T11:00:00Z");
    const one = viewer();
    const set = new WbRowSet();
    const sold = "2026-12-12";
    const day = "2026-12-14";
    const start = "2026-12-12T11:00:00Z";
    const work = (at: string) => {
      const end = new Date(Date.parse(at) + 4 * 3_600_000).toISOString();
      return { k: "work", i: "2:" + Date.parse(at), u: 2, d: at.slice(0, 10), r: 1, x: {
        username: "two", personId: 20, kind: "shift", startedAt: at, endedAt: end, workedMinutes: 240,
        pauses: [], lastInputAt: end, lastBeatAt: end, silentFrom: null, holdsSales: true,
        pages: [{ id: 10, label: "page", messages: 12, activeMinutes: 180, salesSince: at }],
      } };
    };
    set.load(tierNeeds(one, new Map(kinds).set("sale", serving("2026-11-02")), now, true), [
      { k: "dayPage", i: "rule", r: 1, x: {
        is: "rule", ruleFrom: "2026-11-09", knownSince: null,
        logins: [{ userId: 2, username: "two", personId: 20, displayName: null, firstAt: "2026-09-11T00:00:00Z" }],
      } },
      { k: "sale", i: "1", d: sold, p: 10, r: 1, x: {
        at: sold + "T13:00:00Z", pageLabel: "page", platform: "example", kind: "tip", netMills: 12345, fan: null,
        home: { kind: "shift", shares: [{ userId: 2, counted: day, mills: 12345, workRef: "2:" + start }] },
      } },
      work(start), work("2026-12-14T07:00:00Z"), work("2026-12-16T07:00:00Z"),
    ] as WireRow[]);
    const stats = (until: string) => wbBuild({ operation: "own", build: ownStatsFromRows }, set, { days: 7, until }, one, now);
    expect(stats("2026-12-20")).toMatchObject({ ok: true, value: { totals: { salesNetMills: 12345 } } });
    expect(stats("2026-12-27")).toMatchObject({ ok: true, value: { previous: { salesNetMills: 12345 } } });
    const team = wbBuild(teamShiftSalesBuilder, set, { days: 7, until: "2026-12-27" }, one, now);
    expect(team).toMatchObject({ ok: true, value: { chatters: [{ previous: { salesNetMills: 12345 } }] } });
    // The full journal lists receipts from both periods even while the comparison totals are unavailable.
    set.load([{ kind: "ledgerPay" }, { kind: "reportCard" }], [
      { k: "ledgerPay", i: "mirrored", r: 1, x: { mirrored: { from: "2026-09-01", to: "2027-01-03" } } },
      { k: "reportCard", i: "s", u: 2, d: "2026-12-27", r: 1, x: { userIds: [2, 3], enabledSince: null } },
    ] as WireRow[]);
    const journal = wbBuild(accountShiftJournalBuilder, set, { days: 7, until: "2026-12-27", alone: true }, one, now);
    expect(journal).toMatchObject({ ok: true, value: { stats: {
      previous: null, totals: { salesNetMills: 0 }, withoutShift: [{ date: day, netMills: 12345 }],
    } } });
    // The grid still lists a person who only worked the previous week, even without the comparison figures.
    const grid = wbBuild(teamShiftSalesBuilder, set, { days: 7, until: "2026-12-28", alone: true }, one, now);
    expect(grid).toMatchObject({ ok: true, value: { chatters: [{ userId: 2, shifts: 0, previous: null }] } });
  });

  it.each(["2027-01-08", "2026-11-09"])("reads a backdated report and defers an old rule overlap for %s", (sold) => {
    const now = new Date("2027-01-20T11:00:00Z");
    const one = viewer();
    const day = "2027-01-02";
    const set = new WbRowSet();
    set.load(tierNeeds(one, new Map(kinds).set("sale", serving("2026-11-02")), now, true), [
      { k: "dayPage", i: "rule", r: 1, x: {
        is: "rule", ruleFrom: "2026-11-09", knownSince: null,
        logins: [2, 3].map((userId) => ({ userId, username: String(userId), personId: 20, displayName: null, firstAt: null })),
      } },
      { k: "sale", i: "1", d: sold, p: 10, r: 1, x: {
        at: sold + "T01:00:00Z", pageLabel: "page", platform: "example", kind: "tip", netMills: 12345, fan: null,
        home: { kind: "shift", shares: [{ userId: 3, day, mills: 12345, workRef: null }] },
      } },
    ] as WireRow[]);
    for (const until of [day, "2027-01-10"]) {
      const stats = wbBuild({ operation: "own", build: ownStatsFromRows }, set, { days: 14, until, alone: true }, one, now);
      expect(stats).toMatchObject({ ok: true, value: sold === "2026-11-09" ? null : { totals: { salesNetMills: 12345 } } });
    }
  });

  it.each(["2027-01-15", "2027-05-01"])("also covers the previous 30 days once credit can reach them on %s", (at) => {
    const now = new Date(at + "T12:00:00Z");
    const until = new Date(now.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
    const one = viewer();
    const rows = new WbRowSet();
    rows.load(tierNeeds(one, new Map(kinds).set("sale", serving("2026-11-02")), now, true), [
      { k: "dayPage", i: "rule", r: 1, x: {
        is: "rule", ruleFrom: "2026-11-09", knownSince: null,
        logins: [2, 3].map((userId) => ({ userId, username: String(userId), personId: 20, displayName: null, firstAt: null })),
      } },
    ] as WireRow[]);
    const stats = wbBuild({ operation: "own", build: ownStatsFromRows }, rows, { days: 30, until, alone: true }, one, now);
    expect(stats).toMatchObject({ ok: true, value: expect.any(Object) });
    expect(wbBuild(accountShiftNumbersBuilder, rows, { days: 30, until, groupBy: "day" }, one, now).ok).toBe(true);
    // A personal period must not certify the team's history, but the team journal can open on its week.
    const team = wbBuild(teamShiftSalesBuilder, rows, { days: 7, alone: true, with: "numbers" }, one, now);
    expect(team).toMatchObject({ ok: true, value: expect.any(Object) });
    expect(rows.read("sale", { days: { from: "2026-11-02", to: at } })).toBeNull();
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

  it("can request the board, lists and one linked order together before the first board row arrives", () => {
    const rows = new WbRowSet();
    const board = wbBuild(customOrdersBoardBuilder, rows, {}, viewer(), NOW);
    const order = wbBuild(customOrderBuilder, rows, { code: "K-42" }, viewer(), NOW);
    if (board.ok || order.ok) throw new Error("Cannot answer from an empty tab");
    expect(board.needs).toEqual(expect.arrayContaining([
      { kind: "customBoard", keys: ["board"] }, { kind: "custom", days: expect.any(Object) }, { kind: "finding" },
    ]));
    expect(order.needs).toEqual(expect.arrayContaining([
      { kind: "customBoard", keys: ["board"] }, { kind: "custom", keys: ["42"] }, { kind: "customDetail", keys: ["42"] },
    ]));
    const cold = wbBuild(customOrdersBoardBuilder, rows, { pageLabel: "unknown" }, viewer(), NOW);
    expect(cold).toMatchObject({ ok: false, needs: [{ kind: "customBoard", keys: ["board"] }] });
    rows.load([{ kind: "customBoard", keys: ["board"] }], [
      { k: "customBoard", i: "board", r: 1, x: { readerAt: null, nightlyAt: null, name: null, pages: [], leads: { check: [], shoot: [] }, agents: {} } } as WireRow,
    ]);
    expect(wbBuild(customOrdersBoardBuilder, rows, { pageLabel: "unknown" }, viewer(), NOW)).toMatchObject({ ok: true, value: null });
    rows.load([...board.needs, ...order.needs], []);
    expect(wbBuild(customOrdersBoardBuilder, rows, {}, viewer(), NOW)).toMatchObject({ ok: true, value: { orders: [] } });
    expect(wbBuild(customOrderBuilder, rows, { code: "K-42" }, viewer(), NOW)).toMatchObject({ ok: true, value: null });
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
