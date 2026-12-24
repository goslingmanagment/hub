import { listPersonLoginsOf, type Database } from "@agency_hub_core/db";

/**
 * Numbers by person, not by login (products plan 2026-11-13 §4.2, package N): ONE place joins a person's logins for
 * the numbers reads, next to the teams (teams.ts). A person is the registry's (`person_logins`): a disabled or
 * deleted login stays theirs, so a chatter who got a new login keeps their old shifts. A login of nobody is a person
 * of its own.
 */

interface PersonLogins {
  /** The registry's person; null — a login of nobody. */
  personId: number | null;
  /** Ascending. */
  userIds: number[];
}

/** Every login of the person behind this one (the login alone when it is nobody's), ascending. */
export async function loginsOfPersonOf(db: Database, userId: number): Promise<PersonLogins> {
  const [own] = await listPersonLoginsOf(db, [userId]);
  if (own === undefined) return { personId: null, userIds: [userId] };
  const all = await listPersonLoginsOf(db);
  return { personId: own.personId, userIds: all.filter((row) => row.personId === own.personId).map((row) => row.userId).sort((a, b) => a - b) };
}

/** Every login of these people, ascending. */
export async function loginsOfPeople(db: Database, personIds: readonly number[]): Promise<number[]> {
  const wanted = new Set(personIds);
  return (await listPersonLoginsOf(db)).filter((row) => wanted.has(row.personId)).map((row) => row.userId).sort((a, b) => a - b);
}
