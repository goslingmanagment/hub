import type { AccountShiftLiveResponse } from "@agency_hub_core/contracts";
import { accountShiftLiveBuilder } from "@agency_hub_core/shared";

import { readAccountShiftLive } from "../../shift-live.ts";
import { rowsCheck, type RowsCheck } from "./check.ts";

type Answer = AccountShiftLiveResponse | null;

/** Whoever waits in it too. */
export const accountShiftLiveExactly: RowsCheck<object, Answer> = {
  builder: accountShiftLiveBuilder,
  questions: () => [{}],
  old: (app, principal, _query, now) => readAccountShiftLive(app, principal, now),
};

/** The shifts themselves: a row says who waited when it was last counted, up to a minute ago, and the old read counts now. */
const shiftsAlone = (answer: Answer) => answer && {
  ...answer, shifts: answer.shifts.map(({ key, startedAt, pages, threshold }) => ({ key, startedAt, pages, threshold })),
};

const { builder, questions, old } = accountShiftLiveExactly;

export const accountShiftLiveCheck = rowsCheck({
  builder: { operation: builder.operation, build: (...asked: Parameters<typeof builder.build>) => shiftsAlone(builder.build(...asked)) },
  questions,
  old: async (...asked: Parameters<typeof old>) => shiftsAlone(await old(...asked)),
});
