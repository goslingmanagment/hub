import { teamNewcomersBuilder } from "@agency_hub_core/shared";
import { useAnswer } from "@/shared/rows/useBuilt";

const ALL = {};

// The home and team views of leads only. A chatter's screens also import teamPeople, and never ask for this.
export const useNewcomers = () => useAnswer(teamNewcomersBuilder, ALL);
