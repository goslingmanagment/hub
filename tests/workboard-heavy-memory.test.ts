import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { fanPulseListQuerySchema, type FanPulseList } from "@agency_hub_core/contracts";
import type { Database } from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { readPulseDirectory } from "../apps/runtime/src/modules/pulse-directory.ts";
import { pulseKeep, shiftReviewKeep, sourceKeep } from "../apps/runtime/src/modules/kept.ts";
import { ANALYTICS_MAX_CONCURRENT, ANALYTICS_MAX_QUEUE, analyticsBudgetOf } from "../apps/runtime/src/services/analytics-budget.ts";
import type { AuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { keptPacked } from "../apps/runtime/src/services/fan-pulse.ts";
import { sourceTemplates } from "../apps/runtime/src/services/fan-sources.ts";
import { MEMO_LIMITS, ReadMemo, type MemoGuard } from "../apps/runtime/src/services/read-memo.ts";
import { directoryFigures, figuresOf, joined } from "../apps/workboard/src/screens/fans/pulse/figures.ts";

// The api's memory behind the heavy reads, and the directory of «Пульс», whose pages never wait for their figures.

const read = vi.hoisted(() => ({ templates: vi.fn(), scope: vi.fn(), counts: vi.fn() }));
vi.mock("@agency_hub_core/db", async (original) => ({ ...await original<object>(), sourceTemplateFingerprints: read.templates }));
vi.mock("../apps/runtime/src/services/fan-pulse.ts", async (original) => ({
  ...await original<object>(), pulseScopeFor: read.scope, readFanPulseCounts: read.counts,
}));

function appOf(guard: Partial<MemoGuard> = {}, now?: () => number) {
  const state: MemoGuard = { enabled: true, open: 0, key: "e1", ...guard };
  const memo = new ReadMemo({ readGuard: async () => ({ ...state }), ...(now ? { now } : {}) });
  const warn = vi.fn();
  const app = { db: {} as Database, memo, pool: { waitingCount: 0 }, logger: { info: vi.fn(), warn } } as unknown as AppContext;
  return { app, memo, state, warn };
}
const reply = () => ({ raw: Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false }), header: vi.fn() }) as unknown as Parameters<typeof readPulseDirectory>[1];
const principal = {
  authMethod: "session", authSessionId: 1, assignedPageIds: [], user: { id: 7, username: "u7", role: "owner", assignedPages: [], mustChangePassword: false },
} as unknown as AuthPrincipal;

beforeEach(() => vi.clearAllMocks());

describe("what the heavy reads keep", () => {
  it("is nothing while the memory is off, during an erasure, and in a process without one", async () => {
    for (const { app } of [appOf({ enabled: false }), appOf({ open: 1 }), { app: { db: {} } as AppContext }]) {
      expect(await pulseKeep(app)).toBeUndefined();
      expect(await shiftReviewKeep(app)).toBeUndefined();
      expect((await sourceKeep(app)).templates).toBeUndefined();
    }
  });

  it("holds a packed answer the memory would refuse as it is", async () => {
    const { app, memo } = appOf();
    const keep = (await shiftReviewKeep(app))!;
    const talk = Array.from({ length: 12_000 }, (_, i) => ({ ref: i, text: "the same long greeting to every fan of the page ".repeat(4) }));
    expect(Buffer.byteLength(JSON.stringify(talk))).toBeGreaterThan(MEMO_LIMITS.maxEntryBytes);
    const load = vi.fn(async () => talk);
    await keep("plain", load);
    expect(memo.size).toBe(0);
    const first = await keptPacked(keep, "packed", load);
    expect([memo.size, memo.estimatedBytes < 200_000]).toEqual([1, true]);
    first[0]!.text = "changed by its reader";
    expect(await keptPacked(keep, "packed", load)).toEqual(Array.from(talk, (one, i) => (i === 0 ? { ref: 0, text: talk[1]!.text } : one)));
    expect(load).toHaveBeenCalledTimes(2);
    // Counted by its bytes, one that packs badly is not kept.
    await keptPacked(keep, "noise", async () => randomBytes(3 * 1024 * 1024).toString("base64"));
    expect(memo.size).toBe(1);
  });

  it("gives the list, the hold and the history of a source the same templates, a write through the api between them", async () => {
    read.templates.mockResolvedValueOnce(["first"]).mockResolvedValue(["later"]);
    const { app, memo } = appOf();
    const seen = [];
    for (let i = 0; i < 3; i++) {
      seen.push(await sourceTemplates(app.db, 11, await sourceKeep(app)));
      memo.bumpAll();
    }
    expect(seen).toEqual([["first"], ["first"], ["first"]]);
    expect(await sourceTemplates(app.db, 12, await sourceKeep(app))).toEqual(["later"]);
  });
});

