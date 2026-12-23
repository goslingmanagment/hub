import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as DbModule from "@agency_hub_core/db";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import type { AuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import type * as BookModule from "../apps/runtime/src/services/shift-book.ts";
import type * as RuleModule from "../apps/runtime/src/services/sale-rule-screens.ts";
import type * as SalesModule from "../apps/runtime/src/services/team-shift-sales.ts";
import { ServiceUnavailableError } from "../apps/runtime/src/services/errors.ts";
import { peopleLoginsOf } from "../apps/runtime/src/services/sale-rule-screens.ts";

// The read behind the notes: Hub's shifts and the ledger's reports side by side. A chatter's own days are read over every
// page — a page taken from them keeps its shifts — and the ledger away is its 503, whatever became of Hub's read.

const NOW = new Date("2026-12-16T09:00:00Z");
const DAY = "2026-12-14";
const ME = 11;

const fake = vi.hoisted(() => ({
  order: [] as string[],
  sales: null as unknown as (input: unknown) => Promise<unknown>,
  ledger: null as unknown as () => Promise<unknown>,
  book: true,
}));
vi.mock("@agency_hub_core/db", async (importOriginal) => ({
  ...(await importOriginal<typeof DbModule>()), listSalePlatformRefs: async () => new Map<number, string>(),
}));
vi.mock("../apps/runtime/src/services/sale-rule-screens.ts", async (importOriginal) => {
  const original = await importOriginal<typeof RuleModule>();
  return {
    ...original,
    readScreensRule: async () => ({ from: "2026-11-01", live: false }),
    readPeopleLogins: async () => peopleLoginsOf([{ userId: 11, username: "mira", personId: 1, displayName: "Мира" }, { userId: 21, username: "tim", personId: 2, displayName: "Тим" }]),
  };
});
vi.mock("../apps/runtime/src/services/shift-book.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof BookModule>()), shiftsFromBook: async () => fake.book,
}));
vi.mock("../apps/runtime/src/services/team-shift-sales.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof SalesModule>()), teamShiftSalesRead: async (_db: unknown, input: unknown) => fake.sales(input),
}));
vi.mock("../apps/runtime/src/services/ledger-team-reports.ts", () => ({ readTeamLedgerReportsWithBreakdowns: async () => fake.ledger() }));

const { readShiftReportNotes } = await import("../apps/runtime/src/services/shift-report-notes.ts");

const sessionOf = (role: string) => ({ authMethod: "session", authSessionId: 1, user: { id: ME, username: "mira", role, assignedPages: [] } }) as unknown as AuthPrincipal;
const read = (role: string, pageScope: readonly number[] | undefined) =>
  readShiftReportNotes({ db: {} } as unknown as AppContext, sessionOf(role), { query: { days: 7 } as never, pageScope }, { now: NOW });

/** One closed shift of `userId` on a page, with a sale no report pays. */
const shiftOn = (userId: number, pageLabel: string, transactionId: number) => ({
  userId, current: true, ruled: true, date: DAY, salesNetMills: 25_000, work: { ongoing: false },
  own: [{ transactionId, pageLabel, netMills: 25_000, occurredAt: new Date(`${DAY}T10:00:00Z`), kind: "tip" }],
});

describe("the read behind the notes", () => {
  let asked: Array<{ pages: unknown; book: unknown }>;
  beforeEach(() => {
    asked = [];
    fake.order = [];
    fake.book = true;
    fake.sales = async (input) => {
      asked.push(input as { pages: unknown; book: unknown });
      fake.order.push("hub");
      return { money: [shiftOn(ME, "page-removed", 1), shiftOn(21, "page-b", 2)], withoutShift: [] };
    };
    fake.ledger = async () => {
      fake.order.push("ledger");
      return {
        answer: { reports: [{ key: "1", person: { hubUser: { userId: ME } }, reportDate: DAY, pages: [{ pageLabel: "page-a", basis: "post", postedMills: 0, hubMills: null }] }] },
        breakdowns: new Map([["1", { lines: [] }]]),
      };
    };
  });

  it("reads a chatter's own days over every page: a sale on a page taken from them is still in their note", async () => {
    const { notes } = await read("chatter", [1, 2]);
    expect(asked).toMatchObject([{ pages: "all", book: true }]);
    expect(notes.map((note) => [note.userIds, note.unreported.sales.map((sale) => sale.pageLabel)])).toEqual([[[ME], ["page-removed"]]]);
  });

  it("reads from the minutes with the owner's switch off", async () => {
    fake.book = false;
    await read("owner", undefined);
    expect(asked).toMatchObject([{ pages: "all", book: false }]);
  });

  it("asks Hub and the ledger side by side, and answers the ledger's 503 whichever fails first", async () => {
    let finish = () => {};
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const answer = fake.ledger;
    fake.ledger = async () => {
      const value = await answer();
      await gate;
      return value;
    };
    const reading = read("chatter", undefined);
    await vi.waitFor(() => expect([...fake.order].sort()).toEqual(["hub", "ledger"]));
    finish();
    expect((await reading).notes).toHaveLength(1);

    fake.sales = async () => { throw new Error("Hub's own"); };
    fake.ledger = async () => {
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      throw new ServiceUnavailableError("Ledger: away");
    };
    await expect(read("chatter", undefined)).rejects.toMatchObject({ statusCode: 503 });
    fake.ledger = answer;
    await expect(read("chatter", undefined)).rejects.toThrow("Hub's own");
  });
});
