import { describe, expect, it } from "vitest";

import type { SaleDisputeResponse } from "@agency_hub_core/contracts";
import { disputeSettled, splitOf } from "../apps/workboard/src/screens/waiting/dispute-rules.ts";

// The owner's dispute window (Workboard «Ждут вас»): a dispute over a chatters' move or Gengar's verdict keeps its
// decision's presses (the decision standing is what is disputed), and the owner's own split refuses what Hub would.
// Synthetic people 11 (Мира) and 12 (Тая), made-up amounts.

const MIRA = 11;
const TAYA = 12;
type Claim = SaleDisputeResponse["claims"][number];

function window(over: Partial<SaleDisputeResponse> = {}): SaleDisputeResponse {
  return {
    sale: { transactionId: 5, pageLabel: "mia-2", platform: "fansly", kind: "tip", occurredAt: "2026-12-01T18:40:00.000Z", netMills: 40_000, fan: { fanRef: null, name: "Viggo", username: "viggo" } },
    home: null, claims: [], cards: [], facts: null, reports: [], serverNow: "2026-12-02T10:00:00.000Z", decision: null,
    parties: [
      { userId: MIRA, name: "Мира", role: "first", says: [], countedMills: 40_000, claimedMills: null, shiftId: 1 },
      { userId: TAYA, name: "Тая", role: "second", says: [], countedMills: 0, claimedMills: null, shiftId: 2 },
    ],
    outcomes: [
      { outcome: "give", key: "give:11", label: "Мира: целиком", gives: [], shares: [{ userId: MIRA, percent: 100 }] },
      { outcome: "give", key: "give:12", label: "Тая: целиком", gives: [], shares: [{ userId: TAYA, percent: 100 }] },
      { outcome: "split", key: "split", label: "Пополам: Мира и Тая", gives: [], shares: [{ userId: MIRA, percent: 50 }, { userId: TAYA, percent: 50 }] },
    ],
    ...over,
  };
}
const claim = (state: Claim["state"]) => ({ state } as Claim);
const decision = { outcome: "said", note: "делим 60/40", decidedAt: "2026-12-01T20:00:00.000Z", by: null };

describe("the owner's window: settled or not", () => {
  it("keeps the decision's presses while a dispute waits over a move or a verdict that stands", () => {
    expect(disputeSettled(window({ decision, claims: [claim("owner")] }))).toBe(false);
    expect(disputeSettled(window({ decision, claims: [claim("asked")] }))).toBe(false);
  });

  it("is settled once a decision stands and nothing of it waits; open with no decision (a sale given to the pot, no claim)", () => {
    expect(disputeSettled(window({ decision, claims: [claim("decided")] }))).toBe(true);
    expect(disputeSettled(window({ decision: null, claims: [] }))).toBe(false);
  });
});

describe("the owner's own split", () => {
  it("binds the typed percent to its person: Тая's 30 is Мира's 70", () => {
    expect(splitOf(window(), { editedUserId: MIRA, raw: "70" })).toEqual({ first: 70, error: null });
    expect(splitOf(window(), { editedUserId: TAYA, raw: "30" })).toEqual({ first: 70, error: null });
  });

  it("says why a number is no split: not whole, the ready answers 100 and 0 by their own label, a share of $0", () => {
    expect(splitOf(window(), { editedUserId: MIRA, raw: "6,5" })).toEqual({ first: null, error: "Введите целое число от 1 до 99" });
    expect(splitOf(window(), { editedUserId: MIRA, raw: "100" })).toEqual({ first: null, error: "100% это готовый ответ выше: «Мира: целиком»" });
    expect(splitOf(window(), { editedUserId: MIRA, raw: "0" })).toEqual({ first: null, error: "0% это готовый ответ выше: «Тая: целиком»" });
    expect(splitOf(window({ sale: { ...window().sale!, netMills: 50 } }), { editedUserId: MIRA, raw: "99" }).error).toBe("Сумма слишком мала: такая доля выйдет в $0.00");
    expect(splitOf(window(), { editedUserId: MIRA, raw: "" })).toEqual({ first: null, error: null });
  });
});
