import { describe, expect, it } from "vitest";

import {
  packViewer, pagesBuilder, parseWbNeed, unpackViewer, wbBuild, wbNeedText, WbRowSet, type WbBuilder, type WbNeed, type WbViewer, type WireChange, type WireRow,
} from "@agency_hub_core/shared";

// Rows in memory and what is made of them. The one thing that must not happen: a sum of a part of the rows shown as whole.

const row = (i: string, x: unknown, at: Partial<WireRow> = {}): WireRow => ({ k: "sale", i, r: 1, x, ...at } as WireRow);
const day = (from: string, to = from): WbNeed => ({ kind: "sale", days: { from, to } });
const keys = (set: WbRowSet, where: Omit<WbNeed, "kind"> = {}) => set.read("sale", where)?.map((one) => one.i).sort() ?? null;

const VIEWER: WbViewer = {
  userId: 2, role: "chatter", ownLogins: new Set([2, 3]), personId: 20, owner: false, pages: new Set([10, 11]), assignedPages: new Set([10]),
  chatPages: new Set([10]), customsPages: null, reportUsers: new Set([2]), ledPages: new Set(), cardLogins: new Set(), sourceBindings: new Set(),
  teamPages: new Set([10, 11]), teamLogins: new Set([2, 3]), relatedPages: new Map([[10, new Set([11, 10])]]),
};

