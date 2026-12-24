import type { QueryClient } from "@tanstack/react-query";
import type { MattersListResponse } from "@agency_hub_core/contracts";
import type { WaitingMatter } from "@agency_hub_core/ui/waiting/WaitingList";
import { hideRows } from "@/shared/rows/useBuilt";

type Answered = (matter: Pick<WaitingMatter, "kind" | "object" | "evidence">) => boolean;

/**
 * Takes an answered matter off the lists already read, the moment Hub has recorded the answer: its buttons go with it,
 * so there is nothing left to press twice while the list is read again. Hub's next answer has the last word.
 * A list made of rows has it off already: the answer to a write comes with the rows it changed.
 */
export function dropMatters(client: QueryClient, answered: Answered): void {
  client.setQueriesData<MattersListResponse>({ queryKey: ["matters", "list"] }, (list) =>
    list?.matters.some(answered) ? { ...list, matters: list.matters.filter((matter) => !answered(matter)) } : list);
}

/** The same for a matter Hub takes off only in its next pass, a minute later: of the rows it goes at once too. */
export function dropLateMatters(client: QueryClient, answered: Answered): void {
  dropMatters(client, answered);
  hideRows("matter", (row) => answered(row.x));
}
