import { listWbDayMarks, readWbKinds, readWbLedgerHealth, readWbQueues, readWbState, type Database, type WbKindState, type WbQueue } from "@agency_hub_core/db";
import { moscowDayOfMs, type WbHealth, type WbKindName, type WbLane } from "@agency_hub_core/shared";

import { DAY_INPUTS } from "./day-inputs.ts";
import type { WbKind } from "./kind.ts";
import { gatherMsOf } from "./lane.ts";
import { WB_KINDS } from "./registry.ts";
import { wbRuleHash } from "./rule-hashes.ts";

/** How far Workboard's rows may be trusted now: for the header of a screen, the auditor and the alarm. */

/** A lane says it lives every five seconds; a restart of the scheduler takes less than this. */
const LANE_LATE_MS = 30_000;
const DAY_MS = 86_400_000;

/** Whether the kind's rows are all there, of this shape and by this formula. */
export function isFilled(kind: WbKind, state: WbKindState | undefined, ruleHash: string): state is WbKindState {
  return state !== undefined && state.filledFrom !== null && !state.rebuilding && state.schema === kind.schema && state.ruleHash === ruleHash;
}

/** What waits for each lane, and how long the oldest of it has (0 — nothing does). */
export async function workboardQueues(db: Database, kinds: readonly WbKind[], now: Date): Promise<Record<WbLane, WbQueue & { oldestMs: number }>> {
  const gather = (["chat", "work"] as const).flatMap((lane) =>
    [...gatherMsOf(kinds.filter((kind) => kind.lane === lane), lane === "work" ? DAY_INPUTS.map((input) => input.table) : [])].flatMap(([src, ms]) => (ms > 0 ? [{ lane, src, ms }] : [])));
  const queues = await readWbQueues(db, now, gather);
  const of = (queue: WbQueue) => ({
    ...queue, oldestMs: Math.max(0, ...[queue.marksSince, queue.askedSince].flatMap((since) => (since === null ? [] : [now.getTime() - since.getTime()]))),
  });
  return { chat: of(queues.chat), work: of(queues.work) };
}

/**
 * The days of sales whose moment to be computed came, and how long the oldest mark of them waits (0 — there is none).
 * `fresh` — of today and yesterday: the old ones may stand in line for an hour, these never.
 */
export async function workboardDays(db: Database, now: Date): Promise<{ days: number; oldestMs: number; freshMs: number }> {
  const due = (await listWbDayMarks(db)).filter((mark) => mark.at <= now);
  const yesterday = moscowDayOfMs(now.getTime() - DAY_MS);
  const ageOf = (marks: typeof due) => Math.max(0, ...marks.map((mark) => now.getTime() - mark.at.getTime()));
  return { days: new Set(due.map((mark) => mark.day)).size, oldestMs: ageOf(due), freshMs: ageOf(due.filter((mark) => mark.day >= yesterday)) };
}

/**
 * What the header of a screen says of the rows' age. A kind is as sure as itself, its lane and the kinds whose rows it is
 * made of; one computed by another build's formula is being computed anew. The statements go one after another: `db` may be
 * the transaction the rows themselves are read in. What it says changes only when something happened, not with the clock.
 */
export async function wbHealth(
  db: Database, now: Date, kinds?: readonly WbKind[], ruleHashOf?: (kind: string) => string,
): Promise<WbHealth> {
  const states = await readWbKinds(db);
  const lanes = await readWbState(db);
  const ledger = await readWbLedgerHealth(db, now);
  return healthOf({ states, lanes, ledger, now }, kinds, ruleHashOf);
}

/** A row read already has these in the very same repeatable-read snapshot. Include unfilled kinds. */
export function healthOf(
  { states, lanes, ledger, now }: {
    states: ReadonlyMap<string, WbKindState>;
    lanes: Awaited<ReturnType<typeof readWbState>>;
    ledger: Awaited<ReturnType<typeof readWbLedgerHealth>>;
    now: Date;
  },
  kinds: readonly WbKind[] = WB_KINDS, ruleHashOf: (kind: string) => string = wbRuleHash,
): WbHealth {
  const doubtful = new Map<WbKindName, Date>();
  const unverified: WbHealth["unverified"] = [];
  const rebuilding: WbKindName[] = [];
  for (const kind of [...kinds].sort((left, right) => left.stage - right.stage)) {
    const state = states.get(kind.kind);
    if (!isFilled(kind, state, ruleHashOf(kind.kind)) || state.verifiedAt === null) {
      rebuilding.push(kind.kind);
      continue;
    }
    const { beatAt } = lanes[kind.lane];
    const silent = now.getTime() - beatAt.getTime() > LANE_LATE_MS;
    const since = [
      ...(state.verified ? [] : [state.verifiedAt]),
      ...(silent ? [beatAt] : []),
      ...kind.inputs.flatMap((input) => (input.rows === undefined ? [] : doubtful.get(input.rows) ?? [])),
    ];
    if (since.length === 0) continue;
    const asOf = new Date(Math.min(...since.map((at) => at.getTime())));
    doubtful.set(kind.kind, asOf);
    unverified.push({ kind: kind.kind, asOf: asOf.toISOString(), ...(state.verified && !silent && { inherited: true }) });
  }
  return { unverified, rebuilding, ledger: { ok: ledger.ok, asOf: ledger.ok ? null : ledger.asOf } };
}
