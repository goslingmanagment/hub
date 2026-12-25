import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PackedActivity, SaleFacts, ShiftSale, StoredSaleHome } from "@agency_hub_core/db";
import { readPeopleWork, workHoldsSale } from "../apps/runtime/src/services/chatter-shifts.ts";
import { activityByLogin } from "../apps/runtime/src/services/chatter-work.ts";
import { OneAnswer } from "../apps/runtime/src/services/one-answer.ts";

// What the parts of one answer read of the same things is asked once (services/one-answer.ts), and each part is told
// exactly what it would have read by itself. The tables stand in memory: a read is a cut of them.

const MINUTE = 60_000;
const DAY = 86_400_000;
const start = Date.UTC(2026, 11, 1);
const at = (minute: number, seconds = 0) => new Date(start + minute * MINUTE + seconds * 1000);

const read = vi.hoisted(() => ({
  minutes: vi.fn(), sends: vi.fn(), spans: vi.fn(), sales: vi.fn(), salesWithHomes: vi.fn(), facts: vi.fn(), decisions: vi.fn(), reports: vi.fn(),
}));

vi.mock("@agency_hub_core/db", async (original) => {
  const none = async () => [];
  return {
    ...await original<object>(),
    listChatterActivityMinutes: read.minutes, countAuthoredSendsByMinute: read.sends, listMinutesOfSpans: read.spans,
    listShiftSales: read.sales, listShiftSalesWithHomes: read.salesWithHomes, listSaleFacts: read.facts,
    listActiveSaleDecisions: read.decisions, listCurrentReportsOfSales: read.reports, listSaleClaims: none, listSaleDeliveries: none,
    listPagesByLabels: async () => [{ id: 2, label: "page", platform: "fansly" }], listLoginNames: async () => new Map([[1, "one"], [3, "three"]]),
    listOwnerLoginIds: async () => new Set(), listPersonScheduleSlotRows: none, listPersonDayLineRows: none, listPersonLoginLinks: none,
    listPersonWorkingPageIds: none, listLoginPeople: none, listSalePages: none, listAllAutomatedTexts: none,
    readSaleRuleSwitch: async () => ({ screensFrom: null }), listReportedShiftWindows: async () => new Map(),
  };
});

interface Beat { userId: number; at: Date }
let beats: Beat[] = [];
let sent: Beat[] = [];
const inWindow = (one: { at: Date }, { from, to }: { from: Date; to: Date }) => one.at >= from && one.at < to;
const minuteOf = (time: Date) => new Date(Math.floor(time.getTime() / MINUTE) * MINUTE);
const sale = (transactionId: number, minute: number): ShiftSale & { home: StoredSaleHome | null } => ({
  transactionId, occurredAt: at(minute), pageId: 2, pageLabel: "page", fanId: transactionId, fanRef: String(transactionId), home: null,
} as ShiftSale & { home: StoredSaleHome | null });
const sales = [sale(10, 5), sale(11, 90), sale(12, 170)];

beforeEach(() => {
  vi.clearAllMocks();
  beats = [];
  sent = [];
  // A row per login, its minutes packed (`PackedActivity`), in an order of their own.
  const rowsOf = (packedOf: Map<number, number[]>) => [...packedOf].map(([userId, packed]) => ({ userId, pageId: 2, packed }));
  read.minutes.mockImplementation(async (_db, input) => {
    const minutes = new Map<number, Set<number>>();
    for (const one of beats) if (inWindow({ at: minuteOf(one.at) }, input)) minutes.set(one.userId, (minutes.get(one.userId) ?? new Set()).add(minuteOf(one.at).getTime() / 30_000 + 1));
    return rowsOf(new Map([...minutes].map(([userId, codes]) => [userId, [...codes].reverse()])));
  });
  read.sends.mockImplementation(async (_db, input) => {
    const counts = new Map<number, Map<number, number>>();
    for (const one of sent.filter((each) => inWindow(each, input))) {
      const minute = minuteOf(one.at).getTime() / MINUTE;
      const own = counts.get(one.userId) ?? new Map<number, number>();
      counts.set(one.userId, own.set(minute, (own.get(minute) ?? 0) + 1));
    }
    return rowsOf(new Map([...counts].map(([userId, own]) => [userId, [...own].reverse().flat()])));
  });
  read.sales.mockImplementation(async (_db, input) => sales.filter((one) => inWindow({ at: one.occurredAt }, input)).map(({ home: _, ...row }) => row));
  read.salesWithHomes.mockImplementation(async (_db, input) => sales.filter((one) => inWindow({ at: one.occurredAt }, input)));
  read.facts.mockImplementation(async (_db, input: { transactionIds: number[] }) => input.transactionIds.filter((id) => id !== 12)
    .map((transactionId) => ({ transactionId, writers: [], lastWriter: transactionId === 10 ? 1 : null }) as unknown as SaleFacts));
  read.decisions.mockImplementation(async (_db, ids: number[]) => new Map(ids.map((id) => [id, { transactionId: id }])));
  read.reports.mockImplementation(async (_db, ids: number[]) => ids.map((id) => ({ lines: [{ transactionId: id }] })));
});

