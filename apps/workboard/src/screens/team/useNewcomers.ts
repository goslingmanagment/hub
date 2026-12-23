import { useQuery } from "@tanstack/react-query";
import { kernel } from "@/shared/hub";
import { useLivePollInterval } from "@/shared/live";

// The home and team views of leads only. A narrow session also imports teamPeople, and never asks for this.
export function useNewcomers() {
  return useQuery({ queryKey: ["team", "newcomers"], queryFn: ({ signal }) => kernel.teamNewcomers({ signal }), staleTime: 60_000, refetchInterval: useLivePollInterval(5 * 60_000) });
}
