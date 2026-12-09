import { describe, expect, it } from "vitest";

import type { AgentTeamWork } from "@agency_hub_core/contracts";
import type { ShiftRowRecord } from "@agency_hub_core/db";

import { workRef } from "../apps/runtime/src/services/agent-team-sales.ts";
import { SALE_RULE, homeOfSale, homesOfSales, type RuleSale, type RuleWork } from "../apps/runtime/src/services/sale-rule.ts";
import { homeCredit, landShare, ownMoneyShares, peopleLoginsOf, shareDayOf, type CreditPiece } from "../apps/runtime/src/services/sale-rule-screens.ts";
import { SALE_FACTS_FIX_FROM, countedLinesOf, saleHomeRowOf, workPiecesOf } from "../apps/runtime/src/services/sale-homes.ts";
import { classifySale, type DraftSale } from "../apps/runtime/src/services/shift-handin-rules.ts";

// Pure unit tests for:
// 1. Multi-login `workRefFor` / `workRefOf` in `sale-rule.ts`: a decision or agreement naming login A of a person
//    resolves to the work held by login B of the same person (own login preferred, shift before visit).
// 2. Unified `landShare` (`sale-rule-screens.ts`) used by both `homeCredit` and `saleHomeRowOf` (`sale-homes.ts`),
//    covering all six `daySource` values: report, shift, visit, holding_shift, sale_day, unresolved (reportDate: null),
//    including verifying that a named `workRef`'s login belongs to the share's person.

const msk = (at: string) => Date.parse(`${at.replace(" ", "T")}:00+03:00`);

const LOGINS = peopleLoginsOf([
  { userId: 101, username: "anna-main", personId: 1, personCode: "anna", displayName: "Anna" },
  { userId: 102, username: "anna-alt", personId: 1, personCode: "anna", displayName: "Anna" },
  { userId: 201, username: "boris-main", personId: 2, personCode: "boris", displayName: "Boris" },
  { userId: 301, username: "unlinked-login", personId: null, personCode: null, displayName: null },
]);

function teamWork(input: {
  userId: number;
  kind: "shift" | "visit";
  from: string;
  to: string;
  pageLabel: string;
}): AgentTeamWork {
  const startedAt = new Date(msk(input.from)).toISOString();
  const endedAt = new Date(msk(input.to)).toISOString();
  return {
    ref: `${input.userId}:${startedAt}`,
    userId: input.userId,
    username: LOGINS.usernameOf(input.userId),
    role: "chatter",
    personCode: LOGINS.codeOf(input.userId),
    reportDate: input.from.slice(0, 10),
    kind: input.kind,
    startedAt,
    endedAt,
    ongoing: false,
    workedMinutes: Math.round((msk(input.to) - msk(input.from)) / 60_000),
    pages: [{ pageLabel: input.pageLabel, messages: 20, salesFrom: startedAt }],
  };
}

function ruleWork(work: AgentTeamWork): RuleWork {
  return { ref: work.ref, userId: work.userId, kind: work.kind, startedAt: Date.parse(work.startedAt), endedAt: Date.parse(work.endedAt) };
}

function shiftRow(id: number, work: AgentTeamWork, reportDate: string): ShiftRowRecord {
  return {
    id,
    userId: work.userId,
    state: "closed",
    startedAt: new Date(work.startedAt),
    endedAt: new Date(work.endedAt),
    workedMinutes: work.workedMinutes,
    messages: 20,
    reportDate,
    pages: [{ pageLabel: work.pages[0]!.pageLabel, activeMinutes: work.workedMinutes, messages: 20, salesFrom: work.startedAt }],
    pauses: [],
    mergedInto: null,
  };
}

