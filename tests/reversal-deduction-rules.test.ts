import { describe, expect, it } from "vitest";

import type { ActivePotDistPartWithLinesRow, CurrentReport, PotRow, PotSaleHomeRow, ReversalDeductionRow } from "@agency_hub_core/db";

import {
  computePartDepartedShareMills,
  deductionTargetsOf,
  outstandingPotDeduction,
  pendingOf,
  pendingTargetsOf,
  planPotAbsorption,
  remainingPotSaleBase,
  REVERSAL_DEDUCTIONS_FROM,
  saleReversalStatusOf,
  type DeductionPersonInfo,
} from "../apps/runtime/src/services/reversal-deduction-rules.ts";

// Pure domain rules for manual chargeback/refund clawbacks (0456). Synthetic people, pages, and amounts only.

const person = (over: Partial<DeductionPersonInfo> = {}): DeductionPersonInfo => ({
  personId: 10,
  code: "alex",
  displayName: "Алекс",
  state: "working",
  ...over,
});

const report = (over: Partial<CurrentReport> = {}): CurrentReport => ({
  handinId: 1,
  shiftId: 100,
  userId: 501,
  reportDate: "2026-12-01",
  versionId: 1,
  version: 1,
  submittedAt: new Date("2026-12-01T22:00:00Z"),
  lines: [{
    transactionId: 1000,
    offPlatformId: null,
    pageLabel: "mia-1",
    kind: "message_purchase",
    occurredAt: "2026-12-01T15:00:00Z",
    netMills: 80_000,
    amountMills: 80_000,
    group: "mine",
    statement: "mine",
    shareWithUserId: null,
    added: false,
    disputed: false,
    alreadyIn: null,
    note: null,
    rule: { home: "shift", reason: "shift", shareMills: 80_000, toUserId: 501, senderUserId: 501 },
  }],
  pages: [],
  offPlatform: [],
  ...over,
});

const pot = (over: Partial<PotRow> = {}): PotRow => ({
  id: 20,
  code: "page-mia-1",
  name: "Общак mia-1",
  modelId: 1,
  modelSlug: "mia",
  modelName: "Mia",
  isTest: false,
  pageIds: [7],
  intakeReasons: ["post_tip", "campaign"],
  opensOn: "2026-11-28",
  closesOn: null,
  participantsMode: "page_workers",
  participants: [],
  formula: { kind: "equal", params: {} },
  autoPost: true,
  state: "open",
  createdByUserId: 1,
  createdAt: new Date("2026-11-28T00:00:00Z"),
  updatedAt: new Date("2026-11-28T00:00:00Z"),
  ...over,
});

const potHome = (over: Partial<PotSaleHomeRow> = {}): PotSaleHomeRow => ({
  transactionId: 1000,
  pageId: 7,
  pageLabel: "mia-1",
  modelId: 1,
  modelSlug: "mia",
  isTest: false,
  canonicalType: "tip",
  occurredAt: new Date("2026-12-01T15:00:00Z"),
  day: "2026-12-01",
  netMills: 60_000,
  home: "pot",
  reason: "post_tip",
  pot: "obshak",
  ...over,
});

const activeDed = (over: Partial<ReversalDeductionRow> = {}): ReversalDeductionRow => ({
  id: 1,
  reversalId: 77,
  transactionId: 1000,
  pageId: 7,
  target: "person",
  personId: 10,
  personCode: "alex",
  reportDate: "2026-12-01",
  potId: null,
  potCode: null,
  countedBaseMills: 80_000,
  baseMills: 80_000,
  decidedByUserId: 1,
  decidedAt: new Date("2026-12-02T10:00:00Z"),
  state: "active",
  cancelledAt: null,
  cancelledReason: null,
  updatedRev: 1,
  ...over,
});

