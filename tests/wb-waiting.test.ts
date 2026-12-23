import { describe, expect, it } from "vitest";

import { matterWaitsFor, swapShown, swapShownDue, type MatterWaiter } from "@agency_hub_core/shared";

import { matterKindState } from "../apps/runtime/src/services/matter-kinds.ts";
import { matterCheckDue, type MatterCheckMoments } from "../apps/runtime/src/workboard/kinds/matterCheck.ts";

// The pure half of the rows of «Ждут вас»: whose a matter is, and when a row that hangs on the time changes by itself.

const MINUTE = 60_000;
const DAY = 86_400_000;
const START = Date.parse("2026-12-01T18:40:07.500Z");

/** Every minute of a span, and both sides of each moment it names: the answer computed last holds until its `dueAt`. */
function holds(span: number, answer: (now: Date) => unknown, due: (now: Date) => Date | null): { late: number[]; changes: number } {
  const late: number[] = [];
  let changes = 0;
  let known = answer(new Date(START));
  let next = due(new Date(START))?.getTime() ?? Infinity;
  const at = (moment: number) => {
    const now = new Date(moment);
    if (moment >= next) {
      const fresh = answer(now);
      if (JSON.stringify(fresh) !== JSON.stringify(known)) changes += 1;
      known = fresh;
      next = due(now)?.getTime() ?? Infinity;
      expect(next).toBeGreaterThan(moment);
    } else if (JSON.stringify(answer(now)) !== JSON.stringify(known)) late.push(moment - START);
  };
  for (let minute = 1; minute <= span / MINUTE; minute += 1) {
    const moment = START + minute * MINUTE;
    while (next < moment) {
      at(next - 1);
      at(next);
    }
    at(moment);
  }
  return { late, changes };
}

describe("whether a kind of matters is known", () => {
  const check = (over: Partial<MatterCheckMoments> = {}): MatterCheckMoments => ({
    attemptedAt: new Date(START), answeredAt: new Date(START), failed: false, applicable: true, ...over,
  });

  // Asked every minute, every five, once an hour, and by nobody.
  it.each(["send.held", "ledger.report_post", "people.off_team", "an.agents"])("%s: grows old at the minute its row names, all day long", (kind) => {
    const known = check();
    const { late, changes } = holds(DAY, (now) => matterKindState(kind, known, now), (now) => matterCheckDue(kind, known, now));
    expect(late).toEqual([]);
    expect(changes).toBe(kind === "an.agents" ? 0 : 1);
  });

  it("does not change by itself after a failure, or while nothing was ever answered", () => {
    for (const known of [
      check({ failed: true, answeredAt: new Date(START - 30 * MINUTE) }),
      check({ failed: true, answeredAt: null }),
      undefined,
    ]) {
      expect(holds(DAY, (now) => matterKindState("send.held", known, now), (now) => matterCheckDue("send.held", known, now))).toEqual({ late: [], changes: 0 });
    }
  });

  it("looks at a silent source every minute: its next answer moves only the moments, and leaves no mark", () => {
    const silent = check({ attemptedAt: new Date(START - DAY), answeredAt: new Date(START - DAY) });
    expect(matterCheckDue("send.held", silent, new Date(START)).getTime()).toBe(START + MINUTE);
  });
});

describe("the days of a swap in «График»", () => {
  it.each(["2026-12-01", "2026-12-02", "2026-12-15", "2026-12-16", "2026-12-18"])("%s: comes and goes at the Moscow midnights its row names", (date) => {
    const { late, changes } = holds(20 * DAY, (now) => swapShown(date, now), (now) => swapShownDue(date, now));
    expect(late).toEqual([]);
    expect(changes).toBe(swapShown(date, new Date(START)) ? 1 : 2);
  });

  it("is over for good once its day has passed", () => {
    expect(swapShown("2026-11-30", new Date(START))).toBe(false);
    expect(swapShownDue("2026-11-30", new Date(START))).toBeNull();
  });
});

describe("whom a matter waits for", () => {
  const owner = { userId: 1, owner: true, ledPages: new Set<number>() };
  const lead = { userId: 2, owner: false, ledPages: new Set([10]) };
  const chatter = { userId: 3, owner: false, ledPages: new Set<number>() };
  const role = (name: "owner" | "team_lead" | "chatter"): MatterWaiter => ({ kind: "role", role: name });

  it.each<[string, Parameters<typeof matterWaitsFor>[0], boolean[]]>([
    //                                                                                                       owner  lead   chatter
    ["the owner's role", { owner: role("owner"), pageIds: [10], unled: false }, [true, false, false]],
    ["a login, whoever it is", { owner: { kind: "user", userId: 3 }, pageIds: [10], unled: false }, [false, false, true]],
    ["the lead of one of its pages", { owner: role("team_lead"), pageIds: [10, 20], unled: false }, [false, true, false]],
    ["another team's lead", { owner: role("team_lead"), pageIds: [20], unled: false }, [false, false, false]],
    ["a team nobody leads: the owner's", { owner: role("team_lead"), pageIds: [20], unled: true }, [true, false, false]],
    ["the chatters' role is held by nobody", { owner: role("chatter"), pageIds: [10], unled: false }, [false, false, false]],
  ])("%s", (_name, matter, waits) => {
    expect([owner, lead, chatter].map((reader) => matterWaitsFor(matter, reader))).toEqual(waits);
  });
});
