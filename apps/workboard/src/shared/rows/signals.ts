import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { WORKBOARD_LIVE_TOPICS, type WorkboardLiveTopic } from "@agency_hub_core/contracts";
import type { WbKindName, WireChange } from "@agency_hub_core/shared";

/**
 * What is still asked of Hub on the spot (a review, a conversation, a screen not made of rows yet) hears of a change from
 * the same stream. A kind of row stands for the topics the reads are known by (`TOPIC_RULES`, shared/live.ts); a read of one
 * object listens to that object's row alone.
 */

const TOPICS_OF: Readonly<Record<WbKindName, readonly WorkboardLiveTopic[]>> = {
  page: ["people"], person: ["people"],
  work: ["shifts"], shift: ["shifts"], guide: ["shifts"],
  shiftQuality: ["sent"],
  sale: ["sales"], dayPage: ["sales"], pot: ["sales"], moneyTask: ["sales", "matters"],
  report: ["report"], reportNote: ["report"],
  custom: ["customs"], customBoard: ["customs"], customDetail: ["customs"], finding: ["customs"],
  matter: ["matters"], matterCheck: ["matters"], waitingOrders: ["matters"], question: ["matters"], heldSend: ["matters"], ledgerQuestion: ["matters"],
  pulse: ["pulse"], pulsePage: ["pulse"], sourceFan: ["pulse"], source: ["pulse"],
  // The ledger's answers are its own; a stopped page, a fan's presence, the walks of a source and the reader's own marks on
  // it change no read.
  ledgerPay: [], ledgerReport: [], sourceHealth: [], presence: [], sourceSync: [], sourceView: [],
  // On no wire.
  sourceTexts: [], burst: [],
};

export function topicsOf(changes: readonly WireChange[] | "all"): readonly WorkboardLiveTopic[] {
  return changes === "all" ? WORKBOARD_LIVE_TOPICS : [...new Set(changes.flatMap(({ k }) => TOPICS_OF[k] ?? []))];
}

const MINUTE = 60_000;

/**
 * `row` — the key of the row, `key` — of the read, past its beginning. `every` — a read dear to Hub is asked for again no more
 * often: its own timer catches what falls between.
 */
const OBJECTS: readonly { kind: WbKindName; read: QueryKey; every: number; same: (row: string, key: QueryKey) => boolean }[] = [
  {
    // The address of a review names the shift's start to the minute.
    kind: "shift", read: ["review", "shift"], every: MINUTE,
    same: (row, [user, at]) => {
      const [of, started] = row.split(":");
      return of === String(user) && Math.abs(Date.parse(String(at)) - Number(started)) < MINUTE;
    },
  },
  { kind: "sourceFan", read: ["fanSourceHistory"], every: 0, same: (row, [, binding, fan]) => row === `${binding}:${fan}` },
];

/** Asks again for what is open of the changed objects; the rest is asked for when it is opened. */
export function rereadObjects(client: QueryClient, changes: readonly WireChange[], now = Date.now()): void {
  for (const { kind, read, every, same } of OBJECTS) {
    const rows = changes.filter((change) => change.k === kind);
    if (rows.length === 0) continue;
    void client.invalidateQueries({
      queryKey: read,
      predicate: ({ queryKey, state }) => now - state.dataUpdatedAt >= every && rows.some((row) => same(row.i, queryKey.slice(read.length))),
    }, { cancelRefetch: false });
  }
}
