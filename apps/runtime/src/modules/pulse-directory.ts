import { setTimeout as wait } from "node:timers/promises";

import type { FanPulsePages } from "@agency_hub_core/contracts";

import type { AppContext } from "../bootstrap.ts";
import type { AuthPrincipal } from "../services/auth.ts";
import { pulseDirectory, pulseScopeFor, readFanPulseCounts, type FanPulseCounts } from "../services/fan-pulse.ts";
import { AppError } from "../services/errors.ts";
import { analyticsRead } from "./analytics-read.ts";
import { pulseKeep } from "./kept.ts";

/** What the directory waits for its figures. A page without them is asked by the screen on its own (`fanPulseList`). */
const COUNTS_WAIT_MS = 400;

/**
 * The reader's pages of «Пульс» and the people in each queue. The menu asks this from every screen, so the pages never
 * wait for the figures nor fail with them: with no memory to keep a page's core in, with the heavy reads' queue full or
 * with a first count longer than COUNTS_WAIT_MS the pages come alone. That count goes on and the next reader finds it.
 */
export async function readPulseDirectory(
  app: AppContext, reply: Parameters<typeof analyticsRead>[1], principal: AuthPrincipal, waitMs = COUNTS_WAIT_MS,
): Promise<FanPulsePages> {
  const scope = await pulseScopeFor(app, principal);
  const pages = pulseDirectory(scope);
  const keep = await pulseKeep(app);
  if (keep === undefined || pages.length === 0) return { pages };
  const enough = new AbortController();
  const counted = analyticsRead(app, reply, { op: "fanPulsePages", lane: "heavy", principal, pageScope: scope.related },
    (analyticsApp) => readFanPulseCounts(analyticsApp, scope, { keep }))
    .then((read) => read.pages, (error: unknown): FanPulseCounts[] => {
      // A full queue (503) or a closed request (499) is expected here.
      if (!(error instanceof AppError)) app.logger.warn({ err: error }, "fan pulse: the pages' figures could not be read");
      return [];
    });
  const figures = await Promise.race([counted, wait(waitMs, [] as FanPulseCounts[], { signal: enough.signal }).catch(() => [])]);
  enough.abort();
  const of = new Map(figures.map((one) => [one.page.pageLabel, one]));
  return {
    pages: pages.map((page) => {
      const known = of.get(page.pageLabel);
      if (known === undefined) return page;
      const { page: _, counts, ...standing } = known;
      return { ...page, counts, standing };
    }),
  };
}
