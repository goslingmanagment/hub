import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as DbModule from "@agency_hub_core/db";
import type { Database, SaleHomeRow } from "@agency_hub_core/db";
import type * as ChatterNumbersModule from "../apps/runtime/src/services/chatter-numbers.ts";
import type { ShiftJob, ShiftNumbersRow } from "../apps/runtime/src/services/chatter-numbers.ts";
import type { ComputedWork, PersonWork } from "../apps/runtime/src/services/chatter-shifts.ts";
import type * as SaleHomesModule from "../apps/runtime/src/services/sale-homes.ts";
import type * as ShiftBookModule from "../apps/runtime/src/services/shift-book.ts";
import type * as ShiftDraftModule from "../apps/runtime/src/services/shift-report-draft.ts";

// The homes computed now, a Moscow day at a time through the api's memory; and the two short answers of the team's
// reads: the reports' tallies alone (`only=totals`), the shifts with their numbers (`with=numbers`).

const NOW = Date.parse("2026-12-18T12:00:00Z");
const DAY = 86_400_000;
const HOUR = 3_600_000;

const db = vi.hoisted(() => ({
  listOwnerLoginIds: vi.fn(async () => new Set<number>()),
  listSaleHomes: vi.fn(async (): Promise<unknown[]> => []),
  listSaleDeliveries: vi.fn(async () => []),
  listCurrentReportsOfSales: vi.fn(async () => []),
  listLoginPeople: vi.fn(async () => []),
  listHandinSalesByIds: vi.fn(async (): Promise<unknown[]> => []),
  listShiftRows: vi.fn(async () => []),
  listFirstChatterActivities: vi.fn(async () => new Map()),
  readSaleRuleSwitch: vi.fn(async () => ({ screensFrom: null })),
  listShiftSales: vi.fn(async () => []),
  listSaleLastWriters: vi.fn(async () => new Map()),
  listTeamHandinShifts: vi.fn(async (): Promise<unknown[]> => []),
  listHandinPeopleOfUsers: vi.fn(async () => new Map()),
  listHandinsOfShifts: vi.fn(async (): Promise<Map<number, unknown>> => new Map()),
  listHandinNames: vi.fn(async () => new Map()),
  listCurrentHandinVersions: vi.fn(async (): Promise<Map<number, unknown>> => new Map()),
  listLatestHandinCandidates: vi.fn(async () => new Map()),
  listHandinSaleFans: vi.fn(async () => new Map()),
  countHandinProposals: vi.fn(async () => new Map()),
}));
vi.mock("@agency_hub_core/db", async (original) => ({ ...(await original<typeof DbModule>()), ...db }));

// The day's sales as the database has them; `kind` — the home the rule gives.
const sales = vi.hoisted(() => ({ rows: [] as Array<{ id: number; at: number; kind: string }>, computes: [] as Array<{ from: number; to: number }> }));
vi.mock("../apps/runtime/src/services/sale-homes.ts", async (original) => ({
  ...(await original<typeof SaleHomesModule>()),
  registrySlots: () => ({ slotsFor: async () => [] }),
  computeSaleHomes: vi.fn(async (_db: unknown, input: { from: Date; to: Date }) => {
    const [from, to] = [input.from.getTime(), input.to.getTime()];
    sales.computes.push({ from, to });
    const found = sales.rows.filter((one) => one.at >= from && one.at < to);
    return {
      answer: {
        sales: found.map((one) => ({ transactionRef: String(one.id), pageLabel: "p", occurredAt: new Date(one.at).toISOString(), netMills: 1_000 })),
        works: [], workFrom: input.from.toISOString(), workTo: input.to.toISOString(),
      },
      homes: found.map((one) => ({ kind: one.kind, reason: "test", shares: [] })),
      pageIds: new Map([["p", 1]]), reports: [], gaps: new Map(),
      logins: { personOf: String, loginsOf: (id: number) => [id], codeOf: () => null, nameOf: String, usernameOf: String },
    };
  }),
}));

const book = vi.hoisted(() => ({ scoped: [] as unknown[] }));
vi.mock("../apps/runtime/src/services/shift-book.ts", async (original) => ({
  ...(await original<typeof ShiftBookModule>()),
  shiftsFromBook: async () => false,
  readPeopleWorkBook: async () => new Map(),
  readPeopleWorkBookScopes: vi.fn(async () => ({ scoped: book.scoped, everyone: new Map() })),
}));