describe("WbRowSet", () => {
  it("counts a split once and moves the credit between holders even if an earlier sale comes back late", () => {
    const set = new WbRowSet();
    const scope = day("2026-12-01", "2026-12-31");
    const mine = { ...scope, users: [2, 3] };
    const sold = (r: number, ...users: number[]) =>
      row("a", { home: { shares: users.map((userId) => ({ userId })) } }, { r, d: "2026-12-12" });
    set.load([mine], [sold(1, 2, 3)]);
    expect(set.heldForTier()).toEqual([mine]);
    set.load([{ kind: "dayPage", keys: ["rule"] }, { kind: "page" }, { kind: "shiftQuality", keys: ["12"] }], []);
    expect(set.heldForTier()).toEqual([mine, { kind: "dayPage", keys: ["rule"] }, { kind: "page" }]);
    expect(keys(set, mine)).toEqual(["a"]);
    expect(keys(set, scope)).toBeNull();
    expect(keys(set, { ...scope, users: [4] })).toBeNull();
    set.apply([sold(3, 4), sold(2, 3)]);
    set.load([scope], [sold(1, 2, 3)]);
    expect(keys(set, mine)).toEqual([]);
    expect(keys(set, { ...scope, users: [4] })).toEqual(["a"]);
    set.apply([sold(4, 3, 4)]);
    expect(keys(set, mine)).toEqual(["a"]);
    set.apply([{ k: "sale", i: "a", r: 5, del: 1 }]);
    expect(keys(set, mine)).toEqual([]);
    expect(keys(set, scope)).toEqual([]);
    expect(parseWbNeed(wbNeedText(mine))).toEqual(mine);
    expect(parseWbNeed("sale;holders=2;holders=3")).toBeNull();
    expect(parseWbNeed("sale;users=2;holders=3")).toBeNull();
    expect(parseWbNeed("sale;holders=2;users=3")).toBeNull();
    expect(parseWbNeed("sale;users=2")).toEqual({ kind: "sale", users: [2] });
    expect(parseWbNeed("work;holders=2")).toBeNull();
  });

  it("finds a late report by either day, once, and retains the sale until its last credit is trimmed", () => {
    const set = new WbRowSet();
    const sale = (r: number, counted: string) => row("s", { home: { shares: [
      { userId: 2, counted }, { userId: 3, day: "2027-01-03" },
    ] } }, { r, d: "2026-12-11" });
    const all = day("2026-12-01", "2027-01-31");
    set.load([all], [sale(1, "2027-01-02"), row("early", {}, { d: "2026-12-12" })]);
    const second = day("2027-01-02");
    expect(keys(set, second)).toEqual(["s"]);
    expect(keys(set, { ...second, users: [2] })).toEqual(["s"]);
    expect(keys(set, day("2026-12-11"))).toEqual(["s"]);
    expect(keys(set, day("2027-01-03"))).toEqual(["s"]);
    expect(keys(set, all)).toEqual(["early", "s"]);
    set.apply([sale(3, "2027-01-04"), sale(2, "2027-01-02")]);
    expect(keys(set, second)).toEqual([]);
    set.trim(0, () => "2027-01-04");
    expect(set.size).toBe(1);
    expect(keys(set, day("2027-01-04"))).toEqual(["s"]);
    expect(keys(set, day("2026-12-11"))).toBeNull();
    set.trim(0, () => "2027-01-05");
    expect(set.size).toBe(0);
    expect(keys(set, day("2027-01-04"))).toBeNull();
  });

  it("finishes a journal before the first eligible sale without declaring the boundary day whole", () => {
    const set = new WbRowSet();
    const before = day("2026-11-02", "2026-10-22");
    const first = day("2026-11-02");
    expect(keys(set, before)).toEqual([]);
    expect(set.missingDays([before, first])).toEqual([first]);
    set.load([before], []);
    expect(keys(set, before)).toEqual([]);
    expect(keys(set, first)).toBeNull();
  });

  it("answers for what is here whole and for nothing else", () => {
    const set = new WbRowSet();
    expect(keys(set)).toBeNull();
    set.load([day("2026-12-01", "2026-12-03")], [row("a", 1, { d: "2026-12-01", p: 10 }), row("b", 2, { d: "2026-12-03", p: 11 })]);

    expect(keys(set, { days: { from: "2026-12-01", to: "2026-12-02" } })).toEqual(["a"]);
    expect(keys(set, { days: { from: "2026-12-01", to: "2026-12-03" }, pages: [11] })).toEqual(["b"]);
    expect(keys(set, { days: { from: "2026-12-02", to: "2026-12-04" } })).toBeNull();
    expect(keys(set, { pages: [10] })).toBeNull();
    expect(keys(set)).toBeNull();

    // Two parts that meet are one; a hole between them is not.
    set.load([day("2026-12-06")], []);
    expect(keys(set, { days: { from: "2026-12-01", to: "2026-12-06" } })).toBeNull();
    set.load([day("2026-12-04", "2026-12-05")], [row("c", 3, { d: "2026-12-05" })]);
    expect(keys(set, { days: { from: "2026-12-01", to: "2026-12-06" } })).toEqual(["a", "b", "c"]);
  });

  it("a part of some pages is not a part of them all", () => {
    const set = new WbRowSet();
    set.load([{ kind: "sale", pages: [10, 11] }], [row("a", 1, { p: 10, d: "2026-12-01" })]);
    expect(keys(set, { pages: [11] })).toEqual([]);
    expect(keys(set, { pages: [10], days: { from: "2026-12-01", to: "2026-12-01" } })).toEqual(["a"]);
    expect(keys(set, { pages: [10, 12] })).toBeNull();
    expect(keys(set, { days: { from: "2026-12-01", to: "2026-12-01" } })).toBeNull();
  });

  it("knows of a row asked for by name that there is none", () => {
    const set = new WbRowSet();
    expect(keys(set, { keys: ["a"] })).toBeNull();
    set.load([{ kind: "sale", keys: ["a", "b"] }], [row("b", 1)]);
    expect(keys(set, { keys: ["a", "b"] })).toEqual(["b"]);
    expect(keys(set, { keys: ["b", "c"] })).toBeNull();
  });

  it("takes changes in any order of arrival, the newest wins, and what is gone stays gone", () => {
    const set = new WbRowSet();
    set.load([{ kind: "sale" }], [row("a", "old", { r: 5, p: 10, d: "2026-12-01" })]);
    const version = set.version("sale");

    expect(set.apply([row("a", "older", { r: 4 }), row("a", "same", { r: 5 })]).size).toBe(0);
    expect(set.version("sale")).toBe(version);

    // It moved to another day and page.
    set.apply([row("a", "new", { r: 6, p: 11, d: "2026-12-02" })]);
    expect(keys(set, { pages: [10] })).toEqual([]);
    expect(set.read("sale", { days: { from: "2026-12-02", to: "2026-12-02" } })!.map((one) => one.x)).toEqual(["new"]);
    expect(set.version("sale")).toBeGreaterThan(version);

    set.apply([{ k: "sale", i: "a", r: 8, del: 1 }]);
    set.apply([row("a", "late", { r: 7 })]);
    expect(keys(set)).toEqual([]);
    // Given back in the frame that took it away.
    const frame: WireChange[] = [row("a", "again", { r: 9 }), { k: "sale", i: "a", r: 9, del: 1 }];
    set.apply(frame);
    expect(set.read("sale")!.map((one) => one.x)).toEqual(["again"]);
  });
});