const db = { execute: async () => { throw new Error("every read stands in memory"); } } as never;
const now = at(180);
const answer = (activityFrom: Date | null = null) => new OneAnswer(db, {
  now, around: { from: at(-20 * 1440), to: at(5 * 1440) }, activityFrom, sales: { from: at(0), to: at(200) },
});
/** What is told of every login: a page may come in parts, its minutes in any order. */
const told = ({ minutes, sends }: { minutes: PackedActivity[]; sends: PackedActivity[] }) => {
  const logins = activityByLogin({ minutes, sends }, new Map([[2, "page"]]));
  return [...logins].map(([userId, { pages, sent }]) => ({
    userId, minutes: pages.flatMap((page) => page.minutes).sort((a, b) => a - b), sent: [...sent].sort((a, b) => a.at - b.at),
  }));
};

describe("one answer", () => {
  it("gives any window of everyone's activity as a read of its own does, and reads no minute twice", async () => {
    beats = [1, 3].flatMap((userId) => [-3000, -2999, -100, 0, 1, 60, 120, 179].map((minute) => ({ userId, at: at(minute, 7) })));
    sent = [1, 3].flatMap((userId) => [-3000, -100, 0, 0, 1, 60, 120, 179].flatMap((minute) => [5, 25, 45].map((second) => ({ userId, at: at(minute, second) }))));
    const reads = answer(at(-1440));
    const windows = [at(-1440), at(0, 30), at(-3001, 20), at(1), at(-2999, 1), at(178, 59)].map((from) => ({ from, to: now }));
    const given = [];
    for (const window of windows) given.push(told(await reads.activity(window)));
    const minutesAsked = read.minutes.mock.calls.map(([, input]) => [input.from.getTime(), input.to.getTime()]);
    // The first window, and what is before it.
    expect(minutesAsked).toEqual([[at(-1440).getTime(), now.getTime()], [at(-3000).getTime(), at(-1440).getTime()]]);
    for (const [index, window] of windows.entries()) {
      expect(given[index]).toEqual(told({ minutes: await read.minutes(db, window), sends: await read.sends(db, window) }));
    }
  });

  it("does not grant a page's sales on sends before the sale window's first partial minute", async () => {
    beats = [{ userId: 1, at: at(0) }, { userId: 1, at: at(1) }];
    sent = [...[0, 1, 2, 3, 4, 40].map((second) => ({ userId: 1, at: at(0, second) })), ...Array.from({ length: 8 }, () => ({ userId: 1, at: at(1, 5) }))];
    const reads = new OneAnswer(db, { now: at(2), around: { from: at(-10_000), to: at(3000) }, activityFrom: at(0), sales: { from: at(0), to: at(2) } });
    await reads.workAround();
    // Only one of the first six sends fell after the cut, and the first minute's beat is before it.
    const people = await readPeopleWork(db, { from: at(0, 30), to: at(2), now: at(2), pages: "all" }, { reads });
    const person = people.get(1)!;
    expect(person.sent?.map((minute) => minute.messages)).toEqual([1, 8]);
    const shift = person.work[0]!;
    expect([...shift.messages.values()]).toEqual([8]);
    expect(workHoldsSale(shift, { pageLabel: "page", at: at(1).getTime() })).toBe(false);
  });

  it("cuts the sales it covers, and asks for the ones it does not", async () => {
    const reads = answer();
    expect((await reads.shiftSales({ pageIds: "all", from: at(60), to: at(100) })).map((one) => one.transactionId)).toEqual([11]);
    expect(await reads.shiftSales({ pageIds: [7], from: at(60), to: at(100) })).toEqual([]);
    expect((await reads.shiftSales({ pageIds: [2], fanIds: [12], from: at(0), to: at(200) })).map((one) => one.transactionId)).toEqual([12]);
    expect(read.sales).not.toHaveBeenCalled();
    await reads.shiftSales({ pageIds: "all", from: new Date(start - DAY), to: at(100) });
    expect(read.sales).toHaveBeenCalledTimes(1);
  });

  it("asks for the facts of the sales several parts ask about at once in one read, and never for one again", async () => {
    const reads = answer();
    const [a, b, writers] = await Promise.all([reads.saleFacts([10, 11]), reads.saleFacts([11, 12]), reads.lastWriters(sales)]);
    expect(a.map((fact) => fact.transactionId)).toEqual([10, 11]);
    // One the read does not know is left out, as ever.
    expect(b.map((fact) => fact.transactionId)).toEqual([11]);
    expect([...writers]).toEqual([[10, 1]]);
    expect((await reads.saleFacts([12, 10])).map((fact) => fact.transactionId)).toEqual([10]);
    expect(read.facts.mock.calls.map(([, input]) => input.transactionIds)).toEqual([[10, 11, 12]]);
  });

  it("asks once what is said of the covered sales, tells each part of its own, and asks itself of another", async () => {
    const reads = answer();
    expect([...(await reads.decisions([10])).keys()]).toEqual([10]);
    expect([...(await reads.decisions([11, 12])).keys()]).toEqual([11, 12]);
    expect(await reads.reports([12])).toEqual([{ lines: [{ transactionId: 12 }] }]);
    expect(await reads.reports([10])).toEqual([{ lines: [{ transactionId: 10 }] }]);
    expect(read.decisions).toHaveBeenCalledTimes(1);
    expect(read.reports).toHaveBeenCalledTimes(1);
    expect([...(await reads.decisions([10, 99])).keys()]).toEqual([10, 99]);
    expect(read.decisions).toHaveBeenLastCalledWith(db, [10, 99]);
  });

  it("tells whoever waits that a read begun ahead has failed", async () => {
    read.salesWithHomes.mockRejectedValueOnce(new Error("no connection"));
    const reads = answer();
    await new Promise((resolve) => setImmediate(resolve));
    await expect(reads.shiftSales({ pageIds: "all", from: at(60), to: at(100) })).rejects.toThrow("no connection");
  });
});
