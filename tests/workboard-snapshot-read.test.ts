import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as Db from "@agency_hub_core/db";
import { wbNeedText, type WbNeed, type WbViewer } from "@agency_hub_core/shared";

import { workboardAddressOf } from "../apps/runtime/src/workboard/screens.ts";
import type * as Wire from "../apps/runtime/src/workboard/wire.ts";

// The two pieces of the page's rows over a stand-in table whose clock moves with every part read: what the second piece
// brings, and that a database gone in the middle of it takes neither the page nor the process.

const table = vi.hoisted(() => ({ bytes: {} as Record<string, number>, ms: 0, away: "", read: [] as string[] }));
vi.mock("../apps/runtime/src/workboard/moment.ts", async () => {
  const { WB_KINDS } = await import("../apps/runtime/src/workboard/registry.ts");
  const kinds = new Map(WB_KINDS.map(({ kind, schema }) => [kind, { schema, filledFrom: "2026-01-01" }]));
  return { WB_SCHEMA: 1, readWbMoment: async () => ({ kinds, cursor: "c:1.w:1", epoch: "1.1", health: {} }) };
});
vi.mock("../apps/runtime/src/workboard/wire.ts", async (original) => ({
  ...(await original<typeof Wire>()),
  wireOf: ({ kind, key }: { kind: string; key: string }) => ({ k: kind, i: key, r: 1, x: "x".repeat(table.bytes[kind] ?? 0) }),
}));
vi.mock("@agency_hub_core/db", async (original) => ({
  ...(await original<typeof Db>()),
  readWbKeys: async (_: unknown, { kind }: WbNeed) => ["1", "2"].map((key) => ({ kind, key, audience: { all: true } })),
  readWbRows: async (_: unknown, [{ kind, keys }]: [Required<WbNeed>]) => {
    table.read.push(kind);
    vi.setSystemTime(Date.now() + table.ms);
    if (kind === table.away) throw new Error("terminating connection");
    return keys.map((key) => ({ kind, key }));
  },
}));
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
  Object.assign(table, { bytes: {}, ms: 0, away: "", read: [] });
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
});
