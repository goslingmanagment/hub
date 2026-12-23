import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WORKBOARD_LIVE_TOPICS } from "@agency_hub_core/contracts";
import type { LiveRow, LiveSource } from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import type { HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { ReadMemo } from "../apps/runtime/src/services/read-memo.ts";
import {
  LIVE_MAX_FAILURES,
  LIVE_MAX_WAITERS_PER_SESSION,
  LIVE_NUDGE_MS,
  LIVE_SENT_EVERY_MS,
  LIVE_TICK_MS,
  WorkboardLive,
  readWorkboardLive,
  type LiveViewer,
} from "../apps/runtime/src/services/workboard-live.ts";

// Workboard's live door: a reader learns that something THEY see changed, and nothing of the rest — not another page,
// not the other realm, not the owner's money; the tabs waiting are let go before the process stops.

const LIVE_A = 1;
const LIVE_B = 2;
const TEST_PAGE = 3;

const row = (source: LiveSource, stamp: string, extra: Partial<LiveRow> = {}): LiveRow =>
  ({ source, stamp, pageId: null, userId: null, test: null, tag: null, pages: null, ...extra });
const PAGES: LiveRow[] = [
  row("page", "", { pageId: LIVE_A, test: false }), row("page", "", { pageId: LIVE_B, test: false }), row("page", "", { pageId: TEST_PAGE, test: true }),
];

const viewer = (extra: Partial<LiveViewer> = {}): LiveViewer => ({
  test: false, userId: 10, owner: false, pages: new Set([LIVE_A]), customsPages: new Set([LIVE_A]), reportUsers: new Set([10]), ledPages: new Set(), ...extra,
});
// The live owner while the test team has pages: a list of the live ones (sandbox/realm.ts `ownerPageScope`).
const OWNER = viewer({ userId: 1, owner: true, pages: new Set([LIVE_A, LIVE_B]), customsPages: null });
const TEST_CHATTER = viewer({ test: true, userId: 90, pages: new Set([TEST_PAGE]), reportUsers: new Set([90]) });

function liveOf(rows: LiveRow[], memo?: ReadMemo) {
  const state = { rows: [...PAGES, ...rows], fail: false };
  const read = vi.fn(async () => {
    if (state.fail) throw new Error("the database is away");
    return state.rows;
  });
  const live = new WorkboardLive({ read, memo, build: "b1" });
  const ask = (who: LiveViewer, since?: string, waitMs = 0, session = "s1", signal?: AbortSignal) =>
    live.ask({ viewer: who, session, since, waitMs, signal });
  return { live, read, ask, set: (next: LiveRow[]) => { state.rows = [...PAGES, ...next]; }, state };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** What each reader is told when `before` becomes `after`. */
async function told(who: LiveViewer, before: LiveRow[], after: LiveRow[]) {
  const { ask, set, live } = liveOf(before);
  const first = await ask(who);
  expect(first).toMatchObject({ changed: [], build: "b1" });
  set(after);
  await vi.advanceTimersByTimeAsync(LIVE_TICK_MS);
  const next = await ask(who, first.cursor);
  live.drain();
  expect(next.cursor === first.cursor).toBe(next.changed.length === 0);
  return next.changed;
}

describe("what a reader learns", () => {
  it("is a change on the pages they see, and not one elsewhere", async () => {
    const sale = (pageId: number, stamp: string) => row("sales", stamp, { pageId });
    const before = [sale(LIVE_A, "1"), sale(LIVE_B, "1"), sale(TEST_PAGE, "1")];
    const onOther = [sale(LIVE_A, "1"), sale(LIVE_B, "2"), sale(TEST_PAGE, "1")];
    const onTest = [sale(LIVE_A, "1"), sale(LIVE_B, "1"), sale(TEST_PAGE, "2")];
    expect(await told(viewer(), before, [sale(LIVE_A, "2"), before[1]!, before[2]!])).toEqual(["sales"]);
    expect(await told(viewer(), before, onOther)).toEqual([]);
    expect(await told(OWNER, before, onOther)).toEqual(["sales"]);
    expect(await told(OWNER, before, onTest)).toEqual([]);
    expect(await told(TEST_CHATTER, before, onTest)).toEqual(["sales"]);
    expect(await told(TEST_CHATTER, before, onOther)).toEqual([]);
  });

  it("of what waits: their own, their led teams'; about money — the owner alone", async () => {
    const own = (stamp: string) => row("matters", stamp, { userId: 10, test: false, tag: "" });
    const ownMoney = (stamp: string) => row("matters", stamp, { userId: 10, test: false, tag: "money" });
    const owners = (stamp: string) => row("matters", stamp, { test: false, tag: "owner|money" });
    const leads = (stamp: string) => row("matters", stamp, { test: false, tag: "team_lead", pages: `${LIVE_B}` });
    expect(await told(viewer(), [own("1")], [own("2")])).toEqual(["matters"]);
    expect(await told(viewer(), [ownMoney("1")], [ownMoney("2")])).toEqual([]);
    expect(await told(viewer(), [owners("1")], [owners("2")])).toEqual([]);
    expect(await told(OWNER, [owners("1")], [owners("2")])).toEqual(["matters"]);
    expect(await told(viewer(), [leads("1")], [leads("2")])).toEqual([]);
    expect(await told(viewer({ ledPages: new Set([LIVE_B]) }), [leads("1")], [leads("2")])).toEqual(["matters"]);
    expect(await told({ ...OWNER, test: true }, [owners("1")], [owners("2")])).toEqual([]);
  });

  it("of reports: their own and their teams'; of a sale nobody tied yet: the owner alone", async () => {
    const report = (stamp: string, userId = 20) => row("report", stamp, { userId, test: false });
    const untied = (stamp: string) => row("decisions", stamp);
    expect(await told(viewer(), [report("1")], [report("2")])).toEqual([]);
    expect(await told(viewer({ reportUsers: new Set([10, 20]) }), [report("1")], [report("2")])).toEqual(["report"]);
    expect(await told(viewer(), [untied("1")], [untied("2")])).toEqual([]);
    expect(await told(OWNER, [untied("1")], [untied("2")])).toEqual(["sales"]);
  });

  it("is never the database's own queue or an erasure", async () => {
    expect(await told(OWNER, [row("due", "1"), row("erasure", "1")], [row("due", "2"), row("erasure", "2")])).toEqual([]);
  });

  it("is everything after a restart, or with a cursor of nobody's", async () => {
    const { cursor } = await liveOf([]).ask(OWNER);
    expect((await liveOf([]).ask(OWNER, cursor)).changed).toEqual(WORKBOARD_LIVE_TOPICS);
    expect((await liveOf([]).ask(OWNER, "x")).changed).toEqual(WORKBOARD_LIVE_TOPICS);
  });
});

describe("a wait", () => {
  const sale = (stamp: string) => [row("sales", stamp, { pageId: LIVE_A })];

  it("ends with the change, or with its time", async () => {
    const { ask, set, live } = liveOf(sale("1"));
    const { cursor } = await ask(viewer());
    const waiting = ask(viewer(), cursor, 10_000);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(live.waiting).toBe(1);
    set(sale("2"));
    await vi.advanceTimersByTimeAsync(LIVE_TICK_MS);
    const changed = await waiting;
    expect(changed.changed).toEqual(["sales"]);
    const quiet = ask(viewer(), changed.cursor, 10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await quiet).toEqual({ ...changed, changed: [] });
    expect(live.waiting).toBe(0);
  });

  it("ends sooner after a write of the api itself", async () => {
    const { ask, set, live } = liveOf(sale("1"));
    const { cursor } = await ask(viewer());
    const waiting = ask(viewer(), cursor, 10_000);
    await vi.advanceTimersByTimeAsync(LIVE_NUDGE_MS);
    set(sale("2"));
    live.nudge();
    await vi.advanceTimersByTimeAsync(10);
    expect((await waiting).changed).toEqual(["sales"]);
  });

  it("looks at the database only while somebody waits", async () => {
    const { ask, read } = liveOf(sale("1"));
    const { cursor } = await ask(viewer());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(1);
    const waits = [ask(viewer(), cursor, 10_000, "a"), ask(OWNER, cursor, 0, "b")];
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all(waits);
    const ticks = read.mock.calls.length;
    expect(ticks).toBeLessThanOrEqual(2 + 10_000 / LIVE_TICK_MS);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read.mock.calls.length).toBeLessThanOrEqual(ticks + 1);
  });

  it("is refused past the session's limit: answered at once", async () => {
    const { ask, live } = liveOf(sale("1"));
    const { cursor } = await ask(viewer());
    const held = Array.from({ length: LIVE_MAX_WAITERS_PER_SESSION }, () => ask(viewer(), cursor, 20_000));
    expect((await ask(viewer(), cursor, 20_000)).changed).toEqual([]);
    expect(live.waiting).toBe(LIVE_MAX_WAITERS_PER_SESSION);
    const other = ask(viewer(), cursor, 20_000, "s2");
    expect(live.waiting).toBe(LIVE_MAX_WAITERS_PER_SESSION + 1);
    live.drain();
    await Promise.all([...held, other]);
  });

  it("is let go when the process leaves, and nobody waits after it", async () => {
    const { ask, live } = liveOf(sale("1"));
    const { cursor } = await ask(viewer());
    const waiting = [ask(viewer(), cursor, 25_000), ask(OWNER, cursor, 25_000, "s2")];
    live.drain();
    // No timer runs here: the answers come from the drain itself.
    expect((await waiting[0]!).changed).toEqual([]);
    await waiting[1];
    expect(live.waiting).toBe(0);
    await ask(viewer(), cursor, 25_000);
    expect(live.waiting).toBe(0);
  });

  it("leaves with its caller", async () => {
    const { ask, live } = liveOf(sale("1"));
    const { cursor } = await ask(viewer());
    const caller = new AbortController();
    const waiting = ask(viewer(), cursor, 25_000, "s1", caller.signal);
    caller.abort();
    await waiting;
    expect(live.waiting).toBe(0);
  });

  it("fails when the database has not answered three times, and works again after it", async () => {
    const { ask, state } = liveOf(sale("1"));
    const { cursor } = await ask(viewer());
    state.fail = true;
    const waiting = expect(ask(viewer(), cursor, 25_000)).rejects.toMatchObject({ statusCode: 503 });
    await vi.advanceTimersByTimeAsync(LIVE_TICK_MS * LIVE_MAX_FAILURES);
    await waiting;
    await expect(ask(viewer(), cursor)).rejects.toMatchObject({ statusCode: 503 });
    state.fail = false;
    await vi.advanceTimersByTimeAsync(LIVE_TICK_MS);
    expect((await ask(viewer(), cursor)).changed).toEqual([]);
  });
});

describe("the door", () => {
  it("is not there while its switch is off", async () => {
    const { live, read } = liveOf([]);
    // No override of the switch is stored: the default, off.
    const db = { query: { configSettings: { findFirst: async () => undefined } } };
    const app = { db, config: { workboardLive: false } } as unknown as AppContext;
    const owner = { authMethod: "session", authSessionId: 1, assignedPageIds: [], user: { id: 1, username: "o", role: "owner" } } as unknown as HumanAuthPrincipal;
    await expect(readWorkboardLive(app, live, owner, { wait: 0 }, new AbortController().signal)).rejects.toMatchObject({ statusCode: 404 });
    expect(read).not.toHaveBeenCalled();
  });
});

describe("what the memory drops", () => {
  const keep = { drops: ["sales" as const], freshMs: 600_000, serveMs: 600_000 };
  const memoOf = () => new ReadMemo({ readGuard: async () => ({ enabled: true, open: 0, key: "none" }) });

  it("follows the fingerprint: the changed topic's, whoever came online, everything after an erasure", async () => {
    const memo = memoOf();
    const online = (who: string) => row("online", "", { pageId: LIVE_A, tag: who });
    const { live, set } = liveOf([row("due", "1"), online("10")], memo);
    const generation = (drop: "sales" | "shifts" | "arrivals" | "customs") => memo.generationOf([drop]);
    memo.set("k", "t", Date.now(), 1, keep);
    await vi.advanceTimersByTimeAsync(LIVE_TICK_MS);
    const start = { sales: generation("sales"), shifts: generation("shifts"), arrivals: generation("arrivals"), customs: generation("customs") };
    set([row("due", "2"), online("10")]);
    await vi.advanceTimersByTimeAsync(LIVE_TICK_MS);
    expect(generation("sales")).not.toBe(start.sales);
    // The same people at work: nobody's shift is read again because time passed.
    expect([generation("shifts"), generation("arrivals"), generation("customs")]).toEqual([start.shifts, start.arrivals, start.customs]);
    set([row("due", "2"), online("10,11")]);
    await vi.advanceTimersByTimeAsync(LIVE_TICK_MS);
    const came = { shifts: generation("shifts"), arrivals: generation("arrivals") };
    expect(came.shifts).not.toBe(start.shifts);
    expect(came.arrivals).not.toBe(start.arrivals);
    set([row("due", "2"), online("11")]);
    await vi.advanceTimersByTimeAsync(LIVE_TICK_MS);
    expect(generation("shifts")).not.toBe(came.shifts);
    expect(generation("arrivals")).toBe(came.arrivals);
    expect(memo.size).toBe(1);
    set([row("due", "2"), online("11"), row("erasure", "5")]);
    await vi.advanceTimersByTimeAsync(LIVE_TICK_MS);
    expect(memo.size).toBe(0);
    live.drain();
  });

  it("takes «a message was sent» at most once in fifteen seconds", async () => {
    const memo = memoOf();
    let stamp = 0;
    const { live, set } = liveOf([], memo);
    memo.set("k", "t", Date.now(), 1, keep);
    const seen = new Set<string>();
    for (let second = 0; second < 60; second += LIVE_TICK_MS / 1000) {
      set([row("sent", String(++stamp), { pageId: LIVE_A })]);
      await vi.advanceTimersByTimeAsync(LIVE_TICK_MS);
      seen.add(memo.generationOf(["sent"]));
    }
    expect(seen.size).toBeLessThanOrEqual(1 + 60_000 / LIVE_SENT_EVERY_MS);
    expect(seen.size).toBeGreaterThan(2);
    live.drain();
  });
});
