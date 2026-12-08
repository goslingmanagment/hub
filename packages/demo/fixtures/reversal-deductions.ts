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
 * Synthetic agency data only (Mia Hart / mia-1 / alex.k).
 */

let demoRev = 1;
const demoEvents: ReversalDeductionEvent[] = [
  {
    reversalId: 901,
    transactionId: 901_001,
    pageId: 101,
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
        shiftComment: "Демо-комментарий смены",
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
];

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
        dayPaid: false,
        paidByDocs: [],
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
