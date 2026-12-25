import { describe, expect, it } from "vitest";
import type { ReversalDeductionEvent, TeamLedgerPayoutPrepareResponse } from "@agency_hub_core/contracts";
import { saleReversalBadge } from "../packages/ui/src/reversals.ts";
import {
  buildAgencyDecision,
  buildCustomDecision,
  buildFullDeductDecision,
  effectiveTargetQuote,
  formatDollarInput,
  groupChargebackEvents,
  halfBaseMills,
  liveQuoteKey,
  parseDollarInputToMills,
  reversalTargetKey,
} from "../apps/workboard/src/shared/chargebacks/chargebackModel.ts";
import { buildPayoutBriefModel } from "../apps/workboard/src/screens/payouts/briefModel.ts";

function makeEvent(overrides: Partial<ReversalDeductionEvent> & { reversalId: number; transactionId: number }): ReversalDeductionEvent {
  return {
    pageId: 11,
    pageLabel: "mia-1",
    modelSlug: "mia-hart",
    modelName: "Mia Hart",
    platform: "onlyfans",
    kind: "chargeback",
    saleKind: "message_purchase",
    saleOccurredAt: "2026-12-05T14:00:00.000Z",
    saleGrossMills: 50_000,
    saleNetMills: 40_000,
    reversedAt: "2026-12-06T10:00:00.000Z",
    firstSeenAt: "2026-12-06T10:05:00.000Z",
    isHistorical: false,
    fanRef: "fan-demo-1",
    fanName: "DemoFanA",
    fanUsername: "demofana",
    customOrderCode: null,
    customOrderState: null,
    pending: true,
    mode: "pending",
    decidedAt: null,
    targets: [
      {
        target: "person",
        personId: 1,
        personCode: "alex-k",
        personName: "Алекс",
        personDeparted: false,
        reportDate: "2026-12-05",
        shiftId: 100,
        shiftComment: "Вечерняя смена",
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
          balanceMills: 200_000,
          capMills: null,
        },
      },
    ],
    ...overrides,
  };
}

function makeBrief(overrides: Partial<TeamLedgerPayoutPrepareResponse> = {}): TeamLedgerPayoutPrepareResponse {
  return {
    slug: "alex-k",
    name: "Алекс",
    generatedAt: "2026-12-06T12:00:00.000Z",
    amountMills: 100_000,
    nothing: null,
    toPayMills: 100_000,
    period: { from: "2026-12-01", to: "2026-12-05" },
    lines: [
      { kind: "week", model: "Mia", text: "01–05.12: 400 × 25% = 100.00", shownMills: 100_000, from: "2026-12-01", to: "2026-12-05" },
    ],
    flags: [],
    blockers: 0,
    saleQuestions: [],
    saleQuestionsCoverage: { state: "complete", reasons: [] },
    chargebackBlockers: [],
    chargebacks: { ledgerRev: 4, hubRev: 4 },
    suggestion: { transferMills: 100_000, aboveTableMills: 0, note: "сумма ровная" },
    message: "закинул зп, {перевод} usdt",
    placeholder: "{перевод}",
    ...overrides,
  };
}

