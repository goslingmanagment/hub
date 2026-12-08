import type {
  KernelOperationResponse,
  ReversalDeductionEvent,
  ReversalDeductionsDecideBody,
  ReversalDeductionsQuoteBody,
} from "@agency_hub_core/contracts";
import { millsPercentOf, millsToNumber } from "@agency_hub_core/shared";

import { demoError, queryString, type DemoHandlers, type DemoRequest } from "../core.ts";

/**
 * Invented chargeback/refund clawback queue and in-memory decision state for demo mode (`pnpm dev:workboard:demo`).
 * Synthetic agency data only (Mia Hart / mia-1 / mia-2 / alex.k / kate.v).
 */

let demoRev = 1;
const demoEvents: ReversalDeductionEvent[] = [
  // Two grouped chargebacks of one fan in the same shift (unpaid day) -> collapses into one ×2 card.
  {
    reversalId: 901,
    transactionId: 901_001,
    pageId: 11,
    pageLabel: "mia-1",
    modelSlug: "mia-hart",
    modelName: "Mia Hart",
    platform: "onlyfans",
    kind: "chargeback",
    saleKind: "message_purchase",
    saleOccurredAt: "2026-12-02T14:20:00.000Z",
    saleGrossMills: 100_000,
    saleNetMills: 80_000,
    reversedAt: "2026-12-03T09:10:00.000Z",
    firstSeenAt: "2026-12-03T09:15:00.000Z",
    isHistorical: false,
    fanRef: "demo-fan-901",
    fanName: "DemoBuyer",
    fanUsername: "demobuyer",
    customOrderCode: null,
    customOrderState: null,
    pending: true,
    mode: "pending",
    decidedAt: null,
    targets: [
      {
        target: "person",
        personId: 1,
        personCode: "alex.k",
        personName: "Алекс",
        personDeparted: false,
        reportDate: "2026-12-02",
        shiftId: 10,
        shiftComment: "Серия PPV в вечерней смене, фан просил доп. видео",
        potId: null,
        potCode: null,
        potName: null,
        potState: null,
        countedBaseMills: 80_000,
        departedShareMills: 0,
        maxBaseMills: 80_000,
        activeDeductionId: null,
        activeBaseMills: null,
        absorbedMills: 0,
        outstandingMills: 0,
        quote: {
          bookedBaseMills: 80_000,
          rate: 0.25,
          tabModel: "Mia",
          wantMills: 20_000,
          dayPaid: false,
          paidByDocs: [],
          departed: false,
          balanceMills: 120_000,
          capMills: null,
        },
      },
    ],
  },
  {
    reversalId: 902,
    transactionId: 901_002,
    pageId: 11,
    pageLabel: "mia-1",
    modelSlug: "mia-hart",
    modelName: "Mia Hart",
    platform: "onlyfans",
    kind: "chargeback",
    saleKind: "tip",
    saleOccurredAt: "2026-12-02T14:35:00.000Z",
    saleGrossMills: 50_000,
    saleNetMills: 40_000,
    reversedAt: "2026-12-03T09:12:00.000Z",
    firstSeenAt: "2026-12-03T09:15:00.000Z",
    isHistorical: false,
    fanRef: "demo-fan-901",
    fanName: "DemoBuyer",
    fanUsername: "demobuyer",
    customOrderCode: null,
    customOrderState: null,
    pending: true,
    mode: "pending",
    decidedAt: null,
    targets: [
      {
        target: "person",
        personId: 1,
        personCode: "alex.k",
        personName: "Алекс",
        personDeparted: false,
        reportDate: "2026-12-02",
        shiftId: 10,
        shiftComment: "Серия PPV в вечерней смене, фан просил доп. видео",
        potId: null,
        potCode: null,
        potName: null,
        potState: null,
        countedBaseMills: 40_000,
        departedShareMills: 0,
        maxBaseMills: 40_000,
        activeDeductionId: null,
        activeBaseMills: null,
        absorbedMills: 0,
        outstandingMills: 0,
        quote: {
          bookedBaseMills: 40_000,
          rate: 0.25,
          tabModel: "Mia",
          wantMills: 10_000,
          dayPaid: false,
          paidByDocs: [],
          departed: false,
          balanceMills: 120_000,
          capMills: null,
        },
      },
    ],
  },
  // Paid-day chargeback -> yellow banner + primary «На агентство».
  {
    reversalId: 903,
    transactionId: 901_003,
    pageId: 12,
    pageLabel: "mia-2",
    modelSlug: "mia-hart",
    modelName: "Mia Hart",
    platform: "onlyfans",
    kind: "chargeback",
    saleKind: "message_purchase",
    saleOccurredAt: "2026-11-26T18:10:00.000Z",
    saleGrossMills: 75_000,
    saleNetMills: 60_000,
    reversedAt: "2026-12-03T11:00:00.000Z",
    firstSeenAt: "2026-12-03T11:05:00.000Z",
    isHistorical: false,
    fanRef: "demo-fan-903",
    fanName: "DemoPaidFan",
    fanUsername: "demopaidfan",
    customOrderCode: null,
    customOrderState: null,
    pending: true,
    mode: "pending",
    decidedAt: null,
    targets: [
      {
        target: "person",
        personId: 2,
        personCode: "kate.v",
        personName: "Катя",
        personDeparted: false,
        reportDate: "2026-11-26",
        shiftId: 11,
        shiftComment: null,
        potId: null,
        potCode: null,
        potName: null,
        potState: null,
        countedBaseMills: 60_000,
        departedShareMills: 0,
        maxBaseMills: 60_000,
        activeDeductionId: null,
        activeBaseMills: null,
        absorbedMills: 0,
        outstandingMills: 0,
        quote: {
          bookedBaseMills: 60_000,
          rate: 0.25,
          tabModel: "Mia",
          wantMills: 15_000,
          dayPaid: true,
          paidByDocs: [412],
          departed: false,
          balanceMills: 90_000,
          capMills: null,
        },
      },
    ],
  },
  // Workboard pot refund -> deducts base from future pot distributions.
  {
    reversalId: 904,
    transactionId: 910_001,
    pageId: 11,
    pageLabel: "mia-1",
    modelSlug: "mia-hart",
    modelName: "Mia Hart",
    platform: "fansly",
    kind: "refund",
    saleKind: "tip",
    saleOccurredAt: "2026-12-02T11:20:00.000Z",
    saleGrossMills: 50_000,
    saleNetMills: 40_000,
    reversedAt: "2026-12-03T12:00:00.000Z",
    firstSeenAt: "2026-12-03T12:05:00.000Z",
    isHistorical: false,
    fanRef: "demo-fan-904",
    fanName: "DemoPotFan",
    fanUsername: "demopotfan",
    customOrderCode: null,
    customOrderState: null,
    pending: true,
    mode: "pending",
    decidedAt: null,
    targets: [
      {
        target: "pot",
        personId: null,
        personCode: null,
        personName: null,
        personDeparted: false,
        reportDate: null,
        shiftId: null,
        shiftComment: null,
        potId: 1,
        potCode: "page-mia-1",
        potName: "Общак mia-1",
        potState: "open",
        countedBaseMills: 40_000,
        departedShareMills: 0,
        maxBaseMills: 40_000,
        activeDeductionId: null,
        activeBaseMills: null,
        absorbedMills: 0,
        outstandingMills: 0,
        quote: null,
      },
    ],
  },
];

