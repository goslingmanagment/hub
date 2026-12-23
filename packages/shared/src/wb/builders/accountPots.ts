import { millsToNumber, sumMills } from "../../money.ts";
import type { WbBuilder } from "../builder.ts";
import type { WbPotMine, WbPotShare } from "../kinds/pot.ts";
import { allPots, potHead } from "./potsList.ts";

export interface WbAccountPot {
  code: string;
  name: string;
  pageLabels: string[];
  mineMills: number;
  distributedMills: number;
  distributions: number;
  lastSplit: number | null;
  lastFormula: WbPotShare["lastFormula"] | null;
  pendingMills: number;
  chargeOutstandingMills: number;
  balanceMills: number | null;
  participantToday: boolean;
}

export interface WbAccountPots {
  on: boolean;
  potsFrom: string | null;
  from: string;
  to: string;
  totalMills: number;
  distributedMills: number;
  pendingMills: number;
  pots: WbAccountPot[];
  serverNow: string;
}

/** A pot as one person sees it. `shares` — of theirs, those of the window alone, the oldest first. */
export interface OwnPot extends Pick<WbAccountPot, "code" | "name" | "pageLabels" | "chargeOutstandingMills" | "balanceMills"> {
  mine: WbPotMine | null;
  shares: readonly WbPotShare[];
}

const total = (mills: readonly number[]) => millsToNumber(sumMills(mills));

/** One share of several, the oldest first; null — of none. */
export function joinedPotShares(shares: readonly WbPotShare[]): WbPotShare | null {
  const last = shares.at(-1);
  return last === undefined ? null : {
    mineMills: total(shares.map((share) => share.mineMills)),
    distributedMills: total(shares.map((share) => share.distributedMills)),
    distributions: shares.reduce((sum, share) => sum + share.distributions, 0),
    lastSplit: last.lastSplit,
    lastFormula: last.lastFormula,
  };
}

/** Before the first day of the pots a person has nothing in them, whatever is counted since. */
export const potsOnBy = (potsFrom: string | null, to: string): boolean => potsFrom !== null && potsFrom <= to;

/** The answer: the pots they had a line of in the window, have one to come from, or are in today; the most to them first. */
export function accountPotsAnswer(
  potsFrom: string | null, { from, to }: { from: string; to: string }, own: readonly OwnPot[], now: Date,
): WbAccountPots {
  const pots = own.flatMap(({ mine, shares, code, name, pageLabels, chargeOutstandingMills, balanceMills }): WbAccountPot[] => {
    const share = joinedPotShares(shares);
    const pendingMills = mine?.pendingMills ?? 0;
    const participantToday = mine?.today ?? false;
    return share === null && pendingMills === 0 && !participantToday ? [] : [{
      code, name, pageLabels,
      mineMills: share?.mineMills ?? 0,
      distributedMills: share?.distributedMills ?? 0,
      distributions: share?.distributions ?? 0,
      lastSplit: share?.lastSplit ?? null,
      lastFormula: share?.lastFormula ?? null,
      pendingMills,
      chargeOutstandingMills,
      balanceMills: participantToday ? balanceMills : null,
      participantToday,
    }];
  }).sort((left, right) => right.mineMills + right.pendingMills - (left.mineMills + left.pendingMills) || left.code.localeCompare(right.code));
  return {
    on: potsOnBy(potsFrom, to), potsFrom, from, to,
    totalMills: total(pots.map((pot) => pot.mineMills)),
    distributedMills: total(pots.map((pot) => pot.distributedMills)),
    pendingMills: total(pots.map((pot) => pot.pendingMills)),
    pots,
    serverNow: now.toISOString(),
  };
}

/** «Из общака» on the reader's «Сегодня»: their own share, base and no pay; null — the rows are not computed. */
export const accountPotsBuilder: WbBuilder<{ from: string; to: string }, WbAccountPots | null> = {
  operation: "accountPots",
  build: (rows, { from, to }, viewer, now) => {
    const all = allPots(rows);
    if (all === null) return null;
    if (!potsOnBy(all.potsFrom, to) || viewer.personId === null) return accountPotsAnswer(all.potsFrom, { from, to }, [], now);
    const days = rows.of("pot", { days: { from, to } })
      .flatMap(({ d, x }) => (x.part === "day" && x.mine !== null ? [{ day: d!, potId: x.potId, share: x.mine }] : []))
      .sort((left, right) => (left.day < right.day ? -1 : left.day > right.day ? 1 : 0));
    return accountPotsAnswer(all.potsFrom, { from, to }, all.ids.flatMap((id): OwnPot[] => {
      const pot = potHead(rows, id);
      return pot === null ? [] : [{ ...pot, shares: days.filter(({ potId }) => potId === id).map(({ share }) => share) }];
    }), now);
  },
};
