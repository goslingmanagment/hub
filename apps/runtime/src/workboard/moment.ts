import { readWbKinds, readWbLedgerHealth, readWbState, type Database, type WbKindState, type WbLaneState } from "@agency_hub_core/db";
import { wbCursorOf, type WbCursor, type WbHealth, type WbKindName, type WbLane } from "@agency_hub_core/shared";

import { healthOf } from "./health.ts";
import { WB_KINDS } from "./registry.ts";

/** A completed sale interval now includes late credits. Older tabs and saved copies only know purchase days.
 * Version the read independently of the schema of each stored document. */
const READ_SCHEMA = 1;
export const WB_SCHEMA = WB_KINDS.reduce((sum, kind) => sum + kind.schema, READ_SCHEMA);

export type WbRevs = Record<WbLane, number>;

/** What is known of the rows at one moment of the database, whatever is read of them in the same transaction. */
export interface WbMoment {
  lanes: Record<WbLane, WbLaneState>;
  revs: WbRevs;
  cursor: WbCursor;
  epoch: string;
  /** The kinds readers get: computed whole, by this release's shape. */
  kinds: ReadonlyMap<WbKindName, WbKindState>;
  health: WbHealth;
}

export async function readWbMoment(tx: Database): Promise<WbMoment> {
  const lanes = await readWbState(tx);
  const stored = await readWbKinds(tx);
  const kinds = new Map(WB_KINDS.flatMap(({ kind, schema }) => {
    const state = stored.get(kind);
    return state !== undefined && state.schema === schema && state.filledFrom !== null ? [[kind, state] as const] : [];
  }));
  const now = new Date();
  const revs = { chat: lanes.chat.rev, work: lanes.work.rev };
  return {
    lanes, revs, kinds,
    cursor: wbCursorOf(revs),
    // One counted anew is enough for the cursor to say nothing.
    epoch: `${lanes.chat.epoch}.${lanes.work.epoch}`,
    health: healthOf({ states: stored, lanes, now, ledger: await readWbLedgerHealth(tx, now) }),
  };
}