export function demoReversalRev(): number {
  return demoRev;
}

export function demoPendingReversalEvents(personCode?: string): ReversalDeductionEvent[] {
  const lower = personCode?.toLowerCase();
  return demoEvents.filter((ev) => {
    if (!ev.pending) return false;
    if (lower && !ev.targets.some((t) => t.target === "person" && t.personCode?.toLowerCase() === lower)) {
      return false;
    }
    return true;
  });
}

function reversalDeductionsQueue(request: DemoRequest): KernelOperationResponse<"reversalDeductionsQueue"> | ReturnType<typeof demoError> {
  if (request.role !== "owner") return demoError(403, "Forbidden", "Вычеты чарджбэков доступны только владельцу.");
  const state = queryString(request, "state") ?? "pending";
  const person = queryString(request, "person")?.toLowerCase();
  const events = demoEvents.filter((ev) => {
    if (state === "pending" && !ev.pending) return false;
    if (state === "decided" && ev.pending) return false;
    if (person && !ev.targets.some((t) => t.personCode?.toLowerCase() === person)) return false;
    return true;
  });
  return {
    rev: demoRev,
    quoteAvailable: true,
    events,
    serverNow: request.now.toISOString(),
  };
}

function reversalDeductionsQuote(request: DemoRequest): KernelOperationResponse<"reversalDeductionsQuote"> | ReturnType<typeof demoError> {
  if (request.role !== "owner") return demoError(403, "Forbidden", "Доступно только владельцу.");
  const body = request.body as ReversalDeductionsQuoteBody;
  return {
    available: true,
    items: (body?.items ?? []).map((item) => ({
      ...item,
      quote: {
        bookedBaseMills: item.baseMills,
        rate: 0.25,
        tabModel: "Mia",
        wantMills: millsToNumber(millsPercentOf(item.baseMills, 25)),
        dayPaid: item.person === "kate.v",
        paidByDocs: item.person === "kate.v" ? [412] : [],
        departed: false,
        balanceMills: 120_000,
        capMills: null,
      },
    })),
    serverNow: request.now.toISOString(),
  };
}

