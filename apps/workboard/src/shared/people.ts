import { useMemo } from "react";
import type { TeamPeopleResponse } from "@agency_hub_core/contracts";
import { teamPeopleBuilder, type WbBuilder } from "@agency_hub_core/shared";
import { LOGINS_ONLY, peopleIndex, teamPeopleQuery, type PeopleIndex } from "@agency_hub_core/ui/people";
import { kernel } from "./hub.js";
import { answerTarget } from "./prefetch.js";
import { useAnswer } from "./rows/useBuilt.js";
import { useMe } from "./useMe.js";

// What Hub «Люди» alone shows of a person is empty in the rows, and no screen here reads it.
const registry: WbBuilder<Record<never, never>, TeamPeopleResponse> = teamPeopleBuilder;
const registryQuery = teamPeopleQuery(kernel);
const ALL = {};

/**
 * Everyone of the registry the viewer reads (`teamPeople`), the part a chatter's screens may read too: Hub answers the
 * owner with everyone, anyone else with the people of their teams (products package T).
 */
export function useTeamPeople(options: { enabled?: boolean } = {}) {
  return useAnswer(registry, options.enabled === false ? null : ALL, registryQuery);
}

/** «Команда» under the pointer. */
export const teamPeopleTarget = answerTarget(registry, ALL, registryQuery);

/**
 * Who a login is on this screen (packages/ui/src/people.ts): the registry's
 * person and their display name. Everyone's read: Hub answers anyone but the
 * owner with the people of their teams (products package T). `enabled: false` where the screen names nobody but the
 * viewer: the registry is not read for it.
 */
export function usePeopleIndex(enabled = true): PeopleIndex {
  const { role } = useMe();
  const people = useTeamPeople({ enabled: enabled && role !== null }).data?.people;
  return useMemo(() => (people ? peopleIndex(people) : LOGINS_ONLY), [people]);
}