describe("deductionTargetsOf: people and cutovers", () => {
  it("excludes reports before REVERSAL_DEDUCTIONS_FROM (2026-11-18) and includes on/after", () => {
    const people = new Map([[501, person()]]);
    const before = deductionTargetsOf({
      transactionId: 1000, modelSlug: "mia", reports: [report({ reportDate: "2026-11-17" })],
      personOfUser: people, potSaleHome: undefined, pots: [], potsFrom: "2026-11-28", activePotParts: [], departedPersonCodes: new Set(),
    });
    expect(before).toEqual([]);

    const onDay = deductionTargetsOf({
      transactionId: 1000, modelSlug: "mia", reports: [report({ reportDate: REVERSAL_DEDUCTIONS_FROM })],
      personOfUser: people, potSaleHome: undefined, pots: [], potsFrom: "2026-11-28", activePotParts: [], departedPersonCodes: new Set(),
    });
    expect(onDay).toHaveLength(1);
    expect(onDay[0]).toMatchObject({ target: "person", personCode: "alex", countedBaseMills: 80_000, maxBaseMills: 80_000 });
  });

  it("merges multiple logins of one person, supports 50/50 split, and ignores disputed or alreadyIn lines", () => {
    const p1 = person({ personId: 10, code: "alex", displayName: "Алекс" });
    const p2 = person({ personId: 11, code: "bora", displayName: "Боря" });
    const people = new Map([[501, p1], [502, p1], [503, p2]]);

    const splitReports = [
      report({
        handinId: 1, userId: 501, reportDate: "2026-12-02",
        lines: [{ ...report().lines[0]!, amountMills: 20_000 }],
      }),
      report({
        handinId: 2, userId: 502, reportDate: "2026-12-01",
        lines: [
          { ...report().lines[0]!, amountMills: 20_000 },
          { ...report().lines[0]!, amountMills: 40_000, alreadyIn: { shiftId: 99, reportDate: "2026-12-01" } },
          { ...report().lines[0]!, amountMills: 40_000, disputed: true },
        ],
      }),
      report({
        handinId: 3, userId: 503, reportDate: "2026-12-01",
        lines: [{ ...report().lines[0]!, amountMills: 40_000 }],
      }),
    ];

    const targets = deductionTargetsOf({
      transactionId: 1000, modelSlug: "mia", reports: splitReports,
      personOfUser: people, potSaleHome: undefined, pots: [], potsFrom: "2026-11-28", activePotParts: [], departedPersonCodes: new Set(),
    });
    expect(targets.map((t) => t.target === "person" ? [t.personCode, t.reportDate, t.countedBaseMills] : [])).toEqual([
      ["alex", "2026-12-01", 40_000],
      ["bora", "2026-12-01", 40_000],
    ]);
  });
});

describe("deductionTargetsOf: pots and departed server cap", () => {
  it("computes exact BigInt ceiling for departedShareMills and caps open pots while setting closed pots to 0", () => {
    expect(computePartDepartedShareMills(10_000, 10_000, 3_334)).toBe(3_334);
    expect(computePartDepartedShareMills(10_000, 30_000, 10_000)).toBe(3_334); // ceil(10000/3)

    const part: ActivePotDistPartWithLinesRow = {
      distributionId: 5,
      potId: 20,
      potCode: "page-mia-1",
      potName: "Общак mia-1",
      potState: "open",
      distributionDay: "2026-12-01",
      distributionBaseMills: 60_000,
      lines: [
        { personCode: "alex", baseMills: 20_000, basis: "equal" },
        { personCode: "bora", baseMills: 20_000, basis: "equal" },
        { personCode: "gone", baseMills: 20_000, basis: "equal" },
      ],
      transactionId: 1000,
      partBaseMills: 60_000,
    };

    const targets = deductionTargetsOf({
      transactionId: 1000, modelSlug: "mia", reports: [], personOfUser: new Map(),
      potSaleHome: potHome(), pots: [pot()], potsFrom: "2026-11-28",
      activePotParts: [part], departedPersonCodes: new Set(["gone"]),
    });
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      target: "pot", potCode: "page-mia-1", countedBaseMills: 60_000, departedShareMills: 20_000, maxBaseMills: 40_000,
    });

    // When all recipients departed -> maxBaseMills = 0 -> not pending!
    const allLeft = deductionTargetsOf({
      transactionId: 1000, modelSlug: "mia", reports: [], personOfUser: new Map(),
      potSaleHome: potHome(), pots: [pot()], potsFrom: "2026-11-28",
      activePotParts: [part], departedPersonCodes: new Set(["alex", "bora", "gone"]),
    });
    expect(allLeft[0]!.maxBaseMills).toBe(0);
    expect(pendingOf({ eventState: "linked", targets: allLeft, activeDeductions: [] })).toBe(false);

    // Closed pot -> maxBaseMills = 0 -> never reopens matter!
    const closedPotTargets = deductionTargetsOf({
      transactionId: 1000, modelSlug: "mia", reports: [], personOfUser: new Map(),
      potSaleHome: potHome(), pots: [pot({ state: "closed" })], potsFrom: "2026-11-28",
      activePotParts: [{ ...part, potState: "closed" }], departedPersonCodes: new Set(),
    });
    expect(closedPotTargets[0]!.maxBaseMills).toBe(0);
    expect(pendingOf({ eventState: "linked", targets: closedPotTargets, activeDeductions: [] })).toBe(false);
  });

  it("ignores pot sales before pots_from", () => {
    const targets = deductionTargetsOf({
      transactionId: 1000, modelSlug: "mia", reports: [], personOfUser: new Map(),
      potSaleHome: potHome({ day: "2026-11-27" }), pots: [pot()], potsFrom: "2026-11-28",
      activePotParts: [], departedPersonCodes: new Set(),
    });
    expect(targets).toEqual([]);
  });
});

