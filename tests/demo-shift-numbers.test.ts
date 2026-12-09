import { describe, expect, it } from "vitest";
import { shiftReviewCounts } from "@agency_hub_core/contracts";
import { reviewWaits } from "@agency_hub_core/ui/shiftReview";

import type { DemoRequest } from "../packages/demo/core.ts";
import { teamHandlers } from "../packages/demo/fixtures/team.ts";
import { reviewOf, shiftReviewNumbers } from "../packages/demo/fixtures/team-review.ts";
import { MIN, teamWorld } from "../packages/demo/fixtures/team-world.ts";

// The demo's shift numbers (packages/demo/fixtures/team.ts): one shift says one set of numbers on its card and in a
// period of that shift alone, and its numbers follow its review across the late purchase of its PPV.

const NOW = new Date("2026-12-09T12:00:00.000Z");

function request(query: Record<string, string>): DemoRequest {
  return { params: {}, query, body: null, now: NOW, role: "owner" };
}

type Answer = Exclude<ReturnType<NonNullable<typeof teamHandlers.teamChatterNumbers>>, { statusCode: number }> & {
  chatters: Array<{ userId: number; week: Record<string, unknown>; shifts: Array<{ startedAt: string; endedAt: string; numbers: Record<string, unknown> }> }>;
};

const read = (query: Record<string, string>) => teamHandlers.teamChatterNumbers!(request(query)) as unknown as Answer;

describe("demo shift numbers", () => {
  it("says the same numbers on a shift's card and in a period of that shift alone", () => {
    const week = read({ from: new Date(NOW.getTime() - 7 * 24 * 60 * MIN).toISOString(), to: NOW.toISOString() });
    const shifts = week.chatters.flatMap((chatter) => chatter.shifts.map((shift) => ({ userId: chatter.userId, shift })));
    expect(shifts.length).toBeGreaterThan(0);
    for (const { userId, shift } of shifts) {
      // The window holds the middle of its work alone (as Hub's reads place a shift).
      const middle = Math.floor((Date.parse(shift.startedAt) + Date.parse(shift.endedAt) - 1) / 2);
      const alone = read({ from: new Date(middle).toISOString(), to: new Date(middle + 1).toISOString(), userId: String(userId) });
      expect(alone.chatters).toHaveLength(1);
      const period = alone.chatters[0]!.week;
      for (const [key, value] of Object.entries(shift.numbers)) {
        // A period's reply median and fans left waiting are the average of its shifts': whole numbers of one.
        const expected = key === "replyMedianSeconds" && typeof value === "number" ? Math.round(value)
          : key === "waitingAtEnd" ? Math.round(Number(value ?? 0)) : value;
        expect([shift.startedAt, key, period[key]]).toEqual([shift.startedAt, key, expected]);
      }
    }
  });

  it("counts a closed shift again once its late purchase comes, as its review shows it", () => {
    const boughtOf = (shift: Parameters<typeof reviewOf>[0], now: number) => {
      const review = reviewOf(shift, now);
      return shiftReviewCounts(review, reviewWaits(review)).ppvBought;
    };
    const closed = teamWorld(NOW).shifts.filter((shift) => !shift.ongoing);
    const shift = closed.find((one) => boughtOf(one, one.endedAt + 10 * 60 * MIN) > boughtOf(one, one.endedAt + 8 * 60 * MIN));
    expect(shift).toBeDefined();
    const before = shift!.endedAt + 8 * 60 * MIN;
    const after = shift!.endedAt + 10 * 60 * MIN;
    expect(shiftReviewNumbers(shift!, before).ppvBought).toBe(boughtOf(shift!, before));
    // Read again past the purchase: not the numbers kept from before it.
    expect(shiftReviewNumbers(shift!, after).ppvBought).toBe(boughtOf(shift!, after));
    expect(shiftReviewNumbers(shift!, after).ppvBought).toBe(shiftReviewNumbers(shift!, before).ppvBought + 1);
  });

  it("keeps card and review aligned when simulated day and dispute state move in the same process", () => {
    const firstNow = new Date("2026-12-09T12:00:00.000Z");
    const laterNow = new Date("2026-12-12T12:00:00.000Z");
    const check = (now: Date) => {
      const world = teamWorld(now);
      const closed = world.shifts.filter((shift) => !shift.ongoing);
      for (const shift of closed) {
        const card = shiftReviewNumbers(shift, now.getTime());
        const review = reviewOf(shift, now.getTime());
        const counts = shiftReviewCounts(review, reviewWaits(review));
        expect([now.toISOString(), shift.user.username, shift.startedAt, card.ppvSent, card.ppvBought]).toEqual([
          now.toISOString(), shift.user.username, shift.startedAt, counts.ppvSent, counts.ppvBought,
        ]);
      }
    };
    check(firstNow);
    check(laterNow);
  });
});
