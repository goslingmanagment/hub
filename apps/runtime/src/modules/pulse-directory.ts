import { setImmediate as breathe } from "node:timers/promises";

import type { FanPulsePages } from "@agency_hub_core/contracts";
import type { PulsePage } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { analyticsAppOf, replyAbortSignal, runAnalytics } from "../services/analytics-budget.ts";
import type { AuthPrincipal } from "../services/auth.ts";
import { AppError } from "../services/errors.ts";
import { pulseDirectory, pulseScopeFor, readFanPulseCounts, type FanPulseCounts, type PulseKeep } from "../services/fan-pulse.ts";
import { realmOf } from "../services/sandbox/realm.ts";
import { pulseCountsKeep, pulseKeep, type PulseCountsKeep } from "./kept.ts";

type Scope = Awaited<ReturnType<typeof pulseScopeFor>>;

/** So many pages are counted at once, in one turn of the heavy reads. */
const AT_ONCE = 2;
/** Without a memory the answer waits for its figures, and takes no new turn after this. */
const COUNT_NOW_MS = 20_000;

/**
 * The reader's pages of «Пульс» and the people in each queue.
 *
 * - `counts=0` — the pages alone: nothing is counted, for whoever opens one page or only asks which are theirs.
 * - Otherwise each page with the figures the api's memory has now; the missing ones and the old ones are counted behind
 *   the answer and kept, so the screen asks again and finds them. The pages never wait for the figures nor fail with them.
 * - With no memory to keep them in (the switch is off, an erasure is going on, a process without one) the figures are
 *   counted before the answer: nobody would ever find them behind it.
 */
export async function readPulseDirectory(
  app: AppContext, reply: Parameters<typeof replyAbortSignal>[0], principal: AuthPrincipal, query: { counts?: "0" | "1" | undefined } = {},
): Promise<FanPulsePages> {
  const scope = await pulseScopeFor(app, principal);
  const pages = pulseDirectory(scope);
  if (query.counts === "0" || pages.length === 0) return { pages };
  const viewer = `${scope.user}:${realmOf(principal)}:${[...scope.related].sort((a, b) => a - b).join(",")}`;
  const keep = await pulseKeep(app);
  const kept = await pulseCountsKeep(app, viewer);
  const figures = keep && kept ? keptNow(app, scope, viewer, keep, kept) : await countNow(app, reply, scope);
  return {
    pages: pages.map((page, i) => {
      const known = figures.get(scope.pages[i]!.id);
      if (known === undefined) return page;
      const { page: _, counts, ...standing } = known;
      return { ...page, counts, standing };
    }),
  };
}

/** The pages to count: those waiting and those being counted. */
interface Line { waiting: Map<number, PulsePage>; going: Set<number> }

/** The lines of a memory, by viewer: whoever asks while theirs moves adds to it, and a page in it is counted once. */
const lines = new WeakMap<object, Map<string, Line>>();

function keptNow(app: AppContext, scope: Scope, viewer: string, keep: PulseKeep, kept: PulseCountsKeep): Map<number, FanPulseCounts> {
  const known = new Map(scope.pages.map((page) => [page.id, kept.known(page.id)]));
  const wanted = scope.pages.filter((page) => known.get(page.id)?.old !== false);
  if (wanted.length > 0) {
    const mine = lines.get(kept.memo) ?? new Map<string, Line>();
    lines.set(kept.memo, mine);
    const line = mine.get(viewer) ?? { waiting: new Map(), going: new Set() };
    for (const page of wanted) if (!line.going.has(page.id)) line.waiting.set(page.id, page);
    if (!mine.has(viewer)) {
      mine.set(viewer, line);
      void countLine(app, line, undefined, (analyticsApp, page) => kept.count(page.id, () => countPage(analyticsApp, scope, page, keep)))
        .finally(() => { mine.delete(viewer); });
    }
  }
  return new Map([...known].flatMap(([page, one]) => one === undefined ? [] : [[page, one.figures]]));
}

async function countNow(app: AppContext, reply: Parameters<typeof replyAbortSignal>[0], scope: Scope): Promise<Map<number, FanPulseCounts>> {
  const figures = new Map<number, FanPulseCounts>();
  const left = replyAbortSignal(reply);
  try {
    await countLine(app, { waiting: new Map(scope.pages.map((page) => [page.id, page])), going: new Set() },
      AbortSignal.any([left.signal, AbortSignal.timeout(COUNT_NOW_MS)]),
      async (analyticsApp, page) => { figures.set(page.id, await countPage(analyticsApp, scope, page)); });
  } finally {
    left.dispose();
  }
  return figures;
}

async function countPage(app: AppContext, { user, related }: Scope, page: PulsePage, keep?: PulseKeep): Promise<FanPulseCounts> {
  const { pages: [figures] } = await readFanPulseCounts(app, { user, related, pages: [page] }, { keep });
  return figures!;
}

/**
 * Counts the pages of the line, two in one turn of the heavy reads: the turn is given back between them, so a page a person
 * opens meanwhile waits for one such pair at the most. Never fails: a page that could not be counted is left without its
 * figures, and with no turn to be had (the queue is full, `signal`) the rest of the line is.
 */
async function countLine(
  app: AppContext, { waiting, going }: Line, signal: AbortSignal | undefined, count: (analyticsApp: AppContext, page: PulsePage) => Promise<void>,
): Promise<void> {
  const failed = (error: unknown, page?: number) => app.logger.warn({ err: error, page }, "fan pulse: the pages' figures could not be read");
  while (waiting.size > 0) {
    const pages = [...waiting.values()].slice(0, AT_ONCE);
    for (const { id } of pages) {
      waiting.delete(id);
      going.add(id);
    }
    try {
      await runAnalytics(app, null, { op: "fanPulsePages", lane: "heavy", signal },
        () => Promise.all(pages.map((page) => count(analyticsAppOf(app), page).catch((error: unknown) => failed(error, page.id)))));
    } catch (error) {
      // A full queue (503) or a closed request (499) is expected here.
      if (!(error instanceof AppError)) failed(error);
      return;
    } finally {
      going.clear();
    }
    await breathe();
  }
}