describe("multi-login workRefFor / workRefOf in sale-rule", () => {
  const annaAltShift = teamWork({ userId: 102, kind: "shift", from: "2026-11-11 10:00", to: "2026-11-11 18:00", pageLabel: "mia-1" });
  const borisShift = teamWork({ userId: 201, kind: "shift", from: "2026-11-11 10:00", to: "2026-11-11 18:00", pageLabel: "mia-1" });
  const works = [ruleWork(annaAltShift), ruleWork(borisShift)];
  const now = msk("2026-11-12 12:00");

  it("matches a person's holding shift under another login on an owner decision (workRefFor)", () => {
    const sale: RuleSale = {
      ref: "5001",
      pageId: 1,
      kind: "tip",
      netMills: 20_000,
      occurredAt: msk("2026-11-11 12:00"),
      holders: [annaAltShift.ref],
      ppvSender: null,
      postTip: false,
      campaign: false,
      lastWriter: null,
      marks: [],
      // Decision names Anna's main login (101) while her alt login (102) held the shift.
      resolution: [{ userId: 101, percent: 100 }],
      claimedBy: null,
    };
    const [home] = homesOfSales([sale], works, [], now, SALE_RULE, LOGINS);
    expect(home).toMatchObject({
      kind: "shift",
      reason: "owner_split",
      shares: [{ userId: 101, workRef: annaAltShift.ref, percent: 100, mills: 20_000 }],
    });
  });

  it("matches a person's holding shift under another login at a junction (workRefOf in decide)", () => {
    const sale: RuleSale = {
      ref: "5002",
      pageId: 1,
      kind: "tip",
      netMills: 30_000,
      occurredAt: msk("2026-11-11 12:00"),
      holders: [annaAltShift.ref, borisShift.ref],
      ppvSender: null,
      postTip: false,
      campaign: false,
      lastWriter: null,
      marks: [],
      resolution: [{ userId: 101, percent: 50 }, { userId: 201, percent: 50 }],
      claimedBy: null,
    };
    const home = homeOfSale(sale, works, [], now, SALE_RULE, LOGINS);
    expect(home).toMatchObject({
      kind: "shift",
      reason: "owner_split",
      shares: [
        { userId: 101, workRef: annaAltShift.ref, percent: 50, mills: 15_000 },
        { userId: 201, workRef: borisShift.ref, percent: 50, mills: 15_000 },
      ],
    });
  });

  it("prefers the share's own login and prefers a shift over a visit of another login", () => {
    const annaMainVisit = teamWork({ userId: 101, kind: "visit", from: "2026-11-11 11:30", to: "2026-11-11 12:30", pageLabel: "mia-1" });
    const sale: RuleSale = {
      ref: "5003",
      pageId: 1,
      kind: "tip",
      netMills: 10_000,
      occurredAt: msk("2026-11-11 12:00"),
      holders: [annaMainVisit.ref, annaAltShift.ref, borisShift.ref],
      ppvSender: null,
      postTip: false,
      campaign: false,
      lastWriter: null,
      marks: [],
      resolution: [{ userId: 101, percent: 100 }],
      claimedBy: null,
    };
    const home = homeOfSale(sale, [ruleWork(annaMainVisit), ...works], [], now, SALE_RULE, LOGINS);
    expect(home.shares[0]!.workRef).toBe(annaAltShift.ref);
  });

  it("matches an automatic PPV sender's next shift across two logins of the same person (homeOfSender)", () => {
    const annaNextAltShift = teamWork({ userId: 102, kind: "shift", from: "2026-11-11 15:00", to: "2026-11-11 23:00", pageLabel: "mia-1" });
    const sale: RuleSale = {
      ref: "5004",
      pageId: 1,
      kind: "ppv",
      netMills: 18_000,
      occurredAt: msk("2026-11-11 12:00"),
      holders: [],
      // PPV sent from Anna's main login (101), while Anna's qualifying shift 3h later runs under her alt login (102).
      ppvSender: { userId: 101, role: "chatter", leftAt: null },
      postTip: false,
      campaign: false,
      lastWriter: null,
      marks: [],
      resolution: null,
      claimedBy: null,
    };
    const [home] = homesOfSales([sale], [ruleWork(annaNextAltShift)], [], msk("2026-11-20 12:00"), SALE_RULE, LOGINS);
    expect(home).toMatchObject({
      kind: "shift",
      reason: "ppv_sender_next_shift",
      shares: [{ userId: 102, workRef: annaNextAltShift.ref, percent: 100, mills: 18_000 }],
    });
  });
});

