import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShiftReportResponse, WorkboardLiveQuery, WorkboardLiveResponse, WorkboardLiveTopic } from "@agency_hub_core/contracts";

import { startFrameLive } from "../apps/workboard/src/screens/report/frameLive.ts";
import { openedAgain, reportKey, rereadMissed, rereadOnChange } from "../apps/workboard/src/screens/report/reread.ts";
import {
  createBuildWatch, createTopicRefresher, liveRefetchInterval, reloadForBuild, setLiveActive, startLivePoll, topicRuleOf, type LivePollOptions,
} from "../apps/workboard/src/shared/live.ts";
import { MutationObserver, QueryClient, QueryObserver } from "../apps/workboard/node_modules/@tanstack/react-query/build/modern/index.js";

type Query = Partial<WorkboardLiveQuery>;
const answerOf = (cursor: string, changed: WorkboardLiveTopic[] = [], build = "a"): WorkboardLiveResponse => ({ cursor, changed, build });
const failure = (status: number) => Object.assign(new Error(String(status)), { status });
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => vi.useFakeTimers({ now: Date.parse("2026-12-23T12:00:00Z") }));
afterEach(() => {
  setLiveActive(false);
  vi.useRealTimers();
});

describe("the topics' reads", () => {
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

  async function open(queryKey: readonly unknown[], answer: () => unknown = () => "data") {
    const read = vi.fn(async () => answer());
    stops.push(new QueryObserver(client, { queryKey, queryFn: read, staleTime: 60_000, retry: false }).subscribe(() => {}));
    await tick();
    read.mockClear();
    return read;
  }

  it("are found by the longest key that fits", () => {
    expect(topicRuleOf(["matters", "nav"])?.topics).toContain("people");
    expect(topicRuleOf(["matters", "list"])?.topics).not.toContain("people");
    expect(topicRuleOf(["team", "chatter-numbers", { from: "x" }])?.topics).toEqual(["sent", "shifts"]);
    expect(topicRuleOf(["learn", "pages"])).toBeNull();
  });

  it("reads again only what the changed topic is in; a closed screen's read waits for its opening", async () => {
    const customs = await open(["customOrders", "all"]);
    const day = await open(["shift-reports", {}]);
    const other = await open(["learn", "pages"]);
    client.setQueryData(["customOrder", "K-1"], "closed");
    createTopicRefresher(client, { hidden: () => false }).refresh(["customs"]);
    await tick();
    expect([customs, day, other].map((read) => read.mock.calls.length)).toEqual([1, 0, 0]);
    expect(client.getQueryState(["customOrder", "K-1"])?.isInvalidated).toBe(true);
  });

  it("holds a dear read to its pace and does not lose the change", async () => {
    const numbers = await open(["team", "chatter-numbers", {}]);
    const refresher = createTopicRefresher(client, { hidden: () => false });
    refresher.refresh(["sent"]);
    await tick(119_000);
    refresher.refresh([]);
    expect(numbers).not.toHaveBeenCalled();
    await tick(1_000);
    refresher.refresh([]);
    refresher.refresh([]);
    await tick();
    expect(numbers).toHaveBeenCalledTimes(1);
  });

  it("does not cut short a read on its way: it is read once more after it", async () => {
    let release = () => {};
    const slow = await open(["customOrders", "all"], () => new Promise<string>((resolve) => { release = () => resolve("data"); }));
    release();
    await tick();
    void client.invalidateQueries({ queryKey: ["customOrders"] });
    await tick();
    const refresher = createTopicRefresher(client, { hidden: () => false });
    refresher.refresh(["customs"]);
    await tick();
    expect(slow).toHaveBeenCalledTimes(1);
    release();
    await tick();
    refresher.refresh([]);
    await tick();
    expect(slow).toHaveBeenCalledTimes(2);
  });

  it("reads nothing in a hidden tab until it is seen", async () => {
    let hidden = true;
    const customs = await open(["customOrders", "all"]);
    const refresher = createTopicRefresher(client, { hidden: () => hidden });
    refresher.refresh(["customs"]);
    await tick();
    expect(customs).not.toHaveBeenCalled();
    hidden = false;
    refresher.refresh([]);
    await tick();
    expect(customs).toHaveBeenCalledTimes(1);
  });

  describe("of the report's frame", () => {
    const board = (id: number, extra: object = {}) => ({ shift: { id, ongoing: true }, board: { phase: "draft" }, ...extra }) as unknown as ShiftReportResponse;

    it("opened again with nothing changed keeps the board without a read; a change reads the board once", async () => {
      const own = await open(reportKey(7), () => board(7));
      const claimable = await open([...reportKey(7), "claimable"]);
      await openedAgain(client, 7, async () => ["customs"]);
      expect(own).not.toHaveBeenCalled();
      await openedAgain(client, 7, async () => ["sales"]);
      expect([own, claimable].map((read) => read.mock.calls.length)).toEqual([1, 0]);
    });

    it("opened again without the channel, or after a minute, reads the board", async () => {
      const own = await open(reportKey(7), () => board(7));
      await openedAgain(client, 7, async () => null);
      expect(own).toHaveBeenCalledTimes(1);
      await tick(61_000);
      await openedAgain(client, 7, async () => []);
      expect(own).toHaveBeenCalledTimes(2);
    });

    it("leaves a board in its check to the quick timer", async () => {
      const own = await open(reportKey(7), () => board(7, { board: { phase: "checking" } }));
      rereadOnChange(client, 7, ["report"]);
      rereadMissed(client, 7, Date.now() + 1);
      await tick();
      expect(own).not.toHaveBeenCalled();
    });

    /** A write of the board on its way, until it is ended. */
    const write = (key: number) => {
      let end = (_answer: ShiftReportResponse | Error) => {};
      const answer = new Promise<ShiftReportResponse>((resolve, reject) => {
        end = (value) => (value instanceof Error ? reject(value) : resolve(value));
      });
      const send = vi.fn(() => answer);
      void new MutationObserver(client, { mutationFn: send, onSuccess: (fresh: ShiftReportResponse) => { client.setQueryData(reportKey(key), fresh); } }).mutate().catch(() => {});
      return { send, end: async (value: ShiftReportResponse | Error) => { end(value); await tick(); } };
    };

    it("reads once a board that came before the channel was first asked, and not one that came since", async () => {
      const own = await open(reportKey(7), () => board(7));
      const readAt = Date.now();
      await tick(200);
      const live = startFrameLive({
        ask: async () => answerOf("c"), seen: () => true, onActive: () => {}, onChanged: () => {},
        onReady: (askedAt) => rereadMissed(client, 7, askedAt),
      });
      await tick(12_000);
      live.stop();
      expect(own).toHaveBeenCalledTimes(1);
      expect(client.getQueryState(reportKey(7))?.dataUpdatedAt).toBe(readAt + 200);
      rereadMissed(client, 7, readAt + 100);
      await tick();
      expect(own).toHaveBeenCalledTimes(1);
    });

    it("reads again «no shift» too, but not a board whose read is on its way or that has not come", async () => {
      rereadMissed(client, null, Date.now());
      const current = await open(["report", "current"], () => ({ report: null }));
      await tick(100);
      rereadMissed(client, null, Date.now());
      rereadMissed(client, null, Date.now());
      await tick();
      expect(current).toHaveBeenCalledTimes(1);
    });

    it("a change told during a write is read once, after the write's answer; the write is sent once", async () => {
      const own = await open(reportKey(7), () => board(7, { mark: "read after" }));
      await tick(100);
      const { send, end } = write(7);
      rereadOnChange(client, 7, ["sales"]);
      rereadMissed(client, 7, Date.now());
      await openedAgain(client, 7, async () => ["report"]);
      await tick(5_000);
      expect(own).not.toHaveBeenCalled();
      await end(board(7, { mark: "the write's answer" }));
      expect(own).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(client.getQueryData(reportKey(7))).toMatchObject({ mark: "read after" });
    });

    it("a write that changed nothing else, or answered with a board in its check, brings no read of its own", async () => {
      const own = await open(reportKey(7), () => board(7));
      const quiet = write(7);
      rereadOnChange(client, 7, ["customs"]);
      await quiet.end(board(7));
      const submit = write(7);
      rereadOnChange(client, 7, ["report"]);
      await submit.end(board(7, { board: { phase: "checking" } }));
      expect(own).not.toHaveBeenCalled();
    });

    it("a refused write (409) still brings the read it held back, and is not sent again", async () => {
      const own = await open(reportKey(7), () => board(7));
      const { send, end } = write(7);
      rereadOnChange(client, 7, ["report"]);
      await end(failure(409));
      expect([own, send].map((call) => call.mock.calls.length)).toEqual([1, 1]);
    });

    it("opened again keeps no board whose read after a change failed", async () => {
      let fail = false;
      const own = await open(reportKey(7), () => {
        if (fail) throw failure(502);
        return board(7);
      });
      fail = true;
      rereadOnChange(client, 7, ["report"]);
      await tick();
      fail = false;
      await openedAgain(client, 7, async () => []);
      await openedAgain(client, 7, async () => []);
      expect(own).toHaveBeenCalledTimes(2);
    });
  });
});

