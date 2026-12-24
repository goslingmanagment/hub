/**
 * Which half of a two-sided screen somebody opens, by who they are and the address. The tab draws it, and Hub's page brings
 * its rows and its code (the runtime's workboard/snapshot.ts, screens.ts): one rule, or the page comes with the other half's.
 */

export interface WbOpener {
  role: string | null;
  /** They open the team's screens: the owner, a team lead, a chatter who leads a team by the records. */
  leads: boolean;
}

type Search = Pick<URLSearchParams, "get">;

/** «Смены» at `/shifts` and `/shifts/mine`: a chatter's own, a team they lead or not; anyone else's journal of their teams. */
export const opensOwnShifts = ({ role }: Pick<WbOpener, "role">): boolean => role === "chatter";

/** «Сегодня»: whoever leads and is not the owner has both halves (`?home=mine`, `?home=team`), a chatter among them begins with their own. */
export function opensOwnDay({ role, leads }: WbOpener, search: Search): boolean {
  const home = search.get("home");
  return !leads || (role !== "owner" && (home === "mine" || (home === null && role === "chatter")));
}

/** The days the person's own «Сегодня» is of (`?personal=30`). */
export const ownDayPeriod = (search: Search): 7 | 30 => (search.get("personal") === "30" ? 30 : 7);
