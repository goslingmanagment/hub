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

/** Hub's own when the answer carries them. */
export function figuresOf(list: FanPulseList): Figures {
  const { fans, chats, visibleChats, counts } = list;
  if (counts !== undefined && fans !== undefined && chats !== undefined && visibleChats !== undefined) return { ...list, fans, chats, visibleChats, counts };
  const groups = collections(list.rows, new Map(), list.asOf);
  return {
    ...list, fans: list.rows.length, chats: list.rows.filter((r) => r.hasChat).length,
    visibleChats: groups.all.rows.filter((r) => r.hasChat).length,
    counts: Object.fromEntries(FAN_PULSE_QUEUES.map((name) => [name, groups[name].rows.length])),
  };
}

/** The figures the directory came with; undefined — Hub had not counted the page yet. */
export function directoryFigures({ counts, standing }: FanPulsePages["pages"][number]): Figures | undefined {
  return counts && standing ? { ...standing, counts } : undefined;
}
