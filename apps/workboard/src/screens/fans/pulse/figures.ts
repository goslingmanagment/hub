import { FAN_PULSE_QUEUES, type FanPulseCounts, type FanPulseList, type FanPulsePages, type FanPulseStanding } from "@agency_hub_core/contracts";
import { collections } from "./model.js";

/** A page's figures with no fan in them: the directory's, or counted from the page's list. */
export type Figures = Omit<FanPulseStanding, "asOf"> & { asOf: string; counts: FanPulseCounts };

/** Never the list itself: whoever keeps the figures must not keep its people. */
export function figuresOf(list: Omit<FanPulseList, "next">): Figures {
  const { asOf, total, loaded, legacy, service, awards, zero, legacyTotal, tiers } = list;
  const groups = collections(list.rows, new Map(), list.asOf);
  return {
    asOf, total, loaded, legacy, service, awards, zero, legacyTotal, tiers, fans: list.rows.length, chats: list.rows.filter((r) => r.hasChat).length,
    visibleChats: groups.all.rows.filter((r) => r.hasChat).length,
    counts: Object.fromEntries(FAN_PULSE_QUEUES.map((name) => [name, groups[name].rows.length])),
  };
}

/** The figures the directory came with. */
export function directoryFigures({ counts, standing }: FanPulsePages["pages"][number]): Figures | undefined {
  return counts && standing ? { ...standing, counts } : undefined;
}
