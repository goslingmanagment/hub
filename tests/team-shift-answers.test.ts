import { describe, expect, it, vi } from "vitest";

import type * as DbModule from "@agency_hub_core/db";
import type { Database } from "@agency_hub_core/db";
import type * as ChatterNumbersModule from "../apps/runtime/src/services/chatter-numbers.ts";
import type { ShiftJob, ShiftNumbersRow } from "../apps/runtime/src/services/chatter-numbers.ts";
import type * as ChatterShiftsModule from "../apps/runtime/src/services/chatter-shifts.ts";
import type { ComputedWork, PersonWork } from "../apps/runtime/src/services/chatter-shifts.ts";
import type * as ShiftDraftModule from "../apps/runtime/src/services/shift-report-draft.ts";

// The two short answers of the team's plain reads: the reports' tallies alone (`only=totals`), the shifts with their
// numbers (`with=numbers`).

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

const work = vi.hoisted(() => ({ scoped: [] as unknown[] }));
vi.mock("../apps/runtime/src/services/chatter-shifts.ts", async (original) => ({
  ...(await original<typeof ChatterShiftsModule>()),
  readPeopleWork: async () => new Map(),
  readPeopleWorkScopes: async () => ({ scoped: work.scoped, everyone: new Map() }),
}));

const numbers = vi.hoisted(() => ({ jobs: [] as unknown[], stored: new Set<number>(), counted: [] as number[] }));
vi.mock("../apps/runtime/src/services/chatter-numbers.ts", async (original) => ({
  ...(await original<typeof ChatterNumbersModule>()),
  shiftJobsOf: async (_app: unknown, input: { found: Array<{ userId: number; username: string; shift: ComputedWork }> }) => ({
    jobs: input.found.map((one) => ({ ...one, end: one.shift.endedAt, pages: [], allFansPageIds: [], pageWatches: [], colleagueSpans: [] })),
    openings: [],
  }),
  readJobNumbers: async (_app: unknown, job: ShiftJob) => {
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

const { readTeamShiftReports } = await import("../apps/runtime/src/services/team-shift-reports.ts");
const { readTeamShiftSales } = await import("../apps/runtime/src/services/team-shift-sales.ts");

function row(messages: number): ShiftNumbersRow {
  return {
    messages, massMessages: 0, ppvSent: 0, ppvBought: 0, sentPrices: [], boughtPrices: [], abandonedPpv: 0, writtenFans: [], paidFans: [], replyDelays: [60],
    composed: { hand: messages, reply: 0, fix: 0, other: 0 }, waitingAtEnd: 0, textMessages: messages, aiUnedited: 0,
  };
}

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
  const shiftAt = (startedAt: number, hours: number, extra: Partial<ComputedWork> = {}): ComputedWork => ({
    kind: "shift", startedAt, endedAt: startedAt + hours * HOUR, ongoing: false, workedMinutes: hours * 60, pauses: [], lastInputAt: startedAt, lastBeatAt: startedAt,
    pages: new Map([["alfa-1", hours * 60]]), messages: new Map([["alfa-1", 90]]), salesSince: new Map([["alfa-1", startedAt]]), ...extra,
  });
  const person = (...pieces: ComputedWork[]): Map<number, PersonWork> => new Map([[5, { username: "five", pageIds: new Map(), work: pieces }]]);

  it("take the stored ones, count the one going on and the newest two the table lacks, and leave the rest pending", async () => {
    const present = Date.now();
    const at = (days: number) => present - days * DAY;
    const shifts = [shiftAt(at(5), 5), shiftAt(at(4), 5), shiftAt(at(3), 5), shiftAt(at(2), 5), shiftAt(present - 2 * HOUR, 2, { ongoing: true })];
    work.scoped = [person(...shifts), person(...shifts)];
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
    const whole = shiftAt(start, 6);
    work.scoped = [person(shiftAt(start + HOUR, 3)), person(whole)];
    numbers.stored = new Set();
    numbers.counted = [];
    const answer = await readTeamShiftSales(app, lead, { query: { days: 7, with: "numbers" } as never, pageScope: [1, 2] });
    expect(numbers.counted).toEqual([start]);
    expect(answer.shifts).toEqual([expect.objectContaining({ startedAt: new Date(start + HOUR).toISOString(), quality: expect.objectContaining({ status: "live" }) as unknown })]);
  });
});
