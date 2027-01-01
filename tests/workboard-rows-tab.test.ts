import { createElement } from "react";
import { useOwnNumbers } from "../apps/workboard/src/shared/ownNumbers.ts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  accountShiftNumbersBuilder, fanPulseAheadBuilder, WbRowSet, packViewer, WB_KIND_LANES, WB_MONEY_RULE_KEY, wbNeedText, type WbBuilder, type WbCursor, type WbEvent, type WbKindName, type WbMoneyRule, type WbNeed, type WbRowsAnswer, type WbRowsState, type WbSnapshotRest, type WbViewer,
  type WireChange, type WireRow,
} from "@agency_hub_core/shared";

import type { Built, Reading } from "../apps/workboard/src/shared/rows/answers.ts";
import { askAhead } from "../apps/workboard/src/shared/rows/ahead.ts";
import { takeSnapshot } from "../apps/workboard/src/shared/rows/boot.ts";
import type { FeedAt, LinkState } from "../apps/workboard/src/shared/rows/feed.ts";
import { eraseKeptRows, RowsKeeper } from "../apps/workboard/src/shared/rows/keep.ts";
import { RowLoader, type RowsQuery } from "../apps/workboard/src/shared/rows/load.ts";
import { createRereader, topicsOf, watchReader } from "../apps/workboard/src/shared/rows/signals.ts";
import { freshWords } from "../apps/workboard/src/shared/rows/status.ts";
import { RowStore, baseOf } from "../apps/workboard/src/shared/rows/store.ts";
import { RowsTab } from "../apps/workboard/src/shared/rows/tab.ts";
import { setRowsTab, useAnswer, useAnswerOrAsk, useSummary } from "../apps/workboard/src/shared/rows/useBuilt.ts";
import { keepPreviousData, QueryClient, QueryClientProvider, QueryObserver } from "../apps/workboard/node_modules/@tanstack/react-query/build/modern/index.js";

// Workboard's rows in a tab, driven by Hub's frames: nothing is lost, nothing old comes back, no number of a part of the rows
// is shown, and the screen never goes empty while the rows are asked for anew.

const SECOND = 1_000;
const NOW = Date.parse("2026-12-24T09:00:20Z");
const VIEWER: WbViewer = {
  userId: 1, role: "owner", ownLogins: new Set([1]), personId: null, owner: true, pages: null, assignedPages: null, chatPages: null, customsPages: null,
  reportUsers: new Set([1]), ledPages: new Set(), cardLogins: new Set(), sourceBindings: null, teamPages: new Set(), teamLogins: new Set(), relatedPages: new Map(),
};
const HEALTHY: WbRowsState["health"] = { unverified: [], rebuilding: [], ledger: { ok: true, asOf: null } };

const sale = (i: string, sum: number, day = "2026-12-24", r = 1): WireRow => ({ k: "sale", i, r, d: day, p: 10, x: sum } as unknown as WireRow);
const gone = (i: string, r: number): WireChange => ({ k: "sale", i, r, del: 1 });
const days = (from: string, to = from): WbNeed => ({ kind: "sale", days: { from, to } });
const TODAY = "2026-12-24";

/** A sum of the period: the very thing that must not be made of a part. */
const total: WbBuilder<{ from: string; to: string }, { sum: number; at: string }> = {
  operation: "total",
  build: (rows, { from, to }, _viewer, now) => ({
    sum: rows.of("sale", { days: { from, to } }).reduce((sum, row) => sum + Number(row.x), 0), at: now.toISOString().slice(11, 16),
  }),
};

const stateOf = (change: Partial<WbRowsState> = {}): WbRowsState => ({
  schema: 1, build: "a", cut: "x", epoch: "e", cursor: "c:1.w:1", now: new Date().toISOString(), viewer: packViewer(VIEWER), rights: "r", rows: [], sets: [], absent: [],
  health: HEALTHY, ...change,
});
const refusal = (status: number) => Object.assign(new Error(String(status)), { status });
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

interface Asked<Args, Answer> {
  args: Args;
  answer: (value: Answer) => void;
  fail: (error: Error) => void;
}
/** The other end: what the tab asked, waiting to be answered. */
function line<Args, Answer>() {
  const asked: Asked<Args, Answer>[] = [];
  return { asked, ask: (args: Args) => new Promise<Answer>((resolve, reject) => { asked.push({ args, answer: resolve, fail: reject }); }) };
}

function open(first: (WbRowsState & { rest?: WbNeed[] }) | null, rest?: Promise<WbSnapshotRest | null>, kept?: RowsKeeper) {
  const rows = line<RowsQuery, WbRowsAnswer>();
  const streams = line<{ at: FeedAt; signal: AbortSignal }, void>();
  const polls = line<{ at: FeedAt; wait: number }, readonly WbEvent[]>();
  const speak: ((event: WbEvent) => void)[] = [];
  const page = { hidden: false, back: new Set<() => void>(), away: new Set<() => void>() };
  const seen = { otherBuilds: [] as string[], nothing: 0, out: 0, links: [] as LinkState[], changes: [] as (readonly WireChange[] | "all")[] };
  const listen = (to: Set<() => void>) => (one: () => void) => {
    to.add(one);
    return () => { to.delete(one); };
  };
  const tab = new RowsTab({
    ask: rows.ask,
    port: {
      stream: (at, onEvent, signal) => {
        speak.push(onEvent);
        const ended = streams.ask({ at, signal });
        return Promise.race([ended, new Promise<never>((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("cut"))); })]);
      },
      poll: (at, wait) => polls.ask({ at, wait }),
    },
    page: { hidden: () => page.hidden, onReturn: listen(page.back), onHidden: listen(page.away) },
    onChanges: (changes) => seen.changes.push(changes), onLink: (state) => seen.links.push(state), onOtherBuild: (build) => seen.otherBuilds.push(build),
    onNothing: () => { seen.nothing += 1; }, onSignedOut: () => { seen.out += 1; }, onceDrawn: (then) => { setTimeout(then, 200); }, kept,
  });
  tab.start(first, rest);
  return {
    tab, rows: rows.asked, streams: streams.asked, polls: polls.asked, seen,
    say: (event: WbEvent) => speak.at(-1)!(event),
    frame: (prev: WbCursor, cursor: WbCursor, ...changes: WireChange[]) => speak.at(-1)!({ t: "rows", prev, cursor, changes, at: new Date().toISOString() }),
    beat: (dirtyMs = { chat: 0, work: 0 }) => speak.at(-1)!({ t: "beat", cursor: "c:1.w:1", now: new Date().toISOString(), dirtyMs }),
    hide() {
      page.hidden = true;
      page.away.forEach((one) => one());
    },
    show() {
      page.hidden = false;
      page.back.forEach((one) => one());
    },
  };
}
type Opened = ReturnType<typeof open>;

/** A screen: it reads an answer, asks for what it lacks and keeps every state it was drawn in. */
function screen<Query, Answer>({ tab }: Opened, builder: WbBuilder<Query, Answer>, query: Query) {
  const reading: Reading<Answer> = tab.answers.reading(builder, query);
  const drawn: Built<Answer>[] = [];
  let held: readonly WbNeed[] | null = null;
  let letGo = () => {};
  const draw = () => {
    const built = reading.read();
    if (built === drawn.at(-1)) return;
    drawn.push(built);
    const needs = "needs" in built ? built.needs : null;
    if (needs === held) return;
    // As an effect does: the old one is let go of before the new one begins.
    letGo();
    letGo = needs === null ? () => {} : tab.loader.want(needs);
    held = needs;
  };
  draw();
  const stop = reading.watch(draw);
  return {
    drawn,
    get now() { return drawn.at(-1)!; },
    get sum() { return drawn.map((one) => (one.state === "here" ? (one.value as unknown as { sum: number }).sum : one.state)); },
    close() {
      stop();
      letGo();
    },
  };
}

const opened: Opened[] = [];
const start = (first: WbRowsState | null = stateOf({ sets: [days(TODAY)], rows: [sale("a", 5), sale("b", 7)] })) => {
  const one = open(first);
  opened.push(one);
  return one;
};
const answerOf = (change: Partial<WbRowsAnswer> = {}): WbRowsAnswer => ({ ...stateOf(change), more: null, ...change });

beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => {
  opened.splice(0).forEach(({ tab }) => tab.stop());
  setRowsTab(null);
  vi.useRealTimers();
});