function reversalDeductionsDecide(request: DemoRequest): KernelOperationResponse<"reversalDeductionsDecide"> | ReturnType<typeof demoError> {
  if (request.role !== "owner") return demoError(403, "Forbidden", "Доступно только владельцу.");
  const body = request.body as ReversalDeductionsDecideBody;
  const nowIso = request.now.toISOString();
  const saved: KernelOperationResponse<"reversalDeductionsDecide">["deductions"] = [];
  for (const decision of body?.decisions ?? []) {
    const ev = demoEvents.find((item) => item.reversalId === decision.reversalId);
    if (!ev) continue;
    demoRev += 1;
    ev.pending = false;
    ev.mode = decision.mode;
    ev.decidedAt = nowIso;
    if (decision.mode === "agency") {
      saved.push({
        id: demoRev * 10,
        reversalId: ev.reversalId,
        transactionId: ev.transactionId,
        target: "agency",
        personCode: null,
        reportDate: null,
        potCode: null,
        countedBaseMills: 0,
        baseMills: 0,
        state: "active",
        decidedAt: nowIso,
        updatedRev: demoRev,
      });
    } else {
      for (const target of ev.targets) {
        const chosen = decision.targets?.find((t) => (
          t.target === "person" ? t.personCode === target.personCode : t.potCode === target.potCode
        ));
        const baseMills = chosen?.baseMills ?? target.maxBaseMills;
        target.activeDeductionId = demoRev * 10;
        target.activeBaseMills = baseMills;
        saved.push({
          id: demoRev * 10,
          reversalId: ev.reversalId,
          transactionId: ev.transactionId,
          target: target.target,
          personCode: target.personCode,
          reportDate: target.reportDate,
          potCode: target.potCode,
          countedBaseMills: target.countedBaseMills,
          baseMills,
          state: "active",
          decidedAt: nowIso,
          updatedRev: demoRev,
        });
      }
    }
  }
  return {
    rev: demoRev,
    changed: saved.length > 0,
    deductions: saved,
    ledgerSynced: true,
    serverNow: nowIso,
  };
}

export const reversalDeductionsHandlers: DemoHandlers = {
  reversalDeductionsQueue,
  reversalDeductionsQuote,
  reversalDeductionsDecide,
};