describe("chargeback UI decision model", () => {
  it("groups multiple chargebacks of the same (page, fan, shift) into one card and keeps other fans separate", () => {
    const events: ReversalDeductionEvent[] = [
      ...Array.from({ length: 7 }, (_, i) => makeEvent({
        reversalId: 100 + i,
        transactionId: 5000 + i,
        saleOccurredAt: `2026-12-05T14:0${i}:00.000Z`,
      })),
      makeEvent({
        reversalId: 200,
        transactionId: 6000,
        fanRef: "fan-demo-2",
        fanName: "DemoFanB",
        saleNetMills: 80_000,
        targets: [{
          ...makeEvent({ reversalId: 200, transactionId: 6000 }).targets[0]!,
          countedBaseMills: 80_000,
          maxBaseMills: 80_000,
          quote: {
            bookedBaseMills: 80_000,
            rate: 0.25,
            tabModel: "Mia",
            wantMills: 20_000,
            dayPaid: true,
            paidByDocs: [305],
            departed: false,
            balanceMills: 200_000,
            capMills: null,
          },
        }],
      }),
    ];

    const groups = groupChargebackEvents(events);
    expect(groups).toHaveLength(2);

    const grouped = groups.find((g) => g.fanLabel === "DemoFanA")!;
    expect(grouped.events).toHaveLength(7);
    expect(grouped.totalMaxBaseMills).toBe(280_000);
    expect(grouped.totalWantMills).toBe(70_000);
    expect(grouped.anyDayPaid).toBe(false);
    expect(grouped.shiftComments).toEqual(["Вечерняя смена"]);

    const paidGroup = groups.find((g) => g.fanLabel === "DemoFanB")!;
    expect(paidGroup.events).toHaveLength(1);
    expect(paidGroup.anyDayPaid).toBe(true);
    expect(paidGroup.paidByDocs).toEqual([305]);

    const fullPayload = buildFullDeductDecision(grouped, "сразу все 7");
    expect(fullPayload.decisions).toHaveLength(7);
    expect(fullPayload.note).toBe("сразу все 7");
    expect(fullPayload.decisions[0]).toMatchObject({
      reversalId: 100,
      mode: "deduct",
      targets: [{ target: "person", personCode: "alex-k", reportDate: "2026-12-05", baseMills: 40_000, expectedCountedBaseMills: 40_000 }],
    });

    const agencyPayload = buildAgencyDecision(paidGroup);
    expect(agencyPayload).toEqual({ decisions: [{ reversalId: 200, mode: "agency" }] });
  });

  it("builds partial decisions accurately and converts all-zero events into mode=agency", () => {
    const ev1 = makeEvent({ reversalId: 301, transactionId: 7001 });
    const ev2 = makeEvent({ reversalId: 302, transactionId: 7002 });
    const [group] = groupChargebackEvents([ev1, ev2]);
    const k1 = reversalTargetKey(ev1.reversalId, ev1.targets[0]!);
    const k2 = reversalTargetKey(ev2.reversalId, ev2.targets[0]!);
    expect(halfBaseMills(40_000)).toBe(20_000);

    const payload = buildCustomDecision(group!, { [k1]: halfBaseMills(40_000), [k2]: 0 });
    expect(payload.decisions).toEqual([
      {
        reversalId: 301,
        mode: "deduct",
        targets: [{ target: "person", personCode: "alex-k", reportDate: "2026-12-05", baseMills: 20_000, expectedCountedBaseMills: 40_000 }],
      },
      { reversalId: 302, mode: "agency" },
    ]);

    expect(parseDollarInputToMills("20.50", 40_000)).toEqual({ mills: 20_500, error: null });
    expect(parseDollarInputToMills("45.00", 40_000).error).toContain("40.00");
    expect(parseDollarInputToMills("abc", 40_000).error).not.toBeNull();
  });

  it("says which chargeback the owner decided on: the one shown, or the one the amounts were typed for", () => {
    const events = (hash: string) => [301, 302].map((reversalId) => ({ ...makeEvent({ reversalId, transactionId: 7000 + reversalId }), contentHash: `${hash}-${reversalId}` }));
    const [opened] = groupChargebackEvents(events("opened"));
    const [now] = groupChargebackEvents(events("now"));
    const sent = ({ decisions }: { decisions: Array<{ expectedContentHash?: string | undefined }> }) => decisions.map((one) => one.expectedContentHash);
    const typed = { [reversalTargetKey(301, now!.targets[0]!.target)]: 20_000 };
    expect([buildFullDeductDecision(now!), buildAgencyDecision(now!), buildCustomDecision(now!, typed)].map(sent)).toEqual(Array(3).fill(["now-301", "now-302"]));
    expect(sent(buildCustomDecision(now!, typed, "", opened!))).toEqual(["opened-301", "opened-302"]);
    // One that came while the editor was open is on the card as it is now.
    expect(sent(buildCustomDecision(now!, typed, "", { ...opened!, events: opened!.events.slice(0, 1) }))).toEqual(["opened-301", "now-302"]);
  });

  it("marks a group whose person target has no ledger quote, so «Вычесть» is not offered as the default", () => {
    const quoted = makeEvent({ reversalId: 401, transactionId: 7101 });
    const [withQuote] = groupChargebackEvents([quoted]);
    expect(withQuote!.quoteMissing).toBe(false);

    const unquoted = makeEvent({ reversalId: 402, transactionId: 7102 });
    unquoted.targets = [{ ...unquoted.targets[0]!, quote: null }];
    const [withoutQuote] = groupChargebackEvents([unquoted]);
    expect(withoutQuote!.quoteMissing).toBe(true);
    expect(withoutQuote!.anyDayPaid).toBe(false);
    expect(withoutQuote!.totalWantMills).toBeNull();
  });

  it("gives a target's quote only for the base it was counted for", () => {
    const ev = makeEvent({ reversalId: 501, transactionId: 7201 });
    const [group] = groupChargebackEvents([ev]);
    const entry = group!.targets[0]!;
    const serverQuote = ev.targets[0]!.quote!;
    const halfQuote = { ...serverQuote, wantMills: 5_000 };
    const live = new Map([[liveQuoteKey(7201, "alex-k", "2026-12-05", 20_000), halfQuote]]);

    // The queue's quote was counted for the whole base: it stands for the whole base only.
    expect(effectiveTargetQuote(entry, new Map(), 40_000)).toBe(serverQuote);
    expect(effectiveTargetQuote(entry, new Map(), 20_000)).toBeNull();
    // A live quote answers exactly its own base, never another one.
    expect(effectiveTargetQuote(entry, live, 20_000)).toBe(halfQuote);
    expect(effectiveTargetQuote(entry, live, 30_000)).toBeNull();
  });

  it("puts a sub-cent base into the input without rounding it above the base", () => {
    expect(formatDollarInput(40_000)).toBe("40.00");
    expect(formatDollarInput(5_976)).toBe("5.976");
    expect(parseDollarInputToMills(formatDollarInput(5_976), 5_976)).toEqual({ mills: 5_976, error: null });
    expect(parseDollarInputToMills(formatDollarInput(halfBaseMills(5_976)), 5_976)).toEqual({ mills: halfBaseMills(5_976), error: null });
  });

  it("formats sale reversal badges cleanly for all three states", () => {
    expect(saleReversalBadge({ reversalId: 1, kind: "chargeback", status: "deducted", fanName: "DemoFanA", deductedBaseMills: 40_000 })).toEqual({
      text: "Чарджбэк · вычтен · DemoFanA",
      tone: "danger",
    });
    expect(saleReversalBadge({ reversalId: 2, kind: "refund", status: "pending", fanName: null, deductedBaseMills: 0 })).toEqual({
      text: "Возврат · ждёт решения",
      tone: "warning",
    });
    expect(saleReversalBadge({ reversalId: 3, kind: "chargeback", status: "agency", fanName: "DemoFanB", deductedBaseMills: 0 })).toEqual({
      text: "Чарджбэк · на агентстве · DemoFanB",
      tone: "neutral",
    });
  });
});