describe("the stream into the rows", () => {
  it("drops a previous filter's placeholder while a new one is still loading on revocation", async () => {
    const hub = start();
    const client = new QueryClient();
    const unwatch = watchReader(hub.tab.store, () => [{ client }]);
    const reads = line<string, string>();
    const options = (page: string) => ({
      queryKey: ["sales", page], placeholderData: keepPreviousData, retry: false, queryFn: () => reads.ask(page),
    });
    const observer = new QueryObserver(client, options("first"));
    const close = observer.subscribe(() => {});
    reads.asked[0]!.answer("earlier");
    await settle();
    observer.setOptions(options("next"));
    expect(observer.getCurrentResult().isPlaceholderData).toBe(true);
    hub.say({ t: "revoke", what: { pages: [10] } });
    await settle();
    expect(observer.getCurrentResult().data).toBeUndefined();
    observer.setOptions(options("next"));
    expect(observer.getCurrentResult().data).toBeUndefined();
    close();
    unwatch();
    client.clear();
  });

  it("clears a folded frame's initial report on loss without fetching through the hidden port", async () => {
    const hub = start();
    const client = new QueryClient();
    const unwatch = watchReader(hub.tab.store, () => [{ client, folded: true }]);
    const fetch = vi.fn(async () => "new");
    const observer = new QueryObserver(client, {
      queryKey: ["report", 1], initialData: "seed", staleTime: Infinity, queryFn: fetch,
    });
    const close = observer.subscribe(() => {});
    await settle();
    expect(observer.getCurrentResult().data).toBe("seed");
    hub.say({ t: "revoke", what: { pages: [10] } });
    await settle();
    expect(observer.getCurrentResult().data).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    await client.refetchQueries({ type: "active" });
    expect(observer.getCurrentResult().data).toBe("new");
    close();
    unwatch();
    client.clear();
  });

  it("cancels old review reads and drops their cached results as soon as a page is revoked", async () => {
    const hub = start();
    const client = new QueryClient();
    const unwatch = watchReader(hub.tab.store, () => [{ client }]);
    client.setQueryData(["me"], { signedIn: true });
    const shift = ["review", "shift", 8, "start"];
    const chat = ["review", "chat", 8, "start", "a"];
    const other = ["pageFanDetail", "page", "fan"];
    for (const key of [shift, chat, other]) client.setQueryData(key, "prior");
    const old = line<string, string>();
    const observer = new QueryObserver(client, {
      queryKey: shift, retry: false, queryFn: () => old.ask("review"),
    });
    const close = observer.subscribe(() => {});
    await settle();
    hub.say({ t: "revoke", what: { pages: [10] } });
    expect(client.getQueryData(["me"])).toEqual({ signedIn: true });
    expect([shift, chat, other].map((key) => client.getQueryData(key))).toEqual([undefined, undefined, undefined]);
    old.asked[0]!.answer("late");
    await settle();
    expect(observer.getCurrentResult().data).toBeUndefined();
    old.asked[1]!.fail(refusal(403));
    await settle();
    expect(observer.getCurrentResult().data).toBeUndefined();
    close();
    unwatch();
    client.clear();
  });

  it("takes a frame whole, with one wake for it, and goes on from its cursor", async () => {
    const hub = start();
    const today = screen(hub, total, { from: TODAY, to: TODAY });
    await settle();
    expect(hub.streams[0]!.args.at).toEqual({ cursor: "c:1.w:1", epoch: "e", rights: "r", schema: 1, build: "a", cut: "x" });
    hub.frame("c:1.w:1", "c:1.w:2", sale("a", 50, TODAY, 2), gone("b", 2), sale("c", 1, TODAY, 2));
    hub.frame("c:1.w:2", "c:2.w:2");
    expect(today.sum).toEqual([12, 51]);
    expect(hub.tab.store.base?.cursor).toBe("c:2.w:2");
  });

  it("shares a work catch-up between two sales windows at the same revision", async () => {
    const hub = start(stateOf({ sets: [days(TODAY)], rows: [sale("b", 4)] }));
    const first = "2026-12-01", second = "2026-12-02";
    const earlier = screen(hub, total, { from: first, to: first });
    await settle();
    const later = screen(hub, total, { from: second, to: TODAY });
    await settle();
    const cursor = "c:8.w:2";
    const rows = [sale("a", 3, first, 2), sale("b", 7, TODAY, 2)];
    hub.rows[0]!.answer(answerOf({ cursor, sets: [days(first)], rows: rows.slice(0, 1) }));
    hub.rows[1]!.answer(answerOf({ cursor, sets: [days(second, "2026-12-23")] }));
    await settle();
    expect(hub.rows.slice(2).map((read) => read.args)).toEqual([{ since: "c:1.w:1", epoch: "e", rights: "r", workOnly: "1" }]);
    hub.rows[2]!.answer(answerOf({ cursor, changes: rows }));
    await settle();
    expect([earlier.sum, later.sum]).toEqual([["waiting", 3], ["waiting", 7]]);
    expect(hub.tab.store.base?.cursor).toBe("c:1.w:1");
  });

  it.each(["cut", "history", "stream"])("does not mix two days when a newer read races a change of %s", async (how) => {
    const hub = start(stateOf({ sets: [days(TODAY)], rows: [sale("b", 4)] }));
    const first = "2026-12-01", month = screen(hub, total, { from: first, to: TODAY });
    const cursor = "c:1.w:2", cut = how === "cut" ? "y" : "x";
    const rows = [sale("a", 3, first, 2), sale("b", 7, TODAY, 2)];
    await settle();
    hub.rows[0]!.answer(answerOf({ cut, cursor, sets: [days(first, "2026-12-23")], rows: rows.slice(0, 1) }));
    await settle();
    if (how === "stream") {
      hub.frame("c:1.w:1", cursor, ...rows);
      hub.rows[1]!.fail(new Error("offline"));
    } else {
      if (how === "history") {
        hub.rows[1]!.answer(answerOf({ cursor, changes: null }));
        await settle();
      }
      expect(hub.rows.at(-1)!.args).toEqual({ tier: "1" });
      hub.rows.at(-1)!.answer(answerOf({ cut, cursor, rows, sets: [days(first, TODAY)] }));
    }
    await settle();
    expect(month.sum).toEqual(["waiting", 10]);
  });

  it("trims unobserved days when a stream keeps bringing new sales after the screen closes", () => {
    const store = new RowStore(() => "9999-12-31", 1);
    store.replace(baseOf(stateOf()), new WbRowSet());
    store.add([days("2026-12-01", TODAY)], [sale("a", 3, "2026-12-01", 1)]);
    store.apply({ prev: "c:1.w:1", cursor: "c:1.w:2", changes: [sale("b", 7, TODAY, 2)] });
    expect(store.size).toBe(1);
    expect(store.source.read("sale", days("2026-12-01"))).toBeNull();
    expect(store.source.read("sale", days(TODAY))?.map((row) => row.i)).toEqual(["b"]);
  });

  it("does not let a delayed frame put a moved sale back after its new day was evicted", () => {
    const first = "2026-12-01";
    const store = new RowStore(() => first, 1);
    store.replace(baseOf(stateOf()), new WbRowSet());
    const month = days(first, TODAY);
    const moved = sale("a", 3, "2026-11-30", 3);
    const recent = sale("b", 7, TODAY, 3);
    const release = store.holdPortions([month]);
    store.add([month], [recent, moved]);
    release();
    expect(store.size).toBe(1);
    const known = () => store.source.read("sale", month)?.map((row) => row.i);
    expect(known()).toEqual(["b"]);
    store.apply({ prev: "c:1.w:1", cursor: "c:1.w:2", changes: [sale("a", 3, first, 2)] });
    expect(known()).toEqual(["b"]);
    store.apply({ prev: "c:1.w:2", cursor: "c:1.w:3", changes: [moved, recent] });
    expect(known()).toEqual(["b"]);
  });

  it.each(["stream", "side"])("does not revive an evicted sale moved out of the window by a newer %s read", async (via) => {
    const pending = line<RowsQuery, WbRowsAnswer>();
    const first = "2026-12-01", earlier = "2026-11-30";
    const store = new RowStore(() => first, 1);
    store.replace(baseOf(stateOf()), new WbRowSet());
    const loader = new RowLoader({ ask: pending.ask, store, onOther: vi.fn(), onLoss: vi.fn() });
    const month = days(first, TODAY);
    const leave = loader.want([month]);
    await settle();
    const moved = sale("a", 5, earlier, 2);
    if (via === "stream") store.apply({ prev: "c:1.w:1", cursor: "c:1.w:2", changes: [moved] });
    else store.add([days(earlier)], [moved]);
    store.add([days(TODAY)], [sale("b", 7)]);
    expect(store.size).toBe(1);
    pending.asked[0]!.answer(answerOf({ sets: [month], rows: [sale("a", 5, first), sale("b", 7)] }));
    await settle();
    expect(store.source.read("sale", month)?.map((row) => row.i)).toEqual(["b"]);
    leave();
    loader.stop();
  });

  it("does not touch a frame whose neighbour was lost: everything is asked for anew, and the old numbers stay until it is here", async () => {
    const hub = start();
    const today = screen(hub, total, { from: TODAY, to: TODAY });
    await settle();
    hub.frame("c:1.w:2", "c:1.w:3", sale("a", 500, TODAY, 3));
    expect(hub.tab.status.of(new Set(["sale"])).state).toBe("updating");
    await settle();
    expect(hub.rows[0]!.args).toEqual({ tier: "1" });
    hub.rows[0]!.answer(answerOf({ cursor: "c:1.w:9", sets: [days(TODAY)], rows: [sale("a", 500, TODAY, 3)] }));
    await settle();
    expect(today.sum).toEqual([12, 500]);
    expect(hub.tab.status.of(new Set(["sale"])).state).toBe("ok");
    expect(hub.streams.at(-1)!.args.at.cursor).toBe("c:1.w:9");
    // The reads that are not made of rows do not know what they missed either.
    expect(hub.seen.changes.at(-1)).toBe("all");
  });

  it("begins anew with what the open screens are made of, however far back, and shows none of them empty", async () => {
    const hub = start(stateOf({ sets: [days("2026-12-01", TODAY)], rows: [sale("old", 3, "2026-12-01"), sale("a", 5)] }));
    const today = screen(hub, total, { from: TODAY, to: TODAY });
    const month = screen(hub, total, { from: "2026-12-01", to: TODAY });
    await settle();
    hub.say({ t: "resync", why: "floor" });
    hub.streams[0]!.answer();
    await settle();
    hub.rows[0]!.answer(answerOf({ cursor: "c:9.w:9", epoch: "e2", sets: [days(TODAY)], rows: [sale("a", 6, TODAY, 1)] }));
    await settle();
    // The rows of today alone are here: nothing on the screen has moved, and the rest is asked for.
    expect([today.sum, month.sum]).toEqual([[5], [8]]);
    expect(hub.rows[1]!.args).toEqual({ need: ["sale;days=2026-12-01..2026-12-23"] });
    hub.rows[1]!.answer(answerOf({ cursor: "c:9.w:10", epoch: "e2", sets: [days("2026-12-01", "2026-12-23")], rows: [sale("old", 4, "2026-12-01")] }));
    await settle();
    // The second read is a revision ahead of the first. The stream waits for the replacement.
    expect([today.sum, month.sum]).toEqual([[5], [8]]);
    expect(hub.rows[2]!.args).toEqual({ since: "c:9.w:9", epoch: "e2", rights: "r", workOnly: "1" });
    hub.rows[2]!.answer(answerOf({ cursor: "c:9.w:10", epoch: "e2", changes: [sale("old", 4, "2026-12-01")] }));
    await settle();
    expect([today.sum, month.sum]).toEqual([[5, 6], [8, 10]]);
    // From the first of the answers: what changed between the two is told again.
    expect(hub.streams.at(-1)!.args.at).toMatchObject({ cursor: "c:9.w:9", epoch: "e2" });
  });

  /** The row of what the shifts' money is counted by: of no page and no person, with a card of each login. */
  const rule = (...cards: number[]) => ({ k: "dayPage", i: WB_MONEY_RULE_KEY, r: 1, x: { is: "rule", logins: cards.map((userId) => ({ userId, card: {} })) } } as unknown as WireRow);
  const cards: WbBuilder<Record<never, never>, { sum: number }> = {
    operation: "cards", build: (rows) => ({ sum: (rows.one("dayPage", WB_MONEY_RULE_KEY)!.x as WbMoneyRule).logins.length }),
  };

  /** A chatter's rights over these pages. */
  const chatter = (...pages: number[]) => packViewer({ ...VIEWER, role: "chatter", owner: false, pages: new Set(pages), assignedPages: new Set(pages), chatPages: new Set(), customsPages: new Set(pages), sourceBindings: new Set() });

  it("forgets every row within the very frame when the stream takes something away, a row of no page too", async () => {
    const hub = start(stateOf({ sets: [days(TODAY), { kind: "dayPage" }], rows: [sale("a", 5), rule(2, 3)] }));
    const [today, team] = [screen(hub, total, { from: TODAY, to: TODAY }), screen(hub, cards, {})];
    await settle();
    hub.say({ t: "revoke", what: { users: [3] } });
    hub.say({ t: "revoke", what: { pages: [11] } });
    hub.say({ t: "resync", why: "rights" });
    expect([hub.tab.store.size, hub.tab.store.taken, today.sum, team.sum]).toEqual([0, 1, [5, "waiting"], [2, "waiting"]]);
    expect(hub.seen.changes).toEqual(["all"]);
    await settle();
    // One question for all of it, and no stream until there is a place to go on from.
    expect([hub.rows.map(({ args }) => args), hub.streams.length]).toEqual([[{ tier: "1" }], 1]);
    hub.rows[0]!.answer(answerOf({ cursor: "c:1.w:9", rights: "r2", sets: [days(TODAY), { kind: "dayPage" }], rows: [sale("a", 5), rule(2)] }));
    await settle();
    expect([today.sum.at(-1), team.sum.at(-1)]).toEqual([5, 1]);
    expect(hub.streams.at(-1)!.args.at).toMatchObject({ cursor: "c:1.w:9", rights: "r2" });
    expect(hub.seen.changes).toEqual(["all", "all"]);
  });

  it("does not save a fan index or declare a stripped directory complete on a later visit", () => {
    const page = { k: "pulsePage", i: "10", p: 10, r: 1, x: { total: 3, named: { shift: [[2, 1]] } } } as unknown as WireRow;
    const hub = start(stateOf({ sets: [{ kind: "pulsePage" }], rows: [page] }));
    expect(hub.tab.store.copy()).toMatchObject({ rows: [], sets: [] });
    expect(hub.tab.store.source.read("pulsePage")).toEqual([page]);
  });

  it("drops the old screen and discards a replacement when grants shrink between portions on return", async () => {
    const hub = start(stateOf({ viewer: chatter(10, 11), sets: [days(TODAY)], rows: [{ ...sale("b", 7), p: 11 }] }));
    const today = screen(hub, total, { from: TODAY, to: TODAY });
    await settle();
    hub.say({ t: "resync", why: "rights" });
    await settle();
    hub.rows[0]!.answer(answerOf({ viewer: chatter(10, 11), rows: [{ ...sale("b", 8), p: 11 }], more: "rest" }));
    await settle();
    const less = { viewer: chatter(10), rights: "r2", sets: [days(TODAY)] };
    hub.rows[1]!.answer(answerOf(less));
    await settle();
    expect([today.sum, hub.tab.store.size]).toEqual([[7, "waiting"], 0]);
    await settle(SECOND);
    hub.rows[2]!.answer(answerOf(less));
    await settle();
    expect(today.sum).toEqual([7, "waiting", 0]);
  });

  it("does not leave the previous reader on screen when the new grant comes with an incompatible build", async () => {
    const hub = start(stateOf({ viewer: chatter(10, 11), sets: [days(TODAY)], rows: [{ ...sale("b", 7), p: 11 }] }));
    const today = screen(hub, total, { from: TODAY, to: TODAY });
    await settle();
    hub.say({ t: "resync", why: "rights" });
    await settle();
    hub.rows[0]!.answer(answerOf({ schema: 2, build: "b", viewer: chatter(10), rights: "r2" }));
    await settle();
    expect([today.sum, hub.tab.store.size, hub.seen.otherBuilds]).toEqual([[7, "waiting"], 0, ["b"]]);
  });

  it("keeps the screen, and what is typed there, when the reader has a page more", async () => {
    const hub = start(stateOf({ viewer: chatter(10), sets: [days(TODAY)], rows: [sale("a", 5)] }));
    const today = screen(hub, total, { from: TODAY, to: TODAY });
    await settle();
    hub.say({ t: "resync", why: "rights" });
    await settle();
    hub.rows[0]!.answer(answerOf({ cursor: "c:1.w:9", rights: "r2", viewer: chatter(10, 11), more: "rest" }));
    await settle();
    expect(today.sum).toEqual([5]);
    hub.rows[1]!.answer(answerOf({ cursor: "c:1.w:9", rights: "r2", viewer: chatter(10, 11), sets: [days(TODAY)], rows: [sale("a", 5), { ...sale("b", 7), p: 11 }] }));
    await settle();
    expect([today.sum, hub.tab.store.taken]).toEqual([[5, 12], 0]);
    expect(hub.streams.at(-1)!.args.at).toMatchObject({ rights: "r2" });
  });

  it.each(["rights", "epoch"] as const)("a tab that was away and has a page less shows nothing of the old rows from the first answer on (%s)", async (why) => {
    const hub = start(stateOf({ viewer: chatter(10, 11), sets: [days(TODAY), { kind: "dayPage" }], rows: [sale("a", 5), { ...sale("b", 7), p: 11 }, rule(2, 3)] }));
    const [today, team] = [screen(hub, total, { from: TODAY, to: TODAY }), screen(hub, cards, {})];
    await settle();
    hub.say({ t: "hello", epoch: "e2", cursor: "c:1.w:9", build: "a", schema: 1, now: new Date().toISOString(), health: HEALTHY });
    hub.say({ t: "resync", why });
    await settle();
    const less = { cursor: "c:1.w:9", epoch: "e2", rights: "r2", viewer: chatter(10) } as const;
    hub.rows[0]!.answer(answerOf({ ...less, sets: [days(TODAY)], rows: [sale("a", 5)], more: "rest" }));
    await settle();
    // What has come is shown; the rest is waited for, not shown as it was.
    expect([today.sum.at(-1), team.sum.at(-1), hub.tab.store.taken]).toEqual([5, "waiting", 1]);
    hub.rows.find(({ args }) => args.more === "rest")!.answer(answerOf({ ...less, sets: [{ kind: "dayPage" }], rows: [rule(2)] }));
    await settle();
    expect([today.sum.at(-1), team.sum.at(-1), hub.tab.store.taken]).toEqual([5, 1, 1]);
    expect(hub.streams.at(-1)!.args.at).toMatchObject({ cursor: "c:1.w:9", rights: "r2" });
  });

  it("takes no part given for other rights beside the rows it has, though the stream has said nothing yet", async () => {
    const hub = start(stateOf({ viewer: chatter(10, 11), sets: [days(TODAY)], rows: [sale("a", 5), { ...sale("b", 7), p: 11 }] }));
    const month = screen(hub, total, { from: "2026-12-01", to: TODAY });
    await settle();
    const less = { cursor: "c:1.w:9", rights: "r2", viewer: chatter(10) } as const;
    hub.rows[0]!.answer(answerOf({ ...less, sets: [days("2026-12-01", TODAY)], rows: [sale("a", 5)] }));
    await settle();
    // It is asked for once: everything comes anew, and this with it.
    expect(hub.tab.store.size).toBe(0);
    expect([new Set(month.sum), hub.rows.slice(1).map(({ args }) => args)]).toEqual([new Set(["waiting"]), [{ tier: "1" }]]);
    hub.rows[1]!.answer(answerOf({ ...less, sets: [days("2026-12-01", TODAY)], rows: [sale("a", 5)] }));
    await settle();
    expect([month.sum.at(-1), hub.tab.store.base?.rights]).toEqual([5, "r2"]);
  });

  it("does not keep showing old grants through a failed check on return", async () => {
    const hub = start();
    const today = screen(hub, total, { from: TODAY, to: TODAY });
    await settle();
    hub.say({ t: "resync", why: "rights" });
    await settle();
    hub.rows[0]!.fail(new Error("offline"));
    await settle();
    expect([hub.tab.store.size, today.sum.at(-1)]).toEqual([0, "failed"]);
    hub.tab.retry();
    await settle();
    hub.rows[1]!.answer(answerOf({ rights: "r2", sets: [days(TODAY)], rows: [sale("a", 5)] }));
    await settle();
    expect([today.sum.at(-1), hub.streams.at(-1)!.args.at.rights]).toEqual([5, "r2"]);
  });

  it("drops the rows on a refusal of the whole reader even before the stream catches up", async () => {
    const hub = start();
    const today = screen(hub, total, { from: TODAY, to: TODAY });
    await settle();
    hub.tab.loader.want([{ kind: "pulse", pages: [10] }])();
    await settle();
    hub.rows[0]!.fail(refusal(403));
    await settle();
    expect([hub.tab.store.size, today.sum.at(-1), hub.rows[1]?.args]).toEqual([0, "waiting", { tier: "1" }]);
  });

  it.each(["stream", "poll"] as const)("forgets the rows if Hub refuses the reader on the %s, without signing them out", async (port) => {
    const hub = start();
    const today = screen(hub, total, { from: TODAY, to: TODAY });
    await settle(port === "poll" ? 8 * SECOND : 0);
    if (port === "poll") hub.polls[0]!.fail(refusal(403));
    else hub.streams[0]!.fail(refusal(403));
    await settle();
    expect([hub.tab.store.size, today.sum.at(-1), hub.seen.out]).toEqual([0, "waiting", 0]);
    hub.rows.at(-1)!.answer(answerOf({ rights: "r2", sets: [days(TODAY)], rows: [sale("a", 5)] }));
    await settle();
    expect(today.sum.at(-1)).toEqual(5);
  });

  it("reconnects the waiting stream after a renewal is refused and then succeeds", async () => {
    const hub = start();
    const today = screen(hub, total, { from: TODAY, to: TODAY });
    await settle();
    hub.say({ t: "resync", why: "rights" });
    await settle();
    hub.rows[0]!.fail(refusal(403));
    await settle(SECOND);
    expect(today.sum.at(-1)).toEqual("waiting");
    hub.rows.at(-1)!.answer(answerOf({ rights: "r2", sets: [days(TODAY)], rows: [sale("a", 5)] }));
    await settle();
    expect(hub.streams.at(-1)!.args.at.rights).toEqual("r2");
    hub.frame("c:1.w:1", "c:1.w:2", sale("a", 10, TODAY, 2));
    await settle();
    expect(today.sum.at(-1)).toEqual(10);
  });

  it("keeps nothing of a reader whom Hub gives no rows any more", async () => {
    const hub = start();
    const today = screen(hub, total, { from: TODAY, to: TODAY });
    await settle();
    hub.say({ t: "revoke", what: { kinds: ["sale"] } });
    await settle();
    hub.rows[0]!.fail(refusal(403));
    await settle();
    expect(today.sum).toEqual([12, "waiting", "failed"]);
  });

  it("forgets everything and asks nothing more when the sign-in is no more", async () => {
    const hub = start();
    await settle();
    hub.say({ t: "revoke", what: "all" });
    await settle(60 * SECOND);
    expect([hub.tab.store.size, hub.seen.out, hub.rows.length, hub.streams.length]).toEqual([0, 1, 0, 1]);
    expect(hub.streams[0]!.args.signal.aborted).toBe(true);
  });

  it("makes the answers anew on the minute by Hub's clock, not by this machine's", async () => {
    const hub = start(stateOf({ now: new Date(NOW + 30 * SECOND).toISOString(), sets: [days(TODAY)] }));
    const today = screen(hub, total, { from: TODAY, to: TODAY });
    await settle(9 * SECOND);
    expect(today.now).toMatchObject({ value: { at: "09:00" } });
    await settle(SECOND);
    expect(today.now).toMatchObject({ value: { at: "09:01" } });
  });
});