describe("the pages of «Пульс»", () => {
  const page = (id: number) => ({ id, model: "Mia", account: `mia${id}`, pageLabel: `mia-${id}`, platform: "fansly" as const });
  const counts = { all: 9, important: 1, shift: 2, answer: 1, return: 0, personal: 1, check: 0, hold: 0, wait: 7, recent: 0, written: 3 };
  const standing = { asOf: "2026-12-23T00:00:00.000Z", fans: 9, chats: 8, visibleChats: 8 };
  type Counted = { user: number; pages: { id: number; pageLabel: string }[] };
  /** The counts going on, each finished by its page; `shift` is what the next ones find. */
  let going: Map<number, { finish: () => void; fail: (error: Error) => void }>;
  let shift: number;
  const scopeOf = (user: number, ids: number[], related = ids) => read.scope.mockResolvedValue({ user, pages: ids.map(page), related });
  beforeEach(() => {
    going = new Map();
    shift = 2;
    scopeOf(7, [1, 2, 3]);
    read.counts.mockImplementation((_app: unknown, { user, pages: [one] }: Counted) => new Promise((resolve, reject) => {
      const answer = { pages: [{ page: { pageLabel: one!.pageLabel }, counts: { ...counts, shift, written: user }, ...standing }] };
      going.set(one!.id, { finish: () => { going.delete(one!.id); resolve(answer); }, fail: (error) => { going.delete(one!.id); reject(error); } });
    }));
  });
  const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });
  const finish = async (...ids: number[]) => {
    for (const id of ids) going.get(id)!.finish();
    await settle();
  };
  const asked = () => read.counts.mock.calls.map((call) => (call[1] as Counted).pages[0]!.id);
  const figures = async (app: AppContext, query?: { counts?: "0" | "1" }, as = principal) =>
    (await readPulseDirectory(app, reply(), as, query)).pages.map((one) => [one.pageLabel, one.counts?.shift]);
  const none = [["mia-1", undefined], ["mia-2", undefined], ["mia-3", undefined]];
  const heavy = (app: AppContext) => analyticsBudgetOf(app.db);
  /** Takes every turn of the heavy reads, as two long reads do. */
  const occupied = (app: AppContext) => Promise.all(Array.from({ length: ANALYTICS_MAX_CONCURRENT }, () => heavy(app).acquire()));

  it("come alone when their figures are not asked for: nothing is counted and no turn is waited for", async () => {
    const { app } = appOf();
    const turns = await occupied(app);
    expect(await figures(app, { counts: "0" })).toEqual(none);
    await settle();
    expect([read.counts.mock.calls.length, heavy(app).waiting]).toEqual([0, 0]);
    for (const release of turns) release();
  });

  it("come at once, their figures counted behind them, two at a time in one turn, and kept", async () => {
    const { app } = appOf();
    expect(await figures(app)).toEqual(none);
    await settle();
    expect([asked(), heavy(app).running]).toEqual([[1, 2], 1]);
    // Asked again meanwhile, by the screen or by another tab: what is being counted goes on, and nothing twice.
    expect(await Promise.all([figures(app, { counts: "1" }), figures(app)])).toEqual([none, none]);
    await finish(1);
    expect([asked(), await figures(app)]).toEqual([[1, 2], [["mia-1", 2], ["mia-2", undefined], ["mia-3", undefined]]]);
    await finish(2);
    expect([asked(), heavy(app).running]).toEqual([[1, 2, 3], 1]);
    await finish(3);
    const answer = await readPulseDirectory(app, reply(), principal);
    expect(answer.pages.map((one) => directoryFigures(one))).toEqual(Array.from({ length: 3 }, () => ({ ...standing, counts: { ...counts, written: 7 } })));
    await settle();
    expect([asked(), heavy(app).running]).toEqual([[1, 2, 3], 0]);
  });

  it("give the turn back between two pairs of pages", async () => {
    const { app } = appOf();
    scopeOf(7, [1, 2, 3, 4]);
    const [other] = await Promise.all([heavy(app).acquire(), figures(app)]);
    await settle();
    const order: string[] = [];
    void heavy(app).acquire().then((release) => { order.push(`a page opened, counted before it: ${asked().join()}`); release(); });
    await finish(1, 2);
    expect([order, asked()]).toEqual([["a page opened, counted before it: 1,2"], [1, 2, 3, 4]]);
    await finish(3, 4);
    other();
  });

  it("show the figures of a minute ago while they are counted again, and none that something has changed", async () => {
    let at = 1_000_000;
    const { app, memo } = appOf({}, () => at);
    scopeOf(7, [1]);
    await figures(app);
    await settle();
    await finish(1);
    at += 59_000;
    expect([await figures(app), asked()]).toEqual([[["mia-1", 2]], [1]]);
    at += 2_000;
    shift = 5;
    expect(await figures(app)).toEqual([["mia-1", 2]]);
    await settle();
    // The turn is held for as long as they are counted, though nobody waits for them.
    expect([asked(), heavy(app).running]).toEqual([[1, 1], 1]);
    await finish(1);
    expect([await figures(app), heavy(app).running]).toEqual([[["mia-1", 5]], 0]);
    for (const drop of ["pulse", "sales", "customs", "people"] as const) {
      memo.bump([drop]);
      expect([drop, await figures(app)]).toEqual([drop, [["mia-1", undefined]]]);
      await settle();
      await finish(1);
      expect([drop, await figures(app)]).toEqual([drop, [["mia-1", 5]]]);
    }
  });

  it("are counted for one viewer and shown to no other", async () => {
    const { app } = appOf();
    const all = async (as = principal) => (await readPulseDirectory(app, reply(), as)).pages.map((one) => one.counts?.written);
    scopeOf(7, [1]);
    await all();
    await settle();
    await finish(1);
    expect(await all()).toEqual([7]);
    // Another person; the same one with one more page to be seen elsewhere; the same login in the test realm.
    const others: [number, number[], AuthPrincipal][] = [
      [8, [1], principal], [7, [1, 2], principal], [7, [1], { ...principal, sandbox: { test: true, testPageIds: [1], livePageIds: null } } as unknown as AuthPrincipal],
    ];
    for (const [user, related, as] of others) {
      scopeOf(user, [1], related);
      expect(await all(as)).toEqual([undefined]);
      await settle();
      await finish(1);
      expect(await all(as)).toEqual([user]);
    }
    expect(asked()).toEqual([1, 1, 1, 1]);
    // The order of the pages is not another viewer.
    scopeOf(7, [1], [2, 1]);
    expect(await all()).toEqual([7]);
  });

  it("do without the figures of a page that failed, and are asked for them again", async () => {
    const { app, warn } = appOf();
    await figures(app);
    await settle();
    going.get(1)!.fail(new Error("a bug"));
    await finish(2);
    await finish(3);
    expect([warn.mock.calls.length, heavy(app).running]).toEqual([1, 0]);
    expect(await figures(app)).toEqual([["mia-1", undefined], ["mia-2", 2], ["mia-3", 2]]);
    await settle();
    expect(asked()).toEqual([1, 2, 3, 1]);
    await finish(1);
    expect(await figures(app)).toEqual([["mia-1", 2], ["mia-2", 2], ["mia-3", 2]]);
  });

  it("wait for their figures when there is nowhere to keep them: the memory off, an erasure going on", async () => {
    for (const guard of [{ enabled: false }, { open: 1 }]) {
      const { app, memo } = appOf(guard);
      const answer = figures(app);
      await settle();
      expect([...going.keys()]).toEqual([1, 2]);
      await finish(1, 2);
      await finish(3);
      expect(await answer).toEqual([["mia-1", 2], ["mia-2", 2], ["mia-3", 2]]);
      expect([memo.size, heavy(app).running]).toEqual([0, 0]);
    }
  });

  it("wait for no turn that does not come, and leave none behind", async () => {
    const { app, warn } = appOf({ enabled: false });
    // The queue is full.
    const turns = await occupied(app);
    const queue = Array.from({ length: ANALYTICS_MAX_QUEUE }, () => heavy(app).acquire());
    expect(await figures(app)).toEqual(none);
    for (const release of turns) release();
    for (const turn of queue) (await turn)();
    // Whoever asked has gone while it waited.
    const again = await occupied(app);
    const gone = reply();
    const answer = readPulseDirectory(app, gone, principal);
    await settle();
    expect(heavy(app).waiting).toBe(1);
    (gone.raw as unknown as EventEmitter).emit("close");
    expect((await answer).pages).toHaveLength(3);
    for (const release of again) release();
    expect([heavy(app).waiting, heavy(app).running, read.counts.mock.calls.length, warn.mock.calls.length]).toEqual([0, 0, 0, 0]);
  });
});

describe("a queue of «Пульс» by parts", () => {
  it("takes the longest cursor Hub gives", () => {
    expect(fanPulseListQuerySchema.safeParse({ queue: "shift", limit: 50, cursor: "c".repeat(300) }).success).toBe(true);
    expect(fanPulseListQuerySchema.safeParse({ queue: "shift", limit: 50, cursor: "c".repeat(513) }).success).toBe(false);
  });

  it("is one list on the screen, a fan who moved between two parts shown once, its figures Hub's own", () => {
    const part = (members: number[]) => ({
      asOf: "2026-12-23T00:00:00.000Z", fans: 60, chats: 50, visibleChats: 40, counts: { shift: 55 }, rows: members.map((member) => ({ member })),
    }) as unknown as FanPulseList;
    const list = joined([part([1, 2, 3]), part([3, 4])]);
    expect(list.rows.map((row) => row.member)).toEqual([1, 2, 3, 4]);
    expect(figuresOf(list)).toMatchObject({ fans: 60, counts: { shift: 55 } });
  });
});