describe("unified share landing (landShare, homeCredit, saleHomeRowOf)", () => {
  const annaAltShift = teamWork({ userId: 102, kind: "shift", from: "2026-11-11 18:00", to: "2026-11-12 02:00", pageLabel: "mia-1" });
  const borisShift = teamWork({ userId: 201, kind: "shift", from: "2026-11-11 10:00", to: "2026-11-11 18:00", pageLabel: "mia-1" });
  const borisVisit = teamWork({ userId: 201, kind: "visit", from: "2026-11-12 10:00", to: "2026-11-12 10:40", pageLabel: "mia-1" });
  const pieces = workPiecesOf([annaAltShift, borisShift, borisVisit]);
  const shiftRows: ShiftRowRecord[] = [
    shiftRow(71, annaAltShift, "2026-11-11"),
    shiftRow(72, borisShift, "2026-11-11"),
  ];
  const handedInDates = new Map<number, string>([[71, "2026-11-10"]]);

  const baseSale = {
    transactionRef: "6001",
    pageLabel: "mia-1",
    occurredAt: new Date(msk("2026-11-11 21:00")).toISOString(),
    netMills: 24_000,
  };

  it("resolves handed-in shift to versionReportDate with daySource='report' (even across logins of the same person)", () => {
    const row = saleHomeRowOf({
      sale: baseSale,
      home: {
        kind: "shift",
        reason: "owner_split",
        pot: null,
        waitsUntil: null,
        slotJunction: false,
        shares: [{ userId: 101, workRef: annaAltShift.ref, percent: 100, mills: 24_000 }],
      },
      pageId: 1,
      pieces,
      logins: LOGINS,
      shiftRows,
      handedInDates,
      rule: SALE_RULE,
    });
    expect(row.shares).toEqual([{
      personCode: "anna",
      userId: 101,
      shiftId: 71,
      workRef: annaAltShift.ref,
      reportDate: "2026-11-10",
      daySource: "report",
      percent: 100,
      mills: 24_000,
    }]);
    const credit = homeCredit({
      home: { kind: "shift", shares: [{ userId: 101, workRef: annaAltShift.ref, mills: 24_000 }] },
      sale: { pageLabel: "mia-1", occurredAt: new Date(baseSale.occurredAt), netMills: 24_000 },
      pieces,
      logins: LOGINS,
    });
    expect(credit.shares[0]).toMatchObject({ userId: 101, person: "person:1", elsewhere: false });
    expect(credit.shares[0]!.piece?.userId).toBe(102);
  });

  it("resolves non-handed-in shift to shifts.report_date with daySource='shift'", () => {
    const row = saleHomeRowOf({
      sale: { ...baseSale, occurredAt: new Date(msk("2026-11-11 12:00")).toISOString() },
      home: {
        kind: "shift",
        reason: "holder",
        pot: null,
        waitsUntil: null,
        slotJunction: false,
        shares: [{ userId: 201, workRef: borisShift.ref, percent: 100, mills: 24_000 }],
      },
      pageId: 1,
      pieces,
      logins: LOGINS,
      shiftRows,
      handedInDates,
      rule: SALE_RULE,
    });
    expect(row.shares[0]).toEqual({
      personCode: "boris",
      userId: 201,
      shiftId: 72,
      workRef: borisShift.ref,
      reportDate: "2026-11-11",
      daySource: "shift",
      percent: 100,
      mills: 24_000,
    });
  });

  it("resolves visit to dayOfWork with daySource='visit'", () => {
    const row = saleHomeRowOf({
      sale: { ...baseSale, occurredAt: new Date(msk("2026-11-12 10:15")).toISOString() },
      home: {
        kind: "visit",
        reason: "look_in_last_writer",
        pot: null,
        waitsUntil: null,
        slotJunction: false,
        shares: [{ userId: 201, workRef: borisVisit.ref, percent: 100, mills: 24_000 }],
      },
      pageId: 1,
      pieces,
      logins: LOGINS,
      shiftRows,
      handedInDates,
      rule: SALE_RULE,
    });
    expect(row.shares[0]).toEqual({
      personCode: "boris",
      userId: 201,
      shiftId: null,
      workRef: borisVisit.ref,
      reportDate: "2026-11-12",
      daySource: "visit",
      percent: 100,
      mills: 24_000,
    });
  });

  it("resolves share without workRef to a holding shift of ANY login of the same person with daySource='holding_shift'", () => {
    const row = saleHomeRowOf({
      sale: baseSale,
      home: {
        kind: "shift",
        reason: "owner_claim",
        pot: null,
        waitsUntil: null,
        slotJunction: false,
        shares: [{ userId: 101, workRef: null, percent: 100, mills: 24_000 }],
      },
      pageId: 1,
      pieces,
      logins: LOGINS,
      shiftRows,
      handedInDates,
      rule: SALE_RULE,
    });
    expect(row.shares[0]).toEqual({
      personCode: "anna",
      userId: 101,
      shiftId: 71,
      workRef: null,
      reportDate: "2026-11-10",
      daySource: "holding_shift",
      percent: 100,
      mills: 24_000,
    });
  });

  it("resolves proven share without workRef and without holding shift to sale's Moscow day with daySource='sale_day'", () => {
    const row = saleHomeRowOf({
      sale: { ...baseSale, occurredAt: new Date(msk("2026-11-13 01:30")).toISOString() },
      home: {
        kind: "shift",
        reason: "owner_claim",
        pot: null,
        waitsUntil: null,
        slotJunction: false,
        shares: [{ userId: 301, workRef: null, percent: 100, mills: 24_000 }],
      },
      pageId: 1,
      pieces,
      logins: LOGINS,
      shiftRows,
      handedInDates,
      rule: SALE_RULE,
    });
    expect(row.shares[0]).toEqual({
      personCode: null,
      userId: 301,
      shiftId: null,
      workRef: null,
      reportDate: "2026-11-13",
      daySource: "sale_day",
      percent: 100,
      mills: 24_000,
    });
  });

  it("returns reportDate=null and daySource='unresolved' when named workRef is missing or belongs to another person", () => {
    const missingRef = workRef(101, { startedAt: msk("2026-11-15 10:00") });
    const foreignRef = borisShift.ref; // belongs to Boris (201), NOT Anna (101)
    const row = saleHomeRowOf({
      sale: baseSale,
      home: {
        kind: "shift",
        reason: "owner_split",
        pot: null,
        waitsUntil: null,
        slotJunction: false,
        shares: [
          { userId: 101, workRef: missingRef, percent: 50, mills: 12_000 },
          { userId: 101, workRef: foreignRef, percent: 50, mills: 12_000 },
        ],
      },
      pageId: 1,
      pieces,
      logins: LOGINS,
      shiftRows,
      handedInDates,
      rule: SALE_RULE,
    });
    expect(row.shares).toEqual([
      { personCode: "anna", userId: 101, shiftId: null, workRef: missingRef, reportDate: null, daySource: "unresolved", percent: 50, mills: 12_000 },
      { personCode: "anna", userId: 101, shiftId: null, workRef: foreignRef, reportDate: null, daySource: "unresolved", percent: 50, mills: 12_000 },
    ]);
    const landedForeign = landShare(
      { userId: 101, workRef: foreignRef },
      { pageLabel: "mia-1", occurredAt: new Date(baseSale.occurredAt) },
      pieces as ReadonlyMap<number, readonly CreditPiece[]>,
      LOGINS,
    );
    expect(landedForeign).toEqual({ kind: "unresolved", piece: null, elsewhere: true });
  });
});

