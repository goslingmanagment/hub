import type { WbBuilder } from "../builder.ts";
import { readsSwapPages, swapShown, teamSwapAnswer, type TeamSwapAnswer } from "../rules/question.ts";

/** «График»: the approved swaps of today and the days ahead on the reader's teams' pages. */
export const teamSwapsBuilder: WbBuilder<Record<never, never>, { swaps: (TeamSwapAnswer & { questionId: number })[]; serverNow: string }> = {
  operation: "teamSwaps",
  build: (rows, _query, viewer, now) => ({
    swaps: rows.of("question").flatMap(({ i, x: { ask, swap } }) =>
      (swap === null || !swap.approved || !swapShown(swap.date, now) || !readsSwapPages(swap, viewer.pages)
        ? [] : [{ ...teamSwapAnswer(swap, ask, viewer, now), questionId: Number(i) }]))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.questionId - b.questionId)),
    serverNow: now.toISOString(),
  }),
};
