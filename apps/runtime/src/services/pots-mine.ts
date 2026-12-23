import type { AccountPot, AccountPotsQuery, AccountPotsResponse } from "@agency_hub_core/contracts";
import { ACCOUNT_POTS_MAX_DAYS } from "@agency_hub_core/contracts";
import {
  findPersonIdOfLogin,
  findPersonRowById,
  listMatterPageLabels,
  listOwnPotLines,
  readPotsSwitch,
  type PotRow,
} from "@agency_hub_core/db";
import { millsToNumber, sumMills } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { requireSessionUser, type AuthPrincipal } from "./auth.ts";
import { moscowDayOf } from "./chatter-shifts.ts";
import { checkWindow } from "./ledger-payouts.ts";
import { loadParticipantContext, type ParticipantLookupContext } from "./page-workers.ts";
import { listPendingPotSales } from "./pots.ts";
import { computePotDistributionLines, resolvePotParticipants } from "./pots-rules.ts";
import { realmOf } from "./sandbox/realm.ts";

/**
 * A person's own share of the Workboard pots (`accountPots`, «Сегодня»): what the pots gave them — their own lines of
 * the window's non-reversed distributions — and what is still to come — their line of the pots' base not distributed
 * yet, split as the pot would split it among that sale day's participants. The person is the session user's, through
 * the people registry, in the principal's realm; nothing in the request names them. Base mills only (the share counts
 * into the person's sales and the ledger pays it at their own rate): no pay, no rate, no term, and nothing of anyone
 * else. Show the total of exactly those distributions the person shared in, and the current balances only of pots
 * they participate in today. Database only: no lock, no ledger.
 */
export async function readAccountPots(
  app: Pick<AppContext, "db">,
  principal: AuthPrincipal,
  query: AccountPotsQuery,
  now: Date = new Date(),
): Promise<AccountPotsResponse> {
  requireSessionUser(principal);
  checkWindow(query.from, query.to, ACCOUNT_POTS_MAX_DAYS);
  const db = app.db;
  const { potsFrom } = await readPotsSwitch(db);
  const on = potsFrom !== null && potsFrom <= query.to;
  const answer: AccountPotsResponse = {
    on, potsFrom, from: query.from, to: query.to, totalMills: 0, distributedMills: 0, pendingMills: 0, pots: [], serverNow: now.toISOString(),
  };
  if (!on) return answer;
  const personId = await findPersonIdOfLogin(db, principal.user.id);
  const person = personId === null ? null : await findPersonRowById(db, personId);
  if (person === null) return answer;

  const realm = realmOf(principal);
  const [lines, pending, pages] = await Promise.all([
    listOwnPotLines(db, { personCode: person.code, from: query.from, to: query.to, realm }),
    listPendingPotSales(db, realm),
    listMatterPageLabels(db),
  ]);

  // One registry and schedule snapshot per day (participants are of a day: the sale's, or today).
  const contexts = new Map<string, Promise<ParticipantLookupContext>>();
  const contextOf = (day: string) => {
    let context = contexts.get(day);
    if (context === undefined) {
      context = loadParticipantContext(db, realm, day);
      contexts.set(day, context);
    }
    return context;
  };
  const participantsOf = async (pot: PotRow, day: string) => resolvePotParticipants({
    ...await contextOf(day), day, mode: pot.participantsMode, pageIds: pot.pageIds, listed: pot.participants,
  });

  const byPot = new Map<number, AccountPot>();
  const mineOf = (potId: number, pot: { code: string; name: string; pageIds: readonly number[] }): AccountPot => {
    let entry = byPot.get(potId);
    if (entry === undefined) {
      entry = {
        code: pot.code,
        name: pot.name,
        pageLabels: pot.pageIds.map((id) => pages.labelOf.get(id) ?? `#${id}`),
        mineMills: 0,
        distributedMills: 0,
        distributions: 0,
        lastSplit: null,
        lastFormula: null,
        pendingMills: 0,
        chargeOutstandingMills: pending.statsByPot.get(potId)?.outstandingChargeMills ?? 0,
        balanceMills: null,
        participantToday: false,
      };
      byPot.set(potId, entry);
    }
    return entry;
  };

  // Oldest first: the last line seen is the latest distribution's.
  for (const line of lines) {
    const entry = mineOf(line.potId, { code: line.potCode, name: line.potName, pageIds: line.potPageIds });
    entry.mineMills += line.baseMills;
    entry.distributedMills += line.distributionBaseMills;
    entry.distributions += 1;
    entry.lastSplit = line.splitCount;
    entry.lastFormula = line.formulaKind;
  }

  // What is still to come: the person's line of each sale an auto-post pot will still post (not held), by the pot's
  // formula (equal: auto-post requires it) among the sale day's participants, as reconcilePotsOfDay will split it.
  for (const sale of pending.pending) {
    if (sale.pot.formula.kind === "manual") continue;
    const participants = await participantsOf(sale.pot, sale.day);
    if (!participants.includes(person.code)) continue;
    const computed = computePotDistributionLines({ baseMills: sale.remainingMills, formula: sale.pot.formula, participants });
    const own = computed.ok ? computed.lines.find((one) => one.personCode === person.code) : undefined;
    if (own === undefined || own.baseMills <= 0) continue;
    mineOf(sale.pot.id, sale.pot).pendingMills += own.baseMills;
  }

  // Among today's participants of an open pot.
  const today = moscowDayOf(now.getTime());
  if (pending.potsFrom !== null && today >= pending.potsFrom) {
    for (const pot of pending.pots) {
      if (pot.state !== "open" || pot.opensOn > today || (pot.closesOn !== null && today > pot.closesOn)) continue;
      if (!(await participantsOf(pot, today)).includes(person.code)) continue;
      const entry = mineOf(pot.id, pot);
      entry.participantToday = true;
      entry.balanceMills = pending.statsByPot.get(pot.id)?.balanceMills ?? null;
    }
  }

  const pots = [...byPot.values()].sort((left, right) =>
    right.mineMills + right.pendingMills - (left.mineMills + left.pendingMills) || left.code.localeCompare(right.code));
  return {
    ...answer,
    totalMills: millsToNumber(sumMills(pots.map((pot) => pot.mineMills))),
    distributedMills: millsToNumber(sumMills(pots.map((pot) => pot.distributedMills))),
    pendingMills: millsToNumber(sumMills(pots.map((pot) => pot.pendingMills))),
    pots,
  };
}
