import type { ShiftReportCollectionStop } from "@agency_hub_core/contracts";
import { getSyncPage, listPageBrowsersOfPages, type Database } from "@agency_hub_core/db";

import { evaluateBrowserAlerts } from "../sync/engine/browser-alerts.ts";

// The pages Hub receives nothing from now, as a chatter's report board says it: since when, and one of three plain
// reasons. What the owner sees of a page's browser (sync/browser-status.ts) never goes there.

/** A browser down for less comes back by itself (a restart, an update): nothing is said of it. */
const DOWN_MS = 15 * 60_000;

/** The details of `browser_down` (engine/browser-alerts.ts) that say Fansly itself is silent: the exit works, the site does not come up or leaves requests without an answer. */
const FANSLY_SILENT: ReadonlySet<string> = new Set(["not_up:exit_open", "not_up:site_loaded", "request_unended"]);

/** The pages that stopped before `shiftEnd`: a later stop took nothing of the shift. A page with no browser of its own (OnlyFans) is never among them. */
export async function collectionStopsOf(db: Database, pageIds: readonly number[], shiftEnd: Date, now: Date): Promise<ShiftReportCollectionStop[]> {
  if (pageIds.length === 0) return [];
  const stops: ShiftReportCollectionStop[] = [];
  for (const { browser, pageId, pageLabel } of await listPageBrowsersOfPages(db, { pageIds })) {
    if (browser.step === "ready" || pageLabel === null) continue;
    if (browser.haltReason === "login_required" && browser.haltAt !== null) {
      stops.push({ pageLabel, since: browser.haltAt.toISOString(), reason: "login" });
      continue;
    }
    if (browser.downSince === null || now.getTime() - browser.downSince.getTime() <= DOWN_MS) continue;
    // Fansly's fault only when nothing else explains it: the owner's stop, pause or login, the proxy, a guard.
    const page = await getSyncPage(db, pageId);
    const causes = page === null ? [] : evaluateBrowserAlerts({ page, browser, now: page.dbNow });
    const silent = causes.length > 0 && causes.every((cause) => FANSLY_SILENT.has(cause.detail));
    stops.push({ pageLabel, since: browser.downSince.toISOString(), reason: silent ? "fansly" : "other" });
  }
  return stops.filter((stop) => Date.parse(stop.since) < shiftEnd.getTime());
}
