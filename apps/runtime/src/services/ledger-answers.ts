import { microUsdFromDbInt, microUsdToMills, millsToNumber } from "@agency_hub_core/shared";
import { z } from "zod";

/** The words the ledger's answers are read with, the same for whoever asks it (`ledgerGet`) and for Workboard's rows of its mirror. */

export const micros = z.number().int();
/** Go writes an empty slice as null. */
export const list = <T extends z.ZodTypeAny>(item: T) => z.array(item).nullable().transform((value): Array<z.output<T>> => value ?? []);

export const BUSINESS_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The ledger's micro-dollars of SALES (a report's pages and lines, a post's sums, a sale's net) as Hub's mills, the
 * thousandths kept as a sale has them. Never pay: a debt, an accrual or a payout is `payMillsOf`, the one conversion
 * of people's pay.
 */
export function millsOf(value: number): number {
  return millsToNumber(microUsdToMills(microUsdFromDbInt(value)));
}

export interface LedgerHubUser {
  userId: number;
  username: string;
}

/** Whom a ledger person is in Hub, by the id the ledger gives and their names. */
export type HubUserOf = (hubUserId: number | null, names: readonly string[]) => LedgerHubUser | null;

/**
 * Which Hub user a ledger person is: the Hub user id the ledger gives, when that user exists; else the user whose
 * username is one of their names (code, name, an alias; case aside). Built once per answer from the live users.
 */
export function hubUsersOf(users: ReadonlyArray<{ id: number; username: string }>): HubUserOf {
  const byId = new Map<number, LedgerHubUser>();
  const byName = new Map<string, LedgerHubUser>();
  for (const user of users) {
    const hub = { userId: user.id, username: user.username };
    byId.set(user.id, hub);
    byName.set(user.username.toLowerCase(), hub);
  }
  return (hubUserId, names) => {
    if (hubUserId !== null) {
      const user = byId.get(hubUserId);
      if (user) return user;
    }
    for (const name of names) {
      const user = byName.get(name.trim().toLowerCase());
      if (user) return user;
    }
    return null;
  };
}
