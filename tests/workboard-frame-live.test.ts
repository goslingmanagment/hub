import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShiftReportResponse, WorkboardLiveQuery, WorkboardLiveResponse, WorkboardLiveTopic } from "@agency_hub_core/contracts";

import { openedAgain, rereadMissed, rereadOnChange } from "../apps/workboard/src/screens/report/reread.ts";
import { reportKey } from "../apps/workboard/src/shared/reportKey.ts";
import { startFrameLive } from "../apps/workboard/src/shared/frame/live.ts";
import { MutationObserver, QueryClient, QueryObserver } from "../apps/workboard/node_modules/@tanstack/react-query/build/modern/index.js";

// How the report's frame of a released ChatGoose hears of a change, and when it reads its board again.

type Query = Partial<WorkboardLiveQuery>;
const answerOf = (cursor: string, changed: WorkboardLiveTopic[] = []): WorkboardLiveResponse => ({ cursor, changed, build: "a" });
const failure = (status: number) => Object.assign(new Error(String(status)), { status });
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => vi.useFakeTimers({ now: Date.parse("2026-12-23T12:00:00Z") }));
afterEach(() => { vi.useRealTimers(); });

describe("the frame's board", () => {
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

  /** A read a screen holds open, as `useQuery` does: how many times it was asked again. */
  async function open(queryKey: readonly unknown[], answer: () => unknown = () => "data") {
    const read = vi.fn(async () => answer());
    stops.push(new QueryObserver(client, { queryKey, queryFn: read, staleTime: 60_000, retry: false }).subscribe(() => {}));
    await tick();
    read.mockClear();
    return read;
  }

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

describe("the frame's channel", () => {
  let size: number;
  let asked: Query[];
  let changed: WorkboardLiveTopic[][];
  let ready: number[];
  let active: boolean[];
  let live: ReturnType<typeof startFrameLive>;
  beforeEach(() => {
    size = 400;
    asked = [];
    changed = [];
    ready = [];
    active = [];
  });
  afterEach(() => live.stop());
  const start = (ask: () => Promise<WorkboardLiveResponse>) => {
    live = startFrameLive({
      ask: (query) => { asked.push(query); return ask(); },
      seen: () => size > 0,
      onReady: (askedAt) => ready.push(askedAt),
      onChanged: (topics) => changed.push([...topics]),
      onActive: (now) => active.push(now),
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
    expect(active).toEqual([false]);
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