describe("the long poll", () => {
  let hidden: boolean;
  let seen: () => void;
  let stop: () => void;
  let asked: Array<{ query: Query; signal: AbortSignal; at: number }>;
  let active: boolean[];
  beforeEach(() => {
    hidden = false;
    seen = () => {};
    stop = () => {};
    asked = [];
    active = [];
  });
  afterEach(() => stop());

  const start = (ask: (query: Query, signal: AbortSignal) => Promise<WorkboardLiveResponse>, more: Partial<LivePollOptions> = {}) => {
    stop = startLivePoll({
      ask: (query, signal) => {
        asked.push({ query, signal, at: Date.now() });
        return ask(query, signal);
      },
      page: { hidden: () => hidden, onVisible: (callback) => { seen = callback; return () => {}; } },
      onAnswer: () => {},
      onActive: (now) => { active.push(now); setLiveActive(now); },
      ...more,
    });
  };
  const silent = (_query: Query, signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });

  it("waits 10 s when seen and gives up at 12.5; hidden it waits 25", async () => {
    start(silent);
    expect(asked[0]?.query).toEqual({ wait: 10 });
    await tick(12_499);
    expect(asked[0]?.signal.aborted).toBe(false);
    hidden = true;
    await tick(1);
    expect(asked[0]?.signal.aborted).toBe(true);
    await tick(1_000);
    expect(asked[1]?.query.wait).toBe(25);
  });

  it("asks at once when a hidden tab is seen again, and that is no failure", async () => {
    hidden = true;
    start(silent);
    await tick(10_000);
    hidden = false;
    seen();
    await tick();
    expect(asked[0]?.signal.aborted).toBe(true);
    expect(asked[1]).toMatchObject({ query: { wait: 10 }, at: asked[0]!.at + 10_000 });
    expect(active).toEqual([]);
  });

  it("starts no two requests closer than 2 s, and sends the cursor it was given", async () => {
    let count = 0;
    start(async () => answerOf(`c${++count}`));
    await tick(4_000);
    expect(asked.map((one) => one.at - asked[0]!.at)).toEqual([0, 2_000, 4_000]);
    expect(asked[2]?.query.since).toBe("c2");
  });

  it("says when the first numbers came, once", async () => {
    let openMs: number | undefined = undefined;
    start(async () => answerOf("c"), { openMs: () => openMs });
    openMs = 840;
    await tick(6_000);
    expect(asked.map((one) => one.query.open)).toEqual([undefined, 840, undefined, undefined]);
  });

  it("gives the screens their timers back after three failures, and takes them again with an answer", async () => {
    let up = true;
    start(async () => {
      if (!up) throw failure(503);
      return answerOf("c");
    });
    await tick();
    expect(liveRefetchInterval(60_000)).toBe(300_000);
    up = false;
    await tick(2_000);
    await tick(2_000);
    expect(liveRefetchInterval(60_000)).toBe(300_000);
    await tick(2_000);
    expect(liveRefetchInterval(60_000)).toBe(60_000);
    // 5 s after the third failure, then every 15.
    await tick(5_000 + 15_000);
    const starts = asked.map((one) => one.at);
    expect(starts.slice(-3).map((at, index, list) => (index === 0 ? 0 : at - list[index - 1]!))).toEqual([0, 5_000, 15_000]);
    up = true;
    await tick(15_000);
    expect(liveRefetchInterval(60_000)).toBe(300_000);
  });

  it("switched off (404), is asked again only in five minutes", async () => {
    start(async () => { throw failure(404); });
    await tick(299_000);
    expect(asked).toHaveLength(1);
    expect(liveRefetchInterval(60_000)).toBe(60_000);
    await tick(1_000);
    expect(asked).toHaveLength(2);
  });

  it("seeds the first request with the page's booted cursor and marks live active immediately", () => {
    const seenAnswers: WorkboardLiveResponse[] = [];
    start(silent, { initial: answerOf("boot-c"), onAnswer: (answer) => seenAnswers.push(answer) });
    expect(active).toEqual([true]);
    expect(seenAnswers).toEqual([answerOf("boot-c")]);
    expect(asked[0]?.query).toEqual({ since: "boot-c", wait: 10 });
  });

  it("ends when the session is over (401)", async () => {
    start(async () => { throw failure(401); });
    await tick(600_000);
    expect(asked).toHaveLength(1);
  });
});

