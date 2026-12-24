import { describe, expect, it } from "vitest";

import {
  accountCurrentShiftBuilder, accountPayBuilder, accountPotsBuilder, accountShiftJournalBuilder, accountShiftLiveBuilder, accountShiftNumbersBuilder, customOrdersBoardBuilder, moscowDayOfMs, ownStatsFromRows,
  shiftReportNotesBuilder, teamChatterNumbersBuilder, teamNewcomersBuilder, teamPeopleSummaryBuilder, teamPersonShiftsBuilder, teamShiftSalesBuilder, WB_KIND_LANES, WB_MONEY_RULE_KEY, wbBuild, WbRowSet, workboardTodayBuilder, type WbBuilder, type WbKindName, type WbNeed, type WbViewer, type WireRow,
} from "@agency_hub_core/shared";

import { workboardAddressOf } from "../apps/runtime/src/workboard/screens.ts";
import { snapshotNeeds } from "../apps/runtime/src/workboard/snapshot.ts";

// The page comes with the parts its screen reads: a part named narrower than the builder asks is a request and an empty place at every opening.

const NOW = new Date("2026-12-24T09:00:00Z");
const DAY_MS = 86_400_000;
const KINDS = new Map((Object.keys(WB_KIND_LANES) as WbKindName[]).map((kind) => [kind, { filledFrom: null }]));

const chatter = {
  userId: 4, role: "chatter", owner: false, personId: 40, ownLogins: new Set([4, 5]), pages: new Set([11]), assignedPages: new Set([11]), ledPages: new Set(), teamPages: new Set(), teamLogins: new Set(),
} as unknown as WbViewer;
const lead = { ...chatter, role: "team_lead", ledPages: new Set([11]) } as WbViewer;
const owner = { ...chatter, role: "owner", owner: true, pages: null, assignedPages: null } as WbViewer;

const read = <Query>(builder: WbBuilder<Query, unknown>, query: Query) => ({ builder, query });
const today = [
  read(workboardTodayBuilder, {}), read(accountShiftLiveBuilder, {}), read(accountPotsBuilder, { from: "2026-12-18", to: "2026-12-24" }),
  read(accountShiftNumbersBuilder, { days: 7 }), read(accountShiftNumbersBuilder, { days: 7, until: "2026-12-17" }),
];
const journal = [read(accountShiftJournalBuilder, { days: 7 }), read({ operation: "accountShiftJournal", build: ownStatsFromRows }, { days: 7, until: "2026-12-17" })];
const week = (until: string) => [
  read(accountShiftJournalBuilder, { days: 7, until }), read(accountShiftNumbersBuilder, { days: 7, until }), read(shiftReportNotesBuilder, { days: 7, until }),
  read(accountCurrentShiftBuilder, {}), read(accountShiftLiveBuilder, {}),
];
/** «Продажи по дням» with the journal under it, the teams' day and their orders. */
const team = [
  today[0]!, read(teamShiftSalesBuilder, { days: 7, until: "2026-12-24", with: "numbers" as const }), read(shiftReportNotesBuilder, { days: 7 }),
  read(teamChatterNumbersBuilder, { from: "2026-12-17T09:00:00.000Z", to: "2026-12-24T21:00:00.000Z" }), read(customOrdersBoardBuilder, {}),
];
const pay = read(accountPayBuilder, { from: "2026-12-01", to: "2026-12-24" });

describe("the rows a page comes with", () => {
  it.each([
    ["/workboard/today", chatter, [...today, ...journal, pay]],
    // The team's day is their first screen; their own weeks stand under it.
    ["/workboard/today", lead, [...team, ...today, pay]],
    ["/workboard/today?home=mine", lead, [...today, ...journal, pay]],
    ["/workboard/today", { ...lead, role: "chatter" }, [...today, ...journal, pay]],
    ["/workboard/today?home=team", { ...lead, role: "chatter" }, [...team, ...today, pay]],
    ["/workboard/today", owner, team],
    ["/workboard/shifts/mine", chatter, [...week("2026-12-27"), pay]],
    // «Сейчас» beside a past period is asked for apart.
    ["/workboard/shifts/mine?week=2026-11-30", lead, week("2026-12-06").filter(({ builder }) => builder !== accountCurrentShiftBuilder)],
    ["/workboard/team", lead, [read(teamPeopleSummaryBuilder, { from: "2026-12-21", to: "2026-12-27" }), read(teamPersonShiftsBuilder, { userId: 6, from: "2026-12-21", to: "2026-12-27" })]],
    ["/workboard/team?days=30", owner, [read(teamPeopleSummaryBuilder, { from: "2026-11-25", to: "2026-12-24" }), read(teamPersonShiftsBuilder, { userId: 6, from: "2026-11-25", to: "2026-12-24" })]],
    ["/workboard/team/nina", lead, [read(teamPersonShiftsBuilder, { userId: 6, from: "2026-12-21", to: "2026-12-27" })]],
    ["/workboard/team/nina/sales?days=14", owner, [read(teamPersonShiftsBuilder, { userId: 6, from: "2026-12-11", to: "2026-12-24" })]],
    ["/workboard/team?week=2026-12-07", owner, [read(teamPeopleSummaryBuilder, { from: "2026-12-07", to: "2026-12-13" })]],
    ["/workboard/team/newcomers", owner, [read(teamNewcomersBuilder, {})]],
  ] as const)("%s holds all its screen reads", (path, viewer, reads) => {
    const needs = snapshotNeeds(workboardAddressOf(path)!, viewer, KINDS, NOW);
    const rows = new WbRowSet();
    const long = moscowDayOfMs(NOW.getTime() - 60 * DAY_MS);
    const reported = (day: string) => ({ k: "report", i: day, r: 1, u: 4, d: day, x: { is: "report", userIds: [4, 5], enabledSince: null, item: null } }) as unknown as WireRow;
    // Without these the builders give up, or look for the person further, before they ask for the rest. One shift a fortnight is enough.
    rows.load(needs, [
      { k: "ledgerPay", i: "mirrored", r: 1, x: { mirrored: { from: long, to: "2026-12-31" } } },
      { k: "dayPage", i: WB_MONEY_RULE_KEY, r: 1, x: { is: "rule", ruleFrom: long, knownSince: null, logins: [{ userId: 6, username: "nina", personId: 41, displayName: null, firstAt: null, card: { role: "chatter", state: "active", disabledAt: null, pages: [] } }] } },
      { k: "customBoard", i: "board", r: 1, x: { readerAt: null, nightlyAt: null, name: null, pages: [], leads: { check: [], shoot: [] }, agents: {} } },
      { k: "page", i: "11", r: 1, x: { label: "mia-1", model: { slug: "mia" } } },
      { k: "person", i: "41", r: 1, x: { code: "nina", displayName: "", role: "chatter", state: "working", logins: [{ userId: 6, username: "nina", role: "chatter", state: "active" }], workingPages: [{ modelSlug: "mia", modelName: "" }], newcomer: { start: null, firstActiveAt: "2026-12-20T09:00:00.000Z" } } },
      reported("2026-12-18"), reported("2026-11-25"),
    ]);
    const missing: WbNeed[] = reads.flatMap(({ builder, query }) => {
      const built = wbBuild(builder as WbBuilder<unknown, unknown>, rows, query, viewer, NOW);
      return built.ok ? [] : [...built.needs];
    });
    expect(missing).toEqual([]);
  });
});
