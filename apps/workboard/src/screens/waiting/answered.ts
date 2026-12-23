import type { QueryClient } from "@tanstack/react-query";
import type { Matter, MattersListResponse } from "@agency_hub_core/contracts";

/**
 * Takes an answered matter off the lists already read, the moment Hub has recorded the answer: its buttons go with it,
 * so there is nothing left to press twice while the list is read again. Hub's next answer has the last word.
 */
export function dropMatters(client: QueryClient, answered: (matter: Matter) => boolean): void {
  client.setQueriesData<MattersListResponse>({ queryKey: ["matters", "list"] }, (list) =>
    list?.matters.some(answered) ? { ...list, matters: list.matters.filter((matter) => !answered(matter)) } : list);
}
