import { queryOptions } from "@tanstack/react-query";
import { kernel } from "@/shared/hub";

/** Every read of the questions to whoever decides (Questions.tsx): an answer reads them all again. */
export const QUESTIONS_KEY = ["team-questions"] as const;

/** The viewer's questions, asked by them and to them. */
export const teamQuestionsQuery = queryOptions({
  queryKey: [...QUESTIONS_KEY, "list"] as const,
  queryFn: ({ signal }) => kernel.teamQuestions({ query: {} }, { signal }),
  staleTime: 30_000,
  meta: { suppressGlobalError: true },
});
