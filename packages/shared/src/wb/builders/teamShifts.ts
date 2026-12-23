import type { WbBuilder } from "../builder.ts";
import type { WbViewer } from "../types.ts";
import { workFromRows, type ComputedWork } from "../work.ts";

const DAY_MS = 86_400_000;

/** A shift as `teamShifts` sends it. */
export interface WbTeamShift {
  userId: number;
  username: string;
  startedAt: string;
  endedAt: string;
  ongoing: boolean;
  workedMinutes: number;
  pauses: Array<{ from: string; to: string }>;
  lastInputAt: string;
  lastBeatAt: string;
  pages: Array<{ pageLabel: string; activeMinutes: number; messages: number }>;
  authoredMessages: number;
}

export interface WbTeamShiftsQuery {
  from?: string | undefined;
  to?: string | undefined;
  pageLabel?: string | undefined;
}

export interface WbTeamShifts {
  from: string;
  to: string;
  shifts: WbTeamShift[];
  serverNow: string;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** A shift as `teamShifts` sends it. Pure. */
export function teamShiftOf(userId: number, username: string, shift: ComputedWork): WbTeamShift {
  return {
    userId,
    username,
    startedAt: iso(shift.startedAt),
    endedAt: iso(shift.endedAt),
    ongoing: shift.ongoing,
    workedMinutes: shift.workedMinutes,
    pauses: shift.pauses.map((pause) => ({ from: iso(pause.from), to: iso(pause.to) })),
    lastInputAt: iso(shift.lastInputAt),
    lastBeatAt: iso(shift.lastBeatAt),
    pages: [...new Set([...shift.pages.keys(), ...shift.messages.keys()])]
      .map((pageLabel) => ({ pageLabel, activeMinutes: shift.pages.get(pageLabel) ?? 0, messages: shift.messages.get(pageLabel) ?? 0 }))
      .sort((a, b) => b.messages - a.messages || b.activeMinutes - a.activeMinutes),
    authoredMessages: [...shift.messages.values()].reduce((sum, count) => sum + count, 0),
  };
}

/** The window asked, [from, to): the last 24 hours when nothing is said. Whether it may be asked is the route's to say. Pure. */
export function teamShiftsWindowOf(query: Pick<WbTeamShiftsQuery, "from" | "to">, now: Date): { from: Date; to: Date } {
  const to = query.to === undefined ? now : new Date(query.to);
  return { from: query.from === undefined ? new Date(to.getTime() - DAY_MS) : new Date(query.from), to };
}

/** The shifts that run into the window, on the viewer's pages, the newest first. Null — no such page for this reader. */
export const teamShiftsBuilder: WbBuilder<WbTeamShiftsQuery, WbTeamShifts | null> = {
  operation: "teamShifts",
  build(rows, query, viewer, now) {
    const { from, to } = teamShiftsWindowOf(query, now);
    let pages = viewer.pages;
    if (query.pageLabel !== undefined) {
      const page = rows.of("page").find((row) => row.x.label === query.pageLabel);
      if (page === undefined || !seesPage(viewer, Number(page.i))) return null;
      pages = new Set([Number(page.i)]);
    }
    const shifts = workFromRows(rows, { from: from.getTime(), to: to.getTime(), now: now.getTime(), pages })
      .flatMap(({ userId, username, work }) => (work.kind === "shift" ? [teamShiftOf(userId, username, work)] : []))
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
    return { from: from.toISOString(), to: to.toISOString(), shifts, serverNow: now.toISOString() };
  },
};

const seesPage = (viewer: WbViewer, pageId: number) => viewer.pages === null || viewer.pages.has(pageId);
