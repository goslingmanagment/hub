import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { packViewer, type WbBuilder, type WbCursor, type WbEvent, type WbRowsAnswer, type WbViewer, type WireRow } from "@agency_hub_core/shared";

import { QueryObserver, type QueryClient } from "../apps/workboard/node_modules/@tanstack/react-query/build/modern/index.js";
import type { HostCtx } from "../apps/workboard/src/host/port.ts";
import { Screens, type Kept, type KeptWith } from "../apps/workboard/src/host/screens.ts";
import type { ExtensionMessage, PortLike } from "../apps/workboard/src/screens/report/transport.ts";
import { followFramedRows, type RowsWord } from "../apps/workboard/src/shared/rows/framed.ts";
import type { RowsTab } from "../apps/workboard/src/shared/rows/tab.ts";

// ChatGoose's one frame of several screens (protocol 3): whose each message is, what is kept of a closed screen and for
// whom, and the rows the extension hands over.

const hubs = vi.hoisted(() => {
  // TanStack runs a read's timer in a browser alone, and looks for one as it is loaded.
  vi.stubGlobal("window", {});
  return { now: null as unknown };
});
vi.mock("../apps/workboard/src/shared/hub.ts", () => ({
  cacheConfig: () => ({ defaultOptions: { queries: { retry: false } } }),
  withClient: (hub: unknown, run: () => unknown) => {
    hubs.now = hub;
    try {
      return run();
    } finally {
      hubs.now = null;
    }
  },
}));

// By a path the root typecheck does not follow: the module is Workboard's, checked with it.
const CACHE = "../apps/workboard/src/host/cache.ts";
const { screenCache } = await import(CACHE) as { screenCache: (hub: unknown) => { client: QueryClient; fold: (folded: boolean) => void } };

type Said = Record<string, unknown>;
const VIGGO = { pageLabel: "mia-1", platform: "fansly", fanRef: "1", conversationRef: null, name: "Viggo" };
const OTTO = { ...VIGGO, fanRef: "2", name: "Otto" };

function extensionPort() {
  const sent: Said[] = [];
  const listeners = new Set<(event: { data: unknown }) => void>();
  const port: PortLike = {
    postMessage: (message) => { sent.push(message as Said); },
    addEventListener: (_type, listener) => { listeners.add(listener); },
    removeEventListener: (_type, listener) => { listeners.delete(listener); },
  };
  return { port, sent, say: (data: unknown) => listeners.forEach((listener) => listener({ data })) };
}

function frame() {
  const { port, sent, say } = extensionPort();
  const seen = { folded: new Map<number, boolean>(), again: [] as number[], left: [] as string[], came: [] as string[], rows: [] as RowsWord[], forgot: 0 };
  let writing = new Set<number>();
  let now = 0;
  interface Made extends KeptWith { heard: ExtensionMessage[] }
  const screens = new Screens<Made>(port, {
    make({ id, transport }) {
      const heard: ExtensionMessage[] = [];
      transport.on((message) => { heard.push(message); });
      return { heard, fold: (folded) => { seen.folded.set(id, folded); }, busy: () => writing.has(id), again: () => { seen.again.push(id); } };
    },
    rows: (word) => { seen.rows.push(word); },
    leaving: ({ address }) => { seen.left.push(address); }, coming: ({ address }) => { seen.came.push(address); },
    onForget: () => { seen.forgot += 1; }, clock: () => now,
  });
  const ctx = (openId: string, screen: HostCtx["screen"], more: Partial<HostCtx> = {}): Kept<Made> => {
    say({ t: "ctx", openId, screen, ...more });
    say({ t: "show", openId });
    return screens.state().now!;
  };
  return {
    screens, sent, say, seen, ctx,
    hide: (openId: string) => say({ t: "hide", openId }),
    wait: (ms: number) => { now += ms; },
    write: (...ids: number[]) => { writing = new Set(ids); },
    kept: () => screens.state().kept.map(({ address }) => address),
  };
}

