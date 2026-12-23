import type { TeamPeopleResponse } from "@agency_hub_core/contracts";
import { PERSON_NOT_IN_ROWS, teamPeopleBuilder } from "@agency_hub_core/shared";

import { readTeamPeople } from "../../people/index.ts";
import { rowsCheck } from "./check.ts";

export const teamPeopleCheck = rowsCheck<Record<never, never>, TeamPeopleResponse>({
  builder: teamPeopleBuilder,
  questions: () => [{}],
  old: async (app, principal, _query, now) => {
    const answer = await readTeamPeople(app, principal, now);
    // The owner's old answer is Hub «Люди»'s too, and has what no screen of Workboard shows.
    return { ...answer, unlinkedLogins: [], people: answer.people.map((person) => ({ ...person, ...PERSON_NOT_IN_ROWS })) };
  },
  known: { "people[].logins[].lastSeenAt": "the row says in which quarter of an hour, and learns of a later one when this one ends" },
});