const numbers = vi.hoisted(() => ({ jobs: [] as unknown[], stored: new Set<number>(), counted: [] as number[] }));
vi.mock("../apps/runtime/src/services/chatter-numbers.ts", async (original) => ({
  ...(await original<typeof ChatterNumbersModule>()),
  shiftJobsOf: async (_app: unknown, input: { found: Array<{ userId: number; username: string; shift: ComputedWork }>; realm: "live" }) => ({
    jobs: input.found.map((one) => ({ ...one, end: one.shift.endedAt, pages: [], allFansPageIds: [], pageWatches: [], colleagueSpans: [] })),
    openings: [], realm: input.realm,
  }),
  readLiveJobNumbers: async (_app: unknown, _realm: string, job: ShiftJob) => {
    numbers.counted.push(job.shift.startedAt);
    return row(7);
  },
}));
vi.mock("../apps/runtime/src/services/shift-numbers.ts", () => ({
  storedRowsFor: async (_app: unknown, found: { jobs: ShiftJob[] }) => new Map(found.jobs.filter((job) => numbers.stored.has(job.shift.startedAt)).map((job) => [job, row(3)])),
}));
vi.mock("../apps/runtime/src/services/shift-report-draft.ts", async (original) => ({
  ...(await original<typeof ShiftDraftModule>()), pageCatalog: async () => ({ labelOf: new Map([[1, "alfa-1"], [2, "bravo-1"]]), info: new Map() }),
}));

const { attachMemo, ReadMemo } = await import("../apps/runtime/src/services/read-memo.ts");
const { hiddenTeamSales, readScreenHomes } = await import("../apps/runtime/src/services/sale-rule-screens.ts");
const { readTeamShiftReports } = await import("../apps/runtime/src/services/team-shift-reports.ts");
const { readTeamShiftSales } = await import("../apps/runtime/src/services/team-shift-sales.ts");
const { liveShiftKeyOf } = await vi.importActual<typeof ChatterNumbersModule>("../apps/runtime/src/services/chatter-numbers.ts");

function row(messages: number): ShiftNumbersRow {
  return {
    messages, massMessages: 0, ppvSent: 0, ppvBought: 0, sentPrices: [], boughtPrices: [], abandonedPpv: 0, writtenFans: [], paidFans: [], replyDelays: [60],
    composed: { hand: messages, reply: 0, fix: 0, other: 0 }, waitingAtEnd: 0, textMessages: messages, aiUnedited: 0,
  };
}

/** A database with the api's memory at `state.at`. */
function remembering() {
  const state = { at: NOW, enabled: true, open: 0, key: "e" };
  const own = {} as Database;
  const memo = new ReadMemo({ readGuard: async () => ({ enabled: state.enabled, open: state.open, key: state.key }), now: () => state.at });
  attachMemo(own, memo);
  return { state, memo, db: own };
}

const midnight = (day: string) => Date.parse(`${day}T00:00:00+03:00`);
const today = midnight("2026-12-18");
const asked = (...ids: number[]) => sales.rows.filter((one) => ids.includes(one.id)).map((one) => ({ transactionId: one.id, occurredAt: new Date(one.at) }));
const read = (own: Database, ids: number[], extra: { openFrom?: number; now?: Date } = {}) =>
  readScreenHomes(own, { sales: asked(...ids), openFrom: today, now: new Date(NOW), live: false, ...extra });
const storedRow = (id: number, home: string): Partial<SaleHomeRow> => ({
  transactionId: id, home, reason: "stored", shares: [], occurredAt: new Date(sales.rows.find((one) => one.id === id)!.at),
});

beforeEach(() => {
  sales.rows = [
    { id: 1, at: today + HOUR, kind: "shift" }, { id: 2, at: today + 2 * HOUR, kind: "nobody" },
    { id: 3, at: today - 3 * DAY, kind: "waiting" }, { id: 4, at: today - 3 * DAY + HOUR, kind: "shift" }, { id: 5, at: today - 5 * DAY, kind: "shift" },
  ];
  sales.computes = [];
  db.listSaleHomes.mockReset().mockResolvedValue([]);
});

