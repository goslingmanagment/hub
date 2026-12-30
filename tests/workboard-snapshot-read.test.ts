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
}));
vi.mock("../apps/runtime/src/workboard/moment.ts", async () => {
  const { WB_KINDS } = await import("../apps/runtime/src/workboard/registry.ts");
  const kinds = new Map(WB_KINDS.map(({ kind, schema }) => [kind, { schema, filledFrom: "2026-01-01" }]));
  return { WB_SCHEMA: 1, readWbMoment: async () => ({ kinds, cursor: "c:1.w:1", epoch: "1.1", health: {} }) };
});
vi.mock("../apps/runtime/src/workboard/wire.ts", async (original) => ({
  ...(await original<typeof Wire>()),
  wireOf: ({ kind, key }: { kind: string; key: string }) => ({
    k: kind, i: key, r: 1, x: table.docs[kind]?.[key] ?? "x".repeat(table.bytes[kind] ?? 0),
  }),
}));
vi.mock("@agency_hub_core/db", async (original) => ({
  ...(await original<typeof Db>()),
  readWbKeys: async (_: unknown, { kind, keys }: WbNeed) => (keys ?? Object.keys(table.docs[kind] ?? { 1: 1, 2: 1 })).map((key) => ({ kind, key, audience: { all: true } })),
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
  Object.assign(table, { bytes: {}, docs: {}, ms: 0, away: "", read: [] });
  unheard.length = 0;
  process.on("unhandledRejection", hear);
});
afterEach(() => {
  process.off("unhandledRejection", hear);
  vi.useRealTimers();
});

describe("the rows of a page in two pieces", () => {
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
