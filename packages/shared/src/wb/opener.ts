import { WB_MONEY_RULE_KEY } from "./kinds/dayPage.ts";
import type { WireRow } from "./types.ts";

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

/** A direct sales card needs this person's fan sets. The directory arrives before shift rows in the same snapshot. */
export function salesCardLogins(path: string, rows: readonly WireRow[]): Set<number> {
  const code = /^\/team\/([^/]+)\/sales$/.exec(path)?.[1];
  if (!code) return new Set();
  const person = rows.find((row): row is WireRow<"person"> => row.k === "person" && encodeURIComponent((row as WireRow<"person">).x.code) === code);
  const rule = rows.find((row): row is WireRow<"dayPage"> => row.k === "dayPage" && row.i === WB_MONEY_RULE_KEY)?.x;
  const logins = rule?.is === "rule" ? rule.logins.filter((login) => login.personCode && encodeURIComponent(login.personCode) === code) : [];
  return new Set([...(person?.x.logins ?? []), ...logins].map((login) => login.userId));
}

/** Which of Workboard's documents an address opens: the site, the site through a chatter's eyes, or the extension's bare frame. */
export function documentAt(base: string, pathname: string) {
  const path = pathname.slice(base.length);
  // Each preview loads a separate document and query cache. Even a malformed id must reach the preview refusal.
  const preview = /^\/preview(?:\/([^/]+))?(?=\/|$)/i.exec(path);
  const login = preview?.[1] ?? "";
  const previewId = !preview ? null : /^[1-9]\d*$/.test(login) && Number.isSafeInteger(Number(login)) ? Number(login) : 0;
  return { frameDocument: path.split("/")[1] === "frame", previewId, routerBase: base + (preview?.[0] ?? "") };
}

/** A preview page belongs entirely to its selected chatter. A mismatched part discards the whole snapshot. */
export function matchesWbPreview(
  id: number, user: { id: number; role: string }, viewer: { userId: number; role: string; owner: boolean }, home?: { userId: number },
): boolean {
  return id > 0 && user?.id === id && user.role === "chatter"
    && viewer?.userId === id && viewer.role === "chatter" && viewer.owner === false && (home === undefined || home?.userId === id);
}