describe("the homes computed now", () => {
  it("are one computation per Moscow day for every reader, and a settled day is its stored rows", async () => {
    const { db: own } = remembering();
    db.listSaleHomes.mockResolvedValue([storedRow(3, "waiting"), storedRow(4, "shift"), storedRow(5, "shift")]);
    const homes = await read(own, [1, 2, 3, 5]);
    expect([...homes].map(([id, home]) => [id, home.kind, home.reason]).sort()).toEqual([
      [1, "shift", "test"], [2, "nobody", "test"], [3, "waiting", "test"], [5, "shift", "stored"],
    ]);
    // Today up to now, the waiting sale's day whole: never the days between.
    expect([...sales.computes].sort((a, b) => a.from - b.from)).toEqual([
      { from: today - 3 * DAY, to: today - 2 * DAY }, { from: today, to: NOW },
    ]);
    // Another reader, other sales of the same days: given from the memory, theirs alone.
    expect([...(await read(own, [2, 3])).keys()].sort()).toEqual([2, 3]);
    expect(sales.computes).toHaveLength(2);
  });

  it("never drop a sale the kept day lacks: its day is computed again", async () => {
    const { db: own } = remembering();
    await read(own, [1]);
    sales.rows.push({ id: 6, at: today + 3 * HOUR, kind: "shift" });
    expect((await read(own, [1, 6])).get(6)?.kind).toBe("shift");
    expect(sales.computes).toHaveLength(2);
    // One that has no home at all (its page is hidden) does not compute the day at every request.
    const gone = { transactionId: 99, occurredAt: new Date(today + HOUR) };
    for (let n = 0; n < 3; n += 1) expect((await readScreenHomes(own, { sales: [gone], openFrom: today, now: new Date(NOW), live: false })).size).toBe(0);
    expect(sales.computes).toHaveLength(3);
  });

  it("keep today four seconds and a waiting day a minute; an arrival opens the waiting day at once", async () => {
    const { db: own, memo, state } = remembering();
    db.listSaleHomes.mockResolvedValue([storedRow(3, "waiting")]);
    await read(own, [1, 3]);
    expect(sales.computes).toHaveLength(2);
    // The sender came online: their shift closed the wait, and nothing else of the database changed.
    sales.rows.find((one) => one.id === 3)!.kind = "shift";
    expect((await read(own, [1, 3])).get(3)?.kind).toBe("waiting");
    memo.bump(["arrivals"]);
    expect((await read(own, [1, 3])).get(3)?.kind).toBe("shift");
    expect(sales.computes).toHaveLength(3);
    state.at += 20_000;
    await read(own, [1, 3], { now: new Date(state.at) });
    // Today is past its fifteen seconds, the old day is not past its minute.
    expect(sales.computes).toHaveLength(4);
    for (const drop of ["sales", "report", "people"] as const) {
      const before = sales.computes.length;
      memo.bump([drop]);
      await read(own, [1, 3], { now: new Date(state.at) });
      expect(sales.computes.length - before, drop).toBe(2);
    }
  });

  it("go past the memory with the switch off, an erasure open, or in a transaction: one window, nothing kept", async () => {
    const { db: own, memo, state } = remembering();
    db.listSaleHomes.mockResolvedValue([storedRow(3, "waiting")]);
    const whole = { from: today - 3 * DAY, to: NOW };
    state.enabled = false;
    await read(own, [1, 3]);
    state.enabled = true;
    state.open = 1;
    await read(own, [1, 3]);
    state.open = 0;
    // A client of its own, not the pool: a transaction's handle.
    const tx = { $client: { release: () => undefined } } as unknown as Database;
    attachMemo(tx, memo);
    await read(tx, [1, 3]);
    expect(sales.computes).toEqual([whole, whole, whole]);
    expect(memo.size).toBe(0);
  });

  it("say which sales are the team's not to see through the same days", async () => {
    const { db: own } = remembering();
    const sale = (id: number) => ({ transactionId: id, occurredAt: new Date(sales.rows.find((one) => one.id === id)!.at) });
    db.listHandinSalesByIds.mockResolvedValue([1, 2, 4].map((id) => ({ ...sale(id), home: null })));
    const hidden = () => hiddenTeamSales(own, [1, 2, 4].map(sale) as never, new Date(NOW));
    expect([...await hidden()]).toEqual([2]);
    await hidden();
    await read(own, [1]);
    expect(sales.computes).toHaveLength(2);
    expect([...await hiddenTeamSales({} as Database, [1, 2, 4].map(sale) as never, new Date(NOW))]).toEqual([2]);
  });
});