describe("what is loaded beside the stream", () => {
  it("reconsiders a resident row once the stream reaches it without having to replace that same row", async () => {
    const fan = { k: "pulse", p: 10, i: "10:1", r: 3, x: {} } as WireRow<"pulse">;
    const hub = start(stateOf({ rows: [fan] }));
    const short = screen(hub, {
      operation: "shortQueue",
      build(rows) {
        const { through, rows: people } = rows.resident("pulse", { pages: [10] });
        return people.some((one) => one.r > through) ? null : { sum: people.length };
      },
    }, {});
    await settle();
    expect(short.sum).toEqual(["absent"]);
    hub.frame("c:1.w:1", "c:3.w:1", fan);
    expect(short.sum).toEqual(["absent", 1]);
  });

  it("a complete page supersedes earlier keys, including late arrivals, but not a newer frame or a previous portion", async () => {
    const fan = (i: string, r: number) => ({ k: "pulse", p: 10, i, r, x: {} } as WireRow<"pulse">);
    const hub = start(stateOf({ rows: [fan("10:1", 1), { ...fan("11:1", 1), p: 11 }] }));
    const short = { kind: "pulse", keys: ["10:2"] } as const;
    const page = { kind: "pulse", pages: [10] } as const;
    hub.tab.loader.want([short, page])();
    await settle();
    const cursor = "c:5.w:1";
    hub.rows[1]!.answer(answerOf({ cursor, rows: [fan("10:3", 1)], more: "last" }));
    await settle();
    hub.frame("c:1.w:1", "c:6.w:1", fan("10:4", 6));
    hub.rows[2]!.answer(answerOf({ cursor, sets: [page], rows: [fan("10:5", 3)] }));
    await settle();
    hub.rows[0]!.answer(answerOf({ cursor: "c:2.w:1", sets: [short], rows: [fan("10:2", 2)] }));
    await settle();
    const people = () => hub.tab.store.source.read("pulse", page)?.map((row) => row.i).sort();
    expect(people()).toEqual(["10:3", "10:4", "10:5"]);
    expect(hub.tab.store.source.read("pulse", { keys: ["11:1"] })).toHaveLength(1);
    hub.frame("c:6.w:1", "c:7.w:1", fan("10:2", 7));
    expect(people()).toEqual(["10:2", "10:3", "10:4", "10:5"]);
  });

  it.each([false, true])("starts the desk once when the roster is published mid-read (offline: %s)", async (offline) => {
    const hub = start();
    setRowsTab(hub.tab);
    const page = { kind: "pulse", pages: [10] } as const;
    const fan = { k: "pulse", p: 10, i: "10:1", r: 2, x: { reading: null } } as WireRow<"pulse">;
    const desk: WbBuilder<object, boolean> = { operation: "desk", build: (rows) => rows.whole("pulse", page) };
    const roster = { ...page, roster: true } as const;
    const leave = hub.tab.loader.want([roster]);
    await settle();
    let listed = false;
    const stop = hub.tab.store.watch({
      kinds: () => new Set(["pulse"]),
      wake: () => {
        if (listed || !hub.tab.store.source.read("pulse", roster)) return;
        listed = true;
        leave();
        askAhead(desk, {});
      },
    });
    hub.rows[0]!.answer(answerOf({ cursor: "c:2.w:1", rows: [fan], sets: [page] }));
    await settle();
    expect(listed).toBe(true);
    expect(hub.rows[1]?.args).toEqual({ need: ["pulse;pages=10"], pulseThrough: 2, pulseBuild: "a" });
    const details = () => hub.rows.filter((request) => request.args.pulseThrough !== undefined);
    if (offline) {
      // A one-shot prefetch never owns a retry timer. Opening the desk must still work later.
      hub.rows[1]!.fail(new Error("offline"));
      await settle(20_000);
      expect(details()).toHaveLength(1);
    }
    const read = hub.tab.loader.want([page]);
    await settle();
    expect(details()).toHaveLength(offline ? 2 : 1);
    const reading = { work: {}, lines: [], latest: null, nuances: [], questions: 0, attempts: 0, starts: [] };
    details().at(-1)!.answer(answerOf({ cursor: "c:2.w:1", sets: [page], readings: [{ i: fan.i, r: 2, reading }] }));
    await settle();
    expect(hub.tab.store.source.read("pulse", page)?.[0]?.x.reading).toEqual(reading);
    stop();
    read();
  });

  it("shares one page across a switch to conversations and finishes the requested projection", async () => {
    const page = { kind: "pulse", pages: [10] } as const;
    const roster = { ...page, roster: true } as const;
    const fan = { k: "pulse", p: 10, i: "10:1", r: 2, x: { reading: null } } as WireRow<"pulse">;
    const reading = { work: {}, lines: [], latest: null, nuances: [], questions: 0, attempts: 0, starts: [] };
    const hub = start();
    const leave = hub.tab.loader.want([roster]);
    await settle();
    const release = hub.tab.loader.want([page]);
    leave();
    await settle();
    expect(hub.rows.map((r) => r.args)).toEqual([{ need: ["pulse;pages=10"], pulseRoster: "1" }]);
    hub.rows[0]!.answer(answerOf({ cursor: "c:2.w:1", rows: [fan], more: "last" }));
    await settle();
    expect(hub.rows[1]!.args).toEqual({ more: "last", pulseRoster: "1" });
    hub.rows[1]!.answer(answerOf({ cursor: "c:2.w:1", sets: [page] }));
    await settle();
    expect(hub.tab.store.source.read("pulse", page)).toBeNull();
    expect(hub.rows[2]!.args).toEqual({ need: ["pulse;pages=10"], pulseThrough: 2, pulseBuild: "a" });
    hub.rows[2]!.answer(answerOf({ cursor: "c:2.w:1", sets: [page], readings: [{ i: fan.i, r: 2, reading }] }));
    await settle();
    expect(hub.tab.store.source.read("pulse", page)?.[0]?.x.reading).toEqual(reading);
    release();

    // Two consumers in the same render can request the complete answer directly.
    const together = start();
    together.tab.loader.want([roster, page])();
    await settle();
    expect(together.rows.map((r) => r.args)).toEqual([{ need: ["pulse;pages=10"] }]);
  });

  it.each(["b", "a"])("uses the actual roster build after a compatible deployment, with details from %s", async (build) => {
    const page = { kind: "pulse", pages: [10] } as const;
    const fan = { k: "pulse", p: 10, i: "10:1", r: 2, x: { reading: null } } as WireRow<"pulse">;
    const reading = { work: {}, lines: [], latest: null, nuances: [], questions: 0, attempts: 0, starts: [] };
    const hub = start();
    hub.tab.loader.want([{ ...page, roster: true }])();
    await settle();
    hub.rows[0]!.answer(answerOf({ build: "b", cursor: "c:2.w:1", rows: [fan], sets: [page] }));
    await settle();
    hub.tab.loader.want([page])();
    await settle();
    // A compatible upgrade leaves the tab's base on a. The server should send complete rows on rollback.
    expect(hub.tab.store.base?.build).toBe("a");
    expect(hub.rows[1]!.args).toMatchObject({ pulseThrough: 2, pulseBuild: "b" });
    hub.rows[1]!.answer(answerOf({ build, cursor: "c:2.w:1", sets: [page], readings: [{ i: fan.i, r: 2, reading }] }));
    await settle();
    if (build === "b") {
      expect(hub.rows).toHaveLength(2);
      expect(hub.tab.store.source.read("pulse", page)?.[0]?.x.reading).toEqual(reading);
    } else {
      expect(hub.tab.store.source.read("pulse", page)).toBeNull();
      expect(hub.rows[2]!.args).toEqual({ need: ["pulse;pages=10"] });
    }
  });

  it("requests complete rows if different builds supplied parts of the roster", async () => {
    const page = { kind: "pulse", pages: [10] } as const;
    const fan = (i: string) => ({ k: "pulse", p: 10, i, r: 2, x: { reading: null } } as WireRow<"pulse">);
    const hub = start();
    hub.tab.loader.want([{ ...page, roster: true }])();
    await settle();
    hub.rows[0]!.answer(answerOf({ cursor: "c:2.w:1", rows: [fan("10:1")], more: "last" }));
    await settle();
    hub.rows[1]!.answer(answerOf({ build: "b", cursor: "c:2.w:1", rows: [fan("10:2")], sets: [page] }));
    await settle();
    hub.tab.loader.want([page])();
    await settle();
    expect(hub.rows[2]!.args).toEqual({ need: ["pulse;pages=10"] });
  });

  it("uses the last complete page even when one side read is newer, and never splices a different build", async () => {
    const page = { kind: "pulse", pages: [10] } as const;
    const fan = (i: string, r: number) => ({ k: "pulse", p: 10, i, r, x: { reading: null } } as WireRow<"pulse">);
    const hub = start();
    hub.tab.store.add([page], [fan("10:1", 2), fan("10:2", 2)], { kind: "pulse", through: 10, seen: new Set(["10:1", "10:2"]) });
    hub.tab.store.add([{ kind: "pulse", keys: ["10:2"] }], [fan("10:2", 15)]);
    const release = hub.tab.loader.want([page]);
    await settle();
    expect(hub.rows[0]!.args).toEqual({ need: ["pulse;pages=10"], pulseThrough: 10, pulseBuild: "a" });
    const reading = { work: {}, lines: [], latest: null, nuances: [], questions: 0, attempts: 0, starts: [] };
    const held = fan("10:2", 15);
    const rich = { ...held, x: { ...held.x, reading } } as WireRow<"pulse">;
    hub.rows[0]!.answer(answerOf({
      build: "b", cursor: "c:15.w:1", sets: [page], rows: [rich], readings: [{ i: "10:1", r: 2, reading }],
    }));
    await settle();
    expect(hub.tab.store.source.read("pulse", page)).toBeNull();
    expect(hub.rows[1]!.args).toEqual({ need: ["pulse;pages=10"] });
    hub.rows[1]!.answer(answerOf({ build: "b", cursor: "c:15.w:1", sets: [page], rows: [rich] }));
    await settle();
    expect(hub.tab.store.source.read("pulse", page)).toEqual([rich]);
    release();
  });

  it("joins readings only to the roster revision requested, preserving newer fans and deletions", async () => {
    const page = { kind: "pulse", pages: [10] } as const;
    const fan = (i: string) => ({ k: "pulse", p: 10, i, r: 2, x: { reading: null } } as WireRow<"pulse">);
    const hub = start();
    hub.tab.loader.want([{ ...page, roster: true }])();
    await settle();
    const rows = ["10:1", "10:2", "10:3"].map(fan);
    hub.rows[0]!.answer(answerOf({ cursor: "c:2.w:1", sets: [page], rows }));
    await settle();
    expect(hub.tab.store.source.read("pulse", page)).toBeNull();
    const release = hub.tab.loader.want([page]);
    await settle();
    expect(hub.rows[1]!.args).toEqual({ need: ["pulse;pages=10"], pulseThrough: 2, pulseBuild: "a" });
    const newer = { ...fan("10:2"), r: 3, x: { member: 2 } } as WireRow<"pulse">;
    hub.frame("c:1.w:1", "c:3.w:1", newer, { k: "pulse", i: "10:3", r: 3, del: 1 });
    const reading = { work: {}, lines: [], latest: null, nuances: [], questions: 0, attempts: 0, starts: [] };
    const readings = rows.map(({ i, r }) => ({ i, r, reading }));
    hub.rows[1]!.answer(answerOf({ cursor: "c:2.w:1", sets: [page], readings }));
    await settle();
    expect(hub.tab.store.source.read("pulse", page)?.map((row) => row.i).sort()).toEqual(["10:1", "10:2"]);
    expect(hub.tab.store.source.read("pulse", { keys: ["10:1"] })?.[0]?.x.reading).toEqual(reading);
    expect(hub.tab.store.source.read("pulse", { keys: ["10:2"] })).toEqual([newer]);
    release();
  });

  it("keeps a compatible tab visible through a change in the wire cut without mixing cuts", async () => {
    const hub = start();
    const page = { kind: "pulse", pages: [10] } as const;
    hub.tab.loader.want([page])();
    await settle();
    hub.rows[0]!.answer(answerOf({ build: "b", cut: "y", sets: [page] }));
    await settle();
    expect(hub.tab.store.base?.cut).toBe("x");
    expect(hub.tab.store.source.read("pulse", page)).toBeNull();
    expect(hub.rows[1]?.args).toEqual({ tier: "1" });
    hub.rows[1]!.answer(answerOf({ build: "b", cut: "y", sets: [page] }));
    await settle();
    expect([hub.tab.store.base?.cut, hub.tab.store.source.read("pulse", page)]).toEqual(["y", []]);
  });

  it("loses the old rows before stopping for an upgrade if new grants cannot be read", async () => {
    const hub = start();
    hub.tab.loader.want([{ kind: "pulse", pages: [10] }])();
    await settle();
    hub.rows[0]!.answer(answerOf({ build: "b", schema: 2, rights: "r2", viewer: {} as WbRowsAnswer["viewer"] }));
    await settle();
    expect([hub.tab.store.size, hub.seen.otherBuilds]).toEqual([0, ["b"]]);
  });

  it.each(["first", "continuation", "deletion"])("joins a newer %s to the resident sales before showing a sum", async (how) => {
    const hub = start(stateOf({ sets: [days(TODAY)], rows: [sale("b", 4)] }));
    const first = "2026-12-01";
    const month = screen(hub, total, { from: first, to: TODAY });
    await settle();
    const asked = days(first, "2026-12-23");
    expect(hub.rows[0]!.args.need).toEqual([wbNeedText(asked)]);
    const cursor = "c:1.w:2";
    const newer = sale("a", how === "deletion" ? 10 : 3, first, 2);
    const changes = [newer, how === "deletion" ? gone("b", 2) : sale("b", 7, TODAY, 2)];
    if (how === "continuation") {
      hub.rows[0]!.answer(answerOf({ more: "last", rows: [sale("a", 6, first)] }));
      await settle();
      hub.rows[1]!.answer(answerOf({ readAt: cursor, sets: [asked] }));
    } else hub.rows[0]!.answer(answerOf({ cursor, sets: [asked], rows: [newer] }));
    await settle();
    expect(month.sum).toEqual(["waiting"]);
    expect(hub.rows.at(-1)!.args.since).toBe("c:1.w:1");
    hub.rows.at(-1)!.answer(answerOf({ cursor, changes }));
    await settle();
    expect(month.sum).toEqual(["waiting", 10]);
    expect(hub.tab.store.base?.cursor).toBe("c:1.w:1");
    hub.frame("c:1.w:1", cursor, ...changes);
    await settle();
    expect(month.sum).toEqual(["waiting", 10]);
  });

  it.each(["portion", "stream", "replacement", "resident"])("keeps a sale across a pending read (%s)", async (source) => {
    const pending = line<RowsQuery, WbRowsAnswer>();
    let looking = true;
    const store = new RowStore(() => looking ? "" : "9999-12-31", 1);
    store.replace(baseOf(stateOf()), new WbRowSet());
    const loader = new RowLoader({ ask: pending.ask, store, onOther: vi.fn(), onLoss: vi.fn() });
    const first = "2026-12-01", month = days(first, TODAY);
    const changed = source === "replacement";
    const needed = source === "resident" ? days("2026-12-02", TODAY) : month;
    if (source === "resident") store.add([days(first)], [sale("a", 5, first)]);
    const reader = changed ? { rights: "new", viewer: packViewer({ ...VIEWER, role: "chatter", owner: false, pages: new Set([10]) }) } : {};
    const renewing = changed ? loader.anew(() => [], true) : null;
    const close = changed ? undefined : loader.want([month]);
    await settle();
    if (source === "resident") expect(pending.asked[0]!.args.need).toEqual([wbNeedText(needed)]);
    if (source === "portion" || changed) {
      pending.asked[0]!.answer(answerOf({ ...reader, more: "rest", rows: [sale("a", 5, first)] }));
      await settle();
    }
    // Leave the screen. A newer sale can arrive before the first answer, or we might only have half the month.
    close?.();
    looking = false;
    if (source === "stream") store.apply({ prev: "c:1.w:1", cursor: "c:1.w:2", changes: [sale("a", 6, first, 2)] });
    store.add([days(TODAY)], [sale("b", 7)]);
    expect(store.source.read("sale", month)).toBeNull();

    looking = true;
    const leave = changed ? undefined : loader.want([month]);
    const old = source === "stream" ? [sale("a", 5, first)] : [];
    pending.asked.at(-1)!.answer(answerOf({ ...reader, sets: [needed], rows: [...old, sale("b", 7)] }));
    await settle();
    await renewing;
    const got = store.source.read("sale", month);
    expect(got?.reduce((sum, row) => sum + Number(row.x), 0)).toBe(source === "stream" ? 13 : 12);
    leave?.();
    looking = false;
    store.add([], []);
    expect(store.source.read("sale", month)).toBeNull();
    expect(store.source.read("sale", days(TODAY))).toHaveLength(1);
    loader.stop();
  });

  it("asks once for three overlapping sales windows and resumes the background walk with only finished days", async () => {
    const hub = start(null);
    const month = screen(hub, total, { from: "2026-11-25", to: TODAY });
    const recent = screen(hub, total, { from: "2026-12-17", to: TODAY });
    const before = screen(hub, total, { from: "2026-12-10", to: "2026-12-18" });
    hub.rows[0]!.answer(answerOf({ more: "tier-next", sets: [days(TODAY)], rows: [sale("a", 1)] }));
    await settle(1);
    const missing = days("2026-11-25", "2026-12-23");
    expect(hub.rows.map(({ args }) => args)).toEqual([{ tier: "1" }, { need: [wbNeedText(missing)] }]);
    hub.rows[1]!.answer(answerOf({ more: "older", rows: [sale("b", 3, "2026-12-17")] }));
    await settle();
    expect(hub.rows[2]!.args).toEqual({ more: "older" });
    expect(hub.rows).toHaveLength(3);
    hub.frame("c:1.w:1", "c:1.w:2", sale("a", 2, TODAY, 2));
    hub.rows[2]!.answer(answerOf({ sets: [missing], rows: [sale("c", 7, "2026-11-26")] }));
    await settle();
    expect(hub.rows[3]!.args).toEqual({ more: "tier-next", held: [wbNeedText(missing)] });
    expect([month.sum, recent.sum, before.sum].map((sums) => [...new Set(sums)])).toEqual([
      ["waiting", 12], ["waiting", 5], ["waiting", 3],
    ]);
    hub.rows[3]!.answer(answerOf());
  });

  it.each(["ready", "stalled"])("gives a switch from week to month the remainder of the same second (%s)", async (month) => {
    const hub = start();
    await settle(200);
    const week = days("2026-12-17", "2026-12-23");
    const past = days("2026-12-01", "2026-12-16");
    hub.tab.loader.want([week])();
    await settle();
    hub.rows[0]!.answer(answerOf({ more: "tier-next" }));
    await settle(450);
    hub.tab.loader.want([past])();
    await settle(150);
    hub.rows[1]!.answer(answerOf({ sets: [week] }));
    await settle(399);
    expect(hub.rows.map(({ args }) => args)).toEqual([{ tier: "1" }, { need: [wbNeedText(week)] }, { need: [wbNeedText(past)] }]);
    if (month === "ready") hub.rows[2]!.answer(answerOf({ sets: [past] }));
    await settle(month === "ready" ? 0 : 1);
    expect(hub.rows[3]!.args).toEqual({ more: "tier-next", held: [wbNeedText(month === "ready" ? days("2026-12-01", "2026-12-23") : week)] });
    hub.rows[3]!.answer(answerOf());
    if (month === "stalled") hub.rows[2]!.answer(answerOf({ sets: [past] }));
    await settle();
  });

  it.each(["ready", "stalled"])("shows complete sales before team history and only skips finished background days (%s)", async (history) => {
    const hub = start();
    await settle(200);
    const month = { from: "2026-12-01", to: TODAY };
    const sales = days(month.from, "2026-12-23");
    const team: WbNeed = { kind: "shiftQuality", days: month };
    const chart = screen(hub, total, month);
    const close = hub.tab.loader.want([team]);
    await settle();
    expect(hub.rows.map(({ args }) => args)).toEqual([
      { tier: "1" }, { need: [wbNeedText(sales)] }, { need: [wbNeedText(team)] },
    ]);
    hub.rows[0]!.answer(answerOf({ more: "tier-next" }));
    hub.rows[1]!.answer(answerOf({ sets: [sales], rows: [sale("older", 3, month.from)] }));
    await settle(1_200);
    expect(chart.sum.at(-1)).toBe(15);
    expect(hub.tab.store.source.read("shiftQuality", team)).toBeNull();
    expect(hub.rows).toHaveLength(3);
    if (history === "ready") hub.rows[2]!.answer(answerOf({ sets: [team] }));
    await settle(history === "ready" ? 0 : 800);
    expect(hub.rows[3]!.args).toEqual({ more: "tier-next", held: [wbNeedText(sales), ...(history === "ready" ? [wbNeedText(team)] : [])] });
    hub.rows[3]!.answer(answerOf());
    if (history === "stalled") hub.rows[2]!.answer(answerOf({ sets: [team] }));
    await settle();
    expect(hub.tab.store.source.read("shiftQuality", team)).toEqual([]);
    close();
  });

  it("retries only the missing comparison when team history fails after the chart arrived", async () => {
    const hub = start();
    const month = { from: "2026-12-01", to: TODAY };
    const team: WbNeed = { kind: "shiftQuality", days: month };
    const close = hub.tab.loader.want([team]);
    const chart = screen(hub, total, month);
    await settle();
    hub.rows[0]!.answer(answerOf({ sets: [days(month.from, "2026-12-23")], rows: [sale("older", 3, month.from)] }));
    hub.rows[1]!.fail(refusal(503));
    await settle();
    expect(hub.tab.loader.stateOf([team])).toMatchObject({ asking: false });
    hub.tab.loader.retry();
    await settle();
    expect(hub.rows[2]!.args).toEqual({ need: [wbNeedText(team)] });
    hub.rows[2]!.answer(answerOf({ sets: [team] }));
    await settle();
    expect(hub.tab.loader.stateOf([team])).toBeNull();
    expect([...new Set(chart.sum)]).toEqual(["waiting", 15]);
    close();
  });

  it("asks by key again if a newer journal update overtook the selected shift's full answer", async () => {
    const brief = (r: number) => ({ k: "shiftQuality", i: "s", r, x: { journal: {} } } as WireRow);
    const full = (r: number) => ({ k: "shiftQuality", i: "s", r, x: { byPage: {} } } as WireRow);
    const key: WbNeed = { kind: "shiftQuality", keys: ["s"] };
    const hub = start(stateOf({ sets: [{ kind: "shiftQuality" }], rows: [brief(1)] }));
    const close = hub.tab.loader.want([key]);
    await settle();
    expect(hub.rows[0]!.args.need).toEqual([wbNeedText(key)]);
    hub.frame("c:1.w:1", "c:1.w:2", brief(2));
    await settle();
    hub.rows[0]!.answer(answerOf({ sets: [key], rows: [full(1)] }));
    await settle();
    expect(hub.tab.loader.stateOf([key])).toBeNull();
    expect(hub.tab.store.source.read("shiftQuality", key)).toBeNull();
    await settle(200);
    const again = hub.rows.slice(1).filter(({ args }) => args.need);
    expect(again).toHaveLength(1);
    again[0]!.answer(answerOf({ sets: [key], rows: [full(2)], cursor: "c:1.w:2" }));
    await settle(3 * SECOND);
    expect(hub.tab.store.source.read("shiftQuality", key)).toEqual([full(2)]);
    expect(hub.rows.filter(({ args }) => args.need)).toHaveLength(2);
    close();
  });

  it("keeps the personal result and offers retry if the team's comparison fails", async () => {
    const viewer: WbViewer = { ...VIEWER, role: "chatter", owner: false, pages: new Set([10]), teamPages: new Set([10]), teamLogins: new Set([1, 2]) };
    const window = { from: "2026-11-01", to: TODAY };
    const hub = start(stateOf({
      viewer: packViewer(viewer), sets: [{ kind: "work", days: window }, { kind: "shiftQuality", days: window, users: [1] }],
    }));
    setRowsTab(hub.tab);
    const client = new QueryClient();
    const seen: { data: boolean; issue: boolean }[] = [];
    function Numbers() {
      const read = useOwnNumbers({ days: 30 });
      seen.push({ data: !!read.data, issue: read.isError });
      return null;
    }
    const draw = () => renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Numbers)));
    const full = hub.tab.answers.reading(accountShiftNumbersBuilder, { days: 30 }).read();
    if (full.state !== "waiting") throw new Error("expected a pending comparison");
    const close = hub.tab.loader.want(full.needs);
    await settle();
    draw();
    hub.rows[0]!.fail(refusal(503));
    await settle();
    draw();
    expect(seen).toEqual([{ data: true, issue: false }, { data: true, issue: true }]);
    close();
    client.clear();
  });

  it.each(["ready", "failed", "stalled"])("shares personal days only within the same click and recovers a missing comparison (%s)", async (history) => {
    const hub = start();
    const window = days("2026-12-01", TODAY);
    const team: WbNeed = { ...window, kind: "shiftQuality" };
    const own: WbNeed = { ...team, users: [1] };
    const week = { ...own, days: { from: "2026-12-18", to: TODAY } };
    hub.tab.store.add([week], []);
    const close = hub.tab.loader.want([window, team, own]);
    await settle();
    const rest = { ...own, days: { from: "2026-12-01", to: "2026-12-17" } };
    const comparison = hub.rows.find(({ args }) => args.need?.includes(wbNeedText(team)))!;
    const chart = hub.rows.find((row) => row !== comparison)!;
    expect(chart.args.need).not.toContain(wbNeedText(rest));
    chart.answer(answerOf({ sets: [window] }));
    await settle();
    expect(hub.tab.store.source.read("sale", window)).toHaveLength(2);
    if (history === "ready") comparison.answer(answerOf({ sets: [team] }));
    if (history === "failed") comparison.fail(refusal(503));
    await settle(history === "stalled" ? 2 * SECOND : 0);
    if (history === "ready") expect(hub.rows).toHaveLength(2);
    else {
      expect(hub.rows[2]!.args.need).toEqual([wbNeedText(rest)]);
      hub.rows[2]!.answer(answerOf({ sets: [rest] }));
      await settle();
      if (history === "failed") expect(hub.tab.loader.stateOf([team])).toMatchObject({ error: { status: 503 } });
    }
    expect(hub.tab.store.source.read("shiftQuality", own)).toEqual([]);
    close();
  });

  it.each([["2026-11-15", "2026-12-14"], ["2026-12-14", "2027-01-12"]])("does not queue a fresh week behind an overlapping month from %s", async (from, to) => {
    const hub = start();
    const old = screen(hub, total, { from, to });
    await settle();
    old.close();
    const week = days("2026-12-11", "2026-12-17");
    const fresh = screen(hub, total, week.days!);
    await settle();
    expect(hub.rows[1]?.args.need).toEqual([wbNeedText(week)]);
    hub.rows[1]!.answer(answerOf({ sets: [week], rows: [sale("x", 6, "2026-12-14")] }));
    await settle();
    expect(fresh.sum).toEqual(["waiting", 6]);
  });

  it("reopens a stalled period without waiting for its abandoned request", async () => {
    const hub = start();
    const from = "2026-12-01", to = "2026-12-03";
    const old = screen(hub, total, { from, to });
    await settle();
    old.close();
    await settle(15 * SECOND);
    const again = screen(hub, total, { from, to });
    await settle();
    const calls = hub.rows.filter((row) => row.args.need);
    expect(calls).toHaveLength(2);
    calls[0]!.fail(refusal(503));
    await settle();
    expect(again.sum).toEqual(["waiting"]);
    calls[1]!.answer(answerOf({ sets: [days(from, to)], rows: [sale("x", 8, from)] }));
    await settle();
    expect(again.sum).toEqual(["waiting", 8]);
  });

  it("can retry a failed chart before the separate team read has returned", async () => {
    const hub = start();
    const sales = days("2026-12-01", "2026-12-23");
    const team: WbNeed = { ...sales, kind: "shiftQuality" };
    const close = hub.tab.loader.want([sales, team]);
    await settle();
    hub.rows[0]!.fail(refusal(503));
    await settle();
    expect(hub.tab.loader.stateOf([sales])).toMatchObject({ asking: false, error: { status: 503 } });
    expect(hub.tab.loader.stateOf([team])).toBeNull();
    hub.tab.loader.retry();
    await settle();
    expect(hub.rows[2]!.args.need).toEqual([wbNeedText(sales)]);
    hub.rows[2]!.answer(answerOf({ sets: [sales] }));
    hub.rows[1]!.answer(answerOf({ sets: [team] }));
    await settle();
    expect(hub.tab.loader.stateOf([sales, team])).toBeNull();
    close();
  });

  it("asks for the chart again when it remounts during the work-only retry of a partial month", async () => {
    const hub = start();
    const week = days("2026-12-17", "2026-12-23");
    const month = days("2026-12-01", "2026-12-23");
    const older = days("2026-12-01", "2026-12-16");
    const work = (period: WbNeed): WbNeed => ({ ...period, kind: "work" });
    hub.tab.loader.want([week, work(week)])();
    await settle();
    const keep = hub.tab.loader.want([work(month)]);
    const close = hub.tab.loader.want([month]);
    await settle();
    hub.rows[1]!.answer(answerOf({ sets: [work(older), older] }));
    await settle();
    close();
    hub.rows[0]!.fail(refusal(503));
    await settle();
    expect(hub.rows[2]!.args.need).toEqual([wbNeedText(work(week))]);
    const back = hub.tab.loader.want([month]);
    await settle();
    hub.rows[2]!.answer(answerOf({ sets: [work(week)] }));
    await settle();
    expect(hub.rows[3]?.args.need).toEqual([wbNeedText(week)]);
    hub.rows[3]!.answer(answerOf({ sets: [week] }));
    await settle();
    expect(hub.tab.store.source.read("sale", month)).toEqual([]);
    keep();
    back();
  });

  it("does not hold a short return behind a much larger abandoned month", async () => {
    const hub = start();
    const close = hub.tab.loader.want([days("2026-12-01", TODAY)]);
    await settle(30);
    close();
    const week = days("2026-12-17", "2026-12-23");
    const back = hub.tab.loader.want([week]);
    await settle();
    expect(hub.rows[1]?.args.need).toEqual([wbNeedText(week)]);
    back();
  });

  it("never waits a second time for a week already past the overlap deadline", async () => {
    const hub = start();
    const week = days("2026-12-17", "2026-12-23");
    const month = days("2026-12-01", "2026-12-23");
    hub.tab.loader.want([week])();
    await settle(10 * SECOND);
    const close = hub.tab.loader.want([month]);
    await settle();
    expect(hub.rows.at(-1)?.args.need).toEqual([wbNeedText(month)]);
    close();
  });

  it("recovers a failed week even if team numbers fail, without borrowing their error", async () => {
    const hub = start();
    const week = days("2026-12-17", "2026-12-23");
    const older = days("2026-12-01", "2026-12-16");
    const sales = days("2026-12-01", "2026-12-23");
    const team: WbNeed = { ...sales, kind: "shiftQuality" };
    hub.tab.loader.want([week])();
    await settle();
    const close = hub.tab.loader.want([sales, team]);
    await settle();
    hub.rows[2]!.fail(refusal(504));
    hub.rows[0]!.fail(refusal(503));
    hub.rows[1]!.answer(answerOf({ sets: [older] }));
    await settle();
    expect(hub.tab.loader.stateOf([team])).toMatchObject({ error: { status: 504 } });
    expect(hub.tab.loader.stateOf([sales])).toBeNull();
    expect(hub.rows[3]!.args.need).toEqual([wbNeedText(week)]);
    hub.rows[3]!.answer(answerOf({ sets: [week] }));
    await settle();
    expect(hub.tab.store.source.read("sale", sales)).toEqual([]);
    close();
  });

  it("retains a pending week after background yields and shares it with a shorter personal switch", async () => {
    const hub = start();
    await settle(200);
    const week = days("2026-12-17", "2026-12-23");
    const older = days("2026-12-10", "2026-12-16");
    const fortnight = days("2026-12-10", "2026-12-23");
    hub.tab.loader.want([week])();
    await settle();
    hub.rows[0]!.answer(answerOf({ more: "tier-next" }));
    await settle(1_100);
    expect(hub.rows[2]!.args.more).toBe("tier-next");
    const close = hub.tab.loader.want([fortnight]);
    await settle();
    expect(hub.rows[3]!.args.need).toEqual([wbNeedText(older)]);
    hub.rows[3]!.answer(answerOf({ sets: [older] }));
    await settle();
    expect(hub.rows).toHaveLength(4);
    hub.rows[1]!.answer(answerOf({ sets: [week] }));
    hub.rows[2]!.answer(answerOf());
    await settle();
    expect(hub.tab.store.source.read("sale", fortnight)).toEqual([]);
    close();
  });

  it.each(["fortnight", "personal"])("keeps a smaller quality read with its sales (%s)", async (scope) => {
    const hub = start();
    const from = scope === "fortnight" ? "2026-12-11" : "2026-12-01";
    const sales = days(from, "2026-12-23");
    const quality: WbNeed = { kind: "shiftQuality", days: { from, to: TODAY }, ...(scope === "personal" && { users: [8] }) };
    const close = hub.tab.loader.want([sales, quality]);
    await settle();
    expect(hub.rows.map(({ args }) => args.need)).toEqual([[wbNeedText(sales), wbNeedText(quality)]]);
    hub.rows[0]!.answer(answerOf({ sets: [sales, quality] }));
    await settle();
    close();
  });

  it.each(["ready", "failed", "late", "stalled", "stopped", "unmounted"])("shares a week in flight without making its sales count early (%s)", async (week) => {
    const hub = start();
    const recent = days("2026-12-17", "2026-12-23");
    const older = days("2026-12-01", "2026-12-16");
    const monthly = { from: "2026-12-01", to: TODAY };
    const team: WbNeed = { kind: "shiftQuality", days: monthly };
    // A personal week is no substitute for the team's numbers on those days.
    const personal: WbNeed = { ...recent, kind: "shiftQuality", users: [8] };
    const release = hub.tab.loader.want([recent, personal]);
    await settle();
    const chart = screen(hub, total, monthly);
    const close = hub.tab.loader.want([team]);
    await settle();
    expect(hub.rows.map(({ args }) => args.need)).toEqual([[recent, personal], [older], [team]].map((needs) => needs.map(wbNeedText)));
    const current = answerOf({ sets: [recent, personal], rows: [sale("week", 3, "2026-12-21")] });
    if (week === "stopped" || week === "unmounted") {
      chart.close();
      close();
      release();
      if (week === "stopped") hub.tab.stop();
    }
    if (week === "ready") hub.rows[0]!.answer(current);
    if (week === "failed") hub.rows[0]!.fail(refusal(503));
    hub.rows[1]!.answer(answerOf({ sets: [older], rows: [sale("old", 4, monthly.from)] }));
    hub.rows[2]!.answer(answerOf({ sets: [team] }));
    await settle();
    if (week === "stopped" || week === "unmounted") {
      expect(hub.rows).toHaveLength(3);
      hub.rows[0]!.answer(current);
      await settle();
      expect(hub.rows).toHaveLength(3);
      return;
    }
    if (week === "late" || week === "stalled") {
      expect(hub.rows).toHaveLength(3);
      if (week === "late") hub.rows[0]!.answer(current);
      await settle(week === "stalled" ? 2_000 : 0);
    }
    if (week === "ready" || week === "late") expect(hub.rows).toHaveLength(3);
    else {
      expect(chart.sum.at(-1)).toBe("waiting");
      expect(hub.rows[3]!.args).toEqual({ need: [wbNeedText(recent)] });
      hub.rows[3]!.answer(current);
      if (week === "stalled") hub.rows[0]!.answer(current);
      await settle();
    }
    expect([...new Set(chart.sum)]).toEqual(["waiting", 19]);
    close();
    release();
  });

  it("lets a short queue finish before requesting another background portion", async () => {
    const hub = start();
    await settle(200);
    const shift = { kind: "pulse", keys: ["10:4"] } as const;
    hub.tab.loader.want([shift])();
    await settle();
    hub.rows[0]!.answer(answerOf({ more: "tier-next" }));
    await settle();
    expect(hub.rows.map(({ args }) => args)).toEqual([{ tier: "1" }, { need: [wbNeedText(shift)] }]);
    const page = { kind: "pulse", pages: [10] } as const;
    hub.tab.loader.want([page])();
    await settle();
    hub.rows[1]!.answer(answerOf({ sets: [shift] }));
    await settle();
    expect(hub.rows).toHaveLength(3);
    hub.rows[2]!.answer(answerOf({ sets: [page] }));
    await settle();
    expect(hub.rows[3]!.args).toEqual({ more: "tier-next" });
    hub.rows[3]!.answer(answerOf({}));
    await settle();
  });

  it("joins repeated opens and keeps the page walk independent of its companions even on revoke", async () => {
    const hub = start();
    const page = { kind: "pulse", pages: [10] } as const;
    const companions = [{ kind: "custom", pages: [10] }, { kind: "presence", keys: ["10"] }] as const;
    hub.tab.loader.want([page, ...companions])();
    hub.tab.loader.want([page])();
    await settle();
    expect(hub.rows.map(({ args }) => args.need)).toEqual([companions.map(wbNeedText), [wbNeedText(page)]]);
    hub.rows[1]!.answer(answerOf({ more: "next" }));
    await settle();
    expect(hub.rows[2]!.args).toEqual({ more: "next" });
    hub.say({ t: "revoke", what: { pages: [10] } });
    hub.rows[0]!.answer(answerOf({ sets: [...companions] }));
    hub.rows[2]!.answer(answerOf({ sets: [page] }));
    await settle();
    expect(hub.tab.store.source.read("pulse", page)).toBeNull();
    expect(hub.tab.store.source.read("presence", companions[1])).toBeNull();
  });

  it("shows no number until all of the period is here, and asks one question for everybody who waits", async () => {
    const hub = start(stateOf({
      sets: [days(TODAY), days("2026-12-21"), { ...days("2026-12-18", TODAY), pages: [11] }, { ...days("2026-12-18", TODAY), users: [2] }],
      rows: [sale("a", 5), sale("b", 7, "2026-12-21")],
    }));
    const week = { from: "2026-12-18", to: TODAY };
    const [one, other] = [screen(hub, total, week), screen(hub, total, week)];
    const day = screen(hub, total, { from: "2026-12-20", to: "2026-12-20" });
    await settle();
    expect(hub.rows.map(({ args }) => args)).toEqual([{ need: ["sale;days=2026-12-18..2026-12-20", "sale;days=2026-12-22..2026-12-23"] }]);
    // The first portion: a part of the week.
    hub.rows[0]!.answer(answerOf({ sets: [days("2026-12-18", "2026-12-20")], rows: [sale("x", 2, "2026-12-20"), sale("y", 1, "2026-12-22")], more: "rest" }));
    await settle();
    expect(hub.rows[1]!.args).toEqual({ more: "rest" });
    expect([one.sum, other.sum, day.sum]).toEqual([["waiting"], ["waiting"], ["waiting", 2]]);
    hub.rows[1]!.answer(answerOf({ sets: [days("2026-12-22", "2026-12-23")], rows: [sale("z", 4, "2026-12-23")] }));
    await settle();
    expect([one.sum, other.sum]).toEqual([["waiting", 19], ["waiting", 19]]);
  });

  it("does not let an answer that took its time bring back an older row, or one that is gone", async () => {
    const hub = start();
    const week = screen(hub, total, { from: "2026-12-23", to: TODAY });
    await settle();
    hub.frame("c:1.w:1", "c:1.w:5", sale("a", 100, TODAY, 5), gone("b", 5), gone("late", 5));
    hub.rows[0]!.answer(answerOf({ sets: [days("2026-12-23", TODAY)], rows: [sale("a", 5), sale("b", 7), sale("late", 9, "2026-12-23", 4), sale("c", 1, "2026-12-23")] }));
    await settle();
    expect(week.sum).toEqual(["waiting", 101]);
  });

  it("throws away an answer asked for before something was taken from the reader", async () => {
    const hub = start();
    const week = screen(hub, total, { from: "2026-12-23", to: TODAY });
    await settle();
    hub.say({ t: "revoke", what: { pages: [11] } });
    hub.rows[1]!.answer(answerOf({ sets: [days(TODAY)], rows: [sale("a", 5), sale("b", 7)] }));
    await settle();
    hub.rows[0]!.answer(answerOf({ sets: [days("2026-12-23", TODAY)], rows: [{ ...sale("theirs", 900, "2026-12-23"), p: 11 }] }));
    await settle();
    expect(new Set(week.sum)).toEqual(new Set(["waiting"]));
    expect(hub.rows[2]!.args).toEqual(hub.rows[0]!.args);
    hub.rows[2]!.answer(answerOf({ sets: [days("2026-12-23", TODAY)] }));
    await settle();
    expect(week.sum.at(-1)).toBe(12);
  });

  it("says what failed, tries again while somebody waits, and no longer than that", async () => {
    const hub = start();
    const week = screen(hub, total, { from: "2026-12-23", to: TODAY });
    await settle();
    hub.rows[0]!.fail(refusal(503));
    await settle();
    expect(week.now).toMatchObject({ state: "failed", error: { message: "503" }, asking: false });
    const asked = () => hub.rows.filter(({ args }) => args.need !== undefined).length;
    await settle(2 * SECOND);
    expect(asked()).toBe(2);
    expect(week.now).toMatchObject({ state: "failed", asking: true });
    hub.rows.at(-1)!.fail(refusal(503));
    await settle();
    week.close();
    await settle(60 * SECOND);
    expect(asked()).toBe(2);
  });

  it("has no answer of what the rows do not have, what they do not tell, and of a builder that failed", async () => {
    const hub = start();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const old = screen(hub, total, { from: "2024-01-01", to: "2024-01-01" });
    const broken = screen(hub, { operation: "broken", build: () => { throw new Error("no"); } }, {});
    const third = screen(hub, {
      operation: "third",
      build: (rows) => {
        const row = rows.of("sale", { days: { from: TODAY, to: TODAY } })[2];
        return row === undefined ? null : { sum: Number(row.x) };
      },
    }, {});
    await settle();
    hub.rows[0]!.answer(answerOf({ absent: [days("2024-01-01")] }));
    hub.frame("c:1.w:1", "c:1.w:2", sale("c", 9, TODAY, 2));
    await settle();
    expect(third.sum).toEqual(["absent", 9]);
    expect(old.sum).toEqual(["waiting", "absent"]);
    expect(broken.sum).toEqual(["absent"]);
    expect(errors).toHaveBeenCalledTimes(1);
    errors.mockRestore();
  });

  it("asks for the rest after the first drawing, and lets the oldest days nobody looks at go first", async () => {
    const hub = start();
    await settle(199);
    expect(hub.rows).toHaveLength(0);
    await settle(1);
    expect(hub.rows[0]!.args).toEqual({ tier: "1" });
    const many = Array.from({ length: 40_000 }, (_, index) => sale(`n${index}`, 1, index < 20_000 ? "2026-10-01" : "2026-11-01"));
    const october = screen(hub, total, { from: "2026-10-01", to: "2026-10-01" });
    hub.rows[0]!.answer(answerOf({ sets: [days("2026-10-01", TODAY)], rows: many }));
    await settle();
    expect(october.sum).toEqual(["waiting", 20_000]);
    const load = async (day: string, count: number) => {
      const shown = screen(hub, total, { from: day, to: day });
      await settle();
      hub.rows.at(-1)!.answer(answerOf({ sets: [days(day)], rows: Array.from({ length: count }, (_, index) => sale(`${day}:${index}`, 1, day)) }));
      await settle();
      expect(shown.sum).toEqual(["waiting", count]);
      shown.close();
    };
    // Too many; what is on the screen stays, though it is the oldest.
    await load("2026-09-01", 30_000);
    expect(october.sum).toHaveLength(2);
    october.close();
    await load("2026-12-25", 1);
    expect(hub.tab.store.size).toBeLessThanOrEqual(60_000);
    expect(screen(hub, total, { from: "2026-09-01", to: "2026-09-01" }).sum).toEqual(["waiting"]);
    expect(screen(hub, total, { from: "2026-10-01", to: "2026-10-01" }).sum).toEqual([20_000]);
  });
});

