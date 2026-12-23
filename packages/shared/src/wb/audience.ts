import type { WbAudience, WbViewer } from "./types.ts";

const LISTS = ["pages", "chatPages", "customsPages", "bindings", "managedPages", "logins", "persons", "reportOf"] as const satisfies readonly (keyof WbAudience)[];

/** `seen` null — every one of them, an empty list too: an order of no page is of whoever sees every page's customs. */
const among = (ids: readonly number[] | undefined, seen: ReadonlySet<number> | null): boolean =>
  ids !== undefined && (seen === null || ids.some((id) => seen.has(id)));

/** Whether the reader sees the row: the one rule for every kind. Which of its fields they get is the kind's `forViewer`. */
export function visible(audience: WbAudience, viewer: WbViewer): boolean {
  return audience.all === true
    || (audience.owner === true && viewer.owner)
    || (audience.lead === true && viewer.ledPages.size > 0)
    || among(audience.pages, viewer.pages)
    || among(audience.chatPages, viewer.chatPages)
    || among(audience.customsPages, viewer.customsPages)
    || among(audience.bindings, viewer.sourceBindings)
    || (viewer.role === "team_lead" && among(audience.managedPages, viewer.assignedPages))
    || among(audience.logins, viewer.ownLogins)
    || (viewer.personId !== null && audience.persons?.includes(viewer.personId) === true)
    || among(audience.reportOf, viewer.reportUsers);
}

/**
 * Whether somebody who saw the row may see it no longer: then the change leaves a `gone` behind it with the audience
 * before, and a tab that slept through it still learns to drop the row. Point by point, so it may say yes for nobody (the
 * owner sees every page, whatever the list): the stream asks `visible` of both audiences before it tells anyone.
 */
export function narrowed(before: WbAudience, after: WbAudience): boolean {
  if (after.all === true) return false;
  if (before.all === true) return true;
  if ((before.owner === true && after.owner !== true) || (before.lead === true && after.lead !== true)) return true;
  return LISTS.some((list) => {
    const were = before[list];
    const are = after[list];
    return were !== undefined && (are === undefined || were.some((id) => !are.includes(id)));
  });
}

/** The audience with every list in one order and without repeats: it is a set, and its hash must not tell two orders apart. */
export function sortedAudience(audience: WbAudience): WbAudience {
  const sorted: WbAudience = { ...audience };
  for (const list of LISTS) {
    const ids = audience[list];
    if (ids !== undefined) sorted[list] = [...new Set(ids)].sort((left, right) => left - right);
  }
  return sorted;
}