describe("pendingOf and re-opening on counted_base increase", () => {
  it("clears on agency or matching deduction, and re-opens if countedBaseMills grows", () => {
    const t = deductionTargetsOf({
      transactionId: 1000, modelSlug: "mia", reports: [report()],
      personOfUser: new Map([[501, person()]]), potSaleHome: undefined, pots: [], potsFrom: null,
      activePotParts: [], departedPersonCodes: new Set(),
    });
    expect(pendingOf({ eventState: "linked", targets: t, activeDeductions: [] })).toBe(true);
    expect(pendingOf({ eventState: "linked", targets: t, activeDeductions: [activeDed({ target: "agency", personId: null, reportDate: null, countedBaseMills: 0, baseMills: 0 })] })).toBe(false);
    expect(pendingOf({ eventState: "linked", targets: t, activeDeductions: [activeDed({ baseMills: 0, countedBaseMills: 80_000 })] })).toBe(false);
    // Counted base increased from 40_000 to 80_000 -> pending again.
    expect(pendingTargetsOf({ eventState: "linked", targets: t, activeDeductions: [activeDed({ baseMills: 40_000, countedBaseMills: 40_000 })] })).toHaveLength(1);
  });
});

describe("pot debt absorption formulas", () => {
  it("self-absorbs first, then drains oldest donors in order, and zeroes outstanding on close", () => {
    expect(remainingPotSaleBase(50_000, 10_000, 15_000)).toBe(25_000);
    expect(outstandingPotDeduction("open", 40_000, 15_000)).toBe(25_000);
    expect(outstandingPotDeduction("closed", 40_000, 15_000)).toBe(0);

    const planned = planPotAbsorption({
      deductions: [{
        deductionId: 1,
        potId: 20,
        transactionId: 2002,
        decidedAt: new Date("2026-12-02T10:00:00Z"),
        outstandingMills: 50_000,
      }],
      donors: [
        { transactionId: 2001, day: "2026-12-01", occurredAt: new Date("2026-12-01T10:00:00Z"), remainingMills: 25_000 },
        { transactionId: 2002, day: "2026-12-02", occurredAt: new Date("2026-12-02T09:00:00Z"), remainingMills: 20_000 },
        { transactionId: 2003, day: "2026-12-03", occurredAt: new Date("2026-12-03T10:00:00Z"), remainingMills: 30_000 },
      ],
    });
    expect(planned).toEqual([
      { deductionId: 1, potId: 20, donorTransactionId: 2002, donorSaleDay: "2026-12-02", baseMills: 20_000 },
      { deductionId: 1, potId: 20, donorTransactionId: 2001, donorSaleDay: "2026-12-01", baseMills: 25_000 },
      { deductionId: 1, potId: 20, donorTransactionId: 2003, donorSaleDay: "2026-12-03", baseMills: 5_000 },
    ]);
  });
});

describe("saleReversalStatusOf badge helper", () => {
  it("reports pending, deducted (scoped to viewerPersonId when given), and neutral agency", () => {
    const ev = { id: 77, kind: "chargeback" as const, state: "linked" as const, fanName: "DemoFan", fanUsername: "demofan" };
    const t = deductionTargetsOf({
      transactionId: 1000, modelSlug: "mia", reports: [report()],
      personOfUser: new Map([[501, person()]]), potSaleHome: undefined, pots: [], potsFrom: null,
      activePotParts: [], departedPersonCodes: new Set(),
    });
    expect(saleReversalStatusOf({ event: ev, targets: t, activeDeductions: [] })).toEqual({
      reversalId: 77, kind: "chargeback", status: "pending", fanName: "DemoFan", deductedBaseMills: 0,
    });
    expect(saleReversalStatusOf({ event: ev, targets: t, activeDeductions: [activeDed({ baseMills: 40_000 })], viewerPersonId: 10 })).toEqual({
      reversalId: 77, kind: "chargeback", status: "deducted", fanName: "DemoFan", deductedBaseMills: 40_000,
    });
    // Another chatter sees neutral agency rather than a colleague's deduction amount.
    expect(saleReversalStatusOf({ event: ev, targets: t, activeDeductions: [activeDed({ baseMills: 40_000 })], viewerPersonId: 99 })).toEqual({
      reversalId: 77, kind: "chargeback", status: "agency", fanName: "DemoFan", deductedBaseMills: 0,
    });
  });
});