describe("a tab that has nothing to go on with", () => {
  it.each([
    ["Hub's rows are of another shape", { t: "hello", epoch: "e", cursor: "c:1.w:1", build: "b", schema: 2, now: "2026-12-24T09:00:20Z", health: HEALTHY }],
    ["this code does not read them any more", { t: "upgrade", build: "b", compatible: false }],
  ] satisfies [string, WbEvent][])("keeps what it shows and asks nothing more when %s", async (_name, event) => {
    const hub = start();
    const today = screen(hub, total, { from: TODAY, to: TODAY });
    await settle();
    hub.say(event);
    await settle(60 * SECOND);
    expect(hub.seen.otherBuilds).toEqual(["b"]);
    expect([hub.streams.length, hub.rows.length]).toEqual([1, 0]);
    expect(today.sum).toEqual([12]);
    expect(hub.tab.status.stands).toBe(true);
  });

  it("goes on through a new build that reads the same rows, and a Hub that refuses them or does not answer", async () => {
    const hub = start();
    const today = screen(hub, total, { from: TODAY, to: TODAY });
    await settle();
    hub.say({ t: "upgrade", build: "b", compatible: true });
    hub.streams[0]!.fail(refusal(404));
    await settle(200);
    hub.rows[0]!.fail(refusal(503));
    await settle();
    expect(hub.tab.status.stands).toBe(true);
    await settle(60 * SECOND);
    expect(hub.seen.otherBuilds).toEqual([]);
    expect(hub.streams.length).toBeGreaterThan(1);
    expect(hub.rows.length).toBeGreaterThan(1);
    expect(new Set(today.sum)).toEqual(new Set([12]));
  });

  it("opened without its rows and refused them, says so, and «Повторить» asks at once", async () => {
    const hub = start(null);
    const today = screen(hub, total, { from: TODAY, to: TODAY });
    await settle();
    hub.rows[0]!.fail(refusal(404));
    await settle();
    expect(today.sum).toEqual(["waiting", "failed"]);
    // Not «there is no such thing»: the refusal is of the rows.
    expect(today.now).toMatchObject({ asking: false, error: { message: "Hub gives no rows" } });
    expect([hub.seen.nothing, hub.streams.length]).toEqual([1, 0]);
    hub.tab.retry();
    await settle();
    expect(hub.rows).toHaveLength(2);
    expect(today.now).toMatchObject({ state: "failed", asking: true });
    hub.rows[1]!.answer(answerOf({ sets: [days(TODAY)], rows: [sale("a", 5)] }));
    await settle();
    expect(today.sum.at(-1)).toBe(5);
    expect(hub.streams).toHaveLength(1);
  });

  it("gives a screen no number of a part of the period, and Hub's own where the screen asks it", async () => {
    const client = new QueryClient();
    client.setQueryData(["total"], { sum: 99, at: "" });
    const asked = vi.fn();
    const ask = { queryKey: ["total"], queryFn: async () => { asked(); return { sum: 1, at: "" }; }, staleTime: Infinity };
    const draw = (read: () => { data: { sum: number } | undefined; isPending: boolean; hub?: { isRefetchError: boolean } | null }) => {
      const Screen = () => {
        const { data, isPending, hub } = read();
        return `${data?.sum ?? "none"} ${isPending}${hub?.isRefetchError ? " old" : ""}`;
      };
      return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Screen)));
    };
    const rows = (from: string) => draw(() => useAnswer(total, { from, to: TODAY }));
    const orHub = (from: string) => draw(() => useAnswerOrAsk(total, { from, to: TODAY }, ask));
    // The extension's frame of version 2.
    expect(orHub(TODAY)).toBe("99 false");
    const hub = start();
    setRowsTab(hub.tab);
    expect([rows(TODAY), orHub(TODAY)]).toEqual(["12 false", "12 false"]);
    expect([rows("2026-12-01"), orHub("2026-12-01")]).toEqual(["none true", "none true"]);
    screen(hub, total, { from: "2026-12-01", to: TODAY });
    await settle();
    hub.rows[0]!.answer(answerOf({ absent: [days("2026-12-01", "2026-12-23")] }));
    await settle();
    expect([rows("2026-12-01"), orHub("2026-12-01")]).toEqual(["none false", "99 false"]);
    // Read again without success, Hub's answer stays and is told to be old; what the rows answer is none of its business.
    client.getQueryCache().find({ queryKey: ["total"] })!.setState({ status: "error", error: new Error("502") });
    expect([orHub("2026-12-01"), orHub(TODAY)]).toEqual(["99 false old", "12 false"]);
    setRowsTab(null);
    expect(asked).not.toHaveBeenCalled();
  });

  it("tells a period alone where the one before it cannot be told, and leaves Hub what no builder tells so", () => {
    const client = new QueryClient();
    client.setQueryData(["total"], { sum: 99, at: "" });
    const compared: WbBuilder<{ from: string; to: string; alone?: true }, { sum: number; at: string } | null> = {
      operation: "compared", alone: true, build: (rows, query, viewer, now) => (query.alone ? total.build(rows, query, viewer, now) : null),
    };
    const { alone: _alone, ...unaware } = compared;
    const draw = (builder: typeof compared) => {
      const Screen = () => {
        const { data, hub } = useAnswerOrAsk(builder, { from: TODAY, to: TODAY }, { queryKey: ["total"], queryFn: () => Promise.resolve({ sum: 1, at: "" }), staleTime: Infinity });
        return `${data?.sum ?? "none"} of ${hub === null ? "the rows" : "Hub"}`;
      };
      return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Screen)));
    };
    setRowsTab(start().tab);
    expect([draw(compared), draw(unaware)]).toEqual(["12 of the rows", "99 of Hub"]);
    setRowsTab(null);
    expect(draw(compared)).toBe("99 of Hub");
  });
});