describe("wbBuild", () => {
  /** The sum of a day and, of its first sale, the page by name. */
  const builder: WbBuilder<{ day: string }, { sum: number; page: string | null }> = {
    operation: "test",
    build(rows, query) {
      const sales = [...rows.of("sale", { days: { from: query.day, to: query.day } })].sort((a, b) => (a.i < b.i ? -1 : 1));
      const first = sales[0];
      return {
        sum: sales.reduce((sum, one) => sum + (one.x as unknown as number), 0),
        page: first === undefined ? null : rows.one("page", String(first.p))!.x.label,
      };
    },
  };
  const now = new Date("2026-12-24T00:00:00Z");

  it("asks for what is not here, step by step, and never answers by a part", () => {
    const set = new WbRowSet();
    const ask = () => wbBuild(builder, set, { day: "2026-12-01" }, VIEWER, now);
    expect(ask()).toEqual({ ok: false, needs: [day("2026-12-01")] });
    set.load([day("2026-12-01")], [row("a", 2, { d: "2026-12-01", p: 10 }), row("b", 3, { d: "2026-12-01", p: 11 })]);
    // The page is not here: the builder stumbled over it, and that is a question, not a failure.
    expect(ask()).toEqual({ ok: false, needs: [{ kind: "page", keys: ["10"] }] });
    set.load([{ kind: "page", keys: ["10"] }], [{ k: "page", i: "10", r: 1, x: { label: "mia" } } as WireRow]);
    expect(ask()).toEqual({ ok: true, value: { sum: 5, page: "mia" }, kinds: new Set(["sale", "page"]) });
  });

  it("throws what is wrong with rows that are all here", () => {
    const set = new WbRowSet();
    set.load([day("2026-12-01"), { kind: "page" }], [row("a", 2, { d: "2026-12-01", p: 10 })]);
    expect(() => wbBuild(builder, set, { day: "2026-12-01" }, VIEWER, now)).toThrow(TypeError);
  });

  it("asks once for rows named one by one", () => {
    const each: WbBuilder<null, number> = { operation: "test", build: (rows) => ["a", "b", "a"].map((key) => rows.one("sale", key)).length };
    expect(wbBuild(each, new WbRowSet(), null, VIEWER, now)).toEqual({ ok: false, needs: [{ kind: "sale", keys: ["a", "b"] }] });
  });
});

it("a reader's rights come to the tab as they are on the server", () => {
  expect(unpackViewer(JSON.parse(JSON.stringify(packViewer(VIEWER))) as ReturnType<typeof packViewer>)).toEqual(VIEWER);
});

it("the pages of a login, in the catalog's order, whatever order the rows come in", () => {
  const page = (i: string, label: string, slug: string, order: number) => ({
    k: "page", i, p: Number(i), r: 1,
    x: { label, platform: "fansly", username: label, displayName: null, model: { id: order, slug, name: slug.toUpperCase(), order } },
  }) as WireRow;
  const pages = [page("10", "mia-1", "mia", 2), page("11", "ada-2", "ada", 1), page("12", "ada-1", "ada", 1)];
  for (const rows of [pages, [...pages].reverse()]) {
    const set = new WbRowSet();
    set.load([{ kind: "page" }], rows);
    const built = wbBuild(pagesBuilder, set, {}, { ...VIEWER, assignedPages: new Set([10, 11, 12]) }, new Date(0));
    expect(built.ok && built.value.map((one) => [one.id, one.label, one.modelName])).toEqual([[12, "ada-1", "ADA"], [11, "ada-2", "ADA"], [10, "mia-1", "MIA"]]);
  }
});
