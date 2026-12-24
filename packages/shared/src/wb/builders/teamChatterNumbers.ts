import type { WbBuilder } from "../builder.ts";
import { lastDaysOf } from "../own-window.ts";
import type { WbRowSource } from "../rows.ts";
import { numbersOf, type ShownShiftNumbers } from "../shift-numbers.ts";
import { shiftsWithNumbers, type NumberedShift } from "../shift-quality.ts";
import type { WbViewer } from "../types.ts";
import { middleOfWork } from "../work.ts";

export interface WbChatterNumbers {
  userId: number;
  username: string;
  personId: number | null;
  userIds: number[];
  week: ShownShiftNumbers & { shifts: number; unconfirmedShifts: number };
  shifts: Array<{
    userId: number; startedAt: string; endedAt: string; ongoing: boolean; pages: string[]; confirmed: boolean; numbers: ShownShiftNumbers;
  }>;
}

export interface WbTeamChatterNumbersQuery {
  from?: string | undefined;
  to?: string | undefined;
  userId?: number | undefined;
}

export interface WbTeamChatterNumbers {
  from: string;
  to: string;
  chatters: WbChatterNumbers[];
  serverNow: string;
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * The answer's lines, one a PERSON: a person with two logins is one line of both logins' shifts, each shift saying its
 * login. A line's `userId` is the login that worked the most shifts (the first on a tie), its `userIds` every login of the
 * person in the answer; a login of nobody is a person of its own. Pure.
 */
export function chattersOfShifts(shifts: readonly NumberedShift[]): WbChatterNumbers[] {
  const people = new Map<string, NumberedShift[]>();
  for (const shift of shifts) {
    const key = shift.personId === null ? `login:${shift.userId}` : `person:${shift.personId}`;
    const known = people.get(key);
    if (known === undefined) people.set(key, [shift]);
    else known.push(shift);
  }
  return [...people.values()].map((mine): WbChatterNumbers => {
    const shiftsOf = (userId: number) => mine.filter((one) => one.userId === userId).length;
    const logins = [...new Set(mine.map((one) => one.userId))].sort((a, b) => a - b);
    const lead = [...logins].sort((a, b) => shiftsOf(b) - shiftsOf(a) || a - b)[0]!;
    const counted = mine.map((one) => ({ ...one, workedMinutes: one.work.workedMinutes }));
    return {
      userId: lead,
      username: mine.find((one) => one.userId === lead)!.username,
      personId: mine[0]!.personId,
      userIds: [lead, ...logins.filter((id) => id !== lead)],
      // No shift has a confirmed report any more: every one counts as not confirmed.
      week: { ...numbersOf(counted), shifts: counted.length, unconfirmedShifts: counted.length },
      shifts: counted
        .sort((a, b) => b.work.startedAt - a.work.startedAt || a.userId - b.userId)
        .map((one) => ({
          userId: one.userId,
          startedAt: iso(one.work.startedAt),
          endedAt: iso(one.work.endedAt),
          ongoing: one.work.ongoing,
          pages: [...one.work.pages.keys()].sort(),
          confirmed: false,
          numbers: numbersOf([one]),
        })),
    };
  }).sort((a, b) => a.username.localeCompare(b.username));
}

/** The shifts whose middle is in the window, on the viewer's pages, by person. */
export const teamChatterNumbersBuilder: WbBuilder<WbTeamChatterNumbersQuery, WbTeamChatterNumbers> = {
  operation: "teamChatterNumbers",
  build(rows, query, viewer, now) {
    const { from, to } = lastDaysOf(query, now);
    const [start, end] = [from.getTime(), to.getTime()];
    const all = shiftsWithNumbers(rows, { from: start, to: end, now: now.getTime(), pages: viewer.pages });
    const personId = query.userId === undefined ? null : personOfLogin(rows, viewer, query.userId, all);
    const shifts = all.filter((shift) => {
      const middle = middleOfWork(shift.work);
      if (middle < start || middle >= end) return false;
      return query.userId === undefined || shift.userId === query.userId || (personId !== null && shift.personId === personId);
    });
    return { from: from.toISOString(), to: to.toISOString(), chatters: chattersOfShifts(shifts), serverNow: now.toISOString() };
  },
};

/** Whose the login is, as far as this reader may know: their own, one of their teams', or one that worked here. */
function personOfLogin(rows: WbRowSource, viewer: WbViewer, userId: number, shifts: readonly NumberedShift[]): number | null {
  if (viewer.ownLogins.has(userId)) return viewer.personId;
  const person = rows.of("person").find((row) => row.x.logins.some((login) => login.userId === userId));
  return person === undefined ? shifts.find((shift) => shift.userId === userId)?.personId ?? null : Number(person.i);
}
