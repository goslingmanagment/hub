import { describe, expect, it } from "vitest";

import { personFansOf, personSalesOf, type PersonNumbersRead } from "../apps/workboard/src/screens/team/personSales.ts";

// «Команда → Продажи» of a person: the fans written to and who of them paid are Hub's, each fan once over the period
// (`teamChatterNumbers`' `week`), never the shifts' counts added up; an answer that is not of what the screen shows
// (another period, a page picked) says nothing.

const asked = { from: "2026-11-01T21:00:00.000Z", to: "2026-11-08T21:00:00.000Z" };
const period = { from: "2026-11-02", to: "2026-11-08" } as never;

function shift(date: string, fansWritten: number, fansPaid: number) {
  return { date, sales: [], fansWritten, fansPaid };
}

// Two shifts wrote to three fans each, two of them the same: five fans, not six.
const stats = {
  user: { userId: 11, username: "c1" },
  shifts: [shift("2026-11-03", 3, 1), shift("2026-11-05", 3, 1)],
  withoutShift: [],
  pages: [],
} as never;

function answer(window: { from: string; to: string }, userIds = [11, 15], week = { fansWritten: 5, fansPaid: 1 }) {
  return {
    ...window,
    chatters: [{ userId: userIds[0]!, username: "c1", personId: 1, userIds, week: { ...week, shifts: 2 }, shifts: [{}, {}] }],
    serverNow: "2026-11-06T12:00:00.000Z",
  } as never;
}

describe("the fans of a person's period", () => {
  it("are Hub's, each fan once over the period, whichever login of the person", () => {
    const read: PersonNumbersRead = { answer: answer(asked), asked };
    expect(personSalesOf(stats, period, null, read).fans).toEqual({ written: 5, paid: 1 });
    expect(personFansOf({ answer: answer(asked, [15, 11]), asked }, 11, null)).toEqual({ written: 5, paid: 1 });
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
    expect(personFansOf({ answer: answer(asked, [12]), asked }, 11, null)).toBeNull();
  });
});