describe("a shift's live numbers under one key", () => {
  const shift = { startedAt: NOW - 3 * HOUR, endedAt: NOW, ongoing: true } as ComputedWork;
  const job: ShiftJob = {
    userId: 5, username: "five", shift, end: NOW, pages: [{ id: 1, label: "alfa-1" }, { id: 2, label: "bravo-1" }], allFansPageIds: [1],
    pageWatches: [{ pageId: 1, from: shift.startedAt, to: NOW } as ShiftJob["pageWatches"][number]],
    colleagueSpans: [{ pageLabel: "bravo-1", userId: 6, from: NOW - HOUR, to: NOW } as ShiftJob["colleagueSpans"][number]],
  };
  const key = liveShiftKeyOf("live", job, []);

  it("is the same a minute later, and another for another realm, person, shift, pages or colleague", () => {
    const later = NOW + 60_000;
    expect(liveShiftKeyOf("live", {
      ...job, end: later, shift: { ...shift, endedAt: later }, pageWatches: [{ ...job.pageWatches[0]!, to: later }], colleagueSpans: [{ ...job.colleagueSpans[0]!, to: later }],
    }, [])).toBe(key);
    const others = [
      liveShiftKeyOf("test", job, []),
      liveShiftKeyOf("live", { ...job, userId: 8 }, []),
      liveShiftKeyOf("live", { ...job, shift: { ...shift, startedAt: shift.startedAt - 1 } }, []),
      // A lead of one team: the shift cut to that team's page.
      liveShiftKeyOf("live", { ...job, pages: [job.pages[0]!] }, []),
      liveShiftKeyOf("live", { ...job, allFansPageIds: [1, 2] }, []),
      liveShiftKeyOf("live", { ...job, colleagueSpans: [] }, []),
      liveShiftKeyOf("live", { ...job, pageWatches: [{ ...job.pageWatches[0]!, to: NOW - HOUR }] }, []),
      liveShiftKeyOf("live", job, ["hey"]),
    ];
    expect(new Set([key, ...others]).size).toBe(others.length + 1);
  });
});

const owner = { authMethod: "session", authSessionId: 1, user: { id: 100, username: "o", role: "owner" }, assignedPageIds: [] } as never;
const lead = { authMethod: "session", authSessionId: 2, user: { id: 101, username: "l", role: "team_lead" }, assignedPageIds: [] } as never;
const app = { db: {} as Database, config: {}, logger: { warn: () => undefined } } as never;

