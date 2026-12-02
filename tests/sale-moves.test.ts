import type { SaleClaimRow } from "@agency_hub_core/db";
import { describe, expect, it } from "vitest";

import { blockerTextOf } from "../apps/runtime/src/services/payout-sale-blockers.ts";
import { claimStands, ruleMarksOf, standsWithoutReport, type ClaimView } from "../apps/runtime/src/services/sale-claim-rules.ts";
import { currentSharesOf, moveCheck, moveWordsOf, percentsOfMills } from "../apps/runtime/src/services/sale-moves.ts";

// The sale game's line 1 (PR-H2), pure: the strict rule of a move (only the giver's own share falls, by exactly what one
// colleague gains), the shares a move reads, a dispute of the board that stands without a report, and the words of a
// dispute that says no «моё». Synthetic people 101–104 (person 1 holds the logins 101 and 111).

const personOf = (userId: number) => (userId === 111 ? "p1" : `p${userId - 100}`);

describe("the strict rule of a move", () => {
  it("lets the giver give all of their own share, or a part of it, to one colleague", () => {
    expect(moveCheck({ current: [{ userId: 101, percent: 100 }], target: [{ userId: 102, percent: 100 }], personOf, giver: "p1" }))
      .toEqual({ ok: true, delta: 100, recipient: "p2" });
    expect(moveCheck({ current: [{ userId: 101, percent: 100 }], target: [{ userId: 101, percent: 70 }, { userId: 102, percent: 30 }], personOf, giver: "p1" }))
      .toEqual({ ok: true, delta: 30, recipient: "p2" });
  });

  it("never lets anyone move a colleague's share: in a 60/40 the 60 stays, the colleague's 40 is not the giver's to give", () => {
    // Keeps their own 60 and hands the colleague's 40 to a third person.
    expect(moveCheck({
      current: [{ userId: 101, percent: 60 }, { userId: 102, percent: 40 }],
      target: [{ userId: 101, percent: 60 }, { userId: 103, percent: 40 }],
      personOf, giver: "p1",
    })).toEqual({ ok: false, reason: "not_giver" });
    // Gives 10 of their own and takes 10 of the colleague's along to the third person.
    expect(moveCheck({
      current: [{ userId: 101, percent: 60 }, { userId: 102, percent: 40 }],
      target: [{ userId: 101, percent: 50 }, { userId: 102, percent: 30 }, { userId: 103, percent: 20 }],
      personOf, giver: "p1",
    })).toEqual({ ok: false, reason: "not_own_share" });
    // A move that makes the giver's own share larger is no move.
    expect(moveCheck({
      current: [{ userId: 101, percent: 60 }, { userId: 102, percent: 40 }],
      target: [{ userId: 101, percent: 100 }],
      personOf, giver: "p1",
    })).toEqual({ ok: false, reason: "not_giver" });
  });

  it("refuses two recipients, and a recipient who gains more or less than the giver gives", () => {
    expect(moveCheck({
      current: [{ userId: 101, percent: 100 }],
      target: [{ userId: 101, percent: 40 }, { userId: 102, percent: 30 }, { userId: 103, percent: 30 }],
      personOf, giver: "p1",
    })).toEqual({ ok: false, reason: "not_own_share" });
    expect(moveCheck({
      current: [{ userId: 101, percent: 50 }, { userId: 102, percent: 50 }],
      target: [{ userId: 101, percent: 30 }, { userId: 102, percent: 50 }, { userId: 103, percent: 20 }],
      personOf, giver: "p1",
    })).toEqual({ ok: true, delta: 20, recipient: "p3" });
  });

  it("reads a person by every login: the giver's other login is still the giver, never a recipient", () => {
    expect(moveCheck({
      current: [{ userId: 111, percent: 100 }],
      target: [{ userId: 101, percent: 70 }, { userId: 102, percent: 30 }],
      personOf, giver: "p1",
    })).toEqual({ ok: true, delta: 30, recipient: "p2" });
  });
});

