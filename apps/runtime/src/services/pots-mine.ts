import type { AccountPotsQuery, AccountPotsResponse } from "@agency_hub_core/contracts";
import { ACCOUNT_POTS_MAX_DAYS } from "@agency_hub_core/contracts";
import {
  findPersonIdOfLogin,
  findPersonRowById,
  listMatterPageLabels,
  listOwnPotLines,
  readPotsSwitch,
} from "@agency_hub_core/db";
import { accountPotsAnswer, potsOnBy } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { requireSessionUser, type AuthPrincipal, type HumanAuthPrincipal } from "./auth.ts";
import { moscowDayOf } from "./chatter-shifts.ts";
import { checkWindow } from "./ledger-payouts.ts";
import { loadWorkingDays } from "./page-workers.ts";
import { computePotsSnapshot, listPendingPotSales, potPageLabels, potPeopleOf } from "./pots-books.ts";

/** A session asks for its own person's share, 61 days at most. */
export function checkAccountPots(principal: AuthPrincipal, query: AccountPotsQuery): asserts principal is HumanAuthPrincipal {
  requireSessionUser(principal);
  checkWindow(query.from, query.to, ACCOUNT_POTS_MAX_DAYS);
}

/**
 * A person's own share of the Workboard pots (`accountPots`, «Сегодня»): what the pots gave them — their own lines of
 * the window's non-reversed distributions — and what is still to come — their line of the pots' base not distributed
 * yet, split as the pot would split it among that sale day's participants. The person is the session user's, through
 * the people registry; nothing in the request names them. Base mills only (the share counts into the person's sales
 * and the ledger pays it at their own rate): no pay, no rate, no term, and nothing of anyone else. Show the total of
 * exactly those distributions the person shared in, and the current balances only of pots they participate in today.
 * Database only: no lock, no ledger.
 */
export async function readAccountPots(
  app: Pick<AppContext, "db">,
  principal: AuthPrincipal,
  query: AccountPotsQuery,
  now: Date = new Date(),
): Promise<AccountPotsResponse> {
  checkAccountPots(principal, query);
  const db = app.db;
  const { potsFrom } = await readPotsSwitch(db);
  const nothing = accountPotsAnswer(potsFrom, query, [], now);
  if (!potsOnBy(potsFrom, query.to)) return nothing;
  const personId = await findPersonIdOfLogin(db, principal.user.id);
  const person = personId === null ? null : await findPersonRowById(db, personId);
  if (person === null) return nothing;

  const [lines, snapshot, pages] = await Promise.all([
    listOwnPotLines(db, { personCode: person.code, from: query.from, to: query.to }),
    computePotsSnapshot(db),
    listMatterPageLabels(db),
  ]);
  const pending = await listPendingPotSales(db, snapshot);
  const today = moscowDayOf(now.getTime());
  const days = [today, ...pending.map((sale) => sale.day)].sort();
  const people = potPeopleOf(snapshot, pending, await loadWorkingDays(db, { from: days[0]!, to: days.at(-1)! }), today);
  return accountPotsAnswer(potsFrom, query, snapshot.pots.map((pot) => {
    const { balanceMills, outstandingChargeMills } = snapshot.statsByPot.get(pot.id)!;
    return {
      code: pot.code, name: pot.name, pageLabels: potPageLabels(pot, pages.labelOf),
      chargeOutstandingMills: outstandingChargeMills, balanceMills,
      mine: people.get(pot.id)!.get(person.code) ?? null,
      // Oldest first, as the lines come.
      shares: lines.filter((line) => line.potId === pot.id).map((line) => ({
        mineMills: line.baseMills, distributedMills: line.distributionBaseMills, distributions: 1,
        lastSplit: line.splitCount, lastFormula: line.formulaKind,
      })),
    };
  }), now);
}
