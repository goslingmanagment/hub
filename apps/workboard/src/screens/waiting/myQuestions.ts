import { teamQuestionsBuilder, teamSwapsBuilder } from "@agency_hub_core/shared";
import { useAnswer } from "@/shared/rows/useBuilt";

const ALL = {};

/** The viewer's questions to whoever decides (Questions.tsx), asked by them and to them. */
export const useTeamQuestions = () => useAnswer(teamQuestionsBuilder, ALL);

/** One by its number, whatever its age. There is none, or it is not theirs: the rows say so. */
export const useTeamQuestion = (id: number) => useAnswer(teamQuestionsBuilder, { id });

/** The approved swaps of today and the days ahead, of the viewer's teams («График»). */
export const useTeamSwaps = () => useAnswer(teamSwapsBuilder, ALL);
