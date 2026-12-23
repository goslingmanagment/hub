import type { AppContext } from "../bootstrap.ts";
import type { FanPulseCounts, Keep, PulseKeep } from "../services/fan-pulse.ts";
import type { SourceKeep } from "../services/fan-sources.ts";
import { memoOf, remembered, type MemoKeep } from "../services/read-memo.ts";

/**
 * The api's memory (services/read-memo.ts) as the heavy reads take it: `keep`, a place to put the slow part that is the
 * same for everybody. Undefined when nothing would be kept (the switch is off, an erasure is going on): the read then goes
 * its plain way and packs nothing for nobody.
 */
async function keepOf(app: AppContext, how: MemoKeep): Promise<Keep | undefined> {
  const memo = memoOf(app);
  if (memo === undefined) return undefined;
  const { enabled, open } = await memo.guard();
  return enabled && open === 0 ? (key, load) => remembered(app, key, how, load) : undefined;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * «Пульс»: a page's core a quarter of an hour as it is, half an hour at the most; its bursts of the past an hour. Nothing
 * but an erasure drops them: whatever moves (turns, sends, holds, tasks, a chat's new head) the read asks the database
 * about every time.
 */
export async function pulseKeep(app: AppContext): Promise<PulseKeep | undefined> {
  const core = await keepOf(app, { drops: [], freshMs: 15 * MINUTE, serveMs: 30 * MINUTE });
  const recurring = await keepOf(app, { drops: [], freshMs: HOUR, serveMs: HOUR });
  return core && recurring ? { core, recurring } : undefined;
}

/** «Пульс»: a page's figures a minute as they are, five while they are counted again behind the answer. */
const PULSE_COUNTS: MemoKeep = { drops: ["pulse", "sales", "customs", "people"], freshMs: MINUTE, serveMs: 5 * MINUTE };

export interface PulseCountsKeep {
  /** The memory the figures are in. */
  memo: object;
  /** The page's figures as they are kept now, asked of nobody; `old` — still given, and due to be counted again. */
  known(page: number): { figures: FanPulseCounts; old: boolean } | undefined;
  /** Counts the page and keeps its figures; done when they are counted. */
  count(page: number, load: () => Promise<FanPulseCounts>): Promise<void>;
}

/**
 * The figures of the pages of «Пульс» for one viewer. Among them are the viewer's own (`mine`, `written`) and what their
 * other pages say (`elsewhere`), so `viewer` names all of it: the login, the realm and every page they may see.
 */
export async function pulseCountsKeep(app: AppContext, viewer: string): Promise<PulseCountsKeep | undefined> {
  const memo = memoOf(app);
  if (memo === undefined) return undefined;
  const guard = await memo.guard();
  if (!guard.enabled || guard.open > 0) return undefined;
  const keyOf = (page: number) => `pulse:counts:${page}:${viewer}`;
  return {
    memo,
    known(page) {
      // The tag `remembered` keeps under: figures of another generation or erasure are never given.
      const kept = memo.get(keyOf(page), `${memo.generationOf(PULSE_COUNTS.drops)}@${guard.key}`);
      return kept === null ? undefined : { figures: kept.value as FanPulseCounts, old: kept.ageMs >= PULSE_COUNTS.freshMs };
    },
    async count(page, load) {
      const own: { count?: Promise<FanPulseCounts> } = {};
      await remembered(app, keyOf(page), PULSE_COUNTS, () => (own.count = load()));
      // Behind figures it still gives the memory does not wait for the new ones; whoever holds a turn for them does.
      await own.count;
    },
  };
}

/** «Источники»: a page's repeated texts, an hour, the same for the list, a turn and a conversation. */
export async function sourceKeep(app: AppContext): Promise<SourceKeep> {
  return { templates: await keepOf(app, { drops: [], freshMs: HOUR, serveMs: HOUR }) };
}

/** «Разбор смены»: what was written in a closed shift, ten minutes. The service never puts there a shift still going, nor money. */
export function shiftReviewKeep(app: AppContext): Promise<Keep | undefined> {
  return keepOf(app, { drops: ["sales", "report"], freshMs: 10 * MINUTE, serveMs: 10 * MINUTE });
}

/** «Продажи»: a period's answer, three minutes; any write through the api drops it. */
export const SALES_KEEP: MemoKeep = { drops: ["own"], freshMs: 3 * MINUTE, serveMs: 3 * MINUTE };
