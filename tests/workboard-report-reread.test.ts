import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShiftReportResponse } from "@agency_hub_core/contracts";
import { KernelApiError } from "@kernel/sdk";

import { phaseConflictReport, reportKey, rereadOnReturn, rereadOnShow } from "../apps/workboard/src/screens/report/reread.ts";
import { MutationObserver, QueryClient, QueryObserver } from "../apps/workboard/node_modules/@tanstack/react-query/build/modern/index.js";

// The report's frame opened again reads the board ONCE: two reads of one board were two of Hub's dearest computations.

const CURRENT = ["report", "current"];
const board = (id: number, mark: string) => ({ shift: { id }, mark }) as unknown as ShiftReportResponse;

describe("the report's frame opened again", () => {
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

  /** A read a screen holds open, as `useQuery` does: what it answers next, and how many times it was asked. */
  async function open(queryKey: readonly unknown[], answer: () => unknown) {
    const read = vi.fn(async () => answer());
    stops.push(new QueryObserver(client, { queryKey, queryFn: read, staleTime: 10_000, retry: false }).subscribe(() => {}));
    await vi.waitFor(() => expect(client.getQueryData(queryKey)).toBeDefined());
    read.mockClear();
    return read;
  }

  it("reads which shift is current, and that answer is the shift's board: no second read, nothing else dropped", async () => {
    let answer = { report: board(7, "before") };
    const current = await open(CURRENT, () => answer);
    const own = await open(reportKey(7), () => board(7, "its own read"));
    const claimable = await open([...reportKey(7), "claimable"], () => ["sale"]);
    answer = { report: board(7, "after") };
    await rereadOnShow(client, null);
    expect([current, own, claimable].map((read) => read.mock.calls.length)).toEqual([1, 0, 0]);
    expect(client.getQueryData(reportKey(7))).toEqual(board(7, "after"));
  });

  it("reads the board of the shift it names and nothing beside it", async () => {
    const current = await open(CURRENT, () => ({ report: board(8, "current") }));
    const own = await open(reportKey(7), () => board(7, "again"));
    const claimable = await open([...reportKey(7), "claimable"], () => ["sale"]);
    await rereadOnShow(client, 7);
    expect([current, own, claimable].map((read) => read.mock.calls.length)).toEqual([0, 1, 0]);
  });

  it("keeps the board when the read fails or finds no shift", async () => {
    let fail = false;
    const current = await open(CURRENT, () => {
      if (fail) throw new Error("502");
      return { report: null };
    });
    client.setQueryData(reportKey(7), board(7, "typed on"));
    await rereadOnShow(client, null);
    fail = true;
    await rereadOnShow(client, null);
    expect(current).toHaveBeenCalledTimes(2);
    expect(client.getQueryData(reportKey(7))).toEqual(board(7, "typed on"));
  });

  it("never puts its answer over a write made meanwhile: the board is read by itself", async () => {
    let release = () => {};
    const waits = new Promise<void>((resolve) => {
      release = resolve;
    });
    let slow = false;
    await open(CURRENT, async () => {
      if (slow) await waits;
      return { report: board(7, "asked before the write") };
    });
    const own = await open(reportKey(7), () => board(7, "after the write"));
    slow = true;
    const reread = rereadOnShow(client, null);
    await new MutationObserver(client, { mutationFn: async () => "saved" }).mutate();
    release();
    await reread;
    expect(own).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(reportKey(7))).toEqual(board(7, "after the write"));
  });
});

describe("the report's tab seen again", () => {
  const draft = (ongoing: boolean) => ({ shift: { id: 7, ongoing }, board: { phase: "draft" } }) as unknown as ShiftReportResponse;
  /** The board on screen read `age` ms ago: how many reads follow. */
  async function reads(age: number, topics: Parameters<typeof rereadOnReturn>[2], { ongoing = false, writing = false } = {}) {
    const client = new QueryClient();
    client.setQueryData(CURRENT, { report: draft(ongoing) }, { updatedAt: Date.now() - age });
    client.setQueryData(reportKey(7), draft(ongoing), { updatedAt: Date.now() - age });
    const read = vi.fn(async () => draft(ongoing));
    const stops = [CURRENT, reportKey(7)].map((queryKey) => new QueryObserver(client, { queryKey, queryFn: read, staleTime: Infinity }).subscribe(() => {}));
    if (writing) void new MutationObserver(client, { mutationFn: () => new Promise(() => {}) }).mutate();
    rereadOnReturn(client, null, topics);
    stops.forEach((stop) => stop());
    client.clear();
    return read.mock.calls.length;
  }

  it("reads the board alone, when what changed is of it or it is older than a minute", async () => {
    expect(await reads(5_000, [])).toBe(0);
    expect(await reads(5_000, ["matters", "shifts"])).toBe(0);
    expect(await reads(5_000, ["matters", "sales"])).toBe(1);
    expect(await reads(5_000, ["shifts"], { ongoing: true })).toBe(1);
    expect(await reads(61_000, [])).toBe(1);
  });

  it("leaves it to a write on its way, whose answer is the board", async () => {
    expect(await reads(61_000, ["sales"], { writing: true })).toBe(0);
  });
});

it("takes the board a refused change carries only when it is a whole one: anything else is read again", () => {
  const whole = {
    shift: { id: 7 }, serverNow: "2026-12-23T10:00:00Z", versions: [], posts: [], colleagues: [], claims: [],
    board: { phase: "draft", totals: { nowMills: 0 }, columns: [], offShift: [], waiting: [], colleagues: [] },
  };
  const refused = (status: number, body: unknown) => new KernelApiError("refused", "conflict", status, null, body);
  expect(phaseConflictReport(refused(409, { report: whole }))).toBe(whole);
  expect(phaseConflictReport(refused(409, { report: { ...whole, board: null } }))).not.toBeNull();
  for (const body of [null, {}, { report: null }, { report: { ...whole, posts: undefined } }, { report: { ...whole, board: { ...whole.board, phase: "later" } } }]) {
    expect(phaseConflictReport(refused(409, body))).toBeNull();
  }
  expect(phaseConflictReport(refused(400, { report: whole }))).toBeNull();
  expect(phaseConflictReport(new Error("network"))).toBeNull();
});