describe("the connection", () => {
  const word = (state: LinkState, asOf: string) => freshWords({ state: state === "down" ? "offline" : "ok", asOf: Date.parse(`2026-12-24T${asOf}Z`) });

  it("is no more after ten seconds without a byte, and says since when", async () => {
    const hub = start();
    await settle(3 * SECOND);
    hub.beat();
    await settle(9 * SECOND);
    expect(hub.tab.status.stands).toBe(false);
    await settle(SECOND);
    expect(hub.tab.status.of(new Set())).toEqual({ state: "offline", asOf: NOW + 3 * SECOND });
    expect(freshWords(hub.tab.status.of(new Set()))).toBe(word("down", "09:00:23"));
    await settle(5 * SECOND);
    hub.beat();
    expect(hub.tab.status.of(new Set()).state).toBe("ok");
  });

  it("asks for frames as answers where the stream does not speak, and tries the stream again in ten minutes", async () => {
    const hub = start();
    await settle(5 * SECOND);
    expect(hub.streams[0]!.args.signal.aborted).toBe(true);
    await settle(3 * SECOND);
    expect(hub.polls.map(({ args }) => args)).toEqual([{ at: expect.objectContaining({ cursor: "c:1.w:1" }), wait: 7 }]);
    hub.polls[0]!.answer([{ t: "rows", prev: "c:1.w:1", cursor: "c:1.w:2", changes: [sale("a", 6, TODAY, 2)], at: "" }]);
    await settle(SECOND);
    expect(hub.polls[1]!.args.at.cursor).toBe("c:1.w:2");
    for (let at = 1; at < 1_000 && hub.streams.length === 1; at += 1) {
      hub.polls.at(-1)!.answer([]);
      await settle(3 * SECOND);
    }
    expect(hub.tab.status.stands).toBe(false);
    expect(Date.now() - NOW).toBeGreaterThan(600 * SECOND);
    expect(Date.now() - NOW).toBeLessThan(620 * SECOND);
  });

  it("leaves a stream that broke twice in a minute, but not one that Hub ended itself", async () => {
    const hub = start();
    for (let at = 0; at < 4; at += 1) {
      await settle(at === 0 ? 0 : 3 * SECOND);
      hub.beat();
      hub.say({ t: "bye", retryMs: 1_000 });
      hub.streams.at(-1)!.answer();
      await settle(1_100);
      // Everybody was told at once, and does not come back at once.
      expect(hub.streams).toHaveLength(at + 1);
    }
    await settle(3 * SECOND);
    for (let at = 0; at < 2; at += 1) {
      hub.beat();
      hub.streams.at(-1)!.fail(new Error("broken"));
      await settle(2_100);
    }
    expect(hub.streams).toHaveLength(6);
    expect(hub.polls).toHaveLength(1);
  });

  it("is made anew after a sleep without a word of a break, and let go of in a tab nobody sees", async () => {
    const hub = start();
    await settle();
    hub.beat();
    // The machine slept: its timers went off an hour late.
    vi.setSystemTime(NOW + 3_600 * SECOND);
    await settle(10 * SECOND);
    expect(hub.seen.links).toEqual(["up", "catching"]);
    expect(hub.streams).toHaveLength(2);
    hub.beat();
    hub.hide();
    hub.beat();
    await settle(60 * SECOND);
    expect(hub.streams.at(-1)!.args.signal.aborted).toBe(true);
    await settle(600 * SECOND);
    expect(hub.streams).toHaveLength(2);
    expect(hub.seen.links).not.toContain("down");
    hub.show();
    await settle();
    expect(hub.streams).toHaveLength(3);
  });
});

