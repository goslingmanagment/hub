import type { SaleClaimRow } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { loadEffectiveConfigField } from "./effective-config.ts";

// Gengar's line as every door reads it (sale-arbiter.ts re-exports it): the setting, and whether a dispute waits on the
// line now. A module of its own with nothing of the claims' services, so the payout's blockers read the same word
// without a cycle through the ledger's reports at load.

const HOUR_MS = 3_600_000;

/** The live setting: how long a board dispute waits for Gengar, in minutes; 0 — Gengar's line is off. */
export async function saleArbiterMinutesNow(app: Pick<AppContext, "db" | "config">): Promise<number> {
  const value = await loadEffectiveConfigField(app.db, app.config, "saleArbiterMinutes");
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(1440, Math.trunc(value)) : 0;
}

/** Whether a dispute is on Gengar's line now: the decider's claim, the setting on, its deadline still ahead. Pure. */
export function inArbiter(claim: Pick<SaleClaimRow, "state" | "arbiterUntil">, minutes: number, now: Date): boolean {
  return minutes > 0 && claim.state === "owner" && claim.arbiterUntil !== null && claim.arbiterUntil.getTime() > now.getTime();
}

/**
 * Who answers a sale's dispute now: Gengar while every open claim of the sale (`asked`, `owner`) waits on his line; a
 * question still asked of someone, or a claim already the decider's, makes the whole sale the decider's. The one word
 * every door reads (Gengar's list and decision, the decider's matter and decision, the payout's blockers), so a dispute
 * never hangs between the two. Pure.
 */
export function arbiterHolds(open: ReadonlyArray<Pick<SaleClaimRow, "state" | "arbiterUntil">>, minutes: number, now: Date): boolean {
  return open.length > 0 && open.every((claim) => inArbiter(claim, minutes, now));
}

/** «ЧЧ:ММ» of a moment, Moscow time. Pure. */
export function moscowClock(at: Date): string {
  return new Date(at.getTime() + 3 * HOUR_MS).toISOString().slice(11, 16);
}