// A share's report day was its shift's report even when that report did not count the sale (it went into another
// shift's report as «долёт»): the accrual landed on a day the person never reported it. From SALE_FACTS_FIX_FROM the
// day is the one report of the person whose line counts the sale; sales before keep the days computed then.
describe("report day by the counted line (SALE_FACTS_FIX_FROM)", () => {
  // Days counted from the cut, whichever day it is: d(0) is its first day.
  const d = (offset: number) => new Date(Date.parse(`${SALE_FACTS_FIX_FROM}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
  const annaShift = teamWork({ userId: 102, kind: "shift", from: `${d(1)} 10:00`, to: `${d(1)} 18:00`, pageLabel: "mia-1" });
  const pieces = workPiecesOf([annaShift]);
  const shiftRows = [shiftRow(81, annaShift, d(1))];
  // Shift 81 was handed in on its day; the sale went into the report of a later shift (90) of Anna's other login.
  const handedInDates = new Map<number, string>([[81, d(1)]]);
  type Line = Parameters<typeof countedLinesOf>[0][number]["lines"][number];
  const line = (transactionId: number, extra: Partial<Line> = {}): Line => ({
    transactionId, offPlatformId: null, group: "mine", pageLabel: "mia-1", kind: "tip", occurredAt: null, netMills: 24_000,
    rule: { home: "shift", reason: "holder", shareMills: 24_000, toUserId: null, senderUserId: null },
    alreadyIn: null, statement: null, shareWithUserId: null, note: null, amountMills: 24_000, added: true, disputed: false, ...extra,
  });
  const report = (shiftId: number, userId: number, reportDate: string, lines: Line[]) => ({ shiftId, userId, reportDate, lines });
  const sale = (ref: string, at: string) => ({ transactionRef: ref, pageLabel: "mia-1", occurredAt: new Date(msk(at)).toISOString(), netMills: 24_000 });
  const home = (kind: "shift", workRef: string | null) => ({
    kind, reason: "holder" as const, pot: null, waitsUntil: null, slotJunction: false, shares: [{ userId: 102, workRef, percent: 100, mills: 24_000 }],
  });
  const row = (ref: string, at: string, reports: ReturnType<typeof report>[], workRef: string | null = annaShift.ref) =>
    saleHomeRowOf({ sale: sale(ref, at), home: home("shift", workRef), pageId: 1, pieces, logins: LOGINS, shiftRows, handedInDates, counted: countedLinesOf(reports), rule: SALE_RULE });

  it("takes the day of the one report of the person whose line counts the sale, of another login and shift too; the shift stays the holder", () => {
    const shares = row("7001", `${d(1)} 12:00`, [report(90, 101, d(3), [line(7001)])]).shares;
    expect(shares).toEqual([{ personCode: "anna", userId: 102, shiftId: 81, workRef: annaShift.ref, reportDate: d(3), daySource: "report", percent: 100, mills: 24_000 }]);
    // No work named: the holding shift's share lands the same way.
    expect(row("7001", `${d(1)} 12:00`, [report(90, 101, d(3), [line(7001)])], null).shares[0]).toMatchObject({ shiftId: 81, reportDate: d(3), daySource: "report" });
  });

  // The stored row named the report's shift (90) as the share's: the draft of shift 90 read it as its own window's sale,
  // the «долёт» lost `added` (the ledger took it as not added) and a later take by a colleague kept the line in 90's report.
  it("keeps a «долёт» added in the draft of the report that took it, and the holding shift's own report never takes it", () => {
    const stored = row("7005", `${d(1)} 12:00`, [report(81, 102, d(1), [line(7005, { amountMills: 0 })]), report(90, 101, d(3), [line(7005)])]);
    // As shift-report-draft.ts reads a sale of the days before from `sale_homes`.
    const before: DraftSale = {
      transactionId: stored.transactionId, pageLabel: "mia-1", platform: "fansly", kind: "tip", occurredAt: stored.occurredAt.getTime(),
      netMills: stored.netMills,
      home: { kind: "shift", reason: "holder", pot: null, shares: stored.shares.map((one) => ({ userId: one.userId, workRef: one.workRef, shiftId: one.shiftId, mills: one.mills })) },
      ppvSenderUserId: null, source: "before", heldByShift: false, inReportWindow: false,
    };
    const context = (shiftId: number, handinId: number) => ({
      shiftId, workRef: null, userIds: new Set([101, 102]), switchOnAt: msk(`${d(-30)} 00:00`), submittedShiftIds: new Set([81, 90]),
      reported: new Map([[7005, { handinId: 9, shiftId: 90, reportDate: d(3) }]]), handinId,
    });
    expect(classifySale(before, context(90, 9))).toMatchObject({ group: "mine", added: true, shareMills: 24_000, alreadyIn: null });
    // Shift 81's report again: the sale is its own work's, and another report of the person holds it (counts 0 there).
    expect(classifySale(before, context(81, 8))).toMatchObject({ group: "mine", added: false, alreadyIn: { shiftId: 90, reportDate: d(3) } });
  });

  // A look-in's share and one no work holds were dated by their own day though a report counted them (review 2026-12).
  it("dates a look-in's share and a share no work holds by the report that counts them, before the cut as they were", () => {
    const visit = teamWork({ userId: 102, kind: "visit", from: `${d(1)} 10:00`, to: `${d(1)} 10:40`, pageLabel: "mia-1" });
    const visitRow = (ref: string, at: string, workRef: string | null, counted: ReturnType<typeof report>[]) => saleHomeRowOf({
      sale: sale(ref, at), home: { ...home("shift", workRef), kind: workRef === null ? "shift" : "visit" }, pageId: 1, pieces: workPiecesOf([visit]),
      logins: LOGINS, shiftRows: [], counted: countedLinesOf(counted), rule: SALE_RULE,
    }).shares[0];
    expect(visitRow("7006", `${d(1)} 10:20`, visit.ref, [report(90, 101, d(3), [line(7006)])])).toMatchObject({ shiftId: null, reportDate: d(3), daySource: "report" });
    expect(visitRow("7006", `${d(1)} 10:20`, visit.ref, [])).toMatchObject({ shiftId: null, reportDate: d(1), daySource: "visit" });
    // No work of the person holds it (an owner's decision on a day off): the sale's day, or the report's that counts it.
    expect(visitRow("7007", `${d(2)} 15:00`, null, [report(90, 101, d(3), [line(7007)])])).toMatchObject({ shiftId: null, reportDate: d(3), daySource: "report" });
    expect(visitRow("7007", `${d(2)} 15:00`, null, [])).toMatchObject({ shiftId: null, reportDate: d(2), daySource: "sale_day" });
    // Before the cut: the look-in's day and the sale's, whatever report counts them.
    const early = teamWork({ userId: 102, kind: "visit", from: `${d(-2)} 10:00`, to: `${d(-2)} 10:40`, pageLabel: "mia-1" });
    const earlyRow = (workRef: string | null, at: string) => saleHomeRowOf({
      sale: sale("7008", at), home: { ...home("shift", workRef), kind: workRef === null ? "shift" : "visit" }, pageId: 1, pieces: workPiecesOf([early]),
      logins: LOGINS, shiftRows: [], counted: countedLinesOf([report(90, 101, d(3), [line(7008)])]), rule: SALE_RULE,
    }).shares[0];
    expect(earlyRow(early.ref, `${d(-2)} 10:20`)).toMatchObject({ reportDate: d(-2), daySource: "visit" });
    expect(earlyRow(null, `${d(-1)} 15:00`)).toMatchObject({ reportDate: d(-1), daySource: "sale_day" });
  });

  // The screens kept a «долёт» on its holding shift's day while `sale_homes` and the ledger moved it to the report's
  // (review 2026-12): the holding shift's week counted it, the report's week did not.
  it("lands a «долёт» on the screens where the ledger's feed dates it, stored or computed, in the holding week and the report's", () => {
    const reports = [report(81, 102, d(1), [line(7009, { amountMills: 0 })]), report(90, 101, d(3), [line(7009)])];
    const lines = countedLinesOf(reports).get(7009);
    const feed = row("7009", `${d(1)} 12:00`, reports);
    expect(feed.shares[0]).toMatchObject({ shiftId: 81, reportDate: d(3), daySource: "report" });
    // Stored: the feed's own row; computed now: the rule's row without the counted lines (as `readScreenHomes` reads it).
    const computed = row("7009", `${d(1)} 12:00`, []);
    const credited = feed.shares[0]!;
    const theSale = { pageLabel: "mia-1", occurredAt: new Date(msk(`${d(1)} 12:00`)), netMills: 24_000 };
    const later = teamWork({ userId: 101, kind: "shift", from: `${d(3)} 10:00`, to: `${d(3)} 18:00`, pageLabel: "mia-1" });
    const piece = (work: AgentTeamWork): CreditPiece => ({
      userId: work.userId,
      work: { kind: work.kind, startedAt: Date.parse(work.startedAt), endedAt: Date.parse(work.endedAt), salesSince: new Map([[work.pages[0]!.pageLabel, Date.parse(work.startedAt)]]) },
    });
    for (const holding of [feed.shares, computed.shares]) {
      const share = shareDayOf({ userId: credited.userId, workRef: credited.workRef, mills: credited.mills }, {
        delivery: undefined, saleDay: d(1), hold: { shiftId: holding[0]!.shiftId, daySource: holding[0]!.daySource }, lines, logins: LOGINS,
      });
      expect(share).toMatchObject({ day: d(3) });
      const screenHome = { kind: "shift" as const, shares: [share] };
      // The holding shift's week: the shift counts none of it.
      const holdingWeek = homeCredit({ home: screenHome, sale: theSale, pieces: new Map([[102, [piece(annaShift)]]]), logins: LOGINS });
      expect(holdingWeek.shares[0]).toMatchObject({ piece: null, elsewhere: false, day: d(3), mills: 24_000 });
      // The report's week (the holding shift not in it): the person's money of the report's day, the feed's day.
      const reportWeek = homeCredit({ home: screenHome, sale: theSale, pieces: new Map([[101, [piece(later)]]]), logins: LOGINS });
      const own = ownMoneyShares({ from: d(-30), live: false }, theSale, reportWeek);
      expect(own).toEqual([expect.objectContaining({ day: feed.shares[0]!.reportDate, mills: 24_000 })]);
    }
    // Counted in its holding shift's own report: it stays on that shift, and another read does not take it.
    const inPlace = shareDayOf({ userId: 102, workRef: annaShift.ref, mills: 24_000 }, {
      delivery: undefined, saleDay: d(1), hold: { shiftId: 81, daySource: "report" }, lines: countedLinesOf([report(81, 102, d(1), [line(7010)])]).get(7010), logins: LOGINS,
    });
    expect(inPlace).toEqual({ userId: 102, workRef: annaShift.ref, mills: 24_000, counted: d(1) });
    const onShift = homeCredit({ home: { kind: "shift", shares: [inPlace] }, sale: theSale, pieces: new Map([[102, [piece(annaShift)]]]), logins: LOGINS });
    expect(onShift.shares[0]!.piece?.work.startedAt).toBe(Date.parse(annaShift.startedAt));
    const elsewhere = homeCredit({ home: { kind: "shift", shares: [inPlace] }, sale: theSale, pieces: new Map([[101, [piece(later)]]]), logins: LOGINS });
    expect(elsewhere.shares[0]).toMatchObject({ piece: null, elsewhere: true });
    // An unresolved share is left as the feed leaves it.
    const unresolved = { userId: 102, workRef: annaShift.ref, mills: 24_000 };
    expect(shareDayOf(unresolved, { delivery: undefined, saleDay: d(1), hold: { shiftId: null, daySource: "unresolved" }, lines, logins: LOGINS })).toBe(unresolved);
  });

  it("keeps the shift's own day when no report counts the sale, though the shift was handed in", () => {
    const notCounted = [
      report(81, 102, d(1), [line(7002, { amountMills: 0 })]),
      report(91, 101, d(4), [line(7002, { alreadyIn: { shiftId: 81, reportDate: d(1) } })]),
      // A colleague's report counting it is not the person's.
      report(92, 201, d(5), [line(7002)]),
    ];
    expect(row("7002", `${d(1)} 12:00`, notCounted).shares[0]).toMatchObject({ shiftId: 81, reportDate: d(1), daySource: "shift" });
    expect(row("7002", `${d(1)} 12:00`, notCounted, null).shares[0]).toMatchObject({ shiftId: 81, reportDate: d(1), daySource: "holding_shift" });
  });

  it("keeps the shift's day when two of the person's reports of different days count the sale", () => {
    const both = [report(90, 101, d(3), [line(7003)]), report(93, 102, d(6), [line(7003)])];
    expect(row("7003", `${d(1)} 12:00`, both).shares[0]).toMatchObject({ shiftId: 81, reportDate: d(1), daySource: "shift" });
  });

  it("leaves a sale before the day as it was computed: the shift's handed-in date", () => {
    const early = teamWork({ userId: 102, kind: "shift", from: `${d(-1)} 10:00`, to: `${d(-1)} 18:00`, pageLabel: "mia-1" });
    const shares = saleHomeRowOf({
      sale: sale("7004", `${d(-1)} 12:00`), home: home("shift", early.ref), pageId: 1, pieces: workPiecesOf([early]), logins: LOGINS,
      shiftRows: [shiftRow(80, early, d(-1))], handedInDates: new Map([[80, d(-1)]]),
      counted: countedLinesOf([report(90, 101, d(3), [line(7004)])]), rule: SALE_RULE,
    }).shares;
    expect(shares[0]).toMatchObject({ shiftId: 80, reportDate: d(-1), daySource: "report" });
  });
});