describe("a new build", () => {
  it("is another than the first one met", () => {
    const watch = createBuildWatch();
    expect(["a", "a", "b", "a"].map(watch)).toEqual([null, null, "b", null]);
  });

  it("loads the page once per place in the history and keeps the router's state", () => {
    const reload = vi.fn();
    const history = { state: { key: "k" } as unknown, replaceState(next: unknown) { this.state = next; } };
    const win = { history, location: { reload } };
    expect(reloadForBuild(win, "b")).toBe(true);
    expect(history.state).toEqual({ key: "k", wbBuild: "b" });
    expect(reloadForBuild(win, "b")).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reloadForBuild(win, "c")).toBe(true);
  });
});

describe("the report's frame", () => {
  let size: number;
  let asked: Query[];
  let changed: WorkboardLiveTopic[][];
  let ready: number[];
  let live: ReturnType<typeof startFrameLive>;
  beforeEach(() => {
    size = 400;
    asked = [];
    changed = [];
    ready = [];
  });
  afterEach(() => live.stop());
  const start = (ask: () => Promise<WorkboardLiveResponse>) => {
    live = startFrameLive({
      ask: (query) => { asked.push(query); return ask(); },
      seen: () => size > 0,
      onReady: (askedAt) => ready.push(askedAt),
      onChanged: (topics) => changed.push([...topics]),
      onActive: setLiveActive,
    });
  };

  it("never waits: every four seconds with wait=0, and not at all while folded", async () => {
    start(async () => answerOf("c", ["sales"]));
    await tick(8_000);
    expect(asked).toEqual([{ wait: 0 }, { since: "c", wait: 0 }, { since: "c", wait: 0 }]);
    expect(changed).toEqual([["sales"], ["sales"]]);
    size = 0;
    await tick(60_000);
    expect(asked).toHaveLength(3);
  });

  it.each([400, 404])("stops for good on %i: the board's own timers stay", async (status) => {
    start(async () => { throw failure(status); });
    await tick(60_000);
    expect(asked).toHaveLength(1);
    expect(liveRefetchInterval(60_000)).toBe(60_000);
    expect(await live.check()).toBeNull();
    expect(asked).toHaveLength(1);
  });

  it("opened again, is told what changed; its own turn does not read the same change twice", async () => {
    let answer = (_value: WorkboardLiveResponse) => {};
    start(() => new Promise((resolve) => { answer = resolve; }));
    answer(answerOf("c1"));
    await tick(4_000);
    const check = live.check();
    answer(answerOf("c2", ["report"]));
    expect(await check).toEqual(["report"]);
    expect(asked).toHaveLength(2);
    expect(changed).toEqual([]);
  });

  it("says once when the request that brought its first cursor left: the one that failed before it does not count", async () => {
    const startedAt = Date.now();
    let fail = true;
    start(async () => {
      if (fail) throw failure(502);
      return answerOf("c");
    });
    await tick();
    expect(ready).toEqual([]);
    fail = false;
    await tick(12_000);
    expect(ready).toEqual([startedAt + 4_000]);
  });

  it("opened before its first cursor, leaves the read to the open alone", async () => {
    let answer = (_value: WorkboardLiveResponse) => {};
    start(() => new Promise((resolve) => { answer = resolve; }));
    const check = live.check();
    answer(answerOf("c1"));
    expect(await check).toBeNull();
    await tick();
    expect(ready).toEqual([]);
  });
});