describe("what is said of the data's age", () => {
  it("can show an empty shift while its inputs are audited, but waits if the summary itself is in doubt", async () => {
    const hub = start(stateOf({
      sets: [{ kind: "page" }, { kind: "pulsePage" }],
      rows: [
        { k: "page", i: "10", r: 1, x: { label: "sample", model: { name: "Sample" } } },
        { k: "pulsePage", i: "10", p: 10, r: 1, x: { counts: { shift: 0 }, named: { shift: [] } } },
      ] as unknown as WireRow[],
    }));
    setRowsTab(hub.tab);
    await settle();
    hub.beat();
    const asOf = new Date(NOW - SECOND).toISOString();
    const inputs = { kind: "pulse" as const, asOf };
    const summary = { kind: "pulsePage" as const, asOf };
    const inherited = { ...HEALTHY, unverified: [inputs, { ...summary, inherited: true as const }] };
    const status = () => hub.tab.status.of(new Set(["pulse", "pulsePage"]));
    function Screen() {
      const short = useSummary("pulsePage", fanPulseAheadBuilder, { pageLabel: "sample", queue: "shift" });
      return short?.rows.length ?? "waiting";
    }
    const draw = () => renderToStaticMarkup(createElement(Screen));
    hub.say({ t: "state", health: inherited });
    const warning = status();
    expect(warning.state).toBe("checking");
    expect(draw()).toBe("0");
    hub.beat({ chat: 9_000, work: 0 });
    expect(draw()).toBe("waiting");
    hub.beat();
    expect(draw()).toBe("0");
    const presence: WbNeed = { kind: "presence", keys: ["10"] };
    hub.tab.loader.want([presence])();
    await settle();
    hub.say({ t: "state", health: { ...inherited, rebuilding: ["pulse"] } });
    expect(draw()).toBe("waiting");
    hub.say({ t: "state", health: { ...HEALTHY, unverified: [inputs, summary] } });
    expect(status()).toBe(warning);
    expect(draw()).toBe("waiting");
    // This read started before the stream reported the broken directory. Its rows still belong here.
    hub.rows[0]!.answer(answerOf({ health: inherited, sets: [presence] }));
    await settle();
    expect(hub.tab.store.source.read("presence", presence)).toEqual([]);
    expect(draw()).toBe("waiting");
    hub.say({ t: "state", health: HEALTHY });
    expect(draw()).toBe("0");
  });

  it("is about the kinds on the screen, the worst of it first, and nothing when all is well", async () => {
    const hub = start();
    await settle();
    const of = (...kinds: WbKindName[]) => freshWords(hub.tab.status.of(new Set(kinds)));
    hub.beat();
    expect(of("sale", "ledgerPay")).toBe("");
    hub.beat({ chat: 9_000, work: 1_000 });
    expect([of("sale"), of("pulse")]).toEqual(["", "Обновляется"]);
    hub.say({ t: "state", health: { unverified: [{ kind: "sale", asOf: "2026-12-24T08:05:00Z" }], rebuilding: ["shift"], ledger: { ok: false, asOf: "2026-12-24T07:30:00Z" } } });
    expect([of("sale", "shift"), of("shift"), of("ledgerPay"), of("page")]).toEqual([
      "Проверяем, данные на 11:05", "Обновляется", "Данные ledger на 10:30", "",
    ]);
    hub.beat();
    hub.tab.status.setWritten("c:0.w:4", false);
    expect([of("page"), of("presence")]).toEqual(["Обновляется", ""]);
    hub.frame("c:1.w:1", "c:1.w:4");
    expect(of("page")).toBe("");
  });

  it("keeps a later read's health when an earlier page arrives last, and still accepts recovery", async () => {
    const hub = start();
    const kinds = new Set<WbKindName>(["pulsePage"]);
    const pages = [10, 11, 12].map((id) => ({ kind: "pulse", pages: [id] } as const));
    const health = { ...HEALTHY, unverified: [{ kind: "pulsePage" as const, asOf: new Date(NOW).toISOString() }] };
    const ready = () => hub.tab.status.canUseSummary("pulsePage", kinds);
    hub.tab.loader.want(pages)();
    await settle();
    hub.rows[1]!.answer(answerOf({ health, sets: [pages[1]!] }));
    await settle();
    expect(ready()).toBe(false);
    hub.rows[0]!.answer(answerOf({ sets: [pages[0]!] }));
    await settle();
    expect(hub.tab.store.source.read("pulse", pages[0]!)).toEqual([]);
    expect(ready()).toBe(false);
    hub.rows[2]!.answer(answerOf({ sets: [pages[2]!] }));
    await settle();
    expect(ready()).toBe(true);
  });
});

