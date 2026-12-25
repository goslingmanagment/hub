import { queryOptions, useQuery } from "@tanstack/react-query";
import { kernel } from "./hub";

export const ownerCardQuery = (code: string) => queryOptions({
  queryKey: ["people", "person", code] as const,
  queryFn: ({ signal }) => kernel.adminPerson({ params: { code } }, { signal }),
  staleTime: 60_000,
});

/** The owner's card of one person (`adminPerson`): never enabled for anyone else. */
export function useOwnerCard(code: string, enabled: boolean) {
  return useQuery({ ...ownerCardQuery(code), enabled: enabled && code !== "" });
}
