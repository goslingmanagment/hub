import { describe, expect, it } from "vitest";

import {
  accountPayBuilder, teamLedgerPayoutsBuilder, teamLedgerReportsBuilder, wbBuild, WbRowSet,
  type WbKindName, type WbLedgerMonth, type WbLedgerReportsDay, type WbOwnPayMonth, type WbOwnPayNow, type WbViewer, type WbWireDoc, type WireRow,
} from "@agency_hub_core/shared";

import { hubUsersOf } from "../apps/runtime/src/services/ledger-answers.ts";
import { ledgerMonthOf, ownPayMonthsOf } from "../apps/runtime/src/services/ledger-pay-rules.ts";

// Periods of pay put together from the ledger's months. A cent is lost when a share of it is rounded month by month, and a
// wrong sum is shown when a part of what the ledger said is taken for the whole.

const NOW = new Date("2026-12-10T12:00:00Z");
const VIEWER: WbViewer = {
  userId: 2, role: "chatter", ownLogins: new Set([2]), personId: 7, owner: false, pages: new Set(), assignedPages: new Set(), chatPages: new Set(), customsPages: null,
  reportUsers: new Set([2]), ledPages: new Set(), cardLogins: new Set(), teamPages: new Set(), teamLogins: new Set(), sourceBindings: new Set(), relatedPages: new Map(),
};
const OWNER: WbViewer = { ...VIEWER, role: "owner", owner: true, personId: 1 };
const row = <K extends WbKindName>(k: K, i: string, x: WbWireDoc<K>, d?: string) => ({ k, i, r: 1, x, ...(d === undefined ? {} : { d }) }) as WireRow;
const mirrored = row("ledgerPay", "mirrored", { mirrored: { from: "2026-10-01", to: "2026-12-31" } });

function ask<Query, Answer>(builder: Parameters<typeof wbBuild<Query, Answer>>[0], rows: readonly WireRow[], query: Query, viewer: WbViewer, now = NOW): Answer {
  const set = new WbRowSet();
  set.load([{ kind: "ledgerPay" }, { kind: "ledgerReport" }], rows);
  const built = wbBuild(builder, set, query, viewer, now);
  if (!built.ok) throw new Error("not all of it is here");
  return built.value;
}

describe("everybody's pay", () => {
  const person = {
    slug: "anna", name: "Anna", aliases: [], status: "working", hubUser: null, balanceMills: 0, openDeductionsMills: 0, toPayMills: null, oldestUnpaidDate: null,
    unpaidDays: [], unentered: { days: 0, shareMills: 0, unknown: 0 }, pendingChanges: [],
  };
  const month = (days: [string, number][], payouts: [string, number][], now = false): WbLedgerMonth => ({
    people: [{
      slug: "anna", days: days.map(([date, amountMicros]) => ({ date, model: "mia", amountMicros, worked: true, source: "reports" })),
      payouts: payouts.map(([date, amountMicros]) => ({ date, amountMicros })),
    }],
    now: now ? {
      accrualFrom: "2026-10-01", factsFrom: null, reportsFrom: null, termsHubFrom: null, basisHubFrom: null, sheetsCollectedAt: NOW.toISOString(), debtsRebuiltAt: null, people: [person],
    } : null,
  });
  const rows = [
    mirrored,
    row("ledgerPay", "2026-11", { everyone: month([["2026-11-29", 9_000_000], ["2026-11-30", 4_000]], [["2026-11-30", 3_000]]) }),
    row("ledgerPay", "2026-12", { everyone: month([["2026-12-01", 3_000]], [["2026-12-01", 3_000]], true) }),
  ];

  it("is added up before it is rounded, over the end of a month too", () => {
    const answer = ask(teamLedgerPayoutsBuilder, rows, { from: "2026-11-30", to: "2026-12-06" }, OWNER)!;
    // $0.004 and $0.003 are nothing each and a cent together.
    expect(answer.people).toMatchObject([{ accruedMills: 10, paidMills: 10, days: [{ date: "2026-11-30", amountMills: 0 }, { date: "2026-12-01", amountMills: 0 }] }]);
    // The debts were never rebuilt, the sheets have just been read.
    expect(answer.checks).toMatchObject({ stale: true, debtsStale: true, sheetsStale: false });
  });

  it("is not told by a part of it", () => {
    const of = (from: string, to: string, now = NOW, kept = rows) => ask(teamLedgerPayoutsBuilder, kept, { from, to }, OWNER, now);
    expect(of("2026-09-30", "2026-10-06")).toBeNull();
    expect(of("2026-10-30", "2026-11-05")).toBeNull();
    expect(of("2026-12-25", "2027-01-01", new Date("2026-12-31T22:00:00Z"))).toBeNull();
    expect(of("2026-11-30", "2026-12-06", NOW, rows.map((one) => (one.i === "2026-11" ? row("ledgerPay", "2026-11", {}) : one)))).toBeNull();
    // Days to come hold nothing, and that is known.
    expect(of("2026-12-07", "2027-01-15")?.people).toHaveLength(1);
  });

  it("stands in no row when it is not the ledger's own sum", () => {
    const at = { at: { sheetsCollectedAt: null, debtsRebuiltAt: null }, hubUserOf: hubUsersOf([]) };
    const body = { people: [{ slug: "anna", accruedMicros: 7, paidMicros: 5, days: [{ date: "2026-11-01", model: "mia", amountMicros: 7, worked: true, source: "reports" }] }] };
    const page = (amountMicros: unknown) => new Map([["anna", { payouts: [{ date: "2026-11-02", document: 1, amountMicros }] }]]);
    expect(ledgerMonthOf(body, page(5), null)).toEqual({ people: [{ slug: "anna", days: body.people[0]!.days, payouts: [{ date: "2026-11-02", amountMicros: 5 }] }], now: null });
    expect(ledgerMonthOf(body, page(4), null)).toBeNull();
    expect(ledgerMonthOf(body, page("5"), null)).toBeNull();
    expect(ledgerMonthOf(body, new Map(), null)).toBeNull();
    expect(ledgerMonthOf({ people: [{ ...body.people[0], accruedMicros: 8 }] }, page(5), null)).toBeNull();
    // A month's body without what is true now is not the current month's.
    expect(ledgerMonthOf(body, page(5), at)).toBeNull();
  });
});

