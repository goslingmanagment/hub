import type { WbDayMark } from "@agency_hub_core/db";
import { describe, expect, it } from "vitest";

import type { OngoingWork } from "../apps/runtime/src/services/agent-team-sales.ts";
import { homesChangeAt } from "../apps/runtime/src/services/sale-homes.ts";
import type { SaleHome } from "../apps/runtime/src/services/sale-rule.ts";
import { turnOf } from "../apps/runtime/src/workboard/day-loop.ts";

// Workboard's days of sales without a database: whose turn it is, and when a day changes by time alone.

const msk = (at: string) => Date.parse(`${at.replace(" ", "T")}:00+03:00`);

describe("whose turn it is", () => {
  const now = new Date(msk("2026-12-22 18:00"));
  let marks = 0n;
  const mark = (day: string, minutesAgo: number): WbDayMark => ({ id: (marks += 1n), day, at: new Date(now.getTime() - minutesAgo * 60_000), alarm: false });
  /** The order the days are taken in, each done with whatever asked for it. */
  const order = (asked: WbDayMark[], notBefore = new Map<string, number>()) => {
    const days: string[] = [];
    for (let rest = asked, fresh = true; days.length < 20; fresh = !fresh) {
      const day = turnOf(rest, now, notBefore, fresh);
      if (day === null) break;
      days.push(day);
      rest = rest.filter((one) => one.day !== day);
    }
    return days;
  };

  it("lets today wait for one old day at most, and an old one move on whatever today does", () => {
    const old = ["2026-12-01", "2026-12-02", "2026-12-03"].map((day) => mark(day, 10));
    expect(order([...old, mark("2026-12-22", 0)])).toEqual(["2026-12-22", "2026-12-03", "2026-12-02", "2026-12-01"]);
    // Today asked for again and again: every second one is of the old, the one asked first first.
    const busy = [mark("2026-12-05", 30), mark("2026-12-20", 20), mark("2026-12-22", 0)];
    expect([true, false, true].map((fresh) => turnOf(busy, now, new Map(), fresh))).toEqual(["2026-12-22", "2026-12-05", "2026-12-22"]);
  });

  it("takes no day before its moment, nor one that has just failed", () => {
    expect(order([mark("2026-12-22", -1), mark("2026-12-20", 0)])).toEqual(["2026-12-20"]);
    expect(order([mark("2026-12-22", 5), mark("2026-12-20", 0)], new Map([["2026-12-22", now.getTime() + 1]]))).toEqual(["2026-12-20"]);
  });
});

describe("when a day changes by time alone", () => {
  const now = msk("2026-12-22 18:00");
  const home = (over: Partial<SaleHome> = {}): SaleHome => ({ kind: "shift", reason: "holder", shares: [], pot: null, waitsUntil: null, slotJunction: false, ...over });
  const work = (startedAt: string, lastInputAt: string, ref = "work"): OngoingWork => ({ ref, startedAt: msk(startedAt), lastInputAt: msk(lastInputAt) });
  const at = (day: string, homes: SaleHome[], ongoing: OngoingWork[], moment = now) => {
    const change = homesChangeAt({ homes, ongoing, dayEnd: msk(`${day} 00:00`) + 86_400_000, now: moment });
    return change === null ? null : new Date(change + 3 * 3_600_000).toISOString().slice(0, 16).replace("T", " ");
  };

  it("is never for a day whose sales and shifts are over", () => {
    expect(at("2026-12-22", [home()], [])).toBeNull();
    // Somebody works now, and not on the sales of that day.
    expect(at("2026-12-20", [home()], [work("2026-12-22 15:00", "2026-12-22 17:50")])).toBeNull();
    expect(at("2026-12-20", [home({ kind: "waiting", waitsUntil: msk("2026-12-22 17:00") })], [])).toBeNull();
  });

  it("is when a PPV's wait runs out, or a work going on ends an hour after its last action", () => {
    const waiting = home({ kind: "waiting", waitsUntil: msk("2026-12-22 18:30") });
    expect(at("2026-12-22", [waiting], [])).toBe("2026-12-22 18:30");
    expect(at("2026-12-22", [waiting], [work("2026-12-22 15:00", "2026-12-22 17:10")])).toBe("2026-12-22 18:10");
    // A PPV of the 20th given to a shift of today.
    const share = { userId: 1, percent: 100, mills: 1, workRef: "work" } as SaleHome["shares"][number];
    expect(at("2026-12-20", [home({ shares: [share] })], [work("2026-12-22 15:00", "2026-12-22 17:50")])).toBe("2026-12-22 18:50");
    // A break in the person's own slot lasts past the hour: looked at again.
    expect(at("2026-12-22", [], [work("2026-12-22 15:00", "2026-12-22 16:30")])).toBe("2026-12-22 18:10");
  });

  it("is when most of a night's work comes to lie after midnight", () => {
    // Begun at 22:00: of the 22nd until 02:00, then of the 23rd.
    expect(at("2026-12-22", [], [work("2026-12-22 22:00", "2026-12-23 01:55")], msk("2026-12-23 01:56"))).toBe("2026-12-23 02:00");
  });
});
