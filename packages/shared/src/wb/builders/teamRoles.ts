import type { WbBuilder } from "../builder.ts";
import type { WbTeamRecords } from "../kinds/person.ts";
import { ownPerson } from "./accountStart.ts";

/** Who leads what in the reader's teams. The owner's list is of every model, and only Hub «Люди» shows it: they get none here. */
export const teamRolesBuilder: WbBuilder<Record<never, never>, WbTeamRecords & { serverNow: string }> = {
  operation: "teamRoles",
  build: (rows, _query, viewer, now) => {
    const teams = ownPerson(rows, viewer)?.own?.teams;
    return { models: teams?.models ?? [], records: teams?.records ?? [], serverNow: now.toISOString() };
  },
};
