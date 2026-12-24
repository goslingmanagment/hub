import { describe, expect, it } from "vitest";

import type { PotRow } from "@agency_hub_core/db";
import {
  accountPotsAnswer, moscowDayOfMs, potDetailBuilder, potsListBuilder, wbBuild, wbCanonicalJson, WbRowSet, type WbPotDoc, type WbPotShare, type WbViewer,
  type WireRow,
} from "@agency_hub_core/shared";

import type { WorkingDays } from "../apps/runtime/src/services/page-workers.ts";
import { postableDays, potHashOf, potParticipantsOn, potPeopleOf, type PendingPotSale } from "../apps/runtime/src/services/pots-books.ts";
import { potDueAt } from "../apps/runtime/src/workboard/kinds/pot.ts";

// Who has what in a pot, split and summed; and the one moment a pot's row changes by itself, the Moscow midnight.

const MINUTE = 60_000;
const at = (text: string) => new Date(`${text}+03:00`);

const pot = (id: number, change: Partial<PotRow> = {}): PotRow => ({
  id, code: `pot-${id}`, name: `Pot ${id}`, modelId: 1, modelSlug: "mia", modelName: "Mia", pageIds: [5], intakeReasons: ["post_tip"], opensOn: "2026-12-01", closesOn: null,
  participantsMode: "page_workers", participants: [], formula: { kind: "equal", params: {} }, autoPost: true, state: "open", createdByUserId: null,
  createdAt: at("2026-12-01T10:00:00"), updatedAt: at("2026-12-01T10:00:00"), ...change,
});
const worker = (personId: number, code: string, fromDay: string, toDay: string | null) => ({
  personId, code, displayName: code, kind: "human", role: "chatter", state: "working", leftOn: null, fromDay, toDay,
}) as WorkingDays["people"][number];
/** Anna all along; Bob until the 10th; Vera from the 11th, and on the 9th in another's place. */
const workers: WorkingDays = {
  people: [worker(1, "anna", "2026-11-01", null), worker(2, "bob", "2026-11-01", "2026-12-10"), worker(3, "vera", "2026-11-01", null)],
  pages: [
    { personId: 1, pageId: 5, fromDay: "2026-11-01", toDay: null }, { personId: 2, pageId: 5, fromDay: "2026-11-01", toDay: "2026-12-10" },
    { personId: 3, pageId: 5, fromDay: "2026-12-11", toDay: null },
  ],
  standing: [],
  dayLines: [{ personId: 3, pageId: 5, startMinute: 600, endMinute: 1_080, weekdays: null, validFrom: "2026-12-09", validTo: "2026-12-09", day: "cover" }],
};
const waiting = (of: PotRow, day: string, remainingMills: number): PendingPotSale => ({ pot: of, transactionId: remainingMills, day, remainingMills });

describe("a pot's row", () => {
  it("changes by itself at the Moscow midnight and at no other minute", () => {
    const pots = [pot(1), pot(2, { closesOn: "2026-12-10" }), pot(3, { opensOn: "2026-12-11" })];
    const say = (now: Date) => {
      const today = moscowDayOfMs(now.getTime());
      return wbCanonicalJson([
        [...potPeopleOf({ potsFrom: "2026-12-01", pots }, [waiting(pots[0]!, "2026-12-09", 100)], workers, today)].map(([id, people]) => [id, Object.fromEntries(people)]),
        postableDays([{ day: "2026-12-09", remainingBaseMills: 100, chargebackHeld: false }], today).map((day) => [day, potParticipantsOn(pots[0]!, workers, day)]),
      ]);
    };
    const start = at("2026-12-10T07:03:30");
    const dueAt = potDueAt(start);
    expect(dueAt).toEqual(at("2026-12-11T00:00:00"));
    for (let ms = start.getTime(); ms < dueAt.getTime(); ms += MINUTE) expect(say(new Date(ms)), new Date(ms).toISOString()).toBe(say(start));
    expect(say(new Date(dueAt.getTime() - 1))).toBe(say(start));
    expect(say(dueAt)).not.toBe(say(start));
    expect(potDueAt(dueAt)).toEqual(at("2026-12-12T00:00:00"));
  });

  it("promises a sale to its own day's people, and calls in it whoever is there today", () => {
    const one = pot(1);
    const people = potPeopleOf({ potsFrom: "2026-12-01", pots: [one, pot(2, { state: "closed" })] }, [waiting(one, "2026-12-09", 100), waiting(one, "2026-12-10", 1)], workers, "2026-12-12");
    // The 9th: three of them, the odd thousandth to the first by code; the 10th: one thousandth between two.
    expect(Object.fromEntries(people.get(1)!)).toEqual({
      anna: { today: true, pendingMills: 35 }, bob: { today: false, pendingMills: 33 }, vera: { today: true, pendingMills: 33 },
    });
    expect(people.get(2)!.size).toBe(0);
    expect(Object.fromEntries(potPeopleOf({ potsFrom: "2026-12-13", pots: [one] }, [], workers, "2026-12-12").get(1)!)).toEqual({});
  });

  it("names the days something may be given out for, a couple of months at most", () => {
    const sale = (day: string, remainingBaseMills: number, chargebackHeld = false) => ({ day, remainingBaseMills, chargebackHeld });
    expect(postableDays([], "2026-12-12")).toEqual(["2026-12-12"]);
    expect(postableDays([sale("2026-12-05", 0), sale("2026-12-08", 7, true), sale("2026-12-10", 7)], "2026-12-12")).toEqual(["2026-12-10", "2026-12-11", "2026-12-12"]);
    const long = postableDays([sale("2026-03-01", 7)], "2026-12-12");
    expect([long.length, long[0], long.at(-1)]).toEqual([62, "2026-10-12", "2026-12-12"]);
  });

  it("signs what a distribution of the day gives and between whom, and no sale that has nothing to give", () => {
    const sale = (transactionId: number, remainingBaseMills: number, chargebackHeld = false) => ({ transactionId, remainingBaseMills, chargebackHeld });
    const sales = [sale(7, 20_000), sale(8, 20_000)];
    const hash = potHashOf(1, "2026-12-12", sales, ["anna", "bob"]);
    expect(potHashOf(1, "2026-12-12", [sale(9, 0), ...[...sales].reverse(), sale(10, 5_000, true)], ["bob", "anna"])).toBe(hash);
    const others = [
      potHashOf(2, "2026-12-12", sales, ["anna", "bob"]), potHashOf(1, "2026-12-11", sales, ["anna", "bob"]), potHashOf(1, "2026-12-12", sales, ["anna"]),
      potHashOf(1, "2026-12-12", [sale(7, 20_000), sale(9, 20_000)], ["anna", "bob"]), potHashOf(1, "2026-12-12", [sale(7, 19_000), sale(8, 21_000)], ["anna", "bob"]),
    ];
    expect(new Set([hash, ...others]).size).toBe(others.length + 1);
  });
});

