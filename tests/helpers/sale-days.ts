import { listWbDayMarks, type Database } from "@agency_hub_core/db";
import type { Pool } from "pg";

import type { AppContext } from "../../apps/runtime/src/bootstrap.ts";
import { WbDaySteps } from "../../apps/runtime/src/workboard/day-loop.ts";
import { SaleDays } from "../../apps/runtime/src/workboard/days.ts";
import { WbLaneSteps } from "../../apps/runtime/src/workboard/lane.ts";

/**
 * Who asks for a day of sales to be computed again: nobody but the marks of the rows written (workboard/days.ts). The lane
 * here has the days alone in it, so a test hears what its writes ask for with no projector running.
 */

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

async function takeMarks(pool: Pool): Promise<void> {
  const lane = new WbLaneSteps({ lane: "work", pool, logger, kinds: [], ruleHashOf: () => "sources", days: new SaleDays({ logger, ruleHash: "sources" }) });
  while ((await lane.step()).more);
}

/** What was written before now asks for nothing. */
export const forgetSaleDays = (pool: Pool) => pool.query("delete from wb_dirty");

/** The days everything written since asks for at once, not in a minute. */
export async function saleDaysAsked(source: { pool: Pool; db: Database }): Promise<string[]> {
  await takeMarks(source.pool);
  const now = new Date();
  return [...new Set((await listWbDayMarks(source.db)).filter((mark) => mark.at <= now).map((mark) => mark.day))].sort();
}

/** The days asked for are computed as the projector computes them, those they ask for in turn too. The days computed. */
export async function computeSaleDays(app: Pick<AppContext, "db" | "logger">, pool: Pool): Promise<string[]> {
  const loop = new WbDaySteps({ app });
  const days = new Set<string>();
  await takeMarks(pool);
  for (let step = await loop.step(); step !== null; step = await loop.step()) {
    if (step.error !== null) throw step.error as Error;
    days.add(step.day);
    await takeMarks(pool);
  }
  return [...days].sort();
}