describe("the screens of the one frame", () => {
  it("are nothing until the first is opened, then each the address its own frame has", () => {
    const { screens, sent, ctx } = frame();
    expect([screens.state(), sent]).toEqual([{ kept: [], now: null, opening: 0 }, []]);
    expect([
      ctx("r", "report", { shiftId: 7 }), ctx("c", "customs"), ctx("f", "custom", { fan: VIGGO }), ctx("a", "ask", { fan: { ...VIGGO, name: null } }),
    ].map(({ address }) => address)).toEqual(["/frame/report?shift=7", "/frame/customs", "/frame/custom?page=mia-1&fan=1&name=Viggo", "/frame/ask?page=mia-1&fan=1"]);
  });

  it("speak with the name of their own opening, and their requests have one count and each its own answer", async () => {
    const { sent, say, ctx } = frame();
    const report = ctx("r", "report");
    const customs = ctx("c", "customs");
    const first = report.transport.fetch("/api/v1/shift-reports/current");
    const second = customs.transport.fetch("/api/v1/custom-orders", { method: "POST", body: "{}" });
    customs.transport.post({ t: "collapse" });
    expect(sent).toEqual([
      { t: "fetch", id: 1, method: "GET", path: "/api/v1/shift-reports/current", body: null, openId: "r" },
      { t: "fetch", id: 2, method: "POST", path: "/api/v1/custom-orders", body: "{}", openId: "c" },
      { t: "collapse", openId: "c" },
    ]);
    say({ t: "fetch:result", id: 2, status: 200, body: "2", rows: { cursor: "c:1.w:9", pending: true } });
    say({ t: "fetch:result", id: 1, status: 200, body: "1" });
    const answer = await second;
    expect([await (await first).text(), await answer.text(), answer.headers.get("x-wb-cursor"), answer.headers.get("x-wb-pending")]).toEqual(["1", "2", "c:1.w:9", "1"]);
    // What is said to one opening no other hears.
    say({ t: "found", openId: "r", transactionId: 5, ok: true });
    say({ t: "found", openId: "gone", transactionId: 6, ok: true });
    expect([report.made.heard, customs.made.heard]).toEqual([[{ t: "found", openId: "r", transactionId: 5, ok: true }], []]);
  });

  it("stay as they were left: opened again is the same screen, told that it is shown; «show» right after its ctx says nothing", () => {
    const { screens, seen, wait, ctx, hide } = frame();
    const report = ctx("r", "report");
    expect([report.made.heard, seen.folded.get(report.id)]).toEqual([[], false]);
    hide("r");
    expect([screens.state().now, seen.folded.get(report.id), seen.left]).toEqual([null, true, ["/frame/report"]]);
    wait(60_000);
    expect(ctx("r", "report")).toBe(report);
    expect([report.made.heard, seen.folded.get(report.id), seen.again]).toEqual([[{ t: "show" }], false, [report.id]]);
    // Said again of the one that is there (the port was offered anew): not a second opening.
    const { opening } = screens.state();
    ctx("r", "report");
    expect([screens.state().opening, report.made.heard.length]).toEqual([opening, 1]);
    // A row to light in an open board is news.
    wait(2_000);
    ctx("r", "report", {});
    expect(report.made.heard.length).toBe(2);
  });

  it("another shift's report takes the place of the one before", () => {
    const { ctx, kept } = frame();
    ctx("r", "report");
    ctx("c", "customs");
    ctx("r", "report", { shiftId: 9 });
    expect(kept()).toEqual(["/frame/customs", "/frame/report?shift=9"]);
  });

  it("say how long the opening took, once and for the one that is shown", () => {
    const { screens, sent, wait, ctx, hide } = frame();
    ctx("r", "report");
    wait(41.6);
    screens.drawn(1);
    ctx("c", "customs");
    screens.drawn(1);
    hide("c");
    screens.drawn(2);
    expect(sent).toEqual([{ t: "shown", openId: "r", ms: 42 }]);
  });
});