describe("the person's own write", () => {
  const TODAYS = { from: TODAY, to: TODAY };
  /** The write is answered by Hub now; `done` — whoever pressed has their answer. */
  const press = (hub: Opened, cursor: WbCursor, pending = false) => {
    const write = { done: false };
    void hub.tab.wrote(cursor, pending).then(() => { write.done = true; });
    return write;
  };

  it("is answered once the rows have it, and a second later when they are late", async () => {
    const hub = start();
    const today = screen(hub, total, TODAYS);
    await settle();
    hub.beat();
    const early = press(hub, "c:1.w:1");
    await settle();
    expect(early.done).toBe(true);
    const written = press(hub, "c:1.w:3");
    hub.frame("c:1.w:1", "c:1.w:2");
    await settle(500);
    expect(written.done).toBe(false);
    hub.frame("c:1.w:2", "c:1.w:3", sale("a", 50, TODAY, 3));
    await settle();
    expect([written.done, today.sum]).toEqual([true, [12, 57]]);
    const late = press(hub, "c:1.w:9");
    await settle(SECOND);
    expect(late.done).toBe(true);
    expect(hub.tab.status.of(new Set(["sale"])).state).toBe("updating");
  });

  it("asks at once where the frames come as answers", async () => {
    const hub = start();
    await settle(8 * SECOND);
    hub.polls[0]!.answer([]);
    await settle();
    expect(hub.polls).toHaveLength(1);
    press(hub, "c:1.w:2");
    await settle();
    expect(hub.polls).toHaveLength(2);
  });

  it("that moved no row of theirs is waited for until Hub has answered everything written before it", async () => {
    const hub = start();
    await settle();
    hub.beat();
    press(hub, "c:1.w:2", true);
    const state = () => hub.tab.status.of(new Set(["sale"])).state;
    await settle(700);
    hub.beat({ chat: 0, work: 900 });
    expect(state()).toBe("updating");
    await settle(5 * SECOND);
    hub.beat({ chat: 6_000, work: 100 });
    expect(state()).toBe("ok");
    // Hub said for sure: it is on its way, whatever the lanes say.
    press(hub, "c:1.w:2");
    await settle(5 * SECOND);
    hub.beat();
    expect(state()).toBe("updating");
  });

  it("leaves the screen as it was drawn while a row plays its leaving, but for what is taken from the reader", async () => {
    const hub = start(stateOf({ sets: [days(TODAY)], rows: [sale("a", 5), sale("b", 7), { ...sale("c", 1), p: 11 }] }));
    const today = screen(hub, total, TODAYS);
    await settle();
    const [mine, another] = [hub.tab.answers.hold("sale"), hub.tab.answers.hold("sale")];
    hub.frame("c:1.w:1", "c:1.w:2", gone("a", 2));
    mine();
    expect(today.sum).toEqual([13]);
    another();
    expect(today.sum).toEqual([13, 8]);
    hub.tab.answers.hold("sale");
    hub.say({ t: "revoke", what: { pages: [11] } });
    expect(today.sum).toEqual([13, 8, "waiting"]);
  });

  it("takes off the screen the row Hub is late to take off: its next word stands, and none brings the row back", async () => {
    const hidden = async () => {
      const hub = start(stateOf({ sets: [{ kind: "sale" }], rows: [sale("a", 5), sale("b", 7), sale("c", 1), { ...sale("d", 3), p: 11 }] }));
      const today = screen(hub, total, TODAYS);
      await settle();
      hub.tab.store.hide("sale", (row) => row.i !== "c", 60 * SECOND);
      expect(today.sum).toEqual([16, 1]);
      return { hub, today };
    };
    const { hub, today } = await hidden();
    hub.frame("c:1.w:1", "c:1.w:2", gone("a", 2));
    await settle(60 * SECOND);
    // «a» is gone for good, «b» and «d» Hub has said nothing of.
    expect(today.sum.at(-1)).toBe(11);

    const taken = await hidden();
    taken.hub.say({ t: "revoke", what: { pages: [11] } });
    taken.hub.rows.at(-1)!.answer(answerOf({ sets: [{ kind: "sale" }], rows: [sale("c", 1)] }));
    await settle(60 * SECOND);
    // What was taken from the reader meanwhile is not given back.
    expect(taken.today.sum.at(-1)).toBe(1);
  });

  it("is in what the screen reads again after it", async () => {
    const hub = start();
    setRowsTab(hub.tab);
    let again: () => Promise<{ data: { sum: number } | undefined }> = async () => ({ data: undefined });
    const Screen = () => {
      again = useAnswer(total, TODAYS).refetch;
      return "";
    };
    renderToStaticMarkup(createElement(Screen));
    await settle();
    hub.frame("c:1.w:1", "c:1.w:2", gone("b", 2));
    expect((await again()).data?.sum).toBe(5);
  });
});

describe("the page's own rows", () => {
  const page = (text: string | null) => {
    const script = { textContent: text, removed: false, remove() { this.removed = true; } };
    return { script, take: (preview: number | null = null) => takeSnapshot({ getElementById: () => (text === null ? null : script) } as unknown as Document, preview) };
  };

  it("are taken once and leave the document; a page without them or with a broken piece has none", () => {
    const whole = page(JSON.stringify({ v: 1, me: null, build: "a" }));
    expect(whole.take()).toEqual({ v: 1, me: null, build: "a" });
    expect(whole.script.removed).toBe(true);
    expect([page(null), page("{\"v\":1,"), page("null"), page("{\"v\":2}")].map((one) => one.take())).toEqual([null, null, null, null]);
  });

  it("a preview accepts only the selected reader's entire snapshot, and never starts another document with it", () => {
    const preview = { v: 1, previewId: 7, me: { user: { id: 7, role: "chatter" } }, viewer: { userId: 7, role: "chatter", owner: false }, home: { userId: 7 } };
    expect(page(JSON.stringify(preview)).take(7)).toEqual(preview);
    expect(page(JSON.stringify(preview)).take()).toBeNull();
    expect(page(JSON.stringify(preview)).take(8)).toBeNull();
    for (const change of [
      { previewId: undefined }, { me: null }, { me: { user: { id: 7, role: "owner" } } }, { me: { user: { id: 8, role: "chatter" } } },
      { viewer: { ...preview.viewer, owner: true } }, { viewer: { ...preview.viewer, userId: 8 } }, { viewer: undefined }, { home: { userId: 8 } },
    ]) expect(page(JSON.stringify({ ...preview, ...change })).take(7)).toBeNull();
  });

  it("that come behind the first screen are waited for, not asked for; what did not come is asked for at once", async () => {
    let come!: (rest: WbSnapshotRest | null) => void;
    const hub = open({ ...stateOf({ sets: [days(TODAY)], rows: [sale("a", 5)] }), rest: [days("2026-12-22", "2026-12-23"), days("2026-12-01")] }, new Promise((resolve) => { come = resolve; }));
    const three = screen(hub, total, { from: "2026-12-22", to: TODAY });
    const lost = screen(hub, total, { from: "2026-12-01", to: "2026-12-01" });
    const other = screen(hub, total, { from: "2026-11-01", to: "2026-11-01" });
    await settle(1_000);
    // Neither the walk through everything is begun meanwhile.
    expect(hub.rows.map(({ args }) => args)).toEqual([{ need: [wbNeedText(days("2026-11-01"))] }]);
    come({ sets: [days("2026-12-22", "2026-12-23")], rows: [sale("b", 7, "2026-12-23"), sale("a", 1, TODAY, 0)] });
    await settle();
    expect(three.sum).toEqual(["waiting", 12]);
    expect([lost.sum, other.sum]).toEqual([["waiting"], ["waiting"]]);
    expect(hub.rows.slice(1).map(({ args }) => args)).toEqual(expect.arrayContaining([{ need: [wbNeedText(days("2026-12-01"))] }, { tier: "1", held: [wbNeedText(days("2026-12-22", "2026-12-23"))] }]));
    expect(hub.rows).toHaveLength(3);
  });
});

