import type { AppContext } from "../bootstrap.ts";
import type { Keep, PulseKeep } from "../services/fan-pulse.ts";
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
 * «Пульс»: a page's core a minute as it is, three at the most; its bursts of the past an hour. Nothing drops them: whatever
 * moves (turns, sends, holds, tasks, a chat's new head) the read asks the database about every time.
 */
export async function pulseKeep(app: AppContext): Promise<PulseKeep | undefined> {
  const core = await keepOf(app, { drops: [], freshMs: MINUTE, serveMs: 3 * MINUTE });
  const recurring = await keepOf(app, { drops: [], freshMs: HOUR, serveMs: HOUR });
  return core && recurring ? { core, recurring } : undefined;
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