describe("a form", () => {
  it("closed with nothing sent is given back for the same page and fan, under its new opening, and for no other", async () => {
    const { sent, say, ctx, hide } = frame();
    const viggo = ctx("1", "custom", { fan: VIGGO });
    hide("1");
    const otto = ctx("2", "custom", { fan: OTTO });
    hide("2");
    expect(otto).not.toBe(viggo);
    expect(ctx("3", "ask", { fan: VIGGO })).not.toBe(viggo);
    expect(ctx("4", "custom", { fan: { ...VIGGO, pageLabel: "mia-2" } })).not.toBe(viggo);
    expect(ctx("5", "custom", { fan: VIGGO })).toBe(viggo);
    const sending = viggo.transport.fetch("/api/v1/custom-orders", { method: "POST", body: "{}" });
    expect(sent.at(-1)).toMatchObject({ openId: "5", id: 1 });
    say({ t: "fetch:result", id: 1, status: 200, body: "" });
    await sending;
  });

  it("that has recorded leaves with its closing, and the next one for the fan is blank", () => {
    const { ctx, hide, kept } = frame();
    const form = ctx("1", "custom", { fan: VIGGO });
    form.transport.post({ t: "done", screen: "custom", code: "K-1" });
    expect(kept().length).toBe(1);
    hide("1");
    expect(kept()).toEqual([]);
    expect(ctx("2", "custom", { fan: VIGGO })).not.toBe(form);
  });

  it("closed on its way to Hub hears the answer, and leaves once it has done its work", async () => {
    const { sent, say, ctx, hide, kept } = frame();
    const form = ctx("1", "ask", { fan: VIGGO });
    const sending = form.transport.fetch("/api/v1/team/questions", { method: "POST", body: "{}" });
    hide("1");
    say({ t: "fetch:result", id: 1, status: 200, body: "{}" });
    expect((await sending).status).toBe(200);
    form.transport.post({ t: "done", screen: "ask" });
    expect([sent.at(-1), kept()]).toEqual([{ t: "done", screen: "ask", openId: "1" }, []]);
    await expect(form.transport.fetch("/api/v1/team/questions")).rejects.toThrow();
  });

  it("five closed ones are kept, the ones closed last and any that still sends", () => {
    const { ctx, hide, write, kept } = frame();
    const close = (fanRef: string) => {
      const form = ctx(`o${fanRef}`, "custom", { fan: { ...VIGGO, fanRef, name: null } });
      hide(`o${fanRef}`);
      return form;
    };
    write(close("1").id);
    for (const fanRef of ["2", "3", "4", "5", "6", "7"]) close(fanRef);
    expect(kept().map((address) => new URLSearchParams(address.split("?")[1]).get("fan"))).toEqual(["1", "3", "4", "5", "6", "7"]);
  });
});

describe("the memory is one person's", () => {
  const snapshot = (userId: number) => ({ t: "rows:snapshot", state: { viewer: { userId } } });

  it("signed out: what was kept is gone, the open screen begins anew, an open form keeps nothing past its closing", async () => {
    const { screens, say, seen, ctx, hide, kept } = frame();
    const customs = ctx("c", "customs");
    hide("c");
    const report = ctx("r", "report");
    const asking = report.transport.fetch("/api/v1/shift-reports/current");
    say({ t: "fetch:result", id: 1, status: 200, body: "{}" });
    await asking;
    const refused = report.transport.fetch("/api/v1/shift-reports/current");
    const gone = expect(refused).rejects.toThrow();
    say({ t: "fetch:result", id: 2, error: "signed_out" });
    await gone;
    expect([kept(), seen.forgot]).toEqual([["/frame/report"], 1]);
    const anew = screens.state().now!;
    expect([anew.id === report.id, anew.id === customs.id]).toEqual([false, false]);
    // Nothing of anybody's is here yet: the same word again changes nothing.
    void anew.transport.fetch("/api/v1/shift-reports/current").catch(() => undefined);
    say({ t: "fetch:result", id: 3, error: "signed_out" });
    expect([screens.state().now, seen.forgot]).toEqual([anew, 1]);

    const form = ctx("f", "ask", { fan: VIGGO });
    say(snapshot(1));
    say(snapshot(2));
    expect([screens.state().now, seen.forgot]).toEqual([form, 2]);
    hide("f");
    expect(ctx("g", "ask", { fan: VIGGO })).not.toBe(form);
  });

  it("the same person's rows again take nothing away", () => {
    const { say, seen, ctx, kept } = frame();
    ctx("r", "report");
    say(snapshot(1));
    say(snapshot(1));
    expect([kept(), seen.forgot, seen.rows.length]).toEqual([["/frame/report"], 0, 2]);
  });
});