describe("PayoutBriefModel chargeback blockers and sync guard", () => {
  it("shows live chargeback blockers even at zero balance and deduplicates Ledger hub_chargeback flag", () => {
    const blockerEvent = makeEvent({ reversalId: 401, transactionId: 8001 });
    const model = buildPayoutBriefModel(makeBrief({
      amountMills: 0,
      nothing: "долга нет: платить нечего",
      flags: [
        { kind: "hub_chargeback", blocker: true, text: "нерешённый чарджбэк в Hub" },
        { kind: "to_pay", blocker: true, text: "расхождение с таблицей" },
      ],
      chargebackBlockers: [blockerEvent],
      chargebacks: { ledgerRev: 4, hubRev: 4 },
    }));

    expect(model.isZero).toBe(true);
    expect(model.showChargebacksBlock).toBe(true);
    expect(model.chargebackBlockers).toHaveLength(1);
    expect(model.blockers.map((f) => f.kind)).toEqual(["to_pay"]);
    expect(model.hasBlockers).toBe(true);
    expect(model.copyLocked).toBe(false);
  });

  it("locks message copy while ledgerRev < hubRev and unlocks once synchronized", () => {
    const syncing = buildPayoutBriefModel(makeBrief({
      flags: [{ kind: "hub_chargeback", blocker: true, text: "нерешённый чарджбэк в Hub" }],
      chargebackBlockers: [],
      chargebacks: { ledgerRev: 4, hubRev: 5 },
    }));
    expect(syncing.chargebackSyncPending).toBe(true);
    expect(syncing.copyLocked).toBe(true);
    expect(syncing.showChargebacksBlock).toBe(true);
    expect(syncing.blockers).toEqual([]);

    const synced = buildPayoutBriefModel(makeBrief({
      chargebackBlockers: [],
      chargebacks: { ledgerRev: 5, hubRev: 5 },
    }));
    expect(synced.chargebackSyncPending).toBe(false);
    expect(synced.copyLocked).toBe(false);
    expect(synced.showChargebacksBlock).toBe(false);
    expect(synced.message).toBe("закинул зп, 100 usdt");
  });
});
