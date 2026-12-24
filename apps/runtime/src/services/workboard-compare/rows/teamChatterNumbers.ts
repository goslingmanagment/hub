import { CHATTER_NUMBERS_MAX_DAYS } from "@agency_hub_core/contracts";
import { teamChatterNumbersBuilder, type WbTeamChatterNumbers, type WbTeamChatterNumbersQuery } from "@agency_hub_core/shared";

import { readTeamChatterNumbers } from "../../chatter-numbers.ts";
import { teamPagesFor } from "../../teams.ts";
import { rowsCheck, type RowsCheck } from "./check.ts";
import { windowsOf } from "./work.ts";

/** People asked alone: whose logins are one person's is the same rule for each. */
const PEOPLE_ASKED = 3;

/** To the one number. Of a shift going on the rows are up to a minute behind the messages: the tests ask at the moment they were counted. */
export const teamChatterNumbersExactly: RowsCheck<WbTeamChatterNumbersQuery, WbTeamChatterNumbers> = {
  builder: teamChatterNumbersBuilder,
  async questions({ app, principal, days, now }) {
    const windows = windowsOf({ days, now }, CHATTER_NUMBERS_MAX_DAYS);
    const { chatters } = await readTeamChatterNumbers(app, principal, { ...windows[0]!, pageScope: await teamPagesFor(app, principal) }, now);
    return [{}, ...windows, ...chatters.slice(0, PEOPLE_ASKED).map((one) => ({ ...windows[0]!, userId: one.userIds.at(-1)! }))];
  },
  old: async (app, principal, query, now) => readTeamChatterNumbers(app, principal, { ...query, pageScope: await teamPagesFor(app, principal) }, now),
};

/** What does not hang on the shifts still going. */
function settled(answer: WbTeamChatterNumbers) {
  return {
    ...answer,
    chatters: answer.chatters.map(({ week, shifts, ...one }) => ({
      ...one,
      week: shifts.some((shift) => shift.ongoing) ? null : week,
      shifts: shifts.map((shift) => (shift.ongoing ? { ...shift, numbers: null } : shift)),
    })),
  };
}

const { builder, questions, old } = teamChatterNumbersExactly;

export const teamChatterNumbersCheck = rowsCheck({
  builder: { operation: builder.operation, build: (...asked: Parameters<typeof builder.build>) => settled(builder.build(...asked)) },
  questions,
  old: async (...asked: Parameters<typeof old>) => settled(await old(...asked)),
});