describe("the answers made of the pots' rows", () => {
  const now = at("2026-12-10T12:00:00");
  const share = (mineMills: number, lastSplit: number): WbPotShare => ({ mineMills, distributedMills: mineMills * lastSplit, distributions: 1, lastSplit, lastFormula: "equal" });

  it("sum a person's pots, the most to them first", () => {
    const own = { name: "Pot", pageLabels: ["mia-1"], chargeOutstandingMills: 0, balanceMills: 900 };
    const answer = accountPotsAnswer("2026-12-01", { from: "2026-12-08", to: "2026-12-10" }, [
      { ...own, code: "b", mine: { today: true, pendingMills: 0 }, shares: [] },
      { ...own, code: "a", mine: { today: true, pendingMills: 0 }, shares: [] },
      { ...own, code: "c", mine: { today: false, pendingMills: 5 }, shares: [share(10, 3), share(20, 2)] },
      // They had a line in it once, and none in these days.
      { ...own, code: "d", mine: null, shares: [] },
    ], now);
    expect(answer).toMatchObject({ on: true, totalMills: 30, distributedMills: 70, pendingMills: 5 });
    expect(answer.pots.map(({ code, balanceMills, distributions, lastSplit }) => ({ code, balanceMills, distributions, lastSplit }))).toEqual([
      { code: "c", balanceMills: null, distributions: 2, lastSplit: 2 }, { code: "a", balanceMills: 900, distributions: 0, lastSplit: null },
      { code: "b", balanceMills: 900, distributions: 0, lastSplit: null },
    ]);
  });

  it("say nothing of what the rows do not hold", () => {
    const row = (i: string, x: unknown): WireRow<"pot"> => ({ k: "pot", i, r: 1, x: x as WbPotDoc });
    const owned = (ids: number[]) => row("all", { part: "all", potsFrom: "2026-12-01", ids, owner: { unrouted: [] } });
    const head = row("1", { part: "pot", owner: { pot: { id: 1 }, days: ["2026-12-09"], participants: [{ day: "2026-12-10", codes: ["anna"] }], charges: [] } });
    const day = row("1:2026-12-09", { part: "day", potId: 1, mine: null, owner: { sales: [], distributions: [] } });
    const build = <Query, Answer>(builder: Parameters<typeof wbBuild<Query, Answer>>[0], query: Query, rows: WireRow[]) => {
      const set = new WbRowSet();
      set.load([{ kind: "pot" }], rows);
      const built = wbBuild(builder, set, query, { owner: true } as unknown as WbViewer, now);
      return built.ok ? built.value : undefined;
    };
    expect(build(potDetailBuilder, { potId: 1 }, [owned([1]), head, day])).toMatchObject({ activeParticipants: ["anna"] });
    expect(build(potDetailBuilder, { potId: 1, day: "2026-12-01" }, [owned([1]), head, day])).toBeNull();
    expect(build(potDetailBuilder, { potId: 2 }, [owned([1]), head, day])).toBeNull();
    expect(build(potDetailBuilder, { potId: 1 }, [owned([1]), head])).toBeNull();
    expect(build(potsListBuilder, {}, [owned([1]), head])).toMatchObject({ pots: [{ id: 1 }] });
    expect(build(potsListBuilder, {}, [owned([1, 2]), head])).toBeNull();
    expect(build(potsListBuilder, {}, [])).toBeNull();
  });
});