describe("the rows of a visit before", () => {
  /** Cache Storage as browsers have it: a cache that is deleted stays with whoever has opened it, and nobody else finds it. */
  class Storage {
    private readonly here = new Map<string, Map<string, Response>>();
    readonly open = async (name: string) => {
      const cache = this.here.get(name) ?? new Map<string, Response>();
      this.here.set(name, cache);
      return { match: async (key: string) => cache.get(key)?.clone(), put: async (key: string, answer: Response) => void cache.set(key, answer) } as unknown as Cache;
    };
    readonly delete = async (name: string) => this.here.delete(name);
    /** What the next opening would find. */
    async copy() {
      const answer = [...this.here.values()].flatMap((cache) => [...cache.values()]);
      return answer.length === 0 ? null : JSON.parse(await answer[0]!.clone().text()) as { cursor: WbCursor; readAt: number; sets: WbNeed[]; rows: WireChange[] };
    }
  }
  const report = { k: "report", i: "7", r: 1, d: TODAY, x: 1 } as unknown as WireRow;
  const PAGE = { sets: [days(TODAY)], rows: [sale("a", 5)] };
  const MONTH = days("2026-11-24", TODAY);
  /** The copy is written when the test says that nobody needs the machine. */
  const world = () => {
    const storage = new Storage();
    const idle: (() => void)[] = [];
    return {
      storage,
      write: async () => {
        for (const then of idle.splice(0)) then();
        await settle();
      },
      visit(change: Partial<WbRowsState> = {}, page: Partial<WbRowsState> | null = PAGE, painted?: Promise<void>) {
        const hub = open(page === null ? null : stateOf({ ...page, ...change }), undefined, new RowsKeeper(storage, (then) => { idle.push(then); }, painted));
        opened.push(hub);
        return hub;
      },
    };
  };
  type World = ReturnType<typeof world>;
  /** One visit, read whole and left: `a` 5 of today, `b` 7 and `c` 1 of the days before. */
  const visited = async (at: World = world(), change: Partial<WbRowsState> = {}) => {
    const hub = at.visit(change);
    await settle(200);
    hub.rows[0]!.answer(answerOf({ ...change, sets: [MONTH, { kind: "report", keys: ["7"] }], rows: [sale("b", 7, "2026-12-01"), sale("c", 1, "2026-12-02"), report] }));
    await settle();
    await at.write();
    return { ...at, hub };
  };
  const asked = (hub: Opened) => hub.rows.map(({ args }) => args);
  /** Without a silence of the stream meanwhile. */
  const later = (ms: number) => { vi.setSystemTime(Date.now() + ms); };

  it("join the page's once Hub has said what changed since, and nothing else is asked for", async () => {
    const { storage, visit, write, hub: before } = await visited();
    before.frame("c:1.w:1", "c:1.w:2", gone("c", 2));
    before.hide();
    // A minute has not passed since the copy was made.
    await write();
    expect(await storage.copy()).toMatchObject({ cursor: "c:1.w:1", sets: [days(TODAY), MONTH], rows: [sale("a", 5), sale("b", 7, "2026-12-01"), sale("c", 1, "2026-12-02")] });
    later(60 * SECOND);
    before.hide();
    await write();
    expect(await storage.copy()).toEqual({ cursor: "c:1.w:2", readAt: NOW + 200, sets: [days(TODAY), MONTH], rows: [sale("a", 5), sale("b", 7, "2026-12-01"), gone("c", 2)] });

    const hub = visit({ cursor: "c:1.w:5", rows: [sale("a", 6, TODAY, 5)] });
    await settle(200);
    const month = screen(hub, total, { from: "2026-11-24", to: TODAY });
    const older = screen(hub, total, { from: "2026-11-01", to: "2026-11-01" });
    await settle();
    expect(asked(hub)).toEqual([{ since: "c:1.w:2", epoch: "e", rights: "r" }, { need: [wbNeedText(days("2026-11-01"))] }]);
    // The stream goes on from the page's own place meanwhile, and what it says stands.
    expect(hub.streams[0]!.args.at.cursor).toBe("c:1.w:5");
    hub.frame("c:1.w:5", "c:1.w:7", sale("d", 100, "2026-12-03", 7), gone("b", 6));
    expect(month.sum).toEqual(["waiting"]);
    hub.rows[0]!.answer(answerOf({ cursor: "c:1.w:6", changes: [sale("a", 6, TODAY, 5), sale("b", 8, "2026-12-01", 5), sale("e", 20, "2026-12-04", 4), gone("c", 2)] }));
    await settle(SECOND);
    expect([month.sum, older.sum]).toEqual([["waiting", 126], ["waiting"]]);
    expect(hub.rows).toHaveLength(2);
    later(60 * SECOND);
    hub.hide();
    await write();
    // Of the visit that read them whole, however many went by.
    expect(await storage.copy()).toMatchObject({ cursor: "c:1.w:7", readAt: NOW + 200 });
  });

  it("waits for the saved month on an early switch but never shows it before Hub confirms the changes", async () => {
    const { visit } = await visited();
    const painted = new Promise<void>((done) => { setTimeout(done, 40); });
    const hub = visit({}, PAGE, painted);
    await settle(39);
    expect(hub.rows).toHaveLength(0);
    await settle(61);
    const month = screen(hub, total, { from: "2026-11-24", to: TODAY });
    await settle(200);
    expect(asked(hub)).toEqual([{ since: "c:1.w:1", epoch: "e", rights: "r" }]);
    expect(month.sum).toEqual(["waiting"]);
    hub.rows[0]!.answer(answerOf({ cursor: "c:1.w:2", changes: [gone("b", 2)] }));
    await settle();
    expect(month.sum).toEqual(["waiting", 6]);
    expect(hub.rows).toHaveLength(1);
  });

  it.each([["custom", "customDetail"], ["reportCard", "report"]] as const)("keeps %s paired with %s when a saved visit catches up before the stream", async (card, details) => {
    const { visit } = await visited();
    const header = (r: number) => ({ k: card, i: "c", r, x: {} } as WireRow);
    const detail = (r: number) => ({ k: details, i: "c", r, x: {} } as WireRow);
    const hub = visit({ sets: [{ kind: card }, { kind: details, keys: ["c"] }], rows: [header(1), detail(1)] });
    const pair = () => ([card, details] as const).map((kind) =>
      hub.tab.store.source.read(kind, { keys: ["c"] })?.[0]?.r);
    const states: ReturnType<typeof pair>[] = [];
    hub.tab.store.watch({ kinds: () => new Set([card, details]), wake: () => states.push(pair()) });
    await settle(200);
    hub.rows[0]!.answer(answerOf({ cursor: "c:1.w:2", changes: [header(2)] }));
    await settle();
    expect(pair()).toEqual([1, 1]);
    expect(hub.rows[1]!.args).toMatchObject({ since: "c:1.w:1", workOnly: "1" });
    hub.rows[1]!.answer(answerOf({ cursor: "c:1.w:2", changes: [header(2), detail(2)] }));
    await settle();
    expect(pair()).toEqual([2, 2]);
    expect(states.every(([a, b]) => a === b)).toBe(true);
    expect(hub.tab.store.base?.cursor).toBe("c:1.w:1");
  });

  it.each(["503", "revoked"])("takes a period once the stream reaches it during a slow restore, then observes a late %s", async (late) => {
    const { visit } = await visited();
    const hub = visit({ sets: [{ kind: "report", keys: ["7"] }], rows: [report] });
    await settle(100);
    const cursor = "c:1.w:2", earlier = "2026-11-02";
    hub.rows[0]!.answer(answerOf({ cursor, changes: [gone("b", 2)] }));
    await settle();
    const chart = screen(hub, total, { from: earlier, to: earlier });
    await settle();
    expect(hub.rows[1]?.args.workOnly).toBe("1");
    hub.rows[2]!.answer(answerOf({ cursor, sets: [days(earlier)], rows: [sale("s", 42, earlier)] }));
    await settle(2 * SECOND);
    expect(hub.rows.at(-1)?.args.tier).toBe("1");
    hub.frame("c:1.w:1", cursor, { ...report, r: 2 });
    await settle();
    expect(chart.sum.at(-1)).toBe(42);
    if (late === "503") hub.rows[1]!.fail(refusal(503));
    else hub.rows[1]!.answer(answerOf({ rights: "other", viewer: packViewer({ ...VIEWER, userId: 2 }), changes: null }));
    await settle();
    expect(chart.sum.at(-1)).toBe(late === "503" ? 42 : "waiting");
  });

  it.each([["custom", "customDetail"], ["reportCard", "report"]] as const)("waits for updates to a pending %s detail, even after prefetch released it", async (card, details) => {
    const { visit } = await visited();
    const header = (r: number) => ({ k: card, i: "c", r, x: {} } as WireRow);
    const detail = (r: number) => ({ k: details, i: "c", r, x: {} } as WireRow);
    const key = { kind: details, keys: ["c"] };
    const hub = visit({ sets: [{ kind: card }], rows: [header(1)] }, PAGE, new Promise((done) => { setTimeout(done, 100); }));
    hub.tab.loader.want([key])();
    await settle(200);
    expect(hub.rows[0]?.args.need).toEqual([wbNeedText(key)]);
    hub.rows[1]!.answer(answerOf({ cursor: "c:1.w:2", changes: [header(2)] }));
    await settle();
    const pair = () => ([card, details] as const).map((kind) =>
      hub.tab.store.source.read(kind, { keys: ["c"] })?.[0]?.r);
    hub.rows[0]!.answer(answerOf({ sets: [key], rows: [detail(1)] }));
    await settle();
    expect(pair()).toEqual([1, 1]);
    expect(hub.rows[2]?.args.workOnly).toBe("1");
    hub.rows[2]!.answer(answerOf({ cursor: "c:1.w:2", changes: [header(2), detail(2)] }));
    await settle();
    expect(pair()).toEqual([2, 2]);
  });

  it("skips extra work for an old card in the cache when no details are open", async () => {
    const { visit } = await visited();
    const hub = visit({ cursor: "c:1.w:3" });
    await settle(200);
    hub.rows[0]!.answer(answerOf({ cursor: "c:1.w:4", changes: [{ k: "reportCard", i: "7", r: 2, del: 1 }] }));
    await settle();
    expect(hub.rows).toHaveLength(1);
    expect(hub.tab.store.source.read("sale", MONTH)).not.toBeNull();
  });

  it("catches up details of a report even when its list card did not change", async () => {
    const { visit } = await visited();
    const hub = visit({ sets: [{ kind: "report", keys: ["7"] }], rows: [report] });
    await settle(200);
    hub.rows[0]!.answer(answerOf({ cursor: "c:1.w:3", changes: [gone("b", 2)] }));
    await settle();
    expect(hub.rows[1]?.args).toMatchObject({ workOnly: "1" });
    hub.rows[1]!.answer(answerOf({ cursor: "c:1.w:3", changes: [gone("b", 2), { ...report, r: 3 }] }));
    await settle();
    expect(hub.tab.store.source.read("report", { keys: ["7"] })?.[0]?.r).toBe(3);
  });

  it.each([0, 1_500])("keeps a slow but validated saved copy even if the first paint takes %i ms", async (delay) => {
    const { visit } = await visited();
    const painted = new Promise<void>((done) => { setTimeout(done, delay); });
    const hub = visit({}, PAGE, painted);
    await settle(delay + 1_200);
    expect(asked(hub)).toEqual([{ since: "c:1.w:1", epoch: "e", rights: "r" }]);
    hub.rows[0]!.answer(answerOf({ changes: [gone("b", 2)] }));
    await settle(2 * SECOND);
    expect(hub.tab.store.source.read("sale", MONTH)?.map((row) => row.i).sort()).toEqual(["a", "c"]);
    expect(hub.rows).toHaveLength(1);
  });

  it("discards a late cache check and releases background loading before the transport gives up", async () => {
    const { visit } = await visited();
    const hub = visit();
    await settle(2 * SECOND);
    expect(hub.rows[1]?.args.tier).toBe("1");
    hub.rows[1]!.answer(answerOf({ sets: [MONTH], rows: [] }));
    await settle();
    hub.rows[0]!.answer(answerOf({ changes: [] }));
    await settle();
    expect(hub.tab.store.source.read("sale", MONTH)?.map((row) => row.i)).toEqual(["a"]);
  });

  it("allows an interactive read past a stuck saved copy and ignores its older sales when it arrives", async () => {
    const { visit } = await visited();
    const hub = visit();
    await settle(200);
    const month = screen(hub, total, { from: "2026-11-24", to: TODAY });
    await settle(1_500);
    const missing = days("2026-11-24", "2026-12-23");
    expect(hub.rows[1]!.args).toEqual({ need: [wbNeedText(missing)] });
    hub.rows[1]!.answer(answerOf({ sets: [missing], rows: [sale("b", 9, "2026-12-01", 2), sale("c", 1, "2026-12-02")] }));
    await settle();
    expect(month.sum.at(-1)).toBe(15);
    hub.rows[0]!.answer(answerOf({ changes: [] }));
    await settle();
    expect(month.sum.at(-1)).toBe(15);
  });

  it.each([200, 1_600])("honours a loss of access even when the copy check takes %i ms", async (delay) => {
    const { visit, storage } = await visited();
    const hub = visit();
    const today = screen(hub, total, { from: TODAY, to: TODAY });
    await settle(delay);
    hub.rows[0]!.answer(answerOf({ rights: "other", viewer: packViewer({ ...VIEWER, userId: 2 }), changes: null }));
    await settle();
    expect(today.sum.at(-1)).toBe("waiting");
    expect(await storage.copy()).toBeNull();
    expect(asked(hub).slice(1)).toEqual(delay < SECOND ? [{ tier: "1" }] : [{ tier: "1" }, { tier: "1" }]);
    if (delay > SECOND) {
      hub.rows[1]!.answer(answerOf({ sets: [MONTH], rows: [sale("a", 9)] }));
      await settle();
      expect(today.sum.at(-1)).toBe("waiting");
    }
  });

  it.each<[string, (question: Opened["rows"][number]) => void]>([
    ["Hub does not go on from them", (question) => question.answer(answerOf({ changes: null }))],
    ["Hub is of another build", (question) => question.answer(answerOf({ build: "b", changes: [] }))],
    ["Hub refuses", (question) => question.fail(refusal(400))],
  ])("are not shown when %s: everything is asked for as without them", async (_why, answer) => {
    const { visit } = await visited();
    const hub = visit();
    await settle(200);
    const month = screen(hub, total, { from: "2026-11-24", to: TODAY });
    await settle(500);
    expect(asked(hub)).toHaveLength(1);
    answer(hub.rows[0]!);
    await settle();
    expect(asked(hub).slice(1)).toEqual([{ need: [wbNeedText(days("2026-11-24", "2026-12-23"))] }]);
    // The failed cache read has no authority over the tier, nor does the stalled period.
    await settle(SECOND);
    expect(asked(hub).at(-1)).toEqual({ tier: "1" });
    expect(month.sum).toEqual(["waiting"]);
  });

  it.each<[string, Partial<WbRowsState>]>([
    ["another login", { viewer: packViewer({ ...VIEWER, userId: 2 }) }],
    ["other rights", { rights: "r2" }],
    ["other revisions", { epoch: "e2" }],
    ["rows of another shape", { schema: 2 }],
    ["rows cut otherwise", { cut: "y" }],
  ])("are erased by a page of %s, and the tab they were of writes to nobody", async (_whose, change) => {
    for (const page of [PAGE, null]) {
      const { storage, visit, write, hub: before } = await visited();
      const hub = visit(change, page);
      await settle(200);
      // A page without rows learns whose it is from the first answer.
      if (page === null) hub.rows[0]!.answer(answerOf({ ...change, more: "2" }));
      await settle();
      expect(asked(hub)).toEqual(page === null ? [{ tier: "1" }, { more: "2" }] : [{ tier: "1" }]);
      expect(await storage.copy()).toBeNull();
      later(60 * SECOND);
      before.hide();
      await write();
      expect(await storage.copy()).toBeNull();
    }
  });

  it.each<[string, (hub: Opened, storage: Storage) => void]>([
    ["somebody signs out in another tab", (_hub, storage) => eraseKeptRows(storage)],
    ["a page is taken from the reader", (hub) => hub.say({ t: "revoke", what: { pages: [10] } })],
    ["the session is taken", (hub) => hub.say({ t: "revoke", what: "all" })],
    ["the reader's rights are others", (hub) => hub.say({ t: "resync", why: "rights" })],
    ["nobody is signed in any more", (hub) => hub.streams.at(-1)!.fail(refusal(401))],
  ])("are erased when %s, with what a tab was about to write", async (_why, happen) => {
    const { storage, write, visit, hub } = await visited();
    later(60 * SECOND);
    hub.hide();
    const neighbour = visit();
    await settle(200);
    expect(await storage.copy()).not.toBeNull();
    happen(hub, storage);
    await settle();
    await write();
    neighbour.rows[0]!.answer(answerOf({ changes: [] }));
    await settle();
    later(60 * SECOND);
    neighbour.hide();
    await write();
    expect(await storage.copy()).toBeNull();
  });

  it("are written of nothing that is not whole or not Hub's word, and once more after everything is read anew", async () => {
    const { storage, write, visit } = world();
    const hub = visit();
    await settle(200);
    hub.beat();
    hub.hide();
    await write();
    // The rest is still on its way.
    expect(await storage.copy()).toBeNull();
    hub.rows[0]!.answer(answerOf({ sets: [{ kind: "sale" }], rows: [sale("b", 7)] }));
    await settle();
    hub.tab.store.hide("sale", (row) => row.i === "b", 5 * SECOND);
    await write();
    expect(await storage.copy()).toBeNull();
    await settle(5 * SECOND);
    hub.hide();
    await write();
    expect((await storage.copy())?.rows).toEqual([sale("a", 5), sale("b", 7)]);

    later(60 * SECOND);
    hub.frame("c:1.w:8", "c:1.w:9");
    hub.hide();
    await write();
    expect(await storage.copy()).toMatchObject({ cursor: "c:1.w:1" });
    hub.rows.at(-1)!.answer(answerOf({ cursor: "c:1.w:9", sets: [{ kind: "sale" }], rows: [sale("b", 9, TODAY, 9)] }));
    await settle();
    await write();
    expect(await storage.copy()).toMatchObject({ cursor: "c:1.w:9", rows: [sale("b", 9, TODAY, 9)] });

    hub.show();
    await settle();
    hub.say({ t: "resync", why: "rights" });
    hub.rows.at(-1)!.answer(answerOf({ rights: "r2", cursor: "c:1.w:9", sets: [{ kind: "sale" }], rows: [sale("a", 5)] }));
    await settle();
    await write();
    const next = visit({ rights: "r2" });
    await settle(200);
    expect(asked(next)).toEqual([{ since: "c:1.w:9", epoch: "e", rights: "r2" }]);
  });

  it("do not come back when something is taken from the reader while Hub is asked", async () => {
    const { visit } = await visited();
    const hub = visit();
    await settle(200);
    hub.say({ t: "revoke", what: { pages: [10] } });
    const month = screen(hub, total, { from: "2026-11-24", to: TODAY });
    expect(asked(hub)).toEqual([{ since: "c:1.w:1", epoch: "e", rights: "r" }, { tier: "1" }]);
    hub.rows[1]!.answer(answerOf({ sets: [MONTH], rows: [] }));
    await settle();
    hub.rows[0]!.answer(answerOf({ changes: [] }));
    await settle(SECOND);
    expect(month.sum).toEqual(["waiting", 0]);
    expect(hub.rows).toHaveLength(2);
  });

  it("are read whole again after a week, when they cannot be read, and where there is no place for them", async () => {
    const { storage, visit } = await visited();
    vi.setSystemTime(NOW + 8 * 86_400_000);
    const late = visit();
    await settle(200);
    expect(asked(late)).toEqual([{ tier: "1" }]);
    const broken = await visited();
    const cache = await broken.storage.open("wb-rows");
    const { headers } = (await cache.match("/workboard/rows"))!;
    await cache.put("/workboard/rows", new Response("{\"cursor\":", { headers }));
    const after = broken.visit();
    await settle(200);
    expect(asked(after)).toEqual([{ tier: "1" }]);
    const refused = async () => { throw new Error("SecurityError"); };
    const nowhere = open(stateOf(PAGE), undefined, new RowsKeeper({ open: refused, delete: refused }, (then) => then()));
    opened.push(nowhere);
    await settle(200);
    expect(asked(nowhere)).toEqual([{ tier: "1" }]);
    nowhere.rows[0]!.answer(answerOf({ sets: [MONTH] }));
    await settle();
    nowhere.say({ t: "revoke", what: { pages: [10] } });
    await settle();
    expect(await storage.copy()).not.toBeNull();
  });
});

describe("the reads that are not made of rows", () => {
  it("hear of a change of any kind by their topics", () => {
    for (const kind of Object.keys(WB_KIND_LANES)) expect(Array.isArray(topicsOf([{ k: kind as WbKindName, i: "1", r: 1, del: 1 }]))).toBe(true);
    expect(topicsOf([sale("a", 1), gone("b", 2), { k: "shift", i: "7:1", r: 1, del: 1 }])).toEqual(["sales", "shifts"]);
    expect(topicsOf([])).toEqual([]);
  });

  describe("ask again", () => {
    let client: QueryClient;
    let stops: Array<() => void>;
    beforeEach(() => {
      client = new QueryClient();
      stops = [];
    });
    afterEach(() => {
      stops.forEach((stop) => stop());
      client.clear();
    });
    /** A read a screen holds open: how many times it was asked again. */
    async function read(queryKey: readonly unknown[], answer: () => unknown = () => "data") {
      const asked = vi.fn(async () => answer());
      stops.push(new QueryObserver(client, { queryKey, queryFn: asked, staleTime: Infinity, retry: false }).subscribe(() => {}));
      await settle();
      asked.mockClear();
      return asked;
    }
    const custom: WireChange = { k: "custom", i: "1", r: 2, del: 1 };
    const counts = (...reads: ReturnType<typeof vi.fn>[]) => reads.map((one) => one.mock.calls.length);

    it("by the longest beginning that fits, a closed one when it is next opened", async () => {
      const notes = await read(["my-shifts", "report-notes", {}]);
      const period = await read(["my-shifts", "period", {}]);
      const other = await read(["learn", "pages"]);
      client.setQueryData(["customOrder", "K-1"], "closed");
      await settle(30 * SECOND);
      createRereader(client, { hidden: () => false }).hear([sale("a", 1), custom]);
      await settle();
      expect(counts(notes, period, other)).toEqual([0, 1, 0]);
      expect(client.getQueryState(["customOrder", "K-1"])?.isInvalidated).toBe(true);
    });

    it("at its pace where Hub's answer is dear, and the change is not lost", async () => {
      const notes = await read(["shifts", "report-notes", {}]);
      const { hear } = createRereader(client, { hidden: () => false });
      hear([sale("a", 1)]);
      await settle(59 * SECOND);
      hear([]);
      expect(counts(notes)).toEqual([0]);
      await settle(SECOND);
      hear([]);
      hear([]);
      await settle();
      expect(counts(notes)).toEqual([1]);
    });

    it("paces failed reads too, even if they have never returned data", async () => {
      const notes = await read(["shifts", "report-notes", {}], () => { throw refusal(503); });
      const { hear } = createRereader(client, { hidden: () => false });
      for (let i = 0; i < 3; i += 1) {
        await settle(SECOND);
        hear([sale("a", i)]);
      }
      expect(counts(notes)).toEqual([0]);
      await settle(57 * SECOND);
      hear([]);
      await settle();
      expect(counts(notes)).toEqual([1]);
    });

    it("once more after a read on its way, which is not cut short", async () => {
      let end = () => {};
      let slow = false;
      const orders = await read(["customOrders", "all"], () => (slow ? new Promise<string>((resolve) => { end = () => resolve("data"); }) : "data"));
      slow = true;
      void client.invalidateQueries({ queryKey: ["customOrders"] });
      await settle();
      const { hear } = createRereader(client, { hidden: () => false });
      hear([custom]);
      await settle();
      expect(counts(orders)).toEqual([1]);
      end();
      await settle();
      hear([]);
      await settle();
      expect(counts(orders)).toEqual([2]);
    });

    it("nothing in a hidden tab until it is seen", async () => {
      let hidden = true;
      const orders = await read(["customOrders", "all"]);
      const { hear } = createRereader(client, { hidden: () => hidden });
      hear("all");
      await settle();
      expect(counts(orders)).toEqual([0]);
      hidden = false;
      hear([]);
      await settle();
      expect(counts(orders)).toEqual([1]);
    });

    it("for the changed shift's review alone", async () => {
      const at = "2026-12-24T07:00:00.000Z";
      const mine = await read(["review", "shift", 7, at]);
      const other = await read(["review", "shift", 8, at]);
      await settle(60 * SECOND);
      createRereader(client, { hidden: () => false }).hear([{ k: "shift", i: `7:${Date.parse(at) + 12_345}`, r: 2, del: 1 }]);
      await settle();
      expect(counts(mine, other)).toEqual([1, 0]);
    });
  });
});