describe("one's own pay", () => {
  const deduction = (eventId: number, reportDate: string, state: string, kind = "deduct") => ({
    eventId, kind, date: reportDate, reportDate, pageLabel: "mia-1", fanName: "", amountMicros: -1_000, state, settledBy: null,
  });
  const page = (deductions: unknown[], extra: Record<string, unknown> = {}) => ({ days: null, potPay: [], payouts: null, deductions, ...extra });
  const now = { balanceMicros: 1, oldestUnpaidDate: null, lastPayout: null, reportsFrom: "" };

  it("keeps a deduction once, open while the ledger shows it with every period", () => {
    const october = deduction(1, "2026-10-12", "open");
    // The ledger calls it returned, and shows it on a page it has no day of: it is not paid out yet.
    const returned = deduction(2, "2026-11-12", "returned", "restore");
    const months = ownPayMonthsOf(new Map([
      ["2026-10", page([returned, october])], ["2026-11", page([deduction(4, "2026-11-20", "settled"), deduction(3, "2026-11-12", "settled"), returned, october])],
      ["2026-12", page([returned, october], now)],
    ]), "2026-12", null);
    expect(months.get("2026-11")!.now).toBeNull();
    expect(months.get("2026-12")!.now!.deductions.map(({ eventId, open }) => [eventId, open])).toEqual([[4, false], [3, false], [2, true], [1, true]]);
    // A page that cannot be read may hold another open one.
    const broken = ownPayMonthsOf(new Map<string, unknown>([["2026-11", { days: "?" }], ["2026-12", page([], now)]]), "2026-12", null);
    expect([...broken.values()]).toEqual([null, null]);
  });

  it("is not told by a part of it, and a right that is not given is an answer", () => {
    const known: WbOwnPayNow = { ...now, debtsRebuiltAt: NOW.toISOString(), deductions: [] };
    const month = (amountMicros: number, extra: Partial<WbOwnPayMonth> = {}): WbOwnPayMonth => ({
      days: amountMicros === 0 ? [] : [{ date: "2026-11-30", amountMicros, paidMicros: 0, unpaidMicros: amountMicros }], potPay: [], payouts: [], now: null, ...extra,
    });
    const rows = (november: WbOwnPayMonth | null | undefined, december: WbOwnPayMonth | null | undefined) => [
      mirrored, row("ledgerPay", "7/2026-11", november === undefined ? {} : { own: november }), row("ledgerPay", "7/2026-12", december === undefined ? {} : { own: december }),
    ];
    // The night before the first day belongs to it: November is asked for too.
    const of = (kept: readonly WireRow[], viewer = VIEWER) => ask(accountPayBuilder, kept, { from: "2026-12-01", to: "2026-12-07" }, viewer);
    expect(of(rows(month(6_000), month(0, { now: known })))).toMatchObject({ enabled: true, pay: { accruedMills: 0, days: [{ date: "2026-11-30", amountMills: 10, state: "to_pay" }], stale: false } });
    expect(of(rows(undefined, month(0, { now: known })))).toBeNull();
    expect(of(rows(month(6_000), undefined))).toBeNull();
    expect(of(rows(month(6_000, { potPay: null }), month(0, { now: known })))).toBeNull();
    // No payout tab; no right; a login of nobody.
    expect(of(rows(null, null))).toMatchObject({ enabled: true, pay: null });
    expect(of([mirrored])).toMatchObject({ enabled: false, pay: null });
    expect(of([mirrored], { ...VIEWER, personId: null })).toMatchObject({ enabled: false, pay: null });
  });
});

it("a person's login known from one day of reports names them on the others", () => {
  const report = (slug: string, reportDate: string, login: { userId: number; username: string } | null) => ({
    key: `person:${slug}:${reportDate}`, person: { slug, hubUser: login, name: login?.username ?? slug }, named: login !== null, reportDate,
    pages: [], postedMills: null, draftMills: null, hubMills: null, postedAt: null, draft: null, postIds: [],
  });
  const login = { userId: 2, username: "annushka" };
  const days: Record<string, WbLedgerReportsDay> = {
    "2026-12-01": { reports: [report("anna", "2026-12-01", null)], posts: [], logins: [] },
    "2026-12-02": { reports: [report("anna", "2026-12-02", login), report("bob", "2026-12-02", null)], posts: [], logins: [{ slug: "anna", hubUser: login }] },
  };
  const rows = [mirrored, ...Object.entries(days).map(([day, everyone]) => row("ledgerReport", day, { everyone }, day)), row("ledgerReport", "2026-12-02:1", { own: [] }, "2026-12-02")];
  const names = (from: string, to: string) => ask(teamLedgerReportsBuilder, rows, { from, to }, OWNER)!.reports.map((one) => `${one.reportDate} ${one.person.name}`);
  expect(names("2026-12-01", "2026-12-02")).toEqual(["2026-12-02 annushka", "2026-12-02 bob", "2026-12-01 annushka"]);
  expect(names("2026-12-01", "2026-12-01")).toEqual(["2026-12-01 anna"]);
  expect(ask(teamLedgerReportsBuilder, rows, { from: "2026-12-01", to: "2026-12-02" }, VIEWER)).toBeNull();
});
