import { describe, expect, it } from "vitest";
import type { ShiftReviewChat, ShiftReviewMessage, TeamShiftReviewResponse } from "@agency_hub_core/contracts";
import { reviewWaits, summariesOf } from "@agency_hub_core/ui/shiftReview";

import type { ReviewShift } from "../apps/workboard/src/screens/review/contract.ts";
import { rowOf } from "../apps/workboard/src/screens/review/look.ts";
import { pulseSalesOf } from "../apps/workboard/src/screens/review/sales.ts";

// «Разбор смены» → «Платные»: a chat's paid messages are the chatter's own PPVs (`shiftReviewMinePpv`), as the shift's
// totals count them. A mailing bought is no one's; a PPV bought whose price Hub does not know yet says no sum at all,
// never $0.00 or a short one.

const at = (time: string) => `2026-11-06T${time}:00.000Z`;

const MINE = { composedWith: "hand", edited: false, origin: "own", aiShare: 0, aiFeature: null, aiText: null, draft: null, replySeconds: null, repeats: 0, marks: [] } as const;

function fan(time: string): ShiftReviewMessage {
  return { ref: `${time}-fan`, at: at(time), side: "fan", text: "hey there", priceMills: null, bought: null, tipMills: null, media: 0, inShift: true, by: null, byName: null, mass: false, mine: null };
}

function ppv(time: string, extra: Partial<ShiftReviewMessage>): ShiftReviewMessage {
  return {
    ref: `${time}-ppv`, at: at(time), side: "page", text: "just for you", priceMills: null, bought: false, tipMills: null, media: 1, inShift: true,
    by: "me", byName: null, mass: false, mine: { ...MINE, marks: [] }, ...extra,
  };
}

function chat(messages: ShiftReviewMessage[]): ShiftReviewChat {
  return {
    key: "page-1:c", pageLabel: "page-1", platform: "fansly", conversationRef: "c", fanRef: "c", fanUsername: "c", fanDisplayName: null,
    fanLifetimeNetMills: null, shiftNetMills: 0, earlierHidden: 0, messages,
  };
}

function dataOf(messages: ShiftReviewMessage[]): TeamShiftReviewResponse {
  return {
    shift: {
      userId: 1, username: "chatter", kind: "shift", startedAt: at("09:00"), endedAt: at("11:00"), ongoing: false, workedMinutes: 120,
      pauses: [], lastInputAt: at("10:59"), lastBeatAt: at("10:59"), pages: [{ pageLabel: "page-1", platform: "fansly", messages: 3, worked: true }], salesNetMills: 0,
    },
    previousAt: null, nextAt: null, activity: [], chats: [chat(messages)], waits: [], sales: [], beforeSales: [], laterSales: [],
    unarchived: 0, deleted: 0, serverNow: at("12:00"),
  };
}

const shift = {
  userId: 1, username: "chatter", kind: "shift", startedAt: at("09:00"), endedAt: at("11:00"), start: Date.parse(at("09:00")), end: Date.parse(at("11:00")),
  ongoing: false, workedMinutes: 120, lastInputAt: at("10:59"), lastBeatAt: at("10:59"), pauses: [], pauseMinutes: 0, pausePolicy: null, pages: [],
  salesNetMills: 0, previousAt: null, nextAt: null, unarchived: 0, deleted: 0, serverNow: at("12:00"),
} satisfies ReviewShift;

function paidOf(messages: ShiftReviewMessage[]) {
  const data = dataOf(messages);
  const waits = reviewWaits(data);
  const row = rowOf(summariesOf(data, waits)[0]!, shift, waits);
  const reason = row.reasons.find((one) => one.kind === "offer" || one.kind === "paid");
  return { inPaid: row.in.paid, text: reason?.text ?? null, focus: reason?.focus ?? null, sales: pulseSalesOf(data.chats) };
}

// The reason's text keeps its spaces unbreakable (`unbreakable`): compared with plain spaces.
const plain = (text: string | null) => text?.replace(/\u00a0/g, " ") ?? null;

describe("shift review: a chat's paid messages", () => {
  it("leaves a bought mailing out: no reason, no «Платные», no purchase on the pulse", () => {
    const paid = paidOf([fan("09:10"), ppv("09:20", { mass: true, priceMills: 15_000, bought: true })]);
    expect(paid).toEqual({ inPaid: false, text: null, focus: null, sales: [] });
  });

  it("sums and opens only the chatter's own PPV beside a bought mailing", () => {
    const paid = paidOf([
      fan("09:10"),
      ppv("09:20", { mass: true, priceMills: 15_000, bought: true }),
      ppv("09:40", { priceMills: 25_000, bought: true }),
    ]);
    expect(paid.inPaid).toBe(true);
    expect(plain(paid.text)).toBe("платное $25.00 куплено");
    expect(paid.focus).toBe("09:40-ppv");
    expect(paid.sales).toEqual([{ at: Date.parse(at("09:40")), chat: "page-1:c", mills: 25_000, kind: "bought" }]);
  });

  it("says a PPV of unknown price bought without a sum", () => {
    const paid = paidOf([fan("09:10"), ppv("09:20", { pricedHint: true, priceMills: null, bought: true })]);
    expect(paid.inPaid).toBe(true);
    expect(plain(paid.text)).toBe("платное куплено");
    expect(paid.focus).toBe("09:20-ppv");
    // No price, no point on the pulse's money.
    expect(paid.sales).toEqual([]);
  });

  it("says no sum of several when one bought has no price yet, putting tips first", () => {
    const tip = { ...fan("09:15"), tipMills: 5_000 };
    const paid = paidOf([
      fan("09:10"),
      tip,
      ppv("09:20", { pricedHint: true, priceMills: null, bought: true }),
      ppv("09:40", { priceMills: 25_000, bought: true }),
      ppv("10:00", { priceMills: 10_000, bought: false }),
    ]);
    expect(plain(paid.text)).toBe("чаевые $5.00, платные: куплено 2 из 3");
  });

  it("opens a PPV of unknown price nobody bought", () => {
    const paid = paidOf([fan("09:10"), ppv("09:20", { pricedHint: true, priceMills: null, bought: false })]);
    expect(paid.inPaid).toBe(true);
    expect(plain(paid.text)).toBe("платное не куплено");
    expect(paid.focus).toBe("09:20-ppv");
  });
});
