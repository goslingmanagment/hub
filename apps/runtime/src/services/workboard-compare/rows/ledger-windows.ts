import { readWbLedgerHealth } from "@agency_hub_core/db";

import type { RowsAsk } from "./check.ts";

export interface LedgerWindow { from: string; to: string }

/**
 * The periods of the ledger's screens: each of the last seven days alone, the weeks, and all the days asked for. What begins
 * before the mirror does is the ledger's own to answer and is not asked here; `before` — how many days earlier the read begins.
 * The old read asks the ledger every time, so the days further back are asked by the week.
 */
export async function ledgerWindows({ app, days, now }: RowsAsk, before = 0): Promise<LedgerWindow[]> {
  const { filledFrom } = await readWbLedgerHealth(app.db, now);
  if (filledFrom === null) return [];
  const kept = days.slice(0, days.length - before).filter((_day, back) => (days[back + before] ?? "") >= filledFrom);
  const oldest = kept.at(-1);
  if (oldest === undefined) return [];
  const weeks = kept.flatMap((to, back) => (back % 7 === 0 ? [{ from: kept[Math.min(back + 6, kept.length - 1)]!, to }] : []));
  return [...kept.slice(0, 7).map((day) => ({ from: day, to: day })), ...weeks, { from: oldest, to: kept[0]! }];
}