describe("the reads of a screen", () => {
  const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("go by its own channel, and their timers stand while it is folded", async () => {
    const hub = {};
    const { client, fold } = screenCache(hub);
    const asked: unknown[] = [];
    const observer = new QueryObserver(client, {
      queryKey: ["one"], queryFn: () => { asked.push(hubs.now); return asked.length; }, refetchInterval: 1_000,
    });
    const stop = observer.subscribe(() => undefined);
    await settle(1_500);
    expect(asked.map((one) => one === hub)).toEqual([true, true]);
    fold(true);
    await settle(10_000);
    expect(asked.length).toBe(2);
    fold(false);
    await settle(1_100);
    expect(asked.length).toBe(3);
    stop();
  });
});

describe("Workboard's rows over the port", () => {
  const VIEWER: WbViewer = {
    userId: 2, role: "chatter", ownLogins: new Set([2]), personId: null, owner: false, pages: null, assignedPages: new Set(), chatPages: null, customsPages: null,
    reportUsers: new Set([2]), ledPages: new Set(), cardLogins: new Set(), sourceBindings: new Set(), teamPages: new Set(), teamLogins: new Set(), relatedPages: new Map(),
  };
  const sale = (i: string, sum: number, r = 1): WireRow => ({ k: "sale", i, r, d: "2026-12-24", p: 10, x: sum } as unknown as WireRow);
  const total: WbBuilder<Record<never, never>, number> = {
    operation: "total", build: (rows) => rows.of("sale", { days: { from: "2026-12-24", to: "2026-12-24" } }).reduce((sum, row) => sum + Number(row.x), 0),
  };
  const snapshotOf = (rows: WireRow[], change: Partial<WbRowsAnswer> = {}): RowsWord => ({ t: "rows:snapshot", state: {
    schema: 1, build: "a", cut: "x", epoch: "e", cursor: "c:1.w:1", now: new Date().toISOString(), viewer: packViewer(VIEWER), rights: "r", rows,
    sets: [{ kind: "sale", days: { from: "2026-12-24", to: "2026-12-24" } }], absent: [], more: null, health: { unverified: [], rebuilding: [], ledger: { ok: true, asOf: null } }, ...change,
  } });
  const event = (body: WbEvent): RowsWord => ({ t: "rows:event", event: body });
  const change = (prev: WbCursor, cursor: WbCursor, ...changes: WireRow[]) => event({ t: "rows", prev, cursor, changes, at: new Date().toISOString() });
  const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

  function follow(schema: number | null = 1) {
    const sent: Said[] = [];
    const seen = { builds: [] as string[], out: 0 };
    let tab: RowsTab | null = null;
    let last: RowsTab | null = null;
    const rows = followFramedRows({
      page: { hidden: () => false, onReturn: () => () => undefined, onHidden: () => () => undefined },
      post: (ask) => { sent.push(ask); },
      put: (one) => {
        tab = one;
        last = one ?? last;
      },
      schema, onChanges: () => undefined, onLink: () => undefined, onSignedOut: () => { seen.out += 1; }, onOtherBuild: (build) => { seen.builds.push(build); },
    });
    /** What a screen gets: a sum of the rows, «old» — it asks Hub, «waiting» — neither yet. */
    const sum = () => {
      if (tab === null) return "old";
      const built = tab.answers.reading(total, {}).read();
      return built.state === "here" ? built.value : built.state;
    };
    stops.push(() => last?.stop());
    return { ...rows, sent, seen, sum, resyncs: () => sent.filter(({ t }) => t === "rows:resync").length };
  }

  const stops: (() => void)[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-24T09:00:20Z"));
  });
  afterEach(() => {
    stops.splice(0).forEach((stop) => stop());
    vi.useRealTimers();
  });

  it("are asked for at once, then are the memory every screen is made of", async () => {
    const { hear, opened, sent, sum, resyncs } = follow();
    expect([sent, sum()]).toEqual([[{ t: "rows:subscribe", cursor: null, epoch: null }], "waiting"]);
    opened();
    hear(snapshotOf([sale("a", 5)]));
    await settle();
    expect(sum()).toBe(5);
    hear(change("c:1.w:1", "c:1.w:2", sale("b", 7, 2)));
    await settle();
    expect(sum()).toBe(12);
    await settle(5_000);
    expect([sum(), resyncs()]).toEqual([12, 0]);
  });

  it("not here within a second of the opening: the screen asks as before, and turns to them when they come", async () => {
    const { hear, opened, sum } = follow();
    await settle(30_000);
    expect(sum()).toBe("waiting");
    opened();
    await settle(900);
    expect(sum()).toBe("waiting");
    await settle(100);
    expect(sum()).toBe("old");
    hear(snapshotOf([sale("a", 5)]));
    await settle();
    expect(sum()).toBe(5);
  });

  it("with a hole in them are asked for anew, no oftener than once a second, and stay on the screen meanwhile", async () => {
    const { hear, sum, resyncs } = follow();
    hear(snapshotOf([sale("a", 5)]));
    await settle();
    hear(change("c:1.w:4", "c:1.w:5", sale("b", 7, 5)));
    await settle();
    expect([sum(), resyncs()]).toEqual([5, 1]);
    // What is of before the new answer is in it.
    hear(change("c:1.w:5", "c:1.w:6", sale("c", 1, 6)));
    hear(snapshotOf([sale("a", 5), sale("b", 7, 5), sale("c", 1, 6)], { cursor: "c:1.w:6" }));
    await settle();
    expect(sum()).toBe(13);
    hear(change("c:1.w:8", "c:1.w:9", sale("d", 1, 9)));
    await settle(900);
    expect(resyncs()).toBe(1);
    await settle(200);
    expect(resyncs()).toBe(2);
    hear(snapshotOf([sale("a", 1, 9)], { cursor: "c:1.w:9" }));
    await settle();
    hear(change("c:1.w:9", "c:1.w:10", sale("a", 2, 10)));
    await settle();
    expect(sum()).toBe(2);
  });

  it("told by Hub to begin anew, the extension brings them itself: it is not asked for the same", async () => {
    const { hear, sum, resyncs } = follow();
    hear(snapshotOf([sale("a", 5)]));
    await settle();
    hear(event({ t: "resync", why: "epoch" } as WbEvent));
    await settle(1_000);
    hear(snapshotOf([sale("a", 6)], { epoch: "f" }));
    await settle(10_000);
    expect([sum(), resyncs()]).toEqual([6, 0]);
  });

  it("some of which are taken from the person are forgotten whole, until the extension brings what is left", async () => {
    const { hear, sum, resyncs } = follow();
    hear(snapshotOf([sale("a", 5), sale("b", 7)]));
    await settle();
    hear(event({ t: "revoke", what: { users: [3] } }));
    hear(event({ t: "resync", why: "rights" }));
    await settle(1_000);
    expect(sum()).toBe("waiting");
    hear(snapshotOf([sale("a", 5)], { cursor: "c:1.w:2", rights: "r2" }));
    hear(change("c:1.w:2", "c:1.w:3", sale("c", 1, 3)));
    await settle(10_000);
    expect([sum(), resyncs()]).toEqual([6, 0]);
  });

  it("cut off midway leave the screens to their old requests, and may come again", async () => {
    const { hear, sum } = follow();
    hear(snapshotOf([sale("a", 5)]));
    await settle();
    hear({ t: "rows:off" });
    expect(sum()).toBe("old");
    hear(change("c:1.w:1", "c:1.w:2", sale("b", 7, 2)));
    await settle(60_000);
    expect(sum()).toBe("old");
    hear(snapshotOf([sale("a", 9)], { cursor: "c:3.w:3" }));
    await settle();
    expect(sum()).toBe(9);
  });

  it("of another build than this document are not read, and it is told", async () => {
    const { hear, seen, sum } = follow(2);
    hear(snapshotOf([sale("a", 5)], { build: "b" }));
    await settle();
    expect([sum(), seen.builds]).toEqual(["old", ["b"]]);
  });

  it("taken back with the person's rights leave nothing behind", async () => {
    const { hear, seen, sum } = follow();
    hear(snapshotOf([sale("a", 5)]));
    await settle();
    hear(event({ t: "revoke", what: "all" }));
    await settle();
    expect([sum(), seen.out]).toEqual(["old", 1]);
  });
});
