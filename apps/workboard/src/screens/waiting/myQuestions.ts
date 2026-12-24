import { queryOptions } from "@tanstack/react-query";
import { teamQuestionsBuilder, teamSwapsBuilder } from "@agency_hub_core/shared";
import { kernel } from "@/shared/hub";
import { useLivePollInterval } from "@/shared/live";
import { answerTarget } from "@/shared/prefetch";
import { useAnswer } from "@/shared/rows/useBuilt";

/** Every read of the questions to whoever decides (Questions.tsx): an answer reads them all again. */
export const QUESTIONS_KEY = ["team-questions"] as const;
export const SWAPS_KEY = ["team-swaps"] as const;
const ALL = {};

const listQuery = queryOptions({
  queryKey: [...QUESTIONS_KEY, "list"] as const,
  queryFn: ({ signal }) => kernel.teamQuestions({ query: {} }, { signal }),
  staleTime: 30_000,
  meta: { suppressGlobalError: true },
});

/** The viewer's questions, asked by them and to them. */
export function useTeamQuestions() {
  const poll = useLivePollInterval(60_000);
  return useAnswer(teamQuestionsBuilder, ALL, { ...listQuery, refetchInterval: poll });
}

export const teamQuestionsTarget = answerTarget(teamQuestionsBuilder, ALL, listQuery);

/** One by its number, whatever its age. There is none, or it is not theirs: Hub refuses. */
export function useTeamQuestion(id: number) {
  return useAnswer(teamQuestionsBuilder, { id }, {
    queryKey: [...QUESTIONS_KEY, "one", id],
    queryFn: ({ signal }) => kernel.teamQuestions({ query: { id } }, { signal }),
    meta: { suppressGlobalError: true },
    retry: false,
  });
}

/** The approved swaps of today and the days ahead, of the viewer's teams («График»). */
export function useTeamSwaps() {
  return useAnswer(teamSwapsBuilder, ALL, { queryKey: SWAPS_KEY, queryFn: ({ signal }) => kernel.teamSwaps({ signal }), staleTime: 60_000 });
}
