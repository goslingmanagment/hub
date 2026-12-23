import { millsToNumber, sumMills } from "../../money.ts";
import type { WbBuilder } from "../builder.ts";
import type { WbPotHeadDoc, WbPotsDoc, WbPotSummary, WbPotUnroutedSale } from "../kinds/pot.ts";
import type { WbRowSource } from "../rows.ts";

/** What is said of all the pots; null — their rows are not computed. */
export function allPots(rows: WbRowSource): WbPotsDoc | null {
  const doc = rows.one("pot", "all")?.x;
  return doc?.part === "all" ? doc : null;
}

/** Null — there is no such pot, or the reader has nothing in it. */
export function potHead(rows: WbRowSource, potId: number): WbPotHeadDoc | null {
  const doc = rows.one("pot", String(potId))?.x;
  return doc?.part === "pot" ? doc : null;
}

export interface WbPotsList extends Omit<NonNullable<WbPotsDoc["owner"]>, "unrouted"> {
  potsFrom: string | null;
  pots: WbPotSummary[];
  unroutedCount: number;
  unroutedBaseMills: number;
  unrouted: WbPotUnroutedSale[];
  serverNow: string;
}

/** «Общаки» of the owner. */
export const potsListBuilder: WbBuilder<Record<never, never>, WbPotsList | null> = {
  operation: "potsList",
  build: (rows, _query, _viewer, now) => {
    const all = allPots(rows);
    if (all?.owner === undefined) return null;
    const pots = all.ids.flatMap((id) => potHead(rows, id)?.owner?.pot ?? []);
    if (pots.length < all.ids.length) return null;
    const { unrouted, ...rest } = all.owner;
    return {
      ...rest,
      potsFrom: all.potsFrom,
      pots,
      unroutedCount: unrouted.length,
      unroutedBaseMills: millsToNumber(sumMills(unrouted.map((sale) => sale.remainingBaseMills))),
      unrouted,
      serverNow: now.toISOString(),
    };
  },
};
