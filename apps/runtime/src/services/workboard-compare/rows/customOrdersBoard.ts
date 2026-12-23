import { loadTeamFacts } from "@agency_hub_core/db";
import { customOrdersBoardBuilder } from "@agency_hub_core/shared";

import { readCustomOrdersBoard } from "../../custom-orders/board.ts";
import { NotFoundError } from "../../errors.ts";
import { rowsCheck } from "./check.ts";

/** What the old read refuses as «not found» the builder answers with null. */
export const orNull = <T>(answer: Promise<T>): Promise<T | null> => answer.catch((error: unknown) => {
  if (error instanceof NotFoundError) return null;
  throw error;
});

const byTimer = "the rows read the customs' routines once a minute";

export const customOrdersBoardCheck = rowsCheck({
  builder: customOrdersBoardBuilder,
  // Every page, the ones not this reader's and the ones out of work too: those are not found by either side.
  questions: async ({ app }) => [{}, ...(await loadTeamFacts(app.db)).pages.map((page) => ({ pageLabel: page.label })), { pageLabel: "no-such-page" }],
  old: (app, principal, query, now) => orNull(readCustomOrdersBoard(app, principal, query, now)),
  known: { "verified.readerAt": byTimer, "verified.nightlyAt": byTimer, "verified.readerStale": byTimer },
});
