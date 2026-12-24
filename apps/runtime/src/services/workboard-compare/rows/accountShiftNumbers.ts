import { CHATTER_NUMBERS_MAX_DAYS } from "@agency_hub_core/contracts";
import { accountShiftNumbersBuilder, ownWorkDay, type WbAccountShiftNumbers, type WbAccountShiftNumbersQuery } from "@agency_hub_core/shared";

import { readAccountShiftNumbers } from "../../account-shift-numbers.ts";
import { rowsCheck, type RowsCheck } from "./check.ts";
import { windowsOf } from "./work.ts";

/** To the one number, the shift going on too (`teamChatterNumbersExactly`). */
export const accountShiftNumbersExactly: RowsCheck<WbAccountShiftNumbersQuery, WbAccountShiftNumbers> = {
  builder: accountShiftNumbersBuilder,
  questions: ({ days, now }) => {
    const longest = Math.min(days.length, CHATTER_NUMBERS_MAX_DAYS);
    return [
      {}, { days: 1, groupBy: "day" }, { days: longest, groupBy: "day" },
      ...days.slice(1).filter((_, index) => index % CHATTER_NUMBERS_MAX_DAYS === 0).map((until) => ({ days: longest, until })),
      ...windowsOf({ days, now }, CHATTER_NUMBERS_MAX_DAYS),
    ];
  },
  old: (app, principal, query, now) => readAccountShiftNumbers(app, principal, query, now),
  known: { "team.people": "the old read takes a closed login for one more person" },
};

/** What does not hang on the shift still going. */
function settled(answer: WbAccountShiftNumbers) {
  const going = answer.shifts.filter((shift) => shift.ongoing);
  const days = new Set(going.map((shift) => ownWorkDay({ kind: "shift", startedAt: Date.parse(shift.startedAt), endedAt: Date.parse(shift.endedAt) })));
  return {
    ...answer,
    ...(answer.daily === undefined ? {} : { daily: answer.daily.map((day) => (days.has(day.date) ? { ...day, numbers: null } : day)) }),
    period: { ...answer.period, numbers: going.length > 0 ? null : answer.period.numbers },
    shifts: answer.shifts.map((shift) => (shift.ongoing ? { ...shift, numbers: null, quality: null } : shift)),
  };
}

const { builder, questions, old, known } = accountShiftNumbersExactly;

export const accountShiftNumbersCheck = rowsCheck({
  builder: { operation: builder.operation, build: (...asked: Parameters<typeof builder.build>) => settled(builder.build(...asked)) },
  questions,
  old: async (...asked: Parameters<typeof old>) => settled(await old(...asked)),
  ...(known === undefined ? {} : { known }),
});
