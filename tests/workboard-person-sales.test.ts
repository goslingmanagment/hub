import { describe, expect, it } from "vitest";

import { personFansOf, personSalesOf, type PersonNumbersRead } from "../apps/workboard/src/screens/team/personSales.ts";

// «Команда → Продажи» of a person: the fans written to and who of them paid are Hub's, a fan once a page over the period
// (`teamChatterNumbers`' `week`), never the shifts' counts added up; an answer that is not of what the screen shows
// (another period, a page picked, other shifts than the sales') says nothing.

const asked = { from: "2026-11-01T21:00:00.000Z", to: "2026-11-08T21:00:00.000Z" };
const period = { from: "2026-11-02", to: "2026-11-08" } as never;
const DAY_SHIFT = "2026-11-03T09:00:00.000Z";
const NIGHT_SHIFT = "2026-11-05T17:00:00.000Z";

function shift(date: string, startedAt: string, fansWritten: number, fansPaid: number, userId?: number) {
  return { date, startedAt, sales: [], fansWritten, fansPaid, ...(userId === undefined ? {} : { userId }) };
}

// Two shifts wrote to three fans each, two of them the same: five fans, not six.
function statsOf(shifts = [shift("2026-11-03", DAY_SHIFT, 3, 1), shift("2026-11-05", NIGHT_SHIFT, 3, 1)]) {
  return { user: { userId: 11, username: "c1" }, shifts, withoutShift: [], pages: [] } as never;
}
const stats = statsOf();

function answer(window: { from: string; to: string }, userIds = [11, 15], starts = [NIGHT_SHIFT, DAY_SHIFT]) {
  return {
    ...window,
    chatters: [{
      userId: userIds[0]!, username: "c1", personId: 1, userIds, week: { fansWritten: 5, fansPaid: 1, shifts: starts.length },
      shifts: starts.map((startedAt) => ({ userId: userIds[0]!, startedAt })),
    }],
    serverNow: "2026-11-06T12:00:00.000Z",
  } as never;
}

describe("the fans of a person's period", () => {
  it("are Hub's, a fan once a page over the period, whichever login of the person", () => {
    const read: PersonNumbersRead = { answer: answer(asked), asked };
    expect(personSalesOf(stats, period, null, read).fans).toEqual({ written: 5, paid: 1 });
    expect(personFansOf({ answer: answer(asked, [15, 11]), asked }, [11], null, [{ startedAt: DAY_SHIFT }, { startedAt: NIGHT_SHIFT }]))
      .toEqual({ written: 5, paid: 1 });
  });

  it("find the person by any of their logins: the answer names only the logins that worked its shifts", () => {
    // The card is of login 11, every shift of the period was worked under 15: the answer knows 15 alone.
    const read: PersonNumbersRead = { answer: answer(asked, [15]), asked };
    expect(personSalesOf(stats, period, null, read, [11, 15]).fans).toEqual({ written: 5, paid: 1 });
    expect(personSalesOf(stats, period, null, read, [11]).fans).toBeNull();
    // The statistics' shifts say their login: found without the card's logins too.
    const worked = statsOf([shift("2026-11-03", DAY_SHIFT, 3, 1, 15), shift("2026-11-05", NIGHT_SHIFT, 3, 1, 15)]);
    expect(personSalesOf(worked, period, null, read).fans).toEqual({ written: 5, paid: 1 });
  });

  it("say nothing when Hub's numbers hold other shifts than the sales, though the period is the same", () => {
    // A night on the period's edge: the statistics give it to the period by its report day, Hub's numbers by its middle not.
    const edge = "2026-11-08T18:30:00.000Z";
    const withEdge = statsOf([shift("2026-11-03", DAY_SHIFT, 3, 1), shift("2026-11-05", NIGHT_SHIFT, 3, 1), shift("2026-11-08", edge, 2, 0)]);
    expect(personSalesOf(withEdge, period, null, { answer: answer(asked), asked }).fans).toBeNull();
    // The other way: Hub's numbers hold a shift the statistics put on another day.
    expect(personSalesOf(stats, period, null, { answer: answer(asked, [11, 15], [NIGHT_SHIFT, DAY_SHIFT, edge]), asked }).fans).toBeNull();
    // As many shifts, another start.
    expect(personSalesOf(stats, period, null, { answer: answer(asked, [11, 15], [NIGHT_SHIFT, edge]), asked }).fans).toBeNull();
  });

  it("say nothing while the answer is of another period, not here yet, or the period is longer than Hub reads", () => {
    const old = { from: "2026-10-25T21:00:00.000Z", to: "2026-11-01T21:00:00.000Z" };
    expect(personSalesOf(stats, period, null, { answer: answer(old), asked }).fans).toBeNull();
    expect(personSalesOf(stats, period, null, { answer: undefined, asked }).fans).toBeNull();
    expect(personSalesOf(stats, period, null, { answer: answer(asked), asked: null }).fans).toBeNull();
  });

  it("say nothing with a page picked: Hub counts every page of the reader's", () => {
    expect(personSalesOf(stats, period, "alfa-1", { answer: answer(asked), asked }).fans).toBeNull();
  });

  it("say nothing of a person not in the answer", () => {
    expect(personFansOf({ answer: answer(asked, [12]), asked }, [11], null, [{ startedAt: DAY_SHIFT }, { startedAt: NIGHT_SHIFT }])).toBeNull();
  });
});
