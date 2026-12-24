import { moscowDayOfMs } from "../../time.ts";
import type { WbBuilder } from "../builder.ts";
import type { WbPotCharge, WbPotDistribution, WbPotSale, WbPotSummary } from "../kinds/pot.ts";
import { allPots, potHead } from "./potsList.ts";

export interface WbPotDetail {
  potsFrom: string | null;
  pot: WbPotSummary;
  activeParticipants: string[];
  sales: WbPotSale[];
  distributions: WbPotDistribution[];
  charges: WbPotCharge[];
  /** Of the rows alone: what «Провести» on that day gives. */
  contentHash?: string | undefined;
  serverNow: string;
}

/**
 * One pot of the owner's «Общаки», with its participants on `day` (today, when none is asked). Null — the rows do not say:
 * there is no such pot, or nothing can be posted for that day. The old read answers both.
 */
export const potDetailBuilder: WbBuilder<{ potId: number; day?: string | undefined }, WbPotDetail | null> = {
  operation: "potDetail",
  build: (rows, { potId, day }, _viewer, now) => {
    const all = allPots(rows);
    const pot = potHead(rows, potId)?.owner;
    const asked = day ?? moscowDayOfMs(now.getTime());
    const participants = pot?.participants.find((one) => one.day === asked);
    if (all === null || pot === undefined || participants === undefined) return null;
    const days = pot.days.flatMap((of) => {
      const doc = rows.one("pot", `${potId}:${of}`)?.x;
      return doc?.part === "day" && doc.owner !== undefined ? [doc.owner] : [];
    });
    if (days.length < pot.days.length) return null;
    return {
      potsFrom: all.potsFrom,
      pot: pot.pot,
      activeParticipants: participants.codes,
      sales: days.flatMap((of) => of.sales),
      distributions: [...days].reverse().flatMap((of) => of.distributions),
      charges: pot.charges,
      contentHash: participants.contentHash,
      serverNow: now.toISOString(),
    };
  },
};