describe("the reports' tallies alone", () => {
  it("are the full answer's to the mill, with no card and nothing read for one", async () => {
    const shift = (id: number, state: string, day: string, pages: string[]) => ({
      id, userId: id, state, startedAt: new Date(`${day}T09:00:00Z`), endedAt: new Date(`${day}T15:00:00Z`), workedMinutes: 360, messages: 90, reportDate: day, pauses: [],
      pages: pages.map((pageLabel) => ({ pageLabel, activeMinutes: 200, messages: 90, salesFrom: `${day}T09:00:00.000Z` })),
    });
    db.listTeamHandinShifts.mockResolvedValue([
      shift(1, "closed", "2026-12-15", ["alfa-1", "bravo-1"]), shift(2, "closed", "2026-12-16", ["alfa-1"]), shift(3, "going", "2026-12-18", ["alfa-1"]),
    ]);
    db.listHandinsOfShifts.mockResolvedValue(new Map([[1, { id: 11, shiftId: 1, state: "submitted", phase: "counted", reportDate: "2026-12-15", modelComments: {}, comment: "" }]]));
    const line = (transactionId: number, pageLabel: string, amountMills: number) => ({
      transactionId, offPlatformId: null, group: "mine", pageLabel, kind: "tip", occurredAt: "2026-12-15T10:00:00.000Z", netMills: amountMills, amountMills, alreadyIn: null, statement: null,
      rule: { home: "shift", reason: "shift" },
    });
    db.listCurrentHandinVersions.mockResolvedValue(new Map([[11, {
      handinId: 11, version: 1, door: "workboard", submittedAt: new Date("2026-12-15T15:10:00Z"), totalMills: 100_010, offPlatform: [],
      pages: [{ pageLabel: "alfa-1", amountMills: 40_010 }, { pageLabel: "bravo-1", amountMills: 60_000 }],
      lines: [line(1, "alfa-1", 40_010), line(2, "bravo-1", 60_000)],
    }]]));
    for (const [principal, pageScope, mills] of [[owner, undefined, 100_010], [lead, [1], 40_010]] as const) {
      const ask = (only?: "totals") => readTeamShiftReports(app, principal, { query: { days: 7, until: "2026-12-18", ...(only === undefined ? {} : { only }) }, pageScope: pageScope as number[] | undefined }, new Date(NOW));
      const full = await ask();
      expect(full.reports).toHaveLength(3);
      expect(full.totals).toMatchObject({ shifts: 3, handedIn: 1, reportedMills: mills, ongoing: 1 });
      db.listHandinSaleFans.mockClear();
      db.countHandinProposals.mockClear();
      db.listShiftSales.mockClear();
      expect(await ask("totals")).toEqual({ ...full, reports: [] });
      for (const read of [db.listHandinSaleFans, db.countHandinProposals, db.listShiftSales]) expect(read).not.toHaveBeenCalled();
    }
  });
});

describe("the team's shifts with their numbers", () => {
  const work = (startedAt: number, hours: number, extra: Partial<ComputedWork> = {}): ComputedWork => ({
    kind: "shift", startedAt, endedAt: startedAt + hours * HOUR, ongoing: false, workedMinutes: hours * 60, pauses: [], lastInputAt: startedAt, lastBeatAt: startedAt,
    pages: new Map([["alfa-1", hours * 60]]), messages: new Map([["alfa-1", 90]]), salesSince: new Map([["alfa-1", startedAt]]), ...extra,
  });
  const person = (...pieces: ComputedWork[]): Map<number, PersonWork> => new Map([[5, { username: "five", pageIds: new Map(), work: pieces }]]);

  it("take the stored ones, count the one going on and the newest two the table lacks, and leave the rest pending", async () => {
    const present = Date.now();
    const at = (days: number) => present - days * DAY;
    const shifts = [work(at(5), 5), work(at(4), 5), work(at(3), 5), work(at(2), 5), work(present - 2 * HOUR, 2, { ongoing: true })];
    book.scoped = [person(...shifts), person(...shifts)];
    numbers.stored = new Set([at(2)]);
    numbers.counted = [];
    const ask = (query: object) => readTeamShiftSales(app, lead, { query: { days: 7, ...query } as never, pageScope: [1] });
    const answer = await ask({ with: "numbers" });
    expect(answer.shifts.map((one) => [one.quality?.status, one.quality?.value?.messages ?? null])).toEqual([
      ["live", 7], ["stored", 3], ["live", 7], ["live", 7], ["pending", null],
    ]);
    expect([...numbers.counted].sort()).toEqual([at(4), at(3), present - 2 * HOUR]);
    // Not asked: the answer says nothing of them.
    expect((await ask({})).shifts.every((one) => one.quality === undefined)).toBe(true);
  });

  it("are the whole shift's though one page is asked", async () => {
    const start = Date.now() - 2 * DAY;
    const whole = work(start, 6);
    book.scoped = [person(work(start + HOUR, 3)), person(whole)];
    numbers.stored = new Set();
    numbers.counted = [];
    const answer = await readTeamShiftSales(app, lead, { query: { days: 7, with: "numbers" } as never, pageScope: [1, 2] });
    expect(numbers.counted).toEqual([start]);
    expect(answer.shifts).toEqual([expect.objectContaining({ startedAt: new Date(start + HOUR).toISOString(), quality: expect.objectContaining({ status: "live" }) as unknown })]);
  });
});
