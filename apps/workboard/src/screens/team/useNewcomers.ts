import { teamNewcomersBuilder } from "@agency_hub_core/shared";
import { kernel } from "@/shared/hub";
import { useLivePollInterval } from "@/shared/live";
import { useAnswer } from "@/shared/rows/useBuilt";

const ALL = {};

// The home and team views of leads only. A chatter's screens also import teamPeople, and never ask for this.
export function useNewcomers() {
  return useAnswer(teamNewcomersBuilder, ALL, {
    queryKey: ["team", "newcomers"],
    queryFn: ({ signal }) => kernel.teamNewcomers({ signal }),
    staleTime: 60_000,
    refetchInterval: useLivePollInterval(5 * 60_000),
  });
}
