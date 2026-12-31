import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as Db from "@agency_hub_core/db";
import { wbNeedText, type WbNeed, type WbViewer } from "@agency_hub_core/shared";

import { workboardAddressOf } from "../apps/runtime/src/workboard/screens.ts";
import type * as Wire from "../apps/runtime/src/workboard/wire.ts";

// The two pieces of the page's rows over a stand-in table whose clock moves with every part read: what the second piece
// brings, and that a database gone in the middle of it takes neither the page nor the process.

const table = vi.hoisted(() => ({
  bytes: {} as Record<string, number>,
  docs: {} as Record<string, Record<string, unknown>>,
  ms: 0,
  away: "",
  read: [] as string[],
  after: [] as (string | null)[],
}));
vi.mock("../apps/runtime/src/workboard/moment.ts", async () => {
  const { WB_KINDS } = await import("../apps/runtime/src/workboard/registry.ts");
  const kinds = new Map(WB_KINDS.map(({ kind, schema }) => [kind, { schema, filledFrom: "2026-01-01" }]));
  return { WB_SCHEMA: 1, readWbMoment: async () => ({
    kinds, cursor: "c:1.w:1", epoch: "1.1", health: {}, revs: { chat: 1, work: 1 },
    lanes: { chat: { floorRev: 1 }, work: { floorRev: 0 } },
  }) };
});
vi.mock("../apps/runtime/src/workboard/wire.ts", async (original) => ({
  ...(await original<typeof Wire>()),
  wireOf: ({ kind, key }: { kind: string; key: string }) => ({
    k: kind, i: key, r: 1, x: table.docs[kind]?.[key] ?? "x".repeat(table.bytes[kind] ?? 0),
  }),
}));
vi.mock("@agency_hub_core/db", async (original) => ({
  ...(await original<typeof Db>()),
  readWbChanges: async (_: unknown, from: { chat: number; work: number }, _max: number, without: readonly string[]) => {
    expect(from).toEqual({ chat: 1, work: 0 });
    return ["sale", "custom", "customDetail", "report"].filter((kind) => !without.includes(kind))
      .map((kind) => ({ lane: "work", rev: 1, kind, key: "s", gone: null, audience: { all: true } }));
  },
  readWbKeys: async (_: unknown, { kind, keys }: WbNeed, after: string | null) => {
    table.after.push(after);
    return (keys ?? Object.keys(table.docs[kind] ?? { 1: 1, 2: 1 })).filter((key) => after === null || key > after)
      .map((key) => ({ kind, key, audience: { all: true } }));
  },
  readWbRows: async (_: unknown, [{ kind, keys }]: [Required<WbNeed>]) => {
    table.read.push(kind);
    vi.setSystemTime(Date.now() + table.ms);
    if (kind === table.away) throw new Error("terminating connection");
    return keys.map((key) => ({ kind, key }));
  },
}));
const { readRowsAnswer } = await import("../apps/runtime/src/workboard/portions.ts");
const { readSnapshotRows } = await import("../apps/runtime/src/workboard/snapshot.ts");

const viewer: WbViewer = {
  userId: 1, role: "owner", owner: true, personId: null, ownLogins: new Set([1]), pages: null, assignedPages: null, chatPages: null, customsPages: null, reportUsers: new Set(),
  ledPages: new Set(), cardLogins: new Set(), sourceBindings: null, teamPages: new Set(), teamLogins: new Set(), relatedPages: new Map(),
};
const app = { db: { transaction: (run: (tx: object) => unknown) => run({}) } } as never;
/** «Кастомы»: `customBoard`, `custom` and `finding` after what every screen has, and the menu behind them. */
const read = (until: { first: number; rest: number }) =>
  readSnapshotRows(app, { viewer, only: null } as never, workboardAddressOf("/workboard/customs")!, "b", new Date(), { first: Date.now() + until.first, rest: Date.now() + until.rest });
const FIRST = ["page", "person", "sourceHealth", "customBoard", "custom", "finding"];
const MENU = ["matter", "matterCheck", "waitingOrders", "source", "pulsePage"];
const texts = (needs: readonly WbNeed[] | undefined) => needs?.map(wbNeedText);

const unheard: unknown[] = [];
const hear = (reason: unknown) => { unheard.push(reason); };
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T09:00:00Z") });
  Object.assign(table, { bytes: {}, docs: {}, ms: 0, away: "", read: [], after: [] });
  unheard.length = 0;
  process.on("unhandledRejection", hear);
});
afterEach(() => {
  process.off("unhandledRejection", hear);
  vi.useRealTimers();
});

