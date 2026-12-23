import { useQuery } from "@tanstack/react-query";
import { waitingCount, waitingQuery, type MenuCountView } from "@agency_hub_core/ui/place";
import { inboxView } from "./myMatters";
import { kernel } from "./hub";
import { usePeopleIndex } from "./people";
import { useAccountStart } from "./start";
import { useMe } from "./useMe";

/** «Ждут вас»: the one read both products show (packages/ui/src/place.ts). */
export function useWaitingCount(enabled: boolean, owner: boolean): MenuCountView | null {
  const { leadsTeam } = useMe();
  const read = useQuery({ ...waitingQuery(kernel, leadsTeam ? {} : inboxView), enabled });
  // The owner's Workboard list is Workboard's cut of everything (the rest is Hub's «Ждут вас»); anyone else's is whole.
  return enabled ? waitingCount(read, owner ? "workboard" : undefined) : null;
}

/**
 * The signed-in person's name, as every screen names people: the registry's display name of the person holding the
 * login (the team's registry; a chatter's own «Начало» read), the login itself only when no person holds it. The
 * login stays the subject of the account screen.
 */
export function useOwnName(): string | null {
  const { user, role } = useMe();
  // A chatter's own name is in their «Начало»: the frame does not read the team's registry for it.
  const people = usePeopleIndex(role !== null && role !== "chatter");
  const start = useAccountStart();
  if (!user) return null;
  if (role === "chatter") return start.data?.person?.displayName ?? user.username;
  return people.nameOf(user.id, user.username);
}
