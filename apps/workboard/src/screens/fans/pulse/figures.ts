import { FAN_PULSE_QUEUES, type FanPulseCounts, type FanPulseList, type FanPulsePages, type FanPulseStanding } from "@agency_hub_core/contracts";
import { collections, type Row } from "./model.js";

/** The parts as one list: a fan whose place changed between two of them stands once. */
export function joined(parts: readonly FanPulseList[]): FanPulseList {
  const rows = new Map<number, Row>();
  for (const row of parts.flatMap((part) => part.rows)) if (!rows.has(row.member)) rows.set(row.member, row);
  return { ...parts[0]!, rows: [...rows.values()] };
}

/** A page's figures with no fan in them: of the directory, of a part, or counted from the whole list. */
export type Figures = Omit<FanPulseStanding, "asOf"> & { asOf: string; counts: FanPulseCounts };

/** Hub's own when the answer carries them. Never the list itself: whoever keeps the figures must not keep its people. */
export function figuresOf(list: FanPulseList): Figures {
  const { asOf, total, loaded, legacy, service, awards, zero, legacyTotal, tiers, fans, chats, visibleChats, counts } = list;
  const standing = { asOf, total, loaded, legacy, service, awards, zero, legacyTotal, tiers };
  if (counts !== undefined && fans !== undefined && chats !== undefined && visibleChats !== undefined) return { ...standing, fans, chats, visibleChats, counts };
  const groups = collections(list.rows, new Map(), list.asOf);
  return {
    ...standing, fans: list.rows.length, chats: list.rows.filter((r) => r.hasChat).length,
    visibleChats: groups.all.rows.filter((r) => r.hasChat).length,
    counts: Object.fromEntries(FAN_PULSE_QUEUES.map((name) => [name, groups[name].rows.length])),
  };
}

/** The figures the directory came with; undefined — Hub had not counted the page yet. */
export function directoryFigures({ counts, standing }: FanPulsePages["pages"][number]): Figures | undefined {
  return counts && standing ? { ...standing, counts } : undefined;
}

/** How often the figures still being counted are asked for, and for how long before a person is offered to ask. */
export const COUNTING = { everyMs: 1_500, forMs: 20_000 } as const;

/** Asks until stopped or for as long as it makes sense (`late`). Returns the way to stop. */
export function askWhileCounting(ask: () => void, late: () => void): () => void {
  const timer = setInterval(ask, COUNTING.everyMs);
  const end = setTimeout(() => {
    clearInterval(timer);
    late();
  }, COUNTING.forMs);
  return () => {
    clearInterval(timer);
    clearTimeout(end);
  };
}
