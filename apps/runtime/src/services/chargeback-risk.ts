import type { ChargebackRiskSummary } from "@agency_hub_core/contracts";
import { findCardFan, listPersonChargebackRisks, type Database, type PersonChargebackRiskRow } from "@agency_hub_core/db";

import type { HumanAuthPrincipal } from "./auth.ts";
import { pageScopeFor } from "./page-scope.ts";
import { realmOf } from "./sandbox/realm.ts";

/**
 * «Был чарджбэк» / «Был возврат» (0454): whether the person behind a fan (the fan and every account joined to it)
 * took money back before — a chargeback on OnlyFans, a refund on Fansly — as the chat's screens warn of it. A count,
 * how many on this page, whether there are others elsewhere, the latest one's moment and which kind leads; never an
 * amount, never another page's name.
 *
 * Who sees what (owner, 2026-12-05):
 *   - Workboard and the console (a session) read only the pages the viewer reaches: a person's other pages they do not
 *     work say nothing at all (as the fan's card, fan-card.ts `cardForDashboard`); the owner reaches every live page.
 *   - ChatGoose (a device token) reads the person across every live page: a chatter of one page is warned of a fan who
 *     charged back on another, with no page named and no sum.
 *   - The test realm reads nothing of it (a test login's fans are the live pages' on a stand-in).
 * Database only.
 */

export interface ChargebackRiskScope {
  realm: "live" | "test";
  /** The pages the reader may know of; null — every live page. */
  allowedPageIds: readonly number[] | null;
}

/** The scope a principal reads the risk in, by the rule above. */
export function chargebackRiskScopeOf(principal: HumanAuthPrincipal): ChargebackRiskScope {
  const realm = realmOf(principal);
  if (principal.authMethod !== "session") return { realm, allowedPageIds: null };
  return { realm, allowedPageIds: pageScopeFor(principal) ?? null };
}

/** The summary of a person's row; null — none. Pure. */
export function chargebackRiskOf(row: PersonChargebackRiskRow | undefined): ChargebackRiskSummary | null {
  if (row === undefined || row.count === 0) return null;
  return {
    count: row.count,
    onThisPageCount: row.onThisPageCount,
    onOtherPages: row.count > row.onThisPageCount,
    lastAt: row.lastAt?.toISOString() ?? null,
    kind: row.anyChargeback ? "chargeback" : "refund",
  };
}

/** For each fan, its person's risk on `pageId` within the scope; a fan with none is absent. */
export async function getPersonChargebackRisks(
  db: Database,
  input: { fanIds: readonly number[]; pageId: number | null } & ChargebackRiskScope,
): Promise<Map<number, ChargebackRiskSummary>> {
  if (input.realm === "test" || input.fanIds.length === 0) return new Map();
  const rows = await listPersonChargebackRisks(db, { fanIds: input.fanIds, pageId: input.pageId, allowedPageIds: input.allowedPageIds });
  const out = new Map<number, ChargebackRiskSummary>();
  for (const row of rows) {
    const risk = chargebackRiskOf(row);
    if (risk !== null) out.set(row.fanId, risk);
  }
  return out;
}

/** One fan's person's risk on `pageId` within the scope; null — none, or the test realm. */
export async function getPersonChargebackRisk(
  db: Database,
  input: { fanId: number; pageId: number | null } & ChargebackRiskScope,
): Promise<ChargebackRiskSummary | null> {
  return (await getPersonChargebackRisks(db, { ...input, fanIds: [input.fanId] })).get(input.fanId) ?? null;
}

/** A fan named by its platform reference, read as the principal may: null — no such fan, or nothing to warn of. */
export async function chargebackRiskForFanRef(
  app: { db: Database },
  principal: HumanAuthPrincipal,
  input: { platform: string; fanRef: string; pageId: number | null },
): Promise<ChargebackRiskSummary | null> {
  const scope = chargebackRiskScopeOf(principal);
  if (scope.realm === "test") return null;
  const fan = await findCardFan(app.db, input.platform, input.fanRef);
  return fan === null ? null : getPersonChargebackRisk(app.db, { fanId: fan.id, pageId: input.pageId, ...scope });
}