describe("the shares a move reads", () => {
  it("whole percents of the rule's mills, the remainder to the largest part", () => {
    expect(percentsOfMills(36_001, [{ userId: 101, mills: 18_001 }, { userId: 102, mills: 18_000 }])).toEqual([{ userId: 101, percent: 50 }, { userId: 102, percent: 50 }]);
    expect(percentsOfMills(10_000, [{ userId: 101, mills: 10_000 }])).toEqual([{ userId: 101, percent: 100 }]);
    const third = percentsOfMills(9_000, [{ userId: 101, mills: 3_000 }, { userId: 102, mills: 3_000 }, { userId: 103, mills: 3_000 }]);
    expect(third.reduce((sum, one) => sum + one.percent, 0)).toBe(100);
  });

  it("a decision's split, else the rule's home of a shift; nothing of the pot, nobody's, or a PPV that still waits", () => {
    const home = (kind: string) => ({ netMills: 20_000, home: { home: kind, reason: "holder", pot: null, shares: [{ userId: 101, workRef: null, shiftId: 1, mills: 20_000 }] } });
    expect(currentSharesOf(home("shift"), undefined)).toEqual([{ userId: 101, percent: 100 }]);
    expect(currentSharesOf(home("pot"), undefined)).toBeNull();
    expect(currentSharesOf(home("waiting"), undefined)).toBeNull();
    expect(currentSharesOf(home("nobody"), undefined)).toBeNull();
    expect(currentSharesOf(home("shift"), { kind: "split", shares: [{ userId: 101, percent: 70 }, { userId: 102, percent: 30 }] }))
      .toEqual([{ userId: 101, percent: 70 }, { userId: 102, percent: 30 }]);
    expect(currentSharesOf(home("shift"), { kind: "pot", shares: [] })).toBeNull();
  });

  it("never reads a sale its holders cover only in part: $10 of a $40 sale is no 100% to give", () => {
    const part = { netMills: 40_000, home: { home: "shift", reason: "holder", pot: null, shares: [{ userId: 101, workRef: null, shiftId: 1, mills: 10_000 }] } };
    expect(currentSharesOf(part, undefined)).toBeNull();
    const whole = { netMills: 40_000, home: { home: "shift", reason: "holder", pot: null, shares: [{ userId: 101, workRef: null, shiftId: 1, mills: 30_000 }, { userId: 102, workRef: null, shiftId: 2, mills: 10_000 }] } };
    expect(currentSharesOf(whole, undefined)).toEqual([{ userId: 101, percent: 75 }, { userId: 102, percent: 25 }]);
  });

  it("keeps who got how many percent with the move", () => {
    expect(moveWordsOf({ ledgerRef: { move: { fromUserId: 101, toUserId: 102, percent: 30 } } })).toEqual({ fromUserId: 101, toUserId: 102, percent: 30 });
    expect(moveWordsOf({ ledgerRef: { pageLabel: "mia-2" } })).toBeNull();
    expect(moveWordsOf({ ledgerRef: null })).toBeNull();
  });
});

describe("a dispute of the board stands without a report", () => {
  const move: ClaimView = {
    kind: "claim", transactionId: 7, claimantUserId: 101, claimantHandinId: null, sideUserId: 102, statement: null, shareWithUserId: null,
    state: "owner", answer: null, origin: "move", escalatedWhy: "disagree",
  };

  it("is never withdrawn for want of a report line (the pass would take every dispute and appeal back otherwise)", () => {
    expect(standsWithoutReport(move)).toBe(true);
    expect(claimStands(move, [])).toBe(true);
    expect(claimStands({ ...move, origin: "version", escalatedWhy: "appeal" }, [])).toBe(true);
    expect(claimStands({ ...move, state: "decided" }, [])).toBe(false);
    expect(claimStands({ ...move, state: "withdrawn" }, [])).toBe(false);
  });

  it("holds nothing back: the claimant's own words stay as confirmed as they were (nothing moves until the verdict)", () => {
    const reports = [{ handinId: 1, shiftId: 10, userId: 101, version: 1, submittedAt: 0, lines: [{
      transactionId: 7, offPlatformId: null, group: "mine" as const, pageLabel: "mia-2", kind: "tip", occurredAt: null, netMills: 10_000,
      rule: { home: "shift", reason: "holder", shareMills: 10_000, toUserId: null, senderUserId: null }, alreadyIn: null,
      statement: "share" as const, shareWithUserId: 102, note: null, amountMills: 5_000, added: false, disputed: false,
    }] }];
    expect(ruleMarksOf({ reports, claims: [move] }).get(7)).toEqual([{ userId: 101, mark: "share", shareWith: 102, ownAmountMills: null, confirmed: true }]);
    // A question from the draft still waits as before: the asker's word is no confirmed mark.
    const asked: ClaimView = { ...move, origin: "draft", claimantHandinId: 1, statement: "mine" };
    expect(ruleMarksOf({ reports, claims: [asked] }).get(7)?.find((one) => one.userId === 101)?.confirmed).toBe(false);
  });

  it("says no «моё» when nobody said it: a dispute, with whom", () => {
    const row = {
      kind: "claim", statement: null, claimantUserId: 101, sideUserId: 102, shareWithUserId: null, claimantNote: null, answer: null, answerNote: null, question: null,
    } as unknown as SaleClaimRow;
    const names = new Map([[101, "Аня"], [102, "Боря"]]);
    expect(blockerTextOf(row, names)).toBe("Аня оспаривает продажу с Борей");
    expect(blockerTextOf({ ...row, statement: "mine" }, names)).toBe("Аня заявляет «моё»");
    expect(blockerTextOf({ ...row, statement: "mine", answer: "disagree", answerNote: "мой фан" }, names)).toBe("Аня заявляет «моё». «Не согласен»: мой фан");
    expect(blockerTextOf({ ...row, statement: "mine", answer: "disagree" }, names)).not.toContain("—");
  });
});