describe("the rows of a page in two pieces", () => {
  it("plans the same shift rows for a long range and its visible last 31 days", async () => {
    const reader = { ...viewer, owner: false, role: "chatter", teamPages: new Set([1]) };
    const of = async (from: string) => {
      const address = workboardAddressOf(`/workboard/shifts/mine?from=${from}&to=2026-12-24`)!;
      const { first, rest } = await readSnapshotRows(app, { viewer: reader, only: null }, address, "b", new Date(), { first: Date.now() + 250, rest: Date.now() + 800 });
      await rest?.over;
      return [...first.sets, ...first.rest ?? []].filter(({ kind }) => kind === "shiftQuality" || kind === "sale");
    };
    const visible = await of("2026-11-24");
    expect(visible.length).toBeGreaterThan(0);
    expect(await of("2026-10-15")).toEqual(visible);
  });

  it("names what follows a whole first piece, and brings it", async () => {
    const { first, rest } = await read({ first: 250, rest: 800 });
    expect([texts(first.sets), texts(first.rest)]).toEqual([FIRST, MENU]);
    await rest!.over;
    expect(texts(rest!.soFar().sets)).toEqual(MENU);
    expect(table.read).toEqual([...FIRST, ...MENU]);
  });

  it.each([
    ["too heavy", { bytes: { custom: 100_000 } }, 5], ["late", { ms: 65 }, 4],
  ])("ends at a part that is %s: the tab asks for it and for the menu, nothing is read twice", async (_, how, reads) => {
    Object.assign(table, how);
    const { first, rest } = await read({ first: 250, rest: 800 });
    expect(rest).toBeNull();
    expect(first.rest).toBeUndefined();
    expect(texts(first.sets)).toEqual(FIRST.slice(0, 4));
    expect(table.read).toEqual(FIRST.slice(0, reads));
  });

  it("sends the parts read by the end of their time", async () => {
    table.ms = 40;
    const { rest } = await read({ first: 250, rest: 350 });
    await rest!.over;
    const { sets, rows } = rest!.soFar();
    expect(texts(sets)).toEqual(MENU.slice(0, 3));
    expect(new Set(rows.map((row) => row.k))).toEqual(new Set(MENU.slice(0, 3)));
  });

  it("survives a database gone behind the first piece, whether anybody still waits or not", async () => {
    table.away = "waitingOrders";
    const { rest } = await read({ first: 250, rest: 800 });
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(texts(rest!.soFar().sets)).toEqual(MENU.slice(0, 2));
    expect(unheard).toEqual([]);
    await expect(rest!.over).rejects.toThrow("terminating");
  });

  it("only preloads complete small shifts for the directory or the selected page, and caps the total", async () => {
    const index = (n: number) => ({ named: { shift: Array.from({ length: n }, (_, j) => [11 + j, 1 + j]), risk: [[22, 3]], answer: [[33, 5]] } });
    table.docs = {
      page: { 7: { label: "first" }, 8: { label: "second" } },
      pulsePage: { 7: index(2), 8: index(1) },
    };
    const restOf = async (search: string) => {
      const url = workboardAddressOf("/workboard/reactivation" + search)!;
      const { first, rest } = await readSnapshotRows(app, { viewer, only: null }, url, "b", new Date(), { first: Date.now() + 250, rest: Date.now() + 800 });
      await rest!.over;
      expect(texts(rest!.soFar().sets)).toEqual(texts(first.rest));
      return texts(first.rest?.filter((part) => part.kind === "pulse" || part.kind === "presence"));
    };
    expect(await restOf("")).toEqual(["presence;keys=7,8", "pulse;keys=7:11,7:12,8:11"]);
    expect(await restOf("?pulsePage=second")).toEqual(["presence;keys=8", "pulse;keys=8:11"]);
    expect(await restOf("?pulsePage=second&queue=answer")).toEqual(["presence;keys=8", "pulse;keys=8:33"]);
    expect(await restOf("?pulsePage=first&queue=risk")).toEqual(["presence;keys=7", "pulse;keys=7:22"]);
    expect(await restOf("?queue=risk")).toEqual([]);
    expect(await restOf("?pulsePage=absent")).toEqual([]);
    expect(await restOf("?pulsePage=first&queue=all")).toEqual([]);
    expect(await restOf("?mode=compare")).toEqual([]);
    table.docs.pulsePage![8] = index(60);
    expect(await restOf("")).toEqual([]);
  });

  it("can close the sales gap after chat history expired, without ignoring rights or narrowing rules", async () => {
    const ask = (query: Parameters<typeof readRowsAnswer>[2], only: WbNeed[] | null = null) =>
      readRowsAnswer(app, { viewer, only }, query, "b", new Date());
    const { epoch, rights } = await ask({ need: "sale;keys=s" });
    const lostChat = { since: "c:0.w:0", epoch, rights };
    expect((await ask(lostChat)).changes).toBeNull();
    const sales = { ...lostChat, workOnly: "1" } as const;
    // A live tab can have a custom order open. A new fan and the link to their chat must arrive together.
    expect((await ask(sales)).changes?.map((row) => row.k)).toEqual(["sale", "custom", "customDetail", "report"]);
    expect((await ask({ ...lostChat, since: "c:1.w:0" })).changes?.map((row) => row.k)).toEqual(["sale", "custom"]);
    expect((await ask({ ...sales, rights: "other" })).changes).toBeNull();
    expect((await ask({ ...sales, epoch: "old" })).changes).toBeNull();
    expect(() => ask(sales, [])).toThrow();
  });

  it("returns a period of sales together, still bounding mixed, narrow and continued reads", async () => {
    table.bytes = { sale: 800_000, custom: 800_000 };
    const ask = (query: Parameters<typeof readRowsAnswer>[2], only: WbNeed[] | null = null) =>
      readRowsAnswer(app, { viewer, only }, query, "b", new Date());
    const month: WbNeed = { kind: "sale", days: { from: "2026-11-25", to: "2026-12-24" } };
    const need = [wbNeedText(month)];
    const all = await ask({ need });
    expect([all.rows.length, all.sets, all.more]).toEqual([2, [month], null]);
    table.bytes.work = 1_800_000;
    const heavy = await ask({ need: [wbNeedText({ ...month, kind: "work" }), ...need] });
    expect(heavy.rows).toHaveLength(2);
    expect((await ask({ more: heavy.more! })).more).not.toBeNull();
    expect((await ask({ need }, [month])).more).not.toBeNull();
    const mixed = await ask({ need: ["custom;keys=9", ...need] });
    expect(mixed.rows).toHaveLength(1);
    expect((await ask({ more: mixed.more! })).more).not.toBeNull();
  });

  it("never certifies a skipped interval or uses its cursor for the next kind", async () => {
    const days = { from: "2026-11-25", to: "2026-12-24" };
    const sale: WbNeed = { kind: "sale", days };
    const work: WbNeed = { kind: "work", days };
    const needs = [sale, work].map(wbNeedText);
    const more = Buffer.from(JSON.stringify({ tier: true, needs, after: "1", cursor: "c:1.w:1", epoch: "1.1" })).toString("base64url");
    const ask = (held: WbNeed, only: WbNeed[] | null = null) =>
      readRowsAnswer(app, { viewer, only }, { more, held: wbNeedText(held) }, "b", new Date());
    const skipped = await ask(sale);
    expect([skipped.sets, skipped.rows.map(({ i }) => i), table.after]).toEqual([[work], ["1", "2"], [null]]);
    // A held middle is not an entitlement to either end. Neither new question inherits the old cursor.
    const partial = await ask({ kind: "sale", days: { from: "2026-11-26", to: "2026-12-23" } });
    expect(partial.sets).toEqual([
      { kind: "sale", days: { from: days.from, to: days.from } },
      { kind: "sale", days: { from: days.to, to: days.to } },
      work,
    ]);
    const personal = await ask({ ...sale, users: [1] });
    expect([personal.sets, personal.rows.map(({ i }) => i)]).toEqual([[sale, work], ["2", "1", "2"]]);
    expect((await ask(sale, [sale])).sets).toEqual([sale]);
  });

  it("enlarges explicit page reads only, never mixed continuations or a narrow reader", async () => {
    table.bytes = { pulse: 800_000, custom: 800_000 };
    const ask = (query: Parameters<typeof readRowsAnswer>[2], only: WbNeed[] | null = null) =>
      readRowsAnswer(app, { viewer, only }, query, "b", new Date());
    const page = await ask({ need: ["pulse;pages=7"] });
    expect([page.rows.length, page.more]).toEqual([2, null]);
    expect((await ask({ need: ["pulse;keys=7:1,7:2"] })).more).not.toBeNull();
    expect((await ask({ need: ["pulse;pages=7"] }, [{ kind: "pulse", pages: [7] }])).more).not.toBeNull();
    const mixed = await ask({ need: ["custom;keys=9", "pulse;pages=7"] });
    expect(mixed.rows).toHaveLength(1);
    expect((await ask({ more: mixed.more! })).more).not.toBeNull();
  });
});
