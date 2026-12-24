import type { WaitingMatter } from "@agency_hub_core/ui/waiting/WaitingList";
import { hideRows } from "@/shared/rows/useBuilt";

/**
 * Takes an answered matter off the lists at once, for the few Hub itself takes off only in its next pass, a minute later. Any
 * other is off already: the answer to a write comes with the rows it changed.
 */
export function dropLateMatters(answered: (matter: Pick<WaitingMatter, "kind" | "object" | "evidence">) => boolean): void {
  hideRows("matter", (row) => answered(row.x));
}
