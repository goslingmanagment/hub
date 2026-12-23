import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as DbModule from "@agency_hub_core/db";
import type { Database } from "@agency_hub_core/db";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import type { HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { ReadMemo, type MemoGuard } from "../apps/runtime/src/services/read-memo.ts";
import type * as BookModule from "../apps/runtime/src/services/shift-book.ts";
import type * as HandinsModule from "../apps/runtime/src/services/shift-handins.ts";
import type * as ScreensModule from "../apps/runtime/src/services/sale-rule-screens.ts";

// The journal of a person who hands in on the board is never kept whole (their drafts change under their hands), but the
// statistics in it are: counted once, while the drafts and the ledger's reports beside them are read every time.

const NOW = new Date("2026-12-16T09:00:00Z");

const read = vi.hoisted(() => ({
  work: vi.fn(), pages: vi.fn(), logins: vi.fn(), drafts: vi.fn(), ledger: vi.fn(),
}));
vi.mock("@agency_hub_core/db", async (original) => ({
  ...await original<typeof DbModule>(),
  listPersonLoginsOf: read.logins, listPersonStatsPages: read.pages,
  findFirstChatterActivity: async () => null, listAuthoredSends: async () => [], listSaleLastWriters: async () => new Map(), readWeeklyGuide: async () => null,
}));
vi.mock("../apps/runtime/src/services/shift-book.ts", async (original) => ({
  ...await original<typeof BookModule>(), shiftsFromBook: async () => false, readPeopleWorkBookOfLogins: read.work,
}));
vi.mock("../apps/runtime/src/services/sale-rule-screens.ts", async (original) => ({ ...await original<typeof ScreensModule>(), readScreensRule: async () => null }));
vi.mock("../apps/runtime/src/services/ledger-reports.ts", () => ({ readAccountReports: read.ledger }));
vi.mock("../apps/runtime/src/services/shift-handins.ts", async (original) => ({
  ...await original<typeof HandinsModule>(), handinActorOf: () => ({}), listShiftReports: read.drafts,
}));

const { readAccountShiftJournal } = await import("../apps/runtime/src/services/own-shift-rows.ts");
const { accountStatsKey } = await import("../apps/runtime/src/services/chatter-stats.ts");

const principalOf = (id: number, pages: number[] = [1]) => ({
  authMethod: "session", authSessionId: 1, assignedPageIds: pages,
  user: { id, username: `u${id}`, role: "chatter", assignedPages: pages.map((page) => ({ id: page, label: `p${page}`, platform: "fansly" })) },
}) as unknown as HumanAuthPrincipal;

function appOf() {
  const state = { guard: { enabled: true, open: 0, key: "e1" } satisfies MemoGuard as MemoGuard, at: 1_000 };
  const memo = new ReadMemo({ readGuard: async () => ({ ...state.guard }), now: () => state.at });
  return { app: { db: {} as Database, memo } as unknown as AppContext, memo, state };
}

const journalOf = (app: AppContext, principal = principalOf(7), days = 7) => readAccountShiftJournal(app, principal, { days }, NOW);

beforeEach(() => {
  vi.clearAllMocks();
  read.work.mockResolvedValue(new Map());
  read.pages.mockResolvedValue([]);
  read.logins.mockResolvedValue([]);
  read.drafts.mockResolvedValue({ enabled: true, shifts: [] });
  read.ledger.mockImplementation(async (_app: unknown, _principal: unknown, days: object) => ({ ...days, postsRead: true, reports: [] }));
});

describe("the journal of a person who hands in on the board", () => {
  it("counts the statistics once and reads the drafts and the ledger every time", async () => {
    const { app, state } = appOf();
    await journalOf(app);
    const [drafts, ledger] = [read.drafts.mock.calls.length, read.ledger.mock.calls.length];
    expect([read.work.mock.calls.length, drafts > 0, ledger > 0]).toEqual([1, true, true]);
    // The next answer says what the ledger says now.
    read.ledger.mockImplementation(async (_app: unknown, _principal: unknown, days: object) => ({
      ...days, postsRead: true, reports: [{
        id: null, reportDate: "2026-12-15", windowFrom: null, windowTo: null, version: null, versions: null, status: "posted", totalMills: 90_000,
        draftTotalMills: null, savedAt: null, postedAt: "2026-12-15T18:00:00.000Z", pages: [], lines: [],
      }],
    }));
    state.at += 50_000;
    const next = await journalOf(app);
    expect(read.work).toHaveBeenCalledTimes(1);
    expect(next.rows.map((row) => row.totalMills)).toEqual([90_000]);
    expect([read.drafts.mock.calls.length, read.ledger.mock.calls.length]).toEqual([2 * drafts, 2 * ledger]);
  });

  it("counts them anew after a change of what they are made of, and for anyone or anything else asked", async () => {
    const { app, memo } = appOf();
    let counted = 0;
    const countsAnew = async (...asked: Parameters<typeof journalOf>) => {
      await journalOf(...asked);
      const anew = read.work.mock.calls.length > counted;
      counted = read.work.mock.calls.length;
      return anew;
    };
    expect(await countsAnew(app)).toBe(true);
    for (const drop of ["sales", "shifts", "sent", "report", "people"] as const) {
      memo.bump([drop]);
      expect(await countsAnew(app), drop).toBe(true);
    }
    memo.bump(["customs", "matters"]);
    expect(await countsAnew(app)).toBe(false);
    expect(await countsAnew(app, principalOf(8))).toBe(true);
    expect(await countsAnew(app, principalOf(7, [1, 2]))).toBe(true);
    expect(await countsAnew(app, principalOf(7), 14)).toBe(true);
    // A second login of the person, a page worked in the window: read anew every time, so another answer at once.
    read.logins.mockResolvedValue([{ userId: 7, personId: 1 }, { userId: 9, personId: 1 }]);
    expect(await countsAnew(app)).toBe(true);
    read.pages.mockResolvedValue([{ pageId: 3, label: "p3", platform: "fansly" }]);
    expect(await countsAnew(app)).toBe(true);
    expect(await countsAnew(app)).toBe(false);
  });

  it("keeps nothing while an erasure is open", async () => {
    const { app, memo, state } = appOf();
    state.guard = { enabled: true, open: 1, key: "e2" };
    await journalOf(app);
    await journalOf(app);
    expect(read.work).toHaveBeenCalledTimes(2);
    expect(memo.size).toBe(0);
  });

  it("names the statistics by the Moscow day, never by the moment they are asked", () => {
    const at = (now: string, pages = [1, 2]) => accountStatsKey(principalOf(7, [1, 2]), {
      userId: 7, username: "u7", userIds: [9, 7], pages: pages.map((pageId) => ({ pageId, label: `p${pageId}`, platform: "fansly" })), days: 7, now: new Date(now),
    });
    expect(at("2026-12-16T09:07:31Z", [2, 1])).toBe(at("2026-12-16T09:00:00Z"));
    // Midnight in Moscow.
    expect(at("2026-12-16T21:00:00Z")).not.toBe(at("2026-12-16T20:59:59Z"));
  });
});
